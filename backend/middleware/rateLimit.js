"use strict";
/**
 * Phase 1D.3T � Distributed rate limiting middleware.
 *
 * Supports two storage backends:
 *  - InMemoryStore (default, development/test only): process-local Map buckets.
 *  - RedisStore (production): ioredis-backed distributed counters shared across instances.
 *
 * In production (NODE_ENV=production), if Redis is not configured or unavailable,
 * protected endpoints fail closed with HTTP 503. No silent in-memory fallback.
 *
 * Identity components (staffId, userPhone, ownerId) are SHA-256 hashed before
 * being embedded in Redis keys to avoid storing PII.
 */

const crypto = require("crypto");

/* ------------------------------------------------------------------ */
/* Abstract store                                                     */
/* ------------------------------------------------------------------ */

class RateLimitStore {
  /**
   * Atomically increment the counter for `key` within a sliding window.
   * Returns { count, resetMs } where count is the new hit count and
   * resetMs is the epoch-ms when the window resets.
   */
  async increment(key, windowMs) {
    throw new Error("increment not implemented");
  }
}

/* ------------------------------------------------------------------ */
/* In-memory store (dev/test only)                                    */
/* ------------------------------------------------------------------ */

class InMemoryStore extends RateLimitStore {
  constructor() {
    super();
    this.buckets = new Map();
  }

  async increment(key, windowMs) {
    const now = Date.now();
    const b = this.buckets.get(key) || { count: 0, reset: now + windowMs };
    if (now > b.reset) {
      b.count = 0;
      b.reset = now + windowMs;
    }
    b.count += 1;
    this.buckets.set(key, b);
    return { count: b.count, reset: b.reset };
  }
}

/* ------------------------------------------------------------------ */
/* Redis store (production)                                           */
/* ------------------------------------------------------------------ */

// Lua script: atomically INCR the counter, set expiry only on first creation.
// Returns the new counter value. Using PEXPIRE for millisecond precision.
const RATE_LIMIT_LUA_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

class RedisStore extends RateLimitStore {
  constructor(redis) {
    super();
    this.redis = redis;
    this.luaSha = null;
    this.luaLoaded = false;
  }

  async increment(key, windowMs) {
    // Ensure the Lua script is loaded into Redis script cache.
    if (!this.luaLoaded) {
      try {
        this.luaSha = await this.redis.script("LOAD", RATE_LIMIT_LUA_SCRIPT);
        this.luaLoaded = true;
      } catch (err) {
        throw new Error(`Failed to load rate-limit Lua script: ${err.message}`);
      }
    }

    let count;
    try {
      count = await this.redis.evalsha(this.luaSha, 1, key, String(windowMs));
    } catch (err) {
      // If NOSCRIPT, the script was evicted from cache; reload and retry once.
      if (err.message && err.message.includes("NOSCRIPT")) {
        this.luaLoaded = false;
        this.luaSha = await this.redis.script("LOAD", RATE_LIMIT_LUA_SCRIPT);
        this.luaLoaded = true;
        count = await this.redis.evalsha(this.luaSha, 1, key, String(windowMs));
      } else {
        throw err;
      }
    }

    return { count: Number(count), reset: Date.now() + windowMs };
  }
}

/* ------------------------------------------------------------------ */
/* Default store selection                                            */
/* ------------------------------------------------------------------ */

let defaultStore = null;
let redisClient = null;
let redisReady = false;
let redisInitError = null;

function hashIdentity(value) {
  if (!value || typeof value !== "string") return "anon";
  return crypto.createHash("sha256").update(value).digest("hex").substring(0, 16);
}

function isProduction() {
  return (process.env.NODE_ENV || "development") === "production";
}

