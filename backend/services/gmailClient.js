'use strict';

/**
 * Safe Gmail message parsing helpers.
 *
 * Gmail's API returns a MIME tree with base64url-encoded bodies, untrusted
 * header values, and attachments. This module normalizes that payload without
 * throwing on malformed data, keeps attachment bytes out of AI text, and
 * strips quoted conversation history for the `aiText`/`cleanText` fields.
 */

const MAX_HEADER_VALUE_LENGTH = 20_000;

function normalizeHeaderValue(value) {
  if (value == null) return '';
  let text;
  if (Array.isArray(value)) {
    text = value.map((v) => normalizeHeaderValue(v)).join(', ');
  } else if (typeof value === 'object') {
    text = '';
  } else {
    text = String(value);
  }
  // Unfold folded headers and strip CR/LF to avoid header injection/hangs.
  return text.replace(/\r?\n[ \t]+/g, ' ').replace(/[\r\n]+/g, ' ').trim();
}

function parseHeaders(headers) {
  const result = {};
  if (!Array.isArray(headers)) return result;

  for (const header of headers) {
    if (!header || typeof header !== 'object') continue;
    if (typeof header.name !== 'string') continue;
    const name = header.name.trim().toLowerCase();
    if (!name) continue;
    if (!(name in result)) {
      result[name] = normalizeHeaderValue(header.value).slice(0, MAX_HEADER_VALUE_LENGTH);
    }
  }
  return result;
}

function extractEmailAddress(value) {
  if (value == null) return null;
  const text = normalizeHeaderValue(value);
  if (!text) return null;

  const emailPattern = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

  // Prefer addresses inside angle brackets: "Name <user@example.com>".
  const angleMatches = [...text.matchAll(/<([^<>]+)>/g)];
  for (const match of angleMatches) {
    const candidate = match[1].trim();
    const found = candidate.match(emailPattern);
    if (found && found[0]) return found[0];
  }

  const direct = text.match(emailPattern);
  return direct && direct[0] ? direct[0] : null;
}

function parseAddressHeader(value) {
  if (value == null) return null;
  const raw = normalizeHeaderValue(value);
  if (!raw) return null;
  const address = extractEmailAddress(raw);
  if (!address) return null;

  const displayMatch = raw.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>/);
  return {
    raw,
    address,
    name: displayMatch ? displayMatch[1].trim() : null,
  };
}

function extractReplyRecipient(headersMap) {
  const replyToHeader = headersMap['reply-to'] || '';
  const fromHeader = headersMap.from || '';
  const replyToAddress = extractEmailAddress(replyToHeader);
  const fromAddress = extractEmailAddress(fromHeader);
  return {
    replyToHeader: replyToHeader || null,
    replyTo: replyToAddress,
    fromAddress,
    replyRecipient: replyToAddress || fromAddress || null,
  };
}

function decodeBase64Url(data) {
  if (typeof data !== 'string' || !data.trim()) return '';
  try {
    const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch (_) {
    return '';
  }
}

function decodeHtmlEntities(text) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '-',
    mdash: '-',
    hellip: '...',
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"',
  };

  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    }
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : match;
  });
}

function sanitizeHtml(html) {
  if (html == null) return '';
  let safe = String(html);

  // Drop comments and executable/embedded elements, including their content.
  safe = safe.replace(/<!--[\s\S]*?-->/g, '');
  safe = safe.replace(
    /<(script|style|iframe|object|embed|template|noscript|head|title|svg|math|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    ''
  );
  safe = safe.replace(
    /<\/?(script|style|iframe|object|embed|template|noscript|head|title|svg|math|form)\b[^>]*>/gi,
    ''
  );

  // Remove inline event handlers and dangerous URL schemes.
  safe = safe.replace(/\s+on[a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  safe = safe.replace(
    /\s+(href|src|xlink:href)\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*'|(?:javascript|vbscript|data):[^\s>]+)/gi,
    ''
  );

  return safe;
}

function htmlToText(html) {
  let text = sanitizeHtml(html);
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<li\b[^>]*>/gi, '- ');
  text = text.replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n');
  text = text.replace(/<[^>]*>/g, '');
  text = decodeHtmlEntities(text);
  text = text.replace(/\r\n?/g, '\n');
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
  text = text.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n');
  return text.trim();
}

function stripQuotedHistory(text) {
  if (text == null) return '';
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const kept = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    // Quoted line (including nested >> quotes).
    if (/^>/.test(trimmed)) continue;

    // Gmail / Apple Mail attribution line.
    if (/^On\s.+wrote:\s*$/i.test(trimmed) || /^On\s.+wrote:\s+\S/i.test(trimmed)) break;

    // Outlook / forwarded reply separators.
    if (/^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}$/i.test(trimmed)) break;
    if (/^_{5,}\s*$/i.test(trimmed)) break;

    // Outlook-style header block immediately following the current message.
    if (
      /^(From|De|Von):\s*\S+/i.test(trimmed) &&
      i + 1 < lines.length &&
      /^(Sent|Date|To|Subject|Cc):\s*/i.test(lines[i + 1].trim())
    ) {
      break;
    }

    kept.push(line);
  }

  return kept
    .join('\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectBodyAndAttachments(payload) {
  const textParts = [];
  const htmlParts = [];
  const attachments = [];
  const seenParts = new Set();

  function walk(part, depth = 0) {
    if (!part || typeof part !== 'object' || depth > 50 || seenParts.has(part)) return;
    seenParts.add(part);

    const mimeType = typeof part.mimeType === 'string' ? part.mimeType.toLowerCase() : '';
    const filename = typeof part.filename === 'string' ? part.filename.trim() : '';
    const body = part.body && typeof part.body === 'object' ? part.body : {};
    const attachmentId = typeof body.attachmentId === 'string' ? body.attachmentId : null;
    const size = typeof body.size === 'number' && Number.isFinite(body.size) ? body.size : null;
    const isMultipart = mimeType.startsWith('multipart/') || Array.isArray(part.parts);

    if (!isMultipart) {
      const isAttachment =
        Boolean(filename) ||
        Boolean(attachmentId) ||
        (Boolean(mimeType) && !mimeType.startsWith('text/'));

      if (isAttachment) {
        if (filename || attachmentId || size != null) {
          attachments.push({
            filename: filename || null,
            mimeType: mimeType || 'application/octet-stream',
            size,
            attachmentId,
            partId: typeof part.partId === 'string' ? part.partId : null,
            contentId: part.headers
              ? parseHeaders(part.headers)['content-id'] || null
              : null,
          });
        }
      } else if (mimeType === 'text/plain' || mimeType === '') {
        const decoded = decodeBase64Url(body.data);
        if (decoded) textParts.push(decoded);
      } else if (mimeType === 'text/html') {
        const decoded = decodeBase64Url(body.data);
        if (decoded) htmlParts.push(decoded);
      }
    }

    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child, depth + 1);
    }
  }

  walk(payload);
  return { textParts, htmlParts, attachments };
}

function parseGmailMessage(message, fallbackMessageId) {
  const data = message && typeof message === 'object' ? message : {};
  const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
  const headers = parseHeaders(payload.headers);
  const bodyData = collectBodyAndAttachments(payload);

  const subject = headers.subject || 'No Subject';
  const from = headers.from || 'Unknown Sender';
  const recipientInfo = extractReplyRecipient(headers);

  const rawText = bodyData.textParts.join('\n\n').trim();
  const html = bodyData.htmlParts.length > 0
    ? sanitizeHtml(bodyData.htmlParts.join('\n'))
    : '';
  const htmlText = bodyData.htmlParts.length > 0
    ? htmlToText(bodyData.htmlParts.join('\n'))
    : '';

  const snippet = typeof data.snippet === 'string' ? data.snippet : '';
  // Prefer text/plain, then HTML-derived text, then Gmail's plain snippet.
  const text = rawText || htmlText || snippet;
  const cleanText = stripQuotedHistory(text);
  const aiText = cleanText;

  const messageId =
    (typeof data.id === 'string' && data.id) ||
    (fallbackMessageId != null ? String(fallbackMessageId) : null);
  const threadId = typeof data.threadId === 'string' && data.threadId ? data.threadId : null;

  return {
    messageId,
    threadId,
    rfcMessageId: headers['message-id'] || null,
    inReplyTo: headers['in-reply-to'] || null,
    references: headers.references || null,
    from,
    fromAddress: recipientInfo.fromAddress,
    replyToHeader: recipientInfo.replyToHeader,
    replyTo: recipientInfo.replyTo,
    replyRecipient: recipientInfo.replyRecipient,
    subject,
    snippet: snippet || cleanText.slice(0, 200),
    text,
    cleanText,
    aiText,
    html,
    attachments: bodyData.attachments,
    headers,
    labelIds: Array.isArray(data.labelIds) ? data.labelIds.filter((x) => typeof x === 'string') : [],
    rawPayload: data,
  };
}

module.exports = {
  parseGmailMessage,
  parseHeaders,
  extractEmailAddress,
  parseAddressHeader,
  extractReplyRecipient,
  decodeBase64Url,
  decodeHtmlEntities,
  sanitizeHtml,
  htmlToText,
  stripQuotedHistory,
};
