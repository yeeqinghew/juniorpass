const express = require("express");
const router = express.Router();
const pool = require("../db");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { AUTH_ROLES } = require("../constants/auth");
const authorization = require("../middleware/authorization").forRole(
  AUTH_ROLES.PARTNER,
);
const etagMiddleware = require("../middleware/etagMiddleware");
const cacheMiddleware = require("../middleware/cacheMiddleware");
const client = require("../utils/redisClient");
const validInfo = require("../middleware/validInfo");
const sendEmail = require("../utils/emailSender");
const { issueAuthSession, revokeAuthSession } = require("../utils/authSession");
const {
  partnerLoginLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
} = require("../middleware/authRateLimiters");
const {
  buildResetPasswordUrl,
  createResetToken,
  hashResetToken,
  resolvePasswordResetTable,
} = require("../utils/passwordReset");
const { resetPasswordHtmlTemplate } = require("../utils/resetPasswordHtmlTemplate");
const { parseCategoryIds } = require("../utils/categories");
const { isStrongPassword } = require("../utils/passwordValidation");
const { withMinimumListingCredits } = require("../utils/listingPricing");
const {
  ContentSecurityValidationError,
  normalizeExternalWebsite,
  normalizeCloudinaryImageUrl,
} = require("../utils/contentSecurity");
const {
  UenVerificationError,
  normalizeUen,
  isValidUenFormat,
  verifyUen,
} = require("../services/uenVerification.service");

router.use(etagMiddleware);

// PARTNER
router.get("/", authorization, async (req, res) => {
  try {
    const partner = await pool.query(
      `SELECT partner_id, partner_name, email, description, website, rating,
              credit, picture, contact_number,
              uen, uen_verification_status, uen_official_name,
              uen_entity_type, uen_registry_status, uen_verified_at,
              COALESCE((
                SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
                FROM partner_activity_categories pac
                JOIN activity_categories ac ON ac.category_id = pac.category_id
                WHERE pac.partner_id = partners.partner_id AND ac.is_active = true
              ), '[]'::jsonb) AS categories,
              COALESCE((
                SELECT jsonb_agg(ac.category_id ORDER BY ac.display_order, ac.name)
                FROM partner_activity_categories pac
                JOIN activity_categories ac ON ac.category_id = pac.category_id
                WHERE pac.partner_id = partners.partner_id AND ac.is_active = true
              ), '[]'::jsonb) AS category_ids,
              is_profile_complete,
              requires_password_change, created_at, updated_at
       FROM partners
       WHERE partner_id = $1`,
      [req.user],
    );
    return res.status(200).json(partner.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: error.message });
  }
});

