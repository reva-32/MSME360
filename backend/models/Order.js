'use strict';

const mongoose = require('mongoose');

/**
 * Order model representing a customer order proposed from an email analysis.
 *
 * States: proposed → confirmed → fulfilled | cancelled
 *
 * Rules:
 *  - Every order belongs to one tenant (`userId`).
 *  - Products in an order reference Inventory records by SKU or name.
 *  - Stock deduction on confirmation is atomic per order; no double-deduct.
 *  - Cancellation restores stock for eligible (not yet fulfilled) orders.
 *  - History tracks status changes for audit.
 */
const OrderSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    // Human-readable order identifier (optional, can be generated from email).
    orderId: { type: String, trim: true, default: null, unique: true, sparse: true },

    // Status flow: proposed → confirmed → fulfilled | cancelled
    status: {
      type: String,
      enum: ['proposed', 'confirmed', 'fulfilled', 'cancelled'],
      default: 'proposed',
      index: true,
    },

    // Extracted line-items from the order email.
    // Each item ties to an Inventory SKU/product and a quantity requested.
    items: [
      {
        productName: { type: String, trim: true, required: true },
        sku: { type: String, trim: true, default: null },
        quantityRequested: { type: Number, min: 1, required: true },
        quantityFulfilled: {
          type: Number,
          min: 0,
          default: 0,
        },
        unit: { type: String, trim: true, default: 'pcs' },
        // Stored reference to the Inventory _id if resolved, for audit.
        inventoryId: { type: mongoose.Schema.Types.ObjectId, default: null },
      },
    ],

    // Totals computed from items at confirmation.
    totalItems: { type: Number, default: 0 },
    totalQuantity: { type: Number, default: 0 },

    // Address / fulfillment info filled in during confirmation.
    recipientName: { type: String, trim: true, default: null },
    recipientEmail: { type: String, trim: true, lowercase: true, default: null },
    shippingAddress: { type: String, trim: true, default: null },

    // Audit fields.
    history: [
      {
        action: { type: String, enum: ['proposed', 'confirmed', 'fulfilled', 'cancelled'], required: true },
        fromStatus: { type: String, default: null },
        toStatus: { type: String, required: true },
        changedBy: { type: String, trim: true },
        note: { type: String, trim: true },
        at: { type: Date, default: Date.now },
      },
    ],

    // Tracking.
    proposedAt: { type: Date, default: Date.now },
    confirmedAt: { type: Date, default: null },
    fulfilledAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Index for fast tenant-scoped queries.
OrderSchema.index({ userId: 1, status: 1 });
OrderSchema.index({ userId: 1, status: 'proposed' });

// Method: advance status with history logging.
OrderSchema.methods.advanceStatus = function (newStatus, changedBy, note) {
  const statuses = ['proposed', 'confirmed', 'fulfilled', 'cancelled'];
  if (!statuses.includes(newStatus)) {
    throw new Error(`Invalid status: ${newStatus}`);
  }
  const oldStatus = this.status;
  if (oldStatus === newStatus) return this;

  // Build history entry.
  const historyEntry = {
    action: newStatus,
    fromStatus: oldStatus,
    toStatus: newStatus,
    changedBy: changedBy || 'system',
    note: note || '',
    at: new Date(),
  };

  // Perform state-transition guards.
  const transition = { from: oldStatus, to: newStatus };
  if (transition.from === 'proposed' && transition.to === 'confirmed') {
    // Validate that all items have sufficient stock before confirming.
    // This is a guard; the actual atomic deduct happens in the route/service.
    const Inventory = mongoose.model('Inventory');
    for (const item of this.items) {
      if (item.inventoryId) {
        const inv = Inventory.findById(item.inventoryId);
        if (!inv || inv.availableStock < item.quantityRequested) {
          throw new Error(
            `Insufficient stock for ${item.productName} (SKU: ${item.sku}), requested ${item.quantityRequested}, available ${inv ? inv.availableStock : 0}`
          );
        }
      }
    }
  }

  if (transition.from === 'confirmed' && transition.to === 'fulfilled') {
    // Mark as fulfilled; no stock change here (already deducted on confirm).
  }

  if (transition.from === 'confirmed' && transition.to === 'cancelled') {
    // Restore reserved/deducted stock for each item that has an inventory ref.
    const Inventory = mongoose.model('Inventory');
    for (const item of this.items) {
      if (item.inventoryId) {
        Inventory.findByIdAndUpdate(item.inventoryId, {
          $inc: { availableStock: item.quantityRequested },
        });
      }
    }
  }

  // Update status and timestamps.
  this.status = newStatus;
  if (newStatus === 'confirmed') this.confirmedAt = new Date();
  if (newStatus === 'fulfilled') this.fulfilledAt = new Date();
  if (newStatus === 'cancelled') this.cancelledAt = new Date();

  // Push history entry.
  this.history.push(historyEntry);

  return this.save();
};

/** Static: create a proposed order from analyzed email line-items. */
OrderSchema.statics.createFromEmail = async function (userId, lineItems) {
  // lineItems: [{ productName, sku, quantityRequested, unit }]

  // Dynamically load Inventory model to avoid ordering dependencies.
  const Inventory = mongoose.model('Inventory');

  // Build order items, trying to resolve each to an Inventory record.
  const resolvedItems = [];
  for (const li of lineItems) {
    let inventoryId = null;
    // Try resolve by SKU first, then by name.
    let query = { userId, isActive: true };
    if (li.sku) {
      query.sku = li.sku;
    } else {
      query.name = new RegExp(`^${li.productName}$`, 'i');
    }
    const inv = Inventory.findOne(query);
    if (inv) inventoryId = inv._id;

    resolvedItems.push({
      productName: li.productName,
      sku: li.sku || null,
      quantityRequested: li.quantityRequested,
      unit: li.unit || 'pcs',
      inventoryId,
    });
  }

  const order = new this({
    userId,
    status: 'proposed',
    items: resolvedItems,
    totalItems: resolvedItems.length,
    totalQuantity: resolvedItems.reduce((sum, i) => sum + i.quantityRequested, 0),
  });

  return order.save();
};

/** Static: list orders for a tenant with optional status filter. */
OrderSchema.statics.listByTenant = async function (userId, status) {
  const filter = status ? { userId, status } : { userId };
  return this.find(filter).sort({ proposedAt: -1 });
};

module.exports = mongoose.model('Order', OrderSchema);