'use strict';

const defaultDraftModel = require('../models/Draft');
const defaultUserModel = require('../models/user');
const defaultMessageModel = require('../models/Message');
const defaultEventModel = require('../models/DecisionEvent');

const CUSTOM_DELIVERY_HEADER = 'X-MSME360-Delivery-Key';
const GMAIL_ACCEPTANCE = 'gmail_api_accepted';
const RECONCILIATION_HEADERS = ['Message-ID', 'X-Google-Original-Message-ID', CUSTOM_DELIVERY_HEADER];

class DeliveryServiceError extends Error {
  constructor(message, code = 'DELIVERY_ERROR', statusCode = 500, details = {}) {
    super(message);
    this.name = 'DeliveryServiceError';
    this.code = code;
    this.statusCode = Number.isInteger(statusCode) ? statusCode : 500;
    if (details && typeof details === 'object') Object.assign(this, details);
    if (Error.captureStackTrace) Error.captureStackTrace(this, DeliveryServiceError);
  }
}

/**
 * Phase 4: the single outbound-reply delivery service.
 *
 * Every reply sent on behalf of a tenant — whether an approved AI draft or a
 * manual reply from the Smart Inbox — must pass through this module. No route
 * or controller should call `gmail.users.messages.send` directly.
 *
 * Reliability rules
 * -----------------
 *  1. An approved draft is claimed atomically (`approved -> sending`) before
 *     any Gmail API call. Concurrent approvals race on this conditional update;
 *     only the winner may send.
 *  2. A deterministic RFC 5322 Message-ID and a deterministic delivery key are
 *     persisted on the draft before sending. Retries reuse the same identity.
 *  3. Gmail `messages.send` acceptance means Gmail accepted the message for
 *     delivery. It is NOT proof that the customer received or read it. Status
 *     `sent` in this system therefore means "accepted by Gmail API".
 *  4. A timeout / network-ambiguous failure is reconciled by searching Gmail
 *     for the deterministic Message-ID before any retry. If the result cannot
 *     be verified, the draft is marked `unconfirmed` and is never blindly
 *     retried.
 *
 * Gmail custom Message-ID limitation
 * ----------------------------------
 * We could not perform a live Gmail send in this environment. Gmail's send
 * docs only promise RFC 2822 raw MIME + threading headers; public reports and
 * issue trackers conflict on whether Gmail preserves caller-supplied
 * `Message-ID` headers. Some report well-formed `<id@domain>` values are
 * preserved; others report Gmail overwrites/normalizes them (sometimes keeping
 * the original in `X-Google-Original-Message-ID`). We therefore:
 *   - emit a strict angle-bracketed RFC 5322 Message-ID,
 *   - also persist and send `X-MSME360-Delivery-Key`,
 *   - reconcile via `rfc822msgid:<id>` search AND a recent-SENT metadata scan
 *     for Message-ID / X-Google-Original-Message-ID / X-MSME360-Delivery-Key,
 *   - fail safe to `unconfirmed` instead of pretending reconciliation works.
 */

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !value._bsontype;
}

function isModelUsable(Model, explicitlyProvided = false) {
  if (!Model) return false;
  if (explicitlyProvided) return true;
  return (
    typeof Model.findOne === 'function' ||
    typeof Model.findById === 'function' ||
    typeof Model.create === 'function'
  );
}

function isBounceMessage(message) {
  if (!message || typeof message !== 'object') return false;

  const headers = {};
  for (const source of [message.headers, message.payload?.headers]) {
    if (Array.isArray(source)) {
      for (const entry of source) {
        if (!entry || typeof entry.name !== 'string') continue;
        headers[entry.name.toLowerCase()] = sanitizeHeaderValue(entry.value);
      }
    } else if (source && typeof source === 'object') {
      for (const [name, value] of Object.entries(source)) {
        headers[name.toLowerCase()] = sanitizeHeaderValue(value);
      }
    }
  }

  const subject = sanitizeHeaderValue(message.subject || headers.subject || '');
  const contentType = String(headers['content-type'] || '').toLowerCase();
  const action = String(headers.action || '').toLowerCase();
  const status = String(headers.status || '').toLowerCase();
  const diagnostic = String(headers['diagnostic-code'] || '').toLowerCase();
  const finalRecipient = String(headers['final-recipient'] || '').toLowerCase();
  const body = [
    message.text,
    message.body,
    message.cleanText,
    message.snippet,
  ].filter((part) => typeof part === 'string').join('\n').toLowerCase();

  const structuredFailure =
    action === 'failed' ||
    /^5\./.test(status) ||
    /\b5\d\d\b/.test(diagnostic) ||
    Boolean(finalRecipient && (action === 'failed' || /^5\./.test(status))) ||
    (/multipart\/report/.test(contentType) && /delivery-status/.test(contentType));

  if (structuredFailure) return true;

  const bounceSubject =
    /delivery status notification|undelivered mail|mail delivery failed|delivery failure|returned mail|non[- ]delivery report|failure notice|delivery has failed/i.test(subject);
  const bounceBody =
    /final-recipient:|diagnostic-code:|action:\s*failed|status:\s*5\.[0-9.]+|could not be delivered|was not delivered|returned to sender|address not found|mailbox unavailable|user unknown|550 5\./i.test(body);

  return bounceSubject && bounceBody;
}

function toPlain(doc) {
  if (!doc) return null;
  if (typeof doc.toObject === 'function') {
    try {
      return doc.toObject();
    } catch (_) {
      return doc;
    }
  }
  return doc;
}

function idToString(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.toString === 'function') return value.toString();
  return String(value);
}

function requireUserId(userId) {
  const normalized = idToString(userId);
  if (!normalized || !normalized.trim()) {
    throw new DeliveryServiceError('userId is required for tenant-scoped delivery.', 'USER_ID_REQUIRED', 400);
  }
  return normalized.trim();
}

function requireDraftId(value) {
  const normalized = idToString(value);
  if (!normalized || !normalized.trim()) {
    throw new DeliveryServiceError('draftId is required.', 'DRAFT_ID_REQUIRED', 400);
  }
  return normalized.trim();
}

function normalizeDeliveryParams(input, second, third) {
  if (typeof input === 'string') {
    const extra = isPlainObject(third) ? third : {};
    return {
      ...extra,
      userId: input,
      draftId: second !== undefined ? second : extra.draftId,
      id: second !== undefined ? second : extra.id,
    };
  }
  if (isPlainObject(input)) return { ...input };
  return {};
}

function sanitizeHeaderValue(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r?\n[ \t]+/g, ' ').replace(/[\r\n]+/g, ' ').trim();
}

function normalizeEmail(value) {
  if (value === null || value === undefined) return null;
  const extracted = extractEmailAddress(value);
  if (extracted) return extracted.toLowerCase();
  const text = sanitizeHeaderValue(value);
  const match = text.match(/[^\s<>@,;]+@[^\s<>@,;]+/);
  return match ? match[0].toLowerCase() : null;
}

function normalizeDomain(domain) {
  const raw = sanitizeHeaderValue(domain).toLowerCase().replace(/^@+/, '');
  if (!raw || raw.length > 253) return null;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(raw)) return null;
  return raw;
}

function domainFromEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes('@')) return null;
  return normalizeDomain(normalized.split('@').pop());
}

function sha256Hex(value) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function buildDeliveryKey(input, maybeDraftId) {
  if (isPlainObject(input)) {
    const material =
      input.seed ||
      [
        input.userId != null ? idToString(input.userId) : '',
        input.draftId != null ? idToString(input.draftId) : input.id != null ? idToString(input.id) : '',
        input.clientRequestId || input.idempotencyKey || '',
      ].join(':');
    const prefix = input.prefix || (input.draftId || input.id ? 'msme360-draft' : 'msme360-manual');
    return `${prefix}-${sha256Hex(material || 'empty').slice(0, 32)}`;
  }
  const material = maybeDraftId !== undefined ? `${input}:${maybeDraftId}` : String(input || 'empty');
  return `msme360-${sha256Hex(material).slice(0, 32)}`;
}

function buildMessageId(input, maybeDraftId, maybeDomain) {
  let material;
  let domain = 'msme360.local';
  if (isPlainObject(input)) {
    material =
      input.seed ||
      [
        input.userId != null ? idToString(input.userId) : '',
        input.draftId != null ? idToString(input.draftId) : input.id != null ? idToString(input.id) : '',
        input.deliveryKey || input.clientRequestId || input.idempotencyKey || '',
      ].join(':');
    domain = normalizeDomain(input.domain) || domainFromEmail(input.senderEmail || input.from) || 'msme360.local';
  } else if (maybeDraftId !== undefined) {
    material = `${input}:${maybeDraftId}`;
    domain = normalizeDomain(maybeDomain) || 'msme360.local';
  } else {
    material = String(input || 'empty');
  }
  const hash = sha256Hex(material || 'empty').slice(0, 32);
  return `<msme360.${hash}@${domain}>`;
}

function generateMessageId(input, maybeDraftId, maybeDomain) {
  return buildMessageId(input, maybeDraftId, maybeDomain);
}

function normalizeRfcMessageId(value) {
  const text = sanitizeHeaderValue(value);
  if (!text) return null;
  const bracket = text.match(/<([^<>]+)>/);
  if (bracket) {
    const inner = bracket[1].trim();
    return inner.includes('@') ? `<${inner}>` : null;
  }
  if (text.includes('@') && !/\s/.test(text)) return `<${text}>`;
  return null;
}

function collectMessageIds(...values) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const text = sanitizeHeaderValue(raw);
    if (!text) return;
    const matches = [...text.matchAll(/<([^<>]+)>/g)].map((m) => m[1]);
    const candidates = matches.length ? matches : text.split(/\s+/);
    for (const candidate of candidates) {
      const normalized = normalizeRfcMessageId(candidate);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(normalized);
    }
  };
  for (const value of values) {
    if (Array.isArray(value)) value.forEach(add);
    else add(value);
  }
  return ids;
}

