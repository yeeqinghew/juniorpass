const express = require("express");
const router = express.Router();
const { AUTH_ROLES } = require("../constants/auth");
const fetch = require("node-fetch");
const pool = require("../db");
const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");
const querystring = require("querystring");
const authorization = require("../middleware/authorization").forRole(
  AUTH_ROLES.USER,
);
const {
  calculateCreditPrice,
  getActiveCreditPricingTiers,
} = require("../utils/creditPricing");
const {
  PaymentSettlementError,
  settleCompletedPayment,
} = require("../services/paymentSettlement.service");
const { getPaymentRedirectUrl } = require("../utils/paymentRedirect");
const { sendPaymentReceipt } = require("../services/customerDocuments.service");
const {
  completeWebhookEvent,
  recordWebhookEvent,
} = require("../services/paymentWebhookAudit.service");
const {
  getFirstTopupEligibility,
  getFirstTopupOffer,
  isFirstTopupPromotionEnabled,
} = require("../services/firstTopupOffers.service");

const hitpaySandboxApiKey = process.env.HITPAY_SANDBOX_API_KEY;
const hitpaySandboxSecretKey = process.env.HITPAY_SANDBOX_SECRET_KEY;

const handlePaymentRoute = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (error) {
    console.error("Payment route error:", error);
    if (res.headersSent) return next(error);
    return res.status(500).json({ error: "Unable to process payment request" });
  }
};

function formatSGDateTime(date) {
  // Convert to Singapore time (GMT+8)
  const sgOffset = 8 * 60; // in minutes
  const localOffset = date.getTimezoneOffset(); // in minutes
  const diff = sgOffset + localOffset;

  const sgTime = new Date(date.getTime() + diff * 60 * 1000);

  const pad = (n) => n.toString().padStart(2, "0");

  const year = sgTime.getFullYear();
  const month = pad(sgTime.getMonth() + 1);
  const day = pad(sgTime.getDate());
  const hours = pad(sgTime.getHours());
  const minutes = pad(sgTime.getMinutes());
  const seconds = pad(sgTime.getSeconds());

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

router.get(
  "/topup-options",
  authorization,
  handlePaymentRoute(async (req, res) => {
    const eligibility = await getFirstTopupEligibility(pool, req.user);
    res.json(eligibility);
  }),
);

router.post(
  "/topup-prompt/dismiss",
  authorization,
  handlePaymentRoute(async (req, res) => {
    const result = await pool.query(
      `UPDATE users
       SET hide_first_topup_promo = TRUE, updated_at = NOW()
       WHERE user_id = $1
       RETURNING user_id`,
      [req.user],
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "User not found" });
    }
    return res.json({ dismissed: true });
  }),
);

