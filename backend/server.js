// Load environment variables from backend/.env
require("dotenv").config({ path: __dirname + "/.env" });
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const path = require("path");
const axios = require("axios");
const adminRoutes = require("./adminRoutes");
const mtnRoutes = require("./routes/mtn");
const superRoutes = require("./superRoutes");
const routerRoutes = require("./routes/routers");
// const airtelRoutes = require("./routes/airtel");
// const admin = require("firebase-admin");
const receiptRoutes = require("./routes/receiptRoutes");
const customerWalletRoutes = require("./routes/customerWallet");
const staffRoutes = require("./routes/staffRoutes");
const regionRoutes = require("./routes/regionRoutes");
const logoRoutes = require("./routes/logoUploadRoutes");
const ownersRoutes = require("./routes/owners");
const usersRoutes = require("./routes/users");
const vouchersRoutes = require("./routes/vouchers");
const hotspotsRoutes = require("./routes/hotspots");
const communicationRoutes = require("./routes/communicationRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const notificationDeviceRoutes = require("./routes/notificationDeviceRoutes");
const ownerCommunicationFactory = require("./routes/ownerCommunicationRoutes");
const { db: appDb } = require("./firebase");
const ownerCommunicationRoutes = ownerCommunicationFactory.createOwnerCommunicationRoutes(appDb);
const loyaltyRoutes = require("./routes/loyalty");
const ownerLoyaltyRoutes = require("./routes/ownerLoyalty");
const reviewsRoutes = require("./routes/reviews");
const notificationsRoutes = require("./routes/notifications"); // Added

const ownerNotificationsRoutes = require("./routes/ownerNotifications");
const ownerAdminsRoutes = require("./routes/ownerAdmins");
const packagesRoutes = require("./routes/packages");
const devicesRoutes = require("./routes/devices");
const deviceTrackingRoutes = require("./routes/deviceTracking");
const statisticsRoutes = require("./routes/statistics-new");
const { v4: uuidv4 } = require("uuid");
const { db } = require("./firebase");
const { csrfProtection } = require("./middleware/csrf");
const { getDefaultStore, isRedisReady, getRedisInitError, shutdownRedis } = require("./middleware/rateLimit");
const ownersSupportRoutes = require("./routes/ownersSupport");
const supportRoutes = require("./routes/support");
const brandingRoutes = require("./routes/branding");
const referralsRoutes = require("./routes/referrals");
const ciscoRoutes = require("./routes/ciscoRoutes");
const roamingPartnersRoutes = require("./routes/roaming/partners");
const roamingHotspotsRoutes = require("./routes/roaming/hotspots");
const roamingEntitlementsRoutes = require("./routes/roaming/entitlements");
const roamingAuthRoutes = require("./routes/roaming/auth");
const roamingSessionsRoutes = require("./routes/roaming/sessions");
const roamingEnforcementRoutes = require("./routes/roaming/enforcement");
const roamingDashboardRoutes = require("./routes/roaming/dashboard");
const roamingAdminRoutes = require("./routes/roaming/admin");
require("./ciscoExpiryCron");
require("./services/roamingExpiryCron");

// Phase 8.1: Conditional mock AAA adapter registration (development/test only)
const ROAMING_MOCK_AAA_ENABLED =
  String(process.env.ROAMING_MOCK_AAA_ENABLED || "false").toLowerCase() === "true";
if (ROAMING_MOCK_AAA_ENABLED) {
  const { MockRoamingAAAAdapter } = require("./services/adapters/mockRoamingAAAAdapter");
  const { registerAAAAdapter } = require("./services/roamingAAAAdapterRegistry");
  registerAAAAdapter(new MockRoamingAAAAdapter());
  console.log("[RoamingAAA] Mock AAA adapter registered (ROAMING_MOCK_AAA_ENABLED=true)");
} else {
  console.log("[RoamingAAA] Mock AAA adapter disabled (ROAMING_MOCK_AAA_ENABLED=false, default)");
}

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "https://wifi-automation-frontend.onrender.com"
];

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 5000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("CORS: Origin not allowed"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "X-CSRF-Token"],
  exposedHeaders: ["Set-Cookie"]
}));

