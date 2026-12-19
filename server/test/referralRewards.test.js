const test = require("node:test");
const assert = require("node:assert/strict");

const {
  REFERRAL_REWARD_CREDITS,
  ReferralRewardError,
  awardReferralForQualifyingBooking,
  shouldRunReferralRewards,
} = require("../services/referralRewards.service");

const REFERRER = "11111111-1111-4111-a111-111111111111";
const REFEREE = "22222222-2222-4222-a222-222222222222";
const BOOKING = "33333333-3333-4333-a333-333333333333";

const result = (rows = []) => ({ rows, rowCount: rows.length });

function scriptedPool(steps) {
  const queries = [];
  const client = {
    async query(sql, params) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      const step = steps.shift();
      assert.ok(step, `Unexpected query: ${normalized}`);
      assert.match(normalized, step.match);
      step.check?.(params, normalized);
      return step.result || result();
    },
    release() {},
  };
  return { connect: async () => client, queries, steps };
}

test("awards exactly two credits to both wallets for one non-refundable booking", async () => {
  const pool = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM referrals WHERE id = \$1 FOR UPDATE$/,
      result: result([{
        id: 7,
        referrer_id: REFERRER,
        referee_id: REFEREE,
        status: "pending",
        created_at: new Date("2026-01-01T00:00:00Z"),
      }]),
    },
    {
      match: /FROM bookings b .*rr.status <> 'rejected'.*refund_before_deadline_percent.*refund_after_deadline_percent.*FOR UPDATE OF b$/,
      result: result([{ booking_id: BOOKING }]),
    },
    {
      match: /FROM users .*ORDER BY user_id FOR UPDATE$/,
      check(params) {
        assert.deepEqual(params[0], [REFERRER, REFEREE].sort());
      },
      result: result([{ user_id: REFERRER }, { user_id: REFEREE }]),
    },
    { match: /UPDATE referrals SET status = 'completed'.*rewarded_booking_id = \$2/, result: result([{ id: 7 }]) },
    {
      match: /UPDATE users SET credit = CASE .*WHERE user_id = ANY/,
      check(params) { assert.equal(params[0], 2); },
      result: result([
        { user_id: REFERRER, credit: 12 },
        { user_id: REFEREE, credit: 7 },
      ]),
    },
    {
      match: /INSERT INTO transactions .*referral_id/,
      check(params) { assert.equal(params[2], 2); },
    },
    { match: /INSERT INTO notifications/ },
    { match: /INSERT INTO audit_events/ },
    { match: /INSERT INTO audit_events/ },
    { match: /^COMMIT$/ },
  ]);

  const awarded = await awardReferralForQualifyingBooking({ dbPool: pool, referralId: 7 });
  assert.equal(REFERRAL_REWARD_CREDITS, 2);
  assert.equal(awarded.rewarded, true);
  assert.equal(awarded.bookingId, BOOKING);
  assert.equal(pool.steps.length, 0);
});

test("does not award before a confirmed booking becomes non-refundable", async () => {
  const pool = scriptedPool([
    { match: /^BEGIN$/ },
    {
      match: /FROM referrals WHERE id = \$1 FOR UPDATE$/,
      result: result([{
        id: 7,
        referrer_id: REFERRER,
        referee_id: REFEREE,
        status: "pending",
        created_at: new Date(),
      }]),
    },
    { match: /FROM bookings b/, result: result() },
    { match: /^ROLLBACK$/ },
  ]);

  await assert.rejects(
    awardReferralForQualifyingBooking({ dbPool: pool, referralId: 7 }),
    (error) => error instanceof ReferralRewardError && error.code === "NO_QUALIFYING_BOOKING",
  );
  assert.equal(pool.queries.some(({ sql }) => sql.startsWith("UPDATE users")), false);
});

test("scheduler defaults on in deployed environments and supports an explicit override", () => {
  assert.equal(shouldRunReferralRewards({ NODE_ENV: "production" }), true);
  assert.equal(shouldRunReferralRewards({ NODE_ENV: "staging" }), true);
  assert.equal(shouldRunReferralRewards({ NODE_ENV: "production", REFERRAL_REWARDS_ENABLED: "false" }), false);
  assert.equal(shouldRunReferralRewards({ NODE_ENV: "development" }), false);
  assert.equal(shouldRunReferralRewards({ NODE_ENV: "development", REFERRAL_REWARDS_ENABLED: "true" }), true);
});
