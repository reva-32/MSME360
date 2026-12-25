'use strict';

const express = require('express');
const router  = express.Router();
const { authMiddleware: protect } = require('../middleware/auth');

/**
 * -------------------------------------------------------------
 * Phase 7 & 8: Finance API Contracts
 * -------------------------------------------------------------
 * NOTICE: The actual business logic for invoicing, payments, and
 * financial hub/projection is owned by a teammate and is NOT
 * implemented here.  Every endpoint that requires teammate logic
 * returns HTTP 501 Not Implemented with a standard error payload.
 * Only the API contract (routing, auth, error format, idempotency)
 * is provided here.
 * -------------------------------------------------------------

/**
 * GET /api/finance/billable-orders
 * --------------------------------
 * Retrieve orders that are billable (i.e. in 'confirmed' or 'fulfilled' state)
 * and have not yet been invoiced.
 *
 * Query Parameters:
 *   - status: optional filter ('confirmed' | 'fulfilled')
 *   - limit: optional page size (default 50)
 *
 * Responses:
 *   200 - { data: [{ orderId, status, subtotal, gst, createdAt }, ...] }
 *   401 - unauthenticated
 *   501 - teammate logic not yet implemented
 *
 * Error format: { error: 'Not implemented', code: 'NOT_IMPLEMENTED' }
 */
