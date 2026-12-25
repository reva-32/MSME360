'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { authMiddleware: protect } = require('../middleware/auth');
const Order = require('../models/Order');
const Inventory = require('../models/inventory');
const StockMovement = require('../models/StockMovement');
const PurchaseRequest = require('../models/PurchaseRequest');
const VendorItem = require('../models/VendorItem');
const { rankVendors } = require('../services/vendorRanking');
const { calculateOrderRequirements, calculateProcurementQuantity } = require('../services/orderWorkflow');

const router = express.Router();

// Helper: send JSON error response.
function sendError(res, code, message, details = {}) {
  return res.status(code).json({
    success: false,
    code,
    message,
    ...details,
  });
}

// GET /api/orders?status=proposed
router.get('/', protect, async (req, res) => {
  try {
    const status = req.query.status;
    const orders = await Order.listByTenant(req.userId, status);
    return res.status(200).json({
      success: true,
      count: orders.length,
      data: orders,
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to list orders.', { error: err.message });
  }
});

// POST /api/orders - create a proposed order from analyzed email line-items
// Body: { lineItems: [{ productName, sku, quantityRequested, unit }] }
router.post('/', protect, async (req, res) => {
  try {
    const { lineItems } = req.body;
    if (!lineItems || !Array.isArray(lineItems) || lineItems.length === 0) {
      return sendError(res, 400, 'lineItems array is required.', {});
    }

    const order = await Order.createFromEmail(req.userId, lineItems);
    return res.status(201).json({
      success: true,
      data: order,
      message: 'Proposed order created. Use /confirm to confirm and deduct stock.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to create order.', { error: err.message });
  }
});

// PATCH /api/orders/:id - edit a proposed order (resolve product matches, adjust quantities)
// Body: { items: [{ productName, sku, quantityRequested, unit, inventoryId }] , note?: string }
// Only proposed orders may be edited.
router.patch('/:id', protect, async (req, res) => {
  try {
    const { id } = req.params;
    const { items, note } = req.body;

    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    if (order.status !== 'proposed') {
      return sendError(res, 409, `Cannot edit order in "${order.status}" status. Only "proposed" orders may be edited.`);
    }

    // If new items are provided, validate and resolve every inventory link
    // within this tenant before saving the proposal.
    if (items !== undefined) {
      if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
        return sendError(res, 400, 'items must contain between 1 and 100 order lines.');
      }
      const resolvedItems = [];
      for (const item of items) {
        const productName = typeof item.productName === 'string' ? item.productName.trim() : '';
        const quantityRequested = Number(item.quantityRequested);
        if (!productName || !Number.isInteger(quantityRequested) || quantityRequested < 1) {
          return sendError(res, 400, 'Each order line needs a product name and positive integer quantity.');
        }

        let inventory = null;
        if (item.inventoryId) {
          if (!mongoose.isValidObjectId(item.inventoryId)) {
            return sendError(res, 400, `Invalid inventory reference for ${productName}.`);
          }
          inventory = await Inventory.findOne({
            _id: item.inventoryId, userId: req.userId, isActive: { $ne: false },
          });
          if (!inventory) {
            return sendError(res, 400, `Selected inventory item for ${productName} is unavailable in this workspace.`);
          }
        } else {
          const filter = { userId: req.userId, isActive: { $ne: false } };
          if (item.sku) filter.sku = String(item.sku).trim();
          else filter.$or = [{ name: productName }, { aliases: productName }];
          inventory = await Inventory.findOne(filter);
        }

        resolvedItems.push({
          productName,
          sku: item.sku || inventory?.sku || null,
          quantityRequested,
          unit: item.unit || inventory?.unit || 'pcs',
          inventoryId: inventory?._id || null,
          availableStockAtProposal: inventory ? Number(inventory.availableStock || 0) : null,
          stockStatus: !inventory ? 'unmatched'
            : Number(inventory.availableStock || 0) >= quantityRequested ? 'available' : 'shortage',
        });
      }
      order.items = resolvedItems;
      order.totalItems = resolvedItems.length;
      order.totalQuantity = resolvedItems.reduce((sum, item) => sum + item.quantityRequested, 0);
    }

    // Preserve note if provided.
    if (note) order.note = note;

    const updated = await order.save();
    return res.status(200).json({
      success: true,
      data: updated,
      message: 'Order updated. Re-confirm to apply stock changes.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to update order.', { error: err.message });
  }
});

// POST /api/orders/:id/confirm - confirm order and deduct stock exactly once.
router.post('/:id/confirm', protect, async (req, res) => {
  let session;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 400, 'Invalid order ID.');
    session = await mongoose.startSession();
    let confirmedOrder;

    await session.withTransaction(async () => {
      const order = await Order.findOne({ _id: req.params.id, userId: req.userId }).session(session);
      if (!order) {
        const error = new Error('Order not found.');
        error.statusCode = 404;
        throw error;
      }
      if (order.status !== 'proposed') {
        const error = new Error(`Cannot confirm order in "${order.status}" status. Only proposed orders may be confirmed.`);
        error.statusCode = 409;
        throw error;
      }

      const { requirements, unresolved } = calculateOrderRequirements(order.items);
      if (unresolved.length) {
        const error = new Error('Some order products are not matched to inventory. Review and match every item before approval.');
        error.statusCode = 409;
        error.details = { unresolved };
        throw error;
      }

      for (const item of requirements) {
        const updated = await Inventory.findOneAndUpdate(
          {
            _id: item.inventoryId,
            userId: req.userId,
            isActive: { $ne: false },
            availableStock: { $gte: item.quantityRequested },
          },
          { $inc: { availableStock: -item.quantityRequested } },
          { session, new: true }
        );

        if (!updated) {
          const current = await Inventory.findOne({
            _id: item.inventoryId, userId: req.userId,
          }).session(session).lean();
          const error = new Error(current
            ? `Insufficient stock for ${item.productName}. Requested ${item.quantityRequested}, available ${current.availableStock || 0}.`
            : `Inventory record not found for ${item.productName}.`);
          error.statusCode = 409;
          error.details = {
            inventoryId: item.inventoryId,
            requested: item.quantityRequested,
            available: current ? Number(current.availableStock || 0) : 0,
          };
          throw error;
        }

        await Inventory.updateOne({ _id: item.inventoryId, userId: req.userId }, { $set: { stockLevel: updated.availableStock } }, { session });

        await StockMovement.create([{
          userId: req.userId,
          inventoryId: item.inventoryId,
          quantityDelta: -item.quantityRequested,
          orderId: order._id,
          description: `Order #${order._id} approved; deducted ${item.quantityRequested} for ${item.productName}`,
          stockBefore: updated.availableStock + item.quantityRequested,
          stockAfter: updated.availableStock,
        }], { session });
      }

      order.status = 'confirmed';
      order.confirmedAt = new Date();
      order.history.push({
        action: 'confirmed',
        fromStatus: 'proposed',
        toStatus: 'confirmed',
        changedBy: req.userEmail || String(req.userId),
        note: 'Owner-approved order; inventory deducted in transaction.',
        at: new Date(),
      });
      await order.save({ session });
      confirmedOrder = order;
    });

    return res.status(200).json({
      success: true,
      data: confirmedOrder,
      message: 'Order approved. Inventory has been deducted.',
    });
  } catch (err) {
    const status = err.statusCode || (err.message && /transaction|replica set|mongos/i.test(err.message) ? 503 : 500);
    return sendError(res, status, status === 503
      ? 'Safe stock confirmation requires MongoDB transaction support. No stock changes were committed.'
      : (err.message || 'Failed to confirm order.'), err.details ? { details: err.details } : {});
  } finally {
    if (session) await session.endSession();
  }
});

//// POST /api/orders/:id/fulfill - mark order as fulfilled
router.post('/:id/fulfill', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    if (order.status !== 'confirmed') {
      return sendError(res, 409, `Cannot fulfill order in "${order.status}" status. Only "confirmed" orders may be fulfilled.`);
    }

    await order.advanceStatus('fulfilled', req.userEmail || String(req.userId), 'Order fulfilled.');

    return res.status(200).json({
      success: true,
      data: order,
      message: 'Order fulfilled.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to fulfill order.', { error: err.message });
  }
});

