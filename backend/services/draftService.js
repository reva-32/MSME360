'use strict';

/**
 * Tenant-scoped draft lifecycle service.
 *
 * Every database filter includes `userId`. Status changes go through an
 * explicit state machine and every mutation uses optimistic concurrency
 * (`version` in the filter plus `$inc` on success).
 */

const Draft = require('../models/Draft');

const DRAFT_STATUSES = Object.freeze([
  'generating',
  'ready',
  'approved',
  'sending',
  'sent',
  'failed',
  'unconfirmed',
  'rejected',
  'superseded',
]);

const OPEN_STATUSES = Object.freeze([
  'generating',
  'ready',
  'approved',
  'sending',
  'failed',
  'unconfirmed',
]);

const TERMINAL_STATUSES = Object.freeze(['sent', 'rejected', 'superseded']);

const ALLOWED_TRANSITIONS = Object.freeze({
  generating: Object.freeze(['ready', 'failed', 'rejected', 'superseded']),
  ready: Object.freeze(['approved', 'rejected', 'superseded']),
  approved: Object.freeze(['sending', 'failed', 'rejected', 'superseded']),
  sending: Object.freeze(['sent', 'failed', 'unconfirmed']),
  failed: Object.freeze(['sending', 'generating', 'rejected', 'superseded']),
  unconfirmed: Object.freeze(['sending', 'sent', 'failed', 'rejected', 'superseded']),
  sent: Object.freeze([]),
  rejected: Object.freeze([]),
  superseded: Object.freeze([]),
});

const EDITABLE_FIELDS = Object.freeze(['aiText', 'finalText', 'lastError', 'providerMessageId']);

class DraftServiceError extends Error {
  constructor(message, code, statusCode = 400, details = {}) {
    super(message);
    this.name = 'DraftServiceError';
    this.code = code;
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !value._bsontype;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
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

function sameId(a, b) {
  return idToString(a) === idToString(b);
}

function normalizeUserId(userId) {
  const normalized = idToString(userId);
  if (!normalized || !normalized.trim()) {
    throw new DraftServiceError(
      'userId is required for tenant-scoped draft access.',
      'USER_ID_REQUIRED',
      400
    );
  }
  return normalized.trim();
}

function normalizeDraftId(id) {
  const normalized = idToString(id);
  if (!normalized || !normalized.trim()) {
    throw new DraftServiceError('Draft id is required.', 'DRAFT_ID_REQUIRED', 400);
  }
  return normalized.trim();
}

function normalizeVersion(value, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) {
      throw new DraftServiceError(
        'version is required for this operation.',
        'VERSION_REQUIRED',
        400
      );
    }
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new DraftServiceError('version must be a positive integer.', 'INVALID_VERSION', 400);
  }
  return parsed;
}

function normalizeNullableString(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new DraftServiceError(`${field} must be a string or null.`, 'VALIDATION_ERROR', 400);
  }
  return value;
}

function normalizeLastError(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Error) return String(value.message || value).slice(0, 1000);
  if (typeof value === 'string') return value.slice(0, 1000);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value).slice(0, 1000);
    } catch (_) {
      return String(value).slice(0, 1000);
    }
  }
  return String(value).slice(0, 1000);
}

function assertValidStatus(status, field = 'status') {
  if (typeof status !== 'string' || !DRAFT_STATUSES.includes(status)) {
    throw new DraftServiceError(
      `${field} must be one of: ${DRAFT_STATUSES.join(', ')}`,
      'INVALID_STATUS',
      400
    );
  }
}

