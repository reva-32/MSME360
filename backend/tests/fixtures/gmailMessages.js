'use strict';

const b64 = (value) => Buffer.from(value, 'utf8').toString('base64url');

const replyToMessage = {
  id: 'msg-reply-to',
  threadId: 'thread-reply-to',
  labelIds: ['INBOX', 'UNREAD'],
  snippet: 'Please send the revised quote.',
  payload: {
    mimeType: 'multipart/alternative',
    headers: [
      { name: 'From', value: 'Support Desk <support@example.com>' },
      { name: 'Reply-To', value: 'Billing Team <billing+reply@example.com>' },
      { name: 'To', value: 'owner@msme.example' },
      { name: 'Subject', value: 'Revised quote request' },
      { name: 'Message-ID', value: '<rfc-123@example.com>' },
      { name: 'In-Reply-To', value: '<rfc-100@example.com>' },
      { name: 'References', value: '<rfc-100@example.com> <rfc-122@example.com>' },
      { name: 'Date', value: 'Mon, 2 Feb 2026 10:00:00 +0530' },
    ],
    parts: [
      {
        mimeType: 'text/plain',
        body: { data: b64('Please send the revised quote.\nThanks,\nPriya') },
      },
      {
        mimeType: 'text/html',
        body: { data: b64('<p>Please send the revised quote.</p><p>Thanks,<br>Priya</p>') },
      },
    ],
  },
};

const htmlMessage = {
  id: 'msg-html',
  threadId: 'thread-html',
  labelIds: ['INBOX'],
  snippet: 'Hello there',
  payload: {
    mimeType: 'multipart/alternative',
    headers: [
      { name: 'from', value: 'Anita <anita@example.com>' },
      { name: 'subject', value: 'HTML invoice details' },
      { name: 'Message-ID', value: '<html-1@example.com>' },
    ],
    parts: [
      {
        mimeType: 'text/html',
        body: {
          data: b64(
            '<html><head><style>.x{color:red}</style></head><body>' +
              '<p>Hello <b>there</b> &amp; welcome</p>' +
              '<script>alert("evil")</script>' +
              '<a href="javascript:alert(1)" onclick="steal()">unsafe link</a><br>' +
              '<p>Second line &lt;safe&gt;</p>' +
              '<img src="https://example.com/logo.png" onerror="alert(2)" alt="logo">' +
              '</body></html>'
          ),
        },
      },
    ],
  },
};

const quotedHistoryMessage = {
  id: 'msg-quoted',
  threadId: 'thread-quoted',
  labelIds: ['INBOX'],
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'From', value: 'Rahul <rahul@example.com>' },
      { name: 'Subject', value: 'Re: Payment terms' },
      { name: 'Message-ID', value: '<quoted-2@example.com>' },
      { name: 'In-Reply-To', value: '<quoted-1@example.com>' },
      { name: 'References', value: '<quoted-1@example.com>' },
    ],
    body: {
      data: b64(
        'We can accept net-30 terms.\nPlease share the revised contract.\n\n' +
          'On Mon, 2 Feb 2026 at 09:00, Old Sender <old@example.com> wrote:\n' +
          '> Can you confirm the payment terms?\n' +
          '> We usually pay in 15 days.\n' +
          '> --\n' +
          '> Old Sender\n' +
          '> old@example.com'
      ),
    },
  },
};

const attachmentMessage = {
  id: 'msg-attachments',
  threadId: 'thread-attachments',
  labelIds: ['INBOX'],
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'From', value: 'Vendor <vendor@example.com>' },
      { name: 'Reply-To', value: 'Accounts <accounts@vendor.example>' },
      { name: 'Subject', value: 'Invoice and logo attached' },
      { name: 'Message-ID', value: '<attachments-1@example.com>' },
    ],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          {
            mimeType: 'text/plain',
            body: { data: b64('Please find the invoice attached. Amount due is Rs. 5000.') },
          },
          {
            mimeType: 'text/html',
            body: { data: b64('<p>Please find the invoice attached.</p>') },
          },
        ],
      },
      {
        mimeType: 'application/pdf',
        filename: 'invoice-2026-02.pdf',
        body: {
          attachmentId: 'ANGjdJ-attachment-1',
          size: 48213,
        },
        headers: [{ name: 'Content-Disposition', value: 'attachment; filename="invoice-2026-02.pdf"' }],
      },
      {
        mimeType: 'image/png',
        filename: 'logo.png',
        body: {
          attachmentId: 'ANGjdJ-attachment-2',
          size: 2048,
        },
        headers: [{ name: 'Content-ID', value: '<logo@vendor.example>' }],
      },
    ],
  },
};

const malformedMessage = {
  id: 'msg-malformed',
  threadId: 'thread-malformed',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      null,
      { name: null, value: 'ignored' },
      { name: 42, value: 'ignored-number-name' },
      { name: 'Subject' },
      { name: 'From', value: 'Broken Sender <<<not-an-email' },
      { name: 'Reply-To', value: '>>> malformed <<<' },
      { name: 'Message-ID', value: null },
    ],
    parts: [
      { mimeType: 'text/plain', body: { data: null } },
      { mimeType: 'text/plain', body: { data: b64('Valid body survives malformed headers.') } },
      { mimeType: 'application/pdf', body: { size: 10 } },
      null,
      'not-a-part',
    ],
  },
};

module.exports = {
  replyToMessage,
  htmlMessage,
  quotedHistoryMessage,
  attachmentMessage,
  malformedMessage,
};