app.use(cookieParser(process.env.COOKIE_SECRET));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Verify Twilio configuration on startup
if (
  process.env.TWILIO_ACCOUNT_SID &&
  process.env.TWILIO_AUTH_TOKEN &&
  process.env.TWILIO_VERIFY_SERVICE_SID
) {
  console.log("✅ Twilio SMS service configured");
} else {
  console.warn(
    "⚠️  Twilio SMS service not fully configured. Forgot password via SMS will not work.",
  );
  console.warn("   Missing:", {
    accountSid: !process.env.TWILIO_ACCOUNT_SID ? "TWILIO_ACCOUNT_SID" : "",
    authToken: !process.env.TWILIO_AUTH_TOKEN ? "TWILIO_AUTH_TOKEN" : "",
    serviceSid: !process.env.TWILIO_VERIFY_SERVICE_SID
      ? "TWILIO_VERIFY_SERVICE_SID"
      : "",
  });
}

  // Debug middleware to log all requests
  app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

// REMOVED (Phase 8.5A security hardening): a duplicate, UNAUTHENTICATED
// definition of GET /api/devices/:id/ssh-check used to be registered here.
//
// Because this registration ran BEFORE app.use("/", devicesRoutes) below, it
// shadowed the canonical route in routes/devices.js, which meant the devices.js
// copy could never be reached and could not be secured. Two copies of an
// authenticated endpoint is an authorization bypass waiting to happen.
//
// The single canonical, owner-authorized definition now lives in
// routes/devices.js, which is mounted unconditionally at app.use("/", ...).
app.use("/api/admin", adminRoutes);
app.use("/api/statistics", statisticsRoutes);

// Test route directly in server.js
app.get("/api/test", (req, res) => {
  console.log("SERVER TEST ROUTE HIT!");
  res.json({
    message: "Server test route working",
    timestamp: new Date().toISOString(),
  });
});

// Test Twilio configuration endpoint
app.get("/api/test/twilio", (req, res) => {
  const config = {
    hasAccountSid: !!process.env.TWILIO_ACCOUNT_SID,
    hasAuthToken: !!process.env.TWILIO_AUTH_TOKEN,
    hasServiceSid: !!process.env.TWILIO_VERIFY_SERVICE_SID,
    accountSidPrefix: process.env.TWILIO_ACCOUNT_SID
      ? process.env.TWILIO_ACCOUNT_SID.substring(0, 5)
      : "N/A",
    authTokenPrefix: process.env.TWILIO_AUTH_TOKEN
      ? process.env.TWILIO_AUTH_TOKEN.substring(0, 5)
      : "N/A",
    serviceSidPrefix: process.env.TWILIO_VERIFY_SERVICE_SID
      ? process.env.TWILIO_VERIFY_SERVICE_SID.substring(0, 5)
      : "N/A",
    cwd: process.cwd(),
    nodeEnv: process.env.NODE_ENV,
  };
  res.json({
    message: "Twilio configuration check",
    configured:
      config.hasAccountSid && config.hasAuthToken && config.hasServiceSid,
    ...config,
  });
});

