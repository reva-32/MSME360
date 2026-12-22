'use strict';

/**
 * Inbound email filtering.
 *
 * This module runs BEFORE any customer creation, AI/Groq analysis or Hindsight
 * memory ingestion. It is intentionally conservative: genuine customer
 * enquiries default to `filtered: false` and must match a strong, specific
 * signal to be filtered.
 *
 * Filtered messages are never deleted. Callers persist them in the inbox with
 * `status: 'filtered'` and store the returned decision so the reason remains
 * auditable.
 */

const {
  parseHeaders,
  extractEmailAddress,
  parseGmailMessage,
} = require('./gmailClient');

const FILTER_CATEGORIES = Object.freeze({
  SELF_SENT: 'self_sent',
  NO_REPLY: 'no_reply',
  BULK_NEWSLETTER: 'bulk_newsletter',
  PROMOTION: 'promotion',
  AUTOMATED_NOTIFICATION: 'automated_notification',
  BOUNCE: 'bounce',
  CUSTOMER_ENQUIRY: 'customer_enquiry',
});

const REASON_CODES = Object.freeze({
  BUSINESS_SELF_SENT: 'BUSINESS_SELF_SENT',
  NO_REPLY_SENDER: 'NO_REPLY_SENDER',
  BULK_MAILING_HEADERS: 'BULK_MAILING_HEADERS',
  PROMOTIONAL_CONTENT: 'PROMOTIONAL_CONTENT',
  AUTOMATED_NOTIFICATION: 'AUTOMATED_NOTIFICATION',
  DELIVERY_FAILURE_BOUNCE: 'DELIVERY_FAILURE_BOUNCE',
  GENUINE_CUSTOMER_ENQUIRY: 'GENUINE_CUSTOMER_ENQUIRY',
});

const BULK_HEADERS = [
  'list-unsubscribe',
  'list-unsubscribe-post',
  'list-id',
  'list-help',
  'list-subscribe',
  'list-post',
  'list-owner',
  'list-archive',
];

const MARKETING_LOCAL_RE =
  /^(?:newsletters?|news|promo(?:tions?)?|marketing|campaigns?|offers?|deals?|digest|bulletins?|announcements?)(?:[+._-].*)?$/i;
const AUTOMATED_LOCAL_RE =
  /^(?:notifications?|notify|alerts?|system|automated|auto[-_.]?responder|mailer)(?:[+._-].*)?$/i;
const BOUNCE_LOCAL_RE =
  /^(?:mailer[-_.]?daemon|postmaster|mail[-_.]?daemon|bounces?|bounce[-_.]?notifications?|returned[-_.]?mail|delivery[-_.]?failure)(?:[+._-].*)?$/i;
const NO_REPLY_LOCAL_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply)(?:[+._-].*)?$|(?:^|[-_.])no[-_.]?reply(?:$|[-_.+])/i;

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (value != null && typeof value !== 'object' && String(value).trim()) {
      return String(value);
    }
  }
  return '';
}

function normalizeHeadersObject(rawHeaders) {
  if (Array.isArray(rawHeaders)) return parseHeaders(rawHeaders);

  const map = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return map;

  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof key !== 'string' || !key.trim()) continue;
    const name = key.trim().toLowerCase();
    if (name in map) continue;
    if (Array.isArray(value)) {
      map[name] = value
        .filter((v) => v != null && typeof v !== 'object')
        .map((v) => String(v).trim())
        .filter(Boolean)
        .join(', ');
    } else if (value != null && typeof value !== 'object') {
      map[name] = String(value).replace(/[\r\n]+/g, ' ').trim();
    } else {
      map[name] = '';
    }
  }
  return map;
}

