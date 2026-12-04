const DATASET_ID = "d_3f960c10fed6145404ca7b821f263b87";
const DATASTORE_URL = "https://data.gov.sg/api/action/datastore_search";

class UenVerificationError extends Error {
  constructor(message, code, status = 502) {
    super(message);
    this.name = "UenVerificationError";
    this.code = code;
    this.status = status;
  }
}

const normalizeUen = (value) =>
  typeof value === "string" ? value.trim().toUpperCase().replace(/\s+/g, "") : "";

const isValidUenFormat = (uen) => /^[A-Z0-9]{9,10}$/.test(uen);

const verifyUen = async (rawUen) => {
  const uen = normalizeUen(rawUen);
  if (!isValidUenFormat(uen)) {
    throw new UenVerificationError(
      "Enter a valid 9 or 10 character UEN",
      "INVALID_UEN",
      400,
    );
  }

  const url = new URL(DATASTORE_URL);
  url.searchParams.set("resource_id", DATASET_ID);
  url.searchParams.set("filters", JSON.stringify({ uen }));
  url.searchParams.set("limit", "1");

  const headers = { Accept: "application/json" };
  if (process.env.DATA_GOV_SG_API_KEY) {
    headers["x-api-key"] = process.env.DATA_GOV_SG_API_KEY;
  }

  let response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw new UenVerificationError(
      "The UEN registry is temporarily unavailable. Please try again later.",
      "REGISTRY_UNAVAILABLE",
    );
  }

  if (!response.ok) {
    throw new UenVerificationError(
      "The UEN registry is temporarily unavailable. Please try again later.",
      "REGISTRY_UNAVAILABLE",
    );
  }

  const payload = await response.json();
  const record = payload?.result?.records?.[0];
  if (!record) {
    return { uen, verificationStatus: "NOT_FOUND", record: null };
  }

  const registered = record.uen_status_desc?.trim().toLowerCase() === "registered";
  return {
    uen,
    verificationStatus: registered ? "MATCHED" : "INACTIVE",
    record: {
      entityName: record.entity_name || null,
      entityType: record.entity_type_desc || null,
      registryStatus: record.uen_status_desc || null,
      issueDate: record.uen_issue_date || null,
      issuanceAgency: record.issuance_agency_desc || null,
      streetName: record.reg_street_name || null,
      postalCode: record.reg_postal_code || null,
    },
  };
};

module.exports = {
  UenVerificationError,
  normalizeUen,
  isValidUenFormat,
  verifyUen,
};
