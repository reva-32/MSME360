'use strict';

/**
 * Register handlers that must be available in every job-worker process.
 * Keep this shared by the API server, dedicated worker and one-shot scheduler.
 */
const replyDraftService = require('./replyDraftService');

function registerJobHandlers(worker) {
  if (!worker || typeof worker.registerHandler !== 'function') {
    throw new Error('A job worker with registerHandler() is required.');
  }

  worker.registerHandler('ai_reply_draft', async (payload) => {
    if (!payload || !payload.tenantId || !payload.eventId) {
      throw new Error('ai_reply_draft job requires tenantId and eventId.');
    }
    return replyDraftService.generateReplyDraft({
      userId: payload.tenantId,
      eventId: payload.eventId,
      actor: 'MSME-360 Gmail AI agent',
    });
  });
}

module.exports = registerJobHandlers;
