const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const pool = require("../db");
const { AUTH_ROLES } = require("../constants/auth");
const authMiddleware = require("../middleware/authorization");
const authorization = authMiddleware.forRole(
  AUTH_ROLES.USER,
);
const adminAuthorization = authMiddleware.forRole(AUTH_ROLES.ADMIN);
const adminOnly = require("../middleware/adminOnly");
const sendEmail = require("../utils/emailSender");
const {
  referralInvitationEmail,
} = require("../utils/emailTemplate");
const { generateReferralCode } = require("../utils/referralGenerator");
const {
  REFERRAL_REWARD_CREDITS,
  ReferralRewardError,
  awardReferralForQualifyingBooking,
} = require("../services/referralRewards.service");

const REFERRAL_EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const referralEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user,
  handler: (_req, res) =>
    res.status(429).json({
      error: "Too many email requests. Please try again later.",
    }),
});

const normalizeRecipientEmail = (value) => String(value || "").trim().toLowerCase();
const normalizeRecipientName = (value) => String(value || "").trim();
const isValidEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const maskRecipientEmail = (value) => {
  const [localPart, domain] = String(value || "").split("@");
  if (!localPart || !domain) return "";

  return `${localPart.slice(0, 1)}${"•".repeat(Math.max(3, localPart.length - 1))}@${domain}`;
};

