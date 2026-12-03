const express = require("express");
const router = express.Router();
const pool = require("../db");
const bcrypt = require("bcryptjs");
const { AUTH_ROLES } = require("../constants/auth");
const etagMiddleware = require("../middleware/etagMiddleware");
const authorization = require("../middleware/authorization").forRole(
  AUTH_ROLES.ADMIN,
);
const adminOnly = require("../middleware/adminOnly");
const sendEmail = require("../utils/emailSender");
const crypto = require("crypto");
const { getDollarsPerCredit } = require("../utils/platformSettings");
const {
  CREDIT_PRICING_SETTING_KEYS,
  getActiveCreditPricingTiers,
  getCreditPricingTier,
  serializeCreditPricingTiers,
} = require("../utils/creditPricing");
const { issueAuthSession, revokeAuthSession } = require("../utils/authSession");
const { adminLoginLimiter } = require("../middleware/authRateLimiters");
const redisClient = require("../utils/redisClient");
const { listAdminBookings } = require("../services/adminBookings.service");
const {
  recordAuditEvent,
  requestAuditId,
} = require("../services/auditLog.service");
const { escapeHtml } = require("../utils/contentSecurity");
const { parseCategoryIds } = require("../utils/categories");
const {
  FIRST_TOPUP_PROMOTION_SETTING_KEY,
  FIRST_TOPUP_OFFERS,
  FIRST_TOPUP_PACKAGE_SETTING_KEYS,
  getFirstTopupOffers,
  isFirstTopupPromotionEnabled,
  serializeFirstTopupOffer,
} = require("../services/firstTopupOffers.service");

const ADMIN_BOOKING_STATUSES = new Set([
  "all",
  "upcoming",
  "in_progress",
  "completed",
  "cancelled",
]);
const LISTING_AGE_GROUPS = new Set([
  "infant",
  "toddler",
  "preschooler",
  "above-7",
]);

const parsePositiveInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, maximum);
};

router.use(etagMiddleware);

