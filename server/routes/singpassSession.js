const express = require("express");
const { AUTH_ROLES } = require("../constants/auth");
const { issueAuthSession } = require("../utils/authSession");
const {
  consumeSessionHandoff,
} = require("../utils/singpassSessionHandoff");

const router = express.Router();

/**
 * Exchanges a one-time Singpass completion ticket for the normal HttpOnly
 * JuniorPass user session. It is intentionally frontend-initiated so its
 * cookie transport matches the existing manual and Google flows.
 */
router.post("/", async (req, res) => {
  try {
    const handoff = await consumeSessionHandoff(req.body?.ticket);
    if (!handoff?.userId) {
      return res.status(400).json({ error: "Singpass session expired" });
    }

    const response = issueAuthSession(res, handoff.userId, AUTH_ROLES.USER);
    console.info(
      "Singpass session trace:",
      JSON.stringify({ event: "session_issued" }),
    );
    return res.status(200).json(response);
  } catch (error) {
    console.error("Singpass session completion failed:", error.message);
    return res.status(500).json({ error: "Unable to start session" });
  }
});

module.exports = router;
