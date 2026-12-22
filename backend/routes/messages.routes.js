'use strict';

const express = require('express');
const router = express.Router();
const { google } = require('googleapis');
const User = require('../models/User');
const Message = require('../models/Message'); 
const protect = require('../middleware/auth');
const messageController = require('../controllers/messageController');
const { generateDraft } = require('../controllers/replyDraftController');
const { fetchMessageById, setupPubSubWatch } = require('../services/gmailService');
const deliveryService = require('../services/deliveryService');
const jobWorker = require('../services/jobWorker');

const oauth2Client = new google.auth.OAuth2(
  process.env.GMAIL_CLIENT_ID,
  process.env.GMAIL_CLIENT_SECRET,
  process.env.GMAIL_REDIRECT_URI
);

// ── Gmail Authentication Flows ────────────────────────────────────────────────
router.get('/gmail/auth', (req, res) => {
  const { tenantId } = req.query;
  if (!tenantId) return res.status(400).send('Missing required query param: tenantId');

  const scopes = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send'
  ];

  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline', 
    scope: scopes,
    prompt: 'consent',
    state: tenantId,
  });
  res.redirect(url);
});

router.get('/gmail/callback', async (req, res) => {
  const { code, state: tenantId } = req.query;
  if (!code || !tenantId) return res.status(400).send('Missing callback initialization data.');

  const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

  try {
    const { tokens } = await oauth2Client.getToken(code);
    const tenant = await User.findById(tenantId);
    if (!tenant) return res.status(404).send('<h1>❌ Error: Tenant profile mismatch.</h1>');

    tenant.googleAccessToken = tokens.access_token;
    if (tokens.refresh_token) tenant.googleRefreshToken = tokens.refresh_token;
    if (tokens.expiry_date) tenant.googleTokenExpiry = new Date(tokens.expiry_date);

    oauth2Client.setCredentials(tokens);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const profile = await gmail.users.getProfile({ userId: 'me' });
    
    tenant.googleEmail = profile.data.emailAddress;
    // Set the baseline historyId immediately upon OAuth login
    tenant.lastGmailHistoryId = profile.data.historyId;
    // Reconnecting clears any previous token/watch failure flags.
    tenant.gmailReconnectRequired = false;
    tenant.gmailAuthError = null;

    await tenant.save();

    // Automatically establish the Gmail Pub/Sub watch subscription
    try {
      await setupPubSubWatch(tenant._id);
      console.log(`[Gmail Auth Callback] Successfully established Pub/Sub watch for tenant ${tenant._id}`);
    } catch (watchErr) {
      console.error(`[Gmail Auth Callback] Failed to automatically register Pub/Sub watch: ${watchErr.message}`);
    }

    // FIX: redirect back to the frontend settings page instead of dead-ending
    // on a static HTML string the user has to manually navigate away from.
    return res.redirect(`${FRONTEND_URL}/settings?gmail=connected`);
  } catch (error) {
    return res.redirect(`${FRONTEND_URL}/settings?gmail=error&message=${encodeURIComponent(error.message)}`);
  }
});

