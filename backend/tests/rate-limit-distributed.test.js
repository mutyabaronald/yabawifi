"use strict";
/**
 * Phase 1D.3T — Distributed rate limiting tests.
 *
 * Tests the Redis-backed rate limiter with an injected mock Redis client,
 * plus the in-memory fallback for development/test.
 * No real Redis server is required.
 */

const assert = require("assert");
const express = require("express");
const { test, describe, report } = require("./helpers/test-runner");

// ------------------------------------------------------------------
// Mock Redis client (minimal ioredis-compatible interface)
// ------------------------------------------------------------------

function createMockRedis(opts = {}) {
  const data = new Map();
  const expires = new Map();
  const pexpireCalls = [];
  const redis = {
    data, expires, pexpireCalls,
    connected: false,
    shouldFail: opts.shouldFail || false,
    onHandlers: {},
    on(event, handler) { redis.onHandlers[event] = handler; return redis; },
    async connect() {
      if (redis.shouldFail) throw new Error("mock redis connect failed");
      redis.connected = true;
      const h = redis.onHandlers["connect"];
      if (h) h();
    },
    async quit() {
      redis.connected = false;
      return "OK";
    },
    multi() {
      const ops = [];
      return {
        incr(key) { ops.push(["incr", key]); return this; },
        expire(key, ttl) { ops.push(["expire", key, ttl]); return this; },
        async exec() {
          const results = [];
          for (const [cmd, ...args] of ops) {
            if (cmd === "incr") {
              const key = args[0];
              const now = Date.now();
              const expiry = expires.get(key);
              let val = data.get(key);
              if (val === undefined || now > expiry) {
                val = 1;
                data.set(key, 1);
              } else {
                val += 1;
                data.set(key, val);
              }
              results.push([null, val]);
            } else if (cmd === "expire") {
              const key = args[0];
              const ttl = args[1];
              expires.set(key, Date.now() + ttl * 1000);
              results.push([null, 1]);
            }
          }
          ops.length = 0;
          return results;
        },
      };
    },
    async incr(key) {
      const now = Date.now();
      const expiry = expires.get(key);
      let val = data.get(key);
      if (val === undefined || now > expiry) {
        val = 1;
        data.set(key, 1);
      } else {
        val += 1;
        data.set(key, val);
      }
      return val;
    },
    async expire(key, ttl) {
      expires.set(key, Date.now() + ttl * 1000);
      return 1;
    },
    async script(subcommand, ...args) {
      if (subcommand === "LOAD") {
        return "mock-script-sha";
      }
      throw new Error(`Unknown script subcommand: ${subcommand}`);
    },
    async evalsha(sha, numKeys, ...keysAndArgs) {
      // Simulate Lua script: INCR then PEXPIRE only if current == 1
      const key = keysAndArgs[0];
      const windowMs = Number(keysAndArgs[1]);
      const now = Date.now();
      const expiry = expires.get(key);
      let val = data.get(key);
      if (val === undefined || now > expiry) {
        val = 1;
        data.set(key, 1);
        pexpireCalls.push({ key, windowMs });
        expires.set(key, now + windowMs);
      } else {
        val += 1;
        data.set(key, val);
      }
      return val;
    },
  };
  return redis;
}

// ------------------------------------------------------------------
// Helper: single-server app for sequential requests (stable req.ip)
// ------------------------------------------------------------------

function createSequentialTestApp(handler, mw) {
  const app = express();
  app.use(express.json());
  app.use("/test", mw, handler);
  return app;
}

