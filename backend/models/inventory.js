'use strict';

const mongoose = require('mongoose');

/**
 * Tenant-scoped inventory/product record.
 *
 * A single record holds product details and stock so the Gmail context layer
 * can answer product/availability questions without joining to a separate
 * catalogue collection. Every query MUST include `{ userId }`.
 */
const inventorySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    sku: {
      type: String,
      trim: true,
      default: null,
    },
    aliases: { type: [String], default: [] },
    brand: { type: String, trim: true, default: null },
    model: { type: String, trim: true, default: null },
    variant: { type: String, trim: true, default: null },
    // Hindsight: vendor reference
    vendorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
      required: false,
    },
    // Reorder level - when available stock falls below this, trigger purchase request
    reorderLevel: {
      type: Number,
      min: 0,
      default: null,
    },
    // Current available stock
    availableStock: {
      type: Number,
      min: 0,
      default: 0,
    },
    // Reserved stock (e.g. for pending orders)
    reservedStock: {
      type: Number,
      min: 0,
      default: 0,
    },
    // Price per unit
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    // Hindsight: stock level snapshot
    stockLevel: {
      type: Number,
      min: 0,
      default: 0,
    },
    // Hindsight: product category
    category: {
      type: String,
      trim: true,
      default: null,
    },
    // Hindsight: product description
    description: {
      type: String,
      trim: true,
      default: null,
    },
    // Hindsight: product unit
    unit: {
      type: String,
      trim: true,
      default: 'pcs',
    },
    // Hindsight: HSN/SAC code
    hsnCode: {
      type: String,
      trim: true,
      default: null,
    },
    // Hindsight: product status
    isActive: {
      type: Boolean,
      default: true,
    },
    // Hindsight: notes
    notes: {
      type: String,
      trim: true,
      default: null,
    },
  },
  { timestamps: true }
);

inventorySchema.index({ userId: 1, sku: 1 }, { sparse: true });
inventorySchema.index({ userId: 1, name: 1 });

module.exports = mongoose.model('Inventory', inventorySchema);