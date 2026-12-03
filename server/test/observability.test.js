const assert = require("node:assert/strict");
const test = require("node:test");
const { redactString, sanitize } = require("../utils/logger");
const { requestObservability } = require("../middleware/observability");
const { checkReadiness } = require("../utils/readiness");

test("structured logging redacts secrets and personal data recursively", () => {
  const result = sanitize({
    email: "parent@example.com",
    authorization: "Bearer abc.def.ghi",
    phone_number: "+65 9123 4567",
    home_address: "1 Example Street",
    full_name: "Example Parent",
    bank_account: "123-456-789",
    child: {
      date_of_birth: "2020-01-01",
      allergies: "peanuts",
    },
    safe_reference: "pay_123",
  });

  assert.equal(result.email, "[EMAIL_REDACTED]");
  assert.equal(result.authorization, "[REDACTED]");
  assert.equal(result.phone_number, "[REDACTED]");
  assert.equal(result.home_address, "[REDACTED]");
  assert.equal(result.full_name, "[REDACTED]");
  assert.equal(result.bank_account, "[REDACTED]");
  assert.equal(result.child.date_of_birth, "[REDACTED]");
  assert.equal(result.child.allergies, "[REDACTED]");
  assert.equal(result.safe_reference, "pay_123");
  assert.equal(redactString("Bearer secret parent@example.com"), "Bearer [REDACTED] [EMAIL_REDACTED]");
});

test("completion logs retain request correlation outside the request callback", () => {
  let finish;
  let requestId;
  const req = {
    method: "GET",
    path: "/health",
    get: () => "test-agent",
  };
  const res = {
    statusCode: 200,
    set: (key, value) => {
      if (key === "X-Request-ID") requestId = value;
    },
    on: (event, handler) => {
      if (event === "finish") finish = handler;
    },
  };
  const originalWrite = process.stdout.write;
  let output = "";
  process.stdout.write = (chunk) => {
    output += chunk;
    return true;
  };

  try {
    requestObservability(req, res, () => {});
    finish();
  } finally {
    process.stdout.write = originalWrite;
  }

  const entry = JSON.parse(output);
  assert.equal(entry.event, "http_request_completed");
  assert.equal(entry.request_id, requestId);
  assert.equal(entry.path, "/health");
});

test("readiness reports dependency health without exposing error details", async () => {
  const readiness = await checkReadiness({
    db: { query: async () => ({ rows: [{ "?column?": 1 }] }) },
    redis: { ping: async () => { throw new Error("redis://secret-host"); } },
    timeoutMs: 50,
  });

  assert.deepEqual(readiness, {
    ready: false,
    dependencies: { database: "up", redis: "down" },
  });
});