function isValidTransition(fromStatus, toStatus) {
  if (!DRAFT_STATUSES.includes(fromStatus) || !DRAFT_STATUSES.includes(toStatus)) return false;
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

// Exported under two names for callers that prefer boolean vs assertion style.
function validateTransition(fromStatus, toStatus) {
  return isValidTransition(fromStatus, toStatus);
}

function assertTransition(fromStatus, toStatus) {
  if (fromStatus === toStatus) return;
  if (!isValidTransition(fromStatus, toStatus)) {
    throw new DraftServiceError(
      `Invalid draft status transition: ${fromStatus} -> ${toStatus}`,
      'INVALID_TRANSITION',
      409,
      { fromStatus, toStatus, allowed: ALLOWED_TRANSITIONS[fromStatus] || [] }
    );
  }
}

function makeHistoryEntry({
  action,
  fromStatus = null,
  toStatus = null,
  fromVersion = null,
  toVersion = null,
  actor = null,
  note = null,
  changes = null,
  now = new Date(),
}) {
  const at = now instanceof Date ? now : new Date(now);
  return {
    action: action || null,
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

function parseParams(input, second, third, fourth) {
  if (isPlainObject(input) && hasOwn(input, 'userId')) {
    return { ...input };
  }
  if (isPlainObject(second) && !hasOwn(second, '_id') && !hasOwn(second, 'id') && fourth !== undefined) {
    // (userId, id, toStatus, options)
    return { ...(isPlainObject(fourth) ? fourth : {}), userId: input, id: second, toStatus: third };
  }
  if (typeof second === 'string' || isPlainObject(second)) {
    if (third === undefined) {
      if (isPlainObject(second)) return { ...second, userId: input };
      return { userId: input, id: second };
    }
    if (typeof third === 'string' && fourth === undefined) {
      // (userId, id, toStatus)
      return { userId: input, id: second, toStatus: third };
    }
    if (isPlainObject(third)) {
      return { ...third, userId: input, id: second };
    }
    if (isPlainObject(fourth)) {
      return { ...fourth, userId: input, id: second, toStatus: third };
    }
  }
  if (isPlainObject(input)) return { ...input };
  return { userId: input };
}

function createDraftService(overrides = {}) {
  const DraftModel = overrides.DraftModel || overrides.Draft || Draft;

  function requireModel() {
    if (!DraftModel) {
      throw new DraftServiceError('Draft model is not configured.', 'DRAFT_MODEL_UNAVAILABLE', 500);
    }
    return DraftModel;
  }

  async function findOneScoped(userId, id) {
    const Model = requireModel();
    if (typeof Model.findOne !== 'function') return null;
    // Every lookup is scoped by userId; cross-tenant ids return null (404).
    return Model.findOne({ _id: id, userId });
  }

  async function findDocsScoped(filter, { sort = { updatedAt: -1, createdAt: -1 }, limit } = {}) {
    const Model = requireModel();
    if (typeof Model.find !== 'function') return [];
    let query = Model.find(filter);
    let docs;
    if (Array.isArray(query)) {
      docs = query;
    } else if (query && typeof query.sort === 'function') {
      query = query.sort(sort);
      if (limit && typeof query.limit === 'function') query = query.limit(limit);
      docs = await Promise.resolve(query);
      if (!Array.isArray(docs)) docs = docs ? [docs] : [];
    } else {
      docs = await Promise.resolve(query);
      if (!Array.isArray(docs)) docs = docs ? [docs] : [];
    }
    return Array.isArray(limit) ? docs : limit ? docs.slice(0, limit) : docs;
  }

  async function applyAtomicUpdate({
    userId,
    id,
    current,
    expectedVersion,
    setFields = {},
    historyEntry,
  }) {
    const Model = requireModel();
    const filter = { _id: id, userId, version: expectedVersion };
    const update = {
      $set: { ...setFields, updatedAt: new Date() },
      $inc: { version: 1 },
      $push: { history: historyEntry },
    };

    let updated;
    if (typeof Model.findOneAndUpdate === 'function') {
      updated = await Model.findOneAndUpdate(filter, update, { new: true });
    } else if (typeof Model.updateOne === 'function') {
      const result = await Model.updateOne(filter, update);
      const modified = result && (result.modifiedCount === 1 || result.nModified === 1 || result.matchedCount === 1);
      updated = modified ? await findOneScoped(userId, id) : null;
    } else {
      throw new DraftServiceError('Draft model does not support updates.', 'DRAFT_MODEL_UNAVAILABLE', 500);
    }

    if (updated) return updated;

    const latest = await findOneScoped(userId, id);
    if (!latest) {
      throw new DraftServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    const latestPlain = toPlain(latest);
    if (latestPlain.status !== toPlain(current).status) {
      throw new DraftServiceError(
        `Draft status changed concurrently (expected ${current.status}, found ${latestPlain.status}).`,
        'DRAFT_STATUS_CONFLICT',
        409,
        { currentVersion: latestPlain.version, currentStatus: latestPlain.status }
      );
    }
    throw new DraftServiceError(
      `Draft was modified concurrently (expected version ${expectedVersion}, current version ${latestPlain.version}).`,
      'VERSION_CONFLICT',
      409,
      { currentVersion: latestPlain.version, expectedVersion }
    );
  }

  async function supersedeExistingOpenDrafts(userId, conversationId, { now, actor, excludeId } = {}) {
    const filter = {
      userId,
      conversationId,
      status: { $in: OPEN_STATUSES },
    };
    if (excludeId) filter._id = { $ne: excludeId };

    const openDocs = await findDocsScoped(filter, { sort: { createdAt: 1 }, limit: 100 });
    const superseded = [];
    for (const doc of openDocs) {
      const plain = toPlain(doc);
      if (!plain || !OPEN_STATUSES.includes(plain.status)) continue;
      const version = Number.isInteger(plain.version) && plain.version > 0 ? plain.version : 1;
      const toVersion = version + 1;
      const entry = makeHistoryEntry({
        action: 'superseded',
        fromStatus: plain.status,
        toStatus: 'superseded',
        fromVersion: version,
        toVersion,
        actor,
        note: 'Superseded by a newer draft for this conversation.',
        now,
      });
      const updated = await applyAtomicUpdate({
        userId,
        id: plain._id ?? plain.id,
        current: plain,
        expectedVersion: version,
        setFields: { status: 'superseded' },
        historyEntry: entry,
      });
      superseded.push(updated);
    }
    return superseded;
  }

  async function createDraft(input, second) {
    const params = parseParams(input, second);
    const userId = normalizeUserId(params.userId);
    const conversationId = typeof params.conversationId === 'string' ? params.conversationId.trim() : '';
    if (!conversationId) {
      throw new DraftServiceError('conversationId is required.', 'VALIDATION_ERROR', 400);
    }

    const status = params.status === undefined ? 'generating' : params.status;
    assertValidStatus(status);

    const aiText = params.aiText === undefined || params.aiText === null ? '' : params.aiText;
    if (typeof aiText !== 'string') {
      throw new DraftServiceError('aiText must be a string.', 'VALIDATION_ERROR', 400);
    }
    const finalText = hasOwn(params, 'finalText') ? normalizeNullableString(params.finalText, 'finalText') : null;
    const lastError = hasOwn(params, 'lastError') ? normalizeLastError(params.lastError) : null;
    const providerMessageId = hasOwn(params, 'providerMessageId')
      ? normalizeNullableString(params.providerMessageId, 'providerMessageId')
      : null;
    const approvedAt = hasOwn(params, 'approvedAt') && params.approvedAt
      ? new Date(params.approvedAt)
      : status === 'approved'
        ? new Date(params.now || Date.now())
        : null;
    const now = params.now ? new Date(params.now) : new Date();

    const Model = requireModel();

    if (OPEN_STATUSES.includes(status)) {
      await supersedeExistingOpenDrafts(userId, conversationId, {
        now,
        actor: params.actor,
      });
    }

    const analysis = hasOwn(params, 'analysis') && params.analysis !== undefined ? params.analysis : null;
    const contextMeta =
      hasOwn(params, 'contextMeta') && params.contextMeta !== undefined ? params.contextMeta : null;

    const historyEntry = makeHistoryEntry({
      action: 'created',
      fromStatus: null,
      toStatus: status,
      fromVersion: null,
      toVersion: 1,
      actor: params.actor,
      note: params.note || null,
      now,
    });

    const doc = {
      userId,
      eventId: params.eventId != null ? idToString(params.eventId) : null,
      conversationId,
      aiText,
      finalText,
      status,
      version: 1,
      approvedAt,
      providerMessageId,
      lastError,
      analysis,
      contextMeta,
      history: [historyEntry],
    };
    // Optional delivery metadata may be supplied by callers/tests; normal
    // generation leaves it for deliveryService to populate deterministically.
    if (hasOwn(params, 'messageId')) doc.messageId = normalizeNullableString(params.messageId, 'messageId');
    if (hasOwn(params, 'deliveryKey')) doc.deliveryKey = normalizeNullableString(params.deliveryKey, 'deliveryKey');
    if (hasOwn(params, 'recipientEmail')) {
      doc.recipientEmail = normalizeNullableString(params.recipientEmail, 'recipientEmail');
    }
    if (hasOwn(params, 'subject')) doc.subject = normalizeNullableString(params.subject, 'subject');

    try {
      return await Model.create(doc);
    } catch (err) {
      if (err && err.code === 11000 && OPEN_STATUSES.includes(status)) {
        // A concurrent create won the partial unique index. Supersede it and
        // retry once so the latest generated draft remains the open one.
        await supersedeExistingOpenDrafts(userId, conversationId, { now, actor: params.actor });
        return Model.create(doc);
      }
      throw err;
    }
  }

  async function listDrafts(input, second) {
    const params = parseParams(input, second);
    const userId = normalizeUserId(params.userId);
    const filter = { userId };
    if (params.status !== undefined && params.status !== null && params.status !== '') {
      assertValidStatus(params.status);
      filter.status = params.status;
    }
    if (params.conversationId !== undefined && params.conversationId !== null && params.conversationId !== '') {
      filter.conversationId = String(params.conversationId);
    }
    if (params.eventId !== undefined && params.eventId !== null && params.eventId !== '') {
      filter.eventId = idToString(params.eventId);
    }
    let limit = 50;
    if (params.limit !== undefined) {
      const parsed = Number(params.limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new DraftServiceError('limit must be a positive integer.', 'VALIDATION_ERROR', 400);
      }
      limit = Math.min(parsed, 100);
    }
    return findDocsScoped(filter, { sort: { updatedAt: -1, createdAt: -1 }, limit });
  }

  async function getDraft(input, second) {
    const params = parseParams(input, second);
    const userId = normalizeUserId(params.userId);
    const id = normalizeDraftId(params.id ?? params.draftId);
    const draft = await findOneScoped(userId, id);
    if (!draft) {
      throw new DraftServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    return draft;
  }

  async function transitionDraft(input, second, third, fourth) {
    const params = parseParams(input, second, third, fourth);
    const userId = normalizeUserId(params.userId);
    const id = normalizeDraftId(params.id ?? params.draftId);
    const toStatus = params.toStatus ?? params.status ?? params.nextStatus;
    assertValidStatus(toStatus, 'toStatus');

    const currentDoc = await findOneScoped(userId, id);
    if (!currentDoc) {
      throw new DraftServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    const current = toPlain(currentDoc);
    const fromStatus = current.status;
    const currentVersion = Number.isInteger(current.version) && current.version > 0 ? current.version : 1;

    const expectedVersion = normalizeVersion(params.version ?? params.expectedVersion, { required: false });
    if (expectedVersion !== null && expectedVersion !== currentVersion) {
      throw new DraftServiceError(
        `Draft was modified concurrently (expected version ${expectedVersion}, current version ${currentVersion}).`,
        'VERSION_CONFLICT',
        409,
        { currentVersion, expectedVersion }
      );
    }

    assertTransition(fromStatus, toStatus);

    const now = params.now ? new Date(params.now) : new Date();
    const setFields = { status: toStatus };
    const changes = {};

    if (toStatus === 'approved' && !current.approvedAt) {
      setFields.approvedAt = params.approvedAt ? new Date(params.approvedAt) : now;
      changes.approvedAt = setFields.approvedAt;
    }
    if (hasOwn(params, 'finalText') && params.finalText !== undefined) {
      const finalText = normalizeNullableString(params.finalText, 'finalText');
      setFields.finalText = finalText;
      changes.finalText = true;
    }
    if (hasOwn(params, 'providerMessageId') && params.providerMessageId !== undefined) {
      const providerMessageId = normalizeNullableString(params.providerMessageId, 'providerMessageId');
      setFields.providerMessageId = providerMessageId;
      changes.providerMessageId = true;
    }
    if (hasOwn(params, 'lastError')) {
      setFields.lastError = normalizeLastError(params.lastError);
      changes.lastError = true;
    } else if (toStatus === 'failed' && params.error !== undefined) {
      setFields.lastError = normalizeLastError(params.error);
      changes.lastError = true;
    } else if (toStatus === 'sending' || toStatus === 'sent') {
      setFields.lastError = null;
      changes.lastError = true;
    }
    if (toStatus === 'sent' && hasOwn(params, 'error')) {
      // Ignore error payload on success transitions.
    }

    const toVersion = currentVersion + 1;
    const action = params.action || 'status_changed';
    const historyEntry = makeHistoryEntry({
      action,
      fromStatus,
      toStatus,
      fromVersion: currentVersion,
      toVersion,
      actor: params.actor,
      note: params.note ?? params.reason ?? params.reasonMessage ?? null,
      changes: Object.keys(changes).length ? changes : null,
      now,
    });

    return applyAtomicUpdate({
      userId,
      id,
      current,
      expectedVersion: currentVersion,
      setFields,
      historyEntry,
    });
  }

  async function updateDraft(input, second, third) {
    const params = parseParams(input, second, third);
    const userId = normalizeUserId(params.userId);
    const id = normalizeDraftId(params.id ?? params.draftId);
    const expectedVersion = normalizeVersion(params.version ?? params.expectedVersion, {
      required: true,
    });

    const currentDoc = await findOneScoped(userId, id);
    if (!currentDoc) {
      throw new DraftServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    const current = toPlain(currentDoc);
    const currentVersion = Number.isInteger(current.version) && current.version > 0 ? current.version : 1;

    if (expectedVersion !== currentVersion) {
      throw new DraftServiceError(
        `Draft was modified concurrently (expected version ${expectedVersion}, current version ${currentVersion}).`,
        'VERSION_CONFLICT',
        409,
        { currentVersion, expectedVersion }
      );
    }

    const nextStatusRaw = params.toStatus ?? params.status;
    let nextStatus = current.status;
    if (nextStatusRaw !== undefined && nextStatusRaw !== null && nextStatusRaw !== '') {
      assertValidStatus(nextStatusRaw);
      nextStatus = nextStatusRaw;
      if (nextStatus !== current.status) {
        assertTransition(current.status, nextStatus);
      }
    }

    const setFields = {};
    const changes = {};

    const patch = isPlainObject(params.patch) ? params.patch : params;
    for (const field of EDITABLE_FIELDS) {
      if (!hasOwn(patch, field) || patch[field] === undefined) continue;
      if (field === 'aiText') {
        if (typeof patch.aiText !== 'string') {
          throw new DraftServiceError('aiText must be a string.', 'VALIDATION_ERROR', 400);
        }
        setFields.aiText = patch.aiText;
      } else if (field === 'lastError') {
        setFields.lastError = normalizeLastError(patch.lastError);
      } else if (field === 'finalText') {
        setFields.finalText = normalizeNullableString(patch.finalText, 'finalText');
      } else if (field === 'providerMessageId') {
        setFields.providerMessageId = normalizeNullableString(patch.providerMessageId, 'providerMessageId');
      }
      changes[field] = true;
    }

    if (Object.keys(setFields).length === 0 && nextStatus === current.status) {
      throw new DraftServiceError(
        'No updatable fields were provided.',
        'VALIDATION_ERROR',
        400
      );
    }

    if (nextStatus === current.status && TERMINAL_STATUSES.includes(current.status)) {
      throw new DraftServiceError(
        `Draft in terminal status "${current.status}" cannot be edited.`,
        'INVALID_TRANSITION',
        409,
        { fromStatus: current.status, toStatus: nextStatus }
      );
    }

    if (nextStatus !== current.status) {
      setFields.status = nextStatus;
      if (nextStatus === 'approved' && !current.approvedAt) {
        setFields.approvedAt = params.now ? new Date(params.now) : new Date();
        changes.approvedAt = true;
      }
      if (nextStatus === 'sending' || nextStatus === 'sent') {
        setFields.lastError = null;
        changes.lastError = true;
      }
      if (nextStatus === 'failed' && hasOwn(params, 'error') && !hasOwn(patch, 'lastError')) {
        setFields.lastError = normalizeLastError(params.error);
        changes.lastError = true;
      }
    }

    const now = params.now ? new Date(params.now) : new Date();
    const toVersion = currentVersion + 1;
    const statusChanged = nextStatus !== current.status;
    const historyEntry = makeHistoryEntry({
      action: statusChanged ? 'status_changed' : 'updated',
      fromStatus: current.status,
      toStatus: nextStatus,
      fromVersion: currentVersion,
      toVersion,
      actor: params.actor,
      note: params.note ?? params.reason ?? null,
      changes: Object.keys(changes).length ? changes : null,
      now,
    });

    return applyAtomicUpdate({
      userId,
      id,
      current,
      expectedVersion: currentVersion,
      setFields,
      historyEntry,
    });
  }

  async function approveDraft(input, second, third) {
    const params = parseParams(input, second, third);
    return transitionDraft({
      ...params,
      action: params.action || 'approved',
      toStatus: 'approved',
    });
  }

  async function rejectDraft(input, second, third) {
    const params = parseParams(input, second, third);
    return transitionDraft({
      ...params,
      action: params.action || 'rejected',
      toStatus: 'rejected',
    });
  }

  async function retryDraft(input, second, third) {
    const params = parseParams(input, second, third);
    const userId = normalizeUserId(params.userId);
    const id = normalizeDraftId(params.id ?? params.draftId);
    const currentDoc = await findOneScoped(userId, id);
    if (!currentDoc) {
      throw new DraftServiceError('Draft not found.', 'DRAFT_NOT_FOUND', 404);
    }
    const current = toPlain(currentDoc);
    if (current.status !== 'failed' && current.status !== 'unconfirmed') {
      throw new DraftServiceError(
        `Only failed or unconfirmed drafts can be retried (current status: ${current.status}).`,
        'INVALID_TRANSITION',
        409,
        {
          fromStatus: current.status,
          toStatus: null,
          allowed: ALLOWED_TRANSITIONS[current.status] || [],
        }
      );
    }

    let targetStatus = params.targetStatus ?? params.toStatus;
    if (!targetStatus) {
      if (current.status === 'unconfirmed') {
        targetStatus = 'sending';
      } else {
        // A failed send already has approval metadata; a failed generation
        // (no approval yet) goes back to generating.
        targetStatus = current.approvedAt || current.finalText || current.providerMessageId
          ? 'sending'
          : 'generating';
      }
    }

    return transitionDraft({
      ...params,
      action: params.action || 'retried',
      toStatus: targetStatus,
      lastError: hasOwn(params, 'lastError') ? params.lastError : null,
    });
  }

  async function supersedeDraft(input, second, third) {
    const params = parseParams(input, second, third);
    return transitionDraft({
      ...params,
      action: params.action || 'superseded',
      toStatus: 'superseded',
    });
  }

  return {
    createDraft,
    generateDraft: createDraft,
    create: createDraft,
    listDrafts,
    list: listDrafts,
    getDraft,
    get: getDraft,
    findDraft: getDraft,
    updateDraft,
    update: updateDraft,
    patchDraft: updateDraft,
    transitionDraft,
    transition: transitionDraft,
    approveDraft,
    approve: approveDraft,
    rejectDraft,
    reject: rejectDraft,
    retryDraft,
    retry: retryDraft,
    supersedeDraft,
    supersedeExistingOpenDrafts,
  };
}

const defaultService = createDraftService();

module.exports = {
  ...defaultService,
  createDraftService,
  DraftServiceError,
  DRAFT_STATUSES,
  OPEN_STATUSES,
  TERMINAL_STATUSES,
  ALLOWED_TRANSITIONS,
  isValidTransition,
  validateTransition,
  assertTransition,
  default: defaultService,
};
