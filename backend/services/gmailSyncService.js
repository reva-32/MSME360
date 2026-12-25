'use strict';

/**
 * Central Gmail synchronization service.
 *
 * Both Pub/Sub-triggered pushes (webhook + pull worker) and manual catch-up
 * syncs go through this module. It deliberately contains no AI/LLM calls:
 * classification belongs in a separate worker/step, never in the webhook
 * request path.
 *
 * Reliability rules:
 *  - Every page returned by Gmail history.list is consumed.
 *  - Messages are persisted before the tenant's history cursor moves past
 *    the history record that contains them.
 *  - A fetch/save failure leaves the cursor at the last fully saved record,
 *    so a retry resumes at the failed record instead of skipping it.
 *  - Duplicate delivery / retries are idempotent: Message writes are upserts
 *    and DecisionEvent has a unique (userId, content.gmailMessageId) index.
 */

const User = require('../models/user');
const Message = require('../models/Message');
const DecisionEvent = require('../models/DecisionEvent');
const Draft = require('../models/Draft');
const mongoose = require('mongoose');
const gmailService = require('./gmailService');
const { saveInboundMessage } = require('./inboxService');
const { extractEmail, extractName } = require('./providers/gmailClient');
const { filterMessage } = require('./messageFilter');
const { isBounceMessage } = require('../services/deliveryService');
const { isPlainObject } = require('../services/deliveryService');

function compareHistoryIds(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;

  const left = String(a);
  const right = String(b);

  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const leftBig = BigInt(left);
    const rightBig = BigInt(right);
    if (leftBig < rightBig) return -1;
    if (leftBig > rightBig) return 1;
    return 0;
  }

  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function normalizeClassification(emailData) {
  const subject = emailData.subject || '';
  // Never include attachment bytes or quoted conversation history in AI input.
  const body = emailData.aiText ?? emailData.cleanText ?? emailData.text ?? emailData.snippet ?? '';
  const text = `Subject: ${subject}\n${body}`;
  const summary = text.length > 60 ? `${text.slice(0, 57)}...` : text;

  return {
    category: 'Inquiry',
    priority: 'medium',
    summary,
  };
}

function normalizePriority(priority) {
  if (priority === 'high' || priority === 'medium' || priority === 'low') {
    return priority;
  }
  return null;
}

/**
 * Queue AI reply drafting only after the canonical inbound event is persisted.
 * The lazy worker import avoids the gmailSyncService <-> jobWorker cycle.
 */
async function enqueueReplyDraft(deps, tenantId, messageId) {
  // Unit tests inject fake models; they should exercise sync persistence
  // without reaching the production Mongo-backed job queue.
  if (deps.DecisionEvent !== DecisionEvent || mongoose.connection.readyState !== 1) {
    return null;
  }

  const event = await deps.DecisionEvent.findOne({
    userId: tenantId,
    'content.gmailMessageId': String(messageId),
  }).select('_id');

  if (!event?._id) return null;

  // A replay must never replace a draft the owner may have edited, approved,
  // rejected or sent. Failed jobs remain retryable because no draft exists yet.
  const existingDraft = await deps.Draft.findOne({
    userId: tenantId,
    eventId: String(event._id),
  }).select('_id');

  if (existingDraft) return null;

  const worker = deps.jobWorker || require('./jobWorker');
  const bucket = Math.floor(Date.now() / (5 * 60 * 1000));
  return worker.enqueueJob({
    type: 'ai_reply_draft',
    payload: { tenantId: String(tenantId), eventId: String(event._id) },
    dedupeKey: `ai_reply_draft:${tenantId}:${event._id}:${bucket}`,
    runAt: new Date(),
  });
}

