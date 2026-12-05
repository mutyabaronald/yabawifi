"use strict";
const assert = require("assert");
const { test, describe, report } = require("./helpers/test-runner");
const { getProductionSecret } = require("../services/passwordService");

const ENV = "TEST_SUPERADMIN_SECRET";
const DEV = "dev-super-secret";

function withEnv(value, fn) {
  const old = process.env[ENV];
  const oldNode = process.env.NODE_ENV;
  try {
    if (value === undefined) delete process.env[ENV]; else process.env[ENV] = value;
    return fn();
  } finally {
    if (old === undefined) delete process.env[ENV]; else process.env[ENV] = old;
    process.env.NODE_ENV = oldNode;
  }
}

async function main() {
  await describe("getProductionSecret", async () => {
    await test("production missing throws", async () => {
      process.env.NODE_ENV = "production";
      assert.throws(() => withEnv(undefined, () => getProductionSecret(ENV, DEV, "Test")), /must be configured/);
    });
    await test("production empty throws", async () => {
      process.env.NODE_ENV = "production";
      assert.throws(() => withEnv("", () => getProductionSecret(ENV, DEV, "Test")), /must be configured/);
    });
    await test("production dev fallback throws", async () => {
      process.env.NODE_ENV = "production";
      assert.throws(() => withEnv(DEV, () => getProductionSecret(ENV, DEV, "Test")), /must be configured/);
    });
    await test("production valid returns value", async () => {
      process.env.NODE_ENV = "production";
      const v = withEnv("fake-test-secret", () => getProductionSecret(ENV, DEV, "Test"));
      assert.strictEqual(v, "fake-test-secret");
    });
    await test("development missing returns fallback", async () => {
      process.env.NODE_ENV = "development";
      const v = withEnv(undefined, () => getProductionSecret(ENV, DEV, "Test"));
      assert.strictEqual(v, DEV);
    });
  });
  report();
}
main().catch((e) => { console.error(e); process.exit(1); });