const express = require("express");
const router = express.Router();
const pool = require("../db");
const { AUTH_ROLES } = require("../constants/auth");
const authorization = require("../middleware/authorization").forRole(
  AUTH_ROLES.PARTNER,
);
const etagMiddleware = require("../middleware/etagMiddleware");
const cacheMiddleware = require("../middleware/cacheMiddleware");
const client = require("../utils/redisClient");
const { getDollarsPerCredit } = require("../utils/platformSettings");
const {
  deleteCloudinaryImage,
} = require("../services/storage/storage.service");
const { parseCategoryIds } = require("../utils/categories");
const { withMinimumListingCredits } = require("../utils/listingPricing");
const { getShortTermPrice } = require("../utils/packageCredits");
const { normalizeBookingPolicy } = require("../utils/bookingPolicy");
const {
  ContentSecurityValidationError,
  normalizeCloudinaryImageList,
} = require("../utils/contentSecurity");
const {
  dateOnly,
  hasStructuralScheduleChange,
} = require("../utils/listingScheduleEdits");
const {
  recordAuditEvent,
  requestAuditId,
} = require("../services/auditLog.service");

require("dotenv").config();
router.use(etagMiddleware);

async function invalidateListingCaches() {
  try {
    let cursor = "0";
    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        "MATCH",
        "*listings*",
        "COUNT",
        100,
      );
      cursor = nextCursor;
      if (keys.length > 0) await client.del(...keys);
    } while (cursor !== "0");
  } catch (error) {
    console.error("Listing cache invalidation failed:", error.message);
  }
}

function singaporeToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isPastStartDate(value) {
  if (!value) return false;
  const date = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date < singaporeToday();
}