function extractRecordMessages(record) {
  // Shape produced by gmailService.listHistory().
  if (Array.isArray(record.messages)) {
    return record.messages
      .map((m) => {
        if (typeof m === 'string') return { messageId: m };
        if (!m) return null;
        return { messageId: m.messageId || m.id, raw: m };
      })
      .filter((m) => m && m.messageId);
  }

  // Defensive support for raw Gmail history records.
  if (Array.isArray(record.messagesAdded)) {
    const result = [];
    for (const added of record.messagesAdded) {
      const message = added?.message || {};
      const labelIds = message.labelIds || [];
      if (!message.id) continue;
      if (labelIds.includes('SENT') || !labelIds.includes('INBOX')) continue;
      result.push({ messageId: message.id, raw: message });
    }
    return result;
  }

  return [];
}

function isExpiredHistoryError(err) {
  if (!err) return false;
  const status = err.code ?? err.status ?? err.response?.status;
  if (Number(status) === 404) return true;
  return /requested entity was not found|history.*(expired|too old)/i.test(
    String(err.message || '')
  );
}

async function resyncRecentInbox(deps, tenantId, tenantDoc, params) {
  const { startCursor, targetCursor, trigger, options } = params;

  if (typeof deps.gmailService.listRecentInboxMessageIds !== 'function') {
    throw new Error('[Gmail Sync] Gmail service does not support recent-inbox resync.');
  }

  console.warn(
    `[Gmail Sync] History cursor ${startCursor} expired for tenant ${tenantId}; ` +
      'resyncing recent inbox before advancing cursor.'
  );

  const messageIds = await deps.gmailService.listRecentInboxMessageIds(tenantId, {
    maxMessages: options.maxMessages,
  });

  let processed = 0;
  let saved = 0;
  let duplicates = 0;
  let filtered = 0;
  let currentMessageId = null;

  try {
    for (const entry of messageIds || []) {
      currentMessageId = typeof entry === 'string' ? entry : entry?.messageId || entry?.id;
      if (!currentMessageId) continue;

      const outcome = await saveMessage(deps, tenantId, currentMessageId, tenantDoc);
      currentMessageId = null;
      processed += 1;
      if (outcome.duplicate) {
        duplicates += 1;
      } else {
        saved += 1;
      }
      if (outcome.filtered) filtered += 1;
    }
  } catch (err) {
    const failedMessageId = err.messageId || currentMessageId || null;
    const syncError = new Error(
      `[Gmail Sync] Recent-inbox resync failed at message ${failedMessageId || 'unknown'} ` +
        `for tenant ${tenantId}: ${err.message}`
    );
    syncError.code = 'GMAIL_SYNC_RESYNC_FAILURE';
    syncError.cause = err;
    syncError.failedMessageId = failedMessageId;
    syncError.cursor = startCursor;
    syncError.result = {
      success: false,
      trigger,
      resynced: true,
      cursor: startCursor,
      processed,
      saved,
      duplicates,
      filtered,
      failedMessageId,
      error: err.message,
    };
    throw syncError;
  }

  // Only advance the cursor AFTER every message from the recent-inbox resync
  // has been persisted. If this step fails, the old cursor remains and the
  // whole resync is safely retried.
  let finalCursor = targetCursor != null ? String(targetCursor) : null;
  if (
    (!finalCursor || compareHistoryIds(finalCursor, startCursor) <= 0) &&
    typeof deps.gmailService.getCurrentHistoryId === 'function'
  ) {
    const current = await deps.gmailService.getCurrentHistoryId(tenantId);
    if (current != null) finalCursor = String(current);
  }

  if (!finalCursor) {
    throw new Error(
      `[Gmail Sync] Cannot advance cursor after recent-inbox resync for tenant ${tenantId}: current historyId unavailable.`
    );
  }

  await persistCursor(deps, tenantId, tenantDoc, finalCursor);

  console.log(
    `[Gmail Sync] Resynced recent inbox for tenant ${tenantId}: saved ${saved}, ` +
      `duplicates ${duplicates}, filtered ${filtered}, cursor ${finalCursor}.`
  );

  return {
    success: true,
    trigger,
    resynced: true,
    expiredCursor: startCursor,
    cursor: finalCursor,
    processed,
    saved,
    duplicates,
    filtered,
  };
}

