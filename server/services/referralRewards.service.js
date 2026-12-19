const pool = require("../db");
const { AUTH_ROLES } = require("../constants/auth");
const { recordAuditEvent } = require("./auditLog.service");

const REFERRAL_REWARD_CREDITS = 2;
const REFERRAL_REWARD_INTERVAL_MS = 60 * 1000;

class ReferralRewardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReferralRewardError";
    this.code = code;
  }
}

async function lockUsers(client, userIds) {
  const ids = [...new Set(userIds)].sort();
  const result = await client.query(
    `SELECT user_id FROM users
     WHERE user_id = ANY($1::uuid[])
     ORDER BY user_id
     FOR UPDATE`,
    [ids],
  );
  if (result.rowCount !== ids.length) {
    throw new ReferralRewardError("USER_NOT_FOUND", "A referral wallet owner no longer exists");
  }
}

async function findQualifyingBooking(client, referral) {
  const result = await client.query(
    `SELECT b.booking_id
     FROM bookings b
     WHERE b.user_id = $1
       AND b.created_at >= $2
       AND b.status = 'confirmed'
       AND COALESCE(b.refunded_credits, 0) = 0
       AND NOT EXISTS (
         SELECT 1 FROM refund_requests rr
         WHERE rr.booking_id = b.booking_id AND rr.status <> 'rejected'
       )
       AND NOW() >= CASE
         WHEN COALESCE((b.policy_snapshot->>'refund_before_deadline_percent')::numeric, 100) = 0
          AND COALESCE((b.policy_snapshot->>'refund_after_deadline_percent')::numeric, 0) = 0
           THEN b.created_at
         WHEN COALESCE((b.policy_snapshot->>'refund_after_deadline_percent')::numeric, 0) = 0
           THEN b.start_date - make_interval(
             hours => COALESCE((b.policy_snapshot->>'cancellation_notice_hours')::integer, 24)
           )
         ELSE b.start_date
       END
     ORDER BY b.created_at, b.booking_id
     LIMIT 1
     FOR UPDATE OF b`,
    [referral.referee_id, referral.created_at],
  );
  return result.rows[0] || null;
}