const TRACKING_STATUSES = new Set(['not_shipped', 'label_created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'exception']);

function normalizeTrackingInput(body = {}) {
  const tracking = {};
  for (const key of ['carrier', 'trackingNumber']) {
    if (body[key] !== undefined) {
      const value = String(body[key] || '').trim();
      if (value.length > 120) throw new Error(`${key} must be 120 characters or fewer.`);
      tracking[key] = value || null;
    }
  }
  if (body.trackingUrl !== undefined) {
    const value = String(body.trackingUrl || '').trim();
    if (value) {
      let parsed;
      try { parsed = new URL(value); } catch (_) { throw new Error('Tracking URL must be a valid HTTP(S) URL.'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Tracking URL must use HTTP or HTTPS.');
    }
    tracking.trackingUrl = value || null;
  }
  if (body.estimatedDelivery !== undefined) {
    const date = body.estimatedDelivery ? new Date(body.estimatedDelivery) : null;
    if (date && Number.isNaN(date.getTime())) throw new Error('estimatedDelivery must be a valid date.');
    tracking.estimatedDelivery = date;
  }
  if (body.status !== undefined) {
    if (!TRACKING_STATUSES.has(body.status)) throw new Error('Unsupported shipment status.');
    tracking.status = body.status;
  }
  return tracking;
}

async function updateTrackingRecord(Model, id, tenantId, field, body, changedBy) {
  const tracking = normalizeTrackingInput(body);
  const record = await Model.findOne({ _id: id, userId: tenantId });
  if (!record) return { missing: true };
  const current = record[field] || {};
  const currentValue = current && typeof current.toObject === 'function' ? current.toObject() : (current || {});
  const nextStatus = tracking.status || currentValue.status || 'not_shipped';
  const statusChanged = nextStatus !== (currentValue.status || 'not_shipped');
  record[field] = { ...currentValue, ...tracking, updatedAt: new Date(), events: currentValue.events || [] };
  if (statusChanged || body.note) {
    record[field].events.push({
      status: nextStatus,
      note: String(body.note || (statusChanged ? `Shipment status updated by ${changedBy || 'owner'}.` : '')).slice(0, 500),
      at: new Date(),
    });
  }
  await record.save();
  return { record };
}

// PATCH /api/orders/:id/shipment - owner-maintained customer tracking details.
router.patch('/:id/shipment', protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 400, 'Invalid order ID.');
    const result = await updateTrackingRecord(Order, req.params.id, req.userId, 'shipmentTracking', req.body, req.userEmail);
    if (result.missing) return sendError(res, 404, 'Order not found.');
    return res.json({ success: true, data: result.record.shipmentTracking });
  } catch (err) {
    return sendError(res, 400, err.message || 'Could not update shipment tracking.');
  }
});

// PATCH /api/orders/purchase-requests/:id/shipment - supplier tracking details.
router.patch('/purchase-requests/:id/shipment', protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 400, 'Invalid purchase request ID.');
    const result = await updateTrackingRecord(PurchaseRequest, req.params.id, req.userId, 'supplierTracking', req.body, req.userEmail);
    if (result.missing) return sendError(res, 404, 'Purchase request not found.');
    return res.json({ success: true, data: result.record.supplierTracking });
  } catch (err) {
    return sendError(res, 400, err.message || 'Could not update supplier tracking.');
  }
});