function encodeSubjectHeader(subject) {
  const text = sanitizeHeaderValue(subject);
  if (!text) return 'No Subject';
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function encodeRaw(raw) {
  return Buffer.from(String(raw), 'utf8').toString('base64url');
}

function composeRawEmail(input = {}) {
  const from = sanitizeHeaderValue(input.from) || 'me';
  const to = normalizeEmail(input.to) || sanitizeHeaderValue(input.to);
  if (!to) {
    throw new DeliveryServiceError('A valid recipient email is required.', 'DELIVERY_RECIPIENT_MISSING', 400);
  }
  const subject = encodeSubjectHeader(input.subject || 'No Subject');
  const messageId = normalizeRfcMessageId(input.messageId || buildMessageId(input));
  if (!messageId) {
    throw new DeliveryServiceError('A valid RFC 5322 Message-ID is required.', 'INVALID_MESSAGE_ID', 400);
  }
  const inReplyTo = normalizeRfcMessageId(input.inReplyTo);
  const references = collectMessageIds(input.references, inReplyTo).join(' ');
  const deliveryKey = sanitizeHeaderValue(input.deliveryKey || input[CUSTOM_DELIVERY_HEADER] || '');
  const dateValue = input.date ? new Date(input.date) : new Date();
  const date = Number.isNaN(dateValue.getTime()) ? new Date().toUTCString() : dateValue.toUTCString();
  const body = String(input.body ?? '').replace(/\r?\n/g, '\r\n');

  const lines = [
    `From: ${from}`,
    `To: ${to}`,
  ];
  if (input.cc) lines.push(`Cc: ${sanitizeHeaderValue(input.cc)}`);
  if (input.bcc) lines.push(`Bcc: ${sanitizeHeaderValue(input.bcc)}`);
  lines.push(`Subject: ${subject}`);
  lines.push(`Date: ${date}`);
  lines.push(`Message-ID: ${messageId}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) lines.push(`References: ${references}`);
  if (deliveryKey) lines.push(`${CUSTOM_DELIVERY_HEADER}: ${deliveryKey}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 8bit');
  lines.push('');
  lines.push(body);

  const raw = lines.join('\r\n');
  return {
    raw,
    encodedRaw: encodeRaw(raw),
    messageId,
    inReplyTo: inReplyTo || null,
    references: references || null,
    deliveryKey: deliveryKey || null,
    recipient: to,
    from,
    subject: sanitizeHeaderValue(input.subject || 'No Subject'),
  };
}

function buildRawMessage(input) {
  return composeRawEmail(input).raw;
}

function buildRawEmail(input) {
  return composeRawEmail(input);
}

function errorMessage(err) {
  if (!err) return 'Unknown error';
  return String(err.message || err).slice(0, 1000);
}

function errorStatus(err) {
  if (!err) return null;
  const candidates = [
    err.response?.status,
    err.response?.statusCode,
    err.status,
    err.statusCode,
    err.code,
  ];
  for (const candidate of candidates) {
    const num = Number(candidate);
    if (Number.isInteger(num) && num >= 100 && num <= 599) return num;
  }
  return null;
}

function isAmbiguousSendError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '').toUpperCase();
  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  if (
    [
      'ETIMEDOUT',
      'ESOCKETTIMEDOUT',
      'ECONNRESET',
      'ECONNABORTED',
      'EPIPE',
      'EAI_AGAIN',
      'ENOTFOUND',
      'UND_ERR_SOCKET',
      'UND_ERR_CONNECT_TIMEOUT',
      'ABORTERROR',
      'TIMEOUTERROR',
    ].includes(code)
  ) {
    return true;
  }
  if (/timeout|timed out|socket hang up|network error|connection reset|request aborted/.test(message)) {
    return true;
  }
  const status = errorStatus(err);
  return status === 408 || status === 409 || status === 429 || (status !== null && status >= 500);
}

function isRateLimitError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '').toUpperCase();
  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  if (code === '429' || /rate.?limit/i.test(message) || /quota.?exceeded/i.test(message)) {
    return true;
  }
  const status = errorStatus(err);
  return status === 429 || (/403/.test(String(status)) && (/rate.?limit/i.test(message) || /user.?rate.?limit/i.test(message)));
}

function exponentialBackoff(attempt, { baseDelayMs = 250, maxDelayMs = 8000, multiplier = 2 } = {}) {
  const delay = baseDelayMs * Math.pow(multiplier, attempt);
  return Math.min(delay, maxDelayMs);
}

function isOAuthError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '').toUpperCase();
  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  if (code === '401' || /invalid_grant/i.test(message) || /revoked/i.test(message) || /reauth/i.test(message) || /reconnect/i.test(message)) {
    return true;
  }
  const status = errorStatus(err);
  return status === 401;
}

function isGmailLike(value) {
  return Boolean(value && value.users && value.users.messages);
}

function extractGmailListItems(response) {
  const data = response && response.data && typeof response.data === 'object'
    ? response.data
    : response || {};
  const items = Array.isArray(data.messages)
    ? data.messages
    : Array.isArray(data.items)
      ? data.items
      : [];
  return items.filter((item) => item && typeof item === 'object' && item.id);
}

function deliveryEnvelope({ status, messageId, deliveryKey, providerMessageId, providerThreadId, recipientEmail, threadId, reconciled, uncertainty, errorCode }) {
  return {
    state: status,
    status,
    acceptance: status === 'sent' ? 'gmail_api_accepted' : null,
    gmailAccepted: status === 'sent',
    customerDelivered: false,
    readConfirmation: false,
    readReceipt: false,
    messageId: messageId || null,
    deliveryKey: deliveryKey || null,
    providerMessageId: providerMessageId || null,
    threadId: providerThreadId || threadId || null,
    recipient: recipientEmail || null,
    reconciled: Boolean(reconciled),
    uncertain: Boolean(uncertainty),
    errorCode: errorCode || null,
  };
}

function draftOutcome(draft, extras = {}) {
  const plain = toPlain(draft) || {};
  const status = plain.status;
  const envelope = deliveryEnvelope({
    status,
    messageId: plain.messageId,
    deliveryKey: plain.deliveryKey,
    providerMessageId: plain.providerMessageId,
    providerThreadId: plain.providerThreadId,
    recipientEmail: plain.recipientEmail,
    threadId: plain.providerThreadId,
    reconciled: plain.deliveryMeta?.reconciled,
    uncertainty: status === 'unconfirmed',
    errorCode: plain.deliveryMeta?.errorCode || null,
  });
  return {
    ...plain,
    success: status === 'sent',
    deliveryState: status,
    delivery: envelope,
    ...extras,
  };
}

function extractEmailAddress(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  const match = trimmed.match(/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/);
  return match ? match[0] : null;
}

/** Atomic conditional update on draft document. */
async function atomicUpdate(filter, update) {
  const Model = draftModel();
  if (typeof Model.findOneAndUpdate === 'function') {
    const doc = await Model.findOneAndUpdate(filter, update, { new: true });
    return toPlain(doc);
  }
  if (typeof Model.updateOne === 'function') {
    const result = await Model.updateOne(filter, update);
    const modified =
      result && (result.modifiedCount === 1 || result.nModified === 1 || result.matchedCount === 1);
    if (!modified) return null;
    const lookup = { _id: filter._id, userId: filter.userId };
    const doc = await Model.findOne(lookup);
    return toPlain(doc);
  }
  throw new DeliveryServiceError('Draft model does not support atomic updates.', 'DRAFT_MODEL_UNAVAILABLE', 500);
}

/** History entry for draft status changes. */
function historyEntry({ action, fromStatus, toStatus, fromVersion, toVersion, actor, note, changes, at }) {
  return {
    action,
    fromStatus,
    toStatus,
    status: toStatus,
    fromVersion,
    toVersion,
    version: toVersion,
    actor: actor ? String(actor) : null,
    note: note ? String(note) : null,
    changes: changes || null,
    at,
  };
}

/** Load user document, checking reconnect state. */
async function loadUser(userId) {
  const normalized = idToString(userId);
  if (!normalized || !normalized.trim()) {
    throw new DeliveryServiceError('userId is required for tenant-scoped delivery.', 'USER_ID_REQUIRED', 400);
  }
  if (isPlainObject(deps.user)) return deps.user;
  const usable = isModelUsable(deps.UserModel, userModelExplicit);
  if (!usable) {
    if (hasDirectSender) return null;
    throw new DeliveryServiceError(
      'Gmail account is not connected. Please reconnect Gmail in Settings.',
      'GMAIL_RECONNECT_REQUIRED',
      400
    );
  }
  const Model = deps.UserModel;
  let query = typeof Model.findById === 'function' ? Model.findById(userId) : null;
  if (query && typeof query.select === 'function') {
    query = query.select('+googleAccessToken +googleRefreshToken');
  }
  const doc = query ? await query : null;
  return toPlain(doc);
}

/** Resolve sender identity for delivery. */
async function resolveIdentity({ userId, params = {} }) {
  let user = await loadUser(userId);
  const senderOverride = normalizeEmail(params.senderEmail || params.from);
  if (!user && !hasDirectSender) {
    throw new DeliveryServiceError(
      'Your Gmail account is not connected. Please navigate to Settings and link your Google account first.',
      'GMAIL_RECONNECT_REQUIRED',
      400
    );
  }
  if (user && user.gmailReconnectRequired && !hasDirectSender) {
    throw new DeliveryServiceError(
      'Gmail must be reconnected before replies can be sent.',
      'GMAIL_RECONNECT_REQUIRED',
      400
    );
  }
  const senderEmail = senderOverride || normalizeEmail(user?.googleEmail);
  return {
    user,
    senderEmail,
    fromHeader: senderEmail || (user ? 'me' : senderOverride || 'me'),
  };
}

/** Check if a Gmail-like response structure. */
function isGmailLike(value) {
  return Boolean(value && value.users && value.users.messages);
}

/** Resolve Gmail client from deps. */
async function resolveGmailClient({ userId, user, params = {} }) {
  if (deps.gmail) {
    if (isGmailLike(deps.gmail)) return deps.gmail;
    if (typeof deps.gmail === 'function') {
      return callGmailProvider(deps.gmail, userId, user);
    }
  }
  if (deps.gmailClient) {
    if (isGmailLike(deps.gmailClient)) return deps.gmailClient;
    if (typeof deps.gmailClient === 'function') {
      return callGmailProvider(deps.gmailClient, userId, user);
    }
  }
  if (typeof deps.getGmailClient === 'function') {
    return callGmailProvider(deps.getGmailClient, userId, user);
  }
  if (typeof deps.gmailFactory === 'function') {
    const client = await deps.gmailFactory({ userId, user, params });
    if (isGmailLike(client)) return client;
  }
  const getOAuth =
    deps.getOAuth2ClientForTenant ||
    overrides.getOAuth2ClientForTenant ||
    gmailService.getOAuth2ClientForTenant;
  if (typeof getOAuth !== 'function') {
    throw new DeliveryServiceError('Gmail OAuth client is unavailable.', 'GMAIL_CLIENT_UNAVAILABLE', 500);
  }
  const auth = await getOAuth(userId);
  if (typeof deps.createGmailClient === 'function') {
    const client = await deps.createGmailClient(auth, { userId, user });
    if (isGmailLike(client)) return client;
  }
  const google = deps.google || require('googleapis').google;
  return google.gmail({ version: 'v1', auth });
}

/** Find event by ID. */
async function findEvent(userId, eventId) {
  if (!eventId || !isModelUsable(deps.EventModel, eventModelExplicit)) return null;
  const Model = deps.EventModel;
  if (typeof Model.findOne !== 'function') return null;
  try {
    let event = await Model.findOne({ _id: eventId, userId });
    if (!event) event = await Model.findOne({ userId, 'content.gmailMessageId': String(eventId) });
    return toPlain(event);
  } catch (err) {
    if (err && (err.name === 'CastError' || err.code === 'CAST_ERROR')) return null;
    throw err;
  }
}

/** Find message for event. */
async function findMessageForEvent(userId, event, eventId) {
  if (!isModelUsable(deps.MessageModel, messageModelExplicit)) return null;
  const Model = deps.MessageModel;
  if (typeof Model.findOne !== 'function') return null;
  const gmailId = event?.content?.gmailMessageId;
  if (gmailId) {
    const byExternal = await Model.findOne({ tenantId: userId, externalId: String(gmailId) });
    if (byExternal) return toPlain(byExternal);
    const byMessageExternal = await Model.findOne({ tenantId: userId, externalId: String(eventId) });
    if (byMessageExternal) return toPlain(byMessageExternal);
  }
  if (eventId) {
    try {
      const byId = await Model.findOne({ _id: eventId, tenantId: userId });
      if (byId) return toPlain(byId);
    } catch (err) {
      if (!err || (err.name !== 'CastError' && err.code !== 'CAST_ERROR')) throw err;
    }
    try {
      const byIdString = await Model.findOne({ _id: String(eventId), tenantId: userId });
      if (byIdString) return toPlain(byIdString);
    } catch (err) {
      if (!err || (err.name !== 'CastError' && err.code !== 'CAST_ERROR')) throw err;
    }
  }
  return null;
}

