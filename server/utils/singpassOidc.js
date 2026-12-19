const { webcrypto, randomUUID } = require("crypto");

const configurationPromises = new Map();
let oidcModulePromise;
let joseModulePromise;

/** Returns a required, non-empty provider configuration value. */
function getRequiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function parsePrivateJwk(name) {
  try {
    const jwk = JSON.parse(getRequiredEnvironment(name));
    if (!jwk.kty || !jwk.crv || !jwk.d) {
      throw new Error("must be a private EC JWK");
    }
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
      // The status and safe request metadata remain useful for diagnosis.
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

/**
 * Discovers and caches an OIDC configuration per Singpass app client ID.
 * Both the Login and MyInfo applications use the same JWKS-backed key pairs
 * while retaining separate client IDs and provider configurations.
 */
async function getSingpassConfiguration(clientIdEnvironment) {
  if (!configurationPromises.has(clientIdEnvironment)) {
    configurationPromises.set(
      clientIdEnvironment,
      (async () => {
        const oidc = await getOidcModule();
        const signingJwk = parsePrivateJwk("SINGPASS_SIG_PRIVATE_KEY");
        const encryptionJwk = parsePrivateJwk("SINGPASS_ENC_PRIVATE_KEY");
        const encryptionKey = await importEncryptionKey(encryptionJwk);
        const configuration = await oidc.discovery(
          new URL(getRequiredEnvironment("SINGPASS_ISSUER_URL")),
          getRequiredEnvironment(clientIdEnvironment),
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
      })(),
    );
  }

  try {
    return await configurationPromises.get(clientIdEnvironment);
  } catch (error) {
    configurationPromises.delete(clientIdEnvironment);
    throw error;
  }
}

/** Serializes an extractable ephemeral DPoP key pair for short-lived Redis storage. */
async function serializeDpopKeyPair(keyPair) {
  return {
    privateKey: await webcrypto.subtle.exportKey("jwk", keyPair.privateKey),
    publicKey: await webcrypto.subtle.exportKey("jwk", keyPair.publicKey),
  };
}

/** Restores a serialized DPoP key pair for the code/token exchange. */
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

/** Produces a provider error summary without logging credentials or tokens. */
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

module.exports = {
  describeSingpassError,
  getRequiredEnvironment,
  getSingpassConfiguration,
  restoreDpopKeyPair,
  serializeDpopKeyPair,
};