// Initiates one checkout at a time. The user row lock makes first-top-up
// eligibility and checkout creation atomic across browser tabs.
router.post(
  "/init",
  authorization,
  handlePaymentRoute(async (req, res) => {
    const credits = Number(req.body.credits);
    const offerCode = req.body.offer_code
      ? String(req.body.offer_code).trim()
      : null;
    const offer = offerCode ? await getFirstTopupOffer(pool, offerCode) : null;
    if (offerCode && !offer) {
      return res.status(400).json({ error: "This top-up offer is invalid" });
    }
    if (offer && credits !== offer.credits) {
      return res.status(400).json({ error: "This top-up offer does not match the selected credits" });
    }

    const pricingTiers = offer ? null : await getActiveCreditPricingTiers(pool);
    const amount = offer
      ? ((offer.credits * offer.rateInCents) / 100).toFixed(2)
      : calculateCreditPrice(credits, pricingTiers);
    if (!amount) {
      return res
        .status(400)
        .json({ error: "Credits must be a positive whole number" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Settlement locks payment rows before the wallet row. Clean up expired
      // checkouts first to preserve that same lock order and avoid deadlocks.
      await client.query(
        `UPDATE payment_requests
         SET status = 'FAILED', updated_at = NOW()
         WHERE user_id = $1
           AND status = 'PENDING'
           AND created_at <= NOW() - INTERVAL '15 minutes'`,
        [req.user],
      );

      const userResult = await client.query(
        `SELECT user_id, email, name
         FROM users WHERE user_id = $1
         FOR UPDATE`,
        [req.user],
      );
      if (userResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "User not found" });
      }
      const { user_id, email, name } = userResult.rows[0];

      const paymentState = await client.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM payment_requests
             WHERE user_id = $1 AND status = 'COMPLETED'
           ) AS has_completed_topup,
           EXISTS (
             SELECT 1 FROM payment_requests
             WHERE user_id = $1 AND status = 'PENDING'
           ) AS has_active_checkout`,
        [user_id],
      );
      if (paymentState.rows[0].has_active_checkout) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "You already have an active top-up checkout. Please complete or close it before starting another.",
        });
      }
      if (offer && paymentState.rows[0].has_completed_topup) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "First top-up offers are only available before your first completed top-up.",
        });
      }
      if (offer && !(await isFirstTopupPromotionEnabled(client))) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "The first top-up promotion is currently paused.",
        });
      }

      const ref_num = uuidv4();
      const expiryDate = formatSGDateTime(new Date(Date.now() + 10 * 60 * 1000));

      // Determine webhook URL based on environment.
      let webhookUrl;
      const nodeEnv = process.env.NODE_ENV || "development";

      if (process.env.WEBHOOK_URL) {
        webhookUrl = process.env.WEBHOOK_URL;
      } else {
        switch (nodeEnv) {
          case "production":
            webhookUrl = process.env.PRODUCTION_URL
              ? `${process.env.PRODUCTION_URL}/payment/webhook`
              : "https://api.juniorpass.sg/payment/webhook";
            break;
          case "staging":
            webhookUrl = process.env.STAGING_URL
              ? `${process.env.STAGING_URL}/payment/webhook`
              : "https://juniorpass-staging.up.railway.app/payment/webhook";
            break;
          default:
            webhookUrl = process.env.NGROK_URL
              ? `${process.env.NGROK_URL}/payment/webhook`
              : "https://063e-116-15-191-147.ngrok-free.app/payment/webhook";
        }
      }

      const resp = await fetch(
        "https://api.sandbox.hit-pay.com/v1/payment-requests",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-BUSINESS-API-KEY": hitpaySandboxApiKey,
          },
          body: JSON.stringify({
            amount,
            currency: "SGD",
            email,
            purpose: "",
            name,
            reference_number: ref_num,
            description: offer ? "First top-up offer" : "Top up store credit",
            redirect_url: getPaymentRedirectUrl(req),
            webhook: webhookUrl,
            expiry_date: expiryDate,
          }),
        },
      );

      const response = await resp.json();
      if (!resp.ok || !response.id || !response.url) {
        await client.query("ROLLBACK");
        console.error("HitPay payment-request creation failed:", {
          status: resp.status,
          error: response.error || response.message || response,
        });
        return res.status(502).json({
          error: "Unable to create payment request. Please try again shortly.",
        });
      }

      await client.query(
        `INSERT INTO payment_requests
          (user_id, amount, credits, topup_offer_code, reference_number, hitpay_payment_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [user_id, amount, credits, offerCode, ref_num, response.id],
      );
      await client.query("COMMIT");

      return res.status(200).json({
        id: response.id,
        url: response.url,
        reference_number: ref_num,
        amount,
        credits,
        offer_code: offerCode,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") {
        return res.status(409).json({ error: "This first top-up offer has already been claimed" });
      }
      throw error;
    } finally {
      client.release();
    }
  }),
);

// updates payment and credit if successful.
const safelyRecordWebhookEvent = async (details) => {
  try {
    return await recordWebhookEvent(details);
  } catch (error) {
    console.error(
      "Unable to write payment webhook audit event:",
      error.message,
    );
    return null;
  }
};

const safelyCompleteWebhookEvent = async (eventId, details) => {
  try {
    await completeWebhookEvent(eventId, details);
  } catch (error) {
    console.error(
      "Unable to update payment webhook audit event:",
      error.message,
    );
  }
};

