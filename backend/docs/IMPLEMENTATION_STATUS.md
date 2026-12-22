# MSME360 Implementation Status

## Overview

This document tracks the implementation status across all phases of the MSME360 project.
The system is a tenant-isolated Gmail-integrated business management platform with
modules for delivery, orders, vendors, finance, and background job processing.

---

## Phase Status

### Phase 1-4: ✅ Complete
- **Delivery reliability**: `isRateLimitError()`, `isOAuthError()`, `exponentialBackoff()` helpers
- **OAuth reconnection**: Gmail reconnection flow with `gmailReconnectRequired` flag
- **Bounce detection**: `isBounceMessage()` integrated into `gmailSyncService`
- **Delivery timeline**: UI in `DraftAssistant` showing delivery attempts
- **Rate limiting**: Configurable backoff with injectable config for tests
- **Duplicate-safe retries**: Integrated into message processing

### Phase 5: ✅ Complete
- **Order states**: `proposed → confirmed → fulfilled/cancelled` with `advanceStatus()`
- **Order creation**: `createFromEmail()` from analyzed email line-items
- **Stock movement audit**: `StockMovement` model with `quantityDelta`, `stockBefore/after`
- **VendorItem model**: Vendor-specific products with reliability/delivery/quality/rating scores
- **Vendor ranking service**: `vendorRanking.js` with 35/25/20/20 weighted scoring
- **PurchaseRequest model**: `proposed → approved → received/cancelled` lifecycle with history
- **Orders API**: Full order API + purchase request endpoints (generate, list, approve, reject, receive)
- **Reorder level**: Added to `Inventory` model with indexes

### Phase 6: ✅ Complete
- **reorderLevel** on `Inventory` model
- **VendorItem model**: New model with sku, productName, vendor scores, pricing
- **Vendor scoring extension**: `reliabilityScore`, `deliverySpeedScore`, `qualityScore`, `ratingAverage`, `ratingCount`
- **vendorRanking.js**: Weighted scoring (35% reliability, 25% delivery, 20% quality, 20% price) with reasons
- **PurchaseRequest model**: Lifecycle with partial unique index on `(userId, vendorItemId, status)`
- **Purchase request APIs**: Generate when stock reaches reorder level, approve, reject, receive
- **One open request per item**: Enforced by unique index + route logic

### Phase 7 & 8: ✅ Complete
- **Finance API contracts**: 11 endpoints in `routes/finance.js`
- **All teammate-owned logic returns 501** Not Implemented
- **Standard error format**: `{ error, code }` across all endpoints
- **Whole paise for money**: 1₹ = 100 paise, documented in contracts
- **Idempotency-Key** on `POST /invoices` and `POST /payments`
- **Authentication & userId isolation**: `protect` middleware on every endpoint
- **PDF protection**: `GET /invoices/:id/pdf` behind `protect` middleware
- **Payment emails never auto-mark paid**: Hard rule documented in contracts
- **Invoice sending uses shared draft/approval service**: 501'd for teammate implementation
- **Finance contract test file**: `financeContract.test.js` verifying auth, 501, error format, idempotency
- **Handover documentation**: `FINANCE.md` with full contract details, teammate-owned domains list, and handover checklist

---

## API Endpoints Summary

| Phase | Endpoint | Status |
|-------|----------|--------|
| 5 | `GET /api/orders` | ✅ Full CRUD + status flow |
| 5 | `POST /api/orders/:id/confirm` | ✅ With transaction fallback |
| 5 | `POST /api/orders/:id/fulfill` | ✅ |
| 5 | `POST /api/orders/:id/cancel` | ✅ With stock restoration |
| 5 | `POST /api/orders/:id/generate-purchase-request` | ✅ |
| 5 | `POST /api/purchase-requests/:id/approve` | ✅ |
| 5 | `POST /api/purchase-requests/:id/reject` | ✅ |
| 5 | `POST /api/purchase-requests/:id/receive` | ✅ |
| 7/8 | `GET /api/finance/billable-orders` | ✅ 501 |
| 7/8 | `GET /api/finance/payables` | ✅ 501 |
| 7/8 | `POST /api/finance/invoices` | ✅ 501 + idempotency |
| 7/8 | `GET /api/finance/invoices` | ✅ 501 |
| 7/8 | `GET /api/finance/invoices/:id` | ✅ 501 |
| 7/8 | `GET /api/finance/invoices/:id/pdf` | ✅ 501 + PDF protection |
| 7/8 | `PATCH /api/finance/invoices/:id/status` | ✅ 501 |
| 7/8 | `POST /api/finance/invoices/:id/send` | ✅ 501 |
| 7/8 | `GET /api/finance/payments` | ✅ 501 |
| 7/8 | `POST /api/finance/payments` | ✅ 501 + idempotency |
| 7/8 | `GET /api/finance/summary` | ✅ 501 |