app.use(superRoutes);
app.use("/api/receipts", receiptRoutes);
app.use("/api/logo", logoRoutes);
app.use("/api/packages", packagesRoutes);
app.use("/api/owners", ownersRoutes);
app.use("/api/users", csrfProtection(db), usersRoutes);
app.use("/api/wallet", customerWalletRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/regions", regionRoutes);
app.use("/api/vouchers", vouchersRoutes);
app.use("/api/routers", routerRoutes);
app.use("/api", mtnRoutes);
app.use("/api/hotspots", hotspotsRoutes);
app.use("/api/communication", communicationRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/notifications/devices", notificationDeviceRoutes);
app.use("/api/owner/communication", ownerCommunicationRoutes);

app.use("/api/loyalty", loyaltyRoutes);
app.use("/api/owner/loyalty", ownerLoyaltyRoutes);
app.use("/api/reviews", reviewsRoutes);
app.use("/api/notifications", notificationsRoutes); // Added

app.use("/api/owner", ownerNotificationsRoutes);
app.use("/api/owner/admins", ownerAdminsRoutes);
app.use("/api/owners", ownersSupportRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/branding", brandingRoutes);
app.use("/api/referrals", referralsRoutes);
app.use("/api/devices/cisco", ciscoRoutes);
app.use("/api/roaming/partners", roamingPartnersRoutes);
app.use("/api/roaming/hotspots", roamingHotspotsRoutes);
app.use("/api/roaming/entitlements", roamingEntitlementsRoutes);
app.use("/api/roaming/auth", roamingAuthRoutes);
app.use("/api/roaming/sessions", roamingSessionsRoutes);
app.use("/api/roaming/enforcement", roamingEnforcementRoutes);
app.use("/api/roaming/dashboard", roamingDashboardRoutes);
app.use("/api/roaming/admin", roamingAdminRoutes);
app.use("/", devicesRoutes);
app.use("/api/devices", deviceTrackingRoutes);

// REMOVED (Phase 8.5A security hardening): a second duplicate, UNAUTHENTICATED
// definition of GET /api/devices/:id/ssh-check. See the note where the first
// duplicate was removed. Only the owner-authorized definition in
// routes/devices.js remains.

// Serve static files from frontend directory (after all API routes)
app.use(express.static(path.join(__dirname, "../frontend")));

// Serve uploaded branding files
app.use(
  "/uploads/branding",
  express.static(path.join(__dirname, "uploads/branding")),
);

// Health check endpoint for Render.com
// Distinguishes application health from Redis readiness so Render can
// tell whether the app itself is up even if the rate-limit store is down.
app.get("/api/health", (req, res) => {
  const redisReady = isRedisReady();
  const redisInitError = getRedisInitError();
  const isProd = process.env.NODE_ENV === "production";

  const response = {
    status: "OK",
    message: "WiFi Automation API is running",
    timestamp: new Date().toISOString(),
    redis: {
      ready: redisReady,
    },
  };

  if (isProd) {
    if (!redisReady && redisInitError) {
      response.redis.warning = "Redis not ready; protected endpoints will fail closed";
    } else if (!redisReady) {
      response.redis.warning = "Redis connecting; protected endpoints will fail closed until available";
    }
  }

  res.status(200).json(response);
});

// Moved MTN integration into routes/mtn.js

// Initialize distributed rate-limit store (Redis in production, in-memory in dev).
// This starts the Redis connection in the background; the store is used lazily
// on first request. In production, Redis must be available or protected routes
// fail closed with 503.
try {
  getDefaultStore();
  if (IS_PRODUCTION) {
    const ready = isRedisReady();
    const initErr = getRedisInitError();
    if (!ready && initErr) {
      console.error("[RateLimit] Redis unavailable in production. Protected routes will fail closed:", initErr.message);
    } else if (ready) {
      console.log("[RateLimit] Redis distributed rate limiter ready");
    } else {
      console.log("[RateLimit] Redis connecting... (protected routes will fail closed until available)");
    }
  } else {
    console.log("[RateLimit] In-memory rate limiter (development/test)");
  }
} catch (err) {
  if (IS_PRODUCTION) {
    console.error("[RateLimit] Failed to initialize Redis in production:", err.message);
  } else {
    console.log("[RateLimit] Falling back to in-memory store:", err.message);
  }
}

// Graceful shutdown: stop accepting new connections, allow in-flight
// requests to finish, close HTTP server, then close Redis connection.
// Bounded to 10 seconds to avoid hanging indefinitely.
// Repeated signals during shutdown are ignored to prevent double-shutdown.
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  // 1. Stop accepting new connections.
  server.close(() => {
    console.log("[RateLimit] HTTP server stopped accepting new connections");
    // 4. Close Redis connection only after HTTP server has completed shutdown.
    shutdownRedis().then(() => {
      console.log("[RateLimit] Redis connection closed, HTTP server stopped");
      process.exit(0);
    }).catch((err) => {
      console.error("[RateLimit] Redis shutdown error:", err.message);
      process.exit(0);
    });
  });

  // Bounded shutdown: force exit after 10 seconds if graceful shutdown hangs.
  setTimeout(() => {
    console.error("[RateLimit] Graceful shutdown timed out; forcing exit");
    process.exit(1);
  }, 10000).unref();
}

const server = app.listen(PORT, () => {
  console.log(`🚀 Server running at http://localhost:${PORT}`);
  console.log("Routes registered:");
  console.log("- /api/statistics/*");
  console.log("- /api/test");
  console.log("- /api/reviews/*");
  console.log("- /api/owners/*");
  console.log("- /api/users/*");
  console.log("- /api/hotspots/*");
  console.log("- /api/loyalty/*");
  console.log("- /api/notifications/*");
  console.log("- /api/support/*");
  console.log("- /api/branding/*");
  console.log("- /api/referrals/*");
});

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
