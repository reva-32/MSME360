'use strict';
const express = require('express');
const mongoose = require('mongoose');
const { authMiddleware } = require('../middleware/auth');
const Inventory = require('../models/inventory');
const StockMovement = require('../models/StockMovement');
const User = require('../models/user');
const sheetsService = require('../services/sheets.service');
const { parseInventoryCsv } = require('../services/inventoryCsv');
const router = express.Router();
router.use(authMiddleware);
const userId = (req) => req.userId || req.user?.id || req.user?._id;
const fail = (res, status, error, details = {}) => res.status(status).json({ success: false, error, ...details });

async function pushInventorySnapshot(tenant) {
  const user = await User.findById(tenant).select('googleSheetId').lean();
  if (!user?.googleSheetId) return { synced: false };
  const snapshot = await Inventory.find({ userId: tenant, isActive: { $ne: false } }).sort({ name: 1 }).lean();
  await sheetsService.replaceInventory(user.googleSheetId, snapshot);
  return { synced: true, rowsWritten: snapshot.length };
}

router.get('/', async (req, res) => {
  try {
    const items = await Inventory.find({ userId: userId(req), isActive: { $ne: false } }).sort({ name: 1 }).lean();
    return res.json({ success: true, data: items, totals: {
      products: items.length, lowStock: items.filter((i) => i.reorderLevel != null && Number(i.availableStock || 0) <= Number(i.reorderLevel)).length,
      outOfStock: items.filter((i) => Number(i.availableStock || 0) <= 0).length,
      unitsAvailable: items.reduce((sum, i) => sum + Number(i.availableStock || 0), 0),
    }});
  } catch (_) { return fail(res, 500, 'Unable to load inventory.'); }
});

router.post('/import', async (req, res) => {
  try {
    const csv = req.body?.csv;
    if (typeof csv !== 'string' || csv.length > 2_000_000) return fail(res, 400, 'Provide a CSV file under 2 MB.');
    const products = parseInventoryCsv(csv); let created = 0, updated = 0;
    for (const product of products) {
      const filter = product.sku ? { userId: userId(req), sku: product.sku } : { userId: userId(req), name: product.name };
      const existing = await Inventory.findOne(filter);
      if (existing) {
        const before = Number(existing.availableStock || 0);
        existing.set({ ...product, stockLevel: product.availableStock });
        await existing.save();
        if (before !== product.availableStock) await StockMovement.create({ userId: userId(req), inventoryId: existing._id, quantityDelta: product.availableStock - before, description: 'CSV inventory import adjustment', stockBefore: before, stockAfter: product.availableStock });
        updated += 1;
      } else {
        const item = await Inventory.create({ ...product, stockLevel: product.availableStock, userId: userId(req) });
        await StockMovement.create({ userId: userId(req), inventoryId: item._id, quantityDelta: product.availableStock, description: 'Initial stock from CSV import', stockBefore: 0, stockAfter: product.availableStock });
        created += 1;
      }
    }
    let sheetsSync = null;
    try { sheetsSync = await pushInventorySnapshot(userId(req)); } catch (syncError) { sheetsSync = { synced: false, error: syncError.message }; }
    return res.json({ success: true, created, updated, total: products.length, sheetsSync });
  } catch (error) { return fail(res, 400, error.message || 'CSV import failed.'); }
});

router.patch('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, 'Invalid inventory item ID.');
    const fields = ['name','sku','aliases','brand','model','variant','unit','availableStock','reservedStock','reorderLevel','price','category','description','isActive'];
    const changes = {};
    for (const key of fields) if (req.body?.[key] !== undefined) changes[key] = req.body[key];
    if (!Object.keys(changes).length) return fail(res, 400, 'No editable fields supplied.');
    for (const key of ['availableStock','reservedStock','reorderLevel','price']) {
      if (changes[key] !== undefined && (!Number.isFinite(Number(changes[key])) || Number(changes[key]) < 0)) return fail(res, 400, `${key} must be a non-negative number.`);
      if (changes[key] !== undefined) changes[key] = Number(changes[key]);
    }
    const item = await Inventory.findOne({ _id: req.params.id, userId: userId(req) });
    if (!item) return fail(res, 404, 'Inventory item not found.');
    const before = Number(item.availableStock || 0); item.set(changes);
    if (changes.availableStock !== undefined) item.stockLevel = changes.availableStock;
    await item.save();
    if (changes.availableStock !== undefined && before !== item.availableStock) await StockMovement.create({ userId: userId(req), inventoryId: item._id, quantityDelta: item.availableStock - before, description: 'Owner-approved inventory adjustment', stockBefore: before, stockAfter: item.availableStock });
    let sheetsSync = null;
    try { sheetsSync = await pushInventorySnapshot(userId(req)); } catch (syncError) { sheetsSync = { synced: false, error: syncError.message }; }
    return res.json({ success: true, data: item, sheetsSync });
  } catch (error) { return fail(res, 400, error.message || 'Inventory update failed.'); }
});

