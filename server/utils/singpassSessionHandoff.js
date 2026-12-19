const { randomUUID } = require("crypto");
const redisClient = require("./redisClient");

const HANDOFF_PREFIX = "singpass:session:";
const HANDOFF_TTL_SECONDS = 60;

/**
 * Creates a short-lived, one-time ticket after Singpass has verified the
 * identity. The browser receives this ticket only in a URL fragment.
 */
async function createSessionHandoff(userId) {
  const ticket = randomUUID();
  await redisClient.set(
    `${HANDOFF_PREFIX}${ticket}`,
    JSON.stringify({ userId }),
    "EX",
    HANDOFF_TTL_SECONDS,
  );
  return ticket;
}

/**
 * Atomically retrieves and removes a ticket to prevent a completed Singpass
 * authentication response from being replayed.
 */
async function consumeSessionHandoff(ticket) {
  if (typeof ticket !== "string" || !/^[0-9a-f-]{36}$/i.test(ticket)) {
    return null;
  }

  const key = `${HANDOFF_PREFIX}${ticket}`;
  const result = await redisClient.multi().get(key).del(key).exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

module.exports = {
  HANDOFF_TTL_SECONDS,
  consumeSessionHandoff,
  createSessionHandoff,
};