router.post("/webhook", async (req, res) => {
  const secret = hitpaySandboxSecretKey;

  // req.body is a Buffer, convert to string first
  const rawBodyString = req.body.toString("utf8");

  // Parse the body to extract parameters
  const parsed = querystring.parse(rawBodyString);

  const receivedHmac = parsed.hmac;

  if (!receivedHmac) {
    console.error("❌ No HMAC received");
    await safelyRecordWebhookEvent({
      parsed,
      signatureValid: false,
      processingStatus: "REJECTED",
      responseCode: 400,
      errorCode: "MISSING_HMAC",
    });
    return res.status(400).send("Bad Request - No HMAC");
  }

  // Step 1: Remove the hmac parameter
  const { hmac, ...dataWithoutHmac } = parsed;

  // Step 2: Sort keys alphabetically
  const sortedKeys = Object.keys(dataWithoutHmac).sort();

  // Step 3: Concatenate keys and values WITHOUT "&" and "=" separators
  let concatenatedString = "";
  for (const key of sortedKeys) {
    concatenatedString += key + dataWithoutHmac[key];
  }

  // Step 4: Calculate HMAC using the concatenated string
  const calculatedHmac = crypto
    .createHmac("sha256", secret)
    .update(concatenatedString)
    .digest("hex");

  const calculatedBuffer = Buffer.from(calculatedHmac, "utf8");
  const receivedBuffer = Buffer.from(String(receivedHmac), "utf8");
  const signatureValid =
    calculatedBuffer.length === receivedBuffer.length &&
    crypto.timingSafeEqual(calculatedBuffer, receivedBuffer);

  if (!signatureValid) {
    console.error("❌ Invalid HMAC!");
    await safelyRecordWebhookEvent({
      parsed,
      signatureValid: false,
      processingStatus: "REJECTED",
      responseCode: 401,
      errorCode: "INVALID_HMAC",
    });
    return res.status(401).send("Unauthorized");
  }

  const { payment_request_id, reference_number, amount, status } = parsed;
  const webhookEventId = await safelyRecordWebhookEvent({
    parsed,
    signatureValid: true,
    processingStatus: "RECEIVED",
  });
  try {
    const normalisedStatus = String(status).toLowerCase();
    if (normalisedStatus === "completed") {
      const settlement = await settleCompletedPayment({
        hitpayPaymentId: payment_request_id, // Use payment_request_id, not payment_id
        referenceNumber: reference_number,
        paidAmount: amount,
        source: "webhook",
      });
      try {
        await sendPaymentReceipt({
          paymentRequestId: settlement.paymentRequestId,
          automatic: true,
        });
      } catch (emailError) {
        console.error(
          `Payment ${settlement.paymentRequestId} settled but its receipt email failed:`,
          emailError.message,
        );
      }
      await safelyCompleteWebhookEvent(webhookEventId, {
        processingStatus: "PROCESSED",
        responseCode: 200,
      });
    } else if (
      ["failed", "cancelled", "canceled", "expired"].includes(normalisedStatus)
    ) {
      const failedPayment = await pool.query(
        `UPDATE payment_requests
         SET status = 'FAILED', webhook_received = TRUE, updated_at = NOW()
         WHERE reference_number = $1
           AND hitpay_payment_id = $2
           AND status IN ('PENDING', 'FAILED')
         RETURNING request_id`,
        [reference_number, payment_request_id],
      );
      if (failedPayment.rowCount === 0) {
        const existingPayment = await pool.query(
          `SELECT status
           FROM payment_requests
           WHERE reference_number = $1 AND hitpay_payment_id = $2`,
          [reference_number, payment_request_id],
        );
        if (existingPayment.rowCount === 0) {
          await safelyCompleteWebhookEvent(webhookEventId, {
            processingStatus: "REJECTED",
            responseCode: 400,
            errorCode: "PAYMENT_NOT_FOUND",
          });
          return res.status(400).send("Unknown payment request");
        }
        await safelyCompleteWebhookEvent(webhookEventId, {
          processingStatus: "IGNORED",
          responseCode: 200,
          errorCode: "PAYMENT_ALREADY_COMPLETED",
        });
        return res.status(200).send("OK");
      }
      await safelyCompleteWebhookEvent(webhookEventId, {
        processingStatus: "PROCESSED",
        responseCode: 200,
      });
    } else {
      await pool.query(
        `UPDATE payment_requests
         SET webhook_received = TRUE, updated_at = NOW()
         WHERE reference_number = $1 AND hitpay_payment_id = $2`,
        [reference_number, payment_request_id],
      );
      await safelyCompleteWebhookEvent(webhookEventId, {
        processingStatus: "IGNORED",
        responseCode: 200,
      });
    }
  } catch (error) {
    console.error("❌ Error processing webhook:", error);
    if (error instanceof PaymentSettlementError) {
      await safelyCompleteWebhookEvent(webhookEventId, {
        processingStatus: "REJECTED",
        responseCode: 400,
        errorCode: error.code || "INVALID_SETTLEMENT",
      });
      return res.status(400).send("Invalid payment settlement data");
    }
    await safelyCompleteWebhookEvent(webhookEventId, {
      processingStatus: "FAILED",
      responseCode: 500,
      errorCode: "PROCESSING_ERROR",
    });
    // A transient database failure must remain retryable by HitPay.
    return res.status(500).send("Unable to settle payment");
  }

  // Respond after processing to ensure DB is updated before frontend polls
  res.status(200).send("OK");
});