function normalizeMessage(input) {
  let data = input && typeof input === 'object' ? input : {};

  // Accept a raw Gmail API message as a convenience.
  if (data.payload && !data.from && !data.headers) {
    try {
      data = parseGmailMessage(data);
    } catch (_) {
      // Fall through with whatever fields are available.
    }
  }

  let headers = normalizeHeadersObject(data.headers);
  if (data.payload && data.payload.headers) {
    const payloadHeaders = parseHeaders(data.payload.headers);
    headers = { ...payloadHeaders, ...headers };
  }

  const fromHeader = firstNonEmptyString(data.from, data.sender, headers.from);
  const fromAddressRaw =
    firstNonEmptyString(data.fromAddress) || extractEmailAddress(fromHeader) || '';
  const fromAddress = fromAddressRaw.toLowerCase();

  const labelIds = []
    .concat(
      Array.isArray(data.labelIds) ? data.labelIds : [],
      Array.isArray(data.labels) ? data.labels : [],
      Array.isArray(data.rawPayload?.labelIds) ? data.rawPayload.labelIds : []
    )
    .filter((label) => typeof label === 'string')
    .map((label) => label.trim().toUpperCase())
    .filter(Boolean);

  const text = firstNonEmptyString(
    data.aiText,
    data.cleanText,
    data.text,
    data.body,
    data.snippet,
    ''
  );
  const subject = firstNonEmptyString(data.subject, headers.subject, '');

  return {
    fromHeader,
    fromAddress,
    replyToHeader: firstNonEmptyString(data.replyTo, headers['reply-to'], ''),
    subject,
    text,
    headers,
    labelIds,
  };
}

function addBusinessEmail(set, value) {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const item of value) addBusinessEmail(set, item);
    return;
  }
  if (typeof value === 'object') {
    addBusinessEmail(set, value.googleEmail);
    addBusinessEmail(set, value.tenantInboundEmail);
    addBusinessEmail(set, value.email);
    addBusinessEmail(set, value.businessEmail);
    return;
  }
  if (typeof value !== 'string') return;
  const extracted = extractEmailAddress(value);
  if (extracted) set.add(extracted.toLowerCase());
  else if (value.includes('@')) set.add(value.trim().toLowerCase());
}

function collectBusinessEmails(options, tenant) {
  const emails = new Set();

  if (typeof options === 'string') {
    addBusinessEmail(emails, options);
  }

  const opts = options && typeof options === 'object' ? options : {};

  addBusinessEmail(emails, opts.businessEmail);
  addBusinessEmail(emails, opts.businessEmails);
  addBusinessEmail(emails, opts.tenantEmail);
  addBusinessEmail(emails, opts.tenantInboundEmail);
  addBusinessEmail(emails, opts.googleEmail);
  addBusinessEmail(emails, opts.ownerEmail);
  addBusinessEmail(emails, opts.userEmail);
  addBusinessEmail(emails, opts.email);
  addBusinessEmail(emails, opts.tenant);
  addBusinessEmail(emails, opts.user);
  addBusinessEmail(emails, opts.business);
  addBusinessEmail(emails, tenant);
  return emails;
}

function createDecision({
  filtered,
  category,
  reasonCode,
  reason,
  signals = [],
}) {
  const process = !filtered;
  return {
    filtered,
    isFiltered: filtered,
    action: filtered ? 'skip' : 'process',
    process,
    shouldProcess: process,
    allowProcessing: process,
    shouldCreateCustomer: process,
    createCustomer: process,
    allowCustomerCreation: process,
    shouldRunAI: process,
    analyzeWithAI: process,
    allowAI: process,
    allowAi: process,
    shouldSendToGroq: process,
    sendToGroq: process,
    shouldIngestHindsight: process,
    ingestHindsight: process,
    allowHindsight: process,
    allowHindsightIngestion: process,
    status: filtered ? 'filtered' : 'pending',
    category,
    matchedRule: filtered ? category : null,
    reasonCode,
    reason,
    signals: signals.filter(Boolean).slice(0, 10),
  };
}

function hasHeader(headers, name) {
  const value = headers[name];
  return typeof value === 'string' && value.trim().length > 0;
}

