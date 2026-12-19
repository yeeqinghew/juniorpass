require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { installConsoleBridge, logger } = require("./utils/logger");
installConsoleBridge();
const client = require("./utils/redisClient");
const pool = require("./db");
const {
  errorObservability,
  requestObservability,
} = require("./middleware/observability");
const { checkReadiness } = require("./utils/readiness");
const apiNotFound = require("./middleware/notFound");
const app = express();

// Trust proxy - required for Railway/Heroku/etc. to properly read X-Forwarded-* headers
// This is necessary for rate limiting, IP detection, and proper HTTPS detection
app.set("trust proxy", 1);

// middleware
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const isDevelopment = !["production", "staging"].includes(process.env.NODE_ENV);
const isLocalOrigin = (origin) =>
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

app.use(requestObservability);

app.use(
  cors({
    origin: function (origin, callback) {
      // 1. Allow Postman/Mobile apps (no origin)
      if (!origin) return callback(null, true);

      // 2. Local development may use any localhost port. Deployed
      // environments must explicitly list every trusted frontend origin.
      if (isDevelopment && isLocalOrigin(origin)) {
        return callback(null, true);
      }

      // 3. Check against whitelist
      if (allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        console.error(`CORS Blocked: ${origin}`); // Debugging help
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  }),
);

// CRITICAL: Handle webhook route BEFORE general body parsing middleware
// This must come before express.json() and express.urlencoded()
app.use(
  ["/payment/webhook", "/api/payment/webhook"],
  express.raw({ type: "application/x-www-form-urlencoded" }),
);

app.use(express.urlencoded({ extended: true })); // Parse URL-encoded bodies
app.use(express.json());

// This service is API-only. Never cache user-specific API responses in the
// browser or at an intermediate CDN.
app.use((req, res, next) => {
  res.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate",
  );
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

// ROUTES
const apiRouter = express.Router();

apiRouter.use("/auth/register/singpass", require("./routes/singAuth"));
apiRouter.use("/auth/login/singpass", require("./routes/singLogin"));
apiRouter.use("/auth/singpass/session", require("./routes/singpassSession"));
apiRouter.use("/auth", require("./routes/jwtAuth"));
apiRouter.use("/admins", require("./routes/admins"));
apiRouter.use("/partners", require("./routes/partners"));
apiRouter.use("/listings", require("./routes/listings"));
apiRouter.use("/misc", require("./routes/misc"));
apiRouter.use("/media", require("./routes/media"));
apiRouter.use("/children", require("./routes/children"));
apiRouter.use("/payment", require("./routes/payment"));
apiRouter.use("/bookings", require("./routes/bookings"));
apiRouter.use("/class-occurrences", require("./routes/classOccurrences"));
apiRouter.use("/makeup-requests", require("./routes/makeupRequests"));
apiRouter.use("/transactions", require("./routes/transactions"));
apiRouter.use("/documents", require("./routes/documents"));
apiRouter.use("/notifications", require("./routes/notifications"));
apiRouter.use("/outlets", require("./routes/outlets"));
apiRouter.use("/referrals", require("./routes/referrals"));
apiRouter.use("/categories", require("./routes/categories"));
apiRouter.use("/reviews", require("./routes/reviews"));
apiRouter.use("/promotions", require("./routes/promotions"));
apiRouter.use("/payouts", require("./routes/payouts"));
apiRouter.use("/refunds", require("./routes/refunds"));
apiRouter.use("/admin-payments", require("./routes/adminPayments"));
apiRouter.use("/audit-log", require("./routes/auditLog"));
apiRouter.use("/credit-adjustments", require("./routes/creditAdjustments"));

// health check endpoint
apiRouter.get("/health", (req, res) => {
  res.status(200).json({ status: "OK", message: "Server is up running ✨" });
});

apiRouter.get("/ready", async (req, res) => {
  const readiness = await checkReadiness({ db: pool, redis: client });
  return res.status(readiness.ready ? 200 : 503).json({
    status: readiness.ready ? "READY" : "NOT_READY",
    dependencies: readiness.dependencies,
  });
});

// Singpass JWKS endpoint - exposes only the registered public JWKs.
app.get("/.well-known/jwks.json", (req, res) => {
  try {
    const signingKey = JSON.parse(process.env.SINGPASS_SIG_PUBLIC_KEY || "{}");
    const encryptionKey = JSON.parse(
      process.env.SINGPASS_ENC_PUBLIC_KEY || "{}",
    );
    const keys = [signingKey, encryptionKey];

    if (
      keys.some(
        (key) =>
          key.kty !== "EC" ||
          !key.kid ||
          !key.use ||
          !key.crv ||
          !key.x ||
          !key.y ||
          key.d,
      )
    ) {
      throw new Error("Missing or invalid public JWK");
    }

    res.set("Cache-Control", "public, max-age=3600");
    return res.json({ keys });
  } catch (error) {
    return res.status(500).json({ error: "Singpass JWKS is not configured" });
  }
});

// Keep direct Railway endpoints working while also accepting Vercel's /api proxy.
app.use(apiRouter);
app.use("/api", apiRouter);

// The frontends are hosted separately on Vercel. Unknown backend routes must
// return JSON instead of trying to serve a local frontend build.
app.use(apiNotFound);

app.use(errorObservability);

const port = process.env.PORT || 5000;
const server = app.listen(port, () => {
  logger.info("server_started", { port });
});

const {
  shouldRunClassReminders,
  startClassReminderScheduler,
} = require("./services/classReminder.service");
let stopClassReminderScheduler = () => {};

if (shouldRunClassReminders(process.env)) {
  stopClassReminderScheduler = startClassReminderScheduler({
    env: process.env,
  });
}

const {
  shouldRunReferralRewards,
  startReferralRewardScheduler,
} = require("./services/referralRewards.service");
let stopReferralRewardScheduler = () => {};

if (shouldRunReferralRewards(process.env)) {
  stopReferralRewardScheduler = startReferralRewardScheduler({
    env: process.env,
  });
}

// Properly handle shutdown
const shutdown = () => {
  stopClassReminderScheduler();
  stopReferralRewardScheduler();
  server.close(() => {
    console.log("HTTP server closed.");
    client.quit(() => {
      console.log("Redis client closed.");
      process.exit(0);
    });
  });
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
