'use strict';

const defaultService = require('../services/replyDraftService');

function sendError(res, err) {
  const status =
    err && Number.isInteger(err.statusCode)
      ? err.statusCode
      : err && Number.isInteger(err.status)
        ? err.status
        : 500;
  const payload = {
    success: false,
    message: (err && err.message) || 'Draft generation failed.',
  };
  if (err && err.code) payload.code = err.code;
  if (status >= 500) payload.error = (err && err.message) || 'Internal server error.';
  return res.status(status).json(payload);
}

function createGenerateDraftHandler(service = defaultService) {
  return async function generateDraft(req, res) {
    try {
      const draft = await service.generateReplyDraft({
        userId: req.user && req.user.id,
        eventId: req.params.eventId,
        actor: (req.user && req.user.email) || String((req.user && req.user.id) || ''),
      });
      return res.status(201).json({
        success: true,
        message: 'Reply draft generated.',
        data: draft,
        draft,
        analysis: draft && typeof draft === 'object' ? draft.analysis || null : null,
      });
    } catch (err) {
      console.error('[ReplyDraftController]', err && err.message ? err.message : err);
      return sendError(res, err);
    }
  };
}

const generateDraft = createGenerateDraftHandler();

module.exports = {
  generateDraft,
  createGenerateDraftHandler,
};
