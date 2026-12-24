'use strict';

/**
 * One-shot scheduler CLI for environments where a long-running worker is not
 * possible. It enqueues due Gmail jobs in MongoDB and optionally drains the
 * queue once, then exits.
 *
 * Usage:
 *   node scripts/runScheduled.js poll    # enqueue polling syncs + drain
 *   node scripts/runScheduled.js renew   # enqueue watch renewals + drain
 *   node scripts/runScheduled.js all     # both + drain
 *   node scripts/runScheduled.js drain   # only process due jobs
 */

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const jobWorker = require('../services/jobWorker');
const gmailScheduler = require('../services/gmailScheduler');
const registerJobHandlers = require('../services/registerJobHandlers');

async function drainDueJobs(limit = 100) {
  let processed = 0;
  while (processed < limit) {
    const outcome = await jobWorker.processNextJob();
    if (!outcome) break;
    processed += 1;
  }
  return processed;
}

async function main() {
  await connectDB();
  registerJobHandlers(jobWorker);

  const action = (process.argv[2] || 'all').toLowerCase();
  const shouldEnqueue = action === 'poll' || action === 'renew' || action === 'all';

  if (action === 'poll' || action === 'all') {
    const stats = await gmailScheduler.enqueuePollingSyncs();
    console.log('[Scheduler] Polling enqueue:', JSON.stringify(stats));
  }

  if (action === 'renew' || action === 'all') {
    const stats = await gmailScheduler.enqueueWatchRenewals();
    console.log('[Scheduler] Watch renewal enqueue:', JSON.stringify(stats));
  }

  if (shouldEnqueue || action === 'drain') {
    const processed = await drainDueJobs();
    console.log(`[Scheduler] Processed ${processed} due job(s).`);
  }

  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error('[Scheduler] Failed:', err);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
