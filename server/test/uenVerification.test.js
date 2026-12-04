const test = require("node:test");
const assert = require("node:assert/strict");

const {
  UenVerificationError,
  normalizeUen,
  verifyUen,
} = require("../services/uenVerification.service");

test("normalizes UEN input before querying the registry", () => {
  assert.equal(normalizeUen(" 2024 12345A "), "202412345A");
});

test("rejects invalid UEN input without calling the registry", async () => {
  await assert.rejects(
    () => verifyUen("123"),
    (error) => error instanceof UenVerificationError && error.code === "INVALID_UEN",
  );
});

test("maps a registered ACRA record to a matched result", async (context) => {
  context.mock.method(global, "fetch", async (url) => {
    assert.equal(url.searchParams.get("resource_id"), "d_3f960c10fed6145404ca7b821f263b87");
    assert.equal(url.searchParams.get("filters"), '{"uen":"202412345A"}');
    return {
      ok: true,
      json: async () => ({
        result: {
          records: [{
            uen: "202412345A",
            entity_name: "EXAMPLE PTE. LTD.",
            entity_type_desc: "Local Company",
            uen_status_desc: "Registered",
          }],
        },
      }),
    };
  });

  const result = await verifyUen("202412345A");
  assert.equal(result.verificationStatus, "MATCHED");
  assert.equal(result.record.entityName, "EXAMPLE PTE. LTD.");
});

test("returns not found when the registry has no matching record", async (context) => {
  context.mock.method(global, "fetch", async () => ({
    ok: true,
    json: async () => ({ result: { records: [] } }),
  }));

  const result = await verifyUen("202412345A");
  assert.equal(result.verificationStatus, "NOT_FOUND");
  assert.equal(result.record, null);
});
