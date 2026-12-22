'use strict';

const mongoose = require('mongoose');

/**
 * Draft reply produced by the Gmail AI agent for a specific conversation.
 *
 * Rules:
 *  - Every draft belongs to exactly one tenant (`userId`).
 *  - At most one draft in a non-terminal ("open") state may exist per
 *    (userId, conversationId); generating a newer draft supersedes the old one.
 *  - Mutations are versioned for optimistic concurrency.
 */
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

// States that still represent an active draft for a conversation.
const OPEN_DRAFT_STATUSES = Object.freeze([
  'generating',
  'ready',
  'approved',
  'sending',
  'failed',
  'unconfirmed',
]);

const TERMINAL_DRAFT_STATUSES = Object.freeze(['sent', 'rejected', 'superseded']);

const HistoryEntrySchema = new mongoose.Schema(
  {
    action: { type: String, trim: true },
    fromStatus: { type: String, default: null },
    toStatus: { type: String, default: null },
    status: { type: String, default: null },
    fromVersion: { type: Number, default: null },
    toVersion: { type: Number, default: null },
    version: { type: Number, default: null },
    actor: { type: String, default: null },
    note: { type: String, default: null },
    changes: { type: mongoose.Schema.Types.Mixed, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const DraftSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    eventId: {
      type: String,
      default: null,
      index: true,
    },

    conversationId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    aiText: {
      type: String,
      default: '',
    },

    finalText: {
      type: String,
      default: null,
    },

    status: {
      type: String,
      enum: DRAFT_STATUSES,
      default: 'generating',
      index: true,
    },

    version: {
      type: Number,
      default: 1,
      min: 1,
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    providerMessageId: {
      type: String,
      default: null,
    },

    // Deterministic outbound identity persisted before any Gmail send call.
    messageId: {
      type: String,
      default: null,
    },

    deliveryKey: {
      type: String,
      default: null,
    },

    recipientEmail: {
      type: String,
      default: null,
    },

    subject: {
      type: String,
      default: null,
    },

    providerThreadId: {
      type: String,
      default: null,
    },

    sentAt: {
      type: Date,
      default: null,
    },

    lastAttemptAt: {
      type: Date,
      default: null,
    },

    deliveryAttempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Delivery outcome metadata (reconciliation/uncertainty details). Gmail
    // acceptance is recorded as sent; customer delivery/read are never assumed.
    deliveryMeta: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    lastError: {
      type: String,
      default: null,
    },

    // Structured analyzer output used by the Smart Inbox UI to show intent,
    // extracted details, confidence and owner-attention flags.
    analysis: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    // Bounded context metadata (counts/missing records) — never raw context.
    contextMeta: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    history: {
      type: [HistoryEntrySchema],
      default: [],
    },

    // Every send attempt and error is preserved for audit, retry, and timeline.
    deliveryAttemptsLog: {
      type: [{
        attempt: { type: Number, default: 0 },
        at: { type: Date, default: Date.now },
        error: { type: String, default: null },
        errorCode: { type: String, default: null },
        statusBefore: { type: String, default: null },
        statusAfter: { type: String, default: null },
        deliveryKey: { type: String, default: null },
        messageId: { type: String, default: null },
        reconciled: { type: Boolean, default: false },
        bounce: { type: Boolean, default: false },
      }],
      default: [],
    },
  },
  { timestamps: true }
);

// Hard guarantee: one open draft per tenant conversation.
DraftSchema.index(
  { userId: 1, conversationId: 1 },
  {
    name: 'one_open_draft_per_conversation',
    unique: true,
    // $or of equality predicates works on all MongoDB versions that support
    // partial indexes (unlike $in in partialFilterExpression).
    partialFilterExpression: {
      $or: OPEN_DRAFT_STATUSES.map((status) => ({ status })),
    },
  }
);

DraftSchema.index({ userId: 1, status: 1, updatedAt: -1 });
DraftSchema.index({ userId: 1, conversationId: 1, createdAt: -1 });

const Draft = mongoose.model('Draft', DraftSchema);

Draft.DRAFT_STATUSES = DRAFT_STATUSES;
Draft.OPEN_DRAFT_STATUSES = OPEN_DRAFT_STATUSES;
Draft.TERMINAL_DRAFT_STATUSES = TERMINAL_DRAFT_STATUSES;

module.exports = Draft;
module.exports.DRAFT_STATUSES = DRAFT_STATUSES;
module.exports.OPEN_DRAFT_STATUSES = OPEN_DRAFT_STATUSES;
module.exports.TERMINAL_DRAFT_STATUSES = TERMINAL_DRAFT_STATUSES;
