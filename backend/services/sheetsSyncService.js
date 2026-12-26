'use strict';

const crypto = require('crypto');
const Inventory = require('../models/inventory');
const StockMovement = require('../models/StockMovement');
const User = require('../models/user');
const sheets = require('./sheets.service');

function cleanText(value) {
  const text = String(value == null ? '' : value).trim();
  return text || null;
}

function cleanNumber(value, fallback = 0) {
  if (value == null || String(value).trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error('Sheet contains a negative or invalid numeric inventory value.');
  return number;
}

function canonicalRecord(row = {}) {
  const aliases = Array.isArray(row.aliases)
    ? row.aliases.map(cleanText).filter(Boolean).sort()
    : String(row.aliases || '').split('|').map(cleanText).filter(Boolean).sort();
  const reorder = row.reorderLevel ?? row['reorder point'] ?? row['reorder level'] ?? null;
  return {
    sku: cleanText(row.sku),
    name: cleanText(row.name ?? row['product name']),
    aliases,
    brand: cleanText(row.brand),
    model: cleanText(row.model),
    variant: cleanText(row.variant),
    unit: cleanText(row.unit) || 'pcs',
    availableStock: cleanNumber(row.availableStock ?? row['stock on hand'] ?? row['available stock'] ?? row.stock ?? row.quantity, 0),
    reservedStock: cleanNumber(row.reservedStock ?? row['reserved stock'], 0),
    reorderLevel: reorder == null || String(reorder).trim() === '' ? null : cleanNumber(reorder, null),
    price: cleanNumber(row.price ?? row['unit price'], 0),
  };
}

function hashRecords(records) {
  const canonical = (records || []).map(canonicalRecord)
    .sort((a, b) => String(a.sku || a.name || '').localeCompare(String(b.sku || b.name || '')));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function hashMongoInventory(items) {
  return hashRecords(items || []);
}

function hashSheetRows(rows) {
  return hashRecords((rows || []).map((row) => ({
    sku: row.sku,
    name: row['product name'] ?? row.name,
    aliases: row.aliases,
    brand: row.brand,
    model: row.model,
    variant: row.variant,
    unit: row.unit,
    availableStock: row['stock on hand'] ?? row['available stock'] ?? row.stock,
    reservedStock: row['reserved stock'],
    reorderLevel: row['reorder point'] ?? row['reorder level'],
    price: row['unit price'] ?? row.price,
  })));
}

function checkSyncDirection(baseline, mongoHash, sheetHash, direction) {
  if (!baseline?.mongoHash || !baseline?.sheetHash) return;
  const mongoChanged = mongoHash !== baseline.mongoHash;
  const sheetChanged = sheetHash !== baseline.sheetHash;
  if (mongoChanged && sheetChanged) {
    const error = new Error('Both MongoDB inventory and Google Sheets changed since the last sync. Review the two copies and choose which one to reconcile before syncing.');
    error.code = 'SHEETS_SYNC_CONFLICT';
    error.status = 409;
    error.nonRetryable = true;
    throw error;
  }
  if (direction === 'push' && sheetChanged) {
    const error = new Error('Google Sheets has unsynced edits. Pull from Sheets first; pushing now would overwrite them.');
    error.code = 'SHEETS_PULL_REQUIRED';
    error.status = 409;
    error.nonRetryable = true;
    throw error;
  }
  if (direction === 'pull' && mongoChanged) {
    const error = new Error('MongoDB inventory has unsynced edits. Push to Sheets first; pulling now would overwrite them.');
    error.code = 'MONGO_PUSH_REQUIRED';
    error.status = 409;
    error.nonRetryable = true;
    throw error;
  }
}

async function getTenantSheet(tenantId) {
  const user = await User.findById(tenantId).select('googleSheetId googleSheetSync').lean();
  if (!user?.googleSheetId) {
    const error = new Error('Connect a Google Sheet first.');
    error.status = 409;
    throw error;
  }
  return user;
}

async function writeBaseline(tenantId, mongoHash, sheetHash) {
  await User.findByIdAndUpdate(tenantId, {
    $set: {
      googleSheetSync: {
        mongoHash,
        sheetHash,
        syncedAt: new Date(),
      },
    },
  });
}

async function pushTenantInventory(tenantId, options = {}) {
  const user = await getTenantSheet(tenantId);
  const items = await Inventory.find({ userId: tenantId, isActive: { $ne: false } }).sort({ name: 1 }).lean();
  const rows = await sheets.readInventory(user.googleSheetId);
  const mongoHash = hashMongoInventory(items);
  const sheetHash = hashSheetRows(rows);
  if (options.resolveConflict !== true) checkSyncDirection(user.googleSheetSync, mongoHash, sheetHash, 'push');
  const result = await sheets.replaceInventory(user.googleSheetId, items);
  const normalizedRows = await sheets.readInventory(user.googleSheetId);
  await writeBaseline(tenantId, mongoHash, hashSheetRows(normalizedRows));
  return { ...result, synced: true, direction: 'push', conflictChecked: Boolean(user.googleSheetSync?.mongoHash), conflictResolved: options.resolveConflict === true };
}

async function pullTenantInventory(tenantId, options = {}) {
  const user = await getTenantSheet(tenantId);
  const rows = await sheets.readInventory(user.googleSheetId);
  const current = await Inventory.find({ userId: tenantId, isActive: { $ne: false } }).sort({ name: 1 }).lean();
  const mongoHash = hashMongoInventory(current);
  const sheetHash = hashSheetRows(rows);
  if (options.resolveConflict !== true) checkSyncDirection(user.googleSheetSync, mongoHash, sheetHash, 'pull');

  const products = rows.map((row) => canonicalRecord({
    ...row,
    name: row['product name'] ?? row.name,
    availableStock: row['stock on hand'] ?? row['available stock'] ?? row.stock,
    reservedStock: row['reserved stock'],
    reorderLevel: row['reorder point'] ?? row['reorder level'],
    price: row['unit price'] ?? row.price,
  })).filter((item) => item.name);

  const seenSkus = new Set();
  for (const item of products) {
    if (item.sku && seenSkus.has(item.sku.toLowerCase())) {
      const error = new Error(`Google Sheets contains duplicate SKU "${item.sku}". Fix duplicate rows before pulling.`);
      error.status = 400;
      throw error;
    }
    if (item.sku) seenSkus.add(item.sku.toLowerCase());
  }

  let created = 0;
  let updated = 0;
  for (const product of products) {
    const filter = product.sku
      ? { userId: tenantId, sku: product.sku }
      : { userId: tenantId, name: product.name };
    const existing = await Inventory.findOne(filter);
    const data = { ...product, stockLevel: product.availableStock };
    if (existing) {
      const before = Number(existing.availableStock || 0);
      existing.set(data);
      await existing.save();
      if (before !== product.availableStock) {
        await StockMovement.create({
          userId: tenantId, inventoryId: existing._id,
          quantityDelta: product.availableStock - before,
          description: 'Google Sheets inventory import adjustment',
          stockBefore: before, stockAfter: product.availableStock,
        });
      }
      updated += 1;
    } else {
      const item = await Inventory.create({ ...data, userId: tenantId });
      await StockMovement.create({
        userId: tenantId, inventoryId: item._id,
        quantityDelta: product.availableStock,
        description: 'Initial stock from Google Sheets import',
        stockBefore: 0, stockAfter: product.availableStock,
      });
      created += 1;
    }
  }

  const finalInventory = await Inventory.find({ userId: tenantId, isActive: { $ne: false } }).sort({ name: 1 }).lean();
  await sheets.replaceInventory(user.googleSheetId, finalInventory);
  await writeBaseline(tenantId, hashMongoInventory(finalInventory), hashSheetRows(await sheets.readInventory(user.googleSheetId)));
  return { success: true, created, updated, rowsRead: rows.length, direction: 'pull', conflictChecked: Boolean(user.googleSheetSync?.mongoHash), conflictResolved: options.resolveConflict === true };
}

module.exports = {
  canonicalRecord,
  hashRecords,
  hashMongoInventory,
  hashSheetRows,
  checkSyncDirection,
  pushTenantInventory,
  pullTenantInventory,
};
