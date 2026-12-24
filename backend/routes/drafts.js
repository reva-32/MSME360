'use strict';

const express = require('express');
const { authMiddleware: protect } = require('../middleware/auth');
const defaultDraftService = require('../services/draftService');
const defaultDeliveryService = require('../services/deliveryService');

function sendDeliveryResponse(res, result) {
  const delivery = result && result.delivery ? result.delivery : null;
  if (result && result.status === 'sent') {
    return res.status(200).json({
      success: true,
      message: 'Gmail accepted the reply for delivery. This is not a customer delivery or read confirmation.',
      data: result,
      delivery,
    });
  }
  const code = (result && result.code) || (result && result.delivery && result.delivery.errorCode) || 'DELIVERY_FAILED';
  const status = result && result.status === 'unconfirmed' ? 504 : 502;
  return res.status(status).json({
    success: false,
    code,
    message:
      (result && result.lastError) ||
      (result && result.status === 'unconfirmed'
        ? 'Gmail delivery could not be confirmed; the draft was not retried automatically.'
        : 'Gmail rejected the reply send.'),
    data: result,
    delivery,
  });
}

function sendDraftError(res, err) {
  const status =
    err && Number.isInteger(err.statusCode)
      ? err.statusCode
      : err && Number.isInteger(err.status)
        ? err.status
        : 500;
  const payload = {
    success: false,
    message: err && err.code && err.code !== 'INTERNAL_ERROR'
      ? err.message
      : (err && err.message) || 'Draft operation failed.',
  };
  if (err && err.code) payload.code = err.code;
  if (status >= 500) {
    payload.error = (err && err.message) || 'Internal server error.';
  }
  return res.status(status).json(payload);
}

function getVersionFromRequest(req) {
  if (req.body && req.body.version !== undefined) return req.body.version;
  if (req.body && req.body.expectedVersion !== undefined) return req.body.expectedVersion;
  const ifMatch = req.headers && (req.headers['if-match'] || req.headers['If-Match']);
  if (typeof ifMatch === 'string' && ifMatch.trim()) {
    return ifMatch.replace(/^W\//, '').replace(/^"|"$/g, '').trim();
  }
  return undefined;
}

function createDraftsRouter(service = defaultDraftService, authMiddleware = protect, deliveryService = null) {
  const router = express.Router();

  // The production router supplies the delivery service explicitly. Keeping
  // the third argument optional preserves existing approval-only callers (and
  // tests); if the default draft service is used, delivery is enabled by
  // default so AI-approved replies go through deliveryService.
  function effectiveDeliveryService(req) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.deliver === false || body.queueOnly === true) return null;
    if (deliveryService) return deliveryService;
    if (service === defaultDraftService) return defaultDeliveryService;
    if (body.deliver === true) return defaultDeliveryService;
    return null;
  }

  // GET /api/drafts?status=ready
  router.get('/', authMiddleware, async (req, res) => {
    try {
      const drafts = await service.listDrafts({
        userId: req.userId,
        status: req.query.status,
        conversationId: req.query.conversationId,
        eventId: req.query.eventId,
        limit: req.query.limit,
      });
      return res.status(200).json({
        success: true,
        count: drafts.length,
        data: drafts,
      });
    } catch (err) {
      return sendDraftError(res, err);
    }
  });

  // PATCH /api/drafts/:id
  router.patch('/:id', authMiddleware, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const patch = {
        userId: req.userId,
        id: req.params.id,
        version: getVersionFromRequest(req),
        aiText: body.aiText,
        finalText: body.finalText,
        lastError: body.lastError,
        providerMessageId: body.providerMessageId,
        status: body.status,
        toStatus: body.toStatus,
        note: body.note ?? body.reason,
        actor: req.userEmail || String(req.userId),
      };
      for (const key of ['aiText', 'finalText', 'lastError', 'providerMessageId']) {
        if (!Object.prototype.hasOwnProperty.call(body, key)) delete patch[key];
      }
      if (patch.status === undefined) delete patch.status;
      if (patch.toStatus === undefined) delete patch.toStatus;
      if (patch.note === undefined) delete patch.note;
      if (patch.actor === undefined) delete patch.actor;
      const draft = await service.updateDraft(patch);
      return res.status(200).json({ success: true, data: draft });
    } catch (err) {
      return sendDraftError(res, err);
    }
  });

  // POST /api/drafts/:id/approve
  router.post('/:id/approve', authMiddleware, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const params = {
        userId: req.userId,
        id: req.params.id,
        version: getVersionFromRequest(req),
        actor: req.userEmail || String(req.userId),
        note: body.note ?? body.reason,
      };
      if (Object.prototype.hasOwnProperty.call(body, 'finalText')) params.finalText = body.finalText;
      if (params.note === undefined) delete params.note;
      const draft = await service.approveDraft(params);
      const delivery = effectiveDeliveryService(req);
      if (!delivery) {
        return res.status(200).json({ success: true, data: draft });
      }
      let result;
      try {
        result = await delivery.deliverApprovedDraft({
          userId: req.userId,
          draftId: req.params.id,
          actor: req.userEmail || String(req.userId),
          note: params.note,
        });
      } catch (err) {
        // If delivery failed before/at atomic claim, return the authoritative
        // draft state when available so clients can refresh.
        if (err && !err.draft) {
          try {
            err.draft = await service.getDraft({ userId: req.userId, id: req.params.id });
          } catch (_) {
            // Ignore secondary lookup failures.
          }
        }
        return sendDraftError(res, err);
      }
      return sendDeliveryResponse(res, result);
    } catch (err) {
      return sendDraftError(res, err);
    }
  });

  // POST /api/drafts/:id/reject
  router.post('/:id/reject', authMiddleware, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const draft = await service.rejectDraft({
        userId: req.userId,
        id: req.params.id,
        version: getVersionFromRequest(req),
        actor: req.userEmail || String(req.userId),
        note: body.note ?? body.reason,
      });
      return res.status(200).json({ success: true, data: draft });
    } catch (err) {
      return sendDraftError(res, err);
    }
  });

  // POST /api/drafts/:id/retry
  router.post('/:id/retry', authMiddleware, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const params = {
        userId: req.userId,
        id: req.params.id,
        version: getVersionFromRequest(req),
        actor: req.userEmail || String(req.userId),
        note: body.note ?? body.reason,
        targetStatus: body.targetStatus,
      };
      if (params.note === undefined) delete params.note;
      if (params.targetStatus === undefined) delete params.targetStatus;
      const delivery = effectiveDeliveryService(req);
      if (delivery) {
        // Delivery-aware retry: reconciles any uncertain previous send before
        // deciding whether a resend is safe.
        const result = await delivery.retryDraftDelivery({
          userId: req.userId,
          draftId: req.params.id,
          version: getVersionFromRequest(req),
          actor: req.userEmail || String(req.userId),
          note: params.note,
          confirmNotSent: body.confirmNotSent === true || body.forceRetry === true,
        });
        return sendDeliveryResponse(res, result);
      }
      const draft = await service.retryDraft(params);
      return res.status(200).json({ success: true, data: draft });
    } catch (err) {
      return sendDraftError(res, err);
    }
  });

  return router;
}

const router = createDraftsRouter(defaultDraftService, protect, defaultDeliveryService);

module.exports = router;
module.exports.createDraftsRouter = createDraftsRouter;