router.get(
  "/settings/credit-conversion",
  authorization,
  adminOnly,
  async (req, res) => {
    try {
      const dollarsPerCredit = await getDollarsPerCredit();
      const upcoming = await pool.query(
        `SELECT new_value, effective_from
         FROM platform_setting_history
         WHERE setting_key = 'partner_dollars_per_credit'
           AND effective_from > NOW()
         ORDER BY effective_from ASC`,
      );
      const history = await pool.query(
        `SELECT old_value, new_value, effective_from, changed_at, changed_by
         FROM platform_setting_history
         WHERE setting_key = 'partner_dollars_per_credit'
         ORDER BY effective_from DESC, history_id DESC
         LIMIT 50`,
      );
      res.json({
        dollars_per_credit: dollarsPerCredit,
        upcoming_rates: upcoming.rows.map((row) => ({
          dollars_per_credit: Number(row.new_value),
          effective_from: row.effective_from,
        })),
        history: history.rows.map((row) => ({
          old_value: row.old_value == null ? null : Number(row.old_value),
          new_value: Number(row.new_value),
          effective_from: row.effective_from,
          changed_at: row.changed_at,
          changed_by: row.changed_by,
        })),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  },
);

router.put(
  "/settings/credit-conversion",
  authorization,
  adminOnly,
  async (req, res) => {
    const dollarsPerCredit = Number(req.body.dollars_per_credit);
    const effectiveFrom = req.body.effective_from
      ? new Date(req.body.effective_from)
      : new Date();
    if (!Number.isFinite(dollarsPerCredit) || dollarsPerCredit <= 0) {
      return res.status(400).json({ error: "Rate must be greater than zero" });
    }
    if (Number.isNaN(effectiveFrom.getTime())) {
      return res.status(400).json({ error: "Invalid effective date" });
    }

    try {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const oldResult = await db.query(
          `SELECT new_value
           FROM platform_setting_history
           WHERE setting_key = 'partner_dollars_per_credit'
             AND effective_from <= $1
           ORDER BY effective_from DESC, history_id DESC
           LIMIT 1`,
          [effectiveFrom],
        );
        const result = await db.query(
          `INSERT INTO platform_setting_history
             (setting_key, old_value, new_value, changed_by, effective_from)
           VALUES ('partner_dollars_per_credit', $1, $2, $3, $4)
           RETURNING new_value, effective_from, changed_at`,
          [
            oldResult.rows[0]?.new_value || null,
            dollarsPerCredit,
            req.user,
            effectiveFrom,
          ],
        );
        await recordAuditEvent(db, {
          actorType: AUTH_ROLES.ADMIN,
          actorId: req.user,
          action: "CONVERSION_RATE_CHANGED",
          entityType: "conversion_rate",
          entityId: "partner_dollars_per_credit",
          before: { dollars_per_credit: oldResult.rows[0]?.new_value || null },
          after: {
            dollars_per_credit: result.rows[0].new_value,
            effective_from: result.rows[0].effective_from,
          },
          requestId: requestAuditId(req),
        });
        await db.query("COMMIT");
        res.json({
          old_value:
            oldResult.rows[0]?.new_value == null
              ? null
              : Number(oldResult.rows[0].new_value),
          dollars_per_credit: Number(result.rows[0].new_value),
          effective_from: result.rows[0].effective_from,
          updated_at: result.rows[0].changed_at,
        });
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  },
);

router.get(
  "/settings/credit-pricing",
  authorization,
  adminOnly,
  async (_req, res) => {
    try {
      const [activeTiers, upcoming, history] = await Promise.all([
        getActiveCreditPricingTiers(pool),
        pool.query(
          `SELECT setting_key, new_value, effective_from, changed_at
           FROM platform_setting_history
           WHERE setting_key = ANY($1::text[])
             AND effective_from > NOW()
           ORDER BY effective_from ASC, setting_key ASC`,
          [CREDIT_PRICING_SETTING_KEYS],
        ),
        pool.query(
          `SELECT setting_key, old_value, new_value, effective_from,
                  changed_at, changed_by
           FROM platform_setting_history
           WHERE setting_key = ANY($1::text[])
           ORDER BY effective_from DESC, history_id DESC
           LIMIT 100`,
          [CREDIT_PRICING_SETTING_KEYS],
        ),
      ]);

      return res.json({
        tiers: serializeCreditPricingTiers(activeTiers),
        upcoming: upcoming.rows.map((row) => ({
          key: row.setting_key,
          rate: Number(row.new_value),
          effective_from: row.effective_from,
          changed_at: row.changed_at,
        })),
        history: history.rows.map((row) => ({
          key: row.setting_key,
          old_rate: row.old_value == null ? null : Number(row.old_value),
          new_rate: Number(row.new_value),
          effective_from: row.effective_from,
          changed_at: row.changed_at,
          changed_by: row.changed_by,
        })),
      });
    } catch (error) {
      console.error("Unable to load parent credit pricing:", error.message);
      return res.status(500).json({ error: "Unable to load credit pricing" });
    }
  },
);

router.put(
  "/settings/credit-pricing",
  authorization,
  adminOnly,
  async (req, res) => {
    const submittedRates = req.body.rates;
    const effectiveFrom = req.body.effective_from
      ? new Date(req.body.effective_from)
      : new Date();

    if (!submittedRates || typeof submittedRates !== "object") {
      return res.status(400).json({ error: "All credit tier rates are required" });
    }
    if (Number.isNaN(effectiveFrom.getTime())) {
      return res.status(400).json({ error: "Invalid effective date" });
    }

    const rates = CREDIT_PRICING_SETTING_KEYS.map((key) => ({
      key,
      rate: Number(submittedRates[key]),
    }));
    if (rates.some(({ rate }) => !Number.isFinite(rate) || rate < 0.01 || rate > 1000)) {
      return res.status(400).json({ error: "Every tier rate must be between $0.01 and $1,000" });
    }
    if (rates.some(({ rate }, index) => index > 0 && rate > rates[index - 1].rate)) {
      return res.status(400).json({
        error: "Higher-volume tiers cannot cost more per credit than lower-volume tiers",
      });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const previous = await getActiveCreditPricingTiers(db, effectiveFrom);
      const previousByKey = new Map(
        serializeCreditPricingTiers(previous).map((tier) => [tier.key, tier.rate]),
      );

      for (const { key, rate } of rates) {
        await db.query(
          `INSERT INTO platform_setting_history
             (setting_key, old_value, new_value, changed_by, effective_from)
           VALUES ($1, $2, $3, $4, $5)`,
          [key, previousByKey.get(key), rate, req.user, effectiveFrom],
        );
      }

      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "PARENT_CREDIT_PRICING_CHANGED",
        entityType: "credit_pricing",
        entityId: "parent_topup_tiers",
        before: Object.fromEntries(previousByKey),
        after: {
          ...Object.fromEntries(rates.map(({ key, rate }) => [key, rate])),
          effective_from: effectiveFrom,
        },
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");

      return res.json({
        rates: Object.fromEntries(rates.map(({ key, rate }) => [key, rate])),
        effective_from: effectiveFrom,
      });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error("Unable to update parent credit pricing:", error.message);
      return res.status(500).json({ error: "Unable to update credit pricing" });
    } finally {
      db.release();
    }
  },
);

router.get(
  "/settings/first-topup-promotion",
  authorization,
  adminOnly,
  async (_req, res) => {
    try {
      const [enabled, offers, history, pricingHistory] = await Promise.all([
        isFirstTopupPromotionEnabled(pool),
        getFirstTopupOffers(pool),
        pool.query(
          `SELECT psh.old_value, psh.new_value, psh.changed_at,
                  psh.effective_from, a.username AS changed_by_name
           FROM platform_setting_history psh
           LEFT JOIN admins a ON a.admin_id = psh.changed_by
           WHERE psh.setting_key = $1
           ORDER BY psh.effective_from DESC, psh.history_id DESC
           LIMIT 20`,
          [FIRST_TOPUP_PROMOTION_SETTING_KEY],
        ),
        pool.query(
          `SELECT psh.setting_key, psh.old_value, psh.new_value,
                  psh.changed_at, a.username AS changed_by_name
           FROM platform_setting_history psh
           LEFT JOIN admins a ON a.admin_id = psh.changed_by
           WHERE psh.setting_key = ANY($1::text[])
           ORDER BY psh.effective_from DESC, psh.history_id DESC
           LIMIT 40`,
          [FIRST_TOPUP_PACKAGE_SETTING_KEYS],
        ),
      ]);
      return res.json({
        enabled,
        packages: offers.map((offer) => ({
          ...serializeFirstTopupOffer(offer),
          credit_key: offer.creditSettingKey,
          rate_key: offer.rateSettingKey,
        })),
        history: history.rows.map((row) => ({
          old_enabled: row.old_value == null ? null : Number(row.old_value) === 1,
          new_enabled: Number(row.new_value) === 1,
          changed_at: row.changed_at,
          effective_from: row.effective_from,
          changed_by_name: row.changed_by_name || "System",
        })),
        pricing_history: pricingHistory.rows.map((row) => ({
          key: row.setting_key,
          old_rate: row.old_value == null ? null : Number(row.old_value),
          new_rate: Number(row.new_value),
          changed_at: row.changed_at,
          changed_by_name: row.changed_by_name || "System",
        })),
      });
    } catch (error) {
      console.error("Unable to load first top-up promotion setting:", error.message);
      return res.status(500).json({ error: "Unable to load promotion setting" });
    }
  },
);

router.put(
  "/settings/first-topup-promotion/pricing",
  authorization,
  adminOnly,
  async (req, res) => {
    const packages = req.body.packages;
    if (!packages || typeof packages !== "object") {
      return res.status(400).json({ error: "Both promotional packages are required" });
    }

    const submitted = FIRST_TOPUP_OFFERS.map((offer) => ({
      ...offer,
      credits: Number(packages[offer.code]?.credits),
      rate: Number(packages[offer.code]?.rate),
    }));
    if (submitted.some(({ credits }) => !Number.isSafeInteger(credits) || credits < 1 || credits > 1000)) {
      return res.status(400).json({ error: "Package credits must be whole numbers between 1 and 1,000" });
    }
    if (submitted[1].credits <= submitted[0].credits) {
      return res.status(400).json({
        error: "The second package must contain more credits than the first package",
      });
    }
    if (submitted.some(({ rate }) => !Number.isFinite(rate) || rate < 0.01 || rate > 1000)) {
      return res.status(400).json({ error: "Promotional rates must be between $0.01 and $1,000" });
    }
    if (submitted[1].rate > submitted[0].rate) {
      return res.status(400).json({
        error: "The larger package cannot cost more per credit than the smaller package",
      });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const [previousOffers, standardTiers] = await Promise.all([
        getFirstTopupOffers(db),
        getActiveCreditPricingTiers(db),
      ]);
      for (const offer of submitted) {
        const standardTier = getCreditPricingTier(offer.credits, standardTiers);
        const standardRate = standardTier.rateInCents / 100;
        if (offer.rate >= standardRate) {
          await db.query("ROLLBACK");
          return res.status(400).json({
            error: `The ${offer.credits}-credit promotional rate must be lower than its standard $${standardRate.toFixed(2)} rate`,
          });
        }
      }

      const previousByKey = new Map(
        previousOffers.flatMap((offer) => [
          [offer.creditSettingKey, offer.credits],
          [offer.rateSettingKey, offer.rateInCents / 100],
        ]),
      );
      for (const offer of submitted) {
        for (const [key, value] of [
          [offer.creditSettingKey, offer.credits],
          [offer.rateSettingKey, offer.rate],
        ]) {
          await db.query(
            `INSERT INTO platform_setting_history
               (setting_key, old_value, new_value, changed_by, effective_from)
             VALUES ($1, $2, $3, $4, NOW())`,
            [key, previousByKey.get(key), value, req.user],
          );
        }
      }
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "FIRST_TOPUP_PROMOTION_PRICING_CHANGED",
        entityType: "promotion_setting",
        entityId: "first_topup_promotion_pricing",
        before: Object.fromEntries(previousByKey),
        after: Object.fromEntries(
          submitted.flatMap((offer) => [
            [offer.creditSettingKey, offer.credits],
            [offer.rateSettingKey, offer.rate],
          ]),
        ),
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");
      return res.json({
        packages: submitted.map((offer) => ({
          code: offer.code,
          credits: offer.credits,
          rate: offer.rate,
          total: Number((offer.credits * offer.rate).toFixed(2)),
        })),
      });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error("Unable to update first top-up promotion pricing:", error.message);
      return res.status(500).json({ error: "Unable to update promotion pricing" });
    } finally {
      db.release();
    }
  },
);

router.put(
  "/settings/first-topup-promotion",
  authorization,
  adminOnly,
  async (req, res) => {
    if (typeof req.body.enabled !== "boolean") {
      return res.status(400).json({ error: "Enabled must be true or false" });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const previous = await isFirstTopupPromotionEnabled(db);
      const result = await db.query(
        `INSERT INTO platform_setting_history
           (setting_key, old_value, new_value, changed_by, effective_from)
         VALUES ($1, $2, $3, $4, NOW())
         RETURNING changed_at, effective_from`,
        [
          FIRST_TOPUP_PROMOTION_SETTING_KEY,
          previous ? 1 : 0,
          req.body.enabled ? 1 : 0,
          req.user,
        ],
      );
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: req.body.enabled
          ? "FIRST_TOPUP_PROMOTION_ENABLED"
          : "FIRST_TOPUP_PROMOTION_PAUSED",
        entityType: "promotion_setting",
        entityId: FIRST_TOPUP_PROMOTION_SETTING_KEY,
        before: { enabled: previous },
        after: { enabled: req.body.enabled },
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");
      return res.json({
        enabled: req.body.enabled,
        changed_at: result.rows[0].changed_at,
        effective_from: result.rows[0].effective_from,
      });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error("Unable to update first top-up promotion setting:", error.message);
      return res.status(500).json({ error: "Unable to update promotion setting" });
    } finally {
      db.release();
    }
  },
);

// ADMIN
router.post("/login", adminLoginLimiter, async (req, res) => {
  const { username, password } = req.body;

  try {
    const admin = await pool.query("SELECT * FROM admins WHERE username = $1", [
      username,
    ]);

    if (admin.rows.length === 0) {
      return res.status(401).json({ message: "Invalid Credential" });
    }

    const validPassword = bcrypt.compareSync(password, admin.rows[0].password);

    if (!validPassword) {
      return res
        .status(401)
        .json({ message: "Password or Email is incorrect" });
    }

    return res.json(
      issueAuthSession(res, admin.rows[0].admin_id, AUTH_ROLES.ADMIN),
    );
  } catch (error) {
    console.error("ERROR in /admins/login", error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get("/is-verify", authorization, adminOnly, (req, res) => {
  return res.status(200).json({
    authenticated: true,
    role: req.authRole,
    expires_at: req.authExpiresAt
      ? new Date(req.authExpiresAt).toISOString()
      : null,
  });
});

router.post("/logout", authorization, adminOnly, async (req, res) => {
  try {
    await revokeAuthSession(req, res, AUTH_ROLES.ADMIN);
    return res.status(200).json({ message: "Logged out successfully" });
  } catch (error) {
    console.error("ERROR in /admins/logout", error.message);
    return res.status(500).json({ error: "Unable to log out" });
  }
});

router.get("/getAllParents", authorization, adminOnly, async (req, res) => {
  // TODO: use middleware to check if user is superadmin
  try {
    const allParents = await pool.query(
      `SELECT user_id, name, email, phone_number, user_type, method,
                CASE
                  WHEN credit_expires_at IS NOT NULL AND credit_expires_at <= NOW()
                    THEN 0
                  ELSE credit
                END AS credit,
                credit_expires_at, display_picture, is_suspended, suspended_at,
                suspension_expires_at, suspension_reason,
                created_at, updated_at
         FROM users
         WHERE user_type = 'parent'`,
    );
    return res.status(200).json(allParents.rows);
  } catch (error) {
    console.error("ERROR in /admins/getAllParents", error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get("/getAllChildren", authorization, adminOnly, async (req, res) => {
  try {
    const allChildren = await pool.query(`
      SELECT
        c.child_id,
        c.name,
        c.date_of_birth,
        EXTRACT(YEAR FROM AGE(CURRENT_DATE, c.date_of_birth))::integer AS age,
        c.gender,
        c.parent_id,
        u.name AS parent_name,
        u.email AS parent_email,
        COUNT(DISTINCT b.booking_id) FILTER (
          WHERE b.status = 'confirmed'
        )::integer AS booking_count,
        COUNT(DISTINCT b.booking_id) FILTER (
          WHERE b.status = 'confirmed' AND b.end_date >= CURRENT_DATE
        )::integer AS upcoming_booking_count
      FROM children c
      JOIN users u ON u.user_id = c.parent_id
      LEFT JOIN bookings b ON b.child_id = c.child_id
      GROUP BY
        c.child_id,
        c.name,
        c.date_of_birth,
        c.gender,
        c.parent_id,
        u.name,
        u.email
      ORDER BY c.name ASC
    `);
    return res.status(200).json(allChildren.rows);
  } catch (error) {
    console.error("ERROR in /admins/getAllChildren", error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Paginated, read-only operations view for bookings. A booking's operational
 * status is derived from its date range and occurrence history because legacy
 * booking rows do not have a dedicated status column.
 */
router.get("/bookings", authorization, adminOnly, async (req, res) => {
  const page = parsePositiveInteger(req.query.page, 1, 100000);
  const limit = parsePositiveInteger(req.query.limit, 20, 50);
  const status = String(req.query.status || "all").trim().toLowerCase();
  const search = String(req.query.search || "").trim().slice(0, 100);
  const offset = (page - 1) * limit;

  if (!ADMIN_BOOKING_STATUSES.has(status)) {
    return res.status(400).json({ error: "Invalid booking status filter" });
  }

  try {
    const result = await listAdminBookings({
      search,
      status,
      page,
      limit,
      offset,
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error("ERROR in GET /admins/bookings", error.message);
    return res.status(500).json({ error: "Unable to load bookings" });
  }
});

router.get("/getAllPartners", authorization, adminOnly, async (req, res) => {
  try {
    const partners = await pool.query(
      `SELECT partner_id, partner_name, email, description, website, rating,
              credit, picture, contact_number,
              COALESCE((
                SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
                FROM partner_activity_categories pac
                JOIN activity_categories ac ON ac.category_id = pac.category_id
                WHERE pac.partner_id = partners.partner_id
              ), '[]'::jsonb) AS categories,
              is_profile_complete,
              requires_password_change, is_suspended, suspended_at,
              suspension_expires_at, suspension_reason,
              created_at, updated_at
       FROM partners`,
    );
    return res.status(200).json(partners.rows);
  } catch (error) {
    console.error("ERROR in /admins/getAllPartners", error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Admin operations view for every class, including its partner, outlets,
 * schedule groups, time slots, and booking totals.
 */
router.get("/listings", authorization, adminOnly, async (_req, res) => {
  try {
    const listings = await pool.query(`
      WITH schedule_slots AS (
        SELECT
          s.schedule_group_id,
          jsonb_agg(
            jsonb_build_object(
              'schedule_id', s.schedule_id,
              'day', s.day,
              'start_time', s.start_time,
              'end_time', s.end_time,
              'slots', s.slots
            )
            ORDER BY
              CASE s.day
                WHEN 'Monday' THEN 1
                WHEN 'Tuesday' THEN 2
                WHEN 'Wednesday' THEN 3
                WHEN 'Thursday' THEN 4
                WHEN 'Friday' THEN 5
                WHEN 'Saturday' THEN 6
                WHEN 'Sunday' THEN 7
              END,
              s.start_time
          ) AS time_slots,
          COUNT(*)::int AS schedule_count
        FROM schedules s
        GROUP BY s.schedule_group_id
      ),
      schedule_group_summary AS (
        SELECT
          sg.listing_outlet_id,
          jsonb_agg(
            jsonb_build_object(
              'schedule_group_id', sg.schedule_group_id,
              'package_types', sg.package_types,
              'is_progressive', COALESCE(sg.is_progressive, false),
              'full_term_start_date', sg.full_term_start_date,
              'full_term_class_count', sg.full_term_class_count,
              'short_term_class_count', sg.short_term_class_count,
              'price_payg', sg.price_payg,
              'price_fullterm', sg.price_fullterm,
              'price_shortterm', sg.price_shortterm,
              'pricing_dollars_per_credit', sg.pricing_dollars_per_credit,
              'frequency', sg.frequency,
              'time_slots', COALESCE(ss.time_slots, '[]'::jsonb)
            )
            ORDER BY sg.created_at, sg.schedule_group_id
          ) AS schedule_groups,
          COUNT(*)::int AS schedule_group_count,
          COALESCE(SUM(ss.schedule_count), 0)::int AS schedule_count
        FROM schedule_groups sg
        LEFT JOIN schedule_slots ss
          ON ss.schedule_group_id = sg.schedule_group_id
        GROUP BY sg.listing_outlet_id
      ),
      outlet_summary AS (
        SELECT
          lo.listing_id,
          jsonb_agg(
            jsonb_build_object(
              'outlet_id', o.outlet_id,
              'outlet_name', o.outlet_name,
              'address', o.address,
              'nearest_mrt', o.nearest_mrt,
              'phone_number', o.phone_number,
              'schedule_groups', COALESCE(sgs.schedule_groups, '[]'::jsonb)
            )
            ORDER BY o.outlet_name NULLS LAST, o.outlet_id
          ) FILTER (WHERE o.outlet_id IS NOT NULL) AS outlets,
          COUNT(DISTINCT o.outlet_id)::int AS outlet_count,
          COALESCE(SUM(sgs.schedule_group_count), 0)::int AS schedule_group_count,
          COALESCE(SUM(sgs.schedule_count), 0)::int AS schedule_count
        FROM listingOutlets lo
        LEFT JOIN outlets o ON o.outlet_id = lo.outlet_id
        LEFT JOIN schedule_group_summary sgs
          ON sgs.listing_outlet_id = lo.listing_outlet_id
        GROUP BY lo.listing_id
      ),
      booking_summary AS (
        SELECT
          b.listing_id,
          COUNT(*)::int AS booking_count,
          COUNT(*) FILTER (WHERE b.end_date >= NOW())::int AS current_booking_count
        FROM bookings b
        GROUP BY b.listing_id
      ),
      category_summary AS (
        SELECT
          lac.listing_id,
          jsonb_agg(ac.name ORDER BY ac.display_order, ac.name) AS categories
        FROM listing_activity_categories lac
        JOIN activity_categories ac ON ac.category_id = lac.category_id
        GROUP BY lac.listing_id
      )
      SELECT
        l.listing_id,
        l.listing_title,
        l.description,
        l.images,
        l.age_groups,
        COALESCE(l.active, false) AS active,
        l.created_at,
        l.updated_at,
        p.partner_id,
        p.partner_name,
        p.email AS partner_email,
        COALESCE(p.is_suspended, false) AS partner_suspended,
        COALESCE(cs.categories, '[]'::jsonb) AS categories,
        COALESCE(os.outlets, '[]'::jsonb) AS outlets,
        COALESCE(os.outlet_count, 0) AS outlet_count,
        COALESCE(os.schedule_group_count, 0) AS schedule_group_count,
        COALESCE(os.schedule_count, 0) AS schedule_count,
        COALESCE(bs.booking_count, 0) AS booking_count,
        COALESCE(bs.current_booking_count, 0) AS current_booking_count
      FROM listings l
      JOIN partners p ON p.partner_id = l.partner_id
      LEFT JOIN outlet_summary os ON os.listing_id = l.listing_id
      LEFT JOIN booking_summary bs ON bs.listing_id = l.listing_id
      LEFT JOIN category_summary cs ON cs.listing_id = l.listing_id
      ORDER BY l.created_at DESC, l.listing_id DESC
    `);

    return res.status(200).json({ listings: listings.rows });
  } catch (error) {
    console.error("ERROR in GET /admins/listings", error.message);
    return res.status(500).json({ error: error.message });
  }
});

/**
 * Admin content correction for a partner-owned listing. Schedules, capacity and
 * pricing deliberately remain in the partner schedule editor because changing
 * them can affect existing enrolments.
 */
router.patch(
  "/listings/:id",
  authorization,
  adminOnly,
  async (req, res) => {
    const listingId = req.params.id;
    const title = typeof req.body?.listing_title === "string"
      ? req.body.listing_title.trim()
      : "";
    const description = typeof req.body?.description === "string"
      ? req.body.description.trim()
      : "";
    const ageGroups = Array.isArray(req.body?.age_groups)
      ? [...new Set(req.body.age_groups.map((value) => String(value).trim()).filter(Boolean))]
      : [];
    const categoryIds = parseCategoryIds(req.body?.category_ids);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

    if (title.length < 2 || title.length > 200) {
      return res.status(400).json({ error: "Class title must be between 2 and 200 characters" });
    }
    if (description.length < 1 || description.length > 5000) {
      return res.status(400).json({ error: "Description must be between 1 and 5,000 characters" });
    }
    if (
      ageGroups.length === 0 ||
      ageGroups.some((group) => !LISTING_AGE_GROUPS.has(group))
    ) {
      return res.status(400).json({ error: "Select at least one valid age group" });
    }
    if (!categoryIds?.length) {
      return res.status(400).json({ error: "Select at least one valid category" });
    }
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({ error: "Provide an edit reason between 3 and 500 characters" });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const listingResult = await db.query(
        `SELECT l.listing_id, l.listing_title, l.description, l.age_groups
         FROM listings l WHERE l.listing_id = $1 FOR UPDATE`,
        [listingId],
      );
      if (listingResult.rowCount === 0) {
        await db.query("ROLLBACK");
        return res.status(404).json({ error: "Listing not found" });
      }

      const validCategories = await db.query(
        `SELECT category_id FROM activity_categories
         WHERE is_active = true AND category_id = ANY($1::integer[])`,
        [categoryIds],
      );
      if (validCategories.rowCount !== categoryIds.length) {
        await db.query("ROLLBACK");
        return res.status(400).json({ error: "One or more selected categories are unavailable" });
      }

      const currentCategories = await db.query(
        "SELECT category_id FROM listing_activity_categories WHERE listing_id = $1 ORDER BY category_id",
        [listingId],
      );
      const updated = await db.query(
        `UPDATE listings
         SET listing_title = $1, description = $2, age_groups = $3
         WHERE listing_id = $4
         RETURNING listing_id, listing_title, description, age_groups, updated_at`,
        [title, description, ageGroups, listingId],
      );
      await db.query("DELETE FROM listing_activity_categories WHERE listing_id = $1", [listingId]);
      await db.query(
        `INSERT INTO listing_activity_categories (listing_id, category_id)
         SELECT $1, UNNEST($2::integer[])`,
        [listingId, categoryIds],
      );
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "CLASS_UPDATED_BY_ADMIN",
        entityType: "class",
        entityId: listingId,
        before: {
          ...listingResult.rows[0],
          category_ids: currentCategories.rows.map((row) => row.category_id),
        },
        after: {
          ...updated.rows[0],
          category_ids: categoryIds,
        },
        metadata: { reason },
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");

      try {
        let cursor = "0";
        do {
          const [nextCursor, keys] = await redisClient.scan(
            cursor,
            "MATCH",
            "*listings*",
            "COUNT",
            100,
          );
          cursor = nextCursor;
          if (keys.length) await redisClient.del(...keys);
        } while (cursor !== "0");
      } catch (cacheError) {
        console.error("Listing cache invalidation failed:", cacheError.message);
      }
      return res.status(200).json({ listing: updated.rows[0] });
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      console.error("ERROR in PATCH /admins/listings/:id", error.message);
      return res.status(500).json({ error: "Unable to update listing" });
    } finally {
      db.release();
    }
  },
);

router.patch(
  "/accounts/:accountType/:accountId/suspension",
  authorization,
  adminOnly,
  async (req, res) => {
    const { accountType, accountId } = req.params;
    const {
      suspended,
      reason,
      expires_at: expiresAt,
      acknowledge_upcoming_bookings: acknowledged,
    } = req.body || {};
    const accountConfig = {
      parent: { table: "users", idColumn: "user_id" },
      partner: { table: "partners", idColumn: "partner_id" },
    }[accountType];

    if (!accountConfig || typeof suspended !== "boolean") {
      return res.status(400).json({ error: "Invalid suspension request" });
    }
    if (suspended && (!reason || !reason.trim())) {
      return res.status(400).json({ error: "A suspension reason is required" });
    }

    const expiry = suspended && expiresAt ? new Date(expiresAt) : null;
    if (expiry && (Number.isNaN(expiry.getTime()) || expiry <= new Date())) {
      return res.status(400).json({ error: "Expiry must be a future date" });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const account = await db.query(
        `SELECT ${accountConfig.idColumn}, is_suspended, suspended_at,
                suspension_expires_at, suspension_reason, suspended_by
         FROM ${accountConfig.table}
         WHERE ${accountConfig.idColumn} = $1 FOR UPDATE`,
        [accountId],
      );
      if (account.rowCount === 0) {
        await db.query("ROLLBACK");
        return res.status(404).json({ error: "Account not found" });
      }

      let upcomingBookingCount = 0;
      if (suspended) {
        const upcoming = await db.query(
          accountType === "parent"
            ? `SELECT COUNT(DISTINCT co.occurrence_id)::int AS count
               FROM class_occurrences co
               JOIN bookings b ON b.booking_id = co.booking_id
               WHERE b.user_id = $1 AND co.scheduled_date >= NOW()
                 AND co.status IN ('scheduled', 'rescheduled')`
            : `SELECT COUNT(DISTINCT co.occurrence_id)::int AS count
               FROM class_occurrences co
               JOIN bookings b ON b.booking_id = co.booking_id
               JOIN listings l ON l.listing_id = b.listing_id
               WHERE l.partner_id = $1 AND co.scheduled_date >= NOW()
                 AND co.status IN ('scheduled', 'rescheduled')`,
          [accountId],
        );
        upcomingBookingCount = upcoming.rows[0].count;
        if (upcomingBookingCount > 0 && !acknowledged) {
          await db.query("ROLLBACK");
          return res.status(409).json({
            error: "Upcoming bookings require acknowledgement",
            code: "UPCOMING_BOOKINGS_ACKNOWLEDGEMENT_REQUIRED",
            upcoming_booking_count: upcomingBookingCount,
          });
        }
      }

      const updated = await db.query(
        `UPDATE ${accountConfig.table}
         SET is_suspended = $2::boolean,
             suspended_at = $3::timestamptz,
             suspension_expires_at = $4::timestamptz,
             suspension_reason = $5::text,
             suspended_by = $6::uuid
         WHERE ${accountConfig.idColumn} = $1
         RETURNING is_suspended, suspended_at, suspension_expires_at,
                   suspension_reason, suspended_by`,
        [
          accountId,
          suspended,
          suspended ? new Date() : null,
          expiry,
          suspended ? reason.trim() : null,
          suspended ? req.user : null,
        ],
      );
      await db.query(
        `INSERT INTO account_suspension_audit
           (account_type, account_id, action, reason, expires_at, changed_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          accountType,
          accountId,
          suspended ? "suspended" : "restored",
          suspended ? reason.trim() : null,
          expiry,
          req.user,
        ],
      );
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: suspended ? "ACCOUNT_SUSPENDED" : "ACCOUNT_RESTORED",
        entityType: "account",
        entityId: accountId,
        before: account.rows[0],
        after: updated.rows[0],
        metadata: {
          account_type: accountType,
          upcoming_booking_count: upcomingBookingCount,
        },
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");

      if (accountType === "partner") {
        try {
          let cursor = "0";
          do {
            const [nextCursor, keys] = await redisClient.scan(
              cursor,
              "MATCH",
              "*listings*",
              "COUNT",
              100,
            );
            cursor = nextCursor;
            if (keys.length) await redisClient.del(...keys);
          } while (cursor !== "0");
          await redisClient.del(`/partners/${accountId}`);
        } catch (cacheError) {
          console.error(
            "Suspension cache invalidation failed:",
            cacheError.message,
          );
        }
      }

      return res.json({
        ...updated.rows[0],
        upcoming_booking_count: upcomingBookingCount,
        message: suspended
          ? "Account Suspend. Contact Admin for more information"
          : "Account restored",
      });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error("ERROR updating account suspension", error.message);
      return res.status(500).json({ error: error.message });
    } finally {
      db.release();
    }
  },
);

/**
 * Moderation: Approve a listing (sets active=true) and notify partner.
 */
router.patch(
  "/listings/:id/approve",
  authorization,
  adminOnly,
  async (req, res) => {
    const { id } = req.params;
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      // Get partner_id for notification
      const listing = await db.query(
        "SELECT partner_id, listing_title, active FROM listings WHERE listing_id = $1 FOR UPDATE",
        [id],
      );
      if (listing.rowCount === 0) {
        await db.query("ROLLBACK");
        return res.status(404).json({ error: "Listing not found" });
      }

      await db.query(
        "UPDATE listings SET active = true WHERE listing_id = $1",
        [id],
      );
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "CLASS_APPROVED",
        entityType: "class",
        entityId: id,
        before: { active: listing.rows[0].active },
        after: { active: true },
        metadata: { title: listing.rows[0].listing_title },
        requestId: requestAuditId(req),
      });

      // Notify partner of approval
      try {
        await db.query(
          `INSERT INTO notifications (recipient_type, recipient_id, type, title, message, data)
         VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            AUTH_ROLES.PARTNER,
            listing.rows[0].partner_id,
            "listing_status",
            "Listing approved",
            "Your listing has been approved.",
            JSON.stringify({
              listing_id: id,
              status: "approved",
              title: listing.rows[0].listing_title,
            }),
          ],
        );
      } catch (notifyErr) {
        console.error(
          "Failed to insert partner notification (approve):",
          notifyErr.message,
        );
      }

      await db.query("COMMIT");
      return res.status(200).json({ message: "Listing approved" });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error(
        "ERROR in PATCH /admins/listings/:id/approve",
        error.message,
      );
      return res.status(500).json({ error: error.message });
    } finally {
      db.release();
    }
  },
);

/**
 * Moderation: Reject a listing (sets active=false) and notify partner with reason.
 * Body: { reason: string }
 */
router.patch(
  "/listings/:id/reject",
  authorization,
  adminOnly,
  async (req, res) => {
    const { id } = req.params;
    const { reason } = req.body;
    const db = await pool.connect();

    try {
      await db.query("BEGIN");
      const listing = await db.query(
        "SELECT partner_id, listing_title, active FROM listings WHERE listing_id = $1 FOR UPDATE",
        [id],
      );
      if (listing.rowCount === 0) {
        await db.query("ROLLBACK");
        return res.status(404).json({ error: "Listing not found" });
      }

      await db.query(
        "UPDATE listings SET active = false WHERE listing_id = $1",
        [id],
      );
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "CLASS_REJECTED",
        entityType: "class",
        entityId: id,
        before: { active: listing.rows[0].active },
        after: { active: false },
        metadata: { title: listing.rows[0].listing_title, reason: reason || null },
        requestId: requestAuditId(req),
      });

      // Notify partner of rejection
      try {
        await db.query(
          `INSERT INTO notifications (recipient_type, recipient_id, type, title, message, data)
         VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            AUTH_ROLES.PARTNER,
            listing.rows[0].partner_id,
            "listing_status",
            "Listing rejected",
            "Your listing has been rejected.",
            JSON.stringify({
              listing_id: id,
              status: "rejected",
              reason: reason || null,
              title: listing.rows[0].listing_title,
            }),
          ],
        );
      } catch (notifyErr) {
        console.error(
          "Failed to insert partner notification (reject):",
          notifyErr.message,
        );
      }

      await db.query("COMMIT");
      return res.status(200).json({ message: "Listing rejected" });
    } catch (error) {
      await db.query("ROLLBACK");
      console.error(
        "ERROR in PATCH /admins/listings/:id/reject",
        error.message,
      );
      return res.status(500).json({ error: error.message });
    } finally {
      db.release();
    }
  },
);

/**
 * Analytics overview with basic KPIs.
 * Query: ?period=7d|30d (default 7d)
 */
router.get("/metrics/overview", authorization, adminOnly, async (req, res) => {
  try {
    const period = (req.query.period || "7d").toLowerCase();
    let days = 7;
    if (period === "30d") days = 30;

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const [
      newUsers,
      bookings,
      totalUserCredits,
      totalPartnerCredits,
      debitSum,
      partnersCount,
    ] = await Promise.all([
      pool.query("SELECT COUNT(*) AS c FROM users WHERE created_at >= $1", [
        since,
      ]),
      pool.query("SELECT COUNT(*) AS c FROM bookings WHERE created_at >= $1", [
        since,
      ]),
      pool.query(
        `SELECT COALESCE(SUM(
           CASE
             WHEN credit_expires_at IS NOT NULL AND credit_expires_at <= NOW()
               THEN 0
             ELSE credit
           END
         ), 0) AS s
         FROM users`,
      ),
      pool.query("SELECT COALESCE(SUM(credit), 0) AS s FROM partners"),
      pool.query(
        "SELECT COALESCE(SUM(used_credit), 0) AS s FROM transactions WHERE transaction_type = 'DEBIT' AND created_at >= $1",
        [since],
      ),
      pool.query("SELECT COUNT(*) AS c FROM partners"),
    ]);

    return res.status(200).json({
      period: `${days}d`,
      new_users: parseInt(newUsers.rows[0].c, 10),
      bookings: parseInt(bookings.rows[0].c, 10),
      partners: parseInt(partnersCount.rows[0].c, 10),
      total_user_credits: parseInt(totalUserCredits.rows[0].s, 10),
      total_partner_credits: parseInt(totalPartnerCredits.rows[0].s, 10),
      debit_credits_period: parseInt(debitSum.rows[0].s, 10),
    });
  } catch (error) {
    console.error("ERROR in GET /admins/metrics/overview", error.message);
    return res.status(500).json({ error: error.message });
  }
});

// Get all partner enquiries (partnerForms)
router.get(
  "/getAllPartnerEnquiries",
  authorization,
  adminOnly,
  async (req, res) => {
    try {
      const enquiries = await pool.query(
        "SELECT * FROM partnerforms ORDER BY created_at DESC",
      );
      return res.status(200).json(enquiries.rows);
    } catch (error) {
      console.error("ERROR in /admins/getAllPartnerEnquiries", error.message);
      res.status(500).json({ error: error.message });
    }
  },
);

// Mark partner enquiry as responded
router.put(
  "/markEnquiryResponded/:id",
  authorization,
  adminOnly,
  async (req, res) => {
    const { id } = req.params;
    try {
      const result = await pool.query(
        "UPDATE partnerForms SET responded = true, updated_at = NOW() WHERE id = $1 RETURNING *",
        [id],
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Enquiry not found" });
      }

      return res.status(200).json({
        message: "Enquiry marked as responded successfully",
        enquiry: result.rows[0],
      });
    } catch (error) {
      console.error("ERROR in /admins/markEnquiryResponded", error.message);
      res.status(500).json({ error: error.message });
    }
  },
);

// Create/Invite new partner
router.post("/createPartner", authorization, adminOnly, async (req, res) => {
  const { email, partner_name } = req.body;

  try {
    // Validate email
    if (!email || !email.includes("@")) {
      return res.status(400).json({ message: "Valid email is required" });
    }

    // Check if email already exists
    const existingPartner = await pool.query(
      "SELECT partner_id FROM partners WHERE email = $1",
      [email],
    );

    if (existingPartner.rows.length > 0) {
      return res
        .status(400)
        .json({ message: "A partner with this email already exists" });
    }

    // Generate secure random password (12 characters)
    const tempPassword = crypto.randomBytes(6).toString("base64").slice(0, 12);
    const hashedPassword = await bcrypt.hash(tempPassword, 10);

    // Create the account and its audit record atomically. The password is
    // intentionally excluded from the audit state.
    const db = await pool.connect();
    let partner;
    try {
      await db.query("BEGIN");
      const newPartner = await db.query(
        `INSERT INTO partners (
            partner_name,
            email,
            password,
            categories,
            description,
            is_profile_complete,
            requires_password_change
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING partner_id, email, partner_name, is_profile_complete,
                    requires_password_change`,
        [
          partner_name || "New Partner",
          email,
          hashedPassword,
          [],
          "Profile setup in progress",
          false,
          true,
        ],
      );
      partner = newPartner.rows[0];
      await recordAuditEvent(db, {
        actorType: AUTH_ROLES.ADMIN,
        actorId: req.user,
        action: "PARTNER_ACCOUNT_CREATED",
        entityType: "account",
        entityId: partner.partner_id,
        after: partner,
        metadata: { account_type: "partner" },
        requestId: requestAuditId(req),
      });
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }

    // Send invitation email
    const emailHTML = `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #98BDD2 0%, #F3A5C7 100%); color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 8px 8px; }
            .credentials-box { background: #f9fafb; border: 2px solid #98BDD2; border-radius: 8px; padding: 20px; margin: 20px 0; }
            .credential-row { display: flex; justify-content: space-between; padding: 12px 0; border-bottom: 1px solid #e5e7eb; }
            .credential-row:last-child { border-bottom: none; }
            .credential-label { font-weight: 600; color: #6b7280; }
            .credential-value { font-family: monospace; background: white; padding: 4px 8px; border-radius: 4px; color: #1f2937; }
            .button { display: inline-block; background: #98BDD2; color: white; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: 600; margin: 20px 0; }
            .steps { background: #fef3c7; border-left: 4px solid #f59e0b; padding: 16px; margin: 20px 0; border-radius: 4px; }
            .steps ol { margin: 10px 0; padding-left: 20px; }
            .footer { text-align: center; color: #6b7280; font-size: 14px; margin-top: 30px; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0; font-size: 28px;">Welcome to Junior Pass! 🎉</h1>
              <p style="margin: 10px 0 0 0; opacity: 0.9;">Partner Portal Invitation</p>
            </div>

            <div class="content">
              <p>Hello${partner_name ? ` <strong>${escapeHtml(partner_name)}</strong>` : ""},</p>

              <p>You've been invited to join Junior Pass as a partner organization! We're excited to have you on board.</p>

              <div class="credentials-box">
                <h3 style="margin-top: 0; color: #1f2937;">Your Login Credentials</h3>
                <div class="credential-row">
                  <span class="credential-label">Portal URL:</span>
                  <span class="credential-value">https://partner.juniorpass.sg</span>
                </div>
                <div class="credential-row">
                  <span class="credential-label">Email:</span>
                  <span class="credential-value">${escapeHtml(email)}</span>
                </div>
                <div class="credential-row">
                  <span class="credential-label">Temporary Password:</span>
                  <span class="credential-value">${escapeHtml(tempPassword)}</span>
                </div>
              </div>

              <div style="text-align: center;">
                <a href="https://partner.juniorpass.sg/login" class="button">Login to Partner Portal →</a>
              </div>

              <div class="steps">
                <strong>⚠️ First Login Steps:</strong>
                <ol>
                  <li>Login with the credentials above</li>
                  <li>You'll be prompted to change your password immediately</li>
                  <li>Complete your organization profile with:
                    <ul style="margin-top: 8px;">
                      <li>Organization details & description</li>
                      <li>Contact number & website</li>
                      <li>Upload your logo</li>
                      <li>Select service categories</li>
                      <li>Add outlet locations</li>
                    </ul>
                  </li>
                  <li>Once complete, you can start creating class listings!</li>
                </ol>
              </div>

              <p><strong>Need Help?</strong><br>
              If you have any questions or need assistance, please contact our team at <a href="mailto:support@juniorpass.sg">support@juniorpass.sg</a></p>

              <div class="footer">
                <p>This is an automated email from Junior Pass.<br>
                Please do not reply to this email.</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `;

    await sendEmail(
      email,
      "Welcome to Junior Pass - Your Partner Portal Access",
      emailHTML,
    );

    return res.status(201).json({
      success: true,
      message: "Partner invitation sent successfully",
      partner: {
        partner_id: partner.partner_id,
        email: partner.email,
        partner_name: partner.partner_name,
      },
    });
  } catch (error) {
    console.error("ERROR in /admins/createPartner:", error);
    res
      .status(500)
      .json({ message: error.message || "Failed to create partner" });
  }
});

module.exports = router;
