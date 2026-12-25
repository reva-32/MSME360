'use strict';

const User = require('../models/user');
const { parseGmailMessage } = require('./gmailClient');
const { encryptSecret, decryptSecret } = require('../utils/secretBox');
const env = require('../config/env');

// Loaded lazily so importing this module (and running sync unit tests with
// injected Gmail clients) does not pay the large googleapis startup cost.
function loadGoogleApis() {
  return require('googleapis').google;
}

function reconnectError(message) {
  const err = new Error(message);
  err.code = 'GMAIL_RECONNECT_REQUIRED';
  err.nonRetryable = true;
  return err;
}

function isGmailReconnectError(err) {
  if (!err) return false;
  if (err.code === 'GMAIL_RECONNECT_REQUIRED') return true;

  const status = Number(err.code || err.status || err.response?.status);
  if (status === 401 || status === 400) {
    const text = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
    if (
      text.includes('invalid_grant') ||
      text.includes('invalid_token') ||
      text.includes('revoked') ||
      text.includes('reauth') ||
      text.includes('reconnect')
    ) {
      return true;
    }
  }

  const message = `${err.message || ''} ${err.response?.data?.error || ''}`.toLowerCase();
  return (
    message.includes('invalid_grant') ||
    message.includes('token has been expired or revoked') ||
    message.includes('not completed google onboarding') ||
    message.includes('reconnect') ||
    message.includes('re-authorize') ||
    message.includes('reauth')
  );
}

/**
 * Helper to build an isolated, auto-refreshing OAuth2 Client for a specific tenant.
 * Uses the FLAT fields defined on the User schema (googleAccessToken,
 * googleRefreshToken, googleTokenExpiry) — NOT a nested `googleTokens` object,
 * which does not exist on the schema and would be silently dropped on save.
 */
async function getOAuth2ClientForTenant(tenantId) {
  // googleAccessToken / googleRefreshToken are `select: false` on the schema,
  // so they must be explicitly requested here.
  const user = await User.findById(tenantId).select('+googleAccessToken +googleRefreshToken');

  if (user && user.gmailReconnectRequired) {
    throw reconnectError(
      `[Gmail OAuth] Tenant ${tenantId} must reconnect Gmail; previous authorization failed.`
    );
  }

  if (!user || !user.googleRefreshToken) {
    throw reconnectError(
      `[Gmail OAuth] Tenant ${tenantId} has not completed Google onboarding authorization.`
    );
  }

  const google = loadGoogleApis();
  const oauth2Client = new google.auth.OAuth2(
    env.googleClientId,
    env.googleClientSecret,
    env.googleRedirectUri
  );

  oauth2Client.setCredentials({
    access_token: decryptSecret(user.googleAccessToken),
    refresh_token: decryptSecret(user.googleRefreshToken),
    expiry_date: user.googleTokenExpiry ? Number(user.googleTokenExpiry) : undefined,
  });

  // Event listener: triggered automatically by googleapis when the access_token expires
  oauth2Client.on('tokens', async (tokens) => {
    console.log(`[Gmail OAuth] Access token refreshed for tenant ${tenantId}.`);

    user.googleAccessToken = encryptSecret(tokens.access_token);
    if (tokens.refresh_token) user.googleRefreshToken = encryptSecret(tokens.refresh_token);
    if (tokens.expiry_date) user.googleTokenExpiry = Number(tokens.expiry_date);

    await user.save();
    console.log(`[Gmail OAuth] Tokens persisted for tenant ${tenantId}.`);
  });

  return oauth2Client;
}

/**
 * Message fetching by ID — pulls the full MIME tree and parses headers,
 * clean text/HTML, Reply-To recipient, identifiers and attachment metadata.
 */
async function fetchMessageById(tenantId, messageId) {
  try {
    const auth = await getOAuth2ClientForTenant(tenantId);
    const gmail = loadGoogleApis().gmail({ version: 'v1', auth });

    const response = await gmail.users.messages.get({
      userId: 'me',
      id: messageId,
    });

    return parseGmailMessage(response.data, messageId);
  } catch (error) {
    console.error(`[Gmail Service] Fetching message ${messageId} failed:`, error.message);
    throw error;
  }
}

/**
 * Download a Gmail attachment only when explicitly requested by the OCR job.
 * Attachment bytes are never persisted in MongoDB or included in AI prompts.
 */
async function fetchAttachment(tenantId, messageId, attachmentId, options = {}) {
  if (!messageId || !attachmentId) throw new Error('messageId and attachmentId are required.');
  const auth = await getOAuth2ClientForTenant(tenantId);
  const gmail = loadGoogleApis().gmail({ version: 'v1', auth });
  const response = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId: String(messageId),
    id: String(attachmentId),
  });
  const encoded = response.data?.data || '';
  const buffer = Buffer.from(String(encoded).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const maxBytes = Number(options.maxBytes) || 10 * 1024 * 1024;
  if (buffer.length > maxBytes) throw new Error('Attachment exceeds the 10 MB OCR limit.');
  return buffer;
}

