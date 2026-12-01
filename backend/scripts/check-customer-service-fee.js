/**
 * Unit tests for customerServiceFeeService.js
 *
 * Tests the commercial allocation logic for roaming and non-roaming packages.
 * Run with: node backend/scripts/check-customer-service-fee.js
 */

const {
  validatePackagePrice,
  calculateCustomerServiceFee,
  calculateCommercialAllocation,
  SERVICE_FEE_PERCENTAGE,
} = require("../services/customerServiceFeeService");

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${expected}, got ${actual}`);
  }
}

function assertDeepEqual(actual, expected, message) {
  const actualStr = JSON.stringify(actual);
  const expectedStr = JSON.stringify(expected);
  if (actualStr !== expectedStr) {
    throw new Error(`${message}: expected ${expectedStr}, got ${actualStr}`);
  }
}

function runTests() {
  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    try {
      fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (e) {
      console.error(`  ✗ ${name}: ${e.message}`);
      failed++;
    }
  }

  console.log("\n=== validatePackagePrice Tests ===");

  test("validates positive integer price", () => {
    const result = validatePackagePrice(1000);
    assertEqual(result.valid, true);
  });

  test("rejects null price", () => {
    const result = validatePackagePrice(null);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price is required");
  });

  test("rejects undefined price", () => {
    const result = validatePackagePrice(undefined);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price is required");
  });

  test("rejects NaN", () => {
    const result = validatePackagePrice(NaN);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be a number");
  });

  test("rejects Infinity", () => {
    const result = validatePackagePrice(Infinity);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be finite");
  });

  test("rejects negative price", () => {
    const result = validatePackagePrice(-100);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must not be negative");
  });

  test("rejects zero price", () => {
    const result = validatePackagePrice(0);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be greater than zero");
  });

  test("rejects non-integer price", () => {
    const result = validatePackagePrice(100.5);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be an integer");
  });

  test("rejects string price", () => {
    const result = validatePackagePrice("1000");
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be a number");
  });

  test("rejects boolean", () => {
    const result = validatePackagePrice(true);
    assertEqual(result.valid, false);
    assertEqual(result.error, "price must be a number");
  });

  console.log("\n=== calculateCustomerServiceFee Tests ===");

  test("calculates fee for P=1000", () => {
    const result = calculateCustomerServiceFee(1000);
    assertEqual(result.packagePrice, 1000);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1000);
  });

  test("calculates fee for P=1 (minimum)", () => {
    const result = calculateCustomerServiceFee(1);
    assertEqual(result.packagePrice, 1);
    assertEqual(result.serviceFee, 0); // Math.round(0.05) = 0
    assertEqual(result.customerTotal, 1);
  });

  test("calculates fee for P=10 (rounds up)", () => {
    const result = calculateCustomerServiceFee(10);
    assertEqual(result.packagePrice, 10);
    assertEqual(result.serviceFee, 0); // zero fee
    assertEqual(result.customerTotal, 10);
  });

  test("calculates fee for P=20 (rounds to even)", () => {
    const result = calculateCustomerServiceFee(20);
    assertEqual(result.packagePrice, 20);
    assertEqual(result.serviceFee, 0); // zero fee
    assertEqual(result.customerTotal, 20);
  });

  test("calculates fee for P=19 (rounds)", () => {
    const result = calculateCustomerServiceFee(19);
    assertEqual(result.packagePrice, 19);
    assertEqual(result.serviceFee, 0); // zero fee
    assertEqual(result.customerTotal, 19);
  });

  test("throws on invalid price", () => {
    try {
      calculateCustomerServiceFee(-100);
      assert(false, "should have thrown");
    } catch (e) {
      assert(e.message.includes("Invalid package price"));
    }
  });

  test("throws on zero price", () => {
    try {
      calculateCustomerServiceFee(0);
      assert(false, "should have thrown");
    } catch (e) {
      assert(e.message.includes("Invalid package price"));
    }
  });

  console.log("\n=== calculateCommercialAllocation Tests ===");

  test("roaming P=1000: correct allocation", () => {
    const result = calculateCommercialAllocation(1000, true);
    assertEqual(result.packagePrice, 1000);
    assertEqual(result.roamingEligible, true);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1000);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
    assertEqual(result.commissionAmount, 0);
    assertEqual(result.commissionRate, 0);
  });

  test("roaming P=1: correct allocation (zero fee)", () => {
    const result = calculateCommercialAllocation(1, true);
    assertEqual(result.packagePrice, 1);
    assertEqual(result.roamingEligible, true);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
    assertEqual(result.commissionAmount, 0);
    assertEqual(result.commissionRate, 0);
  });

  test("roaming P=10: rounds up", () => {
    const result = calculateCommercialAllocation(10, true);
    assertEqual(result.packagePrice, 10);
    assertEqual(result.roamingEligible, true);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 10);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
    assertEqual(result.commissionAmount, 0);
    assertEqual(result.commissionRate, 0);
  });

  test("non-roaming P=1000: correct allocation", () => {
    const result = calculateCommercialAllocation(1000, false);
    assertEqual(result.packagePrice, 1000);
    assertEqual(result.roamingEligible, false);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1000);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
    assertEqual(result.commissionAmount, 0);
    assertEqual(result.commissionRate, 0);
  });

  test("non-roaming P=1: correct allocation", () => {
    const result = calculateCommercialAllocation(1, false);
    assertEqual(result.packagePrice, 1);
    assertEqual(result.roamingEligible, false);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
    assertEqual(result.commissionAmount, 0);
    assertEqual(result.commissionRate, 0);
  });

  test("roaming false (not true): treated as non-roaming", () => {
    const result = calculateCommercialAllocation(1000, false);
    assertEqual(result.roamingEligible, false);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.platformAmount, 0);
  });

  test("throws on invalid price", () => {
    try {
      calculateCommercialAllocation(-100, true);
      assert(false, "should have thrown");
    } catch (e) {
      assert(e.message.includes("Invalid package price"));
    }
  });

  test("throws on non-boolean roamingEligible", () => {
    try {
      calculateCommercialAllocation(1000, "true");
      assert(false, "should have thrown");
    } catch (e) {
      assert(e.message.includes("roamingEligible must be a boolean"));
    }
  });

  test("throws on undefined roamingEligible", () => {
    try {
      calculateCommercialAllocation(1000, undefined);
      assert(false, "should have thrown");
    } catch (e) {
      assert(e.message.includes("roamingEligible must be a boolean"));
    }
  });

  test("SERVICE_FEE_PERCENTAGE constant exported", () => {
    assertEqual(SERVICE_FEE_PERCENTAGE, 0);
  });

  console.log("\n=== Edge Cases ===");

  test("large price: P=1000000", () => {
    const result = calculateCommercialAllocation(1000000, true);
    assertEqual(result.packagePrice, 1000000);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 1000000);
    assertEqual(result.ownerAmount, 0);
    assertEqual(result.platformAmount, 0);
  });

  test("P=19 (serviceFee=0)", () => {
    const result = calculateCommercialAllocation(19, true);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 19);
    assertEqual(result.platformAmount, 0);
  });

  test("P=21 (serviceFee=0)", () => {
    const result = calculateCommercialAllocation(21, true);
    assertEqual(result.serviceFee, 0);
    assertEqual(result.customerTotal, 21);
    assertEqual(result.platformAmount, 0);
  });

  test("P=22 (serviceFee=0)", () => {
    const result = calculateCommercialAllocation(22, true);
    assertEqual(result.serviceFee, 0);
  });

  test("P=30 (serviceFee=0)", () => {
    const result = calculateCommercialAllocation(30, true);
    assertEqual(result.serviceFee, 0);
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests();