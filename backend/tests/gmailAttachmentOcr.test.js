'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSupportedAttachment,
  safeFilename,
} = require('../services/gmailAttachmentOcrService');

test('Gmail OCR accepts only supported image/PDF MIME types within the size limit', () => {
  assert.equal(isSupportedAttachment({ mimeType: 'image/jpeg', size: 1024 }), true);
  assert.equal(isSupportedAttachment({ mimeType: 'image/png', size: 10 * 1024 * 1024 }), true);
  assert.equal(isSupportedAttachment({ mimeType: 'application/pdf', size: 10 * 1024 * 1024 + 1 }), false);
  assert.equal(isSupportedAttachment({ mimeType: 'text/html', size: 100 }), false);
  assert.equal(isSupportedAttachment({ mimeType: 'image/svg+xml', size: 100 }), false);
});

test('Gmail OCR filename sanitization prevents path traversal and adds known extensions', () => {
  assert.equal(safeFilename('../../invoice.pdf', 'application/pdf'), 'invoice.pdf');
  assert.equal(safeFilename('photo', 'image/png'), 'photo.png');
  assert.equal(safeFilename('bad name?.jpg', 'image/jpeg'), 'bad_name_.jpg');
});
