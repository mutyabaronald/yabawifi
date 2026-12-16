"use strict";
/**
 * Phase 1D.3T — Distributed rate limiting middleware.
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
const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PRODUCTION = NODE_ENV === "production";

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

function getDefaultStore() {
  if (defaultStore) return defaultStore;

  const redisUrl = process.env.REDIS_URL;
  if (IS_PRODUCTION) {
    if (!redisUrl) {
      redisInitError = new Error("REDIS_URL not configured in production");
      throw redisInitError;
    }
    try {
      const Redis = require("ioredis");
      redisClient = new Redis(redisUrl, {
        connectTimeout: 5000,
        commandTimeout: 5000,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
      redisClient.on("error", (err) => {
        redisReady = false;
        console.error("[RateLimit] Redis error:", err.message);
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
      redisClient.connect().catch((err) => {
        redisReady = false;
        redisInitError = err;
        console.error("[RateLimit] Redis connect failed:", err.message);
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

    // Resolve default store lazily (allows Redis to be initialized after module load).
    if (!storeRef) {
      try {
        storeRef = getDefaultStore();
      } catch (e) {
        err = e;
      }
    }

    // Production fail-closed: Redis unavailable → 503.
    if (IS_PRODUCTION && (!storeRef || err)) {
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
      if (IS_PRODUCTION) {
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
};
