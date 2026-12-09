const pool = require("../db");
const { recordAuditEvent } = require("./auditLog.service");
const { AUTH_ROLES } = require("../constants/auth");

class PaymentSettlementError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PaymentSettlementError";
    this.code = code;
  }
}

function amountsMatch(received, expected) {
  const receivedAmount = Number(received);
  const expectedAmount = Number(expected);
  return (
    Number.isFinite(receivedAmount) &&
    Number.isFinite(expectedAmount) &&
    receivedAmount.toFixed(2) === expectedAmount.toFixed(2)
  );
}

async function lockUsers(client, userIds) {
  const uniqueUserIds = [...new Set(userIds)].sort();
  const result = await client.query(
    `SELECT user_id
     FROM users
     WHERE user_id = ANY($1::uuid[])
     ORDER BY user_id
     FOR UPDATE`,
    [uniqueUserIds],
  );

  if (result.rowCount !== uniqueUserIds.length) {
    throw new PaymentSettlementError(
      "USER_NOT_FOUND",
      "A wallet owner required for settlement no longer exists",
    );
  }
}

async function insertPaymentCompletedNotification(client, payment) {
  await client.query(
    `INSERT INTO notifications
       (recipient_type, recipient_id, type, title, message, data)
     VALUES
       ($1, $2, 'payment_completed', 'Credits added',
        $3::integer || ' credits were added to your wallet.',
        jsonb_build_object(
          'credits', $3::integer,
          'payment_request_id', $4::uuid,
          'reference_number', $5::uuid
        ))`,
    [
      AUTH_ROLES.USER,
      payment.user_id,
      payment.credits,
      payment.request_id,
      payment.reference_number,
    ],
  );
}

async function settleCompletedPayment({
  dbPool = pool,
  referenceNumber,
  hitpayPaymentId,
  paidAmount,
  expectedUserId,
  source = "webhook",
}) {
  const client = await dbPool.connect();

  try {
    await client.query("BEGIN");

    // The payment row is always the first lock acquired. The webhook and the
    // fallback verifier therefore serialize on one idempotency record.
    const paymentResult = await client.query(
      `SELECT request_id, user_id, amount, credits, reference_number,
              hitpay_payment_id, topup_offer_code, status, webhook_received, settled_at,
              created_at
       FROM payment_requests
       WHERE reference_number = $1
       FOR UPDATE`,
      [referenceNumber],
    );

    if (paymentResult.rowCount === 0) {
      throw new PaymentSettlementError(
        "PAYMENT_NOT_FOUND",
        "Payment request not found",
      );
    }

    const payment = paymentResult.rows[0];

    if (payment.hitpay_payment_id !== hitpayPaymentId) {
      throw new PaymentSettlementError(
        "PAYMENT_ID_MISMATCH",
        "HitPay payment identifier does not match the stored request",
      );
    }
    if (expectedUserId && payment.user_id !== expectedUserId) {
      throw new PaymentSettlementError(
        "PAYMENT_OWNER_MISMATCH",
        "Payment request does not belong to the signed-in user",
      );
    }
    if (!amountsMatch(paidAmount, payment.amount)) {
      throw new PaymentSettlementError(
        "PAYMENT_AMOUNT_MISMATCH",
        "Paid amount does not match the stored payment request",
      );
    }

    if (String(payment.status).toUpperCase() === "COMPLETED") {
      if (source === "webhook" && !payment.webhook_received) {
        await client.query(
          `UPDATE payment_requests
           SET webhook_received = true, updated_at = NOW()
           WHERE request_id = $1`,
          [payment.request_id],
        );
      }
      await client.query("COMMIT");
      return {
        completed: true,
        alreadyCompleted: true,
        paymentRequestId: payment.request_id,
        referralRewarded: false,
      };
    }

    await lockUsers(client, [payment.user_id]);

    await client.query(
      `UPDATE payment_requests
       SET status = 'COMPLETED',
           webhook_received = webhook_received OR $2,
           settled_at = NOW(),
           updated_at = NOW()
       WHERE request_id = $1`,
      [payment.request_id, source === "webhook"],
    );

    const walletResult = await client.query(
      `UPDATE users
       SET credit = CASE
             WHEN credit_expires_at IS NOT NULL AND credit_expires_at <= NOW()
               THEN $1
             ELSE COALESCE(credit, 0) + $1
           END,
           credit_expires_at = LEAST(
             NOW() + INTERVAL '365 days',
             CASE
               WHEN credit_expires_at IS NULL OR credit_expires_at <= NOW()
                 THEN NOW() + INTERVAL '90 days'
               ELSE credit_expires_at + INTERVAL '90 days'
             END
           )
       WHERE user_id = $2
       RETURNING credit`,
      [payment.credits, payment.user_id],
    );

    await client.query(
      `INSERT INTO transactions
         (parent_id, child_id, listing_id, used_credit, transaction_type,
          payment_request_id)
       VALUES ($1, NULL, NULL, $2, 'CREDIT', $3)`,
      [payment.user_id, payment.credits, payment.request_id],
    );
    const walletCredit = Number(walletResult.rows[0].credit);
    await recordAuditEvent(client, {
      actorType: "system",
      action: "TOP_UP_CREDITS_APPLIED",
      entityType: "credit",
      entityId: payment.user_id,
      before: { balance: walletCredit - Number(payment.credits) },
      after: { balance: walletCredit },
      metadata: {
        payment_request_id: payment.request_id,
        credit_delta: Number(payment.credits),
        topup_offer_code: payment.topup_offer_code,
        source,
      },
    });

    // This notification is part of the same locked transaction as the wallet
    // update, so settlement retries cannot create duplicate success messages.
    await insertPaymentCompletedNotification(client, payment);

    await client.query("COMMIT");
    return {
      completed: true,
      alreadyCompleted: false,
      paymentRequestId: payment.request_id,
      walletCredit,
      referralRewarded: false,
    };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Payment settlement rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  PaymentSettlementError,
  amountsMatch,
  settleCompletedPayment,
};
