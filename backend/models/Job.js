'use strict';

const mongoose = require('mongoose');

/**
 * Durable MongoDB-backed job queue.
 *
 * Jobs live in the same MongoDB database as the rest of the application, so
 * pending/processing work survives process restarts without introducing Redis.
 */
const JOB_STATUSES = ['pending', 'processing', 'completed', 'failed'];

const JobSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    // Optional idempotency key. Sparse + unique allows many jobs without a
    // dedupeKey while guaranteeing at most one job per non-null key.
    dedupeKey: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },

    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    runAt: {
      type: Date,
      default: Date.now,
      index: true,
    },

    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
    },

    lockedUntil: {
      type: Date,
      default: null,
    },

    lockedBy: {
      type: String,
      default: null,
    },

    status: {
      type: String,
      enum: JOB_STATUSES,
      default: 'pending',
      index: true,
    },

    lastError: {
      type: String,
      default: null,
    },

    result: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    startedAt: {
      type: Date,
      default: null,
    },

    completedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Claim query: oldest due pending job, or expired processing lock.
JobSchema.index({ status: 1, runAt: 1 });
JobSchema.index({ status: 1, lockedUntil: 1 });

module.exports = mongoose.model('Job', JobSchema);
module.exports.JOB_STATUSES = JOB_STATUSES;
