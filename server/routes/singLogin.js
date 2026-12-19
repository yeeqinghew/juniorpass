const express = require("express");
const pool = require("../db");
const redisClient = require("../utils/redisClient");
const {
  describeSingpassError,
  getRequiredEnvironment,
  getSingpassConfiguration,
  restoreDpopKeyPair,
  serializeDpopKeyPair,
} = require("../utils/singpassOidc");
const {
  HANDOFF_TTL_SECONDS,
  createSessionHandoff,
} = require("../utils/singpassSessionHandoff");

const router = express.Router();
const TRANSACTION_PREFIX = "singpass:login:";
const TRANSACTION_TTL_SECONDS = 10 * 60;
const DEFAULT_SCOPES = "openid user.identity";

function logSingpassLogin(event, details = {}) {
  console.info("Singpass login trace:", JSON.stringify({ event, ...details }));
}

/**
 * Persists one PKCE/DPoP transaction until Singpass redirects the browser
 * back to this application. State is the unguessable transaction identifier.
 */
async function saveTransaction(state, transaction) {
  await redisClient.set(
    `${TRANSACTION_PREFIX}${state}`,
    JSON.stringify(transaction),
    "EX",
    TRANSACTION_TTL_SECONDS,
  );
}

/**
 * Retrieves and deletes a login transaction atomically so an authorization
 * response cannot be replayed after it has been handled once.
 */
async function consumeTransaction(state) {
  if (!state) return null;

  const key = `${TRANSACTION_PREFIX}${state}`;
  const result = await redisClient.multi().get(key).del(key).exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

/**
 * Builds a trusted frontend redirect rather than deriving a URL from any
 * request-supplied value.
 */
function frontendUrl(pathname, parameters = {}) {
  const url = new URL(getRequiredEnvironment("FRONTEND_URL"));
  url.pathname = pathname;
  Object.entries(parameters).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.toString();
}

/**
 * Reconstructs the exact callback URL used by the authorization server when
 * validating the authorization response.
 */
function getCallbackUrl(req) {
  return new URL(`${req.protocol}://${req.get("host")}${req.originalUrl}`);
}

/**
 * Starts OIDC Login: create state/nonce, PKCE verifier, and an ephemeral DPoP
 * key pair; save them in Redis; submit a signed PAR; then redirect the browser
 * to the returned Singpass authorization URL.
 */
router.get("/", async (req, res) => {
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

    await saveTransaction(state, {
      codeVerifier,
      nonce,
      dpopKeyPair: await serializeDpopKeyPair(dpopKeyPair),
    });

    const parameters = {
      response_type: "code",
      scope: process.env.SINGPASS_LOGIN_SCOPES || DEFAULT_SCOPES,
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

/**
 * Completes OIDC Login: consume the one-time state, restore the original DPoP
 * key, exchange the authorization code with PKCE and nonce validation, then
 * match the verified Singpass `sub` to an existing JuniorPass account.
 */
router.get("/callback", async (req, res) => {
  try {
    const transaction = await consumeTransaction(req.query.state);
    if (!transaction) throw new Error("Login request is invalid or expired");
    logSingpassLogin("transaction_consumed");

    if (req.query.error) {
      logSingpassLogin("provider_cancelled", { error: req.query.error });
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
    logSingpassLogin("token_exchange_complete");

    const user = await pool.query(
      "SELECT user_id FROM users WHERE singpass_sub = $1",
      [claims.sub],
    );
    if (user.rowCount === 0) {
      logSingpassLogin("identity_not_registered");
      return res.redirect(
        302,
        frontendUrl("/login", { singpass_error: "not_registered" }),
      );
    }

    const ticket = await createSessionHandoff(user.rows[0].user_id);
    logSingpassLogin("session_handoff_issued", {
      ttlSeconds: HANDOFF_TTL_SECONDS,
    });
    return res.redirect(
      302,
      `${frontendUrl("/singpass/complete")}#ticket=${encodeURIComponent(ticket)}&flow=login`,
    );
  } catch (error) {
    logSingpassLogin("callback_failed", {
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

module.exports = router;
