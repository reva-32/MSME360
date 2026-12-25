'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const Message = require('../models/Message');
const DecisionEvent = require('../models/DecisionEvent');
const gmailService = require('./gmailService');
const { scanInvoice, parseOcrText } = require('./ocrService');

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const SUPPORTED_MIME_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/tiff', 'application/pdf',
]);

function isSupportedAttachment(file = {}) {
  const mime = String(file.mimeType || '').toLowerCase();
  const size = Number(file.size || 0);
  return SUPPORTED_MIME_TYPES.has(mime) && (!size || (size > 0 && size <= MAX_ATTACHMENT_BYTES));
}

function safeFilename(value, mimeType) {
  const base = path.basename(String(value || 'attachment')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  if (path.extname(base)) return base;
  const ext = mimeType === 'application/pdf' ? '.pdf'
    : mimeType === 'image/png' ? '.png'
      : mimeType === 'image/webp' ? '.webp'
        : mimeType === 'image/tiff' ? '.tiff' : '.jpg';
  return base + ext;
}

async function extractAttachment(buffer, filename, mimeType) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'msme360-ocr-'));
  const filePath = path.join(directory, safeFilename(filename, mimeType));
  try {
    await fs.writeFile(filePath, buffer, { flag: 'wx' });
    if (mimeType === 'application/pdf') {
      const pdfParse = require('pdf-parse');
      const parsed = await pdfParse(buffer);
      const text = String(parsed?.text || '').trim();
      if (text.length > 10) {
        return { rawText: text.slice(0, 15000), structured: await parseOcrText(text) };
      }
      // Some libvips builds can rasterize PDF pages through sharp. If not,
      // the failure is recorded and the owner can upload the page as an image.
    }
    const result = await scanInvoice(filePath);
    return {
      rawText: String(result.rawText || '').slice(0, 15000),
      structured: result.structured || null,
    };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function processGmailAttachment(payload, deps = {}) {
  const MessageModel = deps.Message || Message;
  const DecisionEventModel = deps.DecisionEvent || DecisionEvent;
  const gmail = deps.gmailService || gmailService;
  const { tenantId, messageId, attachmentId, filename, mimeType } = payload || {};
  if (!tenantId || !messageId || !attachmentId) throw new Error('Gmail attachment OCR job is missing required identifiers.');
  if (!isSupportedAttachment({ mimeType, size: payload.size })) {
    return { skipped: true, reason: 'Unsupported attachment type or size.' };
  }

  const message = await MessageModel.findOne({
    tenantId, platform: 'gmail', externalId: String(messageId),
  });
  if (!message) return { skipped: true, reason: 'Source email no longer exists.' };

  const previous = Array.isArray(message.aiAnalysis?.attachmentOcr) ? message.aiAnalysis.attachmentOcr : [];
  if (previous.some((item) => item.attachmentId === String(attachmentId) && item.status === 'processed')) {
    return { duplicate: true };
  }

  const buffer = await gmail.fetchAttachment(tenantId, messageId, attachmentId, { maxBytes: MAX_ATTACHMENT_BYTES });
  if (!buffer?.length) throw new Error('Gmail returned an empty attachment.');
  if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('Attachment exceeds the 10 MB OCR limit.');

  let extracted;
  try {
    extracted = await extractAttachment(buffer, filename, mimeType);
  } catch (error) {
    const failed = {
      attachmentId: String(attachmentId),
      filename: String(filename || 'attachment').slice(0, 180),
      mimeType,
      status: 'failed',
      error: String(error.message || error).slice(0, 500),
      processedAt: new Date(),
    };
    const next = [...previous.filter((item) => item.attachmentId !== String(attachmentId)), failed];
    message.aiAnalysis = { ...(message.aiAnalysis || {}), attachmentOcr: next };
    await message.save();
    await DecisionEventModel.findOneAndUpdate(
      { userId: tenantId, 'content.gmailMessageId': String(messageId) },
      { $set: { 'content.attachmentOcr': next } }
    );
    throw error;
  }

  const entry = {
    attachmentId: String(attachmentId),
    filename: String(filename || 'attachment').slice(0, 180),
    mimeType,
    status: 'processed',
    rawText: extracted.rawText,
    structured: extracted.structured,
    processedAt: new Date(),
  };
  const next = [...previous.filter((item) => item.attachmentId !== String(attachmentId)), entry];
  message.aiAnalysis = { ...(message.aiAnalysis || {}), attachmentOcr: next };
  await message.save();
  await DecisionEventModel.findOneAndUpdate(
    { userId: tenantId, 'content.gmailMessageId': String(messageId) },
    { $set: { 'content.attachmentOcr': next } }
  );
  return { processed: true, attachmentId: String(attachmentId), textLength: extracted.rawText.length };
}

module.exports = {
  MAX_ATTACHMENT_BYTES,
  SUPPORTED_MIME_TYPES,
  isSupportedAttachment,
  safeFilename,
  extractAttachment,
  processGmailAttachment,
};
