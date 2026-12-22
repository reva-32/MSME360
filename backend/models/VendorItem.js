'use strict';

const mongoose = require('mongoose');

/**
 * VendorItem model represents a vendor-specific product listing.
 *
 * Each VendorItem ties a product (by name/SKU) to a vendor (user or external
 * supplier), with price, availability and contact data.  A tenant may have many
 * VendorItems for the same product name/SKU – the ranking service picks the best
 * one based on reliability, speed, quality and price.
 *
 * Rules:
 *  - Every VendorItem belongs to one tenant (`userId`).
 *  - Product identification is via `sku` or `productName` (both optional; at least
 *    one should be supplied for searchability).
 *  - `isActive` controls whether the VendorItem is considered by the ranking
 *    service.
 *  - Rating and qualityScore are aggregated from received order feedback; they
 *    are optional and default to neutral values so that missing data is handled
 *    safely.
 */
const VendorItemSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    // Product identification – either a vendor SKU or a free-text product name.
    sku: { type: String, trim: true, default: null },
    productName: { type: String, trim: true, default: null },

    // Vendor contact / metadata.
    vendorName: { type: String, trim: true, default: null },
    vendorEmail: { type: String, trim: true, lowercase: true, default: null },
    vendorPhone: { type: String, trim: true, default: null },

    // Price and availability per vendor.
    unitPrice: { type: Number, min: 0, default: null },
    currency: { type: String, trim: true, uppercase: true, default: 'INR' },
    // Availability as reported by the vendor (0 = out of stock, 100 = fully available).
    vendorAvailability: { type: Number, min: 0, max: 100, default: 100 },

    // Ranking / quality fields – populated by the ranking service or manual review.
    reliabilityScore: {
      type: Number,
      min: 0,
      max: 100,
      default: 50, // neutral default – missing data does not break ranking.
    },
    deliverySpeedScore: {
      type: Number,
      min: 0,
      max: 100,
      default: 50, // neutral default.
    },
    qualityScore: {
      type: Number,
      min: 0,
      max: 100,
      default: 50, // neutral default.
    },
    ratingAverage: {
      type: Number,
      min: 0,
      max: 5,
      default: 3, // 5‑point scale default.
    },
    ratingCount: { type: Number, min: 0, default: 0 },

    // Operational flags.
    isActive: { type: Boolean, default: true },

    // Optional reference back to the Inventory record that this vendor usually
    // supplies (for write‑through sync).
    linkedInventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
      default: null,
    },
  },
  { timestamps: true }
);

// Compound index so a tenant cannot have duplicate SKU+name combos from the same
// vendor, but can have many different vendors for the same product.
VendorItemSchema.index({ userId: 1, sku: 1, vendorName: 1 }, { unique: true, sparse: true });
VendorItemSchema.index({ userId: 1, productName: 1, vendorName: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('VendorItem', VendorItemSchema);