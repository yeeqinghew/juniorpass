const express = require("express");
const pool = require("../db");
const redisClient = require("../utils/redisClient");
const { AUTH_ROLES } = require("../constants/auth");
const authorization = require("../middleware/authorization").forRole(
  AUTH_ROLES.PARTNER,
);
const {
  describeSingpassError,
  getRequiredEnvironment,
  getSingpassConfiguration,
  restoreDpopKeyPair,
  serializeDpopKeyPair,
} = require("../utils/singpassOidc");
const {
  getBusinessVerificationProfile,
} = require("../utils/singpassBusinessProfile");

const router = express.Router();
const TRANSACTION_PREFIX = "singpass:partner-verification:";
const TRANSACTION_TTL_SECONDS = 10 * 60;
const DEFAULT_SCOPES = "openid";

function log(event, details = {}) {
  console.info(
    "Partner Singpass verification trace:",
    JSON.stringify({ event, ...details }),
  );
}

function partnerFrontendUrl(parameters = {}) {
  const url = new URL(getRequiredEnvironment("PARTNER_FRONTEND_URL"));
  url.pathname = "/profile";
  Object.entries(parameters).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.toString();
}

function callbackUrl(req) {
  return new URL(`${req.protocol}://${req.get("host")}${req.originalUrl}`);
}

async function saveTransaction(state, transaction) {
  await redisClient.set(
    `${TRANSACTION_PREFIX}${state}`,
    JSON.stringify(transaction),
    "EX",
    TRANSACTION_TTL_SECONDS,
  );
}

async function consumeTransaction(state) {
  if (!state) return null;
  const key = `${TRANSACTION_PREFIX}${state}`;
  const result = await redisClient.multi().get(key).del(key).exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

/**
 * Starts a Myinfo Business authorization for the partner that is already
 * signed in. PAR keeps the request parameters off the browser URL; PKCE and a
 * one-time state value protect the callback; the generated DPoP key is kept in
 * Redis so the same proof-of-possession key is used at PAR, token exchange,
 * and userinfo. This flow never creates a partner account.
 */
router.get("/partners/singpass/verify", authorization, async (req, res) => {
  try {
    // Validate before creating provider state, so a missing return URL cannot
    // strand a partner after they have consented at Singpass.
    partnerFrontendUrl();
    const { oidc, configuration } = await getSingpassConfiguration(
      "CORPPASS_MYINFO_BUSINESS_CLIENT_ID",
      "CORPPASS_ISSUER_URL",
      { logAllProviderFailures: true },
    );
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const nonce = oidc.randomNonce();
    const state = oidc.randomState();
    const dpopKeyPair = await oidc.randomDPoPKeyPair("ES256", {
      extractable: true,
    });

    await saveTransaction(state, {
      partnerId: req.user,
      codeVerifier,
      nonce,
      dpopKeyPair: await serializeDpopKeyPair(dpopKeyPair),
    });

    const authorizationUrl = await oidc.buildAuthorizationUrlWithPAR(
      configuration,
      {
        response_type: "code",
        scope: process.env.CORPPASS_MYINFO_BUSINESS_SCOPES || DEFAULT_SCOPES,
        state,
        nonce,
        redirect_uri: getRequiredEnvironment(
          "CORPPASS_MYINFO_BUSINESS_REDIRECT_URI",
        ),
        code_challenge_method: "S256",
        code_challenge: codeChallenge,
      },
      { DPoP: oidc.getDPoPHandle(configuration, dpopKeyPair) },
    );

    log("authorization_started", { partnerId: req.user });
    return res.redirect(302, authorizationUrl.href);
  } catch (error) {
    console.error(
      "Unable to start partner Singpass verification:",
      await describeSingpassError(error),
    );
    return res.redirect(
      302,
      partnerFrontendUrl({ business_verification: "unavailable" }),
    );
  }
});

async function handleCallback(req, res) {
  try {
    const transaction = await consumeTransaction(req.query.state);
    if (!transaction) {
      throw new Error("Partner verification request is invalid or expired");
    }
    log("transaction_consumed", { partnerId: transaction.partnerId });

    if (req.query.error) {
      log("provider_cancelled", { partnerId: transaction.partnerId });
      return res.redirect(
        302,
        partnerFrontendUrl({ business_verification: "cancelled" }),
      );
    }

    const { oidc, configuration } = await getSingpassConfiguration(
      "CORPPASS_MYINFO_BUSINESS_CLIENT_ID",
      "CORPPASS_ISSUER_URL",
      { logAllProviderFailures: true },
    );
    const dpopKeyPair = await restoreDpopKeyPair(transaction.dpopKeyPair);
    const dpop = oidc.getDPoPHandle(configuration, dpopKeyPair);
    const tokens = await oidc.authorizationCodeGrant(
      configuration,
      callbackUrl(req),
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
      throw new Error("Singpass did not return a verified business identity");
    }
    log("token_exchange_complete", { partnerId: transaction.partnerId });

    const userInfo = await oidc.fetchUserInfo(
      configuration,
      tokens.access_token,
      claims.sub,
      { DPoP: dpop },
    );
    const profile = getBusinessVerificationProfile(userInfo, claims.sub);
    if (!profile.subject || !profile.uen) {
      log("business_profile_missing_uen", { partnerId: transaction.partnerId });
      return res.redirect(
        302,
        partnerFrontendUrl({
          business_verification: "missing_business_profile",
        }),
      );
    }
    log("business_profile_received", {
      partnerId: transaction.partnerId,
      hasBusinessName: Boolean(profile.businessName),
    });

    const owner = await pool.query(
      `SELECT partner_id
       FROM partners
       WHERE singpass_business_subject = $1
         AND partner_id <> $2`,
      [profile.subject, transaction.partnerId],
    );
    if (owner.rowCount > 0) {
      log("identity_already_linked", { partnerId: transaction.partnerId });
      return res.redirect(
        302,
        partnerFrontendUrl({ business_verification: "identity_in_use" }),
      );
    }

    const updated = await pool.query(
      `UPDATE partners
       SET singpass_business_subject = $1,
           singpass_business_uen = $2,
           singpass_business_verified_at = NOW(),
           updated_at = NOW()
       WHERE partner_id = $3`,
      [profile.subject, profile.uen, transaction.partnerId],
    );
    if (updated.rowCount === 0) {
      throw new Error("Partner account no longer exists");
    }
    await redisClient.del(`/partners/${transaction.partnerId}`);
    log("partner_verified", { partnerId: transaction.partnerId });
    return res.redirect(
      302,
      partnerFrontendUrl({ business_verification: "success" }),
    );
  } catch (error) {
    if (error.code === "23505") {
      log("identity_already_linked");
      return res.redirect(
        302,
        partnerFrontendUrl({ business_verification: "identity_in_use" }),
      );
    }
    log("callback_failed", {
      errorName: error.name,
      errorMessage: error.message,
    });
    console.error(
      "Partner Singpass verification callback failed:",
      error.message,
    );
    return res.redirect(
      302,
      partnerFrontendUrl({ business_verification: "failed" }),
    );
  }
}

// The first path is the new canonical callback. The second retains the URI
// currently configured in the developer portal during the rollout.
router.get("/partners/singpass/callback", handleCallback);
router.get("/auth/register/corppass/callback", handleCallback);

module.exports = router;
