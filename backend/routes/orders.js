'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { authMiddleware: protect } = require('../middleware/auth');
const Order = require('../models/Order');
const Inventory = require('../models/inventory');
const StockMovement = require('../models/StockMovement');
const PurchaseRequest = require('../models/PurchaseRequest');
const VendorItem = require('../models/VendorItem');
const { rankVendors, getTopVendor, hasFullVendorData } = require('../services/vendorRanking');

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

    // If new items provided, replace the item list.
    if (items && Array.isArray(items)) {
      const resolvedItems = [];
      for (const item of items) {
        let inventoryId = item.inventoryId;
        // If inventoryId is not supplied, try resolve by SKU or name.
        if (!inventoryId) {
          const Inv = mongoose.model('Inventory');
          let query = { userId: req.userId, isActive: true };
          if (item.sku) query.sku = item.sku;
          else query.name = new RegExp(`^${item.productName}$`, 'i');
          const inv = await Inv.findOne(query);
          if (inv) inventoryId = inv._id;
        }
        resolvedItems.push({
          productName: item.productName,
          sku: item.sku || null,
          quantityRequested: item.quantityRequested,
          unit: item.unit || 'pcs',
          inventoryId,
        });
      }
      order.items = resolvedItems;
      order.totalItems = resolvedItems.length;
      order.totalQuantity = resolvedItems.reduce((sum, i) => sum + i.quantityRequested, 0);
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

// POST /api/orders/:id/confirm - confirm order and atomically deduct stock
router.post('/:id/confirm', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    if (order.status !== 'proposed') {
      return sendError(res, 409, `Cannot confirm order in "${order.status}" status. Only "proposed" orders may be confirmed.`);
    }

    // Try transaction first; fall back to best-effort if unsupported.
    let transactionSupported = true;
    let session;
    try {
      session = await Order.mongoose.startSession();
      session.startTransaction();
      // Run stock validation inside the transaction.
      for (const item of order.items) {
        if (!item.inventoryId) continue;
        const Inv = mongoose.model('Inventory');
        const inv = await Inv.findOne({ _id: item.inventoryId, userId: req.userId }).session(session);
        if (!inv) {
          throw new Error(`Inventory record not found for SKU: ${item.sku}`);
        }
        if (inv.availableStock < item.quantityRequested) {
          throw new Error(
            `Insufficient stock for ${item.productName} (SKU: ${item.sku}), requested ${item.quantityRequested}, available ${inv.availableStock}`
          );
        }
      }

      // Atomically deduct stock and create StockMovement logs.
      for (const item of order.items) {
        if (!item.inventoryId) continue;
        const Inv = mongoose.model('Inventory');
        await Inventory.findOneAndUpdate({ _id: item.inventoryId, userId: req.userId },
          { $inc: { availableStock: -item.quantityRequested } },
          { session, new: true }
        );
        const newStock = await Inventory.findOne({ _id: item.inventoryId, userId: req.userId }).session(session);
        await StockMovement.create({
          userId: req.userId,
          inventoryId: item.inventoryId,
          quantityDelta: -item.quantityRequested,
          orderId: order._id,
          description: `Order #${order._id} confirmed - deducted ${item.quantityRequested} ${item.unit || 'pcs'} for ${item.productName}`,
          stockBefore: newStock.availableStock + item.quantityRequested,
          stockAfter: newStock.availableStock,
        });
      }

      // Advance order status to confirmed.
      await order.advanceStatus('confirmed', req.userEmail || String(req.userId), 'Order confirmed and stock deducted.');

      await session.commitTransaction();
      session.endSession();

      return res.status(200).json({
        success: true,
        data: order,
        message: 'Order confirmed. Stock deducted. Use /fulfill to mark as fulfilled.',
      });
    } catch (txErr) {
      // Transaction failed or unsupported – run best-effort fallback.
      if (session) {
        try { await session.abortTransaction(); } catch (_) {}
        try { session.endSession(); } catch (_) {}
        transactionSupported = false;
      }
      if (txErr && txErr.message && txErr.message.includes('startSession')) {
        transactionSupported = false;
      }
    }

    // Best-effort fallback (no full transaction).
    if (!transactionSupported) {
      // Validate stock per item.
      for (const item of order.items) {
        if (!item.inventoryId) continue;
        const Inv = mongoose.model('Inventory');
        const inv = await Inv.findOne({ _id: item.inventoryId, userId: req.userId });
        if (!inv || inv.availableStock < item.quantityRequested) {
          return sendError(res, 400, 'Stock validation failed.', {
            errors: [`Insufficient stock for ${item.productName} (SKU: ${item.sku})`],
          });
        }
      }
      // Deduct stock per item and log.
      for (const item of order.items) {
        if (!item.inventoryId) continue;
        const Inv = mongoose.model('Inventory');
        await Inventory.findOneAndUpdate({ _id: item.inventoryId, userId: req.userId }, {
          $inc: { availableStock: -item.quantityRequested },
        });
        const newStock = await Inventory.findOne({ _id: item.inventoryId, userId: req.userId });
        await StockMovement.create({
          userId: req.userId,
          inventoryId: item.inventoryId,
          quantityDelta: -item.quantityRequested,
          orderId: order._id,
          description: `Order #${order._id} confirmed - deducted ${item.quantityRequested} pcs for ${item.productName}`,
          stockBefore: item.quantityRequested,
          stockAfter: newStock.availableStock,
        });
      }
      await order.advanceStatus('confirmed', req.userEmail || String(req.userId), 'Order confirmed (best-effort).');
      return res.status(200).json({
        success: true,
        data: order,
        message: 'Order confirmed (best-effort). Stock deducted.',
      });
    }
  } catch (err) {
    return sendError(res, 500, 'Failed to confirm order.', { error: err.message });
  }
});