/** Resolve draft context (recipient, body, subject, thread, etc.). */
async function resolveDraftContext({ userId, draft, params = {} }) {
  let event = null;
  let message = null;
  if (draft.eventId) {
    event = await findEvent(userId, draft.eventId);
    if (event) message = await findMessageForEvent(userId, event, draft.eventId);
  }
  if (!message && isModelUsable(deps.MessageModel, messageModelExplicit)) {
    const Model = deps.MessageModel;
    if (typeof Model.findOne === 'function') {
      if (draft.eventId) {
        message = await findMessageForEvent(userId, null, draft.eventId);
      }
      if (!message && draft.conversationId) {
        const byThread = await Model.findOne({
          tenantId: userId,
          threadId: String(draft.conversationId),
        });
        if (byThread) message = toPlain(byThread);
      }
    }
  }

  const m = message || {};
  const content = isPlainObject(event?.content) ? event.content : {};
  const explicitRecipient = params.recipientEmail || params.to || draft.recipientEmail || draft.replyTo || content.sender || null;
  const recipientSource =
    explicitRecipient ||
    m.replyTo ||
    m.replyRecipient ||
    draft.replyTo ||
    content.sender ||
    draft.sender ||
    null;
  const recipientEmail = normalizeEmail(recipientSource);
  if (!recipientEmail) {
    throw new DeliveryServiceError(
      'No valid reply recipient could be resolved for this draft.',
      'DELIVERY_RECIPIENT_MISSING',
      400
    );
  }

  const bodySource =
    params.replyText !== undefined
      ? params.replyText
      : params.finalText !== undefined
        ? params.finalText
        : typeof draft.finalText === 'string' && draft.finalText.trim()
          ? draft.finalText
          : draft.aiText;
  if (typeof bodySource !== 'string' || !bodySource.trim()) {
    throw new DeliveryServiceError('Draft has no reply text to send.', 'DELIVERY_BODY_EMPTY', 400);
  }

  const threadId =
    params.threadId ||
    m.threadId ||
    draft.providerThreadId ||
    draft.threadId ||
    draft.conversationId ||
    content.threadId ||
    null;
  const rawSubject = params.subject ?? draft.subject ?? m.subject ?? content.subject ?? 'No Subject';
  const subject = /^\s*re\s*:/i.test(sanitizeHeaderValue(rawSubject))
    ? sanitizeHeaderValue(rawSubject)
    : `Re: ${sanitizeHeaderValue(rawSubject) || 'No Subject'}`;

  const inboundRfcId = normalizeRfcMessageId(
    params.inReplyTo || m.rfcMessageId || content.rfcMessageId || draft.rfcMessageId
  );
  const references = collectMessageIds(
    params.references || draft.references || m.references,
    inboundRfcId
  ).join(' ');

  return {
    recipientEmail,
    body: bodySource,
    subject,
    threadId: threadId ? String(threadId) : null,
    inReplyTo: inboundRfcId,
    references: references || null,
    inboundMessage: m,
  };
}

/** Find manual inbound message. */
async function findManualInboundMessage(userId, params = {}) {
  if (!isModelUsable(deps.MessageModel, messageModelExplicit)) return null;
  const Model = deps.MessageModel;
  if (typeof Model.findOne !== 'function') return null;

  if (params.eventId) {
    const event = await findEvent(userId, params.eventId);
    if (event) {
      const message = await findMessageForEvent(userId, event, params.eventId);
      if (message) return message;
    }
  }
  if (params.inboundMessageId) {
    try {
      const byId = await Model.findOne({ _id: params.inboundMessageId, tenantId: userId });
      if (byId) return toPlain(byId);
    } catch (_) {
    }
    const byExternal = await Model.findOne({ tenantId: userId, externalId: String(params.inboundMessageId) });
    if (byExternal) return toPlain(byExternal);
  }
  if (params.threadId) {
    const byThread = await Model.findOne({ tenantId: userId, threadId: String(params.threadId) });
    if (byThread) return toPlain(byThread);
  }
  return null;
}

/** Search sent messages by Message-ID for reconciliation. */
async function searchSentMessages({ gmail, messageId, deliveryKey, maxRecent = 25 }) {
  const result = {
    query: messageId ? `rfc822msgid:${messageId}` : null,
    matches: [],
    errors: [],
    fallbackScanned: 0,
    searchedAt: new Date(),
  };
  if (!gmail || !gmail.users || !gmail.users.messages || typeof gmail.users.messages.list !== 'function') {
    result.errors.push('Gmail messages.list is unavailable for reconciliation.');
    result.uncertain = true;
    return result;
  }

  const seen = new Set();
  const inspect = async (candidate, { trustQuery = false } = {}) => {
    if (!candidate || !candidate.id || seen.has(candidate.id)) return;
    seen.add(candidate.id);
    let metadata = null;
    let metadataError = null;
    if (typeof gmail.users.messages.get === 'function') {
      try {
        metadata = await gmail.users.messages.get({
          userId: 'me',
          id: candidate.id,
          format: 'metadata',
          metadataHeaders: RECONCILIATION_HEADERS,
        });
      } catch (err) {
        metadataError = errorMessage(err);
        result.errors.push(`Gmail metadata read failed for ${candidate.id}: ${metadataError}`);
      }
    }
    const headers = headerMapFromMessage(metadata);
    const matchedBy = matchDeliveryHeaders(headers, { messageId, deliveryKey });
    if (trustQuery || matchedBy) {
      result.matches.push({
        id: candidate.id,
        threadId: candidate.threadId || metadata?.data?.threadId || metadata?.threadId || null,
        matchedBy: matchedBy || (trustQuery ? 'Message-ID' : 'rfc822msgid'),
        headers,
      });
    }
  };

  let queryCandidates = [];
  if (result.query) {
    try {
      const response = await gmail.users.messages.list({
        userId: 'me',
        q: result.query,
        maxResults: 10,
      });
      queryCandidates = extractGmailListItems(response);
    } catch (err) {
      result.errors.push(`Gmail Message-ID search failed: ${errorMessage(err)}`);
    }
  }
  for (const candidate of queryCandidates) {
    await inspect(candidate, { trustQuery: true });
  }

  if (result.matches.length === 0 && typeof gmail.users.messages.list === 'function') {
    try {
      const response = await gmail.users.messages.list({
        userId: 'me',
        labelIds: ['SENT'],
        maxResults: maxRecent,
      });
      const sentCandidates = extractGmailListItems(response);
      result.fallbackScanned = sentCandidates.length;
      for (const candidate of sentCandidates) {
        await inspect(candidate, { trustQuery: false });
      }
    } catch (err) {
      result.errors.push(`Gmail recent-SENT reconciliation scan failed: ${errorMessage(err)}`);
    }
  }

  result.uncertain = result.matches.length === 0 && result.errors.length > 0;
  return result;
}

/** Reconcile a prior send outcome by searching Gmail. */
async function reconcileSearch({ gmail, messageId, deliveryKey }) {
  const search = await searchSentMessages({ gmail, messageId, deliveryKey });
  if (search.matches.length === 1) {
    return {
      found: true,
      multiple: false,
      match: search.matches[0],
      search,
    };
  }
  if (search.matches.length > 1) {
    return {
      found: false,
      multiple: true,
      match: null,
      search,
    };
  }
  return {
    found: false,
    multiple: false,
    match: null,
    search,
  };
}

/** Build raw MIME message for send. */
function composeRawEmail(input = {}) {
  const from = sanitizeHeaderValue(input.from) || 'me';
  const to = normalizeEmail(input.to) || sanitizeHeaderValue(input.to);
  if (!to) {
    throw new DeliveryServiceError('A valid recipient email is required.', 'DELIVERY_RECIPIENT_MISSING', 400);
  }
  const subject = encodeSubjectHeader(input.subject || 'No Subject');
  const messageId = normalizeRfcMessageId(input.messageId || buildMessageId(input));
  if (!messageId) {
    throw new DeliveryServiceError('A valid RFC 5322 Message-ID is required.', 'INVALID_MESSAGE_ID', 400);
  }
  const inReplyTo = normalizeRfcMessageId(input.inReplyTo);
  const references = collectMessageIds(input.references, inReplyTo).join(' ');
  const deliveryKey = sanitizeHeaderValue(input.deliveryKey || input[CUSTOM_DELIVERY_HEADER] || '');
  const dateValue = input.date ? new Date(input.date) : new Date();
  const date = Number.isNaN(dateValue.getTime()) ? new Date().toUTCString() : dateValue.toUTCString();
  const body = String(input.body ?? '').replace(/\r?\n/g, '\r\n');

  const lines = [
    `From: ${from}`,
    `To: ${to}`,
  ];
  if (input.cc) lines.push(`Cc: ${sanitizeHeaderValue(input.cc)}`);
  if (input.bcc) lines.push(`Bcc: ${sanitizeHeaderValue(input.bcc)}`);
  lines.push(`Subject: ${subject}`);
  lines.push(`Date: ${date}`);
  lines.push(`Message-ID: ${messageId}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) lines.push(`References: ${references}`);
  if (deliveryKey) lines.push(`${CUSTOM_DELIVERY_HEADER}: ${deliveryKey}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 8bit');
  lines.push('');
  lines.push(body);

  const raw = lines.join('\r\n');
  return {
    raw,
    encodedRaw: encodeRaw(raw),
    messageId,
    inReplyTo: inReplyTo || null,
    references: references || null,
    deliveryKey: deliveryKey || null,
    recipient: to,
    from,
    subject: sanitizeHeaderValue(input.subject || 'No Subject'),
  };
}

/** Build raw message string. */
function buildRawMessage(input) {
  return composeRawEmail(input).raw;
}

/** Build raw email object. */
function buildRawEmail(input) {
  return composeRawEmail(input);
}

/** Extract error message from error object. */
function errorMessage(err) {
  if (!err) return 'Unknown error';
  return String(err.message || err).slice(0, 1000);
}

/** Extract numeric status code from error. */
function errorStatus(err) {
  if (!err) return null;
  const candidates = [
    err.response?.status,
    err.response?.statusCode,
    err.status,
    err.statusCode,
    err.code,
  ];
  for (const candidate of candidates) {
    const num = Number(candidate);
    if (Number.isInteger(num) && num >= 100 && num <= 599) return num;
  }
  return null;
}

/** Rate-limit error detection. */
function isRateLimitError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '').toUpperCase();
  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  if (code === '429' || /rate.?limit/i.test(message) || /quota.?exceeded/i.test(message)) {
    return true;
  }
  const status = errorStatus(err);
  return status === 429 || (/403/.test(String(status)) && (/rate.?limit/i.test(message) || /user.?rate.?limit/i.test(message)));
}

/** Exponential backoff delay in ms. */
function exponentialBackoff(attempt, { baseDelayMs = 250, maxDelayMs = 8000, multiplier = 2 } = {}) {
  const delay = baseDelayMs * Math.pow(multiplier, attempt);
  return Math.min(delay, maxDelayMs);
}

/** OAuth error detection. */
function isOAuthError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '').toUpperCase();
  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  if (code === '401' || /invalid_grant/i.test(message) || /revoked/i.test(message) || /reauth/i.test(message) || /reconnect/i.test(message)) {
    return true;
  }
  const status = errorStatus(err);
  return status === 401;
}

