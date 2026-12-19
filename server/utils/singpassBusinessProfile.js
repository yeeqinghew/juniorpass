/**
 * Reads the small, consented set of business-verification attributes we need
 * from a decrypted Myinfo Business userinfo response. Attributes use the
 * Myinfo `{ value, ...metadata }` shape and may be nested by product.
 */
function readValue(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value.value === "string") return value.value.trim();
  return null;
}

function findAttribute(userInfo, names) {
  const records = [
    userInfo?.business_info,
    userInfo?.entity_info,
    userInfo?.company_info,
    userInfo?.person_info,
    userInfo,
  ].filter(Boolean);

  for (const record of records) {
    for (const name of names) {
      const value = readValue(record[name]);
      if (value) return value;
    }
  }

  return null;
}

/**
 * Returns only data needed to mark a partner account as business-verified.
 * The subject binds the verified Singpass identity to one partner account;
 * the UEN is retained as the consented business verification reference.
 */
function getBusinessVerificationProfile(userInfo, subject) {
  return {
    subject: typeof subject === "string" ? subject.trim() : null,
    uen: findAttribute(userInfo, ["uen", "entity_uen", "business_uen"]),
    businessName: findAttribute(userInfo, [
      "entity_name",
      "business_name",
      "company_name",
    ]),
  };
}

module.exports = { getBusinessVerificationProfile };