/**
 * Fetches every page of Gmail history since `startHistoryId`.
 *
 * Returns history records in the order Gmail reported them. Each record keeps
 * its own historyId so the sync service can advance the tenant cursor only
 * after every message in that record has been saved.
 */
async function listHistory(tenantId, startHistoryId, options = {}) {
  let gmail = options.gmail;

  if (!gmail) {
    const auth = await getOAuth2ClientForTenant(tenantId);
    gmail = loadGoogleApis().gmail({ version: 'v1', auth });
  }

  const records = [];
  let pageToken;

  do {
    const resp = await gmail.users.history.list({
      userId: 'me',
      startHistoryId,
      historyTypes: ['messageAdded'],
      ...(pageToken ? { pageToken } : {}),
    });

    for (const h of resp.data?.history || []) {
      const messages = [];

      for (const m of h.messagesAdded || []) {
        const message = m.message || {};
        const labelIds = message.labelIds || [];

        // Skip anything that's a sent message (your own reply) rather than
        // a genuine inbound message landing in the inbox.
        const isSent = labelIds.includes('SENT');
        const isInbox = labelIds.includes('INBOX');

        if (!message.id || isSent || !isInbox) continue;

        messages.push({
          messageId: message.id,
          threadId: message.threadId,
          labelIds,
        });
      }

      records.push({
        historyId: h.id != null ? String(h.id) : null,
        messages,
      });
    }

    pageToken = resp.data?.nextPageToken;
  } while (pageToken);

  return records;
}

/**
 * Diffs mailbox history since `startHistoryId` and returns the deduped list
 * of message IDs that were added.
 */
async function listNewMessageIds(tenantId, startHistoryId, options = {}) {
  const records = await listHistory(tenantId, startHistoryId, options);
  const messageIds = new Set();

  for (const record of records) {
    for (const message of record.messages) {
      messageIds.add(message.messageId);
    }
  }

  return Array.from(messageIds);
}

/**
 * Reads the mailbox's current historyId. Used as the target cursor for manual
 * catch-up syncs.
 */
async function getCurrentHistoryId(tenantId, options = {}) {
  let gmail = options.gmail;

  if (!gmail) {
    const auth = await getOAuth2ClientForTenant(tenantId);
    gmail = loadGoogleApis().gmail({ version: 'v1', auth });
  }

  const profile = await gmail.users.getProfile({ userId: 'me' });
  return profile.data?.historyId != null ? String(profile.data.historyId) : null;
}

/**
 * Lists recent inbox message IDs. Used as the safe fallback when Gmail reports
 * that a stored history cursor is too old/expired (404) and exact history can
 * no longer be replayed.
 */
async function listRecentInboxMessageIds(tenantId, options = {}) {
  let gmail = options.gmail;

  if (!gmail) {
    const auth = await getOAuth2ClientForTenant(tenantId);
    gmail = loadGoogleApis().gmail({ version: 'v1', auth });
  }

  const requested = Number(options.maxMessages);
  const maxMessages = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), 500)
    : 100;

  const resp = await gmail.users.messages.list({
    userId: 'me',
    labelIds: ['INBOX'],
    maxResults: maxMessages,
  });

  const ids = [];
  const seen = new Set();
  for (const message of resp.data?.messages || []) {
    if (!message?.id || seen.has(message.id)) continue;
    seen.add(message.id);
    ids.push(message.id);
    if (ids.length >= maxMessages) break;
  }

  return ids;
}

/**
 * Pub/Sub watch setup (must be renewed every 7 days).
 */
async function setupPubSubWatch(tenantId) {
  try {
    const auth = await getOAuth2ClientForTenant(tenantId);
    const gmail = loadGoogleApis().gmail({ version: 'v1', auth });

    const topicName = env.googlePubsubTopic;
    if (!topicName) throw new Error('GOOGLE_PUBSUB_TOPIC is not configured.');

    const response = await gmail.users.watch({
      userId: 'me',
      requestBody: {
        topicName,
        labelIds: ['INBOX'],
        labelFilterBehavior: 'INCLUDE',
      },
    });

    const expirationEpoch = response.data.expiration;
    console.log(`[Gmail Pub/Sub] Watch established for ${tenantId}. Expires at epoch: ${expirationEpoch}`);

    const profile = await gmail.users.getProfile({ userId: 'me' });
    const currentHistoryId = profile.data.historyId;

    const user = await User.findById(tenantId);
    user.gmailWatchExpiration = new Date(Number(expirationEpoch));
    if (!user.lastGmailHistoryId && currentHistoryId) {
      user.lastGmailHistoryId = currentHistoryId;
      console.log(`[Gmail Service] Initialized lastGmailHistoryId to ${currentHistoryId} for tenant ${tenantId}`);
    }
    await user.save();

    return response.data;
  } catch (error) {
    console.error(`[Gmail Service] Registering Pub/Sub watch failed:`, error.message);
    throw error;
  }
}

module.exports = {
  getOAuth2ClientForTenant,
  isGmailReconnectError,
  fetchMessageById,
  fetchAttachment,
  listHistory,
  listNewMessageIds,
  listRecentInboxMessageIds,
  getCurrentHistoryId,
  setupPubSubWatch,
};