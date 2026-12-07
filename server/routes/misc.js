const express = require("express");
const router = express.Router();
const pool = require("../db");
const rateLimit = require("express-rate-limit");
const sendEmail = require("../utils/emailSender");
const { escapeHtml } = require("../utils/contentSecurity");
const { getDollarsPerCredit } = require("../utils/platformSettings");
const {
  getActiveCreditPricingTiers,
  serializeCreditPricingTiers,
} = require("../utils/creditPricing");

const supportRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler(_req, res) {
    return res.status(429).json({
      error: "Too many support requests. Please try again later.",
    });
  },
});

const SUPPORT_ISSUE_TYPES = new Set([
  "MISSING_CREDITS",
  "PAYMENT_FAILED",
  "BOOKING",
  "ACCOUNT_ACCESS",
  "CANCELLATION_REFUND",
  "OTHER",
]);

router.get("/credit-conversion", async (req, res) => {
  try {
    res.json({ dollars_per_credit: await getDollarsPerCredit() });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/credit-pricing", async (_req, res) => {
  try {
    const tiers = await getActiveCreditPricingTiers(pool);
    res.json({ tiers: serializeCreditPricingTiers(tiers) });
  } catch (error) {
    res.status(500).json({ error: "Unable to load credit pricing" });
  }
});

router.post("/support-requests", supportRequestLimiter, async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const email = typeof req.body?.email === "string"
    ? req.body.email.trim().toLowerCase()
    : "";
  const issueType = typeof req.body?.issue_type === "string"
    ? req.body.issue_type.trim().toUpperCase()
    : "";
  const paymentReference = typeof req.body?.payment_reference === "string"
    ? req.body.payment_reference.trim()
    : "";
  const message = typeof req.body?.message === "string"
    ? req.body.message.trim()
    : "";

  if (!name || name.length > 120) {
    return res.status(400).json({ error: "Enter your name" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255) {
    return res.status(400).json({ error: "Enter a valid email address" });
  }
  if (!SUPPORT_ISSUE_TYPES.has(issueType)) {
    return res.status(400).json({ error: "Select a valid issue type" });
  }
  if (!message || message.length > 3000) {
    return res.status(400).json({
      error: "Describe the issue in 3,000 characters or fewer",
    });
  }
  if (paymentReference.length > 120) {
    return res.status(400).json({ error: "Payment reference is too long" });
  }

  try {
    const inserted = await pool.query(
      `INSERT INTO customer_support_requests
         (name, email, issue_type, payment_reference, message)
       VALUES ($1, $2, $3, NULLIF($4, ''), $5)
       RETURNING support_request_id, created_at`,
      [name, email, issueType, paymentReference, message],
    );
    const request = inserted.rows[0];
    const reference = `JP-${String(request.support_request_id).padStart(6, "0")}`;

    try {
      await sendEmail(
        process.env.SUPPORT_EMAIL || "admin@juniorpass.sg",
        `[${reference}] New customer support request`,
        `<p>A customer submitted a support request.</p>
         <p><strong>Reference:</strong> ${escapeHtml(reference)}</p>
         <p><strong>Issue:</strong> ${escapeHtml(issueType.replaceAll("_", " "))}</p>
         <p><strong>Name:</strong> ${escapeHtml(name)}</p>
         <p><strong>Email:</strong> ${escapeHtml(email)}</p>
         <p><strong>Payment reference:</strong> ${escapeHtml(paymentReference || "Not provided")}</p>
         <p><strong>Message:</strong></p>
         <p>${escapeHtml(message).replaceAll("\n", "<br>")}</p>`,
      );
    } catch (emailError) {
      console.error("Unable to email support request", {
        supportRequestId: request.support_request_id,
        error: emailError.message,
      });
    }

    return res.status(201).json({
      message: "Your support request has been received.",
      reference,
    });
  } catch (error) {
    console.error("Unable to create support request", error.message);
    return res.status(500).json({ error: "Unable to submit your request" });
  }
});
const etagMiddleware = require("../middleware/etagMiddleware");
const cacheMiddleware = require("../middleware/cacheMiddleware");

router.use(etagMiddleware);

router.get("/getAllAgeGroups", cacheMiddleware, async (req, res) => {
  try {
    const ageGroups = await pool.query("SELECT * FROM ageGroups");
    return res.status(200).json(ageGroups.rows);
  } catch (error) {
    console.error("ERROR in /misc/getAllAgeGroups", error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get("/getAllPackages", cacheMiddleware, async (req, res) => {
  try {
    const packageTypes = await pool.query("SELECT * FROM packageTypes");
    return res.status(200).json(packageTypes.rows);
  } catch (error) {
    console.error("ERROR in /misc/getAllPackages", error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get("/getAllCategories", cacheMiddleware, async (req, res) => {
  try {
    const categories = await pool.query(
      `SELECT category_id AS id, name, slug, display_order
       FROM activity_categories
       WHERE is_active = true
       ORDER BY display_order ASC, name ASC`,
    );
    return res.status(200).json(categories.rows);
  } catch (error) {
    console.error("ERROR in /misc/getAllCategories", error.message);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
