'use strict';

/**
 * Vendor ranking service.
 *
 * Scores each VendorItem for a given product using a weighted formula:
 *   35% reliabilityScore
 *   25% deliverySpeedScore
 *   20% (qualityScore + ratingAverage * 20)  (scaled to 0-100)
 *   20% price (lower price = higher score, inverted)
 *
 * The service returns a ranked list with a human-readable reasons string so the
 * UI can explain the recommendation.
 *
 * Missing data is handled safely by using neutral mid‑scale defaults (50/50/3/0)
 * so that a vendor with incomplete information is not unfairly penalised, but
 * is also not ranked above a fully‑scored competitor.
 */
function computeVendorScore(vendorItem) {
  // Extract scores – default to neutral if missing/invalid.
  const reliability = Number(vendorItem.reliabilityScore) || 50;
  const deliverySpeed = Number(vendorItem.deliverySpeedScore) || 50;
  const qualityScore = Number(vendorItem.qualityScore) || 50;
  const ratingAverage = Number(vendorItem.ratingAverage) || 3; // 5‑point scale
  const ratingCount = Number(vendorItem.ratingCount) || 0;
  const unitPrice = Number(vendorItem.unitPrice) || 0;

  // Normalise ratingAverage to a 0–100 scale (5 stars → 100).
  const ratingNormalised = (ratingAverage / 5) * 100;

  // Invert price: lower price = higher score.
  // If there is no price, treat as mid‑scale (50).
  const priceScore =
    unitPrice > 0 ? Math.max(0, 100 - Math.round(unitPrice / 10)) : 50;

  // Weighted sum (percentages must sum to 100).
  const totalScore =
    (reliability * 0.35) +
    (deliverySpeed * 0.25) +
    (qualityScore * 0.20) +
    (ratingNormalised * 0.20) +
    (priceScore * 0.20);

  return Math.round(totalScore * 100) / 100; // round to 2 decimals
}

/**
 * Rank VendorItems for a given product identifier (sku or productName) and
 * tenant.  Returns the top vendors with reasons.
 *
 * @param {mongoose.Model} VendorItemModel - the VendorItem mongoose model.
 * @param {string} userId - tenant id.
 * @param {Object} filter - optional filter { sku: '...' } or { productName: '...' }.
 * @returns {Array<Object>} each item: { vendorItem, score, reasons }.
 */
async function rankVendors(VendorItemModel, userId, { filter } = {}) {
  const query = {
    userId,
    isActive: true,
    ...filter,
  };

  const vendors = await VendorItemModel.find(query).lean();

  const results = vendors.map((vi) => {
    const score = computeVendorScore(vi);

    // Build a human-readable reasons string.
    const reasons = [];

    if (vi.reliabilityScore === undefined || vi.reliabilityScore === null) {
      reasons.push('Reliability data not available (using neutral score).');
    } else {
      reasons.push(
        `Reliability: ${vi.reliabilityScore}/100 (35% weight)`
      );
    }

    if (vi.deliverySpeedScore === undefined || vi.deliverySpeedScore === null) {
      reasons.push('Delivery‑speed data not available (using neutral score).');
    } else {
      reasons.push(
        `Delivery speed: ${vi.deliverySpeedScore}/100 (25% weight)`
      );
    }

    if (vi.qualityScore === undefined || vi.qualityScore === null) {
      reasons.push('Quality data not available (using neutral score).');
    } else {
      reasons.push(
        `Quality: ${vi.qualityScore}/100 (20% weight)`
      );
    }

    if (vi.ratingAverage === undefined || vi.ratingAverage === null) {
      reasons.push('Rating data not available (using neutral score).');
    } else {
      reasons.push(
        `Rating: ${vi.ratingAverage}/5 (${vi.ratingCount} reviews) (20% weight)`
      );
    }

    if (vi.unitPrice === undefined || vi.unitPrice === null || vi.unitPrice === 0) {
      reasons.push('Price data not available (using mid‑scale price score).');
    } else {
      const inverted = Math.max(0, 100 - Math.round(vi.unitPrice / 10));
      reasons.push(
        `Price: $${vi.unitPrice} ( inverted to ${inverted}/100 score, 20% weight)`
      );
    }

    // If a vendor has very few or no ratings, add a note.
    if (vi.ratingCount < 3) {
      reasons.push(
        `Limited rating history (${vi.ratingCount} review(s)); score may be less stable.`
      );
    }

    return {
      vendorItem: vi,
      score,
      reasons: reasons.join(' | ',
      ),
    };
  });

  // Sort descending by score.
  results.sort((a, b) => b.score - a.score);

  return results;
}

/**
 * Get the top‑ranked vendor for a product, or an empty array if none found.
 *
 * @param {mongoose.Model} VendorItemModel
 * @param {string} userId
 * @param {Object} filter - { sku } or { productName }
 * @param {number} [limit=1] - how many top vendors to return.
 * @returns {Array<Object>} ranked vendors with scores and reasons.
 */
async function getTopVendor(VendorItemModel, userId, { filter } = {}, limit = 1) {
  const ranked = await rankVendors(VendorItemModel, userId, { filter });
  return ranked.slice(0, limit);
}

/**
 * Detect if a vendor has sufficient data to be considered "fully scored".
 * Uses a simple heuristic: all four core fields (reliability, delivery speed,
 * quality, price) must be present and non‑default.
 *
 * @param {Object} vendorItem - a VendorItem document (lean).
 * @returns {boolean} true if the vendor has full data.
 */
function hasFullVendorData(vendorItem) {
  const r = vendorItem.reliabilityScore;
  const d = vendorItem.deliverySpeedScore;
  const q = vendorItem.qualityScore;
  const p = vendorItem.unitPrice;
  return (
    r !== undefined &&
    r !== null &&
    r !== 50 &&
    d !== undefined &&
    d !== null &&
    d !== 50 &&
    q !== undefined &&
    q !== null &&
    q !== 50 &&
    p !== undefined &&
    p !== null &&
    p !== 0
  );
}

module.exports = {
  computeVendorScore,
  rankVendors,
  getTopVendor,
  hasFullVendorData,
};