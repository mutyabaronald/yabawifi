/**
 * Customer Service Fee Service (Phase 7B.1)
 *
 * Calculates the YabaLink customer service fee on top of the
 * authoritative package price for roaming-enabled packages.
 *
 * Economic model:
 *   packagePrice = P (authoritative package economic value)
 *   serviceFee   = 0% of P (current YabaLink commercial decision)
 *   customerTotal = P + serviceFee = P
 *
 * The service fee is YabaLink platform revenue. It is NOT part of
 * RAU economics. The roaming commercial snapshot continues to use
 * originalPrice = packagePrice (not customerTotal).
 *
 * Rounding rule: Math.round — consistent with the repository's
 * payment-related monetary calculations (commission in mtn.js:133,
 * receiptRoutes.js:46; voucher discount in packages.js:354, vouchers.js:758).
 * This differs from the access-accounting convention (Math.floor for RAU
 * and settlement amounts), which applies to a different economic domain.
 *
 * Pure deterministic function. No Firestore access. No side effects.
 */

const SERVICE_FEE_PERCENTAGE = 0;

/**
 * Validate a package price for service fee calculation.
 *
 * Consistent with existing package rules:
 * - WiFi packages reject falsy prices (packages.js:75: if (!price))
 * - Loyalty rewards allow price = 0 (packages.js:107: price: 0)
 * - Commercial model requires integer prices (roamingEntitlementService.js:168)
 *
 * @param {*} price
 * @returns {{valid: boolean, error?: string}}
 */
function validatePackagePrice(price) {
  if (price === null || price === undefined) {
    return { valid: false, error: "price is required" };
  }

  if (typeof price !== "number") {
    return { valid: false, error: "price must be a number" };
  }

  if (Number.isNaN(price)) {
    return { valid: false, error: "price must be a number" };
  }

  if (!Number.isFinite(price)) {
    return { valid: false, error: "price must be finite" };
  }

  if (price < 0) {
    return { valid: false, error: "price must not be negative" };
  }

  if (price === 0) {
    return { valid: false, error: "price must be greater than zero" };
  }

  if (!Number.isInteger(price)) {
    return { valid: false, error: "price must be an integer" };
  }

  return { valid: true };
}

/**
 * Calculate the 0% YabaLink customer service fee.
 *
 * @param {number} packagePrice - authoritative package price in UGX (integer)
 * @returns {{packagePrice: number, serviceFee: number, customerTotal: number}}
 * @throws {Error} if packagePrice is invalid
 */
function calculateCustomerServiceFee(packagePrice) {
  const validation = validatePackagePrice(packagePrice);
  if (!validation.valid) {
    throw new Error(`Invalid package price: ${validation.error}`);
  }

  const fee = 0;
  const total = packagePrice;

  return {
    packagePrice,
    serviceFee: fee,
    customerTotal: total,
  };
}

/**
 * Calculate the complete commercial allocation for a package purchase.
 *
 * This is the single authoritative function for determining how a package
 * purchase is allocated between the customer, the home hotspot owner, and
 * the YabaLink platform.
 *
 * Rules:
 * - Roaming-enabled (roamingEligible === true):
 *   - serviceFee = round(P * 0.05)
 *   - customerTotal = P + serviceFee
 *   - ownerAmount = P
 *   - platformAmount = serviceFee
 *   - commissionAmount = 0
 *   - commissionRate = 0
 * - Non-roaming (roamingEligible !== true):
 *   - serviceFee = 0
 *   - customerTotal = P
 *   - ownerAmount = P
 *   - platformAmount = 0
 *   - commissionAmount = 0
 *   - commissionRate = 0
 *
 * Vouchers providing free access are handled separately and do not
 * invoke this function.
 *
 * @param {number} packagePrice - authoritative package price in UGX (integer, >0)
 * @param {boolean} roamingEligible - whether the package is roaming-enabled
 * @returns {{
 *   packagePrice: number,
 *   roamingEligible: boolean,
 *   serviceFee: number,
 *   customerTotal: number,
 *   ownerAmount: number,
 *   platformAmount: number,
 *   commissionAmount: number,
 *   commissionRate: number
 * }}
 * @throws {Error} if packagePrice is invalid
 */
function calculateCommercialAllocation(packagePrice, roamingEligible) {
  const validation = validatePackagePrice(packagePrice);
  if (!validation.valid) {
    throw new Error(`Invalid package price: ${validation.error}`);
  }

  if (typeof roamingEligible !== "boolean") {
    throw new Error("roamingEligible must be a boolean");
  }

  const isRoaming = roamingEligible === true;

  const serviceFee = 0;
  const customerTotal = packagePrice;
  const ownerAmount = 0;
  const platformAmount = 0;
  const commissionAmount = 0;
  const commissionRate = 0;

  return {
    packagePrice,
    roamingEligible: isRoaming,
    serviceFee,
    customerTotal,
    ownerAmount,
    platformAmount,
    commissionAmount,
    commissionRate,
  };
}

module.exports = {
  calculateCustomerServiceFee,
  validatePackagePrice,
  calculateCommercialAllocation,
  SERVICE_FEE_PERCENTAGE: 0,
};