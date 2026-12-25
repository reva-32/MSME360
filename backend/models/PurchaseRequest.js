'use strict';

const mongoose = require('mongoose');

/**
 * PurchaseRequest model represents a request to order more stock from a vendor.
 *
 * Rules:
 *  - Every request belongs to one tenant (`userId`).
 *  - Only one open (non‑cancelled, non‑fulfilled) request per (userId, vendorItemId)
 *    should exist at a time – the route enforces this, but the schema includes a
 *    `status` field to track lifecycle.
 *  - When status is `approved`, the associated vendor's goods‑received process
 *    increases inventory exactly once.
 *  - History tracks status changes for audit.
 */
const PurchaseRequestSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    // The VendorItem that this request is for.
    vendorItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'VendorItem',
      required: false,
      default: null,
      index: true,
    },

    // Customer order that caused this replenishment request, when applicable.
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null, index: true },

    // The Inventory record that will receive the stock once approved/received.
    inventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
      required: true,
      index: true,
    },

    // Quantity requested – usually matches the delta needed to reach
    // reorderLevel from current availableStock.
    quantityRequested: {
      type: Number,
      min: 1,
      required: true,
    },

    // Status flow: proposed → approved → received | cancelled.
    status: {
      type: String,
      enum: ['proposed', 'approved', 'received', 'cancelled'],
      default: 'proposed',
      index: true,
    },

    // Reason / note for the request (e.g. "stock below reorderLevel").
    reason: { type: String, trim: true, default: '' },

    // Approval tracking.
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },

    supplierTracking: {
      carrier: { type: String, trim: true, default: null },
      trackingNumber: { type: String, trim: true, default: null },
      trackingUrl: { type: String, trim: true, default: null },
      status: { type: String, enum: ['not_shipped', 'label_created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'exception'], default: 'not_shipped' },
      estimatedDelivery: { type: Date, default: null },
      updatedAt: { type: Date, default: null },
      events: [{
        status: { type: String, required: true },
        note: { type: String, trim: true, default: '' },
        at: { type: Date, default: Date.now },
      }],
    },

    // Audit history.
    history: [
      {
        action: {
          type: String,
          enum: ['proposed', 'approved', 'received', 'cancelled'],
          required: true,
        },
        fromStatus: { type: String, default: null },
        toStatus: { type: String, default: null },
        changedBy: { type: String, trim: true },
        note: { type: String, trim: true },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

// Ensure a tenant has at most one open request per vendorItemId.
// We enforce this in the route logic, but also add a partial index helper:
PurchaseRequestSchema.index({
  userId: 1,
  vendorItemId: 1,
  status: 1,
}, { unique: true, partialFilterExpression: { status: { $in: ['proposed', 'approved'] }, vendorItemId: { $type: 'objectId' } } });

// Method: advance status with history logging.
PurchaseRequestSchema.methods.advanceStatus = function (newStatus, changedBy, note) {
  const statuses = ['proposed', 'approved', 'received', 'cancelled'];
  if (!statuses.includes(newStatus)) {
    throw new Error(`Invalid status: ${newStatus}`);
  }
  const oldStatus = this.status;
  if (oldStatus === newStatus) return this;
  const allowed = { proposed: ['approved', 'cancelled'], approved: ['received', 'cancelled'] };
  if (!allowed[oldStatus]?.includes(newStatus)) {
    throw new Error(`Invalid purchase request transition: ${oldStatus} → ${newStatus}`);
  }

  const historyEntry = {
    action: newStatus,
    fromStatus: oldStatus,
    toStatus: newStatus,
    changedBy: changedBy || 'system',
    note: note || '',
    at: new Date(),
  };

  this.status = newStatus;
  if (newStatus === 'approved') this.approvedBy = mongoose.Types.ObjectId.isValid(changedBy) ? changedBy : null;
  if (newStatus === 'approved') this.approvedAt = new Date();
  if (newStatus === 'received') this.receivedAt = new Date();
  if (newStatus === 'cancelled') this.cancelledAt = new Date();

  this.history.push(historyEntry);

  return this.save();
};

/** Static: list requests for a tenant with optional status filter. */
PurchaseRequestSchema.statics.listByTenant = async function (userId, status) {
  const filter = status ? { userId, status } : { userId };
  return this.find(filter).sort({ createdAt: -1 });
};

/** Static: find one open request per vendorItem (proposed or approved). */
PurchaseRequestSchema.statics.findOneOpenPerVendorItem = async function (
  userId,
  vendorItemId
) {
  return this.findOne({
    userId,
    vendorItemId,
    status: { $in: ['proposed', 'approved'] },
  });
};

module.exports = mongoose.model('PurchaseRequest', PurchaseRequestSchema);