function getDefaultStore() {
  if (defaultStore) return defaultStore;

  const redisUrl = process.env.REDIS_URL;
  if (isProduction()) {
    if (!redisUrl) {
      redisInitError = new Error("REDIS_URL not configured in production");
      throw redisInitError;
    }
    try {
      const Redis = require("ioredis");
      const redisOpts = {
        connectTimeout: 5000,
        commandTimeout: 5000,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        lazyConnect: true,
      };

      // TLS support for Render managed Redis (rediss:// URL or REDIS_TLS=true)
      const useTls =
        String(redisUrl || "").startsWith("rediss://") ||
        String(process.env.REDIS_TLS || "").toLowerCase() === "true";
      if (useTls) {
        redisOpts.tls = {
          rejectUnauthorized:
            String(process.env.REDIS_TLS_REJECT_UNAUTHORIZED || "true").toLowerCase() === "true",
        };
      }

      redisClient = new Redis(redisUrl, redisOpts);
      redisClient.on("error", (err) => {
        redisReady = false;
        // Never log the full error message — it may contain Redis credentials.
        console.error("[RateLimit] Redis connection error");
      });
      redisClient.on("connect", () => {
        redisReady = true;
        redisInitError = null;
      });
      redisClient.on("close", () => {
        redisReady = false;
      });
      redisClient.on("reconnecting", () => {
        redisReady = false;
      });
      // Attempt connection but don't block startup on it.
      redisClient.connect().catch(() => {
        redisReady = false;
        redisInitError = new Error("Redis connection failed");
        console.error("[RateLimit] Redis connection failed");
      });
      defaultStore = new RedisStore(redisClient);
    } catch (err) {
      redisInitError = err;
      throw err;
    }
  } else {
    defaultStore = new InMemoryStore();
  }
  return defaultStore;
}

function isRedisReady() {
  return redisReady;
}

function getRedisInitError() {
  return redisInitError;
}

async function shutdownRedis() {
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch (e) {
      // Best-effort shutdown.
    }
    redisClient = null;
    redisReady = false;
  }
}

/* ------------------------------------------------------------------ */
/* Middleware factory                                                 */
/* ------------------------------------------------------------------ */

/**
 * Create an async rate-limit middleware.
 *
 * @param {object} opts
 * @param {string} opts.scope       Redis key namespace (e.g. "sms-enqueue")
 * @param {number} opts.max         Max requests per window
 * @param {number} opts.windowMs    Window length in ms
 * @param {RateLimitStore} [opts.store]  Custom store (defaults to InMemoryStore)
 * @returns {Function} Express async middleware
 */
function createLimiter({ scope, max, windowMs, store }) {
  const s = store || getDefaultStore();
  return async function rateLimitMiddleware(req, res, next) {
    let storeRef = s;
    let err = null;

    // Store resolved at factory creation (store || getDefaultStore()).
    // In production, missing REDIS_URL throws here; errors surface as 503 in middleware.

    // Production fail-closed: Redis unavailable → 503.
    if (isProduction() && (!storeRef || err)) {
      const initErr = err || getRedisInitError();
      if (!isRedisReady() || initErr) {
        return res.status(503).json({
          success: false,
          error: "service_unavailable",
          message: "Rate limiting unavailable",
        });
      }
    }

    if (!storeRef) {
      // Dev/test: no store available yet, allow request through.
      return next();
    }

    // Build rate-limit key from IP + authenticated identity (hashed).
    const identity =
      req.staff?.staffId ||
      req.customer?.userPhone ||
      req.owner?.ownerId ||
      "anon";
    const identityHash = hashIdentity(identity);
    const key = `${scope}:${req.ip}:${identityHash}`;

    let result;
    try {
      result = await storeRef.increment(key, windowMs);
    } catch (e) {
      // Store error (e.g. Redis down).
      if (isProduction()) {
        return res.status(503).json({
          success: false,
          error: "service_unavailable",
          message: "Rate limiting store error",
        });
      }
      // Dev/test: fail open.
      return next();
    }

    if (result.count > max) {
      const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({
        success: false,
        error: "rate_limited",
        retryAfter,
      });
    }

    next();
  };
}

/**
 * Backward-compatible synchronous-signature factory. Returns an async
 * middleware that uses the default store.
 *
 * @param {string} scope
 * @param {number} max
 * @param {number} windowMs
 * @returns {Function} Express async middleware
 */
function limiter(scope, max, windowMs) {
  return createLimiter({ scope, max, windowMs });
}


