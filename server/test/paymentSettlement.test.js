const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PaymentSettlementError,
  settleCompletedPayment,
} = require("../services/paymentSettlement.service");

const USER_ID = "11111111-1111-4111-a111-111111111111";
const PAYMENT_ID = "33333333-3333-4333-a333-333333333333";

function result(rows = [], rowCount = rows.length) {
  return { rows, rowCount };
}

function scriptedPool(steps) {
  const queries = [];
  let released = false;

  const client = {
    async query(sql, params) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      const step = steps.shift();
      assert.ok(step, `Unexpected query: ${normalized}`);
      assert.match(normalized, step.match);
      if (step.check) step.check(params, normalized);
      if (step.error) throw step.error;
      return step.result || result();
    },
    release() {
      released = true;
    },
  };

  return {
    pool: { async connect() { return client; } },
    queries,
    assertFinished() {
      assert.equal(steps.length, 0, "Every expected query should run");
      assert.equal(released, true, "Database client should always be released");
    },
  };
}

function pendingPayment(overrides = {}) {
  return {
    request_id: PAYMENT_ID,
    user_id: USER_ID,
    amount: "188.00",
    credits: 20,
    reference_number: "reference-1",
    hitpay_payment_id: "hitpay-1",
    status: "PENDING",
    webhook_received: false,
    settled_at: null,
    created_at: new Date("2026-08-30T00:00:00.000Z"),
    ...overrides,
  };
}

test("settles a payment without coupling referral rewards to top-ups", async () => {
  const harness = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM payment_requests WHERE reference_number = \$1 FOR UPDATE$/,
      result: result([pendingPayment()]),
    },
    {
      match: /FROM users .*ORDER BY user_id FOR UPDATE$/,
      check(params) {
        assert.deepEqual(params[0], [USER_ID]);
      },
      result: result([{ user_id: USER_ID }]),
    },
    { match: /UPDATE payment_requests SET status = 'COMPLETED'/ },
    {
      match: /UPDATE users SET credit = CASE .*credit_expires_at = LEAST.*INTERVAL '365 days'.*INTERVAL '90 days'.*WHERE user_id = \$2 RETURNING credit$/,
      result: result([{ credit: 120 }]),
    },
    { match: /INSERT INTO transactions .*payment_request_id/ },
    {
      match: /INSERT INTO audit_events/,
      check(params) {
        assert.equal(params[2], "TOP_UP_CREDITS_APPLIED");
        assert.equal(params[4], USER_ID);
      },
    },
    {
      match: /INSERT INTO notifications .*'payment_completed'/,
      check(params) {
        assert.deepEqual(params, [
          "user",
          USER_ID,
          20,
          PAYMENT_ID,
          "reference-1",
        ]);
      },
    },
    { match: /^COMMIT$/ },
  ]);

  const settlement = await settleCompletedPayment({
    dbPool: harness.pool,
    referenceNumber: "reference-1",
    hitpayPaymentId: "hitpay-1",
    paidAmount: "188.00",
    source: "webhook",
  });

  assert.deepEqual(settlement, {
    completed: true,
    alreadyCompleted: false,
    paymentRequestId: PAYMENT_ID,
    walletCredit: 120,
    referralRewarded: false,
  });
  assert.equal(
    harness.queries.some((query) => query.sql.includes("FROM referrals")),
    false,
  );
  harness.assertFinished();
});

test("repeated settlement is idempotent and performs no wallet writes", async () => {
  const harness = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM payment_requests WHERE reference_number = \$1 FOR UPDATE$/,
      result: result([
        pendingPayment({
          status: "COMPLETED",
          webhook_received: true,
          settled_at: new Date(),
        }),
      ]),
    },
    { match: /^COMMIT$/ },
  ]);

  const settlement = await settleCompletedPayment({
    dbPool: harness.pool,
    referenceNumber: "reference-1",
    hitpayPaymentId: "hitpay-1",
    paidAmount: "188.00",
  });

  assert.equal(settlement.alreadyCompleted, true);
  assert.equal(
    harness.queries.some((query) => query.sql.startsWith("UPDATE users")),
    false,
  );
  harness.assertFinished();
});

test("a late webhook records receipt without replaying fallback settlement", async () => {
  const harness = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM payment_requests WHERE reference_number = \$1 FOR UPDATE$/,
      result: result([
        pendingPayment({
          status: "COMPLETED",
          webhook_received: false,
          settled_at: new Date(),
        }),
      ]),
    },
    { match: /UPDATE payment_requests SET webhook_received = true/ },
    { match: /^COMMIT$/ },
  ]);

  const settlement = await settleCompletedPayment({
    dbPool: harness.pool,
    referenceNumber: "reference-1",
    hitpayPaymentId: "hitpay-1",
    paidAmount: "188.00",
    source: "webhook",
  });

  assert.equal(settlement.alreadyCompleted, true);
  assert.equal(
    harness.queries.some((query) => query.sql.startsWith("UPDATE users")),
    false,
  );
  harness.assertFinished();
});

test("amount mismatch rolls back before any financial write", async () => {
  const harness = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM payment_requests WHERE reference_number = \$1 FOR UPDATE$/,
      result: result([pendingPayment()]),
    },
    { match: /^ROLLBACK$/ },
  ]);

  await assert.rejects(
    settleCompletedPayment({
      dbPool: harness.pool,
      referenceNumber: "reference-1",
      hitpayPaymentId: "hitpay-1",
      paidAmount: "1.00",
    }),
    (error) =>
      error instanceof PaymentSettlementError &&
      error.code === "PAYMENT_AMOUNT_MISMATCH",
  );

  assert.equal(
    harness.queries.some((query) => query.sql.startsWith("UPDATE")),
    false,
  );
  harness.assertFinished();
});
