# Finance API Contracts (Phase 7 & 8)

*Owner: Teammate – financial hub, projections, payments.*
*This file documents the API contract only.  Business logic is intentionally
not implemented here – every endpoint that requires teammate logic returns
HTTP 501 Not Implemented (see `routes/finance.js`).*

## Purpose

Expose a minimal, authenticated finance surface for the Smart Inbox and
admin UI.  All endpoints enforce `userId` isolation via JWT.  Money amounts
are stored and transported as **whole paise** (1 rupee = 100 paise) to avoid
floating‑point pitfalls.

Endpoints that own teammate‑specific logic are deliberately 501'd so the
teammate can implement them in their own time without breaking the contract.

---

## API Contract Summary

| Method | Path | Description | 501 Endpoints |
|--------|------|-------------|----------------|
| GET | `/api/finance/billable-orders` | Retrieve orders ready for invoicing | ✅ |
| GET | `/api/finance/payables` | List unpaid invoices / payables | ✅ |
| POST | `/api/finance/invoices` | Create a new invoice (draft) | ✅ |
| GET | `/api/finance/invoices` | List invoices for the tenant | ✅ |
| GET | `/api/finance/invoices/:id` | Retrieve a single invoice | ✅ |
| GET | `/api/finance/invoices/:id/pdf` | Download invoice PDF | ✅ |
| PATCH | `/api/finance/invoices/:id/status` | Update invoice status | ✅ |
| POST | `/api/finance/invoices/:id/send` | Trigger invoice send email | ✅ |
| GET | `/api/finance/payments` | List payment ledger entries | ✅ |
| POST | `/api/finance/payments` | Record a payment (does NOT mark invoice paid) | ✅ |
| GET | `/api/finance/summary` | High‑level summary cards | ✅ |

### 501 Not Implemented – Standard Response

Every endpoint whose logic is owned by the teammate returns:

```json
{
  "error": "Not implemented",
  "code": "NOT_IMPLEMENTED",
  "message": "<free‑form description of the owning team>"
}
```

Clients should treat 501 as "not yet available" and not assume any payload
shape beyond `{ error, code }`.

---

## Contract Details

### Authentication & Isolation

* All routes use the existing `protect` middleware (JWT verification),
  attaching `req.user = { id, email }`.
* Every query / mutation must include `userId` in the request context; the
  routes derive it from the JWT and never accept a body‑provided `userId`.
* If the JWT is missing or invalid, the route returns **401**.

### Money: Whole Paise

* All monetary values are **integers** representing paise (1 ₹ = 100 paise).
* Never use JavaScript `Number` decimals for amounts – always `Math.round(val * 100)`.
* Example: an invoice for ₹ 123.45 is stored/sent as `12345` paise.
* The API contract documents paise everywhere; conversion to display format
  is the caller's responsibility.

### Idempotency-Key on Create

* **POST /api/finance/invoices** and **POST /api/finance/payments** require
  an `idempotency-Key` field in the request body.
* The persistence layer must key on `(userId + idempotencyKey)`.
* If a duplicate key is submitted, return **409** with:
  ```json
  { "error": "Duplicate idempotency key", "code": "DUPLICATE_KEY" }
  ```
* If the key is new, return **201** with the created record.

### Error Standardisation

* All error responses follow the shape `{ error: "…", code: "…" }`.
* HTTP status codes map as follows:
  * 400 – validation / business rule violation
  * 401 – unauthenticated
  * 404 – resource not found
  * 409 – duplicate key / conflicting state
  * 500 – unexpected server error
  * 501 – teammate logic not yet implemented

### Invoice Sending & Payment Emails

* **Invoice sending** (`POST /invoices/:id/send`) must go through the shared
  draft‑and‑approval service.  The endpoint itself returns 501 because the
  actual send flow (email template, Gmail API, tracking) is teammate‑owned.
* **Payment emails** (payment receipts, reminder emails) must **never**
  automatically mark the associated invoice as paid.  The payment ledger
  entry is created, but the invoice status update is a separate step.
* This hard rule is documented in the contract and enforced by code review;
  no endpoint may silently set `invoice.status = 'paid'` on payment receipt.

### PDF Protection

* `GET /invoices/:id/pdf` streams the invoice PDF file.
* Access is gated solely by the `protect` middleware – any authenticated
  tenant user can download their own invoices.
* The file system path is not exposed in the API; the route reads the file
  from a well‑known directory (e.g. `uploads/invoices/<id>.pdf`) and sets
  `Content-Disposition: attachment; filename="invoice-<id>.pdf"`.
* If the file does not exist, return **404** with the standard error format.

---

## Teammate‑Owned Logic (501)

The following domains are explicitly owned by the teammate and are **not**
implemented in this repo:

* Invoice aggregation / GST summarisation
* Payment reconciliation & matching
* Projection / forecasting models
* Automated reminder / dunning sequences
* Integration with external ERP / accounting systems

All of the above return **501 Not Implemented** with the standard error
payload until the teammate provides the implementation.

---

## Handover Checklist

- [ ] Implement the business logic for each 501 endpoint.
- [ ] Ensure all monetary calculations use whole paise.
- [ ] Add idempotency-key deduplication in the persistence layer.
- [ ] Write payment‑receipt emails that do **not** mark invoices paid.
- [ ] Implement PDF generation (or integrate with an existing template engine).
- [ ] Add GST / tax computation where required.
- [ ] Wire up the finance summary aggregation (currently placeholder 501).
- [ ] Add integration tests for the full contract (auth → 501 → valid payload).
- [ ] Update this document whenever the contract changes.
- [ ] coordinate with the delivery-service team to ensure invoice send
  flows do not conflict with the existing `deliveryService`.
- [ ] coordinate with the draft‑approval service team to align invoice
  draft creation with existing draft workflow.

---

*Generated on __DATE__ as part of Phase 7 / 8 handover.*