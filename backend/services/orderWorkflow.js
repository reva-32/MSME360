'use strict';

/**
 * Pure inventory planning helpers shared by order approval and procurement.
 * Quantities are aggregated by inventory id so duplicate product lines cannot
 * bypass stock validation.
 */
function calculateOrderRequirements(items = []) {
  const requirements = new Map();
  const unresolved = [];

  for (const item of items) {
    const quantity = Number(item.quantityRequested);
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isInteger(quantity)) {
      throw new Error(`Invalid quantity for ${item.productName || 'order item'}.`);
    }
    if (!item.inventoryId) {
      unresolved.push({ productName: item.productName, sku: item.sku || null });
      continue;
    }
    const key = String(item.inventoryId);
    const current = requirements.get(key) || {
      inventoryId: item.inventoryId,
      productName: item.productName,
      sku: item.sku || null,
      quantityRequested: 0,
    };
    current.quantityRequested += quantity;
    requirements.set(key, current);
  }

  return { requirements: [...requirements.values()], unresolved };
}

/**
 * Compute the purchase quantity needed after the customer order is reserved.
 * It covers both an immediate shortage and a configured reorder buffer.
 */
function calculateProcurementQuantity({ availableStock, quantityRequested, reorderLevel, quantityOverride }) {
  const available = Math.max(0, Number(availableStock) || 0);
  const requested = Math.max(0, Number(quantityRequested) || 0);
  const projected = available - requested;
  const shortage = Math.max(0, requested - available);
  const reorderTopUp = reorderLevel == null
    ? 0
    : Math.max(0, Number(reorderLevel) - projected + 1);

  if (quantityOverride != null) {
    const override = Number(quantityOverride);
    if (!Number.isInteger(override) || override < 1) {
      throw new Error('quantityOverride must be a positive integer.');
    }
    return override;
  }

  return Math.max(shortage, reorderTopUp);
}

module.exports = { calculateOrderRequirements, calculateProcurementQuantity };
