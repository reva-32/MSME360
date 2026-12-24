'use strict';

/**
 * Dedicated always-on worker entrypoint.
 *
 * Run this as a separate process from the web server (e.g. a background
 * worker / systemd service / container). It:
 *   1. Connects to MongoDB.
 *   2. Starts the durable job worker (recovers pending jobs and expired locks).
 *   3. Starts the Gmail scheduler (daily watch renewal + polling fallback),
 *      which enqueues durable jobs into the same MongoDB queue.
 */

require('dotenv').config();

const connectDB = require('../config/db');
const jobWorker = require('../services/jobWorker');
const gmailScheduler = require('../services/gmailScheduler');
const registerJobHandlers = require('../services/registerJobHandlers');

async function main() {
  await connectDB();
  registerJobHandlers(jobWorker);

  const stopScheduler = await gmailScheduler.start();
  await jobWorker.start();

  console.log('[Worker] Gmail job worker and scheduler started.');

  const shutdown = (signal) => {
    console.log(`[Worker] Received ${signal}, shutting down...`);
    jobWorker.stop();
    stopScheduler();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Worker] Fatal startup error:', err);
  process.exit(1);
});