function extractRecordHistoryId(record) {
  const id = record.historyId != null ? record.historyId : record.id;
  return id != null ? String(id) : null;
}

async function resolveTenant(deps, tenant) {
  if (!tenant) {
    throw new Error('[Gmail Sync] Tenant is required.');
  }

  const tenantId = typeof tenant === 'object' && tenant._id ? tenant._id : tenant;
  let tenantDoc = typeof tenant === 'object' ? tenant : null;

  if (
    (!tenantDoc || tenantDoc.lastGmailHistoryId === undefined) &&
    deps.User &&
    typeof deps.User.findById === 'function'
  ) {
    const fetched = await deps.User.findById(tenantId);
    if (fetched) tenantDoc = fetched;
  }

  if (!tenantDoc) {
    throw new Error(`[Gmail Sync] Tenant ${tenantId} not found.`);
  }

  return { tenantId, tenantDoc };
}

async function persistCursor(deps, tenantId, tenantDoc, cursor) {
  if (cursor == null) return;

  const value = String(cursor);
  await deps.User.findByIdAndUpdate(tenantId, { lastGmailHistoryId: value });

  if (tenantDoc && typeof tenantDoc === 'object') {
    tenantDoc.lastGmailHistoryId = value;
  }
}

async function createDecisionEvent(deps, tenantId, messageId, message, classification, tenantDoc = null) {
  // Preserve the lightweight fake-model contract used by isolated sync tests.
  if (deps.DecisionEvent !== DecisionEvent) {
    const content = {
      sender: message.sender || '',
      text: message.text || message.body || '',
      platform: 'gmail',
      provider: 'gmail',
      summary: classification?.summary || message.summary || '',
      category: classification?.category || message.category || 'Inquiry',
      priority: normalizePriority(classification?.priority || message.priority),
      gmailMessageId: String(messageId),
      providerMessageId: String(messageId),
      senderEmail: extractEmail(message.sender || message.replyTo || ''),
      subject: message.subject || '',
      threadId: message.threadId || null,
      rfcMessageId: message.rfcMessageId || null,
      references: message.references || null,
    };
    try {
      await deps.DecisionEvent.create({
        userId: tenantId,
        type: 'CUSTOMER_MSG',
        content,
        embedding: Array(384).fill(0),
      });
      return { duplicate: false };
    } catch (error) {
      if (error && error.code === 11000) return { duplicate: true };
      throw error;
    }
  }

  // Use the same canonical inbox ingestion path as Meta webhooks. It creates
  // the required CUSTOMER_MSG event + embedding, links the customer, and
  // retains Hindsight memory. The older direct insert omitted the required
  // embedding and used an invalid DecisionEvent type.
  const sender = message.sender || message.replyTo || '';
  const senderEmail = extractEmail(sender) || extractEmail(message.replyTo) || '';
  const senderName = extractName(sender);
  const result = await saveInboundMessage({
    userId: tenantId,
    provider: 'gmail',
    accountId: tenantDoc?.googleEmail || message.accountId || '',
    externalMessageId: String(messageId),
    senderId: senderEmail || sender,
    senderName,
    senderEmail,
    text: message.text || message.body || message.summary || '',
    subject: message.subject || '',
    timestamp: message.receivedAt || message.timestamp || new Date(),
    threadId: message.threadId || null,
    rfcMessageId: message.rfcMessageId || null,
    references: message.references || null,
    metadata: {
      category: classification?.category || message.category || 'Inquiry',
      priority: classification?.priority || message.priority || 'medium',
      summary: classification?.summary || message.summary || '',
    },
    raw: message.raw || null,
  });
  return { duplicate: Boolean(result?.duplicate), event: result?.event || null };
}

async function enqueueAttachmentOcrJobs(deps, tenantId, messageId, attachments = []) {
  // Production queue only: injected unit-test models must stay isolated.
  if (deps.Message !== Message || mongoose.connection.readyState !== 1) return [];
  const supported = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/tiff', 'application/pdf']);
  const candidates = (Array.isArray(attachments) ? attachments : []).filter((file) =>
    file?.attachmentId && supported.has(String(file.mimeType || '').toLowerCase())
    && Number(file.size || 0) <= 10 * 1024 * 1024
  );
  if (!candidates.length) return [];
  const worker = deps.jobWorker || require('./jobWorker');
  const queued = [];
  for (const file of candidates) {
    const key = `gmail_attachment_ocr:${tenantId}:${messageId}:${file.attachmentId}`;
    const result = await worker.enqueueJob({
      type: 'gmail_attachment_ocr',
      payload: {
        tenantId: String(tenantId),
        messageId: String(messageId),
        attachmentId: String(file.attachmentId),
        filename: String(file.filename || 'attachment').slice(0, 180),
        mimeType: String(file.mimeType || 'application/octet-stream'),
      },
      dedupeKey: key,
      runAt: new Date(),
    });
    queued.push({ attachmentId: file.attachmentId, created: Boolean(result.created) });
  }
  return queued;
}