/**
 * Create a callback-specific rate limiter that fails OPEN on Redis unavailability.
 *
 * This is designed for provider callbacks (MTN webhooks) where:
 * - Signature verification and payment verification remain MANDATORY
 * - Rate limiting is a secondary protection layer
 * - Legitimate provider retries must not be blocked by Redis outages
 *
 * @param {object} opts
 * @param {string} opts.scope       Redis key namespace (e.g. "mtn-callback")
 * @param {number} opts.max         Max requests per window per identity
 * @param {number} opts.windowMs    Window length in ms
 * @param {number} [opts.store] Custom store (defaults to getDefaultStore())
 * @returns {Function} Express async middleware
 */
function createCallbackLimiter({ scope, max, windowMs, ipMax, store }) {
  const callbackStore = store; // Lazy resolution - don't call getDefaultStore() here

  return async function callbackRateLimitMiddleware(req, res, next) {
    let storeRef = callbackStore;
    let storeErr = null;

    // Resolve default store lazily (allows Redis to be initialized after module load)
    if (!storeRef) {
      try {
        storeRef = getDefaultStore();
      } catch (e) {
        storeErr = e;
      }
    }

    // Build callback identity key: prefer verified payment reference (set after signature verification)
    // Fall back to IP-based key for unauthenticated requests
    const paymentRef = req.paymentReferenceId || req.headers["x-reference-id"] || req.body?.referenceId || req.body?.depositId || req.body?.withdrawalId;
    const identity = paymentRef ? `ref:${paymentRef}` : `ip:${req.ip}`;
    const identityHash = hashIdentity(identity);

    // Primary limit: per payment reference (or IP if no reference)
    const primaryKey = `${scope}:primary:${identityHash}`;

    // Secondary limit: per IP (bounds total traffic from single source)
    const ipHash = hashIdentity(`ip:${req.ip}`);
    const secondaryKey = `${scope}:secondary:${ipHash}`;

    const secondaryMax = ipMax || Math.max(max * 3, 100); // Default: 3x primary or 100, whichever is higher

    async function checkLimit(key, limit, label) {
      if (!storeRef) {
        // No store available (dev/test without Redis) - fail open for callbacks
        return { allowed: true, count: 0 };
      }

      try {
        const result = await storeRef.increment(key, windowMs);
        return { allowed: result.count <= limit, count: result.count, reset: result.reset };
      } catch (e) {
        // Redis error - LOG WARNING but fail OPEN for callbacks
        // Signature verification and payment verification remain mandatory
        console.warn("[CallbackRateLimit] Redis unavailable, failing open", {
          scope,
          label,
        });
        return { allowed: true, count: 0, error: "redis_unavailable" };
      }
    }

    // Check primary limit (per payment reference)
    const primaryResult = await checkLimit(primaryKey, max, "primary");
    if (!primaryResult.allowed) {
      const retryAfter = Math.max(1, Math.ceil((primaryResult.reset - Date.now()) / 1000));
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({
        success: false,
        error: "rate_limited",
        message: "Too many callbacks for this payment reference",
        retryAfter,
      });
    }

    // Check secondary limit (per IP)
    const secondaryResult = await checkLimit(secondaryKey, secondaryMax, "secondary");
    if (!secondaryResult.allowed) {
      const retryAfter = Math.max(1, Math.ceil((secondaryResult.reset - Date.now()) / 1000));
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({
        success: false,
        error: "rate_limited",
        message: "Too many callbacks from this source",
        retryAfter,
      });
    }

    // Attach rate limit info for logging
    req.rateLimitInfo = {
      primary: { count: primaryResult.count, limit: max },
      secondary: { count: secondaryResult.count, limit: secondaryMax },
      identityHash,
    };

    next();
  };
}
module.exports = {
  RateLimitStore,
  InMemoryStore,
  RedisStore,
  createLimiter,
  limiter,
  getDefaultStore,
  isRedisReady,
  getRedisInitError,
  shutdownRedis,
  hashIdentity,
  createCallbackLimiter,
};
