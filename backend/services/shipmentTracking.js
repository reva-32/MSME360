'use strict';

const TRACKING_STATUSES = new Set([
  'not_shipped', 'label_created', 'picked_up', 'in_transit',
  'out_for_delivery', 'delivered', 'exception',
]);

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
      try { parsed = new URL(value); } catch (_) { throw new Error('Tracking URL must be a valid HTTPS URL.'); }
      if (parsed.protocol !== 'https:') throw new Error('Tracking URL must use HTTPS.');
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

module.exports = { TRACKING_STATUSES, normalizeTrackingInput };
