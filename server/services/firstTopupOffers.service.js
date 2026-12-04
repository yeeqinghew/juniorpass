const FIRST_TOPUP_OFFERS = Object.freeze([
  Object.freeze({
    code: "FIRST_TOPUP_8",
    creditSettingKey: "first_topup_credits_1",
    rateSettingKey: "first_topup_rate_8",
    defaultCredits: 8,
    defaultRateInCents: 975,
  }),
  Object.freeze({
    code: "FIRST_TOPUP_15",
    creditSettingKey: "first_topup_credits_2",
    rateSettingKey: "first_topup_rate_15",
    defaultCredits: 15,
    defaultRateInCents: 945,
  }),
]);

const FIRST_TOPUP_PROMOTION_SETTING_KEY = "first_topup_promotion_enabled";
const FIRST_TOPUP_RATE_SETTING_KEYS = FIRST_TOPUP_OFFERS.map(
  (offer) => offer.rateSettingKey,
);
const FIRST_TOPUP_CREDIT_SETTING_KEYS = FIRST_TOPUP_OFFERS.map(
  (offer) => offer.creditSettingKey,
);
const FIRST_TOPUP_PACKAGE_SETTING_KEYS = [
  ...FIRST_TOPUP_CREDIT_SETTING_KEYS,
  ...FIRST_TOPUP_RATE_SETTING_KEYS,
];

async function isFirstTopupPromotionEnabled(db) {
  const result = await db.query(
    `SELECT new_value
     FROM platform_setting_history
     WHERE setting_key = $1
       AND effective_from <= NOW()
     ORDER BY effective_from DESC, history_id DESC
     LIMIT 1`,
    [FIRST_TOPUP_PROMOTION_SETTING_KEY],
  );
  if (result.rowCount === 0) return true;
  return Number(result.rows[0].new_value) === 1;
}

async function getFirstTopupOffers(db) {
  const result = await db.query(
    `SELECT DISTINCT ON (setting_key) setting_key, new_value
     FROM platform_setting_history
     WHERE setting_key = ANY($1::text[])
       AND effective_from <= NOW()
     ORDER BY setting_key, effective_from DESC, history_id DESC`,
    [FIRST_TOPUP_PACKAGE_SETTING_KEYS],
  );
  const configuredValues = new Map(
    result.rows.map((row) => [row.setting_key, Number(row.new_value)]),
  );

  return FIRST_TOPUP_OFFERS.map((offer) => ({
    ...offer,
    credits:
      configuredValues.get(offer.creditSettingKey) || offer.defaultCredits,
    rateInCents:
      Math.round(
        (configuredValues.get(offer.rateSettingKey) ||
          offer.defaultRateInCents / 100) * 100,
      ),
  }));
}

async function getFirstTopupOffer(db, code) {
  const offers = await getFirstTopupOffers(db);
  return offers.find((offer) => offer.code === code) || null;
}

function serializeFirstTopupOffer(offer) {
  return {
    code: offer.code,
    credits: offer.credits,
    rate: offer.rateInCents / 100,
    total: (offer.credits * offer.rateInCents) / 100,
  };
}

async function getFirstTopupEligibility(db, userId) {
  const [enabled, offers, result] = await Promise.all([
    isFirstTopupPromotionEnabled(db),
    getFirstTopupOffers(db),
    db.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM payment_requests
         WHERE user_id = $1 AND status = 'COMPLETED'
       ) AS has_completed_topup,
       EXISTS (
         SELECT 1 FROM payment_requests
         WHERE user_id = $1
           AND status = 'PENDING'
           AND created_at > NOW() - INTERVAL '15 minutes'
       ) AS has_active_checkout,
       COALESCE((
         SELECT hide_first_topup_promo FROM users WHERE user_id = $1
       ), FALSE) AS has_opted_out`,
      [userId],
    ),
  ]);
  const state = result.rows[0];

  return {
    enabled,
    eligible: enabled && !state.has_completed_topup,
    hasActiveCheckout: state.has_active_checkout,
    hasOptedOut: state.has_opted_out,
    showLoginPrompt:
      enabled && !state.has_completed_topup && !state.has_opted_out,
    offers: offers.map(serializeFirstTopupOffer),
  };
}

module.exports = {
  FIRST_TOPUP_OFFERS,
  FIRST_TOPUP_CREDIT_SETTING_KEYS,
  FIRST_TOPUP_PACKAGE_SETTING_KEYS,
  FIRST_TOPUP_PROMOTION_SETTING_KEY,
  FIRST_TOPUP_RATE_SETTING_KEYS,
  getFirstTopupEligibility,
  getFirstTopupOffer,
  getFirstTopupOffers,
  isFirstTopupPromotionEnabled,
  serializeFirstTopupOffer,
};