async function saveMessage(deps, tenantId, messageId, tenantDoc = null) {
  const id = String(messageId);

  const existingMessage = await deps.Message.findOne({
    tenantId,
    platform: 'gmail',
    externalId: id,
  });

  const existingEvent = await deps.DecisionEvent.findOne({
    userId: tenantId,
    'content.gmailMessageId': id,
  });

  // Already saved and audited — nothing to fetch.
  if (existingMessage && existingEvent) {
    if (existingMessage.status !== 'filtered') {
      await enqueueReplyDraft(deps, tenantId, id);
      await enqueueAttachmentOcrJobs(deps, tenantId, id, existingMessage.attachments);
    }
    return {
      duplicate: true,
      messageId: id,
      filtered: existingMessage.status === 'filtered',
    };
  }

  // Filtered messages are intentionally stored in the inbox without a
  // DecisionEvent (so no downstream AI/customer/Hindsight work is triggered).
  if (existingMessage && !existingEvent && existingMessage.status === 'filtered') {
    return { duplicate: true, messageId: id, filtered: true };
  }

  // Crash/retry happened after the Message write but before the audit event.
  // Complete the audit record without fetching or classifying again.
  if (existingMessage && !existingEvent) {
    try {
      await createDecisionEvent(
        deps,
        tenantId,
        id,
        existingMessage,
        {
          category: existingMessage.category,
          priority: existingMessage.priority,
          summary: existingMessage.summary,
        },
        tenantDoc
      );
      await enqueueReplyDraft(deps, tenantId, id);
      await enqueueAttachmentOcrJobs(deps, tenantId, id, existingMessage.attachments);
    } catch (err) {
      err.messageId = id;
      throw err;
    }
    return { duplicate: true, messageId: id, recovered: true, filtered: false };
  }

  // Fetch is required whenever the Message itself is not stored yet. This
  // also repairs the rarer reverse partial state (event exists, message gone).
  let emailData;
  try {
    emailData = await deps.gmailService.fetchMessageById(tenantId, id);
  } catch (err) {
    err.messageId = id;
    throw err;
  }

  // Run the filter BEFORE any classification/AI/customer/Hindsight step.
  const filterDecision = filterMessage(emailData, {
    tenant: tenantDoc,
  });

  const classification = filterDecision.filtered
    ? {
        category: 'Filtered',
        priority: 'low',
        summary: `Filtered: ${filterDecision.reason}`,
      }
    : existingEvent && existingEvent.content
      ? {
          category: existingEvent.content.category,
          priority: existingEvent.content.priority,
          summary: existingEvent.content.summary,
        }
      : normalizeClassification(emailData);

  const cleanText =
    emailData.aiText ?? emailData.cleanText ?? emailData.text ?? emailData.snippet ?? '';
  const fullText = emailData.text ?? emailData.cleanText ?? emailData.snippet ?? '';

  const filterFields = filterDecision.filtered
    ? {
        filterDecision,
        filterCategory: filterDecision.category,
        filterReason: filterDecision.reason,
        filterReasonCode: filterDecision.reasonCode,
      }
    : {};

  const messageFields = {
    tenantId,
    platform: 'gmail',
    externalId: id,
    sender: emailData.from || 'Unknown Sender',
    replyTo: emailData.replyRecipient || emailData.replyTo || emailData.fromAddress || null,
    subject: emailData.subject || 'No Subject',
    text: cleanText,
    body: fullText,
    threadId: emailData.threadId || null,
    rfcMessageId: emailData.rfcMessageId || null,
    inReplyTo: emailData.inReplyTo || null,
    references: emailData.references || null,
    attachments: Array.isArray(emailData.attachments) ? emailData.attachments : [],
    receivedAt: new Date(),
    raw: emailData.rawPayload,
    direction: 'inbound',
    status: filterDecision.filtered ? 'filtered' : 'pending',
    category: classification.category,
    priority: normalizePriority(classification.priority) || (filterDecision.filtered ? 'low' : 'medium'),
    summary: classification.summary,
    ...filterFields,
  };

let savedMessage;
  try {
    // Idempotent on retry: an existing message is left untouched.
    savedMessage = await deps.Message.findOneAndUpdate(
      { tenantId, platform: 'gmail', externalId: id },
      { $setOnInsert: messageFields },
      { upsert: true, new: true }
    );
  } catch (err) {
    err.messageId = id;
    throw err;
  }

  if (!filterDecision.filtered && !existingEvent) {
    try {
      const eventResult = await createDecisionEvent(
        deps,
        tenantId,
        id,
        savedMessage || messageFields,
        classification,
        tenantDoc
      );
      if (eventResult?.duplicate) {
        return { duplicate: true, messageId: id, filtered: false };
      }
      await enqueueReplyDraft(deps, tenantId, id);
    } catch (err) {
      err.messageId = id;
      throw err;
    }
  }

  if (!filterDecision.filtered) {
    await enqueueAttachmentOcrJobs(deps, tenantId, id, messageFields.attachments);
  }

  // Bounce detection: if this inbound message is a bounce notification,
  // find the matching sent delivery and mark it failed with bounce metadata.
  if (!filterDecision.filtered && isBounceMessage(savedMessage || messageFields)) {
    try {
      const bounceMatched = await markBounceForMessage({
        tenantId,
        messageId: id,
        draftModel: deps.Draft,
      });
      if (bounceMatched) {
        // Also update the message status to reflect bounce.
        try {
          await deps.Message.findOneAndUpdate(
            { tenantId, platform: 'gmail', externalId: id },
            { $set: { status: 'bounced', bouncedAt: new Date() } },
            { new: true }
          );
        } catch (_) {
          // Non-critical; bounce status on message is best-effort.
        }
      }
    } catch (err) {
      // Bounce marking failure should not block the normal sync path.
      console.error(`[Gmail Sync] Bounce marking failed for message ${id}:`, err.message);
    }
  }

  return {
    duplicate: false,
    messageId: id,
    filtered: filterDecision.filtered,
    filterDecision,
  };
}

async function listHistoryRecords(deps, tenantId, startCursor) {
  if (typeof deps.gmailService.listHistory === 'function') {
    return deps.gmailService.listHistory(tenantId, startCursor);
  }

  // Backwards-compatible fallback for callers that only provide the old
  // listNewMessageIds helper.
  const ids = await deps.gmailService.listNewMessageIds(tenantId, startCursor);
  return (ids || []).map((messageId) => ({
    historyId: null,
    messages: [{ messageId }],
  }));
}

