'use strict';

/**
 * Register handlers that must be available in every job-worker process.
 * Keep this shared by the API server, dedicated worker and one-shot scheduler.
 */
const replyDraftService = require('./replyDraftService');
const gmailSyncService = require('./gmailSyncService');
const gmailService = require('./gmailService');
const sheetsSyncService = require('./sheetsSyncService');

function registerJobHandlers(worker) {
  if (!worker || typeof worker.registerHandler !== 'function') {
    throw new Error('A job worker with registerHandler() is required.');
  }

  worker.registerHandler('gmail_sync', async (payload) => {
    if (!payload || !payload.tenantId) {
      throw new Error('gmail_sync job requires tenantId.');
    }
    const options = { trigger: payload.trigger || 'worker' };
    if (payload.historyId != null) options.historyId = String(payload.historyId);
    return gmailSyncService.syncGmailForTenant(String(payload.tenantId), options);
  });

  worker.registerHandler('gmail_watch_renew', async (payload) => {
    if (!payload || !payload.tenantId) {
      throw new Error('gmail_watch_renew job requires tenantId.');
    }
    return gmailService.setupPubSubWatch(String(payload.tenantId));
  });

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
  worker.registerHandler('sheets_inventory_pull', async (payload) => {
    if (!payload || !payload.tenantId) {
      throw new Error('sheets_inventory_pull job requires tenantId.');
    }
    return sheetsSyncService.pullTenantInventory(payload.tenantId);
  });

  worker.registerHandler('gmail_attachment_ocr', async (payload) => {
    if (!payload || !payload.tenantId || !payload.messageId || !payload.attachmentId) {
      throw new Error('gmail_attachment_ocr job requires tenantId, messageId and attachmentId.');
    }
    // Load Tesseract/sharp only when an attachment OCR job is actually run.
    return require('./gmailAttachmentOcrService').processGmailAttachment(payload);
  });

}

module.exports = registerJobHandlers;
