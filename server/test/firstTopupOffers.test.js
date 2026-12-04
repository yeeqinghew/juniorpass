const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  getFirstTopupEligibility,
  getFirstTopupOffer,
  getFirstTopupOffers,
  serializeFirstTopupOffer,
} = require("../services/firstTopupOffers.service");

const configuredRatesDb = {
  async query() {
    return {
      rowCount: 2,
      rows: [
        { setting_key: "first_topup_rate_8", new_value: "9.75" },
        { setting_key: "first_topup_rate_15", new_value: "9.45" },
      ],
    };
  },
};

test("defines the two first top-up packages and exact totals", async () => {
  const offers = await getFirstTopupOffers(configuredRatesDb);
  assert.deepEqual(
    offers.map(serializeFirstTopupOffer),
    [
      { code: "FIRST_TOPUP_8", credits: 8, rate: 9.75, total: 78 },
      { code: "FIRST_TOPUP_15", credits: 15, rate: 9.45, total: 141.75 },
    ],
  );
  assert.equal((await getFirstTopupOffer(configuredRatesDb, "FIRST_TOPUP_8")).credits, 8);
  assert.equal(await getFirstTopupOffer(configuredRatesDb, "UNKNOWN"), null);
});

test("eligibility depends on completed top-ups, not the current wallet balance", async () => {
  const db = {
    async query(sql, parameters) {
      if (sql.includes("platform_setting_history")) {
        if (sql.includes("ANY($1::text[])")) {
          return configuredRatesDb.query();
        }
        assert.deepEqual(parameters, ["first_topup_promotion_enabled"]);
        return { rowCount: 1, rows: [{ new_value: "1" }] };
      }
      assert.match(sql, /status = 'COMPLETED'/);
      assert.deepEqual(parameters, ["user-1"]);
      return {
        rows: [{ has_completed_topup: false, has_active_checkout: true, has_opted_out: false }],
      };
    },
  };

  const result = await getFirstTopupEligibility(db, "user-1");
  assert.equal(result.eligible, true);
  assert.equal(result.enabled, true);
  assert.equal(result.hasActiveCheckout, true);
  assert.equal(result.showLoginPrompt, true);
  assert.equal(result.offers.length, 2);
});

test("migration enforces one active or completed first top-up offer per user", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../migrations/add_first_topup_offers.sql"),
    "utf8",
  );
  assert.match(migration, /FIRST_TOPUP_8/);
  assert.match(migration, /FIRST_TOPUP_15/);
  assert.match(migration, /UNIQUE INDEX[\s\S]*payment_requests_first_topup_active_uidx/);
  assert.match(migration, /status IN \('PENDING', 'COMPLETED'\)/);
  assert.match(migration, /first_topup_promotion_enabled/);
  assert.match(migration, /first_topup_credits_1/);
  assert.match(migration, /first_topup_credits_2/);
  assert.match(migration, /hide_first_topup_promo/);
});

test("a paused promotion is never returned as eligible", async () => {
  const db = {
    async query(sql) {
      if (sql.includes("platform_setting_history")) {
        if (sql.includes("ANY($1::text[])")) {
          return configuredRatesDb.query();
        }
        return { rowCount: 1, rows: [{ new_value: "0" }] };
      }
      return {
        rowCount: 1,
        rows: [{ has_completed_topup: false, has_active_checkout: false, has_opted_out: false }],
      };
    },
  };

  const result = await getFirstTopupEligibility(db, "user-2");
  assert.equal(result.enabled, false);
  assert.equal(result.eligible, false);
});

test("an eligible user can permanently suppress the login prompt", async () => {
  const db = {
    async query(sql) {
      if (sql.includes("ANY($1::text[])")) return configuredRatesDb.query();
      if (sql.includes("platform_setting_history")) {
        return { rowCount: 1, rows: [{ new_value: "1" }] };
      }
      return {
        rows: [{ has_completed_topup: false, has_active_checkout: false, has_opted_out: true }],
      };
    },
  };

  const result = await getFirstTopupEligibility(db, "user-3");
  assert.equal(result.eligible, true);
  assert.equal(result.hasOptedOut, true);
  assert.equal(result.showLoginPrompt, false);
});

test("configured rates override code defaults", async () => {
  const offers = await getFirstTopupOffers({
    async query() {
      return {
        rows: [
          { setting_key: "first_topup_credits_1", new_value: "6" },
          { setting_key: "first_topup_credits_2", new_value: "12" },
          { setting_key: "first_topup_rate_8", new_value: "8.80" },
          { setting_key: "first_topup_rate_15", new_value: "8.40" },
        ],
      };
    },
  });
  assert.deepEqual(
    offers.map((offer) => ({ credits: offer.credits, rateInCents: offer.rateInCents })),
    [
      { credits: 6, rateInCents: 880 },
      { credits: 12, rateInCents: 840 },
    ],
  );
});