// POST /api/orders/:id/cancel - cancel an order and restore stock exactly once.
router.post('/:id/cancel', protect, async (req, res) => {
  let session;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 400, 'Invalid order ID.');
    session = await mongoose.startSession();
    let cancelledOrder;

    await session.withTransaction(async () => {
      const order = await Order.findOne({ _id: req.params.id, userId: req.userId }).session(session);
      if (!order) {
        const error = new Error('Order not found.');
        error.statusCode = 404;
        throw error;
      }
      if (!['proposed', 'confirmed'].includes(order.status)) {
        const error = new Error(`Cannot cancel an order in "${order.status}" status.`);
        error.statusCode = 409;
        throw error;
      }

      if (order.status === 'confirmed') {
        const { requirements, unresolved } = calculateOrderRequirements(order.items);
        if (unresolved.length) {
          const error = new Error('Cannot safely restore stock because one or more order items are no longer linked to inventory.');
          error.statusCode = 409;
          error.details = { unresolved };
          throw error;
        }

        for (const item of requirements) {
          const updated = await Inventory.findOneAndUpdate(
            { _id: item.inventoryId, userId: req.userId, isActive: { $ne: false } },
            { $inc: { availableStock: item.quantityRequested } },
            { session, new: true }
          );
          if (!updated) {
            const error = new Error(`Inventory record not found for ${item.productName}; cancellation was not applied.`);
            error.statusCode = 409;
            throw error;
          }
          await Inventory.updateOne({ _id: item.inventoryId, userId: req.userId }, { $set: { stockLevel: updated.availableStock } }, { session });
          await StockMovement.create([{
            userId: req.userId,
            inventoryId: item.inventoryId,
            orderId: order._id,
            quantityDelta: item.quantityRequested,
            description: `Order #${order._id} cancelled; restored ${item.quantityRequested} for ${item.productName}`,
            stockBefore: updated.availableStock - item.quantityRequested,
            stockAfter: updated.availableStock,
          }], { session });
        }
      }

      const previousStatus = order.status;
      order.status = 'cancelled';
      order.cancelledAt = new Date();
      order.history.push({
        action: 'cancelled',
        fromStatus: previousStatus,
        toStatus: 'cancelled',
        changedBy: req.userEmail || String(req.userId),
        note: 'Order cancelled by owner.',
        at: new Date(),
      });
      await order.save({ session });
      cancelledOrder = order;
    });

    return res.status(200).json({
      success: true,
      data: cancelledOrder,
      message: 'Order cancelled. Any deducted stock was restored.',
    });
  } catch (err) {
    const status = err.statusCode || (err.message && /transaction|replica set|mongos/i.test(err.message) ? 503 : 500);
    return sendError(res, status, status === 503
      ? 'Safe order cancellation requires MongoDB transaction support. No stock changes were committed.'
      : (err.message || 'Failed to cancel order.'), err.details ? { details: err.details } : {});
  } finally {
    if (session) await session.endSession();
  }
});

