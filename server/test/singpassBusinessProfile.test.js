const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getBusinessVerificationProfile,
} = require("../utils/singpassBusinessProfile");

test("reads a Myinfo Business UEN from an entity response", () => {
  assert.deepEqual(
    getBusinessVerificationProfile(
      {
        entity_info: {
          uen: { value: "201912345K" },
          entity_name: { value: "Junior Pass Pte. Ltd." },
        },
      },
      "singpass-subject",
    ),
    {
      subject: "singpass-subject",
      uen: "201912345K",
      businessName: "Junior Pass Pte. Ltd.",
    },
  );
});
