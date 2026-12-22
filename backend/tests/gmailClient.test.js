'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseGmailMessage,
  stripQuotedHistory,
  extractEmailAddress,
} = require('../services/gmailClient');
const fixtures = require('./fixtures/gmailMessages');

test('Reply-To is used as the reply recipient while From is preserved', () => {
  const parsed = parseGmailMessage(fixtures.replyToMessage);

  assert.equal(parsed.messageId, 'msg-reply-to');
  assert.equal(parsed.threadId, 'thread-reply-to');
  assert.equal(parsed.from, 'Support Desk <support@example.com>');
  assert.equal(parsed.fromAddress, 'support@example.com');
  assert.equal(parsed.replyTo, 'billing+reply@example.com');
  assert.equal(parsed.replyRecipient, 'billing+reply@example.com');
  assert.equal(parsed.subject, 'Revised quote request');
  assert.equal(parsed.rfcMessageId, '<rfc-123@example.com>');
  assert.equal(parsed.inReplyTo, '<rfc-100@example.com>');
  assert.equal(parsed.references, '<rfc-100@example.com> <rfc-122@example.com>');
});

test('HTML email is sanitized and converted to clean text', () => {
  const parsed = parseGmailMessage(fixtures.htmlMessage);

  assert.match(parsed.text, /Hello there & welcome/);
  assert.match(parsed.text, /Second line <safe>/);
  assert.doesNotMatch(parsed.text, /alert\(|steal\(|color:red/);
  assert.match(parsed.html, /Hello <b>there<\/b>/);
  assert.doesNotMatch(parsed.html, /<script|onclick|onerror|javascript:/i);
  assert.equal(parsed.aiText, parsed.cleanText);
  assert.match(parsed.aiText, /Hello there & welcome/);
});

test('quoted conversation history is removed from AI text', () => {
  const parsed = parseGmailMessage(fixtures.quotedHistoryMessage);

  assert.match(parsed.text, /On Mon, 2 Feb 2026/);
  assert.match(parsed.cleanText, /We can accept net-30 terms/);
  assert.match(parsed.cleanText, /Please share the revised contract/);
  assert.doesNotMatch(parsed.aiText, /wrote:/);
  assert.doesNotMatch(parsed.aiText, /> Can you confirm/);
  assert.doesNotMatch(parsed.aiText, /Old Sender/);
});

test('stripQuotedHistory handles Outlook/forwarded blocks and bare quote lines', () => {
  assert.equal(stripQuotedHistory('New answer\n> old quote\n> more old'), 'New answer');
  assert.equal(
    stripQuotedHistory('New answer\n-----Original Message-----\nFrom: old@example.com'),
    'New answer'
  );
  assert.equal(
    stripQuotedHistory('New answer\nFrom: old@example.com\nSent: Monday\nSubject: old'),
    'New answer'
  );
});

test('attachment metadata is detected and excluded from message/AI text', () => {
  const parsed = parseGmailMessage(fixtures.attachmentMessage);

  assert.equal(parsed.attachments.length, 2);
  assert.deepEqual(parsed.attachments[0], {
    filename: 'invoice-2026-02.pdf',
    mimeType: 'application/pdf',
    size: 48213,
    attachmentId: 'ANGjdJ-attachment-1',
    partId: null,
    contentId: null,
  });
  assert.equal(parsed.attachments[1].filename, 'logo.png');
  assert.equal(parsed.attachments[1].mimeType, 'image/png');
  assert.equal(parsed.attachments[1].contentId, '<logo@vendor.example>');

  assert.match(parsed.aiText, /Amount due is Rs\. 5000/);
  assert.doesNotMatch(parsed.aiText, /ANGjdJ-attachment|invoice-2026-02\.pdf|logo\.png/);
  assert.equal(parsed.replyRecipient, 'accounts@vendor.example');
});

test('malformed messages and headers fail safe without throwing', () => {
  const parsed = parseGmailMessage(fixtures.malformedMessage);

  assert.equal(parsed.messageId, 'msg-malformed');
  assert.equal(parsed.threadId, 'thread-malformed');
  assert.equal(parsed.subject, 'No Subject');
  assert.equal(parsed.from, 'Broken Sender <<<not-an-email');
  assert.equal(parsed.replyTo, null);
  assert.equal(parsed.replyRecipient, null);
  assert.equal(parsed.rfcMessageId, null);
  assert.equal(parsed.text, 'Valid body survives malformed headers.');
  assert.equal(parsed.aiText, 'Valid body survives malformed headers.');
  assert.equal(parsed.html, '');

  assert.doesNotThrow(() => parseGmailMessage(null, 'fallback-id'));
  const fallback = parseGmailMessage(null, 'fallback-id');
  assert.equal(fallback.messageId, 'fallback-id');
  assert.equal(fallback.subject, 'No Subject');
  assert.equal(fallback.from, 'Unknown Sender');
  assert.deepEqual(fallback.attachments, []);
});

test('extractEmailAddress handles display names, malformed values and absent Reply-To', () => {
  assert.equal(extractEmailAddress('"Doe, John" <john@example.com>'), 'john@example.com');
  assert.equal(extractEmailAddress('plain@example.com'), 'plain@example.com');
  assert.equal(extractEmailAddress('not an email <<<'), null);
  assert.equal(extractEmailAddress({}), null);

  const noReplyTo = {
    id: 'msg-no-reply-to',
    payload: { headers: [{ name: 'From', value: 'Owner <owner@example.com>' }] },
  };
  const parsed = parseGmailMessage(noReplyTo);
  assert.equal(parsed.replyTo, null);
  assert.equal(parsed.replyRecipient, 'owner@example.com');
});
