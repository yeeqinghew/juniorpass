const express = require("express");
const { webcrypto, randomUUID } = require("crypto");
const pool = require("../db");
const redisClient = require("../utils/redisClient");
const { AUTH_ROLES } = require("../constants/auth");
const { issueAuthSession } = require("../utils/authSession");
const { getCookieOptions } = require("../utils/authCookies");
const { generateReferralCode } = require("../utils/referralGenerator");

const router = express.Router();
const TRANSACTION_TTL_SECONDS = 10 * 60;
const TRANSACTION_PREFIX = "singpass:registration:";
const SESSION_HANDOFF_TTL_SECONDS = 60;
const SESSION_HANDOFF_PREFIX = "singpass:registration:session:";
const DEFAULT_SCOPES = "openid name email mobileno user.identity";

let oidcModulePromise;
let oidcConfigurationPromise;
let joseModulePromise;

function logSingpassRegistration(event, details = {}) {
  console.info("Singpass registration trace:", JSON.stringify({ event, ...details }));
}

function getRequiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function parsePrivateJwk(name) {
  try {
    const jwk = JSON.parse(getRequiredEnvironment(name));
    if (!jwk.kty || !jwk.crv || !jwk.d)
      throw new Error("must be a private EC JWK");
    return jwk;
  } catch (error) {
    throw new Error(`Invalid ${name}: ${error.message}`);
  }
}

async function getOidcModule() {
  oidcModulePromise ??= import("openid-client");
  return oidcModulePromise;
}

async function getJoseModule() {
  joseModulePromise ??= import("jose");
  return joseModulePromise;
}