// -------------------------------------------------------
// PURCHASE REQUEST ROUTES (Phase 6)
// -------------------------------------------------------

// GET /api/orders/:id/purchase-requests - list purchase requests for an order
router.get('/:id/purchase-requests', protect, async (req, res) => {
  try {
    const { id } = req.params;
    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    const requests = await PurchaseRequest.listByTenant(req.userId);
    return res.status(200).json({
      success: true,
      data: requests,
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to list purchase requests.', { error: err.message });
  }
});

// POST /api/orders/:id/generate-purchase-request - generate a purchase request when stock reaches reorder level
// Body (optional): { quantityOverride?: number }
// Logic: for each low-stock item in the order, find the best vendor via ranking,
// create a PurchaseRequest in 'proposed' status. Only one open request per vendorItem.
router.post('/:id/generate-purchase-request', protect, async (req, res) => {
  try {
    const { id } = req.params;
    const { quantityOverride } = req.body;

    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    if (order.status !== 'proposed' && order.status !== 'confirmed') {
      return sendError(res, 409, `Cannot generate purchase request in "${order.status}" status.`);
    }

    // Aggregate duplicate order lines before planning replenishment.
    const orderPlan = calculateOrderRequirements(order.items);
    const lowStockItems = [];
    const unresolvedItems = [...orderPlan.unresolved];
    for (const item of orderPlan.requirements) {
      const inv = await Inventory.findOne({ _id: item.inventoryId, userId: req.userId, isActive: { $ne: false } });
      if (!inv) {
        unresolvedItems.push({ productName: item.productName, sku: item.sku || null });
        continue;
      }
      const requested = calculateProcurementQuantity({
        availableStock: inv.availableStock,
        quantityRequested: order.status === 'confirmed' ? 0 : item.quantityRequested,
        reorderLevel: inv.reorderLevel != null ? inv.reorderLevel : inv.lowStockThreshold,
        quantityOverride,
      });
      if (requested > 0) {
        lowStockItems.push({
          inventoryId: item.inventoryId,
          productName: item.productName,
          sku: item.sku,
          requested,
        });
      }
    }

    if (lowStockItems.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        unresolvedItems,
        message: unresolvedItems.length
          ? 'No replenishment was generated. Match the unresolved products to inventory first.'
          : 'No replenishment is required for this order.',
      });
    }

    // For each low-stock item, find the best vendor and create a PurchaseRequest.
    const createdRequests = [];
    const vendorGaps = [];
    for (const li of lowStockItems) {
      // Find VendorItems for this product (by SKU or name).
      const VendorItemModel = mongoose.model('VendorItem');
      const filter = li.sku ? { sku: li.sku, userId: req.userId, isActive: true }
        : { productName: li.productName, userId: req.userId, isActive: true };
      const vendors = await VendorItemModel.find(filter).lean();

      if (vendors.length === 0) {
        // No supplier mapping exists yet. Report the gap without creating
        // a vendor-less request that could not be approved or fulfilled.
        vendorGaps.push({ productName: li.productName, sku: li.sku || null, inventoryId: li.inventoryId, quantityNeeded: li.requested });
        continue;
      }

      const existingRequest = await PurchaseRequest.findOne({
        userId: req.userId, inventoryId: li.inventoryId,
        vendorItemId: { $in: vendors.map((vendor) => vendor._id) },
        status: { $in: ['proposed', 'approved'] },
      });
      if (existingRequest) {
        createdRequests.push({ purchaseRequest: existingRequest, note: 'An open request already exists for this inventory item.' });
        continue;
      }

      // Rank vendors using the scoring service.
      const ranked = await rankVendors(VendorItemModel, req.userId, { filter });
      if (ranked.length === 0) {
        const pr = new PurchaseRequest({
          userId: req.userId,
          orderId: order._id,
          vendorItemId: vendors[0]._id,
          inventoryId: li.inventoryId,
          quantityRequested: li.requested,
          reason: 'Auto-generated purchase request – vendor ranking unavailable.',
        });
        await pr.save();
        createdRequests.push({ vendorItem: vendors[0], purchaseRequest: pr, note: 'Vendor ranked but no score returned' });
        continue;
      }

      // Take the top vendor.
      const top = ranked[0];
      const pr = new PurchaseRequest({
        userId: req.userId,
        orderId: order._id,
        vendorItemId: top.vendorItem._id,
        inventoryId: li.inventoryId,
        quantityRequested: li.requested,
        reason: `Auto-generated purchase request – top vendor ranked (score: ${top.score}). Reasons: ${top.reasons.substring(0, 120)}...`,
      });
      await pr.save();
      createdRequests.push({ vendorItem: top.vendorItem, purchaseRequest: pr, note: 'Vendor ranked and selected' });
    }

    return res.status(201).json({
      success: true,
      data: createdRequests,
      vendorGaps,
      unresolvedItems,
      message: 'Purchase requests generated for order shortages and reorder requirements.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to generate purchase request.', { error: err.message });
  }
});

// GET /api/purchase-requests - list all purchase requests for the tenant
router.get('/purchase-requests', protect, async (req, res) => {
  try {
    const requests = await PurchaseRequest.listByTenant(req.userId);
    return res.status(200).json({
      success: true,
      data: requests,
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to list purchase requests.', { error: err.message });
  }
});

// POST /api/purchase-requests/:id/approve - approve a purchase request
router.post('/purchase-requests/:id/approve', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const pr = await PurchaseRequest.findOne({ _id: id, userId: req.userId });
    if (!pr) return sendError(res, 404, 'Purchase request not found.');

    if (pr.status !== 'proposed') {
      return sendError(res, 409, `Cannot approve purchase request in "${pr.status}" status.`);
    }

    // Ensure only one open request per vendorItem is approved – if another is
    // already approved, reject the new one or abort.
    const existing = await PurchaseRequest.findOneOpenPerVendorItem(
      pr.userId,
      pr.vendorItemId
    );
    if (existing && existing._id.toString() !== id && existing.status === 'approved') {
      return sendError(res, 409, 'Another purchase request for the same vendor item is already approved.');
    }

    // Advance status.
    await pr.advanceStatus('approved', req.userId, 'Purchase request approved by owner.');

    return res.status(200).json({
      success: true,
      data: pr,
      message: 'Purchase request approved.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to approve purchase request.', { error: err.message });
  }
});

// POST /api/purchase-requests/:id/reject - reject a purchase request
router.post('/purchase-requests/:id/reject', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const pr = await PurchaseRequest.findOne({ _id: id, userId: req.userId });
    if (!pr) return sendError(res, 404, 'Purchase request not found.');

    if (pr.status !== 'proposed') {
      return sendError(res, 409, `Cannot reject purchase request in "${pr.status}" status.`);
    }
    await pr.advanceStatus('cancelled', req.userEmail || String(req.userId), 'Purchase request rejected by owner.');

    return res.status(200).json({
      success: true,
      data: pr,
      message: 'Purchase request rejected.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to reject purchase request.', { error: err.message });
  }
});

// POST /api/purchase-requests/:id/receive - receive goods exactly once.
router.post('/purchase-requests/:id/receive', protect, async (req, res) => {
  let session;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 400, 'Invalid purchase request ID.');
    session = await mongoose.startSession();
    let result;

    await session.withTransaction(async () => {
      const pr = await PurchaseRequest.findOne({
        _id: req.params.id, userId: req.userId,
      }).session(session);
      if (!pr) {
        const error = new Error('Purchase request not found.');
        error.statusCode = 404;
        throw error;
      }
      if (pr.status !== 'approved' || pr.receivedAt) {
        const error = new Error(`Cannot receive goods for purchase request in "${pr.status}" status.`);
        error.statusCode = 409;
        throw error;
      }

      const updatedInv = await Inventory.findOneAndUpdate(
        { _id: pr.inventoryId, userId: req.userId, isActive: { $ne: false } },
        { $inc: { availableStock: pr.quantityRequested, stockLevel: pr.quantityRequested } },
        { session, new: true }
      );
      if (!updatedInv) {
        const error = new Error('The linked inventory item no longer exists.');
        error.statusCode = 409;
        throw error;
      }

      await Inventory.updateOne({ _id: pr.inventoryId, userId: req.userId }, { $set: { stockLevel: updatedInv.availableStock } }, { session });

      // Refresh the originating proposed order's stock snapshot so the
      // owner can approve it after the replenishment arrives.
      if (pr.orderId) {
        const linkedOrder = await Order.findOne({
          _id: pr.orderId, userId: req.userId,
        }).session(session);
        if (linkedOrder && linkedOrder.status === 'proposed') {
          for (const item of linkedOrder.items) {
            if (String(item.inventoryId || '') === String(pr.inventoryId)) {
              item.availableStockAtProposal = updatedInv.availableStock;
              item.stockStatus = updatedInv.availableStock >= item.quantityRequested ? 'available' : 'shortage';
            }
          }
          await linkedOrder.save({ session });
        }
      }

      const now = new Date();
      pr.status = 'received';
      pr.receivedAt = now;
      pr.history.push({
        action: 'received',
        fromStatus: 'approved',
        toStatus: 'received',
        changedBy: req.userEmail || String(req.userId),
        note: 'Goods received and inventory updated.',
        at: now,
      });
      await pr.save({ session });

      await StockMovement.create([{
        userId: req.userId,
        inventoryId: pr.inventoryId,
        purchaseRequestId: pr._id,
        orderId: pr.orderId || null,
        quantityDelta: pr.quantityRequested,
        description: `Purchase request #${pr._id} received – increased stock by ${pr.quantityRequested} for ${updatedInv.name}`,
        stockBefore: updatedInv.availableStock - pr.quantityRequested,
        stockAfter: updatedInv.availableStock,
      }], { session });

      result = { purchaseRequest: pr, inventory: updatedInv };
    });

    return res.status(200).json({
      success: true,
      data: result,
      message: 'Goods received. Inventory updated exactly once.',
    });
  } catch (err) {
    const status = err.statusCode || (err.message && /transaction|replica set|mongos/i.test(err.message) ? 503 : 500);
    return sendError(res, status, status === 503
      ? 'Safe goods receipt requires MongoDB transaction support. No stock changes were committed.'
      : (err.message || 'Failed to receive goods.'));
  } finally {
    if (session) await session.endSession();
  }
});
module.exports = router;