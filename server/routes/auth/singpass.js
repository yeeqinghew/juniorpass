const express = require("express");
const pool = require("../../db");
const redisClient = require("../../utils/redisClient");
const { generateReferralCode } = require("../../utils/referralGenerator");
const {
  describeSingpassError,
  getRequiredEnvironment,
  getSingpassConfiguration,
  restoreDpopKeyPair,
  serializeDpopKeyPair,
} = require("../../utils/singpassOidc");
const {
  HANDOFF_TTL_SECONDS,
  createSessionHandoff,
  consumeSessionHandoff,
} = require("../../utils/singpassSessionHandoff");
const { AUTH_ROLES } = require("../../constants/auth");
const { issueAuthSession } = require("../../utils/authSession");

const router = express.Router();
const TRANSACTION_TTL_SECONDS = 10 * 60;

// ─── Helpers ────────────────────────────────────────────────────────────────

function log(flow, event, details = {}) {
  console.info(
    `Singpass ${flow} trace:`,
    JSON.stringify({ event, ...details }),
  );
}

async function saveTransaction(prefix, state, transaction) {
  await redisClient.set(
    `${prefix}${state}`,
    JSON.stringify(transaction),
    "EX",
    TRANSACTION_TTL_SECONDS,
  );
}

async function consumeTransaction(prefix, state) {
  if (!state) return null;
  const key = `${prefix}${state}`;
  const result = await redisClient.multi().get(key).del(key).exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

function frontendUrl(pathname, parameters = {}) {
  const url = new URL(getRequiredEnvironment("MAIN_FRONTEND_URL"));
  url.pathname = pathname;
  Object.entries(parameters).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.toString();
}

function getCallbackUrl(req) {
  return new URL(`${req.protocol}://${req.get("host")}${req.originalUrl}`);
}

function getPersonValue(userInfo, attribute) {
  const personInfo = userInfo?.person_info || userInfo;
  const value = personInfo?.[attribute];
  return typeof value === "string" ? value.trim() : value?.value?.trim();
}

function getPhoneNumber(userInfo) {
  const raw = getPersonValue(userInfo, "mobileno");
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  return /^[689]\d{7}$/.test(digits) ? digits : null;
}

async function redirectToFrontendSession(res, userId, flow) {
  const ticket = await createSessionHandoff(userId);
  log(flow, "session_handoff_issued", { ttlSeconds: HANDOFF_TTL_SECONDS });
  return res.redirect(
    302,
    `${frontendUrl("/singpass/complete")}#ticket=${encodeURIComponent(ticket)}&flow=${flow}`,
  );
}

// ─── Login ───────────────────────────────────────────────────────────────────

const LOGIN_PREFIX = "singpass:login:";
const DEFAULT_LOGIN_SCOPES = "openid user.identity";

router.get("/login/singpass", async (req, res) => {
  try {
    const { oidc, configuration } = await getSingpassConfiguration(
      "SINGPASS_LOGIN_CLIENT_ID",
    );
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const nonce = oidc.randomNonce();
    const state = oidc.randomState();
    const dpopKeyPair = await oidc.randomDPoPKeyPair("ES256", {
      extractable: true,
    });

    await saveTransaction(LOGIN_PREFIX, state, {
      codeVerifier,
      nonce,
      dpopKeyPair: await serializeDpopKeyPair(dpopKeyPair),
    });

    const parameters = {
      response_type: "code",
      scope: process.env.SINGPASS_LOGIN_SCOPES || DEFAULT_LOGIN_SCOPES,
      state,
      nonce,
      redirect_uri: getRequiredEnvironment("SINGPASS_LOGIN_REDIRECT_URI"),
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
      authentication_context_type: getRequiredEnvironment(
        "SINGPASS_LOGIN_AUTHENTICATION_CONTEXT_TYPE",
      ),
    };
    const contextMessage =
      process.env.SINGPASS_LOGIN_AUTHENTICATION_CONTEXT_MESSAGE?.trim();
    if (contextMessage) {
      parameters.authentication_context_message = contextMessage;
    }

    const authorizationUrl = await oidc.buildAuthorizationUrlWithPAR(
      configuration,
      parameters,
      { DPoP: oidc.getDPoPHandle(configuration, dpopKeyPair) },
    );
    return res.redirect(302, authorizationUrl.href);
  } catch (error) {
    console.error(
      "Unable to start Singpass login:",
      await describeSingpassError(error),
    );
    return res.redirect(
      302,
      frontendUrl("/login", { singpass_error: "unavailable" }),
    );
  }
});

router.get("/login/singpass/callback", async (req, res) => {
  try {
    const transaction = await consumeTransaction(LOGIN_PREFIX, req.query.state);
    if (!transaction) throw new Error("Login request is invalid or expired");
    log("login", "transaction_consumed");

    if (req.query.error) {
      log("login", "provider_cancelled", { error: req.query.error });
      return res.redirect(
        302,
        frontendUrl("/login", { singpass_error: "cancelled" }),
      );
    }

    const { oidc, configuration } = await getSingpassConfiguration(
      "SINGPASS_LOGIN_CLIENT_ID",
    );
    const dpopKeyPair = await restoreDpopKeyPair(transaction.dpopKeyPair);
    const dpop = oidc.getDPoPHandle(configuration, dpopKeyPair);
    const tokens = await oidc.authorizationCodeGrant(
      configuration,
      getCallbackUrl(req),
      {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedNonce: transaction.nonce,
        expectedState: req.query.state,
      },
      undefined,
      { DPoP: dpop },
    );
    const claims = tokens.claims();
    if (!claims?.sub)
      throw new Error("Singpass did not return a verified identity");
    log("login", "token_exchange_complete");

    const user = await pool.query(
      "SELECT user_id FROM users WHERE singpass_sub = $1",
      [claims.sub],
    );
    if (user.rowCount === 0) {
      log("login", "identity_not_registered");
      return res.redirect(
        302,
        frontendUrl("/login", { singpass_error: "not_registered" }),
      );
    }

    return redirectToFrontendSession(res, user.rows[0].user_id, "login");
  } catch (error) {
    log("login", "callback_failed", {
      errorName: error.name,
      errorMessage: error.message,
    });
    console.error("Singpass login callback failed:", error.message);
    return res.redirect(
      302,
      frontendUrl("/login", { singpass_error: "failed" }),
    );
  }
});

// ─── Register ────────────────────────────────────────────────────────────────

const REGISTER_PREFIX = "singpass:registration:";
const DEFAULT_REGISTER_SCOPES = "openid name email mobileno user.identity";

router.get("/register/singpass", async (req, res) => {
  try {
    const { oidc, configuration } = await getSingpassConfiguration(
      "SINGPASS_MYINFO_CLIENT_ID",
    );
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const nonce = oidc.randomNonce();
    const state = oidc.randomState();
    const dpopKeyPair = await oidc.randomDPoPKeyPair("ES256", {
      extractable: true,
    });

    await saveTransaction(REGISTER_PREFIX, state, {
      codeVerifier,
      nonce,
      dpopKeyPair: await serializeDpopKeyPair(dpopKeyPair),
    });

    const authorizationUrl = await oidc.buildAuthorizationUrlWithPAR(
      configuration,
      {
        response_type: "code",
        scope: process.env.SINGPASS_MYINFO_SCOPES || DEFAULT_REGISTER_SCOPES,
        state,
        nonce,
        redirect_uri: getRequiredEnvironment("SINGPASS_MYINFO_REDIRECT_URI"),
        code_challenge_method: "S256",
        code_challenge: codeChallenge,
      },
      { DPoP: oidc.getDPoPHandle(configuration, dpopKeyPair) },
    );

    return res.redirect(302, authorizationUrl.href);
  } catch (error) {
    console.error(
      "Unable to start Singpass registration:",
      await describeSingpassError(error),
    );
    return res.redirect(
      302,
      frontendUrl("/register", { singpass_error: "unavailable" }),
    );
  }
});

router.get("/register/singpass/callback", async (req, res) => {
  try {
    const transaction = await consumeTransaction(
      REGISTER_PREFIX,
      req.query.state,
    );
    if (!transaction)
      throw new Error("Registration request is invalid or expired");
    log("registration", "transaction_consumed");

    if (req.query.error) {
      log("registration", "provider_cancelled", { error: req.query.error });
      return res.redirect(
        302,
        frontendUrl("/register", { singpass_error: "cancelled" }),
      );
    }

    const { oidc, configuration } = await getSingpassConfiguration(
      "SINGPASS_MYINFO_CLIENT_ID",
    );
    const dpopKeyPair = await restoreDpopKeyPair(transaction.dpopKeyPair);
    const dpop = oidc.getDPoPHandle(configuration, dpopKeyPair);
    const tokens = await oidc.authorizationCodeGrant(
      configuration,
      getCallbackUrl(req),
      {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedNonce: transaction.nonce,
        expectedState: req.query.state,
      },
      undefined,
      { DPoP: dpop },
    );
    const claims = tokens.claims();
    if (!claims?.sub || !tokens.access_token) {
      throw new Error("Singpass did not return a verified identity");
    }
    log("registration", "token_exchange_complete");

    const userInfo = await oidc.fetchUserInfo(
      configuration,
      tokens.access_token,
      claims.sub,
      { DPoP: dpop },
    );
    const name = getPersonValue(userInfo, "name");
    const email = getPersonValue(userInfo, "email")?.toLowerCase();
    const phoneNumber = getPhoneNumber(userInfo);
    log("registration", "userinfo_received", {
      hasName: Boolean(name),
      hasEmail: Boolean(email),
      hasPhoneNumber: Boolean(phoneNumber),
    });

    if (!name || !email) {
      log("registration", "profile_missing_required_attributes");
      return res.redirect(
        302,
        frontendUrl("/register", { singpass_error: "missing_profile" }),
      );
    }

    const existingIdentity = await pool.query(
      "SELECT user_id FROM users WHERE singpass_sub = $1",
      [claims.sub],
    );
    if (existingIdentity.rowCount > 0) {
      log("registration", "existing_identity");
      return redirectToFrontendSession(
        res,
        existingIdentity.rows[0].user_id,
        "register",
      );
    }

    const existingEmail = await pool.query(
      "SELECT user_id FROM users WHERE LOWER(email) = $1",
      [email],
    );
    if (existingEmail.rowCount > 0) {
      log("registration", "existing_email");
      return res.redirect(
        302,
        frontendUrl("/register", { singpass_error: "email_in_use" }),
      );
    }

    const dbClient = await pool.connect();
    try {
      await dbClient.query("BEGIN");
      const newUser = await dbClient.query(
        `INSERT INTO users (name, user_type, email, phone_number, method, singpass_sub)
         VALUES ($1, 'parent', $2, $3, 'singpass', $4)
         RETURNING user_id`,
        [name, email, phoneNumber, claims.sub],
      );
      const userId = newUser.rows[0].user_id;
      await dbClient.query("INSERT INTO parents (parent_id) VALUES ($1)", [
        userId,
      ]);
      await dbClient.query("COMMIT");
      log("registration", "user_created");

      await generateReferralCode(userId);
      return redirectToFrontendSession(res, userId, "register");
    } catch (error) {
      await dbClient.query("ROLLBACK");
      throw error;
    } finally {
      dbClient.release();
    }
  } catch (error) {
    log("registration", "callback_failed", {
      errorName: error.name,
      errorMessage: error.message,
    });
    console.error("Singpass registration callback failed:", error.message);
    return res.redirect(
      302,
      frontendUrl("/register", { singpass_error: "failed" }),
    );
  }
});

// ─── Session handoff ─────────────────────────────────────────────────────────

router.post("/singpass/session", async (req, res) => {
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