// Get user's referral info
router.get("/my-referral", authorization, async (req, res) => {
  try {
    const userId = req.user;

    // Get referral code
    const codeResult = await pool.query(
      "SELECT code FROM referral_codes WHERE user_id = $1",
      [userId],
    );

    let referralCode = null;
    if (codeResult.rows.length === 0) {
      referralCode = await generateReferralCode(userId);
    } else {
      referralCode = codeResult.rows[0].code;
    }

    // Get referral stats
    const stats = await pool.query(
      `
      SELECT
        COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed_referrals,
        COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending_referrals,
        COUNT(*) as total_referrals,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) * $2 as total_credits_earned
      FROM referrals
      WHERE referrer_id = $1
      `,
      [userId, REFERRAL_REWARD_CREDITS],
    );

    const [referrals, invitations, invitationCount] = await Promise.all([
      pool.query(
        `
        SELECT
          r.id,
          r.status,
          r.created_at,
          u.name as referee_name,
          u.email as referee_email,
          pending_booking.booking_id AS pending_booking_id,
          pending_booking.qualifies_at
        FROM referrals r
        JOIN users u ON r.referee_id = u.user_id
        LEFT JOIN LATERAL (
          SELECT
            b.booking_id,
            CASE
              WHEN COALESCE((b.policy_snapshot->>'refund_before_deadline_percent')::numeric, 100) = 0
               AND COALESCE((b.policy_snapshot->>'refund_after_deadline_percent')::numeric, 0) = 0
                THEN b.created_at
              WHEN COALESCE((b.policy_snapshot->>'refund_after_deadline_percent')::numeric, 0) = 0
                THEN b.start_date - make_interval(
                  hours => COALESCE((b.policy_snapshot->>'cancellation_notice_hours')::integer, 24)
                )
              ELSE b.start_date
            END AS qualifies_at
          FROM bookings b
          WHERE b.user_id = r.referee_id
            AND b.created_at >= r.created_at
            AND b.status = 'confirmed'
            AND COALESCE(b.refunded_credits, 0) = 0
            AND NOT EXISTS (
              SELECT 1 FROM refund_requests rr
              WHERE rr.booking_id = b.booking_id AND rr.status <> 'rejected'
            )
          ORDER BY b.created_at, b.booking_id
          LIMIT 1
        ) AS pending_booking ON TRUE
        WHERE r.referrer_id = $1
        ORDER BY r.created_at DESC
        LIMIT 10
        `,
        [userId],
      ),
      pool.query(
        `
        SELECT recipient_name, recipient_email, sent_at
        FROM referral_email_invitations
        WHERE sender_id = $1
          AND status = 'sent'
          AND NOT EXISTS (
            SELECT 1
            FROM referrals r
            JOIN users referee ON referee.user_id = r.referee_id
            WHERE r.referrer_id = referral_email_invitations.sender_id
              AND LOWER(referee.email) = referral_email_invitations.recipient_email
          )
        ORDER BY sent_at DESC
        LIMIT 10
        `,
        [userId],
      ),
      pool.query(
        `SELECT COUNT(*) AS sent_invitations
         FROM referral_email_invitations
         WHERE sender_id = $1
           AND status = 'sent'`,
        [userId],
      ),
    ]);

    const sentInvitations = Number(invitationCount.rows[0].sent_invitations);

    res.status(200).json({
      referral_code: referralCode,
      stats: {
        ...stats.rows[0],
        sent_invitations: sentInvitations,
      },
      reward_amount: REFERRAL_REWARD_CREDITS,
      recent_referrals: referrals.rows,
      recent_invitations: invitations.rows.map((invitation) => ({
        recipient_name: invitation.recipient_name,
        recipient_email: maskRecipientEmail(invitation.recipient_email),
        sent_at: invitation.sent_at,
      })),
    });
  } catch (error) {
    console.error("Error fetching referral info:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Register with referral code
router.post("/register-with-code", async (req, res) => {
  try {
    const { referral_code } = req.body;

    // Find referrer by code
    const codeResult = await pool.query(
      "SELECT user_id FROM referral_codes WHERE code = $1",
      [referral_code],
    );

    if (codeResult.rows.length === 0) {
      return res
        .status(400)
        .json({ error: "Invalid referral code", valid: false });
    }

    res.status(200).json({
      valid: true,
      referrer_id: codeResult.rows[0].user_id,
      message: "Valid referral code",
    });
  } catch (error) {
    console.error("Error validating referral code:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Create referral record after user registration
router.post("/create", authorization, async (req, res) => {
  try {
    const { referrer_id, referee_id: requestedRefereeId } = req.body;
    const referee_id = req.user;

    if (!referrer_id) {
      return res
        .status(400)
        .json({ error: "Missing referrer_id" });
    }
    if (requestedRefereeId && requestedRefereeId !== referee_id) {
      return res.status(403).json({ error: "Referee must match the signed-in user" });
    }
    if (referrer_id === referee_id) {
      return res.status(400).json({ error: "Self-referrals are not allowed" });
    }

    // The partial unique index on referee_id makes this race-safe: one user
    // can have only one pending/completed referral, even under concurrent calls.
    const referralResult = await pool.query(
      `
      INSERT INTO referrals (referrer_id, referee_id, status)
      VALUES ($1, $2, 'pending')
      ON CONFLICT (referee_id) WHERE status IN ('pending', 'completed')
      DO NOTHING
      RETURNING *
      `,
      [referrer_id, referee_id],
    );

    if (referralResult.rowCount === 0) {
      return res.status(409).json({ error: "Referral already exists" });
    }

    res.status(201).json({
      message: "Referral created",
      referral: referralResult.rows[0],
    });
  } catch (error) {
    console.error("Error creating referral:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Manually reconcile a referral against the referee's qualifying booking.
router.put(
  "/complete/:referralId",
  adminAuthorization,
  adminOnly,
  async (req, res) => {
  try {
    const { referralId } = req.params;
    const result = await awardReferralForQualifyingBooking({ referralId });

    res.status(200).json({
      message: result.alreadyCompleted
        ? "Referral was already completed"
        : "Referral completed successfully",
      idempotent: result.alreadyCompleted,
      reward_credits: result.rewardCredits || REFERRAL_REWARD_CREDITS,
    });
  } catch (error) {
    console.error("Error completing referral:", error.message);
    if (error instanceof ReferralRewardError) {
      const status = error.code === "REFERRAL_NOT_FOUND" ? 404 : 409;
      return res.status(status).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
  },
);

// Share referral link via email
router.post("/share-email", authorization, referralEmailLimiter, async (req, res) => {
  let invitationId = null;
  try {
    const userId = req.user;
    const email = normalizeRecipientEmail(req.body?.email);
    const recipientName = normalizeRecipientName(req.body?.recipient_name);

    if (!email || !recipientName || !isValidEmail(email)) {
      return res.status(400).json({ error: "Enter a valid recipient name and email" });
    }

    // Get referral code
    const codeResult = await pool.query(
      "SELECT code FROM referral_codes WHERE user_id = $1",
      [userId],
    );

    if (codeResult.rows.length === 0) {
      return res.status(400).json({ error: "Referral code not found" });
    }

    const referralCode = codeResult.rows[0].code;
    const referralLink = `https://www.juniorpass.sg/register?referral_code=${referralCode}`;

    // Get sender name
    const userResult = await pool.query(
      "SELECT name FROM users WHERE user_id = $1",
      [userId],
    );
    const senderName = userResult.rows[0]?.name;
    if (!senderName) {
      return res.status(404).json({ error: "Account not found" });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [String(userId), email],
      );

      const recentInvite = await db.query(
        `SELECT sent_at
         FROM referral_email_invitations
         WHERE sender_id = $1
           AND recipient_email = $2
           AND status IN ('pending', 'sent')
           AND sent_at > NOW() - INTERVAL '24 hours'
         ORDER BY sent_at DESC
         LIMIT 1
         FOR UPDATE`,
        [userId, email],
      );

      if (recentInvite.rowCount > 0) {
        await db.query("ROLLBACK");
        return res.status(429).json({
          error: "An invitation was sent recently. Please try again later.",
          retry_after_seconds: Math.max(
            1,
            Math.ceil(
              (REFERRAL_EMAIL_COOLDOWN_MS -
                (Date.now() - new Date(recentInvite.rows[0].sent_at).getTime())) /
                1000,
            ),
          ),
        });
      }

      const inserted = await db.query(
        `INSERT INTO referral_email_invitations
           (sender_id, recipient_email, recipient_name, referral_code, status)
         VALUES ($1, $2, $3, $4, 'pending')
         RETURNING referral_email_invitation_id`,
        [userId, email, recipientName.slice(0, 120), referralCode],
      );
      invitationId = inserted.rows[0].referral_email_invitation_id;
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }

    // Send email
    const emailContent = referralInvitationEmail({
      recipientName,
      senderName,
      referralCode,
      referralLink,
    });

    const emailResult = await sendEmail(
      email,
      `${senderName} invited you to join Junior Pass!`,
      emailContent,
    );

    await pool.query(
      `UPDATE referral_email_invitations
       SET status = 'sent', provider_message_id = $2, updated_at = NOW()
       WHERE referral_email_invitation_id = $1`,
      [invitationId, emailResult?.id || null],
    );

    res.status(200).json({
      message: "Referral link sent successfully",
      referral_code: referralCode,
    });
  } catch (error) {
    if (invitationId) {
      await pool.query(
        `UPDATE referral_email_invitations
         SET status = 'failed',
             failure_reason = $2,
             updated_at = NOW()
         WHERE referral_email_invitation_id = $1`,
        [invitationId, String(error.message || "Email delivery failed").slice(0, 500)],
      ).catch((auditError) =>
        console.error("Unable to record referral email failure:", auditError.message),
      );
    }
    console.error("Error sharing referral:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Get referral leaderboard (top referrers)
router.get("/leaderboard", async (req, res) => {
  try {
    const leaderboard = await pool.query(
      `
      SELECT
        u.user_id,
        u.name,
        u.display_picture,
        COUNT(r.id) as total_referrals,
        COUNT(CASE WHEN r.status = 'completed' THEN 1 END) as completed_referrals,
        COUNT(CASE WHEN r.status = 'completed' THEN 1 END) * $1 as total_credits_earned
      FROM users u
      LEFT JOIN referrals r ON u.user_id = r.referrer_id
      GROUP BY u.user_id, u.name, u.display_picture
      HAVING COUNT(r.id) > 0
      ORDER BY completed_referrals DESC, total_referrals DESC
      LIMIT 10
      `,
      [REFERRAL_REWARD_CREDITS],
    );

    res.status(200).json({
      leaderboard: leaderboard.rows,
    });
  } catch (error) {
    console.error("Error fetching leaderboard:", error.message);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