router.post("/login", partnerLoginLimiter, async (req, res) => {
  const { email, password } = req.body || {};

  try {
    if (typeof email !== "string" || typeof password !== "string") {
      return res
        .status(400)
        .json({ message: "Email and password are required" });
    }

    const partner = await pool.query(
      `SELECT partner_id, email, password, requires_password_change, is_profile_complete,
              is_suspended, suspension_expires_at
       FROM partners WHERE email = $1`,
      [email],
    );

    if (partner.rows.length === 0) {
      return res.status(401).json({ message: "Invalid Credential" });
    }

    if (
      partner.rows[0].is_suspended &&
      (!partner.rows[0].suspension_expires_at ||
        new Date(partner.rows[0].suspension_expires_at) > new Date())
    ) {
      return res.status(403).json({
        message: "Account Suspend. Contact Admin for more information",
        code: "ACCOUNT_SUSPENDED",
        suspension_expires_at: partner.rows[0].suspension_expires_at,
      });
    }

    // Preserve existing/temp credentials while accepting passwords set by the
    // SHA-256 frontend flow used by VerifyOTP.
    const transformedPassword = crypto
      .createHash("sha256")
      .update(password, "utf8")
      .digest("hex");
    const validPassword =
      bcrypt.compareSync(password, partner.rows[0].password) ||
      bcrypt.compareSync(transformedPassword, partner.rows[0].password);
    if (!validPassword) {
      return res
        .status(401)
        .json({ message: "Password or Email is incorrect" });
    }

    return res.status(200).json(
      issueAuthSession(res, partner.rows[0].partner_id, AUTH_ROLES.PARTNER, {
        requires_password_change:
          partner.rows[0].requires_password_change || false,
        is_profile_complete: partner.rows[0].is_profile_complete !== false,
      }),
    );
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

router.get("/is-verify", authorization, (req, res) => {
  return res.status(200).json({ authenticated: true, role: req.authRole });
});

router.post("/logout", authorization, async (req, res) => {
  try {
    await revokeAuthSession(req, res, AUTH_ROLES.PARTNER);
    return res.status(200).json({ message: "Logged out successfully" });
  } catch (error) {
    console.error("ERROR in /partners/logout", error.message);
    return res.status(500).json({ error: "Unable to log out" });
  }
});

router.post("/verify-uen", authorization, async (req, res) => {
  try {
    const result = await verifyUen(req.body?.uen);
    const record = result.record;

    const updated = await pool.query(
      `UPDATE partners
       SET uen = $1,
           uen_verification_status = $2,
           uen_official_name = $3,
           uen_entity_type = $4,
           uen_registry_status = $5,
           uen_verified_at = NOW(),
           uen_verification_snapshot = $6::jsonb,
           updated_at = NOW()
       WHERE partner_id = $7
       RETURNING uen, uen_verification_status, uen_official_name,
                 uen_entity_type, uen_registry_status, uen_verified_at`,
      [
        result.uen,
        result.verificationStatus,
        record?.entityName || null,
        record?.entityType || null,
        record?.registryStatus || null,
        JSON.stringify(record),
        req.user,
      ],
    );

    await Promise.all([
      client.del(`/partners/${req.user}`),
      client.del(`/partners/${req.user}?include=verification`),
    ]);
    return res.status(200).json(updated.rows[0]);
  } catch (error) {
    if (error instanceof UenVerificationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    console.error("ERROR in /partners/verify-uen", error.message);
    return res.status(500).json({ error: "Unable to verify UEN" });
  }
});

router.get("/:partnerId/outlets", authorization, async (req, res) => {
  const { partnerId } = req.params;
  if (req.user !== partnerId) {
    return res.status(403).json({ error: "Not authorized for these outlets" });
  }

  try {
    // Query to get outlets for the specific partner
    const outlets = await pool.query(
      "SELECT * FROM outlets WHERE partner_id = $1",
      [partnerId],
    );
    return res.status(200).json(outlets.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: error.message });
  }
});

router.get("/:id", cacheMiddleware, async (req, res) => {
  const id = req.params.id;
  try {
    const [partner, listings, outlets, reviews] = await Promise.all([
      getPartnerByPartnerId(id),
      getListingsByPartnerId(id),
      getPublicOutletsByPartnerId(id),
      getReviwesByPartnerId(id),
    ]);

    if (!partner) {
      return res.status(404).json({ error: "Partner not found" });
    }

    return res.status(200).json({
      success: true,
      data: {
        partner,
        listings,
        outlets,
        reviews,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

router.patch("/:id", authorization, async (req, res) => {
  try {
    const { id } = req.params;
    if (req.user !== id) {
      return res
        .status(403)
        .json({ error: "Not authorized to edit this profile" });
    }
    const {
      partner_name,
      description,
      picture,
      contact_number,
      website,
      category_ids,
      outlets,
      uen,
    } = req.body;

    const normalizedUen = uen === undefined ? undefined : normalizeUen(uen);
    if (normalizedUen && !isValidUenFormat(normalizedUen)) {
      return res.status(400).json({ error: "Enter a valid 9 or 10 character UEN" });
    }

    let normalizedWebsite = website;
    let normalizedPicture = picture;
    try {
      if (website !== undefined) {
        normalizedWebsite = normalizeExternalWebsite(website);
      }
      if (picture !== undefined) {
        normalizedPicture = normalizeCloudinaryImageUrl(picture);
      }
    } catch (error) {
      if (error instanceof ContentSecurityValidationError) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }

    const parsedCategoryIds =
      category_ids === undefined ? undefined : parseCategoryIds(category_ids);
    if (
      category_ids !== undefined &&
      (!parsedCategoryIds || parsedCategoryIds.length === 0)
    ) {
      return res
        .status(400)
        .json({ error: "Select at least one valid category" });
    }

    if (parsedCategoryIds) {
      const validCategories = await pool.query(
        `SELECT category_id
         FROM activity_categories
         WHERE is_active = true AND category_id = ANY($1::integer[])`,
        [parsedCategoryIds],
      );
      if (validCategories.rowCount !== parsedCategoryIds.length) {
        return res
          .status(400)
          .json({ error: "One or more categories are unavailable" });
      }
    }

    // -------------------------
    // 1. UPDATE PARTNER
    // -------------------------
    const profileDb = await pool.connect();
    let updatedPartner;
    try {
      await profileDb.query("BEGIN");
      updatedPartner = await profileDb.query(
        `UPDATE partners
         SET
          partner_name = COALESCE($1, partner_name),
          description = COALESCE($2, description),
          picture = COALESCE($3, picture),
          contact_number = COALESCE($4, contact_number),
          website = COALESCE($5, website),
          uen = CASE WHEN $6::text IS NULL THEN uen ELSE NULLIF($6, '') END,
          uen_verification_status = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_verification_status
            ELSE NULL
          END,
          uen_official_name = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_official_name
            ELSE NULL
          END,
          uen_entity_type = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_entity_type
            ELSE NULL
          END,
          uen_registry_status = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_registry_status
            ELSE NULL
          END,
          uen_verified_at = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_verified_at
            ELSE NULL
          END,
          uen_verification_snapshot = CASE
            WHEN $6::text IS NULL OR $6 IS NOT DISTINCT FROM uen THEN uen_verification_snapshot
            ELSE NULL
          END
         WHERE partner_id = $7
         RETURNING partner_id, partner_name, email, description, website,
                   rating, credit, picture, contact_number,
                   uen, uen_verification_status, uen_official_name,
                   uen_entity_type, uen_registry_status, uen_verified_at,
                   is_profile_complete,
                   requires_password_change, created_at, updated_at`,
        [
          partner_name,
          description,
          normalizedPicture,
          contact_number,
          normalizedWebsite,
          normalizedUen,
          id,
        ],
      );

      if (parsedCategoryIds) {
        await profileDb.query(
          "DELETE FROM partner_activity_categories WHERE partner_id = $1",
          [id],
        );
        await profileDb.query(
          `INSERT INTO partner_activity_categories (partner_id, category_id)
           SELECT $1, UNNEST($2::integer[])`,
          [id, parsedCategoryIds],
        );
      }
      await profileDb.query("COMMIT");
    } catch (error) {
      await profileDb.query("ROLLBACK");
      throw error;
    } finally {
      profileDb.release();
    }

    // -------------------------
    // 2. GET EXISTING OUTLETS
    // -------------------------
    if (Array.isArray(outlets)) {
      const existing = await pool.query(
        `SELECT * FROM outlets WHERE partner_id = $1`,
        [id],
      );

      const existingMap = new Map(existing.rows.map((o) => [o.outlet_id, o]));
      const incomingIds = new Set(
        outlets.filter((o) => o.outlet_id).map((o) => o.outlet_id),
      );

      const deleteQueries = existing.rows
        .filter((o) => !incomingIds.has(o.outlet_id))
        .map((o) =>
          pool.query(`DELETE FROM outlets WHERE outlet_id = $1`, [o.outlet_id]),
        );
      const updateQueries = outlets
        .filter((o) => o.outlet_id && existingMap.has(o.outlet_id))
        .map((o) =>
          pool.query(
            `UPDATE outlets
             SET address = $1, nearest_mrt = $2
             WHERE outlet_id = $3`,
            [o.address, o.nearest_mrt, o.outlet_id],
          ),
        );
      const insertQueries = outlets
        .filter((o) => !o.outlet_id)
        .map((o) =>
          pool.query(
            `INSERT INTO outlets (partner_id, address, nearest_mrt)
             VALUES ($1, $2, $3)`,
            [id, o.address, o.nearest_mrt],
          ),
        );

      await Promise.all([...deleteQueries, ...updateQueries, ...insertQueries]);
    }

    await client.del(`/partners/${id}`);
    const partnerWithCategories = await getPartnerByPartnerId(id);

    return res.status(200).json({
      message: "Information updated successfully!",
      partner: partnerWithCategories || updatedPartner.rows[0],
    });
  } catch (error) {
    console.error("Update Error:", error);
    res.status(500).json({ error: error.message });
  }
});

router.post("/partner-form", validInfo, async (req, res) => {
  try {
    const { companyName, companyPersonName, email, message } = req.body;
    await pool.query(
      `INSERT INTO partnerForms (
        company_name,
        contact_person_name,
        email,
        message
      )
      VALUES($1, $2, $3, $4)`,
      [companyName, companyPersonName, email, message],
    );

    // send email notification to admin
    await sendEmail(
      "admin@juniorpass.sg",
      "New Partner Enquiry",
      `
      <p>A new partner has submitted a request.</p>
      <p><strong>Company:</strong> ${companyName}</p>
      <p><strong>Contact Person:</strong> ${companyPersonName}</p>
      <p><strong>Email:</strong> ${email}</p>
      <p><strong>Message:</strong></p>
      <p>${message}</p>
      `,
    );

    res.status(201).json({
      message:
        "We've received your request. Our admin will contact you shortly.",
    });
  } catch (error) {
    console.error("ERROR in /misc/contactUs", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Change password for partners (especially for first-time login with temp password)
router.post("/change-password", authorization, async (req, res) => {
  const { newPassword } = req.body || {};
  const partner_id = req.user;

  try {
    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({
        success: false,
        message: "Invalid password format",
      });
    }

    const result = await pool.query(
      `SELECT requires_password_change
      FROM partners
      WHERE partner_id = $1`,
      [partner_id],
    );
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Partner not found",
      });
    }

    const partner = result.rows[0];
    if (!partner.requires_password_change) {
      return res.status(409).json({
        success: false,
        message: "Password change is no longer required",
      });
    }

    // Hash new password
    const hashedNewPassword = await bcrypt.hash(newPassword, 10);

    // Update password and clear password change requirement
    await pool.query(
      `UPDATE partners
       SET password = $1, requires_password_change = false, updated_at = NOW()
       WHERE partner_id = $2`,
      [hashedNewPassword, partner_id],
    );

    await revokeAuthSession(req, res, AUTH_ROLES.PARTNER);

    return res.status(200).json({
      success: true,
      message: "Password changed successfully",
      authenticated: false,
    });
  } catch (error) {
    console.error("ERROR in /partners/change-password", error.message);
    res.status(500).json({
      success: false,
      message: "Unable to change password",
    });
  }
});

// Mark profile as complete (called after partner completes their profile setup)
router.post("/complete-profile", authorization, async (req, res) => {
  const partner_id = req.user;

  try {
    await pool.query(
      `UPDATE partners
       SET is_profile_complete = true, updated_at = NOW()
       WHERE partner_id = $1`,
      [partner_id],
    );

    return res.status(200).json({
      success: true,
      message: "Profile marked as complete",
    });
  } catch (error) {
    console.error("ERROR in /partners/complete-profile", error.message);
    res.status(500).json({ error: error.message });
  }
});

const getPartnerByPartnerId = async (partnerId) => {
  try {
    const partner = await pool.query(
      `SELECT partner_id,
        partner_name,
        email,
        description,
        website,
        rating,
        picture,
        contact_number,
         CASE
           WHEN uen_verification_status = 'MATCHED' AND uen_verified_at IS NOT NULL
           THEN true
           ELSE false
         END AS is_uen_verified,
        COALESCE((
          SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
          FROM partner_activity_categories pac
          JOIN activity_categories ac ON ac.category_id = pac.category_id
          WHERE pac.partner_id = partners.partner_id AND ac.is_active = true
        ), '[]'::jsonb) AS categories,
        COALESCE((
          SELECT jsonb_agg(ac.category_id ORDER BY ac.display_order, ac.name)
          FROM partner_activity_categories pac
          JOIN activity_categories ac ON ac.category_id = pac.category_id
          WHERE pac.partner_id = partners.partner_id AND ac.is_active = true
        ), '[]'::jsonb) AS category_ids,
        created_at 
      FROM partners
      WHERE partner_id = $1
        AND NOT (
          is_suspended = true AND
          (suspension_expires_at IS NULL OR suspension_expires_at > NOW())
        )`,
      [partnerId],
    );
    return partner.rows[0];
  } catch (error) {
    console.error("ERROR in getPartnerByPartnerId:", error.message);
    throw error;
  }
};

const getListingsByPartnerId = async (partnerId) => {
  try {
    const listings = await pool.query(
      `SELECT l.*,
              COALESCE((
                SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
                FROM listing_activity_categories lac
                JOIN activity_categories ac ON ac.category_id = lac.category_id
                WHERE lac.listing_id = l.listing_id AND ac.is_active = true
              ), '[]'::jsonb) AS categories,
              COALESCE((
                SELECT jsonb_agg(ac.category_id ORDER BY ac.display_order, ac.name)
                FROM listing_activity_categories lac
                JOIN activity_categories ac ON ac.category_id = lac.category_id
                WHERE lac.listing_id = l.listing_id AND ac.is_active = true
              ), '[]'::jsonb) AS category_ids
       FROM listings l
       JOIN partners p ON p.partner_id = l.partner_id
       WHERE l.partner_id = $1
         AND l.active = true
         AND NOT (
           p.is_suspended = true AND
           (p.suspension_expires_at IS NULL OR p.suspension_expires_at > NOW())
         )
         AND EXISTS (
           SELECT 1
           FROM listingOutlets available_lo
           JOIN schedule_groups available_sg
             ON available_sg.listing_outlet_id = available_lo.listing_outlet_id
           JOIN schedules available_s
             ON available_s.schedule_group_id = available_sg.schedule_group_id
           WHERE available_lo.listing_id = l.listing_id
             AND available_s.slots > 0
             AND available_s.start_time IS NOT NULL
             AND available_s.end_time IS NOT NULL
             AND COALESCE(cardinality(available_sg.package_types), 0) > 0
         )
       ORDER BY l.created_at DESC`,
      [partnerId],
    );
    return listings.rows.map(withMinimumListingCredits);
  } catch (error) {
    console.error("ERROR in getPartnerByPartnerId:", error.message);
    throw error;
  }
};

const getPublicOutletsByPartnerId = async (partnerId) => {
  try {
    const outlets = await pool.query(
      `SELECT o.outlet_id, o.outlet_name, o.address, o.nearest_mrt,
              o.description, o.phone_number, o.images,
              COUNT(DISTINCT l.listing_id)::int AS available_class_count
       FROM outlets o
       JOIN listingOutlets lo ON lo.outlet_id = o.outlet_id
       JOIN listings l ON l.listing_id = lo.listing_id AND l.active = true
       JOIN schedule_groups sg ON sg.listing_outlet_id = lo.listing_outlet_id
       JOIN schedules s ON s.schedule_group_id = sg.schedule_group_id
       WHERE o.partner_id = $1
         AND s.slots > 0
         AND s.start_time IS NOT NULL
         AND s.end_time IS NOT NULL
         AND COALESCE(cardinality(sg.package_types), 0) > 0
       GROUP BY o.outlet_id
       ORDER BY o.outlet_name ASC`,
      [partnerId],
    );
    return outlets.rows;
  } catch (error) {
    console.error("ERROR in getPublicOutletsByPartnerId:", error.message);
    throw error;
  }
};

const getReviwesByPartnerId = async (partnerId) => {
  try {
    const reviews = await pool.query(
      "SELECT * FROM reviews WHERE partner_id = $1",
      [partnerId],
    );
    return reviews.rows;
  } catch (error) {
    console.error("ERROR in getPartnerByPartnerId:", error.message);
    throw error;
  }
};

/**
 * Partner Dashboard: Overview metrics.
 * Returns credit balance, counts of listings and bookings, and unread notifications count.
 */
router.get("/dashboard/overview", authorization, async (req, res) => {
  const partnerId = req.user;
  try {
    const [creditRes, listingsCountRes, bookingsCountRes, unreadNotifRes] =
      await Promise.all([
        pool.query(
          "SELECT COALESCE(credit, 0) AS credit FROM partners WHERE partner_id = $1",
          [partnerId],
        ),
        pool.query("SELECT COUNT(*) AS c FROM listings WHERE partner_id = $1", [
          partnerId,
        ]),
        pool.query(
          `SELECT COUNT(*) AS c
           FROM bookings b
           JOIN listings l ON l.listing_id = b.listing_id
           WHERE l.partner_id = $1`,
          [partnerId],
        ),
        pool.query(
          `SELECT COUNT(*) AS c
           FROM notifications
           WHERE recipient_type = $2 AND recipient_id = $1 AND is_read = false`,
          [partnerId, AUTH_ROLES.PARTNER],
        ),
      ]);

    return res.status(200).json({
      credit: parseInt(creditRes.rows[0]?.credit || 0, 10),
      listings: parseInt(listingsCountRes.rows[0]?.c || 0, 10),
      bookings: parseInt(bookingsCountRes.rows[0]?.c || 0, 10),
      unread_notifications: parseInt(unreadNotifRes.rows[0]?.c || 0, 10),
    });
  } catch (error) {
    console.error("ERROR in GET /partners/dashboard/overview", error.message);
    return res.status(500).json({ error: error.message });
  }
});

/**
 * Partner Dashboard: Bookings stream with pagination.
 * Query: ?page=1&limit=10
 */
router.get("/dashboard/bookings", authorization, async (req, res) => {
  const partnerId = req.user;
  const page = Math.max(parseInt(req.query.page || "1", 10), 1);
  const limit = Math.max(parseInt(req.query.limit || "10", 10), 1);
  const offset = (page - 1) * limit;

  try {
    const [list, count] = await Promise.all([
      pool.query(
        `SELECT b.*, l.listing_title
         FROM bookings b
         JOIN listings l ON l.listing_id = b.listing_id
         WHERE l.partner_id = $1
         ORDER BY b.created_at DESC
         LIMIT $2 OFFSET $3`,
        [partnerId, limit, offset],
      ),
      pool.query(
        `SELECT COUNT(*) AS total
         FROM bookings b
         JOIN listings l ON l.listing_id = b.listing_id
         WHERE l.partner_id = $1`,
        [partnerId],
      ),
    ]);

    return res.status(200).json({
      page,
      limit,
      total: parseInt(count.rows[0]?.total || 0, 10),
      data: list.rows,
    });
  } catch (error) {
    console.error("ERROR in GET /partners/dashboard/bookings", error.message);
    return res.status(500).json({ error: error.message });
  }
});

/**
 * Partner Dashboard: Export bookings CSV.
 * Optional Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD
 */
router.get("/dashboard/bookings/export", authorization, async (req, res) => {
  const partnerId = req.user;
  const { from, to } = req.query;

  try {
    const clauses = ["l.partner_id = $1"];
    const params = [partnerId];
    let idx = 2;

    if (from) {
      clauses.push(`b.created_at >= $${idx++}`);
      params.push(new Date(from));
    }
    if (to) {
      clauses.push(`b.created_at <= $${idx++}`);
      params.push(new Date(to));
    }

    const whereSQL = "WHERE " + clauses.join(" AND ");

    const result = await pool.query(
      `
      SELECT b.booking_id, b.user_id, b.listing_id, l.listing_title, b.start_date, b.end_date, b.created_at
      FROM bookings b
      JOIN listings l ON l.listing_id = b.listing_id
      ${whereSQL}
      ORDER BY b.created_at DESC
      `,
      params,
    );

    // Build CSV
    const headers = [
      "booking_id",
      "user_id",
      "listing_id",
      "listing_title",
      "start_date",
      "end_date",
      "created_at",
    ];
    const rows = result.rows.map((r) =>
      [
        r.booking_id,
        r.user_id,
        r.listing_id,
        (r.listing_title || "").replaceAll('"', '""'),
        r.start_date?.toISOString?.() || r.start_date,
        r.end_date?.toISOString?.() || r.end_date,
        r.created_at?.toISOString?.() || r.created_at,
      ]
        .map((v) =>
          v === null || typeof v === "undefined" ? "" : `"${String(v)}"`,
        )
        .join(","),
    );
    const csv = [headers.join(","), ...rows].join("\n");

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", 'attachment; filename="bookings.csv"');
    return res.status(200).send(csv);
  } catch (error) {
    console.error(
      "ERROR in GET /partners/dashboard/bookings/export",
      error.message,
    );
    return res.status(500).json({ error: error.message });
  }
});

router.post("/forgot-password", forgotPasswordLimiter, async (req, res) => {
  const email = req.body?.email?.trim();
  const genericMessage = "If that account exists, we've sent a reset email";

  if (!email) {
    return res.status(400).json({ message: "Email is required" });
  }

  try {
    const result = await pool.query(
      `SELECT partner_id FROM partners WHERE email = $1`,
      [email],
    );

    if (result.rowCount === 0) {
      return res.status(200).json({ message: genericMessage });
    }

    const partnerId = result.rows[0].partner_id;
    const token = createResetToken();
    const hashedToken = hashResetToken(token);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const resetTable = await resolvePasswordResetTable(pool);

    await pool.query(`DELETE FROM ${resetTable} WHERE user_id = $1`, [partnerId]);

    const resetRequest = await pool.query(
      `INSERT INTO ${resetTable} (user_id, token, expires_at)
       VALUES ($1, $2, $3)
       RETURNING reset_id`,
      [partnerId, hashedToken, expiresAt],
    );

    const resetURL = buildResetPasswordUrl(req, token);
    const emailContent = resetPasswordHtmlTemplate(resetURL);

    try {
      await sendEmail(email, "Password Reset Request", emailContent);
    } catch (emailError) {
      await pool.query(`DELETE FROM ${resetTable} WHERE reset_id = $1`, [
        resetRequest.rows[0].reset_id,
      ]);
      throw emailError;
    }

    res.status(200).json({ message: genericMessage });
  } catch (err) {
    console.error("ERROR in /partners/forgot-password:", err.message);
    res.status(500).json({
      message: "We couldn't send the reset email. Please try again shortly.",
    });
  }
});

router.post("/reset-password", resetPasswordLimiter, async (req, res) => {
  const { token, newPassword } = req.body;

  if (!token || !newPassword) {
    return res.status(400).json({ message: "Reset token and password are required" });
  }

  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({ message: "Password does not meet complexity requirements" });
  }

  try {
    const hashedToken = hashResetToken(token);
    const resetTable = await resolvePasswordResetTable(pool);
    const resetResult = await pool.query(
      `SELECT reset_id, user_id, expires_at
       FROM ${resetTable}
       WHERE token IN ($1, $2)
       ORDER BY CASE WHEN token = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [hashedToken, token],
    );

    if (resetResult.rows.length === 0) {
      return res.status(400).json({ message: "Invalid or expired token" });
    }

    const { reset_id, user_id, expires_at } = resetResult.rows[0];

    if (new Date() > new Date(expires_at)) {
      await pool.query(`DELETE FROM ${resetTable} WHERE reset_id = $1`, [reset_id]);
      return res.status(400).json({ message: "Token expired" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    const dbClient = await pool.connect();
    try {
      await dbClient.query("BEGIN");
      await dbClient.query(
        `UPDATE partners SET password = $1, updated_at = NOW() WHERE partner_id = $2`,
        [hashedPassword, user_id],
      );
      await dbClient.query(`DELETE FROM ${resetTable} WHERE user_id = $1`, [user_id]);
      await dbClient.query("COMMIT");
    } catch (transactionError) {
      await dbClient.query("ROLLBACK");
      throw transactionError;
    } finally {
      dbClient.release();
    }

    res.status(200).json({ message: "Password updated successfully" });
  } catch (err) {
    console.error("ERROR in /partners/reset-password:", err.message);
    res.status(500).json({ message: "Unable to reset password. Please try again." });
  }
});

module.exports = router;