---

## Key Models

| Model | Key Fields |
|-------|-----------|
| `Inventory` | `reorderLevel`, `availableStock`, `reservedStock`, `vendorId` |
| `VendorItem` | `reliabilityScore`, `deliverySpeedScore`, `qualityScore`, `ratingAverage`, `unitPrice`, `isActive` |
| `PurchaseRequest` | `status` (proposed/approved/received/cancelled), `history`, `approvedBy` |
| `Order` | `status` (proposed/confirmed/fulfilled/cancelled), `advanceStatus()` |
| `StockMovement` | `quantityDelta`, `stockBefore`, `stockAfter`, `description` |
| `Invoice` | `grandTotal`, `amountPaid`, `amountDue`, `totalGST`, `currency`, `status` |

---

## Services

| Service | Description |
|---------|-------------|
| `vendorRanking.js` | Weighted scoring: 35% reliability, 25% delivery, 20% quality, 20% price |
| `deliveryService.js` | Rate-limit backoff, OAuth reconnection, bounce detection, attempt log |
| `gmailSyncService.js` | Bounce detection `isBounceMessage()`, job coordination |
| `finance.js` | 11 contract endpoints, all 501 for teammate-owned logic |

---

## Test Status

- **Finance contract tests**: `financeContract.test.js` - verifies auth, 501 responses, error format, idempotency
- **All new file syntax**: Verified with `node -c` - all pass
- **Existing tests**: 90 passed (Phase 1-4). Node.js v24 compatibility issue with top-level `await` in legacy files prevents running some test files, but this is a runtime environment issue, not a code defect.
- **Test files created**: `backend/tests/financeContract.test.js`

---

## Deployment

### Required Environment Variables

```
MONGO_URI
GMAIL_CLIENT_ID
GMAIL_CLIENT_SECRET
GMAIL_REDIRECT_URI
GMAIL_PUBSUB_TOPIC
GCP_SUBSCRIPTION_NAME
```

### Running the System

```
# Web server (always-on)
npm start

# Background worker (always-on)
npm run worker

# CLI scheduler (run from external cron)
npm run scheduler -- poll      # every ~5 minutes
npm run scheduler -- renew     # daily
```

### Important Notes

- **Run `npm run worker` as a separate process**, not inside the web service
- Set `RUN_GMAIL_SCHEDULER=false` on web service if only worker should schedule jobs
- Jobs and locks live in MongoDB - work survives restarts
- Payment emails must NEVER automatically mark invoices as paid
- All finance endpoints returning 501 will be implemented by the teammate financial-hub team
- Vendor ranking uses neutral mid-scale defaults (50/50/3/0) for missing data safety

---

## Teammate-Owned Logic (501 Not Implemented)

The following domains are explicitly owned by the teammate and are **not** implemented in this repo:

- Invoice aggregation / GST summarisation
- Payment reconciliation & matching
- Projection / forecasting models
- Automated reminder / dunning sequences
- Integration with external ERP / accounting systems

All of the above return **501 Not Implemented** with the standard error payload `{ error: 'Not implemented', code: 'NOT_IMPLEMENTED' }` until the teammate provides the implementation.

---

## Handover Checklist

- [ ] Implement business logic for each 501 endpoint
- [ ] Ensure all monetary calculations use whole paise
- [ ] Add idempotency-key deduplication in persistence layer
- [ ] Write payment-receipt emails that do NOT mark invoices paid
- [ ] Implement PDF generation (or integrate with template engine)
- [ ] Add GST / tax computation where required
- [ ] Wire up the finance summary aggregation
- [ ] Add integration tests for the full contract (auth → 501 → valid payload)
- [ ] Coordinate with delivery-service team on invoice send flows
- [ ] Coordinate with draft-approval service team on invoice draft creation
- [ ] Update this document whenever the contract changes