// create listing
router.post("", authorization, async (req, res) => {
  let db;
  let transactionOpen = false;
  try {
    const {
      partner_id,
      title,
      // lesson_type,
      description,
      category_ids,
      age_groups,
      images,
      outlets,
    } = req.body;

    const partnerIdFromToken = req.user;
    const parsedCategoryIds = parseCategoryIds(category_ids);
    const bookingPolicy = normalizeBookingPolicy(req.body);
    let normalizedImages = images;
    try {
      normalizedImages = normalizeCloudinaryImageList(images || [], {
        allowEmpty: true,
      });
    } catch (error) {
      if (error instanceof ContentSecurityValidationError) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }

    if (!bookingPolicy) {
      return res.status(400).json({
        error: "Invalid booking policy",
        details:
          "Policy hours must be between 0 and 720, refund percentages between 0 and 100, and requirements no longer than 2,000 characters.",
      });
    }

    // Validation: Check for required fields
    if (
      !title ||
      // !lesson_type ||
      !description ||
      !parsedCategoryIds ||
      parsedCategoryIds.length === 0 ||
      !age_groups ||
      !Array.isArray(outlets) ||
      outlets.length === 0
    ) {
      return res.status(400).json({
        error: "Missing required fields",
        details: {
          title: !title ? "Title is required" : null,
          // lesson_type: !lesson_type ? "Lesson type is required" : null,
          description: !description ? "Description is required" : null,
          categories:
            !parsedCategoryIds || parsedCategoryIds.length === 0
              ? "At least one category is required"
              : null,
          age_groups: !age_groups ? "Age groups are required" : null,
          outlets:
            !Array.isArray(outlets) || outlets.length === 0
              ? "At least one outlet is required"
              : null,
        },
      });
    }

    const invalidProgramme = outlets.some(
      (outlet) =>
        !outlet?.outlet_id ||
        !Array.isArray(outlet.schedule_groups) ||
        outlet.schedule_groups.length === 0 ||
        outlet.schedule_groups.some(
          (schedule) =>
            !Array.isArray(schedule.time_slots) ||
            schedule.time_slots.length === 0 ||
            (schedule.is_progressive &&
              (!Number.isInteger(schedule.capacity) ||
                schedule.capacity < 1 ||
                schedule.capacity > 100)) ||
            schedule.time_slots.some(
              (slot) =>
                !slot?.day ||
                !Array.isArray(slot.timeslot) ||
                slot.timeslot.length !== 2 ||
                !slot.timeslot[0] ||
                !slot.timeslot[1] ||
                (!schedule.is_progressive &&
                  (!Number.isInteger(slot.slots) ||
                    slot.slots < 1 ||
                    slot.slots > 100)),
            ),
        ),
    );

    if (invalidProgramme) {
      return res.status(400).json({
        error:
          "Each outlet needs at least one complete schedule with a day, time, and capacity",
      });
    }

    const hasPastProgressiveStartDate = outlets.some((outlet) =>
      outlet.schedule_groups.some(
        (schedule) =>
          schedule.is_progressive &&
          isPastStartDate(schedule.full_term_start_date),
      ),
    );

    if (hasPastProgressiveStartDate) {
      return res.status(400).json({
        error: "Progressive class start date cannot be earlier than today",
      });
    }

    const outletIds = outlets.map((outlet) => outlet.outlet_id);
    if (new Set(outletIds).size !== outletIds.length) {
      return res
        .status(400)
        .json({ error: "An outlet can only be added once" });
    }

    const ownedOutlets = await pool.query(
      `SELECT outlet_id
       FROM outlets
       WHERE partner_id = $1 AND outlet_id = ANY($2::uuid[])`,
      [partnerIdFromToken, outletIds],
    );
    if (ownedOutlets.rowCount !== outletIds.length) {
      return res.status(403).json({
        error: "One or more selected outlets do not belong to this partner",
      });
    }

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

    db = await pool.connect();
    await db.query("BEGIN");
    transactionOpen = true;

    // Note: We allow empty images array here because images are uploaded after listing creation
    // The constraint will be enforced when the listing is finalized (PATCH with images)

    // insert listing
    const listing = await db.query(
      `INSERT INTO listings (
        partner_id,
        listing_title,
        description,
        age_groups,
        rating,
        images,
        active,
        cancellation_notice_hours,
        refund_before_deadline_percent,
        refund_after_deadline_percent,
        makeup_allowed,
        makeup_notice_hours,
        class_requirements
      ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        partnerIdFromToken,
        title,
        // lesson_type,
        description,
        age_groups,
        0,
        images,
        true,
        bookingPolicy.cancellation_notice_hours,
        bookingPolicy.refund_before_deadline_percent,
        bookingPolicy.refund_after_deadline_percent,
        bookingPolicy.makeup_allowed,
        bookingPolicy.makeup_notice_hours,
        bookingPolicy.class_requirements,
      ],
    );

    const listing_id = listing.rows[0].listing_id;

    await db.query(
      `INSERT INTO listing_activity_categories (listing_id, category_id)
       SELECT $1, UNNEST($2::integer[])`,
      [listing_id, parsedCategoryIds],
    );

    // Insert outlets and schedule groups
    for (let outlet of outlets) {
      const { outlet_id, schedule_groups } = outlet;

      // Insert into listingOutlets
      const listingOutlet = await db.query(
        `INSERT INTO listingOutlets (listing_id, outlet_id) VALUES($1, $2) RETURNING *`,
        [listing_id, outlet_id],
      );
      const listing_outlet_id = listingOutlet.rows[0].listing_outlet_id;

      // Each schedule represents one enrollable program
      for (let schedule of schedule_groups || []) {
        const {
          time_slots,
          frequency,
          package_types,
          is_progressive,
          capacity,
          full_term_start_date,
          full_term_class_count,
          short_term_class_count,
          price_payg,
          price_fullterm,
          price_shortterm,
        } = schedule;
        const normalizedShortTermPrice = Array.isArray(package_types) &&
          package_types.includes("short-term")
          ? getShortTermPrice({
              price_fullterm,
              full_term_class_count,
              short_term_class_count,
            })
          : null;
        if (package_types?.includes("short-term") && !normalizedShortTermPrice) {
          await db.query("ROLLBACK");
          return res.status(400).json({
            error:
              "Short-term pricing requires a full-term price and class count",
          });
        }
        const pricingDollarsPerCredit = await getDollarsPerCredit();

        // 1. Insert schedule_group (the enrollable program)
        const scheduleGroupResult = await db.query(
          `INSERT INTO schedule_groups (
            listing_outlet_id,
            package_types,
            is_progressive,
            capacity,
            full_term_start_date,
            full_term_class_count,
            short_term_class_count,
            price_payg,
            price_fullterm,
            price_shortterm,
            frequency,
            pricing_dollars_per_credit
          ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING schedule_group_id`,
          [
            listing_outlet_id,
            package_types || ["pay-as-you-go"],
            is_progressive || false,
            is_progressive ? capacity : null,
            full_term_start_date || null,
            full_term_class_count || null,
            short_term_class_count || null,
            price_payg || null,
            price_fullterm || null,
            normalizedShortTermPrice,
            frequency,
            pricingDollarsPerCredit,
          ],
        );

        const schedule_group_id = scheduleGroupResult.rows[0].schedule_group_id;

        // 2. Insert time slots for this schedule group
        for (let slot of time_slots || []) {
          const { day, timeslot, slots: slotCapacity } = slot;

          // Parse timeslot array: [start, end]
          const start_time = timeslot && timeslot[0] ? timeslot[0] : null;
          const end_time = timeslot && timeslot[1] ? timeslot[1] : null;

          await db.query(
            `INSERT INTO schedules (
              schedule_group_id,
              listing_outlet_id,
              day,
              start_time,
              end_time,
              slots
            ) VALUES($1, $2, $3, $4, $5, $6)`,
            [
              schedule_group_id,
              listing_outlet_id,
              day,
              start_time,
              end_time,
              is_progressive ? capacity : slotCapacity,
            ],
          );
        }
      }
    }

    await recordAuditEvent(db, {
      actorType: AUTH_ROLES.PARTNER,
      actorId: req.user,
      action: "CLASS_CREATED",
      entityType: "class",
      entityId: listing_id,
      after: {
        listing_title: listing.rows[0].listing_title,
        active: listing.rows[0].active,
        age_groups: listing.rows[0].age_groups,
        category_ids: parsedCategoryIds,
      },
      metadata: { outlet_count: outlets.length },
      requestId: requestAuditId(req),
    });

    await db.query("COMMIT");
    transactionOpen = false;

    // Invalidate cache
    await client.del("/listings");

    // Admin notifications: new listing created
    // try {
    //   await pool.query(
    //     `INSERT INTO notifications (recipient_type, recipient_id, type, title, message, data)
    //      SELECT 'admin', admin_id, 'new_listing', 'New listing created', 'A new listing has been created.',
    //             jsonb_build_object('listing_id', $1, 'partner_id', $2, 'title', $3)
    //      FROM admins`,
    //     [listing_id, partnerIdFromToken, title],
    //   );
    // } catch (notifyErr) {
    //   console.error(
    //     "Failed to insert admin notification (new listing):",
    //     notifyErr.message,
    //   );
    // }

    res.status(201).json({
      message: "Listing has been created!",
      data: listing.rows[0],
    });
  } catch (err) {
    if (db && transactionOpen) await db.query("ROLLBACK");
    console.error("ERROR in /listings POST", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    db?.release();
  }
});

// get all listings
router.get("", cacheMiddleware, async (req, res) => {
  try {
    const listings = await pool.query(
      ` SELECT
        l.*,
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
        ), '[]'::jsonb) AS category_ids,
        json_build_object(
          'partner_id', p.partner_id,
          'partner_name', p.partner_name,
          'email', p.email,
          'categories', COALESCE((
            SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
            FROM partner_activity_categories pac
            JOIN activity_categories ac ON ac.category_id = pac.category_id
            WHERE pac.partner_id = p.partner_id AND ac.is_active = true
          ), '[]'::jsonb),
          'contact_number', p.contact_number,
          'rating', p.rating,
          'picture', p.picture,
          'website', p.website
        ) AS partner_info,
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'outlet_id', o.outlet_id,
              'outlet_address', o.address,
              'nearest_mrt', o.nearest_mrt,
              'schedule_groups', (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'schedule_group_id', sg.schedule_group_id,
                    'package_types', sg.package_types,
                    'is_progressive', COALESCE(sg.is_progressive, false),
                    'capacity', sg.capacity,
                    'full_term_start_date', sg.full_term_start_date,
                    'full_term_class_count', sg.full_term_class_count,
                    'short_term_class_count', sg.short_term_class_count,
                    'price_payg', sg.price_payg,
                    'price_fullterm', sg.price_fullterm,
                    'price_shortterm', sg.price_shortterm,
                    'pricing_dollars_per_credit', sg.pricing_dollars_per_credit,
                    'frequency', sg.frequency,
                    'time_slots', (
                      SELECT jsonb_agg(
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
                      )
                      FROM schedules s
                      WHERE s.schedule_group_id = sg.schedule_group_id
                    )
                  )
                )
                FROM schedule_groups sg
                WHERE sg.listing_outlet_id = lo.listing_outlet_id
                  AND (
                    NOT COALESCE(sg.is_progressive, false)
                    OR sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
                  )
                  AND (
                    NOT COALESCE(sg.is_progressive, false)
                    OR sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
                  )
              )
            )
          )
          FROM listingOutlets lo
          LEFT JOIN outlets o ON o.outlet_id = lo.outlet_id
          WHERE lo.listing_id = l.listing_id
        ) AS outlets_info
      FROM listings l
      JOIN partners p ON p.partner_id = l.partner_id
      WHERE l.active = true
        AND NOT (
          p.is_suspended = true AND
          (p.suspension_expires_at IS NULL OR p.suspension_expires_at > NOW())
        )
        AND (
          CASE
            WHEN jsonb_typeof(l.images) = 'array' THEN jsonb_array_length(l.images) > 0
            ELSE false
          END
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
            AND (
              NOT COALESCE(available_sg.is_progressive, false)
              OR available_sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
            )
        )
      ORDER BY l.created_at DESC;
      `,
    );
    return res.status(200).json(listings.rows.map(withMinimumListingCredits));
  } catch (err) {
    console.error("ERROR in /listings GET", err.message);
    res.status(500).json({ error: err.message });
  }
});

// get listing by listing_id
router.get("/:id([0-9a-fA-F-]{36})", cacheMiddleware, async (req, res) => {
  const id = req.params.id;

  try {
    const listing = await pool.query(
      `
      SELECT
        l.*,
        (
          SELECT COUNT(*)::integer
          FROM bookings b
          WHERE b.listing_id = l.listing_id
            AND b.status = 'confirmed'
        ) AS signup_count,
        EXISTS (
          SELECT 1 FROM bookings booking_history
          WHERE booking_history.listing_id = l.listing_id
        ) AS has_booking_history,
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
        ), '[]'::jsonb) AS category_ids,
        json_build_object(
          'partner_id', p.partner_id,
          'partner_name', p.partner_name,
          'email', p.email,
          'categories', COALESCE((
            SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
            FROM partner_activity_categories pac
            JOIN activity_categories ac ON ac.category_id = pac.category_id
            WHERE pac.partner_id = p.partner_id AND ac.is_active = true
          ), '[]'::jsonb),
          'contact_number', p.contact_number,
          'rating', p.rating,
          'picture', p.picture,
          'website', p.website
        ) AS partner_info,
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'outlet_id', o.outlet_id,
              'outlet_address', o.address,
              'nearest_mrt', o.nearest_mrt,
              'schedule_groups', (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'schedule_group_id', sg.schedule_group_id,
                    'package_types', sg.package_types,
                    'is_progressive', COALESCE(sg.is_progressive, false),
                    'capacity', sg.capacity,
                    'full_term_start_date', sg.full_term_start_date,
                    'full_term_class_count', sg.full_term_class_count,
                    'short_term_class_count', sg.short_term_class_count,
                    'price_payg', sg.price_payg,
                    'price_fullterm', sg.price_fullterm,
                    'price_shortterm', sg.price_shortterm,
                    'pricing_dollars_per_credit', sg.pricing_dollars_per_credit,
                    'frequency', sg.frequency,
                    'time_slots', (
                      SELECT jsonb_agg(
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
                      )
                      FROM schedules s
                      WHERE s.schedule_group_id = sg.schedule_group_id
                    )
                  )
                )
                FROM schedule_groups sg
                WHERE sg.listing_outlet_id = lo.listing_outlet_id
                  AND (
                    NOT COALESCE(sg.is_progressive, false)
                    OR sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
                  )
              )
            )
          )
          FROM listingOutlets lo
          LEFT JOIN outlets o ON o.outlet_id = lo.outlet_id
          WHERE lo.listing_id = l.listing_id
        ) AS outlets_info
      FROM listings l
      JOIN partners p ON p.partner_id = l.partner_id
      WHERE l.listing_id = $1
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
            AND (
              NOT COALESCE(available_sg.is_progressive, false)
              OR available_sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
            )
        )
      ORDER BY l.created_at DESC;`,
      [id],
    );

    return res.status(200).json(withMinimumListingCredits(listing.rows[0]));
  } catch (err) {
    console.error(`ERROR in /listings/${id} GET`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// get listing by partner_id
router.get("/partner/:partnerId", async (req, res) => {
  const { partnerId } = req.params;

  try {
    const listings = await pool.query(
      `
      SELECT
        l.*,
        (
          SELECT COUNT(*)::integer
          FROM bookings b
          WHERE b.listing_id = l.listing_id
            AND b.status = 'confirmed'
        ) AS signup_count,
        EXISTS (
          SELECT 1 FROM bookings booking_history
          WHERE booking_history.listing_id = l.listing_id
        ) AS has_booking_history,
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
        ), '[]'::jsonb) AS category_ids,
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'outlet_id', o.outlet_id,
              'outlet_address', o.address,
              'nearest_mrt', o.nearest_mrt,
              'schedule_groups', (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'schedule_group_id', sg.schedule_group_id,
                    'package_types', sg.package_types,
                    'is_progressive', COALESCE(sg.is_progressive, false),
                    'capacity', sg.capacity,
                    'full_term_start_date', sg.full_term_start_date,
                    'full_term_class_count', sg.full_term_class_count,
                    'short_term_class_count', sg.short_term_class_count,
                    'price_payg', sg.price_payg,
                    'price_fullterm', sg.price_fullterm,
                    'price_shortterm', sg.price_shortterm,
                    'pricing_dollars_per_credit', sg.pricing_dollars_per_credit,
                    'frequency', sg.frequency,
                    'time_slots', (
                      SELECT jsonb_agg(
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
                      )
                      FROM schedules s
                      WHERE s.schedule_group_id = sg.schedule_group_id
                    )
                  )
                )
                FROM schedule_groups sg
                WHERE sg.listing_outlet_id = lo.listing_outlet_id
                  AND (
                    NOT COALESCE(sg.is_progressive, false)
                    OR sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
                  )
              )
            )
          )
          FROM listingOutlets lo
          LEFT JOIN outlets o ON o.outlet_id = lo.outlet_id
          WHERE lo.listing_id = l.listing_id
        ) AS outlets_info
      FROM listings l
      WHERE l.partner_id = $1
        AND l.active = true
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
            AND (
              NOT COALESCE(available_sg.is_progressive, false)
              OR available_sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
            )
        )
      ORDER BY l.created_at DESC;`,
      [partnerId],
    );

    return res.status(200).json(listings.rows.map(withMinimumListingCredits));
  } catch (error) {
    console.error(`ERROR in /listings/partner/${partnerId} GET`, error.message);
    res.status(500).json({ error: error.message });
  }
});

// edit listing
router.patch("/:id", authorization, async (req, res) => {
  const id = req.params.id;
  let db;
  let transactionOpen = false;
  try {
    // Fetch the existing listing
    const existingListing = await pool.query(
      "SELECT * FROM listings WHERE listing_id = $1",
      [id],
    );

    if (existingListing.rows.length === 0) {
      return res.status(404).json({ error: "Listing not found" });
    }

    const listing = existingListing.rows[0];

    // Authorize partner ownership
    if (listing.partner_id !== req.user) {
      return res
        .status(403)
        .json({ error: "Not authorized to modify this listing" });
    }

    const bookingPolicy = normalizeBookingPolicy(req.body, listing);
    if (!bookingPolicy) {
      return res.status(400).json({
        error: "Invalid booking policy",
        details:
          "Policy hours must be between 0 and 720, refund percentages between 0 and 100, and requirements no longer than 2,000 characters.",
      });
    }

    // Merge existing data with new data (partial update)
    const updatedData = {
      listing_title: req.body.listing_title ?? listing.listing_title,
      // lesson_type: req.body.lesson_type ?? listing.lesson_type,
      description: req.body.description ?? listing.description,
      age_groups: req.body.age_groups ?? listing.age_groups,
      images: req.body.images ?? listing.images,
    };
    if (req.body.images !== undefined) {
      try {
        updatedData.images = normalizeCloudinaryImageList(req.body.images, {
          allowEmpty: false,
        });
      } catch (error) {
        if (error instanceof ContentSecurityValidationError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }
    }
    const parsedCategoryIds =
      req.body.category_ids === undefined
        ? undefined
        : parseCategoryIds(req.body.category_ids);

    if (
      req.body.category_ids !== undefined &&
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

    // Validate images: must have at least one image
    if (
      !updatedData.images ||
      !Array.isArray(updatedData.images) ||
      updatedData.images.length === 0
    ) {
      return res.status(400).json({
        error: "Images validation failed",
        message: "Listing must have at least one image",
      });
    }

    db = await pool.connect();
    await db.query("BEGIN");
    transactionOpen = true;

    // Update listing (credit/price removed - credit is per-schedule)
    const updatedListing = await db.query(
      `UPDATE listings SET
        listing_title = $1,
        description = $2,
        age_groups = $3,
        images = $4,
        cancellation_notice_hours = $5,
        refund_before_deadline_percent = $6,
        refund_after_deadline_percent = $7,
        makeup_allowed = $8,
        makeup_notice_hours = $9,
        class_requirements = $10
      WHERE listing_id = $11 RETURNING *`,
      [
        updatedData.listing_title,
        updatedData.description,
        updatedData.age_groups,
        JSON.stringify(updatedData.images),
        bookingPolicy.cancellation_notice_hours,
        bookingPolicy.refund_before_deadline_percent,
        bookingPolicy.refund_after_deadline_percent,
        bookingPolicy.makeup_allowed,
        bookingPolicy.makeup_notice_hours,
        bookingPolicy.class_requirements,
        id,
      ],
    );

    if (parsedCategoryIds) {
      await db.query(
        "DELETE FROM listing_activity_categories WHERE listing_id = $1",
        [id],
      );
      await db.query(
        `INSERT INTO listing_activity_categories (listing_id, category_id)
         SELECT $1, UNNEST($2::integer[])`,
        [id, parsedCategoryIds],
      );
    }

    await recordAuditEvent(db, {
      actorType: AUTH_ROLES.PARTNER,
      actorId: req.user,
      action: "CLASS_UPDATED",
      entityType: "class",
      entityId: id,
      before: {
        listing_title: listing.listing_title,
        description: listing.description,
        age_groups: listing.age_groups,
        active: listing.active,
      },
      after: {
        listing_title: updatedListing.rows[0].listing_title,
        description: updatedListing.rows[0].description,
        age_groups: updatedListing.rows[0].age_groups,
        active: updatedListing.rows[0].active,
      },
      metadata: parsedCategoryIds ? { category_ids: parsedCategoryIds } : {},
      requestId: requestAuditId(req),
    });

    await db.query("COMMIT");
    transactionOpen = false;
    await Promise.all([client.del(`/listings/${id}`), client.del(`/listings`)]);

    res.status(200).json({
      message: "Listing has been updated!",
      data: updatedListing.rows[0],
    });
  } catch (error) {
    if (db && transactionOpen) await db.query("ROLLBACK");
    console.error(`ERROR in PATCH /listings/${id}:`, error);
    res.status(500).json({ error: error.message });
  } finally {
    db?.release();
  }
});

router.delete("/:id", authorization, async (req, res) => {
  const id = req.params.id;
  let db;
  try {
    db = await pool.connect();
    await db.query("BEGIN");

    // Lock the listing so a booking cannot be inserted between this check and
    // the delete. A booking's foreign-key check conflicts with this row lock.
    const { rows } = await db.query(
      `SELECT l.images, l.listing_title, l.active,
              l.partner_id,
              EXISTS (
                SELECT 1
                FROM bookings b
                WHERE b.listing_id = l.listing_id
              ) AS has_booking_history
       FROM listings l
       WHERE l.listing_id = $1
       FOR UPDATE`,
      [id],
    );

    if (rows.length === 0) {
      await db.query("ROLLBACK");
      return res.status(404).json({ error: "Listing not found" });
    }
    if (rows[0].partner_id !== req.user) {
      await db.query("ROLLBACK");
      return res
        .status(403)
        .json({ error: "Not authorized to delete this listing" });
    }
    if (rows[0].has_booking_history) {
      await db.query("ROLLBACK");
      return res.status(409).json({
        error:
          "Listings with booking history cannot be deleted. Keep the listing for your records or make it inactive when no upcoming confirmed bookings remain.",
        code: "ENROLLED_LISTING_DELETE_BLOCKED",
      });
    }

    const imageURLs = rows[0].images;
    await db.query(`DELETE FROM listings WHERE listing_id = $1`, [id]);
    await recordAuditEvent(db, {
      actorType: AUTH_ROLES.PARTNER,
      actorId: req.user,
      action: "CLASS_DELETED",
      entityType: "class",
      entityId: id,
      before: {
        listing_title: rows[0].listing_title,
        active: rows[0].active,
      },
      requestId: requestAuditId(req),
    });
    await db.query("COMMIT");

    if (Array.isArray(imageURLs) && imageURLs.length > 0) {
      try {
        await deleteCloudinaryImage(imageURLs);
      } catch (imageError) {
        console.error(
          `Listing ${id} was deleted but its remote images could not be removed:`,
          imageError.message,
        );
      }
    }

    // Invalidate the cache
    await client.del(`/listings/${id}`);

    // Optionally, invalidate or update related cache entries, like the list of all listings
    await client.del("/listings");

    res.status(200).json({
      message: "Listing has been deleted!",
    });
  } catch (error) {
    if (db) await db.query("ROLLBACK").catch(() => {});
    console.error(`ERROR in /listings/${id} DELETE`, error.message);
    res.status(500).json({ error: error.message });
  } finally {
    db?.release();
  }
});

// make it inactive
router.patch("/:listing_id/status", authorization, async (req, res) => {
  const { listing_id } = req.params;
  const { active } = req.body;

  if (typeof active !== "boolean") {
    return res.status(400).json({ error: "Active status must be a boolean" });
  }

  try {
    const result = await pool.query(
      `UPDATE listings
       SET active = $1
       WHERE listing_id = $2 AND partner_id = $3
         AND (
           $1::boolean = true
           OR NOT EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.listing_id = listings.listing_id
               AND b.status = 'confirmed'
           )
         )
       RETURNING listing_id`,
      [active, listing_id, req.user],
    );

    if (result.rowCount === 0) {
      const listingCheck = await pool.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.listing_id = l.listing_id
               AND b.status = 'confirmed'
           ) AS has_signups
         FROM listings l
         WHERE l.listing_id = $1 AND l.partner_id = $2`,
        [listing_id, req.user],
      );

      if (listingCheck.rows[0]?.has_signups && active === false) {
        return res.status(409).json({
          error: "Listings with sign-ups cannot be set to inactive",
        });
      }

      return res
        .status(404)
        .json({ error: "Listing not found or not owned by this partner" });
    }

    await invalidateListingCaches();

    res.status(200).json({
      message: "Listing status updated successfully.",
    });
  } catch (error) {
    console.error(
      `ERROR in /listings/${listing_id}/status PATCH`,
      error.message,
    );
    res.status(500).json({ error: error.message });
  }
});

/**
 * Partner: Edit schedules for a listing
 * Updates schedule groups atomically. Once a listing has bookings, existing
 * outlet and schedule structures are immutable; only future pricing and new
 * outlets may be changed.
 * Payload:
 * {
 *   "outlets": [
 *     {
 *       "outlet_id": "uuid",
 *       "schedules": [
 *         {
 *           "time_slots": [
 *             { "day": "Saturday", "timeslot": ["09:00", "10:00"] },
 *             { "day": "Sunday", "timeslot": ["09:00", "10:00"] }
 *           ],
 *           "frequency": "Weekly",
 *           "slots": 10,
 *           "package_types": ["full-term"],
 *           "is_progressive": true,
 *           "full_term_class_count": 20,
 *           "price_fullterm": 1000
 *         }
 *       ]
 *     }
 *   ]
 * }
 */
router.patch("/:id/schedules", authorization, async (req, res) => {
  const listing_id = req.params.id;
  const { outlets } = req.body;

  try {
    // Validate input
    if (!Array.isArray(outlets) || outlets.length === 0) {
      return res.status(400).json({ error: "No outlets/schedules provided" });
    }

    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");

      // Serialize structural edits with booking creation. PostgreSQL's foreign
      // key check takes a conflicting key-share lock on this listing row.
      const listingOwner = await tx.query(
        `SELECT partner_id, listing_title
         FROM listings
         WHERE listing_id = $1
         FOR UPDATE`,
        [listing_id],
      );
      if (listingOwner.rowCount === 0) {
        await tx.query("ROLLBACK");
        return res.status(404).json({ error: "Listing not found" });
      }
      if (listingOwner.rows[0].partner_id !== req.user) {
        await tx.query("ROLLBACK");
        return res
          .status(403)
          .json({ error: "Not authorized to modify this listing" });
      }

      const bookingState = await tx.query(
        `SELECT EXISTS (
           SELECT 1 FROM bookings WHERE listing_id = $1
         ) AS has_bookings`,
        [listing_id],
      );
      const listingHasBookings = bookingState.rows[0].has_bookings;
      const existingOutletMappings = await tx.query(
        `SELECT listing_outlet_id, outlet_id
         FROM listingOutlets
         WHERE listing_id = $1`,
        [listing_id],
      );
      const existingOutletByOutletId = new Map(
        existingOutletMappings.rows.map((row) => [row.outlet_id, row]),
      );

      if (listingHasBookings) {
        const submittedOutletIds = new Set(outlets.map((outlet) => outlet.outlet_id));
        const removedExistingOutlet = existingOutletMappings.rows.some(
          (mapping) => !submittedOutletIds.has(mapping.outlet_id),
        );
        if (removedExistingOutlet) {
          await tx.query("ROLLBACK");
          return res.status(409).json({
            code: "ENROLLED_LISTING_STRUCTURE_LOCKED",
            error:
              "Existing outlets cannot be removed after the listing has bookings. Add a new outlet or deactivate the listing instead.",
          });
        }
      }

      for (const outlet of outlets) {
        const { outlet_id, schedules } = outlet;
        if (!outlet_id || !Array.isArray(schedules)) {
          await tx.query("ROLLBACK");
          return res.status(400).json({ error: "Invalid outlet payload" });
        }

        // Ensure listingOutlets mapping exists, else create
        const existingOutletMapping = existingOutletByOutletId.get(outlet_id);
        const loResult = existingOutletMapping
          ? { rowCount: 1, rows: [existingOutletMapping] }
          : { rowCount: 0, rows: [] };
        let listing_outlet_id;
        if (loResult.rowCount === 0) {
          const insertLO = await tx.query(
            `INSERT INTO listingOutlets (listing_id, outlet_id) VALUES ($1, $2) RETURNING listing_outlet_id`,
            [listing_id, outlet_id],
          );
          listing_outlet_id = insertLO.rows[0].listing_outlet_id;
        } else {
          listing_outlet_id = loResult.rows[0].listing_outlet_id;
        }

        // Retain each program's original pricing rate when a partner edits
        // non-price details. Newly added programs use the active rate.
        const existingRatesResult = await tx.query(
          `SELECT schedule_group_id, listing_outlet_id,
                  package_types, is_progressive, capacity, frequency,
                  full_term_class_count, short_term_class_count,
                  pricing_dollars_per_credit,
                  price_payg, price_fullterm, price_shortterm,
                  full_term_start_date
           FROM schedule_groups WHERE listing_outlet_id = $1`,
          [listing_outlet_id],
        );
        const existingRates = new Map(
          existingRatesResult.rows.map((row) => [row.schedule_group_id, row]),
        );

        const existingSlotsResult = await tx.query(
          `SELECT schedule_id, schedule_group_id, day, start_time, end_time, slots
           FROM schedules
           WHERE listing_outlet_id = $1`,
          [listing_outlet_id],
        );
        const slotsByGroup = new Map();
        existingSlotsResult.rows.forEach((slot) => {
          const slots = slotsByGroup.get(slot.schedule_group_id) || [];
          slots.push(slot);
          slotsByGroup.set(slot.schedule_group_id, slots);
        });

        if (listingHasBookings && existingOutletMapping) {
          const submittedExistingIds = new Set(
            schedules
              .map((schedule) => schedule.schedule_group_id)
              .filter(Boolean),
          );
          const removedGroup = existingRatesResult.rows.some(
            (group) => !submittedExistingIds.has(group.schedule_group_id),
          );
          const addedGroup = schedules.some(
            (schedule) => !schedule.schedule_group_id,
          );
          if (removedGroup || addedGroup) {
            await tx.query("ROLLBACK");
            return res.status(409).json({
              code: "ENROLLED_OUTLET_STRUCTURE_LOCKED",
              error:
                "Schedules cannot be added to or removed from an existing outlet after the listing has bookings. Add a new outlet instead.",
            });
          }

          for (const schedule of schedules) {
            const existingSchedule = existingRates.get(
              schedule.schedule_group_id,
            );
            if (
              !existingSchedule ||
              hasStructuralScheduleChange(
                existingSchedule,
                schedule,
                slotsByGroup.get(schedule.schedule_group_id) || [],
              )
            ) {
              await tx.query("ROLLBACK");
              return res.status(409).json({
                code: "ENROLLED_SCHEDULE_STRUCTURE_LOCKED",
                error:
                  "Package types, programme type, frequency, class count, capacity, start date, and class times cannot change after enrolment. Pricing may still be updated for future purchases.",
              });
            }
          }
        } else {
          // Safe only when the listing has never had a booking.
          await tx.query(
            `DELETE FROM schedule_groups WHERE listing_outlet_id = $1`,
            [listing_outlet_id],
          );
        }

        // Insert new schedule groups and their time slots
        for (const schedule of schedules) {
          const {
            time_slots,
            schedule_group_id: existingScheduleGroupId,
            frequency,
            package_types,
            is_progressive,
            capacity,
            full_term_start_date,
            full_term_class_count,
            short_term_class_count,
            price_payg,
            price_fullterm,
            price_shortterm,
          } = schedule;
          const normalizedShortTermPrice = Array.isArray(package_types) &&
            package_types.includes("short-term")
            ? getShortTermPrice({
                price_fullterm,
                full_term_class_count,
                short_term_class_count,
              })
            : null;

          if (package_types?.includes("short-term") && !normalizedShortTermPrice) {
            await tx.query("ROLLBACK");
            return res.status(400).json({
              error:
                "Short-term pricing requires a full-term price and class count",
            });
          }
          const existingPricing = existingRates.get(existingScheduleGroupId);

          if (
            existingScheduleGroupId &&
            !existingPricing &&
            existingOutletMapping
          ) {
            await tx.query("ROLLBACK");
            return res.status(400).json({ error: "Unknown schedule group" });
          }

          const submittedStartDate = dateOnly(full_term_start_date);
          const existingStartDate = dateOnly(
            existingPricing?.full_term_start_date,
          );

          if (
            is_progressive &&
            submittedStartDate !== existingStartDate &&
            isPastStartDate(submittedStartDate)
          ) {
            await tx.query("ROLLBACK");
            return res.status(400).json({
              error: "Progressive class start date cannot be earlier than today",
            });
          }

          const samePrice =
            existingPricing &&
            Number(existingPricing.price_payg || 0) ===
              Number(price_payg || 0) &&
            Number(existingPricing.price_fullterm || 0) ===
              Number(price_fullterm || 0) &&
            Number(existingPricing.price_shortterm || 0) ===
              Number(normalizedShortTermPrice || 0);
          const pricingDollarsPerCredit = samePrice
            ? Number(existingPricing.pricing_dollars_per_credit)
            : await getDollarsPerCredit(tx);

          if (
            !frequency ||
            !Array.isArray(time_slots) ||
            time_slots.length === 0 ||
            (is_progressive &&
              (!Number.isInteger(capacity) || capacity < 1 || capacity > 100))
          ) {
            await tx.query("ROLLBACK");
            return res.status(400).json({ error: "Invalid schedule payload" });
          }

          if (listingHasBookings && existingOutletMapping) {
            await tx.query(
              `UPDATE schedule_groups
               SET price_payg = $1,
                   price_fullterm = $2,
                   price_shortterm = $3,
                   pricing_dollars_per_credit = $4
               WHERE schedule_group_id = $5`,
              [
                price_payg ?? null,
                price_fullterm ?? null,
                normalizedShortTermPrice,
                pricingDollarsPerCredit,
                existingScheduleGroupId,
              ],
            );
            continue;
          }

          // Insert schedule_group
          const groupResult = await tx.query(
            `INSERT INTO schedule_groups (
              listing_outlet_id,
              package_types,
              is_progressive,
              capacity,
              full_term_start_date,
              full_term_class_count,
              short_term_class_count,
              price_payg,
              price_fullterm,
              price_shortterm,
              frequency,
              pricing_dollars_per_credit
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING schedule_group_id`,
            [
              listing_outlet_id,
              package_types || ["pay-as-you-go"],
              is_progressive || false,
              is_progressive ? capacity : null,
              full_term_start_date || null,
              full_term_class_count || null,
              short_term_class_count || null,
              price_payg || null,
              price_fullterm || null,
              normalizedShortTermPrice,
              frequency,
              pricingDollarsPerCredit,
            ],
          );

          const schedule_group_id = groupResult.rows[0].schedule_group_id;

          // Insert time slots for this schedule group
          for (const slot of time_slots) {
            const { day, timeslot, slots: slotCapacity } = slot;
            if (
              !day ||
              !Array.isArray(timeslot) ||
              timeslot.length < 2 ||
              (!is_progressive &&
                (!Number.isInteger(slotCapacity) ||
                  slotCapacity < 1 ||
                  slotCapacity > 100))
            ) {
              await tx.query("ROLLBACK");
              return res
                .status(400)
                .json({ error: "Invalid time slot payload" });
            }

            const start_time = timeslot[0];
            const end_time = timeslot[1];

            await tx.query(
              `INSERT INTO schedules (
                schedule_group_id,
                listing_outlet_id,
                day,
                start_time,
                end_time,
                slots
              ) VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                schedule_group_id,
                listing_outlet_id,
                day,
                start_time,
                end_time,
                is_progressive ? capacity : slotCapacity,
              ],
            );
          }
        }
      }

      // Invalidate caches
      await client.del(`/listings/${listing_id}`);
      await client.del("/listings");

      await tx.query("COMMIT");

      try {
        await pool.query(
          `INSERT INTO notifications (
             recipient_type, recipient_id, type, title, message, data
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            AUTH_ROLES.PARTNER,
            req.user,
            "schedule_update",
            "Schedule updated",
            `The schedule for ${listingOwner.rows[0].listing_title} was updated successfully.`,
            JSON.stringify({ listing_id }),
          ],
        );
      } catch (notifyErr) {
        console.error(
          "Schedule updated but partner notification failed:",
          notifyErr.message,
        );
      }

      // Notify users with upcoming bookings for this listing about schedule changes
      try {
        const bookedUsers = await pool.query(
          `SELECT DISTINCT user_id
           FROM bookings
           WHERE listing_id = $1
             AND start_date >= NOW()
             AND status = 'confirmed'`,
          [listing_id],
        );

        // const notifications = bookedUsers.rows.map((row) =>
        //   pool.query(
        //     `INSERT INTO notifications (recipient_type, recipient_id, type, title, message, data)
        //      VALUES ($1, $2, $3, $4, $5, $6)`,
        //     [
        //       "user",
        //       row.user_id,
        //       "schedule_update",
        //       "Class schedule updated",
        //       "A class you booked has updated its schedule.",
        //       JSON.stringify({ listing_id }),
        //     ],
        //   ),
        // );
        // await Promise.all(notifications);
      } catch (notifyErr) {
        console.error(
          "Failed to insert user notifications (schedule update):",
          notifyErr.message,
        );
      }

      return res
        .status(200)
        .json({ message: "Schedules updated successfully" });
    } catch (e) {
      await tx.query("ROLLBACK");
      console.error(
        `ERROR in /listings/${listing_id}/schedules PATCH`,
        e.message,
      );
      return res.status(500).json({ error: e.message });
    } finally {
      tx.release();
    }
  } catch (error) {
    console.error(
      `ERROR in /listings/${listing_id}/schedules PATCH`,
      error.message,
    );
    return res.status(500).json({ error: error.message });
  }
});

/**
 * Listings search with pagination and filters.
 * Query params:
 *   page (default 1), limit (default 10), category, age_group, partner_id
 */
router.get("/search", async (req, res) => {
  const page = Math.max(parseInt(req.query.page || "1", 10), 1);
  const limit = Math.max(parseInt(req.query.limit || "10", 10), 1);
  const offset = (page - 1) * limit;
  const { category, age_group, partner_id } = req.query;

  try {
    // Build dynamic WHERE clauses
    const whereClauses = [
      "l.active = true",
      `NOT (
        p.is_suspended = true AND
        (p.suspension_expires_at IS NULL OR p.suspension_expires_at > NOW())
      )`,
      `EXISTS (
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
          AND (
            NOT COALESCE(available_sg.is_progressive, false)
            OR available_sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
          )
      )`,
    ];
    const params = [];
    let idx = 1;

    if (partner_id) {
      whereClauses.push(`l.partner_id = $${idx++}`);
      params.push(partner_id);
    }
    if (category) {
      whereClauses.push(
        `EXISTS (
          SELECT 1
          FROM listing_activity_categories filter_lac
          JOIN activity_categories filter_ac
            ON filter_ac.category_id = filter_lac.category_id
          WHERE filter_lac.listing_id = l.listing_id
            AND filter_ac.is_active = true
            AND (
              LOWER(filter_ac.name) = LOWER($${idx})
              OR filter_ac.slug = LOWER($${idx})
            )
        )`,
      );
      params.push(category);
      idx++;
    }
    if (age_group) {
      // listings.age_groups is an array; check membership
      whereClauses.push(`$${idx} = ANY(l.age_groups)`);
      params.push(age_group);
      idx++;
    }

    const whereSQL = whereClauses.length
      ? "WHERE " + whereClauses.join(" AND ")
      : "";

    const listings = await pool.query(
      `
      SELECT
        l.*,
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
        ), '[]'::jsonb) AS category_ids,
        json_build_object(
          'partner_id', p.partner_id,
          'partner_name', p.partner_name,
          'email', p.email,
          'categories', COALESCE((
            SELECT jsonb_agg(ac.name ORDER BY ac.display_order, ac.name)
            FROM partner_activity_categories pac
            JOIN activity_categories ac ON ac.category_id = pac.category_id
            WHERE pac.partner_id = p.partner_id AND ac.is_active = true
          ), '[]'::jsonb),
          'contact_number', p.contact_number,
          'rating', p.rating,
          'picture', p.picture,
          'website', p.website
        ) AS partner_info,
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'outlet_id', o.outlet_id,
              'outlet_address', o.address,
              'nearest_mrt', o.nearest_mrt,
              'schedule_groups', (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'schedule_group_id', sg.schedule_group_id,
                    'package_types', sg.package_types,
                    'is_progressive', COALESCE(sg.is_progressive, false),
                    'capacity', sg.capacity,
                    'full_term_start_date', sg.full_term_start_date,
                    'full_term_class_count', sg.full_term_class_count,
                    'short_term_class_count', sg.short_term_class_count,
                    'price_payg', sg.price_payg,
                    'price_fullterm', sg.price_fullterm,
                    'price_shortterm', sg.price_shortterm,
                    'pricing_dollars_per_credit', sg.pricing_dollars_per_credit,
                    'frequency', sg.frequency,
                    'time_slots', (
                      SELECT jsonb_agg(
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
                      )
                      FROM schedules s
                      WHERE s.schedule_group_id = sg.schedule_group_id
                    )
                  )
                )
                FROM schedule_groups sg
                WHERE sg.listing_outlet_id = lo.listing_outlet_id
                  AND (
                    NOT COALESCE(sg.is_progressive, false)
                    OR sg.full_term_start_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Singapore')::date
                  )
              )
            )
          )
          FROM listingOutlets lo
          LEFT JOIN outlets o ON o.outlet_id = lo.outlet_id
          WHERE lo.listing_id = l.listing_id
        ) AS outlets_info
      FROM listings l
      JOIN partners p ON p.partner_id = l.partner_id
      ${whereSQL}
      ORDER BY l.created_at DESC
      LIMIT $${idx} OFFSET $${idx + 1}
      `,
      [...params, limit, offset],
    );

    // Simple total count for pagination
    const countResult = await pool.query(
      `
      SELECT COUNT(*) AS total
      FROM listings l
      JOIN partners p ON p.partner_id = l.partner_id
      ${whereSQL}
      `,
      params,
    );

    return res.status(200).json({
      page,
      limit,
      total: parseInt(countResult.rows[0].total, 10),
      data: listings.rows.map(withMinimumListingCredits),
    });
  } catch (error) {
    console.error("ERROR in /listings/search GET", error.message);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
