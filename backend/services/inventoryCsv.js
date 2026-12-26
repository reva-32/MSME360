'use strict';
function parseCsvRows(source) {
  const text = String(source || '').replace(/^\uFEFF/, '');
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell.length === 0) quoted = true;
    else if (ch === ',') { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n') { row.push(cell.trim()); if (row.some((v) => v !== '')) rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (quoted) throw new Error('CSV contains an unterminated quoted field.');
  row.push(cell.trim()); if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}
function numberOrNull(value, field, rowNumber, required = false) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (required) throw new Error(`Row ${rowNumber}: ${field} is required.`);
    return null;
  }
  const n = Number(String(value).replace(/[,₹\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) throw new Error(`Row ${rowNumber}: ${field} must be a non-negative number.`);
  return n;
}
function parseInventoryCsv(source) {
  const rows = parseCsvRows(source);
  if (rows.length < 2) throw new Error('CSV must contain a header and at least one product row.');
  const headers = rows[0].map((v) => v.toLowerCase().trim().replace(/[ _-]+/g, ' '));
  const idx = (...names) => headers.findIndex((h) => names.includes(h));
  const get = (row, ...names) => { const i = idx(...names); return i < 0 ? '' : row[i] ?? ''; };
  const products = [], skus = new Set();
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i], name = get(row, 'product name', 'name', 'item', 'product').trim();
    if (!name) throw new Error(`Row ${i + 1}: product name is required.`);
    const sku = get(row, 'sku', 'product sku').trim() || null;
    if (sku && skus.has(sku.toLowerCase())) throw new Error(`Row ${i + 1}: duplicate SKU "${sku}" in this CSV.`);
    if (sku) skus.add(sku.toLowerCase());
    products.push({
      name, sku, aliases: get(row, 'aliases', 'alias').split(/[|;]/).map((v) => v.trim()).filter(Boolean),
      brand: get(row, 'brand').trim() || null, model: get(row, 'model').trim() || null,
      variant: get(row, 'variant', 'size', 'colour', 'color').trim() || null,
      unit: get(row, 'unit', 'uom').trim() || 'pcs',
      availableStock: numberOrNull(get(row, 'stock on hand', 'available stock', 'stock', 'quantity'), 'stock on hand', i + 1, true),
      reservedStock: numberOrNull(get(row, 'reserved stock'), 'reserved stock', i + 1) ?? 0,
      reorderLevel: numberOrNull(get(row, 'reorder point', 'reorder level', 'low stock threshold'), 'reorder point', i + 1),
      price: numberOrNull(get(row, 'unit price', 'price', 'selling price'), 'unit price', i + 1) ?? 0,
    });
  }
  return products;
}
module.exports = { parseCsvRows, parseInventoryCsv };