/** Create the delivery service with injected dependencies. */
function createDeliveryService(overrides = {}) {
  const hasOverride = (key) => hasOwn(overrides, key);

  const deps = {
    DraftModel: hasOverride('DraftModel')
      ? overrides.DraftModel
      : hasOverride('Draft')
        ? overrides.Draft
        : defaultDraftModel,
    UserModel: hasOverride('UserModel')
      ? overrides.UserModel
      : hasOverride('User')
        ? overrides.User
        : defaultUserModel,
    MessageModel: hasOverride('MessageModel')
      ? overrides.MessageModel
      : hasOverride('Message')
        ? overrides.Message
        : defaultMessageModel,
    EventModel: hasOverride('EventModel')
      ? overrides.EventModel
      : hasOverride('DecisionEvent')
        ? overrides.DecisionEvent
        : defaultEventModel,
    now: overrides.now || overrides.clock || (() => new Date()),
    logger: overrides.logger || console,
    ...overrides,
  };

  const draftModelExplicit = hasOverride('DraftModel') || hasOverride('Draft');
  const userModelExplicit = hasOverride('UserModel') || hasOverride('User');
  const messageModelExplicit = hasOverride('MessageModel') || hasOverride('Message');
  const eventModelExplicit = hasOverride('EventModel') || hasOverride('DecisionEvent');
  const hasDirectSender = Boolean(
    overrides.gmail ||
      overrides.gmailClient ||
      overrides.getGmailClient ||
      overrides.gmailFactory ||
      overrides.createGmailClient ||
      overrides.sendEmail
  );

  function now() {
    const value = typeof deps.now === 'function' ? deps.now() : new Date();
    return value instanceof Date ? new Date(value) : new Date(value || Date.now());
  }

  function draftModel() {
    if (!isModelUsable(deps.DraftModel, draftModelExplicit)) {
      throw new DeliveryServiceError('Draft model is not configured.', 'DRAFT_MODEL_UNAVAILABLE', 500);
    }
    return deps.DraftModel;
  }

  async function findDraft(userId, draftId) {
    const Model = draftModel();
    if (typeof Model.findOne !== 'function') {
      throw new DeliveryServiceError('Draft model does not support lookups.', 'DRAFT_MODEL_UNAVAILABLE', 500);
    }
    const doc = await Model.findOne({ _id: draftId, userId });
    return toPlain(doc);
  }

  async function findDraftById(userId, draftId) {
    const Model = draftModel();
    if (typeof Model.findById !== 'function') {
      throw new DeliveryServiceError('Draft model does not support findById.', 'DRAFT_MODEL_UNAVAILABLE', 500);
    }
    const doc = await Model.findById(draftId);
    return toPlain(doc);
  }

  async function atomicUpdate(filter, update) {
    const Model = draftModel();
    if (typeof Model.findOneAndUpdate === 'function') {
      const doc = await Model.findOneAndUpdate(filter, update, { new: true });
      return toPlain(doc);
    }
    if (typeof Model.updateOne === 'function') {
      const result = await Model.updateOne(filter, update);
      const modified =
        result && (result.modifiedCount === 1 || result.nModified === 1 || result.matchedCount === 1);
      if (!modified) return null;
      const lookup = { _id: filter._id, userId: filter.userId };
      const doc = await Model.findOne(lookup);
      return toPlain(doc);
    }
    throw new DeliveryServiceError('Draft model does not support atomic updates.', 'DRAFT_MODEL_UNAVAILABLE', 500);
  }

  function historyEntry({ action, fromStatus, toStatus, fromVersion, toVersion, actor, note, changes, at }) {
    return {
      action,
      fromStatus,
      toStatus,
      status: toStatus,
      fromVersion,
      toVersion,
      version: toVersion,
      actor: actor ? String(actor) : null,
      note: note ? String(note) : null,
      changes: changes || null,
      at,
    };
  }

  async function loadUser(userId) {
    if (isPlainObject(deps.user)) return deps.user;
    const usable = isModelUsable(deps.UserModel, userModelExplicit);
    if (!usable) {
      if (hasDirectSender) return null;
      throw new DeliveryServiceError(
        'Gmail account is not connected. Please reconnect Gmail in Settings.',
        'GMAIL_RECONNECT_REQUIRED',
        400
      );
    }
    const Model = deps.UserModel;
    let query = typeof Model.findById === 'function' ? Model.findById(userId) : null;
    if (query && typeof query.select === 'function') {
      query = query.select('+googleAccessToken +googleRefreshToken');
    }
    const doc = query ? await query : null;
    return toPlain(doc);
  }

  /** Resolve sender identity for delivery. */
  async function resolveIdentity({ userId, params = {} }) {
    let user = await loadUser(userId);
    const senderOverride = normalizeEmail(params.senderEmail || params.from);
    if (!user && !hasDirectSender) {
      throw new DeliveryServiceError(
        'Your Gmail account is not connected. Please navigate to Settings and link your Google account first.',
        'GMAIL_RECONNECT_REQUIRED',
        400
      );
    }
    if (user && user.gmailReconnectRequired && !hasDirectSender) {
      throw new DeliveryServiceError(
        'Gmail must be reconnected before replies can be sent.',
        'GMAIL_RECONNECT_REQUIRED',
        400
      );
    }
    const senderEmail = senderOverride || normalizeEmail(user?.googleEmail);
    return {
      user,
      senderEmail,
      fromHeader: senderEmail || (user ? 'me' : senderOverride || 'me'),
    };
  }

  function isGmailLike(value) {
    return Boolean(value && value.users && value.users.messages);
  }

  async function callGmailProvider(fn, userId, user) {
    let firstError = null;
    try {
      const result = await fn({ userId, tenantId: userId, user });
      if (isGmailLike(result)) return result;
    } catch (err) {
      firstError = err;
    }
    try {
      const result = await fn(userId, { userId, user });
      if (isGmailLike(result)) return result;
    } catch (err) {
      if (!firstError) firstError = err;
    }
    throw (
      firstError ||
      new DeliveryServiceError('Gmail client provider did not return a Gmail client.', 'GMAIL_CLIENT_UNAVAILABLE', 500)
    );
  }

  async function resolveGmailClient({ userId, user, params = {} }) {
    if (deps.gmail) {
      if (isGmailLike(deps.gmail)) return deps.gmail;
      if (typeof deps.gmail === 'function') {
        return callGmailProvider(deps.gmail, userId, user);
      }
    }
    if (deps.gmailClient) {
      if (isGmailLike(deps.gmailClient)) return deps.gmailClient;
      if (typeof deps.gmailClient === 'function') {
        return callGmailProvider(deps.gmailClient, userId, user);
      }
    }
    if (typeof deps.getGmailClient === 'function') {
      return callGmailProvider(deps.getGmailClient, userId, user);
    }
    if (typeof deps.gmailFactory === 'function') {
      const client = await deps.gmailFactory({ userId, user, params });
      if (isGmailLike(client)) return client;
    }
    const getOAuth =
      deps.getOAuth2ClientForTenant ||
      overrides.getOAuth2ClientForTenant ||
      gmailService.getOAuth2ClientForTenant;
    if (typeof getOAuth !== 'function') {
      throw new DeliveryServiceError('Gmail OAuth client is unavailable.', 'GMAIL_CLIENT_UNAVAILABLE', 500);
    }
    const auth = await getOAuth(userId);
    if (typeof deps.createGmailClient === 'function') {
      const client = await deps.createGmailClient(auth, { userId, user });
      if (isGmailLike(client)) return client;
    }
    const google = deps.google || require('googleapis').google;
    return google.gmail({ version: 'v1', auth });
  }

  async function findEvent(userId, eventId) {
    if (!eventId || !isModelUsable(deps.EventModel, eventModelExplicit)) return null;
    const Model = deps.EventModel;
    if (typeof Model.findOne !== 'function') return null;
    try {
      let event = await Model.findOne({ _id: eventId, userId });
      if (!event) event = await Model.findOne({ userId, 'content.gmailMessageId': String(eventId) });
      return toPlain(event);
    } catch (err) {
      if (err && (err.name === 'CastError' || err.code === 'CAST_ERROR')) return null;
      throw err;
    }
  }

  async function findMessageForEvent(userId, event, eventId) {
    if (!isModelUsable(deps.MessageModel, messageModelExplicit)) return null;
    const Model = deps.MessageModel;
    if (typeof Model.findOne !== 'function') return null;
    const gmailId = event?.content?.gmailMessageId;
    if (gmailId) {
      const byExternal = await Model.findOne({ tenantId: userId, externalId: String(gmailId) });
      if (byExternal) return toPlain(byExternal);
      const byMessageExternal = await Model.findOne({ tenantId: userId, externalId: String(eventId) });
      if (byMessageExternal) return toPlain(byMessageExternal);
    }
    if (eventId) {
      try {
        const byId = await Model.findOne({ _id: eventId, tenantId: userId });
        if (byId) return toPlain(byId);
      } catch (err) {
        if (!err || (err.name !== 'CastError' && err.code !== 'CAST_ERROR')) throw err;
      }
      try {
        const byIdString = await Model.findOne({ _id: String(eventId), tenantId: userId });
        if (byIdString) return toPlain(byIdString);
      } catch (err) {
        if (!err || (err.name !== 'CastError' && err.code !== 'CAST_ERROR')) throw err;
      }
    }
    return null;
  }

  async function resolveDraftContext({ userId, draft, params = {} }) {
    let event = null;
    let message = null;
    if (draft.eventId) {
      event = await findEvent(userId, draft.eventId);
      if (event) message = await findMessageForEvent(userId, event, draft.eventId);
    }
    if (!message && isModelUsable(deps.MessageModel, messageModelExplicit)) {
      const Model = deps.MessageModel;
      if (typeof Model.findOne === 'function') {
        if (draft.eventId) {
          message = await findMessageForEvent(userId, null, draft.eventId);
        }
        if (!message && draft.conversationId) {
          const byThread = await Model.findOne({
            tenantId: userId,
            threadId: String(draft.conversationId),
          });
          if (byThread) message = toPlain(byThread);
        }
      }
    }

    const m = message || {};
    const content = isPlainObject(event?.content) ? event.content : {};
    const explicitRecipient = params.recipientEmail || params.to || draft.recipientEmail || draft.replyTo || null;
    const recipientSource =
      explicitRecipient ||
      m.replyTo ||
      m.replyRecipient ||
      content.replyTo ||
      content.sender ||
      draft.sender ||
      null;
    const recipientEmail = normalizeEmail(recipientSource);
    if (!recipientEmail) {
      throw new DeliveryServiceError(
        'No valid reply recipient could be resolved for this draft.',
        'DELIVERY_RECIPIENT_MISSING',
        400
      );
    }

    const bodySource =
      params.replyText !== undefined
        ? params.replyText
        : params.finalText !== undefined
          ? params.finalText
          : typeof draft.finalText === 'string' && draft.finalText.trim()
            ? draft.finalText
            : draft.aiText;
    if (typeof bodySource !== 'string' || !bodySource.trim()) {
      throw new DeliveryServiceError('Draft has no reply text to send.', 'DELIVERY_BODY_EMPTY', 400);
    }

    const threadId =
      params.threadId ||
      m.threadId ||
      draft.providerThreadId ||
      draft.threadId ||
      draft.conversationId ||
      content.threadId ||
      null;
    const rawSubject = params.subject ?? draft.subject ?? m.subject ?? content.subject ?? 'No Subject';
    const subject = /^\s*re\s*:/i.test(sanitizeHeaderValue(rawSubject))
      ? sanitizeHeaderValue(rawSubject)
      : `Re: ${sanitizeHeaderValue(rawSubject) || 'No Subject'}`;

    const inboundRfcId = normalizeRfcMessageId(
      params.inReplyTo || m.rfcMessageId || content.rfcMessageId || draft.rfcMessageId
    );
    const references = collectMessageIds(
      params.references || draft.references || m.references,
      inboundRfcId
    ).join(' ');

    return {
      recipientEmail,
      body: bodySource,
      subject,
      threadId: threadId ? String(threadId) : null,
      inReplyTo: inboundRfcId,
      references: references || null,
      inboundMessage: m,
    };
  }

  async function findManualInboundMessage(userId, params = {}) {
    if (!isModelUsable(deps.MessageModel, messageModelExplicit)) return null;
    const Model = deps.MessageModel;
    if (typeof Model.findOne !== 'function') return null;

    if (params.eventId) {
      const event = await findEvent(userId, params.eventId);
      if (event) {
        const message = await findMessageForEvent(userId, event, params.eventId);
        if (message) return message;
      }
    }
    if (params.inboundMessageId) {
      try {
        const byId = await Model.findOne({ _id: params.inboundMessageId, tenantId: userId });
        if (byId) return toPlain(byId);
      } catch (_) {
      }
      const byExternal = await Model.findOne({ tenantId: userId, externalId: String(params.inboundMessageId) });
      if (byExternal) return toPlain(byExternal);
    }
    if (params.threadId) {
      const byThread = await Model.findOne({ tenantId: userId, threadId: String(params.threadId) });
      if (byThread) return toPlain(byThread);
    }
    return null;
  }

  async function searchSentMessages({ gmail, messageId, deliveryKey, maxRecent = 25 }) {
    const result = {
      query: messageId ? `rfc822msgid:${messageId}` : null,
      matches: [],
      errors: [],
      fallbackScanned: 0,
      searchedAt: now(),
    };
    if (!gmail || !gmail.users || !gmail.users.messages || typeof gmail.users.messages.list !== 'function') {
      result.errors.push('Gmail messages.list is unavailable for reconciliation.');
      result.uncertain = true;
      return result;
    }

    const seen = new Set();
    const inspect = async (candidate, { trustQuery = false } = {}) => {
      if (!candidate || !candidate.id || seen.has(candidate.id)) return;
      seen.add(candidate.id);
      let metadata = null;
      let metadataError = null;
      if (typeof gmail.users.messages.get === 'function') {
        try {
          metadata = await gmail.users.messages.get({
            userId: 'me',
            id: candidate.id,
            format: 'metadata',
            metadataHeaders: RECONCILIATION_HEADERS,
          });
        } catch (err) {
          metadataError = errorMessage(err);
          result.errors.push(`Gmail metadata read failed for ${candidate.id}: ${metadataError}`);
        }
      }
      const headers = headerMapFromMessage(metadata);
      const matchedBy = matchDeliveryHeaders(headers, { messageId, deliveryKey });
      if (trustQuery || matchedBy) {
        result.matches.push({
          id: candidate.id,
          threadId: candidate.threadId || metadata?.data?.threadId || metadata?.threadId || null,
          matchedBy: matchedBy || (trustQuery ? 'Message-ID' : 'rfc822msgid'),
          headers,
        });
      }
    };

    let queryCandidates = [];
    if (result.query) {
      try {
        const response = await gmail.users.messages.list({
          userId: 'me',
          q: result.query,
          maxResults: 10,
        });
        queryCandidates = extractGmailListItems(response);
      } catch (err) {
        result.errors.push(`Gmail Message-ID search failed: ${errorMessage(err)}`);
      }
    }
    for (const candidate of queryCandidates) {
      await inspect(candidate, { trustQuery: true });
    }

    if (result.matches.length === 0 && typeof gmail.users.messages.list === 'function') {
      try {
        const response = await gmail.users.messages.list({
          userId: 'me',
          labelIds: ['SENT'],
          maxResults: maxRecent,
        });
        const sentCandidates = extractGmailListItems(response);
        result.fallbackScanned = sentCandidates.length;
        for (const candidate of sentCandidates) {
          await inspect(candidate, { trustQuery: false });
        }
      } catch (err) {
        result.errors.push(`Gmail recent-SENT reconciliation scan failed: ${errorMessage(err)}`);
      }
    }

    result.uncertain = result.matches.length === 0 && result.errors.length > 0;
    return result;
  }

  async function reconcileSearch({ gmail, messageId, deliveryKey }) {
    const search = await searchSentMessages({ gmail, messageId, deliveryKey });
    if (search.matches.length === 1) {
      return {
        found: true,
        multiple: false,
        match: search.matches[0],
        search,
      };
    }
    if (search.matches.length > 1) {
      return {
        found: false,
        multiple: true,
        match: null,
        search,
      };
    }
    return {
      found: false,
      multiple: false,
      match: null,
      search,
    };
  }

  function headerMapFromMessage(messageData) {
    const data = messageData && messageData.data && typeof messageData.data === 'object'
      ? messageData.data
      : messageData || {};
    const payload = data.payload || data.message?.payload || {};
    const headers = Array.isArray(payload.headers)
      ? payload.headers
      : Array.isArray(data.headers)
        ? data.headers
        : [];
    const map = {};
    for (const header of headers) {
      if (!header) continue;
      const name = typeof header === 'string' ? header.split(':')[0] : header.name || header[0];
      const value = typeof header === 'string'
        ? header.slice(header.indexOf(':') + 1)
        : header.value !== undefined
          ? header.value
          : header[1];
      if (typeof name !== 'string' || !name.trim()) continue;
      const key = name.trim().toLowerCase();
      if (!(key in map)) map[key] = sanitizeHeaderValue(value);
    }
    return map;
  }

  function compareMessageId(a, b) {
    const left = normalizeRfcMessageId(a);
    const right = normalizeRfcMessageId(b);
    if (left && right) return left.toLowerCase() === right.toLowerCase();
    const l = sanitizeHeaderValue(a).toLowerCase();
    const r = sanitizeHeaderValue(b).toLowerCase();
    return Boolean(l && r && l === r);
  }

  function matchDeliveryHeaders(headers, { messageId, deliveryKey }) {
    if (!headers || typeof headers !== 'object') return null;
    if (messageId && compareMessageId(headers['message-id'], messageId)) return 'Message-ID';
    if (messageId && compareMessageId(headers['x-google-original-message-id'], messageId)) {
      return 'X-Google-Original-Message-ID';
    }
    if (
      deliveryKey &&
      sanitizeHeaderValue(headers['x-msme360-delivery-key']).toLowerCase() ===
        sanitizeHeaderValue(deliveryKey).toLowerCase()
    ) {
      return CUSTOM_DELIVERY_HEADER;
    }
    return null;
  }

  /** @internal - Record a delivery attempt in the draft's attempt log. */
  async function recordAttempt(draftId, userId, { error, errorCode, statusBefore, statusAfter, deliveryKey, messageId, bounce }) {
    const Draft = draftModel();
    const attemptEntry = {
      attempt: 1,
      at: new Date(),
      error: error || null,
      errorCode: errorCode || null,
      statusBefore: statusBefore || null,
      statusAfter: statusAfter || null,
      deliveryKey: deliveryKey || null,
      messageId: messageId || null,
      reconciled: false,
      bounce: !!bounce,
    };
    const updated = await atomicUpdate(
      { _id: draftId, userId },
      {
        $push: { deliveryAttemptsLog: attemptEntry },
        $inc: { deliveryAttempts: 1 },
      }
    );
    return updated;
  }

  /** Finalize a draft with a new status, preserving attempt log. */
  async function finalizeDraft({
    userId,
    draftId,
    fromStatus,
    toStatus,
    draftVersion,
    setFields = {},
    action,
    actor,
    note,
    errorCode = null,
    at,
    pushFields = {},
  }) {
    const nextVersion = (Number.isInteger(draftVersion) && draftVersion > 0 ? draftVersion : 1) + 1;
    const filter = { _id: draftId, userId, status: fromStatus };
    const update = {
      $set: {
        ...setFields,
        status: toStatus,
        updatedAt: at,
      },
      $inc: { version: 1 },
      $push: {
        ...pushFields,
        history: historyEntry({
          action,
          fromStatus,
          toStatus,
          fromVersion: draftVersion,
          toVersion: nextVersion,
          actor,
          note,
          changes: { lastError: true, delivery: true },
          at,
        }),
      },
    };
    let updated = await atomicUpdate(filter, update);
    if (!updated) {
      const latest = await findDraft(userId, draftId);
      if (!latest) throw new DeliveryServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
      if (latest.status === toStatus) return latest;
      throw new DeliveryServiceError(
        `Draft delivery state changed concurrently (expected ${fromStatus}, found ${latest.status}).`,
        'DELIVERY_STATE_CONFLICT',
        409,
        { currentStatus: latest.status, currentVersion: latest.version, errorCode }
      );
    }
    return updated;
  }

  /** Finalize a send as `sent` (Gmail API accepted). */
  async function finalizeSent({
    userId,
    draftId,
    claimed,
    providerMessageId,
    providerThreadId,
    recipientEmail,
    messageId,
    deliveryKey,
    threadId,
    reconciled,
    reconciliationMeta,
    actor,
    at,
  }) {
    const meta = {
      ...(isPlainObject(claimed.deliveryMeta) ? claimed.deliveryMeta : {}),
      state: 'sent',
      gmailAcceptance: 'gmail_api_accepted',
      gmailAcceptedAt: at.toISOString(),
      customerDelivered: false,
      readConfirmation: false,
      reconciled: Boolean(reconciled),
      reconciliation: reconciliationMeta || null,
      errorCode: null,
    };
    const updated = await finalizeDraft({
      userId,
      draftId,
      fromStatus: claimed.status,
      toStatus: 'sent',
      draftVersion: claimed.version,
      setFields: {
        providerMessageId: providerMessageId || null,
        providerThreadId: providerThreadId || threadId || null,
        recipientEmail,
        messageId,
        deliveryKey,
        sentAt: at,
        lastAttemptAt: at,
        lastError: null,
        deliveryMeta: meta,
      },
      action: reconciled ? 'delivery_reconciled_sent' : 'delivery_sent',
      actor,
      note: reconciled
        ? 'Gmail search confirmed the timed-out send was accepted; marked sent (Gmail acceptance, not customer delivery/read).'
        : 'Gmail API accepted the message; marked sent (not customer delivery/read confirmation).',
      at,
    });
    return draftOutcome(updated, {
      acceptedByGmail: true,
      reconciled: Boolean(reconciled),
      reconciliation: reconciliationMeta || null,
    });
  }

  /** Finalize a send as `failed`. */
  async function finalizeFailed({ userId, draftId, claimed, error, actor, at, errorCode = 'GMAIL_SEND_FAILED', requiresReconnect = false, reconnectError = null }) {
    const meta = {
      ...(isPlainObject(claimed.deliveryMeta) ? claimed.deliveryMeta : {}),
      state: 'failed',
      customerDelivered: false,
      readConfirmation: false,
      failedAt: at.toISOString(),
      errorCode,
      error: errorMessage(error),
    };
    const setFields = {
      lastAttemptAt: at,
      lastError: errorMessage(error),
      deliveryMeta: meta,
    };
    // If OAuth expiry was detected, persist the reconnection requirement on the User model.
    if (requiresReconnect && deps.UserModel) {
      try {
        await deps.UserModel.findByIdAndUpdate(userId, {
          gmailReconnectRequired: true,
          gmailAuthError: reconnectError || errorMessage(error),
        }, { new: true });
      } catch (_) {
        // Non-critical: User update failure should not block the draft failure.
      }
    }
    const updated = await finalizeDraft({
      userId,
      draftId,
      fromStatus: claimed.status,
      toStatus: 'failed',
      draftVersion: claimed.version,
      setFields,
      action: 'delivery_failed',
      actor,
      note: `Gmail definitively rejected the send: ${errorMessage(error)}`,
      errorCode,
      at,
      pushFields: {
        deliveryAttemptsLog: {
          attempt: Number(claimed.deliveryAttempts) || 1,
          at,
          error: errorMessage(error),
          errorCode,
          statusBefore: claimed.status,
          statusAfter: 'failed',
          deliveryKey: claimed.deliveryKey || null,
          messageId: claimed.messageId || null,
          reconciled: false,
          bounce: false,
        },
      },
    });
    return draftOutcome(updated, {
      acceptedByGmail: false,
      code: errorCode,
      requiresReconnect,
    });
  }

  /** Finalize a send as `unconfirmed`. */
  async function finalizeUnconfirmed({
    userId,
    draftId,
    claimed,
    error,
    search,
    multiple = false,
    actor,
    at,
    errorCode = 'DELIVERY_UNCONFIRMED',
  }) {
    const reason = multiple
      ? 'Multiple Gmail messages matched the deterministic Message-ID/delivery key; manual reconciliation is required.'
      : search && search.matches.length === 0
        ? `Send outcome could not be confirmed and the message was not found in Gmail (${errorMessage(error)}). The draft is unconfirmed and will not be retried automatically.`
        : `Send outcome could not be confirmed (${errorMessage(error)}). The draft is unconfirmed and will not be retried automatically.`;
    const meta = {
      ...(isPlainObject(claimed.deliveryMeta) ? claimed.deliveryMeta : {}),
      state: 'unconfirmed',
      customerDelivered: false,
      readConfirmation: false,
      unconfirmedAt: at.toISOString(),
      errorCode,
      error: errorMessage(error),
      reconciliation: search
        ? {
            query: search.query,
            matchCount: search.matches.length,
            multiple: Boolean(multiple),
            fallbackScanned: search.fallbackScanned || 0,
            errors: search.errors || [],
            searchedAt: search.searchedAt || at,
          }
        : null,
    };
    const updated = await finalizeDraft({
      userId,
      draftId,
      fromStatus: claimed.status,
      toStatus: 'unconfirmed',
      draftVersion: claimed.version,
      setFields: {
        lastAttemptAt: at,
        lastError: reason,
        deliveryMeta: meta,
      },
      action: 'delivery_unconfirmed',
      actor,
      note: reason,
      errorCode,
      at,
    });
    return draftOutcome(updated, {
      acceptedByGmail: false,
      code: errorCode,
      retryBlocked: true,
    });
  }

  async function sendRaw({ gmail, userId, user, rawPayload, messageId, deliveryKey, threadId }) {
    const encodedRaw = typeof rawPayload === 'string'
      ? rawPayload
      : rawPayload?.encodedRaw || encodeRaw(rawPayload?.raw || '');

    if (typeof deps.sendEmail === 'function') {
      const response = await deps.sendEmail({
        userId,
        tenantId: userId,
        user,
        raw: encodedRaw,
        rawPayload,
        messageId,
        deliveryKey,
        threadId: threadId ? String(threadId) : null,
      });
      const data = response?.data || response || {};
      return {
        providerMessageId: data.id || data.messageId || data.providerMessageId || null,
        providerThreadId: data.threadId || data.providerThreadId || (threadId ? String(threadId) : null),
        labelIds: Array.isArray(data.labelIds) ? data.labelIds : [],
        raw: response,
      };
    }

    const send = gmail?.users?.messages?.send;
    if (typeof send !== 'function') {
      throw new DeliveryServiceError('Gmail messages.send is unavailable.', 'GMAIL_CLIENT_UNAVAILABLE', 500);
    }

    const requestBody = { raw: encodedRaw };
    if (threadId) requestBody.threadId = String(threadId);
    const response = await send.call(gmail.users.messages, {
      userId: 'me',
      requestBody,
    });
    const data = response?.data || response || {};
    return {
      providerMessageId: data.id || data.messageId || null,
      providerThreadId: data.threadId || (threadId ? String(threadId) : null),
      labelIds: Array.isArray(data.labelIds) ? data.labelIds : [],
      raw: response,
    };
  }

  /** Send after draft has been atomically claimed. */
  async function sendAfterClaim({
    userId,
    draftId,
    claimed,
    user,
    gmail,
    payload,
    recipientEmail,
    threadId,
    messageId,
    deliveryKey,
    actor,
    backoffConfig = { maxRateLimitRetries: 3, rateLimitBaseDelayMs: 250, rateLimitMaxDelayMs: 8000 },
  }) {
    const at = now();
    let providerResponse;

    // Rate-limit exponential-backoff loop (idempotent: same deterministic identity).
    let rateLimitError = null;
    for (let attempt = 0; attempt <= backoffConfig.maxRateLimitRetries; attempt += 1) {
      try {
        providerResponse = await sendRaw({
          gmail,
          userId,
          user,
          rawPayload: payload,
          messageId,
          deliveryKey,
          threadId,
        });
        break;
      } catch (err) {
        const isRateLim = isRateLimitError(err);
        const isAmbig = isAmbiguousSendError(err);

        if (isRateLim && attempt < backoffConfig.maxRateLimitRetries) {
          await recordAttempt(draftId, userId, {
            error: errorMessage(err),
            errorCode: 'RATE_LIMIT',
            statusBefore: claimed.status,
            statusAfter: 'sending',
            deliveryKey,
            messageId,
            bounce: false,
          });
          const delay = exponentialBackoff(attempt, {
            baseDelayMs: backoffConfig.rateLimitBaseDelayMs,
            maxDelayMs: backoffConfig.rateLimitMaxDelayMs,
          });
          await new Promise((resolve) => setTimeout(resolve, delay));
          rateLimitError = err;
          continue;
        }

        if (!isAmbig) {
          const finalErrorCode = isRateLim ? 'RATE_LIMIT_EXCEEDED' : (isOAuthError(err) ? 'GMAIL_SEND_FAILED' : (err?.code || 'GMAIL_SEND_FAILED'));
          const reconnectRequired = isOAuthError(err);
          const finalizeOpts = reconnectRequired
            ? { requiresReconnect: true, reconnectError: errorMessage(err) }
            : {};
          return finalizeFailed({
            userId,
            draftId,
            claimed,
            error: err,
            actor,
            at,
            errorCode: finalErrorCode,
            ...finalizeOpts,
          });
        }

        // Ambiguous (timeout / network): reconcile before deciding.
        let searchResult;
        try {
          const client = gmail || (await resolveGmailClient({ userId, user }));
          const reconciliation = await reconcileSearch({ gmail: client, messageId, deliveryKey });
          searchResult = reconciliation.search;
          if (reconciliation.found && reconciliation.match) {
            return finalizeSent({
              userId,
              draftId,
              claimed,
              providerMessageId: reconciliation.match.id,
              providerThreadId: reconciliation.match.threadId || threadId,
              recipientEmail,
              messageId,
              deliveryKey,
              threadId,
              reconciled: true,
              reconciliationMeta: {
                matchedBy: reconciliation.match.matchedBy,
                query: reconciliation.search.query,
                fallbackScanned: reconciliation.search.fallbackScanned,
                errors: reconciliation.search.errors,
                reconciledAt: at,
              },
              actor,
              at,
            });
          }
          return finalizeUnconfirmed({
            userId,
            draftId,
            claimed,
            error: err,
            search: reconciliation.search,
            multiple: reconciliation.multiple,
            actor,
            at,
          });
        } catch (reconcileErr) {
          return finalizeUnconfirmed({
            userId,
            draftId,
            claimed,
            error: reconcileErr,
            search: searchResult || null,
            actor,
            at,
          });
        }
      }
    }

    if (providerResponse) {
      return finalizeSent({
        userId,
        draftId,
        claimed,
        providerMessageId: providerResponse.providerMessageId,
        providerThreadId: providerResponse.providerThreadId || threadId,
        recipientEmail,
        messageId,
        deliveryKey,
        threadId,
        reconciled: false,
        actor,
        at,
      });
    }

    // Exhausted rate-limit retries without success.
    const finalErrorCode = rateLimitError?.code || 'RATE_LIMIT_EXCEEDED';
    return finalizeFailed({
      userId,
      draftId,
      claimed,
      error: rateLimitError,
      actor,
      at,
      errorCode: finalErrorCode,
      requiresReconnect: isOAuthError(rateLimitError),
      reconnectError: isOAuthError(rateLimitError) ? errorMessage(rateLimitError) : null,
    });
  }

  /** Deliver an approved draft through the delivery service. */
  async function deliverApprovedDraft(input, second, third) {
    const params = normalizeDeliveryParams(input, second, third);
    const userId = requireUserId(params.userId);
    const draftId = requireDraftId(params.draftId ?? params.id ?? params._id);

    const draft = await findDraft(userId, draftId);
    if (!draft) {
      throw new DeliveryServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    if (draft.status === 'sent') {
      return draftOutcome(draft, { alreadySent: true, acceptedByGmail: true });
    }
    if (draft.status !== 'approved') {
      const code = draft.status === 'sending' ? 'DRAFT_ALREADY_CLAIMED' : 'DRAFT_NOT_APPROVED';
      throw new DeliveryServiceError(
        `Draft cannot be sent from status "${draft.status}".`,
        code,
        409,
        { currentStatus: draft.status, currentVersion: draft.version }
      );
    }

    const identity = await resolveIdentity({ userId, params });
    const context = await resolveDraftContext({ userId, draft, params });
    const deliveryKey = sanitizeHeaderValue(
      draft.deliveryKey ||
        params.deliveryKey ||
        buildDeliveryKey({ userId, draftId })
    );
    const messageId =
      normalizeRfcMessageId(draft.messageId || params.messageId) ||
      buildMessageId({
        seed: `${userId}:draft:${draftId}`,
        senderEmail: identity.senderEmail,
      });
    const at = now();

    const claimFilter = { _id: draftId, userId, status: 'approved' };
    if (params.version !== undefined && params.version !== null && params.version !== '') {
      const normalizedVersion = Number(params.version);
      if (Number.isInteger(normalizedVersion) && normalizedVersion > 0) {
        claimFilter.version = normalizedVersion;
      }
    }
    const nextVersion = (Number.isInteger(draft.version) && draft.version > 0 ? draft.version : 1) + 1;
    const claimed = await atomicUpdate(claimFilter, {
      $set: {
        status: 'sending',
        messageId,
        deliveryKey,
        recipientEmail: context.recipientEmail,
        providerThreadId: context.threadId || null,
        lastAttemptAt: at,
        lastError: null,
        deliveryMeta: {
          state: 'sending',
          startedAt: at.toISOString(),
          messageId,
          deliveryKey,
          recipientEmail: context.recipientEmail,
          threadId: context.threadId || null,
          gmailAcceptanceIsNotCustomerDelivery: true,
          customerDelivered: false,
          readConfirmation: false,
        },
        updatedAt: at,
      },
      $inc: { version: 1, deliveryAttempts: 1 },
      $push: {
        history: historyEntry({
          action: 'delivery_claimed',
          fromStatus: 'approved',
          toStatus: 'sending',
          fromVersion: draft.version,
          toVersion: nextVersion,
          actor: params.actor,
          note: 'Atomically claimed approved draft for Gmail delivery.',
          changes: { messageId: true, deliveryKey: true, recipientEmail: true, threadId: true },
          at,
        }),
      },
    });

    if (!claimed) {
      const latest = await findDraft(userId, draftId);
      if (!latest) throw new DeliveryServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
      if (latest.status === 'sent') {
        return draftOutcome(latest, { alreadySent: true, acceptedByGmail: true });
      }
      throw new DeliveryServiceError(
        `Draft was already claimed for sending (current status: ${latest.status}).`,
        'DRAFT_ALREADY_CLAIMED',
        409,
        { currentStatus: latest.status, currentVersion: latest.version }
      );
    }

    let gmail = null;
    if (typeof deps.sendEmail !== 'function') {
      try {
        gmail = await resolveGmailClient({ userId, user: identity.user, params });
      } catch (err) {
        const oauthError = isOAuthError(err);
        return finalizeFailed({
          userId,
          draftId,
          claimed,
          error: err,
          actor: params.actor,
          at: now(),
          errorCode: err?.code || 'GMAIL_CLIENT_UNAVAILABLE',
          requiresReconnect: oauthError,
          reconnectError: oauthError ? errorMessage(err) : null,
        });
      }
    }

    const payload = composeRawEmail({
      from: identity.fromHeader,
      to: context.recipientEmail,
      subject: context.subject,
      body: context.body,
      messageId,
      inReplyTo: context.inReplyTo,
      references: context.references,
      deliveryKey,
      date: at,
      cc: params.cc,
      bcc: params.bcc,
    });

    return sendAfterClaim({
      userId,
      draftId,
      claimed,
      user: identity.user,
      gmail,
      payload,
      recipientEmail: context.recipientEmail,
      threadId: context.threadId,
      messageId,
      deliveryKey,
      actor: params.actor,
    });
  }

  /** Reconcile a draft's delivery status by searching Gmail. */
  async function reconcileDraftDelivery(input, second, third) {
    const params = normalizeDeliveryParams(input, second, third);
    const userId = requireUserId(params.userId);
    const draftId = requireDraftId(params.draftId ?? params.id ?? params._id);
    const draft = await findDraft(userId, draftId);
    if (!draft) throw new DeliveryServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    if (draft.status === 'sent') return draftOutcome(draft, { alreadySent: true, acceptedByGmail: true });

    const identity = await resolveIdentity({ userId, params });
    const context = await resolveDraftContext({ userId, draft, params });
    const messageId =
      normalizeRfcMessageId(draft.messageId || params.messageId) ||
      buildMessageId({ seed: `${userId}:draft:${draftId}`, senderEmail: identity.senderEmail });
    const deliveryKey =
      draft.deliveryKey || params.deliveryKey || buildDeliveryKey({ userId, draftId });
    const gmail =
      typeof deps.sendEmail === 'function'
        ? null
        : await resolveGmailClient({ userId, user: identity.user, params });
    const at = now();
    let reconciliation;
    try {
      reconciliation = await reconcileSearch({ gmail, messageId, deliveryKey });
    } catch (err) {
      return draftOutcome(draft, {
        acceptedByGmail: false,
        code: 'DELIVERY_RECONCILIATION_FAILED',
        lastError: `Gmail reconciliation failed: ${errorMessage(err)}`,
        delivery: {
          ...draftOutcome(draft).delivery,
          reconciled: false,
          uncertain: true,
          errorCode: 'DELIVERY_RECONCILIATION_FAILED',
        },
      });
    }

    if (reconciliation.found && reconciliation.match) {
      return finalizeSent({
        userId,
        draftId,
        claimed: draft,
        providerMessageId: reconciliation.match.id,
        providerThreadId: reconciliation.match.threadId || context.threadId || draft.providerThreadId,
        recipientEmail: context.recipientEmail || draft.recipientEmail,
        messageId,
        deliveryKey,
        threadId: context.threadId,
        reconciled: true,
        reconciliationMeta: {
          matchedBy: reconciliation.match.matchedBy,
          query: reconciliation.search.query,
          fallbackScanned: reconciliation.search.fallbackScanned,
          errors: reconciliation.search.errors,
          reconciledAt: at,
        },
        actor: params.actor,
        at,
      });
    }

    const effectiveDraft =
      draft.status === 'sending'
        ? { ...draft, status: 'sending' }
        : draft;
    const reason = reconciliation.multiple
      ? 'Multiple Gmail messages matched the deterministic Message-ID/delivery key; manual reconciliation is required.'
      : "Gmail search did not find the deterministic Message-ID/delivery key. The send remains unconfirmed and will not be retried automatically.";
    if (effectiveDraft.status === 'sending' || effectiveDraft.status === 'unconfirmed') {
      const updated = await finalizeDraft({
        userId,
        draftId,
        fromStatus: effectiveDraft.status,
        toStatus: 'unconfirmed',
        draftVersion: effectiveDraft.version,
        setFields: {
          lastAttemptAt: at,
          lastError: reason,
          deliveryMeta: {
            ...(isPlainObject(effectiveDraft.deliveryMeta) ? effectiveDraft.deliveryMeta : {}),
            state: 'unconfirmed',
            customerDelivered: false,
            readConfirmation: false,
            errorCode: 'DELIVERY_UNCONFIRMED',
            reconciliation: {
              query: reconciliation.search.query,
              matchCount: reconciliation.search.matches.length,
              multiple: reconciliation.multiple,
              fallbackScanned: reconciliation.search.fallbackScanned,
              errors: reconciliation.search.errors,
              searchedAt: at,
            },
          },
        },
        action: 'delivery_reconciliation_unconfirmed',
        actor: params.actor,
        note: reason,
        errorCode: 'DELIVERY_UNCONFIRMED',
        at,
      });
      return draftOutcome(updated, {
        acceptedByGmail: false,
        code: 'DELIVERY_UNCONFIRMED',
        retryBlocked: true,
      });
    }

    return draftOutcome(draft, {
      acceptedByGmail: false,
      code: 'DELIVERY_UNCONFIRMED',
      retryBlocked: true,
      lastError: reason,
    });
  }

  /** Retry a previously failed/unconfirmed draft delivery. */
  async function retryDraftDelivery(input, second, third) {
    const params = normalizeDeliveryParams(input, second, third);
    const userId = requireUserId(params.userId);
    const draftId = requireDraftId(params.draftId ?? params.id ?? params._id);
    const draft = await findDraft(userId, draftId);
    if (!draft) throw new DeliveryServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    if (draft.status === 'sent') return draftOutcome(draft, { alreadySent: true, acceptedByGmail: true });
    if (draft.status === 'sending') {
      throw new DeliveryServiceError('Draft is already being sent.', 'DRAFT_ALREADY_CLAIMED', 409, {
        currentStatus: draft.status,
        currentVersion: draft.version,
      });
    }
    if (draft.status === 'approved') {
      return deliverApprovedDraft({ ...params, userId, draftId });
    }
    if (draft.status !== 'failed' && draft.status !== 'unconfirmed') {
      throw new DeliveryServiceError(
        `Only failed or unconfirmed drafts can be retried (current status: ${draft.status}).`,
        'INVALID_TRANSITION',
        409,
        { currentStatus: draft.status }
      );
    }

    const identity = await resolveIdentity({ userId, params });
    const context = await resolveDraftContext({ userId, draft, params });
    const deliveryKey =
      draft.deliveryKey || params.deliveryKey || buildDeliveryKey({ userId, draftId });
    const messageId =
      normalizeRfcMessageId(draft.messageId || params.messageId) ||
      buildMessageId({ seed: `${userId}:draft:${draftId}`, senderEmail: identity.senderEmail });
    const gmail =
      typeof deps.sendEmail === 'function'
        ? null
        : await resolveGmailClient({ userId, user: identity.user, params });
    const at = now();

    // Always reconcile a prior attempt before resending. For an unconfirmed
    // send, absence from Gmail is not enough proof to resend without an
    // explicit owner confirmation (`confirmNotSent: true`).
    let reconciliation = null;
    try {
      reconciliation = await reconcileSearch({ gmail, messageId, deliveryKey });
    } catch (err) {
      if (draft.status === 'unconfirmed') {
        return draftOutcome(draft, {
          acceptedByGmail: false,
          code: 'DELIVERY_UNCONFIRMED',
          retryBlocked: true,
          lastError: `Gmail reconciliation failed before retry: ${errorMessage(err)}`,
        });
      }
    }

    if (reconciliation && reconciliation.found && reconciliation.match) {
      return finalizeSent({
        userId,
        draftId,
        claimed: draft,
        providerMessageId: reconciliation.match.id,
        providerThreadId: reconciliation.match.threadId || context.threadId || draft.providerThreadId,
        recipientEmail: context.recipientEmail || draft.recipientEmail,
        messageId,
        deliveryKey,
        threadId: context.threadId,
        reconciled: true,
        reconciliationMeta: {
          matchedBy: reconciliation.match.matchedBy,
          query: reconciliation.search.query,
          fallbackScanned: reconciliation.search.fallbackScanned,
          errors: reconciliation.search.errors,
          reconciledAt: at,
        },
        actor: params.actor,
        at,
      });
    }

    if (reconciliation && reconciliation.multiple) {
      return finalizeUnconfirmed({
        userId,
        draftId,
        claimed: draft,
        error: new Error('Multiple Gmail messages matched the deterministic identity.'),
        search: reconciliation.search,
        multiple: true,
        actor: params.actor,
        at,
      });
    }

    const confirmation =
      params.confirmNotSent === true ||
      params.allowUnconfirmedRetry === true ||
      params.forceRetry === true;

    if (draft.status === 'unconfirmed' && !confirmation) {
      const reason =
        'Retry blocked: the previous send is unconfirmed. Gmail did not show a matching sent message. Explicitly confirm the message was not sent before retrying.';
      const meta = {
        ...(isPlainObject(draft.deliveryMeta) ? draft.deliveryMeta : {}),
        state: 'unconfirmed',
        errorCode: 'DELIVERY_UNCONFIRMED',
        retryBlockedAt: at.toISOString(),
        reconciliation: reconciliation
          ? {
              query: reconciliation.search.query,
              matchCount: reconciliation.search.matches.length,
              multiple: reconciliation.multiple,
              fallbackScanned: reconciliation.search.fallbackScanned,
              errors: reconciliation.search.errors,
              searchedAt: at,
            }
          : null,
      };
      const blocked = await finalizeDraft({
        userId,
        draftId,
        fromStatus: 'unconfirmed',
        toStatus: 'unconfirmed',
        draftVersion: draft.version,
        setFields: { lastAttemptAt: at, lastError: reason, deliveryMeta: meta },
        action: 'delivery_retry_blocked_unconfirmed',
        actor: params.actor,
        note: reason,
        errorCode: 'DELIVERY_UNCONFIRMED',
        at,
      });
      return draftOutcome(blocked, {
        acceptedByGmail: false,
        code: 'DELIVERY_UNCONFIRMED',
        retryBlocked: true,
      });
    }

    // Definite failed send (or owner-confirmed unconfirmed retry): atomically
    // claim the existing row and reuse the same deterministic identity.
    const fromStatus = draft.status;
    const nextVersion = (Number.isInteger(draft.version) && draft.version > 0 ? draft.version : 1) + 1;
    const claimed = await atomicUpdate(
      { _id: draftId, userId, status: fromStatus },
      {
        $set: {
          status: 'sending',
          messageId,
          deliveryKey,
          recipientEmail: context.recipientEmail,
          providerThreadId: context.threadId || draft.providerThreadId || null,
          lastAttemptAt: at,
          lastError: null,
          deliveryMeta: {
            ...(isPlainObject(draft.deliveryMeta) ? draft.deliveryMeta : {}),
            state: 'sending',
            startedAt: at.toISOString(),
            messageId,
            deliveryKey,
            recipientEmail: context.recipientEmail,
            threadId: context.threadId || null,
            gmailAcceptanceIsNotCustomerDelivery: true,
            customerDelivered: false,
            readConfirmation: false,
            reconciledBeforeRetry: reconciliation
              ? {
                  query: reconciliation.search.query,
                  matchCount: reconciliation.search.matches.length,
                  fallbackScanned: reconciliation.search.fallbackScanned,
                  errors: reconciliation.search.errors,
                  searchedAt: at,
                }
              : null,
          },
          updatedAt: at,
        },
        $inc: { version: 1, deliveryAttempts: 1 },
        $push: {
          history: historyEntry({
            action: 'delivery_retry_claimed',
            fromStatus,
            toStatus: 'sending',
            fromVersion: draft.version,
            toVersion: nextVersion,
            actor: params.actor,
            note: 'Claimed failed/confirmed draft for retry after Message-ID reconciliation.',
            changes: { messageId: true, deliveryKey: true },
            at,
          }),
        },
      }
    );
    if (!claimed) {
      throw new DeliveryServiceError('Draft was claimed concurrently for retry.', 'DRAFT_ALREADY_CLAIMED', 409, {
        currentStatus: (await findDraft(userId, draftId))?.status,
      });
    }

    const payload = composeRawEmail({
      from: identity.fromHeader,
      to: context.recipientEmail,
      subject: context.subject,
      body: context.body,
      messageId,
      inReplyTo: context.inReplyTo,
      references: context.references,
      deliveryKey,
      date: at,
      cc: params.cc,
      bcc: params.bcc,
    });

    return sendAfterClaim({
      userId,
      draftId,
      claimed,
      user: identity.user,
      gmail,
      payload,
      recipientEmail: context.recipientEmail,
      threadId: context.threadId,
      messageId,
      deliveryKey,
      actor: params.actor,
    });
  }

  /** Send a manual reply from the Smart Inbox. */
  async function sendManualReply(input, second) {
    let params;
    if (typeof input === 'string') {
      params = { ...(isPlainObject(second) ? second : {}), userId: input };
    } else if (isPlainObject(input)) {
      params = { ...input };
    } else {
      params = {};
    }
    const userId = requireUserId(params.userId);
    const identity = await resolveIdentity({ userId, params });
    const inbound = await findManualInboundMessage(userId, params);

    const recipientEmail = normalizeEmail(
      params.recipientEmail ||
        params.to ||
        params.recipient ||
        inbound?.replyTo ||
        inbound?.replyRecipient ||
        inbound?.sender
    );
    if (!recipientEmail) {
      throw new DeliveryServiceError(
        'Missing valid recipient email for manual reply.',
        'DELIVERY_RECIPIENT_MISSING',
        400
      );
    }
    const replyText = params.replyText ?? params.body ?? params.text;
    if (typeof replyText !== 'string' || !replyText.trim()) {
      throw new DeliveryServiceError('Missing reply text payload.', 'DELIVERY_BODY_EMPTY', 400);
    }

    const threadId = params.threadId || inbound?.threadId || null;
    const explicitSubject = params.subject != null ? sanitizeHeaderValue(params.subject) : '';
    const subject = explicitSubject
      ? explicitSubject
      : inbound?.subject
        ? /^\s*re\s*:/i.test(inbound.subject)
          ? sanitizeHeaderValue(inbound.subject)
          : `Re: ${sanitizeHeaderValue(inbound.subject)}`
        : 'Re: Support Core Ticket Sync';

    const inReplyTo = normalizeRfcMessageId(
      params.inReplyTo || inbound?.rfcMessageId || inbound?.inReplyTo
    );
    const references = collectMessageIds(
      params.references || inbound?.references,
      inbound?.rfcMessageId,
      inReplyTo
    ).join(' ');

    const clientKey = params.clientRequestId || params.idempotencyKey || params.requestId;
    const manualSeed = clientKey
      ? `manual:${userId}:${clientKey}`
      : `manual:${userId}:${threadId || ''}:${recipientEmail}:${subject}:${sha256Hex(replyText)}`;
    const deliveryKey = sanitizeHeaderValue(
      params.deliveryKey || buildDeliveryKey({ userPrefix: 'manual', seed: manualSeed })
    );
    const messageId =
      normalizeRfcMessageId(params.messageId) ||
      buildMessageId({
        seed: manualSeed,
        senderEmail: identity.senderEmail,
      });

    let gmail = null;
    try {
      if (typeof deps.sendEmail !== 'function') {
        gmail = await resolveGmailClient({ userId, user: identity.user, params });
      }
    } catch (err) {
      return {
        success: false,
        status: 'failed',
        acceptedByGmail: false,
        code: err?.code || 'GMAIL_CLIENT_UNAVAILABLE',
        lastError: errorMessage(err),
        messageId,
        deliveryKey,
        recipientEmail,
        threadId: threadId ? String(threadId) : null,
        delivery: deliveryEnvelope({
          status: 'failed',
          messageId,
          deliveryKey,
          recipientEmail,
          threadId: threadId ? String(threadId) : null,
          errorCode: err?.code || 'GMAIL_CLIENT_UNAVAILABLE',
        }),
      };
    }

    const payload = composeRawEmail({
      from: identity.fromHeader,
      to: recipientEmail,
      subject,
      body: replyText,
      messageId,
      inReplyTo,
      references: references || null,
      deliveryKey,
      date: now(),
      cc: params.cc,
      bcc: params.bcc,
    });

    let providerResponse;
    const at = now();
    try {
      providerResponse = await sendRaw({
        gmail,
        userId,
        user: identity.user,
        rawPayload: payload,
        messageId,
        deliveryKey,
        threadId,
      });
    } catch (err) {
      if (!isAmbiguousSendError(err)) {
        return {
          success: false,
          status: 'failed',
          acceptedByGmail: false,
          code: err?.code || 'GMAIL_SEND_FAILED',
          lastError: errorMessage(err),
          messageId,
          deliveryKey,
          recipientEmail: recipientEmail,
          recipient: recipientEmail,
          threadId: threadId ? String(threadId) : null,
          delivery: deliveryEnvelope({
            status: 'failed',
            messageId,
            deliveryKey,
            recipientEmail,
            threadId: threadId ? String(threadId) : null,
            errorCode: err?.code || 'GMAIL_SEND_FAILED',
          }),
        };
      }

      // Manual reply timeout: reconcile by deterministic Message-ID/delivery key.
      let reconciliation;
      try {
        reconciliation = await reconcileSearch({ gmail, messageId, deliveryKey });
      } catch (reconcileErr) {
        return {
          success: false,
          status: 'unconfirmed',
          acceptedByGmail: false,
          code: 'DELIVERY_UNCONFIRMED',
          lastError: `Manual reply send timed out and reconciliation failed: ${errorMessage(reconcileErr)}`,
          messageId,
          deliveryKey,
          recipientEmail,
          recipient: recipientEmail,
          threadId: threadId ? String(threadId) : null,
          retryBlocked: true,
          delivery: deliveryEnvelope({
            status: 'unconfirmed',
            messageId,
            deliveryKey,
            recipientEmail,
            threadId: threadId ? String(threadId) : null,
            uncertainty: true,
            errorCode: 'DELIVERY_UNCONFIRMED',
          }),
        };
      }
      if (!reconciliation.found || !reconciliation.match) {
        return {
          success: false,
          status: 'unconfirmed',
          acceptedByGmail: false,
          code: 'DELIVERY_UNCONFIRMED',
          lastError: reconciliation.multiple
            ? 'Multiple Gmail messages matched the deterministic Message-ID/delivery key; manual reconciliation is required.'
            : `Manual reply send timed out and could not be confirmed in Gmail. It was not retried automatically (${errorMessage(err)}).`,
          messageId,
          deliveryKey,
          recipientEmail,
          recipient: recipientEmail,
          threadId: threadId ? String(threadId) : null,
          retryBlocked: true,
          reconciliation: reconciliation.search,
          delivery: deliveryEnvelope({
            status: 'unconfirmed',
            messageId,
            deliveryKey,
            recipientEmail,
            threadId: threadId ? String(threadId) : null,
            uncertainty: true,
            errorCode: 'DELIVERY_UNCONFIRMED',
          }),
        };
      }
      providerResponse = {
        providerMessageId: reconciliation.match.id,
        providerThreadId: reconciliation.match.threadId || threadId || null,
        labelIds: [],
        reconciled: true,
        matchedBy: reconciliation.match.matchedBy,
      };
    }

    const sentAt = now();
    let documentLog = null;
    let logWarning = null;
    if (isModelUsable(deps.MessageModel, messageModelExplicit)) {
      try {
        const Model = deps.MessageModel;
        if (typeof Model.updateMany === 'function') {
          await Model.updateMany(
            { tenantId: userId, sender: recipientEmail, platform: 'gmail', status: 'pending' },
            { $set: { status: 'resolved' } }
          );
        }
        if (typeof Model.create === 'function') {
          documentLog = await Model.create({
            tenantId: userId,
            sender: identity.fromHeader,
            recipient: recipientEmail,
            subject,
            body: replyText,
            text: replyText,
            platform: 'gmail',
            direction: 'outbound',
            status: 'resolved',
            threadId: threadId ? String(threadId) : null,
            rfcMessageId: messageId,
            inReplyTo: inReplyTo || null,
            references: references || null,
            externalId: providerResponse.providerMessageId || null,
            timestamp: sentAt,
          });
        }
      } catch (err) {
        logWarning = `Gmail accepted the reply but local outbound logging failed: ${errorMessage(err)}`;
        if (deps.logger && typeof deps.logger.warn === 'function') {
          deps.logger.warn(logWarning);
        }
      }
    }

    return {
      success: true,
      status: 'sent',
      acceptedByGmail: true,
      reconciled: Boolean(providerResponse.reconciled),
      messageId,
      deliveryKey,
      providerMessageId: providerResponse.providerMessageId || null,
      providerThreadId: providerResponse.providerThreadId || (threadId ? String(threadId) : null),
      threadId: providerResponse.providerThreadId || (threadId ? String(threadId) : null),
      recipient: recipientEmail,
      recipientEmail,
      subject,
      sentAt,
      message: documentLog,
      logWarning,
      delivery: deliveryEnvelope({
        status: 'sent',
        messageId,
        deliveryKey,
        providerMessageId: providerResponse.providerMessageId,
        providerThreadId: providerResponse.providerThreadId || threadId,
        recipientEmail,
        threadId: threadId ? String(threadId) : null,
        reconciled: Boolean(providerResponse.reconciled),
      }),
    };
  }

  return {
    deliverApprovedDraft,
    sendApprovedDraft: deliverApprovedDraft,
    deliverDraft: deliverApprovedDraft,
    sendDraft: deliverApprovedDraft,
    retryDraftDelivery,
    retryDraft: retryDraftDelivery,
    retryDelivery: retryDraftDelivery,
    reconcileDraftDelivery,
    reconcileDraft: reconcileDraftDelivery,
    reconcileDelivery: reconcileDraftDelivery,
    reconcileSend: reconcileDraftDelivery,
    sendManualReply,
    sendManual: sendManualReply,
    deliverManualReply: sendManualReply,
    searchSentMessages,
    findSentMessages: searchSentMessages,
    searchGmailByMessageId: searchSentMessages,
    buildMessageId,
    generateMessageId,
    buildDeliveryKey,
    buildRawMessage,
    buildRawEmail,
    composeRawEmail,
    isAmbiguousSendError,
    isRateLimitError,
    exponentialBackoff,
    isOAuthError,
    normalizeRfcMessageId,
    collectMessageIds,
    CUSTOM_DELIVERY_HEADER,
    GMAIL_ACCEPTANCE,
  };
}

/** Default delivery service instance (uses Mongoose models). */
const defaultService = createDeliveryService();

module.exports = {
  ...defaultService,
  createDeliveryService,
  DeliveryServiceError,
  buildMessageId,
  generateMessageId,
  buildDeliveryKey,
  buildRawMessage,
  buildRawEmail,
  composeRawEmail,
  isAmbiguousSendError,
  isRateLimitError,
  exponentialBackoff,
  isOAuthError,
  normalizeRfcMessageId,
  collectMessageIds,
  isPlainObject,
  isBounceMessage,
  isModelUsable,
  CUSTOM_DELIVERY_HEADER,
  GMAIL_ACCEPTANCE,
  default: defaultService,
};