async function sequentialRequests(app, pathsAndMethods) {
  // Start one server, make all requests, then close.
  return new Promise((resolve) => {
    const server = app.listen(0, async () => {
      const port = server.address().port;
      const results = [];
      for (const { path, method = "GET", body } of pathsAndMethods) {
        const opts = { method };
        if (body) {
          opts.body = JSON.stringify(body);
          opts.headers = { "Content-Type": "application/json" };
        }
        const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        results.push({ status: res.status, headers: res.headers, json });
      }
      server.close(() => resolve(results));
    });
  });
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

async function main() {
  await describe("In-memory rate limiter (dev/test)", async () => {
    await test("allows requests under limit", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "im-under", max: 3, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      const results = await sequentialRequests(app, [
        { path: "/test" }, { path: "/test" }, { path: "/test" },
      ]);
      assert.strictEqual(results[0].status, 200);
      assert.strictEqual(results[1].status, 200);
      assert.strictEqual(results[2].status, 200);
    });

    await test("blocks requests over limit", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "im-over", max: 2, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      const results = await sequentialRequests(app, [
        { path: "/test" }, { path: "/test" }, { path: "/test" },
      ]);
      assert.strictEqual(results[0].status, 200);
      assert.strictEqual(results[1].status, 200);
      assert.strictEqual(results[2].status, 429);
    });

    await test("returns 429 with Retry-After header", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "im-retry", max: 1, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      await sequentialRequests(app, [{ path: "/test" }]);
      const results = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(results[0].status, 429);
      assert.ok(results[0].headers.get("Retry-After"));
      const retryAfter = parseInt(results[0].headers.get("Retry-After"));
      assert.ok(retryAfter >= 1);
      assert.ok(retryAfter <= 60);
    });

    await test("resets counter after window expires", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "im-reset", max: 1, windowMs: 100, store }), (req, res) => res.json({ ok: true }));
      const r1 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r1[0].status, 200);
      const r2 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r2[0].status, 429);
      await new Promise((r) => setTimeout(r, 150));
      const r3 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r3[0].status, 200);
    });

    await test("different scopes have independent counters", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/a", createLimiter({ scope: "scope-a", max: 1, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      app.get("/b", createLimiter({ scope: "scope-b", max: 1, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      const r1 = await sequentialRequests(app, [{ path: "/a" }]);
      assert.strictEqual(r1[0].status, 200);
      const r2 = await sequentialRequests(app, [{ path: "/a" }]);
      assert.strictEqual(r2[0].status, 429);
      const r3 = await sequentialRequests(app, [{ path: "/b" }]);
      assert.strictEqual(r3[0].status, 200);
    });
  });

  await describe("Identity-based rate limiting", async () => {
    await test("different authenticated identities have separate counters", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      // Middleware sets different identities per request path
      app.use((req, res, next) => {
        if (req.url.includes("/a")) req.staff = { staffId: "staff-A" };
        if (req.url.includes("/b")) req.staff = { staffId: "staff-B" };
        next();
      });
      app.post("/a", createLimiter({ scope: "id-test", max: 2, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      app.post("/b", createLimiter({ scope: "id-test", max: 2, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      // Staff A: 2 requests OK, 3rd blocked
      const a1 = await sequentialRequests(app, [{ path: "/a", method: "POST" }]);
      assert.strictEqual(a1[0].status, 200);
      const a2 = await sequentialRequests(app, [{ path: "/a", method: "POST" }]);
      assert.strictEqual(a2[0].status, 200);
      const a3 = await sequentialRequests(app, [{ path: "/a", method: "POST" }]);
      assert.strictEqual(a3[0].status, 429);
      // Staff B: still allowed (different identity, same scope)
      const b1 = await sequentialRequests(app, [{ path: "/b", method: "POST" }]);
      assert.strictEqual(b1[0].status, 200);
    });

    await test("unauthenticated requests share 'anon' counter", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "anon-test", max: 2, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      const r1 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r1[0].status, 200);
      const r2 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r2[0].status, 200);
      const r3 = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(r3[0].status, 429);
    });
  });

  await describe("Mock Redis store (simulating distributed Redis)", async () => {
    await test("Redis store increments counters atomically", async () => {
      const { RedisStore } = require("../middleware/rateLimit");
      const redis = createMockRedis();
      const store = new RedisStore(redis);
      const r1 = await store.increment("test-key", 60000);
      assert.strictEqual(r1.count, 1);
      const r2 = await store.increment("test-key", 60000);
      assert.strictEqual(r2.count, 2);
    });

    await test("Redis store expires keys after window", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      const r1 = await store.increment("expire-test", 100);
      assert.strictEqual(r1.count, 1);
      const r2 = await store.increment("expire-test", 100);
      assert.strictEqual(r2.count, 2);
      // Simulate window expiry by clearing the mock's data for this key
      redis.data.delete("expire-test");
      redis.expires.delete("expire-test");
      const r3 = await store.increment("expire-test", 100);
      assert.strictEqual(r3.count, 1);
    });

    await test("two simulated instances share the same Redis store", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store1 = new RedisStore(redis);
      const store2 = new RedisStore(redis);
      const r1 = await store1.increment("shared-key", 60000);
      assert.strictEqual(r1.count, 1);
      const r2 = await store2.increment("shared-key", 60000);
      assert.strictEqual(r2.count, 2);
      const r3 = await store1.increment("shared-key", 60000);
      assert.strictEqual(r3.count, 3);
    });

    await test("first increment creates counter with PEXPIRE expiry", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      const r1 = await store.increment("pexpire-test", 60000);
      assert.strictEqual(r1.count, 1);
      assert.strictEqual(redis.pexpireCalls.length, 1);
      assert.strictEqual(redis.pexpireCalls[0].key, "pexpire-test");
      assert.strictEqual(redis.pexpireCalls[0].windowMs, 60000);
    });

    await test("subsequent increments do not reset original PEXPIRE expiry", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      const r1 = await store.increment("no-reset", 60000);
      assert.strictEqual(r1.count, 1);
      const r2 = await store.increment("no-reset", 60000);
      assert.strictEqual(r2.count, 2);
      // PEXPIRE should only be called once (on first creation)
      assert.strictEqual(redis.pexpireCalls.length, 1);
    });

    await test("Lua script NOSCRIPT eviction reloads and retries", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      // Simulate NOSCRIPT error on first evalsha, then succeed on reload
      const originalEvalsha = redis.evalsha.bind(redis);
      let callCount = 0;
      redis.evalsha = async function(sha, numKeys, ...keysAndArgs) {
        callCount++;
        if (callCount === 1) {
          const err = new Error("NOSCRIPT: no matching script");
          err.message = "NOSCRIPT: no matching script";
          throw err;
        }
        return originalEvalsha(sha, numKeys, ...keysAndArgs);
      };
      const r = await store.increment("noscript-test", 60000);
      assert.strictEqual(r.count, 1);
      assert.strictEqual(callCount, 2);
    });

    await test("concurrent increments produce correct combined count", async () => {
      const redis = createMockRedis();
      const { RedisStore } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      // Simulate concurrent increments by calling increment multiple times
      // without awaiting between them. Since the mock Redis is single-threaded,
      // this tests that the Lua script logic handles the counter correctly.
      const promises = [];
      for (let i = 0; i < 10; i++) {
        promises.push(store.increment("concurrent-key", 60000));
      }
      const results = await Promise.all(promises);
      const counts = results.map(r => r.count).sort((a, b) => a - b);
      // Counts should be 1 through 10 in some order
      assert.strictEqual(counts[0], 1);
      assert.strictEqual(counts[9], 10);
      // Total increment count should be 10
      const final = await store.increment("concurrent-key", 60000);
      assert.strictEqual(final.count, 11);
    });

    await test("middleware with Redis store enforces limits", async () => {
      const redis = createMockRedis();
      const { RedisStore, createLimiter } = require("../middleware/rateLimit");
      const store = new RedisStore(redis);
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "redis-mw", max: 2, windowMs: 60000, store }), (req, res) => res.json({ ok: true }));
      const results = await sequentialRequests(app, [{ path: "/test" }, { path: "/test" }, { path: "/test" }]);
      assert.strictEqual(results[0].status, 200);
      assert.strictEqual(results[1].status, 200);
      assert.strictEqual(results[2].status, 429);
    });
  });

  await describe("Production fail-closed behaviour", async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origRedisUrl = process.env.REDIS_URL;

    function clearModRateLimit() {
      delete require.cache[require.resolve("../middleware/rateLimit")];
    }

    await test("production without REDIS_URL: createLimiter throws", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.REDIS_URL;
      clearModRateLimit();
      const { createLimiter, getRedisInitError } = require("../middleware/rateLimit");
      assert.throws(() => {
        createLimiter({ scope: "prod-test", max: 100, windowMs: 60000 });
      }, /REDIS_URL not configured/);
      const err = getRedisInitError();
      assert.ok(err);
      assert.strictEqual(err.message, "REDIS_URL not configured in production");
      // Restore
      process.env.NODE_ENV = origNodeEnv;
      if (origRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = origRedisUrl;
      clearModRateLimit();
    });

    await test("production with failing Redis store: middleware returns 503", async () => {
      process.env.NODE_ENV = "production";
      // Set REDIS_URL so getDefaultStore doesn't throw at module load
      process.env.REDIS_URL = "redis://localhost:6379";
      clearModRateLimit();
      const { createLimiter } = require("../middleware/rateLimit");
      // Pass a store that simulates Redis connection failure
      const failingStore = {
        async increment() { throw new Error("Redis connection lost"); },
      };
      const mw = createLimiter({ scope: "prod-fail", max: 100, windowMs: 60000, store: failingStore });
      const app = express();
      app.use(express.json());
      app.get("/protected", mw, (req, res) => res.json({ ok: true }));
      const results = await sequentialRequests(app, [{ path: "/protected" }]);
      assert.strictEqual(results[0].status, 503);
      assert.strictEqual(results[0].json.error, "service_unavailable");
      // Restore
      process.env.NODE_ENV = origNodeEnv;
      if (origRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = origRedisUrl;
      clearModRateLimit();
    });

    await test("development does not fail closed without Redis", async () => {
      process.env.NODE_ENV = "development";
      delete process.env.REDIS_URL;
      clearModRateLimit();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/test", createLimiter({ scope: "dev-test", max: 5, windowMs: 60000 }), (req, res) => res.json({ ok: true }));
      const results = await sequentialRequests(app, [{ path: "/test" }]);
      assert.strictEqual(results[0].status, 200);
      assert.strictEqual(results[0].json.ok, true);
      // Restore
      process.env.NODE_ENV = origNodeEnv;
      if (origRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = origRedisUrl;
      clearModRateLimit();
    });
  });

  await describe("Caller-supplied identity cannot bypass limits", async () => {
    await test("rate limit key uses authenticated identity, not request body", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { createLimiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        req.staff = { staffId: "staff-A" };
        next();
      });
      app.post("/test", createLimiter({ scope: "anti-spoof", max: 1, windowMs: 60000, store }), (req, res) => {
        res.json({ ok: true, authenticatedAs: req.staff.staffId });
      });
      const r1 = await sequentialRequests(app, [{ path: "/test", method: "POST", body: { actorId: "staff-B" } }]);
      assert.strictEqual(r1[0].status, 200);
      const r2 = await sequentialRequests(app, [{ path: "/test", method: "POST", body: { actorId: "staff-B" } }]);
      assert.strictEqual(r2[0].status, 429);
    });
  });

  await describe("Endpoint-specific limits", async () => {
    await test("SMS enqueue strict limit (10/min)", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { limiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.staff = { staffId: "sms-tester", role: "superadmin" }; next(); });
      app.post("/sms", limiter("sms-enqueue", 10, 60000), (req, res) => res.json({ ok: true }));
      for (let i = 0; i < 10; i++) {
        const r = await sequentialRequests(app, [{ path: "/sms", method: "POST", body: { recipients: ["+256700000001"], message: "test" } }]);
        assert.strictEqual(r[0].status, 200, `SMS ${i + 1} should pass`);
      }
      const r11 = await sequentialRequests(app, [{ path: "/sms", method: "POST", body: { recipients: ["+256700000001"], message: "test" } }]);
      assert.strictEqual(r11[0].status, 429);
    });

    await test("Broadcast creation moderate limit (20/min)", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { limiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { req.staff = { staffId: "bc-tester", role: "superadmin" }; next(); });
      app.post("/broadcasts", limiter("broadcast-create", 20, 60000), (req, res) => res.json({ ok: true }));
      for (let i = 0; i < 20; i++) {
        const r = await sequentialRequests(app, [{ path: "/broadcasts", method: "POST", body: { title: "t", body: "b", scope: "system" } }]);
        assert.strictEqual(r[0].status, 200, `Broadcast ${i + 1} should pass`);
      }
      const r21 = await sequentialRequests(app, [{ path: "/broadcasts", method: "POST", body: { title: "t", body: "b", scope: "system" } }]);
      assert.strictEqual(r21[0].status, 429);
    });

    await test("Notification list generous limit (60/min)", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { limiter } = require("../middleware/rateLimit");
      const app = express();
      app.use((req, res, next) => { req.customer = { userPhone: "+256700000001" }; next(); });
      app.get("/notifications", limiter("notification-list", 60, 60000), (req, res) => res.json({ ok: true }));
      for (let i = 0; i < 60; i++) {
        const r = await sequentialRequests(app, [{ path: "/notifications" }]);
        assert.strictEqual(r[0].status, 200, `Notification list ${i + 1} should pass`);
      }
    });

    await test("Mark-all-read strict limit (10/min)", async () => {
      const { InMemoryStore } = require("../middleware/rateLimit");
      const store = new InMemoryStore();
      const { limiter } = require("../middleware/rateLimit");
      const app = express();
      app.use((req, res, next) => { req.customer = { userPhone: "+256700000002" }; next(); });
      app.patch("/read-all", limiter("mark-all-read", 10, 60000), (req, res) => res.json({ ok: true }));
      for (let i = 0; i < 10; i++) {
        const r = await sequentialRequests(app, [{ path: "/read-all", method: "PATCH" }]);
        assert.strictEqual(r[0].status, 200, `Mark-all-read ${i + 1} should pass`);
      }
      const r11 = await sequentialRequests(app, [{ path: "/read-all", method: "PATCH" }]);
      assert.strictEqual(r11[0].status, 429);
    });
  });

  await describe("Existing owner-rate-limit compatibility", async () => {
    await test("legacy limiter() factory works with Express 5 async middleware", async () => {
      const { limiter } = require("../middleware/rateLimit");
      const app = express();
      app.use(express.json());
      app.get("/r", limiter("legacy-read", 2, 1000), (req, res) => res.json({ ok: true }));
      const r1 = await sequentialRequests(app, [{ path: "/r" }]);
      assert.strictEqual(r1[0].status, 200);
      const r2 = await sequentialRequests(app, [{ path: "/r" }]);
      assert.strictEqual(r2[0].status, 200);
      const r3 = await sequentialRequests(app, [{ path: "/r" }]);
      assert.strictEqual(r3[0].status, 429);
    });
  });

  report();
}

main().catch((e) => { console.error(e); process.exit(1); });