function readJwtPart(jwt, index) {
  const part = jwt?.split(".")[index];
  if (!part) return null;

  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function getSafeJwtDetails(jwt) {
  const header = readJwtPart(jwt, 0);
  const payload = readJwtPart(jwt, 1);
  if (!header || !payload) return null;

  return {
    header: { alg: header.alg, typ: header.typ, kid: header.kid },
    payload: {
      iss: payload.iss,
      sub: payload.sub,
      aud: payload.aud,
      htm: payload.htm,
      htu: payload.htu,
      hasCode: Object.hasOwn(payload, "code"),
    },
  };
}

async function singpassFetch(input, init) {
  const response = await fetch(input, init);
  const url = input instanceof Request ? input.url : input.toString();
  const endpoint = new URL(url).pathname;

  if (!response.ok && endpoint.startsWith("/fapi/")) {
    const body = new URLSearchParams(init?.body);
    const headers = new Headers(init?.headers);
    let responseBody = "";
    try {
      responseBody = (await response.clone().text()).slice(0, 1_000);
    } catch {
      // The response status and request metadata remain useful.
    }

    console.error(
      "Singpass API diagnostic:",
      JSON.stringify({
        endpoint,
        status: response.status,
        responseBody,
        requestParameters: [...body.keys()].filter(
          (key) => key !== "client_assertion",
        ),
        dpop: getSafeJwtDetails(headers.get("dpop")),
        clientAssertion: getSafeJwtDetails(body.get("client_assertion")),
      }),
    );
  }

  return response;
}

async function createClientAssertionAuthentication(jwk) {
  const { SignJWT, importJWK } = await getJoseModule();
  const signingKey = await importJWK(jwk, "ES256");

  return async (authorizationServer, client, body) => {
    const code = body.get("code");
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT(code ? { code } : {})
      .setProtectedHeader({ alg: "ES256", typ: "JWT", kid: jwk.kid })
      .setIssuer(client.client_id)
      .setSubject(client.client_id)
      .setAudience(authorizationServer.issuer)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(signingKey);

    body.set("client_id", client.client_id);
    body.set(
      "client_assertion_type",
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
    body.set("client_assertion", assertion);
  };
}

async function importEncryptionKey(jwk) {
  return webcrypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDH", namedCurve: jwk.crv },
    false,
    ["deriveKey", "deriveBits"],
  );
}

async function getOidcConfiguration() {
  oidcConfigurationPromise ??= (async () => {
    const oidc = await getOidcModule();
    const signingJwk = parsePrivateJwk("SINGPASS_SIG_PRIVATE_KEY");
    const encryptionJwk = parsePrivateJwk("SINGPASS_ENC_PRIVATE_KEY");
    const encryptionKey = await importEncryptionKey(encryptionJwk);
    const configuration = await oidc.discovery(
      new URL(getRequiredEnvironment("SINGPASS_ISSUER_URL")),
      getRequiredEnvironment("SINGPASS_MYINFO_CLIENT_ID"),
      undefined,
      await createClientAssertionAuthentication(signingJwk),
      { [oidc.customFetch]: singpassFetch },
    );
    oidc.enableDecryptingResponses(
      configuration,
      ["A256GCM", "A256CBC-HS512"],
      {
        key: encryptionKey,
        alg: encryptionJwk.alg,
        kid: encryptionJwk.kid,
      },
    );
    return { oidc, configuration };
  })();

  try {
    return await oidcConfigurationPromise;
  } catch (error) {
    oidcConfigurationPromise = undefined;
    throw error;
  }
}

async function serializeDpopKeyPair(keyPair) {
  return {
    privateKey: await webcrypto.subtle.exportKey("jwk", keyPair.privateKey),
    publicKey: await webcrypto.subtle.exportKey("jwk", keyPair.publicKey),
  };
}

async function restoreDpopKeyPair(keyPair) {
  const algorithm = { name: "ECDSA", namedCurve: keyPair.privateKey.crv };
  return {
    privateKey: await webcrypto.subtle.importKey(
      "jwk",
      keyPair.privateKey,
      algorithm,
      true,
      ["sign"],
    ),
    publicKey: await webcrypto.subtle.importKey(
      "jwk",
      keyPair.publicKey,
      algorithm,
      true,
      ["verify"],
    ),
  };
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
  const result = await redisClient
    .multi()
    .get(`${TRANSACTION_PREFIX}${state}`)
    .del(`${TRANSACTION_PREFIX}${state}`)
    .exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

async function saveSessionHandoff(ticket, userId) {
  await redisClient.set(
    `${SESSION_HANDOFF_PREFIX}${ticket}`,
    JSON.stringify({ userId }),
    "EX",
    SESSION_HANDOFF_TTL_SECONDS,
  );
}

async function consumeSessionHandoff(ticket) {
  if (!ticket) return null;
  const key = `${SESSION_HANDOFF_PREFIX}${ticket}`;
  const result = await redisClient.multi().get(key).del(key).exec();
  const serialized = result?.[0]?.[1];
  return serialized ? JSON.parse(serialized) : null;
}

function frontendUrl(pathname, parameters = {}) {
  const url = new URL(getRequiredEnvironment("FRONTEND_URL"));
  url.pathname = pathname;
  Object.entries(parameters).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.toString();
}

async function redirectToFrontendSession(res, userId) {
  const ticket = randomUUID();
  await saveSessionHandoff(ticket, userId);
  logSingpassRegistration("session_handoff_issued", {
    ttlSeconds: SESSION_HANDOFF_TTL_SECONDS,
  });
  return res.redirect(
    302,
    `${frontendUrl("/auth/singpass/complete")}#ticket=${encodeURIComponent(ticket)}`,
  );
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

function getCallbackUrl(req) {
  return new URL(`${req.protocol}://${req.get("host")}${req.originalUrl}`);
}

async function describeSingpassError(error) {
  const response = error?.response || error?.cause;
  if (!(response instanceof Response)) return error.message;

  let responseBody = "";
  try {
    responseBody = (await response.clone().text()).slice(0, 1_000);
  } catch {
    // The status is still useful when the provider response cannot be read.
  }

  return `Singpass responded with HTTP ${response.status}${responseBody ? `: ${responseBody}` : ""}`;
}

router.get("/", async (req, res) => {
  try {
    const { oidc, configuration } = await getOidcConfiguration();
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

    const authorizationUrl = await oidc.buildAuthorizationUrlWithPAR(
      configuration,
      {
        response_type: "code",
        scope:
          process.env.SINGPASS_MYINFO_REGISTRATION_SCOPES || DEFAULT_SCOPES,
        state,
        nonce,
        redirect_uri: getRequiredEnvironment("SINGPASS_REDIRECT_URI"),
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

router.get("/callback", async (req, res) => {
  try {
    const transaction = await consumeTransaction(req.query.state);
    if (!transaction)
      throw new Error("Registration request is invalid or expired");
    logSingpassRegistration("transaction_consumed");

    if (req.query.error) {
      logSingpassRegistration("provider_cancelled", { error: req.query.error });
      return res.redirect(
        302,
        frontendUrl("/register", { singpass_error: "cancelled" }),
      );
    }

    const { oidc, configuration } = await getOidcConfiguration();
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
    logSingpassRegistration("token_exchange_complete");

    const userInfo = await oidc.fetchUserInfo(
      configuration,
      tokens.access_token,
      claims.sub,
      { DPoP: dpop },
    );
    const name = getPersonValue(userInfo, "name");
    const email = getPersonValue(userInfo, "email")?.toLowerCase();
    const phoneNumber = getPhoneNumber(userInfo);
    logSingpassRegistration("userinfo_received", {
      hasName: Boolean(name),
      hasEmail: Boolean(email),
      hasPhoneNumber: Boolean(phoneNumber),
    });

    if (!name || !email) {
      logSingpassRegistration("profile_missing_required_attributes");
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
      logSingpassRegistration("existing_identity");
      return redirectToFrontendSession(res, existingIdentity.rows[0].user_id);
    }

    const existingEmail = await pool.query(
      "SELECT user_id FROM users WHERE LOWER(email) = $1",
      [email],
    );
    if (existingEmail.rowCount > 0) {
      logSingpassRegistration("existing_email");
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
      logSingpassRegistration("user_created");

      await generateReferralCode(userId);
      return redirectToFrontendSession(res, userId);
    } catch (error) {
      await dbClient.query("ROLLBACK");
      throw error;
    } finally {
      dbClient.release();
    }
  } catch (error) {
    logSingpassRegistration("callback_failed", {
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

router.post("/session", async (req, res) => {
  const ticket = req.body?.ticket;
  if (typeof ticket !== "string" || !/^[0-9a-f-]{36}$/i.test(ticket)) {
    return res.status(400).json({ error: "Invalid registration session" });
  }

  const handoff = await consumeSessionHandoff(ticket);
  if (!handoff?.userId) {
    return res.status(400).json({ error: "Registration session expired" });
  }

  const response = issueAuthSession(res, handoff.userId, AUTH_ROLES.USER, {
    newUser: true,
    user_id: handoff.userId,
  });
  logSingpassRegistration("session_issued", {
    cookieAttached: Boolean(res.getHeader("set-cookie")),
    cookieOptions: getCookieOptions({ role: AUTH_ROLES.USER }),
  });
  return res.status(200).json(response);
});

module.exports = router;