router.get('/sheets/status', async (req, res) => {
  try {
    const user = await User.findById(userId(req)).select('googleSheetId').lean();
    const configured = Boolean((process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY) || process.env.GOOGLE_APPLICATION_CREDENTIALS);
    return res.json({ success: true, configured, connected: Boolean(user?.googleSheetId), spreadsheetId: user?.googleSheetId || null, serviceAccountEmail: process.env.GOOGLE_CLIENT_EMAIL || null });
  } catch (_) { return fail(res, 500, 'Unable to read Google Sheets status.'); }
});

router.put('/sheets/connect', async (req, res) => {
  try {
    const spreadsheetId = String(req.body?.spreadsheetId || '').trim();
    if (!spreadsheetId) return fail(res, 400, 'Spreadsheet ID is required.');
    const alreadyLinked = await User.findOne({ googleSheetId: spreadsheetId, _id: { $ne: userId(req) } }).select('_id').lean();
    if (alreadyLinked) return fail(res, 409, 'This spreadsheet is already connected to another business account.');
    const access = await sheetsService.validateSpreadsheetAccess(spreadsheetId);
    await User.findByIdAndUpdate(userId(req), { googleSheetId: spreadsheetId });
    return res.json({ success: true, connected: true, spreadsheet: access });
  } catch (error) { return fail(res, 400, 'Google Sheets cannot access this spreadsheet. Enable the Sheets API and share the file with the service account.', { details: error.message }); }
});

router.post('/sheets/push', async (req, res) => {
  try {
    const user = await User.findById(userId(req)).select('googleSheetId').lean();
    if (!user?.googleSheetId) return fail(res, 409, 'Connect a Google Sheet first.');
    const items = await Inventory.find({ userId: userId(req), isActive: { $ne: false } }).sort({ name: 1 }).lean();
    return res.json({ success: true, ...(await sheetsService.replaceInventory(user.googleSheetId, items)) });
  } catch (error) { return fail(res, 502, 'Could not sync inventory to Google Sheets.', { details: error.message }); }
});

router.post('/sheets/pull', async (req, res) => {
  try {
    const user = await User.findById(userId(req)).select('googleSheetId').lean();
    if (!user?.googleSheetId) return fail(res, 409, 'Connect a Google Sheet first.');
    const rows = await sheetsService.readInventory(user.googleSheetId); let created = 0, updated = 0;
    for (const row of rows) {
      const name = String(row['product name'] || row.name || '').trim(); if (!name) continue;
      const sku = String(row.sku || '').trim() || null;
      const stock = Number(row['stock on hand'] ?? row['available stock'] ?? row.stock ?? 0);
      const price = Number(row['unit price'] ?? row.price ?? 0);
      if (!Number.isFinite(stock) || stock < 0 || !Number.isFinite(price) || price < 0) continue;
      const data = { name, sku, aliases: String(row.aliases || '').split('|').map((v) => v.trim()).filter(Boolean), brand: row.brand || null, model: row.model || null, variant: row.variant || null, unit: row.unit || 'pcs', availableStock: stock, reservedStock: Math.max(0, Number(row['reserved stock'] || 0)), reorderLevel: row['reorder point'] ? Math.max(0, Number(row['reorder point'])) : null, price, stockLevel: stock };
      const filter = sku ? { userId: userId(req), sku } : { userId: userId(req), name };
      const existing = await Inventory.findOne(filter);
      if (existing) {
        const before = Number(existing.availableStock || 0);
        existing.set(data);
        await existing.save();
        if (before !== stock) await StockMovement.create({ userId: userId(req), inventoryId: existing._id, quantityDelta: stock - before, description: 'Google Sheets inventory import adjustment', stockBefore: before, stockAfter: stock });
        updated += 1;
      } else {
        const item = await Inventory.create({ ...data, userId: userId(req) });
        await StockMovement.create({ userId: userId(req), inventoryId: item._id, quantityDelta: stock, description: 'Initial stock from Google Sheets import', stockBefore: 0, stockAfter: stock });
        created += 1;
      }
    }
    if (user?.googleSheetId) {
      const snapshot = await Inventory.find({ userId: userId(req), isActive: { $ne: false } }).sort({ name: 1 }).lean();
      await sheetsService.replaceInventory(user.googleSheetId, snapshot);
    }
    return res.json({ success: true, created, updated, rowsRead: rows.length });
  } catch (error) { return fail(res, 502, 'Could not import inventory from Google Sheets.', { details: error.message }); }
});
module.exports = router;