// polls for frontend status checking.
router.get("/status/:reference_number", authorization, async (req, res) => {
  const { reference_number } = req.params;

  try {
    const result = await pool.query(
      `SELECT status, webhook_received, updated_at
       FROM payment_requests
       WHERE reference_number = $1 AND user_id = $2`,
      [reference_number, req.user],
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Not found" });
    }

    const data = result.rows[0];

    res.json(data);
  } catch (err) {
    console.error("❌ Status check error:", err);
    res.status(500).send("Error checking status");
  }
});

// fallback when webhook fails (manual confirmation).
router.get("/verify/:reference_number", authorization, async (req, res) => {
  const { reference_number } = req.params;

  try {
    // Get payment request ID from DB
    const result = await pool.query(
      `SELECT user_id, hitpay_payment_id, status FROM payment_requests
       WHERE reference_number = $1 AND user_id = $2`,
      [reference_number, req.user],
    );

    if (result.rowCount === 0) {
      console.error(
        `❌ Payment request not found for reference: ${reference_number}`,
      );
      return res.status(404).json({ error: "Payment request not found" });
    }

    const { user_id, hitpay_payment_id, status } = result.rows[0];

    // Either webhook settlement or fallback verification can complete it.
    if (status && status.toUpperCase() === "COMPLETED") {
      return res.status(200).json({ status: "COMPLETED" });
    }

    // Keep the external request outside the database settlement transaction so
    // row locks are held only for local writes.
    let response;
    try {
      response = await fetch(
        `https://api.sandbox.hit-pay.com/v1/payment-requests/${hitpay_payment_id}`,
        {
          method: "GET",
          headers: {
            "X-BUSINESS-API-KEY": hitpaySandboxApiKey,
          },
        },
      );
    } catch (fetchError) {
      console.error("❌ HitPay API error:", fetchError.message);
      return res.status(200).json({ status: status || "PENDING" });
    }

    if (!response.ok) {
      console.error(`❌ HitPay API returned status ${response.status}`);
      return res.status(200).json({ status: status || "PENDING" });
    }

    const data = await response.json();

    if (data.status === "completed") {
      const settlement = await settleCompletedPayment({
        hitpayPaymentId: data.id,
        referenceNumber: reference_number,
        paidAmount: data.amount,
        expectedUserId: user_id,
        source: "verification",
      });
      try {
        await sendPaymentReceipt({
          paymentRequestId: settlement.paymentRequestId,
          automatic: true,
        });
      } catch (emailError) {
        console.error(
          `Payment ${settlement.paymentRequestId} settled but its receipt email failed:`,
          emailError.message,
        );
      }
      return res.status(200).json({ status: "COMPLETED" });
    }

    return res.status(200).json({ status: data.status });
  } catch (err) {
    console.error("❌ Error in verify endpoint:", err);
    res.status(500).send("Error verifying payment");
  }
});

module.exports = router;
