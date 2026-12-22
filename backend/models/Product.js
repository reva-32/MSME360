'use strict';

const mongoose = require('mongoose');

/**
 * Optional tenant-scoped product catalogue record. Inventory records hold
 * stock; this catalogue can hold additional product details. Every query MUST
 * include `{ userId }`.
 */
const ProductSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    sku: { type: String, trim: true, default: null },
    name: { type: String, trim: true, required: true },
    description: { type: String, trim: true, default: null },
    category: { type: String, trim: true, default: null },
    unit: { type: String, trim: true, default: 'pcs' },
    unitPrice: { type: Number, min: 0, default: null },
    currency: { type: String, trim: true, uppercase: true, default: 'INR' },
    hsnCode: { type: String, trim: true, default: null },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ProductSchema.index({ userId: 1, sku: 1 });
ProductSchema.index({ userId: 1, name: 1 });

module.exports = mongoose.model('Product', ProductSchema);