async function syncGmailHistoryWithDeps(deps, tenant, newHistoryId, options = {}) {
  const { tenantId, tenantDoc } = await resolveTenant(deps, tenant);
  const trigger = options.trigger || (newHistoryId != null ? 'push' : 'manual');

  // First-ever sync: there is no cursor to diff from. Record the baseline and
  // wait for the next change instead of replaying the entire mailbox.
  if (!tenantDoc.lastGmailHistoryId) {
    let baseline = newHistoryId != null ? String(newHistoryId) : null;

    if (!baseline && typeof deps.gmailService.getCurrentHistoryId === 'function') {
      baseline = await deps.gmailService.getCurrentHistoryId(tenantId);
    }

    if (!baseline) {
      throw new Error(`[Gmail Sync] Unable to initialize history cursor for tenant ${tenantId}.`);
    }

    await persistCursor(deps, tenantId, tenantDoc, baseline);
    console.log(`[Gmail Sync] Baseline historyId set to ${baseline} for tenant ${tenantId}.`);

    return {
      success: true,
      trigger,
      baseline: true,
      cursor: baseline,
      processed: 0,
      saved: 0,
      duplicates: 0,
    };
  }

  let startCursor = String(tenantDoc.lastGmailHistoryId);
  let targetCursor = newHistoryId != null ? String(newHistoryId) : null;

  if (!targetCursor && typeof deps.gmailService.getCurrentHistoryId === 'function') {
    targetCursor = await deps.gmailService.getCurrentHistoryId(tenantId);
    if (targetCursor != null) targetCursor = String(targetCursor);
  }

  // Read every page before processing so pagination failures also leave the
  // cursor untouched. If Gmail says the starting cursor is expired (404), do
  // a safe recent-inbox resync instead of silently jumping to the newest id.
  let records;
  try {
    records = await listHistoryRecords(deps, tenantId, startCursor);
  } catch (err) {
    if (isExpiredHistoryError(err)) {
      return resyncRecentInbox(deps, tenantId, tenantDoc, {
        startCursor,
        targetCursor,
        trigger,
        options,
      });
    }
    throw err;
  }

  let cursor = startCursor;
  let processed = 0;
  let saved = 0;
  let duplicates = 0;
  let filtered = 0;

  for (const record of records) {
    const recordHistoryId = extractRecordHistoryId(record);
    const messages = extractRecordMessages(record);

    let currentMessageId = null;
    try {
      for (const entry of messages) {
        currentMessageId = entry.messageId;
        const outcome = await saveMessage(
          deps,
          tenantId,
          entry.messageId,
          tenantDoc
        );
        currentMessageId = null;
        processed += 1;
        if (outcome.duplicate) {
          duplicates += 1;
        } else {
          saved += 1;
        }
        if (outcome.filtered) filtered += 1;
      }
    } catch (err) {
      const failedMessageId = err.messageId || currentMessageId || null;
      const syncError = new Error(
        `[Gmail Sync] Failed to process message ${failedMessageId || 'unknown'} ` +
          `for tenant ${tenantId}: ${err.message}`
      );
      syncError.code = 'GMAIL_SYNC_PARTIAL_FAILURE';
      syncError.cause = err;
      syncError.failedMessageId = failedMessageId;
      syncError.failedHistoryId = recordHistoryId;
      syncError.cursor = cursor;
      syncError.result = {
        success: false,
        trigger,
        cursor,
        processed,
        saved,
        duplicates,
        filtered,
        failedMessageId,
        failedHistoryId: recordHistoryId,
        error: err.message,
      };
      throw syncError;
    }

    // The record is fully persisted; only now is it safe to move past it.
    if (recordHistoryId != null && compareHistoryIds(recordHistoryId, cursor) > 0) {
      await persistCursor(deps, tenantId, tenantDoc, recordHistoryId);
      cursor = String(recordHistoryId);
    }
  }

  // Once every returned history record is saved, advance to the push/manual
  // target if it is ahead of the last record we saw.
  if (targetCursor != null && compareHistoryIds(targetCursor, cursor) > 0) {
    await persistCursor(deps, tenantId, tenantDoc, targetCursor);
    cursor = String(targetCursor);
  }

  console.log(
    `[Gmail Sync] Tenant ${tenantId}: saved ${saved}, duplicates ${duplicates}, ` +
      `filtered ${filtered}, cursor ${cursor}.`
  );

  return {
    success: true,
    trigger,
    baseline: false,
    cursor,
    processed,
    saved,
    duplicates,
    filtered,
  };
}

