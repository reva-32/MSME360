'use strict';

const mongoose = require('mongoose');

/**
 * StockMovement log model.
 *
 * Every time stock is adjusted (deduct, restore, adjustment) a record is created
 * for auditability. All queries MUST include `{ userId }` for tenant isolation.
 *
 * Movement types:
 *   - 'deduct': stock removed for order confirmation
 *   - 'restore': stock returned on order cancellation
 *   - 'adjust': manual stock correction (admin)
 */
const StockMovementSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    inventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
      required: true,
      index: true,
    },

    // What changed.
    quantityDelta: {
      type: Number,
      required: true, // can be positive (restore) or negative (deduct)
    },

    // Reference back to the order that caused this movement, if any.
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
    },

    // Reference to the supplier purchase request, when this movement records receipt.
    purchaseRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PurchaseRequest',
      default: null,
    },

    // Description for the action.
    description: { type: String, trim: true, default: '' },

    // Snapshot of stock before/after (for debugging).
    stockBefore: { type: Number, required: true },
    stockAfter: { type: Number, required: true },

    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// Index for per-tenant, per-inventory queries.
StockMovementSchema.index({ userId: 1, inventoryId: 1, createdAt: -1 });
StockMovementSchema.index({ userId: 1, orderId: 1 });

module.exports = mongoose.model('StockMovement', StockMovementSchema);