function detectBounce(message) {
  const { headers, fromAddress, fromHeader, subject, text } = message;
  const localPart = fromAddress.includes('@') ? fromAddress.split('@')[0] : '';

  const contentType = (headers['content-type'] || '').toLowerCase();
  const hasDsnHeader =
    hasHeader(headers, 'x-failed-recipients') ||
    (contentType.includes('multipart/report') &&
      contentType.includes('delivery-status'));
  const bounceSender =
    BOUNCE_LOCAL_RE.test(localPart) ||
    /\bmailer[-_.]?daemon\b|\bmail delivery subsystem\b/i.test(fromHeader);

  const subjectBounce =
    /\b(?:undeliverable|undelivered mail|delivery status notification|mail delivery (?:failed|failure|subsystem)|failure notice|returned mail|delivery has failed|message not delivered|delivery failure|could not be delivered|recipient address rejected|mail delivery problem)\b/i.test(
      subject
    );
  const bodyBounce =
    /\b(?:delivery to the following recipient failed|message could not be delivered|message not delivered|mail delivery failed|recipient address rejected|returned to sender|this is the mail system at host|the following message to .+ was undeliverable|status:\s*5\.\d+\.\d+)\b/i.test(
      text
    ) ||
    /\b550[ -]5\.1\.1\b/i.test(`${subject}\n${text}`);

  const autoSubmitted = (headers['auto-submitted'] || '').toLowerCase();
  const autoGenerated = autoSubmitted.includes('auto-generated') || autoSubmitted.includes('auto-notified');
  const senderSystem =
    BOUNCE_LOCAL_RE.test(localPart) ||
    NO_REPLY_LOCAL_RE.test(localPart) ||
    AUTOMATED_LOCAL_RE.test(localPart);

  if (bounceSender) {
    return {
      signals: ['bounce_sender'],
      reason: `Delivery failure/bounce notification from ${fromAddress || fromHeader || 'system sender'}.`,
    };
  }
  if (hasDsnHeader) {
    return {
      signals: ['delivery_status_header'],
      reason: 'Delivery Status Notification (DSN) headers indicate a bounce/failure report.',
    };
  }
  if (subjectBounce && (bodyBounce || autoGenerated || senderSystem)) {
    return {
      signals: ['bounce_subject', ...(bodyBounce ? ['bounce_body'] : [])],
      reason: 'Message content is an undeliverable/delivery-failure notification.',
    };
  }
  if (bodyBounce && autoGenerated) {
    return {
      signals: ['bounce_body', 'auto_generated'],
      reason: 'Auto-generated delivery failure notification.',
    };
  }
  return null;
}

function detectBulkHeaders(message) {
  const { headers } = message;
  const matchedHeaders = BULK_HEADERS.filter((name) => hasHeader(headers, name));

  const precedence = (headers.precedence || '').trim().toLowerCase();
  if (/^(bulk|list|junk)$/.test(precedence)) {
    matchedHeaders.push('precedence');
  }

  const campaignHeaders = [
    'x-campaign',
    'x-campaign-id',
    'x-mailchimp',
    'x-mc-user',
    'x-sendgrid-campaign',
    'x-bulk-mail',
  ].filter((name) => hasHeader(headers, name));
  matchedHeaders.push(...campaignHeaders);

  if (matchedHeaders.length === 0) return null;
  return {
    signals: matchedHeaders.map((h) => `header:${h}`),
    reason: `Bulk/newsletter headers present (${matchedHeaders.join(', ')}).`,
  };
}

function subjectLooksLikeCustomerQuestion(subject) {
  if (!subject) return false;
  if (subject.includes('?')) return true;
  return /\b(?:inquiry|enquiry|question|quote|quotation|request|requested|need|needed|required|status|details|information|help|support|issue|problem|not received|didn'?t receive|failed to receive|wholesale|bulk order)\b/i.test(
    subject
  );
}