async function markBounceForMessage({ tenantId, messageId, draftModel }) {
  const DraftModel = draftModel || Draft;
  if (!DraftModel || typeof DraftModel.findOne !== 'function') return false;

  const draftFilter = {
    userId: tenantId,
    $or: [
      { messageId },
      { 'deliveryAttemptsLog.messageId': messageId },
    ],
  };

  let query = DraftModel.findOne(draftFilter);
  if (query && typeof query.lean === 'function') query = query.lean();
  const draft = await query;
  if (!draft) return false;

  const now_ = new Date();
  const dm = draft.deliveryMeta;
  const meta = dm && typeof dm === 'object'
    ? {
        ...dm,
        state: 'failed',
        customerDelivered: false,
        readConfirmation: false,
        failedAt: now_.toISOString(),
        errorCode: 'BOUNCE_CONFIRMED',
        error: 'Bounce confirmed via inbound notification',
        bounce: true,
      }
    : {
        state: 'failed',
        customerDelivered: false,
        readConfirmation: false,
        failedAt: now_.toISOString(),
        errorCode: 'BOUNCE_CONFIRMED',
        error: 'Bounce confirmed via inbound notification',
        bounce: true,
      };

  const update = await DraftModel.updateOne(
    { _id: draft._id, userId: tenantId },
    {
      $set: {
        status: 'failed',
        lastAttemptAt: now_,
        lastError: 'Bounce confirmed via inbound notification',
        deliveryMeta: meta,
      },
      $push: {
        deliveryAttemptsLog: {
          attempt: (draft.deliveryAttemptsLog ? draft.deliveryAttemptsLog.length : 0) + 1,
          at: now_,
          error: 'Bounce confirmed via inbound notification',
          errorCode: 'BOUNCE_CONFIRMED',
          statusBefore: draft.status,
          statusAfter: 'failed',
          deliveryKey: draft.deliveryKey,
          messageId: draft.messageId,
          reconciled: false,
          bounce: true,
        },
      },
    }
  );
  return Boolean(update && (update.modifiedCount === 1 || update.nModified === 1));
}

function createGmailSyncService(overrides = {}) {
  const deps = {
    User,
    Message,
    DecisionEvent,
    Draft,
    gmailService,
    ...overrides,
  };

  async function syncGmailHistory(tenant, newHistoryId, options = {}) {
    return syncGmailHistoryWithDeps(deps, tenant, newHistoryId, options);
  }

  async function syncFromPush(tenant, historyId) {
    return syncGmailHistoryWithDeps(deps, tenant, historyId, { trigger: 'push' });
  }

  async function syncManual(tenant) {
    return syncGmailHistoryWithDeps(deps, tenant, null, { trigger: 'manual' });
  }

  async function syncGmailForTenant(tenant, options = {}) {
    if (typeof options === 'string' || typeof options === 'number') {
      return syncGmailHistoryWithDeps(deps, tenant, options, { trigger: 'push' });
    }

    const opts = options || {};
    if (opts.historyId != null) {
      return syncGmailHistoryWithDeps(deps, tenant, opts.historyId, {
        ...opts,
        trigger: opts.trigger || 'push',
      });
    }

    return syncGmailHistoryWithDeps(deps, tenant, null, {
      ...opts,
      trigger: opts.trigger || 'manual',
    });
  }

  return {
    syncGmailHistory,
    syncFromPush,
    syncManual,
    syncGmailForTenant,
    syncGmailManual: syncManual,
  };
}

const defaultService = createGmailSyncService();

module.exports = {
  ...defaultService,
  createGmailSyncService,
  compareHistoryIds,
  isExpiredHistoryError,
};