// POST /api/orders/:id/fulfill - mark order as fulfilled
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

// POST /api/orders/:id/cancel - cancel an eligible order and restore stock
router.post('/:id/cancel', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findOne({ _id: id, userId: req.userId });
    if (!order) return sendError(res, 404, 'Order not found.');

    if (order.status === 'fulfilled') {
      return sendError(res, 409, `Cannot cancel a fulfilled order.`);
    }

    // For proposed orders, just cancel without stock restoration (nothing deducted yet).
    // For confirmed orders, restore stock for items that have inventory references.
    if (order.status === 'confirmed') {
      for (const item of order.items) {
        if (!item.inventoryId) continue;
        Inventory.findOneAndUpdate({ _id: item.inventoryId, userId: req.userId }, {
          $inc: { availableStock: item.quantityRequested },
        });
        const newStock = await Inventory.findOne({ _id: item.inventoryId, userId: req.userId });
        await StockMovement.create({
          userId: req.userId,
          inventoryId: item.inventoryId,
          quantityDelta: item.quantityRequested,
          orderId: order._id,
          description: `Order #${order._id} cancelled - restored ${item.quantityRequested} ${item.unit || 'pcs'} for ${item.productName}`,
          stockBefore: newStock.availableStock - item.quantityRequested,
          stockAfter: newStock.availableStock,
        });
      }
    }

    await order.advanceStatus('cancelled', req.userEmail || String(req.userId), 'Order cancelled.');

    return res.status(200).json({
      success: true,
      data: order,
      message: 'Order cancelled. Stock restored for eligible items.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to cancel order.', { error: err.message });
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

    // Collect items that are below their reorderLevel.
    const lowStockItems = [];
    for (const item of order.items) {
      if (!item.inventoryId) continue;
      const Inv = mongoose.model('Inventory');
      const inv = await Inv.findOne({ _id: item.inventoryId, userId: req.userId });
      if (!inv) continue;
      const currentStock = inv.availableStock;
      const reorderLvl = inv.reorderLevel != null ? inv.reorderLevel : inv.lowStockThreshold;
      if (reorderLvl == null) continue; // no reorder trigger defined
      if (currentStock <= reorderLvl) {
        // Compute how many to order to get above reorderLevel (or quantityOverride).
        const requested = quantityOverride != null ? Math.max(1, quantityOverride) : Math.max(1, reorderLvl - currentStock + 1);
        lowStockItems.push({ inventoryId: item.inventoryId, productName: item.productName, sku: item.sku, requested });
      }
    }

    if (lowStockItems.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        message: 'No items are below reorder level.',
      });
    }

    // For each low-stock item, find the best vendor and create a PurchaseRequest.
    const createdRequests = [];
    for (const li of lowStockItems) {
      // Find VendorItems for this product (by SKU or name).
      const VendorItemModel = mongoose.model('VendorItem');
      const filter = li.sku ? { sku: li.sku, userId: req.userId, isActive: true }
        : { productName: li.productName, userId: req.userId, isActive: true };
      const vendors = await VendorItemModel.find(filter).lean();

      if (vendors.length === 0) {
        // No vendor found – skip this item or create a request without vendor.
        // We'll create a minimal request noting no vendor found.
        const pr = new PurchaseRequest({
          userId: req.userId,
          vendorItemId: null,
          inventoryId: li.inventoryId,
          quantityRequested: li.requested,
          reason: 'No vendor found for SKU: ' + li.sku + '; product: ' + li.productName + '.',
        });
        await pr.save();
        // Also advance the purchase request status to trigger inventory increase later? No – keep as proposed.
        createdRequests.push({ vendorItem: null, purchaseRequest: pr, note: 'No vendor found' });
        continue;
      }

      // Rank vendors using the scoring service.
      const ranked = await rankVendors(VendorItemModel, req.userId, { filter });
      if (ranked.length === 0) {
        const pr = new PurchaseRequest({
          userId: req.userId,
          vendorItemId: vendors[0].vendorItem._id,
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
      message: 'Purchase requests generated for low-stock items.',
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
    await pr.advanceStatus('approved', req.userEmail || String(req.userId), 'Purchase request approved by owner.');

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

// POST /api/purchase-requests/:id/receive - mark goods received (increase inventory exactly once)
router.post('/purchase-requests/:id/receive', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const pr = await PurchaseRequest.findOne({ _id: id, userId: req.userId });
    if (!pr) return sendError(res, 404, 'Purchase request not found.');

    // Only process if status is 'approved' and not yet received.
    if (pr.status !== 'approved') {
      return sendError(res, 409, `Cannot receive goods for purchase request in "${pr.status}" status.`);
    }

    // Check if already received (defensive – the unique index should prevent double‑count, but we guard here).
    if (pr.receivedAt) {
      return sendError(res, 409, 'Goods have already been received for this purchase request.');
    }

    // Increase inventory availableStock exactly once.
    const Inv = mongoose.model('Inventory');
    await Inventory.findOneAndUpdate({ _id: pr.inventoryId, userId: req.userId }, {
      $inc: { availableStock: pr.quantityRequested },
    });
    const updatedInv = await Inv.findOne({ _id: pr.inventoryId, userId: req.userId });

    // Log the stock movement.
    await StockMovement.create({
      userId: req.userId,
      inventoryId: pr.inventoryId,
      quantityDelta: pr.quantityRequested,
      orderId: pr._id,
      description: `Purchase request #${pr._id} received – increased stock by ${pr.quantityRequested} ${updatedInv.unit || 'pcs'} for ${updatedInv.name}`,
      stockBefore: updatedInv.availableStock - pr.quantityRequested,
      stockAfter: updatedInv.availableStock,
    });

    // Advance purchase request status to 'received'.
    await pr.advanceStatus('received', req.userEmail || String(req.userId), 'Goods received and inventory updated.');

    // Optionally update vendor delivery history – here we just log a note;
    // a full implementation would update the linked VendorItem's deliverySpeedScore.
    // For now, we just acknowledge.

    return res.status(200).json({
      success: true,
      data: { purchaseRequest: pr, inventory: updatedInv },
      message: 'Goods received. Inventory updated.',
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to receive goods.', { error: err.message });
  }
});

module.exports = router;