// ── Background Ingestion Handlers ─────────────────────────────────────────────
router.post('/gmail/fetch', protect, async (req, res) => {
  const { messageId } = req.body;
  if (!messageId) return res.status(400).json({ success: false, error: 'Missing parameter: messageId' });

  try {
    const emailData = await fetchMessageById(req.user.id, messageId);
    return res.status(200).json({ success: true, data: emailData });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/gmail/watch-renew', protect, async (req, res) => {
  try {
    const watchConfirmation = await setupPubSubWatch(req.user.id);
    return res.status(200).json({ success: true, message: 'Pub/Sub loop renewed.', data: watchConfirmation });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Manual Gmail catch-up sync. Enqueues the same durable job type as Pub/Sub
// pushes and polling, deduped per tenant so sync jobs never overlap.
router.post('/gmail/sync', protect, async (req, res) => {
  try {
    const { job, created } = await jobWorker.enqueueJob({
      type: 'gmail_sync',
      payload: { tenantId: String(req.user.id), historyId: null, trigger: 'manual' },
      dedupeKey: `gmail_sync:${req.user.id}`,
    });
    return res.status(202).json({
      success: true,
      queued: true,
      created,
      data: { jobId: job._id, status: job.status },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Gmail synchronization enqueue failed.',
      error: error.message,
    });
  }
});

// ── Inbox Pipeline Feed & Metrics ──────────────────────────────
router.get('/messages', protect, messageController.getMessages);

// FIX: scoped to the authenticated tenant only — was previously a global
// count across every tenant in the database.
router.get('/messages/metrics/today', protect, async (req, res) => {
  try {
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(); endOfToday.setHours(23, 59, 59, 999);

    const classificationCount = await Message.countDocuments({
      tenantId: req.user.id,
      createdAt: { $gte: startOfToday, $lte: endOfToday }
    });
    return res.status(200).json({ success: true, classifiedToday: classificationCount });
  } catch (err) {
    return res.status(500).json({ success: false, classifiedToday: 0, error: err.message });
  }
});

// ── AI Reply Draft Generation (Phase 3) ──
// Generates a grounded draft for an inbound event. This endpoint never sends
// email; approval/delivery goes through draftService + deliveryService.
router.post('/messages/:eventId/draft', protect, generateDraft);

// ── Secure Dynamic Reply Pipeline (Per-Tenant) ──
// Manual replies use the exact same deliveryService as approved AI drafts:
// deterministic Message-ID, Gmail thread preservation, timeout reconciliation
// and no blind retries.
router.post('/messages/reply', protect, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { recipientEmail, subject, replyText, threadId } = body;

    if (!recipientEmail || !replyText) {
      return res.status(400).json({ success: false, message: 'Missing recipient email or reply message payload.' });
    }

    const result = await deliveryService.sendManualReply({
      userId: req.user.id,
      actor: req.user.email || String(req.user.id),
      recipientEmail,
      subject,
      replyText,
      threadId,
      inReplyTo: body.inReplyTo,
      references: body.references,
      inboundMessageId: body.inboundMessageId || body.messageId,
      eventId: body.eventId,
      cc: body.cc,
      bcc: body.bcc,
      clientRequestId: body.clientRequestId || body.idempotencyKey,
      idempotencyKey: req.headers['idempotency-key'] || body.idempotencyKey,
    });

    if (result.status === 'sent') {
      return res.status(200).json({
        success: true,
        message: `Gmail accepted the reply from ${result.message?.sender || 'the connected account'}. This is not a customer delivery or read confirmation.`,
        data: result.message || {
          recipient: result.recipientEmail,
          subject: result.subject,
          text: replyText,
          direction: 'outbound',
          status: 'resolved',
          threadId: result.threadId,
          rfcMessageId: result.messageId,
        },
        delivery: result.delivery,
      });
    }

    const status = result.status === 'unconfirmed' ? 504 : 502;
    return res.status(status).json({
      success: false,
      code: result.code || (result.status === 'unconfirmed' ? 'DELIVERY_UNCONFIRMED' : 'DELIVERY_FAILED'),
      message:
        result.lastError ||
        (result.status === 'unconfirmed'
          ? 'Gmail delivery could not be confirmed; the reply was not retried automatically.'
          : 'Gmail rejected the reply.'),
      delivery: result.delivery,
    });
  } catch (err) {
    console.error('[Outbound Pipeline Error Details]:', err);
    return res.status(err.statusCode || 500).json({
      success: false,
      code: err.code || 'DELIVERY_ERROR',
      message: err.message || 'Critical pipeline reply execution fault.',
    });
  }
});

// GET /api/auth/me — retrieves the current user profile (with googleEmail) from DB
router.get('/auth/me', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('+googleEmail');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    return res.status(200).json({ success: true, user });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error.', error: err.message });
  }
});

module.exports = router;