function detectPromotion(message) {
  const { headers, fromAddress, subject, text } = message;
  const localPart = fromAddress.includes('@') ? fromAddress.split('@')[0] : '';
  const marketingSender = MARKETING_LOCAL_RE.test(localPart);
  const haystack = `${subject}\n${text}`;

  const subjectPatterns = [
    /\b(?:flat|up to|save|get|extra)\s+\d{1,3}\s*%\s*(?:off|discount)\b/i,
    /\b\d{1,3}\s*%\s*off\b/i,
    /\b(?:limited[- ]time|special|exclusive|festive|festival|mega|grand|flash|clearance|seasonal|weekend|year[- ]end)\s+(?:offer|offers|sale|deal|deals|discount|discounts|promotion)\b/i,
    /\b(?:big|huge|massive|summer|winter|spring|autumn|monsoon|diwali|holiday|black\s+friday|cyber\s+monday|end[- ]of[- ]season)\s+(?:sale|offer|deal|deals|discount|discounts)\b/i,
    /\b(?:offer|sale|discount|deal)\s+(?:ends|inside|alert|live)\b/i,
    /\b(?:buy|shop|order|act|subscribe|book)\s+now\b/i,
    /\b(?:buy\s+1\s+get\s+1|bogo)\b/i,
    /\b(?:last\s+chance|limited\s+stock|new\s+arrivals|free\s+shipping|free\s+trial|coupon|promo\s*code|discount\s*code)\b/i,
    /\b(?:special\s+invitation|exclusive\s+access|newsletter|weekly\s+digest|product\s+update|webinar)\b/i,
  ];
  const subjectHits = subjectPatterns.filter((re) => re.test(subject));
  const weakSubjectHint = /\b(?:sale|discount|offer|deal|promotion)\b/i.test(subject);
  const hasUnsubscribeFooter =
    /\b(?:unsubscribe|opt[- ]out|manage\s+(?:your\s+)?(?:email\s+)?preferences)\b/i.test(text);

  const bodyPatterns = [
    /\b(?:view|read)\s+(?:this\s+)?(?:email|newsletter|message)\s+in\s+(?:your\s+)?browser\b/i,
    /\b(?:shop|order|buy|book|subscribe|register)\s+now\b/i,
    /\b(?:limited[- ]time|special|exclusive)\s+(?:offer|deal|discount|sale|promotion)\b/i,
    /\b(?:offer|sale|discount)\s+ends\b/i,
    /\b(?:promo|coupon|discount)\s+code\b/i,
    /\b(?:save|get|flat|up to)\s+(?:up\s+to\s+)?\d{1,3}\s*%/i,
    /\b(?:click|tap)\s+here\s+to\s+(?:shop|save|claim|buy|unsubscribe)\b/i,
    /\b(?:free\s+shipping|new\s+arrivals|limited\s+stock|act\s+now|don'?t\s+miss)\b/i,
    /\b(?:unsubscribe\s+from\s+this\s+(?:list|email)|manage\s+(?:your\s+)?(?:preferences|subscription)|opt[- ]out)\b/i,
    /\byou\s+are\s+receiving\s+this\s+(?:email|newsletter|message)\b/i,
  ];
  const bodyHits = bodyPatterns.filter((re) => re.test(haystack));

  const strongFooter =
    /\b(?:unsubscribe\s+from\s+this\s+(?:list|email)|click\s+here\s+to\s+unsubscribe|manage\s+(?:your\s+)?(?:email\s+)?preferences|opt[- ]out|you\s+are\s+receiving\s+this\s+(?:email|newsletter|message)|view\s+(?:this\s+)?(?:email|newsletter)\s+in\s+(?:your\s+)?browser)\b/i.test(
      text
    );

  const subjectIsQuestion = subjectLooksLikeCustomerQuestion(subject);
  const unmistakableSubject =
    subjectHits.length > 0 &&
    !subjectIsQuestion &&
    (/\b\d{1,3}\s*%\s*off\b/i.test(subject) ||
      /\b(?:limited[- ]time|exclusive|special)\s+(?:offer|deal|promotion)\b/i.test(subject) ||
      /\b(?:mega|grand|flash|clearance|seasonal)\s+(?:sale|offer|deal)\b/i.test(subject));

  const matches =
    unmistakableSubject ||
    (!subjectIsQuestion && subjectHits.length >= 2) ||
    (!subjectIsQuestion &&
      subjectHits.length >= 1 &&
      (marketingSender || bodyHits.length >= 1 || strongFooter || hasUnsubscribeFooter)) ||
    (!subjectIsQuestion && weakSubjectHint && hasUnsubscribeFooter) ||
    (marketingSender && bodyHits.length >= 1) ||
    (strongFooter && (subjectHits.length >= 1 || bodyHits.length >= 1 || marketingSender)) ||
    (!subjectIsQuestion && bodyHits.length >= 2) ||
    (!subjectIsQuestion && bodyHits.length >= 1 && hasUnsubscribeFooter);

  if (!matches) return null;

  const signals = [];
  if (subjectHits.length) signals.push('promotional_subject');
  if (bodyHits.length) signals.push('promotional_body');
  if (marketingSender) signals.push('marketing_sender');
  if (strongFooter) signals.push('unsubscribe_footer');
  else if (hasUnsubscribeFooter) signals.push('unsubscribe_footer');
  if (hasHeader(headers, 'x-campaign') || hasHeader(headers, 'x-mailchimp')) {
    signals.push('marketing_header');
  }

  return {
    signals,
    reason: 'Message is promotional/marketing content, not a customer enquiry.',
  };
}

function detectNoReply(message) {
  const { fromAddress, headers } = message;
  const localPart = fromAddress.includes('@') ? fromAddress.split('@')[0] : '';
  if (localPart && NO_REPLY_LOCAL_RE.test(localPart)) {
    return {
      signals: ['no_reply_sender'],
      reason: `Sender uses a no-reply address (${fromAddress}).`,
    };
  }
  const replyToLocal = extractEmailAddress(headers['reply-to'] || '');
  if (replyToLocal && !fromAddress && NO_REPLY_LOCAL_RE.test(replyToLocal.split('@')[0])) {
    return {
      signals: ['no_reply_reply_to'],
      reason: `Message is routed through a no-reply address (${replyToLocal}).`,
    };
  }
  return null;
}

function detectAutomatedNotification(message) {
  const { headers, fromAddress, subject, text } = message;
  const localPart = fromAddress.includes('@') ? fromAddress.split('@')[0] : '';
  const automatedSender = AUTOMATED_LOCAL_RE.test(localPart);
  const autoSubmitted = (headers['auto-submitted'] || '').trim().toLowerCase();
  const hasAutoSubmitted =
    autoSubmitted.length > 0 &&
    autoSubmitted !== 'no' &&
    (autoSubmitted.includes('auto-generated') ||
      autoSubmitted.includes('auto-replied') ||
      autoSubmitted.includes('auto-notified'));
  const hasAutoSuppress = hasHeader(headers, 'x-auto-response-suppress');
  const haystack = `${subject}\n${text}`;

  const autoReplySubject =
    /^\s*(?:re:\s*)?(?:auto(?:matic)?[- ]?reply|out of (?:the )?office|vacation reply|away from (?:the )?office)\b/i.test(
      subject
    );
  const autoReplyBody =
    /\b(?:this is an? auto(?:matic)?[- ]?reply|i am (?:currently )?out of (?:the )?office)\b/i.test(
      text
    );

  const systemFooter =
    /\b(?:this is an automated (?:message|email|notification)|automated message[- ]please do not reply|do not reply to this (?:email|message)|generated automatically|system[- ]generated|you are receiving this (?:email|message) because|no action is required|if you did not request this)\b/i.test(
      haystack
    );

  const notificationSubject =
    /^\s*(?:your\s+)?(?:verification|security|one[- ]time|confirmation|login)\s+(?:code|pin|otp|password|link)\b/i.test(
      subject
    ) ||
    /^\s*(?:your\s+)?otp\b/i.test(subject) ||
    /^\s*password\s+reset\b/i.test(subject) ||
    /^\s*reset\s+your\s+password\b/i.test(subject) ||
    /^\s*(?:verify|confirm)\s+your\s+(?:email|account|address|number)\b/i.test(subject) ||
    /^\s*(?:security|sign[- ]?in|login)\s+(?:alert|notification|attempt)\b/i.test(subject) ||
    /^\s*new\s+(?:login|sign[- ]?in)\b/i.test(subject) ||
    /^\s*(?:your\s+)?(?:order|booking|reservation|appointment)\s+(?:is\s+|has\s+been\s+)?(?:confirmation|confirmed)\b/i.test(
      subject
    ) ||
    /^\s*(?:your\s+)?(?:payment|invoice|receipt)\s+(?:is\s+|has\s+been\s+)?(?:receipt|confirmation|confirmed|received|successful)\b/i.test(
      subject
    ) ||
    /^\s*(?:your\s+)?(?:order|package|shipment|parcel|delivery)\b.*\b(?:has\s+been\s+)?(?:shipped|dispatched|out\s+for\s+delivery|delivered|tracking)\b/i.test(
      subject
    ) ||
    /^\s*(?:subscription|renewal|monthly|account|billing)\s+(?:renewal|reminder|statement|notice)\b/i.test(
      subject
    ) ||
    /^\s*(?:verification|security|one[- ]time)\s+(?:code|pin|otp)\b/i.test(subject);

  const looksLikeQuestion = subjectLooksLikeCustomerQuestion(subject);
  const notificationSubjectMatch = notificationSubject && !looksLikeQuestion;

  const matches =
    automatedSender ||
    hasAutoSubmitted ||
    hasAutoSuppress ||
    autoReplySubject ||
    autoReplyBody ||
    notificationSubjectMatch ||
    (systemFooter && (autoReplySubject || autoReplyBody || notificationSubjectMatch || automatedSender)) ||
    (systemFooter && /\b(?:verification|otp|password reset|security alert|order|booking|appointment|payment|subscription)\b/i.test(haystack));

  if (!matches) return null;

  const signals = [];
  if (automatedSender) signals.push('automated_sender');
  if (hasAutoSubmitted) signals.push(`auto-submitted:${autoSubmitted}`);
  if (hasAutoSuppress) signals.push('x-auto-response-suppress');
  if (autoReplySubject || autoReplyBody) signals.push('auto_reply');
  if (notificationSubjectMatch) signals.push('notification_subject');
  if (systemFooter) signals.push('system_generated_footer');

  return {
    signals,
    reason: autoReplySubject || autoReplyBody
      ? 'Auto-reply/out-of-office message, not a customer enquiry.'
      : 'Automated notification/system message, not a customer enquiry.',
  };
}

function filterMessage(input, options = {}) {
  const message = normalizeMessage(input);
  const businessEmails = collectBusinessEmails(options, options?.tenant);

  // 1. Messages sent by the business itself.
  if (message.labelIds.includes('SENT')) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.SELF_SENT,
      reasonCode: REASON_CODES.BUSINESS_SELF_SENT,
      reason: 'Message was sent by the business account (Gmail SENT label).',
      signals: ['gmail_sent_label'],
    });
  }
  if (message.fromAddress && businessEmails.has(message.fromAddress)) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.SELF_SENT,
      reasonCode: REASON_CODES.BUSINESS_SELF_SENT,
      reason: `Message was sent by the business itself (${message.fromAddress}).`,
      signals: ['business_sender_address'],
    });
  }

  // 2. Delivery failures and bounce notifications (checked before no-reply so
  //    mailer-daemon/postmaster messages get the more specific bounce reason).
  const bounce = detectBounce(message);
  if (bounce) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.BOUNCE,
      reasonCode: REASON_CODES.DELIVERY_FAILURE_BOUNCE,
      reason: bounce.reason,
      signals: bounce.signals,
    });
  }

  // 3. No-reply senders.
  const noReply = detectNoReply(message);
  if (noReply) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.NO_REPLY,
      reasonCode: REASON_CODES.NO_REPLY_SENDER,
      reason: noReply.reason,
      signals: noReply.signals,
    });
  }

  // 4. Bulk / newsletter mailing headers.
  const bulk = detectBulkHeaders(message);
  if (bulk) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.BULK_NEWSLETTER,
      reasonCode: REASON_CODES.BULK_MAILING_HEADERS,
      reason: bulk.reason,
      signals: bulk.signals,
    });
  }

  // 5. Promotions (content/sender signals; never based on a single common
  //    customer word like "discount", "offer", or "invoice").
  const promotion = detectPromotion(message);
  if (promotion) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.PROMOTION,
      reasonCode: REASON_CODES.PROMOTIONAL_CONTENT,
      reason: promotion.reason,
      signals: promotion.signals,
    });
  }

  // 6. Automated notifications, OTP/security alerts and auto-replies.
  const automated = detectAutomatedNotification(message);
  if (automated) {
    return createDecision({
      filtered: true,
      category: FILTER_CATEGORIES.AUTOMATED_NOTIFICATION,
      reasonCode: REASON_CODES.AUTOMATED_NOTIFICATION,
      reason: automated.reason,
      signals: automated.signals,
    });
  }

  // Default: conservatively let genuine customer enquiries through.
  return createDecision({
    filtered: false,
    category: FILTER_CATEGORIES.CUSTOMER_ENQUIRY,
    reasonCode: REASON_CODES.GENUINE_CUSTOMER_ENQUIRY,
    reason: 'No automated/bulk/promotional signal detected; treat as a genuine customer enquiry.',
    signals: [],
  });
}

function shouldProcessMessage(input, options = {}) {
  return filterMessage(input, options).shouldProcess;
}

module.exports = filterMessage;
module.exports.filterMessage = filterMessage;
module.exports.evaluateMessage = filterMessage;
module.exports.evaluateIncomingMessage = filterMessage;
module.exports.filterEmail = filterMessage;
module.exports.shouldProcessMessage = shouldProcessMessage;
module.exports.FILTER_CATEGORIES = FILTER_CATEGORIES;
module.exports.REASON_CODES = REASON_CODES;