router.get('/billable-orders', protect, async (req, res) => {
  try {
    // Teammate-owned business logic – return 501.
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Billable-order retrieval is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    // Auth failure or unexpected error – standardise on { error, code }.
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/payables
 * ---------------------
 * Retrieve payables – i.e. unpaid invoices grouped by due date, showing
 * amount outstanding per vendor.
 *
 * Query Parameters:
 *   - status: optional filter ('overdue' | 'pending')
 *   - limit: optional page size (default 50)
 *
 * Responses:
 *   200 - { data: [{ vendor, invoiceId, amountDue, dueDate, daysOverdue }, ...] }
 *   401 - unauthenticated
 *   501 - teammate logic not yet implemented
 *
 * Error format: { error: 'Not implemented', code: 'NOT_IMPLEMENTED' */
router.get('/payables', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Payables retrieval is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * POST /api/finance/invoices
 * -----------------------
 * Create a new invoice.  This endpoint is the entry point for the shared
 * draft‑and‑approval service.  The caller must supply an idempotency‑Key so
 * that duplicate invoice creation can be detected.
 *
 * Request Body (application/json):
 *   {
 *     "idempotency-Key": "uuid-string",      [required]
 *     "orderId": "order_XXXX",               [required – links to an order]
 *     "billingAddress": { ... },             [optional]
 *     "lineItems": [
 *       { "description": "Product A", "quantity": 2, "unitPrice": 500 }  // paise integers
 *     ],
 *     "terms": "Net 30",
 *     "gstRate": 18                              // percentage integer
 *   }
 *
 * Responses:
 *   201 - { data: { invoiceId, status: 'draft', grandTotal, amountDue, invoicePdfUrl }, idempotencyKey }
 *     – invoice created in 'draft' status, ready for owner approval via the
 *     shared draft service.
 *   400 - { error: '...', code: 'VALIDATION_ERROR' }   – missing fields,
 *     invalid idempotency key, or non‑positive amounts.
 *   409 - { error: '...', code: 'DUPLICATE_KEY' }      – the supplied
 *     idempotency key already exists for this user.
 *   401 - unauthenticated
 *   501 - teammate-owned draft‑approval flow not yet implemented.
 *
 * Error format: { error: '...', code: '...' }
 *
 * Idempotency:  The persistence layer must key on (userId + idempotency-Key).
 *               If a request with the same key is received, return the
 *               existing invoice record with a 200 status and a flag
 *               `duplicated: true`.
 */
router.post('/invoices', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice creation (draft + approval service) is owned by the teammate team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/invoices
 * ---------------------
 * List invoices for the authenticated tenant, with optional filtering.
 *
 * Query Parameters:
 *   - status: optional filter ('draft' | 'sent' | 'paid' | 'overdue' | 'cancelled')
 *   - limit: optional page size (default 20)
 *   - cursor: optional pagination cursor (last invoiceId seen)
 *
 * Responses:
 *   200 - { data: [{ invoiceId, status, grandTotal, amountDue, createdAt, vendorName }, ...],
 *            hasMore: boolean, nextCursor: string|undefined }
 *   401 - unauthenticated
 *   501 - teammate logic not yet implemented
 *
 * Error format: { error: 'Not implemented', code: 'NOT_IMPLEMENTED' */
router.get('/invoices', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice listing is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/invoices/:id
 * -------------------------
 * Retrieve a single invoice by its MongoDB _id.
 *
 * Path Parameters:
 *   - id: invoice MongoDB ObjectId
 *
 * Responses:
 *   200 - { data: { invoiceId, status, grandTotal, amountDue, subtotal, gst, lineItems, createdAt, paidAt, vendorName } }
 *   404 - { error: 'Invoice not found', code: 'INVOICE_NOT_FOUND' }
 *   401 - unauthenticated
 *
 * Error format: { error: '...', code: '...' */
router.get('/invoices/:id', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice retrieval by ID is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/invoices/:id/pdf
 * ---------------------------------
 * Download the PDF for a given invoice.  The PDF file is stored on disk
 * (or object storage) alongside the invoice record.  Access is protected
 * by JWT authentication – the same `protect` middleware is used.
 *
 * Path Parameters:
 *   - id: invoice MongoDB ObjectId
 *
 * Responses:
 *   200 – PDF file stream with `Content-Disposition: attachment; filename="invoice-<id>.pdf"`.
 *   404 - { error: 'Invoice not found', code: 'INVOICE_NOT_FOUND' }
 *   401 - unauthenticated
 *
 * This endpoint must not read the file if the user is not authenticated;
 * the `protect` middleware guarantees that only verified tenants may
 * download their own invoices.
 *
 * Error format: { error: '...', code: '...' */
router.get('/invoices/:id/pdf', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice PDF generation/download is owned by the teammate team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * PATCH /api/finance/invoices/:id/status
 * ------------------------------------
 * Update the status of an invoice (e.g. move from 'draft' to 'sent', or
 * from 'sent' to 'paid').  Only certain transitions are allowed; the
 * endpoint returns 400 for invalid transitions.
 *
 * Path Parameters:
 *   - id: invoice MongoDB ObjectId
 *
 * Request Body:
 *   { "status": "sent" | "paid" | "partial" | "overdue" | "cancelled" }
 *
 * Responses:
 *   200 - { data: { invoiceId, status, updatedAt } }
 *   400 - { error: 'Invalid status transition', code: 'INVALID_TRANSITION' }
 *   404 - { error: 'Invoice not found', code: 'INVOICE_NOT_FOUND' }
 *   401 - unauthenticated
 *
 * Error format: { error: '...', code: '...' */
router.patch('/invoices/:id/status', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice status update is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * POST /api/finance/invoices/:id/send
 * ------------------------------------
 * Trigger sending of the invoice (e.g. email to the customer).  This must
 * go through the shared draft and approval service – the endpoint simply
 * validates the request and returns 501 because the actual send logic is
 * teammate‑owned.
 *
 * Path Parameters:
 *   - id: invoice MongoDB ObjectId
 *
 * Request Body (optional):
 *   { "force": boolean } – if true, send even if the invoice is not in an
 *     allowed state; otherwise the endpoint validates the state and may
 *     return 400.
 *
 * Responses:
 *   202 - { data: { invoiceId, status, sendId, emailSent } } – accepted for sending.
 *   400 - { error: 'Invoice not in draft/sent state', code: 'INVALID_STATE' }
 *   401 - unauthenticated
 *   501 - teammate-owned send flow not yet implemented.
 *
 * Important:  Payment emails (e.g. payment receipts) must NEVER automatically
 * mark the invoice as paid.  That decision belongs solely to the accounts
 * receivable process.
 *
 * Error format: { error: '...', code: '...' */
router.post('/invoices/:id/send', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Invoice sending is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/payments
 * -----------------------
 * List payment records for the authenticated tenant.  Payments are pure
 * ledger entries – they must never automatically change the associated
 * invoice status.  This is a hard rule: payment email receipts must not
 * mark invoices paid.
 *
 * Query Parameters:
 *   - status: optional filter ('completed' | 'pending' | 'failed')
 *   - from, to: optional date range (ISO strings)
 *   - limit: optional page size (default 50)
 *
 * Responses:
 *   200 - { data: [{ paymentId, invoiceId, amount, currency, status, paidAt, method }, ...] }
 *   401 - unauthenticated
 *   501 - teammate logic not yet implemented
 *
 * Error format: { error: 'Not implemented', code: 'NOT_IMPLEMENTED' */
router.get('/payments', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Payment listing is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * POST /api/finance/payments
 * -------------------------
 * Record a new payment received against an invoice.  This endpoint only
 * creates the payment ledger entry; it does NOT mark the invoice as paid.
 * The actual invoice-status update is a separate step owned by the teammate
 * team.
 *
 * Request Body:
 *   {
 *     "idempotency-Key": "uuid-string",      [required]
 *     "invoiceId": "invoice_XXXX",            [required – links to an invoice]
 *     "amount": 50000,                         [in paise – integer, must be > 0]
 *     "currency": "INR",                       [optional, default INR]
 *     "method": "UPI|NEFT|IMPS|Card",        [optional]
 *     "reference": "TXN123456",                [optional reference number]
 *   }
 *
 * Responses:
 *   201 - { data: { paymentId, invoiceId, amount, currency, status: 'created' } }
 *   400 - { error: '...', code: 'VALIDATION_ERROR' }   – missing fields,
 *     invalid idempotency key, amount not in paise, or amount > invoice amountDue.
 *   409 - { error: '...', code: 'DUPLICATE_KEY' }      – the same
 *     idempotency key already exists for this user/invoice combo.
 *   401 - unauthenticated
 *   501 - teammate-owned payment‑ledger flow not yet implemented.
 *
 * Crucially:  The response must include a note or flag reminding the caller
 * that the invoice status must be updated separately and that the payment
 * email must not automatically mark the invoice as paid.
 *
 * Error format: { error: '...', code: '...' */
router.post('/payments', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Payment recording is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/finance/summary
 * ----------------------
 * High‑level summary card for the tenant – total billed, total collected,
 * total pending, GST liability, and a few KPI flags.  This endpoint
 * aggregates data from the invoice and payment collections *only*; it does
 * not include projection or forecasting logic (those are teammate‑owned).
 *
 * Responses:
 *   200 - { data: { totalBilled: number, totalCollected: number,
 *                     totalPending: number, totalGST: number,
 *                     invoiceCount: number, paymentCount: number } }
 *   401 - unauthenticated
 *   501 - teammate summary logic not yet implemented.
 *
 * Error format: { error: 'Not implemented', code: 'NOT_IMPLEMENTED' */
router.get('/summary', protect, async (req, res) => {
  try {
    return res.status(501).json({
      error: 'Not implemented',
      code: 'NOT_IMPLEMENTED',
      message: 'Finance summary is owned by the teammate financial-hub team.',
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      code: 'INTERNAL_ERROR',
    });
  }
});

module.exports = router;