async function awardReferralForQualifyingBooking({ dbPool = pool, referralId }) {
  const client = await dbPool.connect();
  try {
    await client.query("BEGIN");
    const referralResult = await client.query(
      `SELECT id, referrer_id, referee_id, status, created_at, rewarded_booking_id
       FROM referrals WHERE id = $1 FOR UPDATE`,
      [referralId],
    );
    if (referralResult.rowCount === 0) {
      throw new ReferralRewardError("REFERRAL_NOT_FOUND", "Referral not found");
    }
    const referral = referralResult.rows[0];
    if (referral.status === "completed") {
      await client.query("COMMIT");
      return { completed: true, alreadyCompleted: true, rewarded: false };
    }
    if (referral.status !== "pending") {
      throw new ReferralRewardError("REFERRAL_NOT_PENDING", `Referral is ${referral.status}`);
    }
    if (referral.referrer_id === referral.referee_id) {
      await client.query(
        "UPDATE referrals SET status = 'cancelled', updated_at = NOW() WHERE id = $1",
        [referral.id],
      );
      await client.query("COMMIT");
      return { completed: false, alreadyCompleted: false, rewarded: false };
    }

    const booking = await findQualifyingBooking(client, referral);
    if (!booking) {
      throw new ReferralRewardError(
        "NO_QUALIFYING_BOOKING",
        "The referred user does not yet have a confirmed, non-refundable booking",
      );
    }

    await lockUsers(client, [referral.referrer_id, referral.referee_id]);
    const completion = await client.query(
      `UPDATE referrals
       SET status = 'completed', completed_at = NOW(), rewarded_booking_id = $2,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [referral.id, booking.booking_id],
    );
    if (completion.rowCount === 0) {
      await client.query("COMMIT");
      return { completed: true, alreadyCompleted: true, rewarded: false };
    }

    const wallets = await client.query(
      `UPDATE users
       SET credit = CASE
             WHEN credit_expires_at IS NOT NULL AND credit_expires_at <= NOW() THEN $1
             ELSE COALESCE(credit, 0) + $1
           END,
           credit_expires_at = CASE
             WHEN credit_expires_at IS NULL OR credit_expires_at <= NOW()
               THEN NOW() + INTERVAL '90 days'
             ELSE credit_expires_at
           END
       WHERE user_id = ANY($2::uuid[])
       RETURNING user_id, credit`,
      [REFERRAL_REWARD_CREDITS, [referral.referrer_id, referral.referee_id]],
    );

    await client.query(
      `INSERT INTO transactions
         (parent_id, child_id, listing_id, used_credit, transaction_type, referral_id)
       VALUES ($1, NULL, NULL, $3, 'CREDIT', $4),
              ($2, NULL, NULL, $3, 'CREDIT', $4)`,
      [referral.referrer_id, referral.referee_id, REFERRAL_REWARD_CREDITS, referral.id],
    );
    await client.query(
      `INSERT INTO notifications (recipient_type, recipient_id, type, title, message, data)
       VALUES
         ($1, $2, 'referral_completed', 'Referral reward earned',
          'Your friend made a qualifying class booking. You earned 2 credits.',
          jsonb_build_object('reward_credits', $4::integer, 'referral_id', $5::integer, 'booking_id', $6::uuid)),
         ($1, $3, 'referral_bonus', 'Referral reward earned',
          'Your qualifying class booking unlocked 2 referral credits.',
          jsonb_build_object('reward_credits', $4::integer, 'referral_id', $5::integer, 'booking_id', $6::uuid))`,
      [AUTH_ROLES.USER, referral.referrer_id, referral.referee_id,
        REFERRAL_REWARD_CREDITS, referral.id, booking.booking_id],
    );

    for (const wallet of wallets.rows) {
      const after = Number(wallet.credit);
      await recordAuditEvent(client, {
        actorType: "system",
        action: "REFERRAL_CREDITS_AWARDED",
        entityType: "credit",
        entityId: wallet.user_id,
        before: { balance: after - REFERRAL_REWARD_CREDITS },
        after: { balance: after },
        metadata: {
          referral_id: referral.id,
          booking_id: booking.booking_id,
          credit_delta: REFERRAL_REWARD_CREDITS,
        },
      });
    }

    await client.query("COMMIT");
    return {
      completed: true,
      alreadyCompleted: false,
      rewarded: true,
      rewardCredits: REFERRAL_REWARD_CREDITS,
      bookingId: booking.booking_id,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function runReferralRewards({ dbPool = pool } = {}) {
  const referrals = await dbPool.query(
    "SELECT id FROM referrals WHERE status = 'pending' ORDER BY id LIMIT 100",
  );
  let rewarded = 0;
  for (const referral of referrals.rows) {
    try {
      const result = await awardReferralForQualifyingBooking({
        dbPool,
        referralId: referral.id,
      });
      if (result.rewarded) rewarded += 1;
    } catch (error) {
      if (error.code !== "NO_QUALIFYING_BOOKING") throw error;
    }
  }
  return { checked: referrals.rowCount, rewarded };
}

const shouldRunReferralRewards = (env = process.env) =>
  env.REFERRAL_REWARDS_ENABLED === "true" ||
  (["staging", "production"].includes(env.NODE_ENV) &&
    env.REFERRAL_REWARDS_ENABLED !== "false");

function startReferralRewardScheduler({ run = runReferralRewards, env = process.env } = {}) {
  if (!shouldRunReferralRewards(env)) return () => {};
  let stopped = false;
  let running = false;
  const execute = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await run();
      if (result.rewarded > 0) console.log(`Referral rewards issued: ${result.rewarded}`);
    } catch (error) {
      console.error("Referral reward scheduler failed:", error.message);
    } finally {
      running = false;
    }
  };
  const initial = setTimeout(execute, 5000);
  const interval = setInterval(execute, REFERRAL_REWARD_INTERVAL_MS);
  initial.unref?.();
  interval.unref?.();
  return () => {
    stopped = true;
    clearTimeout(initial);
    clearInterval(interval);
  };
}

module.exports = {
  REFERRAL_REWARD_CREDITS,
  ReferralRewardError,
  awardReferralForQualifyingBooking,
  runReferralRewards,
  shouldRunReferralRewards,
  startReferralRewardScheduler,
};
