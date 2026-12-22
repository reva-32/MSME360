'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const messageFilter = require('../services/messageFilter');
const {
  filterMessage,
  shouldProcessMessage,
  FILTER_CATEGORIES,
} = messageFilter;

const BUSINESS = { googleEmail: 'owner@msme.example', email: 'login@msme.example' };

function message(overrides = {}) {
  return {
    from: 'Customer <customer@example.com>',
    subject: 'Need a quote for 100 units',
    text: 'Hello, please share your best price and delivery timeline.',
    headers: {},
    labelIds: ['INBOX'],
    ...overrides,
  };
}

test('messageFilter exports callable filter and structured genuine default', () => {
  assert.equal(typeof messageFilter, 'function');
  assert.equal(typeof filterMessage, 'function');
  assert.equal(typeof shouldProcessMessage, 'function');

  const decision = filterMessage(message(), { tenant: BUSINESS });
  assert.equal(decision.filtered, false);
  assert.equal(decision.isFiltered, false);
  assert.equal(decision.shouldProcess, true);
  assert.equal(decision.status, 'pending');
  assert.equal(decision.category, FILTER_CATEGORIES.CUSTOMER_ENQUIRY);
  assert.equal(decision.reasonCode, 'GENUINE_CUSTOMER_ENQUIRY');
  assert.match(decision.reason, /genuine customer enquiry/i);
  assert.equal(decision.shouldCreateCustomer, true);
  assert.equal(decision.shouldRunAI, true);
  assert.equal(decision.shouldSendToGroq, true);
  assert.equal(decision.shouldIngestHindsight, true);
  assert.equal(shouldProcessMessage(message(), { tenant: BUSINESS }), true);
});

test('filters emails sent by the business itself (address and SENT label)', () => {
  const byAddress = filterMessage(
    message({ from: 'MSME Owner <OWNER@msme.example>' }),
    { tenant: BUSINESS }
  );
  assert.equal(byAddress.filtered, true);
  assert.equal(byAddress.status, 'filtered');
  assert.equal(byAddress.category, FILTER_CATEGORIES.SELF_SENT);
  assert.equal(byAddress.reasonCode, 'BUSINESS_SELF_SENT');
  assert.match(byAddress.reason, /business itself/i);
  assert.equal(byAddress.shouldCreateCustomer, false);
  assert.equal(byAddress.shouldRunAI, false);
  assert.equal(byAddress.shouldIngestHindsight, false);

  const byLabel = filterMessage(
    message({ from: 'owner@msme.example', labelIds: ['SENT'] }),
    { tenant: BUSINESS }
  );
  assert.equal(byLabel.filtered, true);
  assert.equal(byLabel.category, FILTER_CATEGORIES.SELF_SENT);

  const acceptedOptions = filterMessage(
    message({ from: 'alias@msme.example' }),
    { businessEmails: ['alias@msme.example'] }
  );
  assert.equal(acceptedOptions.filtered, true);

  // A customer at a similar-looking address/domain must not be treated as self.
  const customer = filterMessage(
    message({ from: 'owner@msme.example.customer.com' }),
    { tenant: BUSINESS }
  );
  assert.equal(customer.filtered, false);
});

test('filters no-reply senders without filtering reply-capable senders', () => {
  const variants = [
    'no-reply@shop.example',
    'noreply@shop.example',
    'do-not-reply@shop.example',
    'No.Reply+alerts@shop.example',
    'notifications-noreply@shop.example',
  ];

  for (const from of variants) {
    const decision = filterMessage(message({ from }), { tenant: BUSINESS });
    assert.equal(decision.filtered, true, `expected ${from} to be filtered`);
    assert.equal(decision.category, FILTER_CATEGORIES.NO_REPLY);
    assert.equal(decision.reasonCode, 'NO_REPLY_SENDER');
    assert.match(decision.reason, /no-reply/i);
    assert.equal(decision.shouldProcess, false);
  }

  for (const from of [
    'reply@shop.example',
    'sales@shop.example',
    'support@shop.example',
    'priya.noreplynot@customer.example',
  ]) {
    const decision = filterMessage(message({ from }), { tenant: BUSINESS });
    assert.equal(decision.filtered, false, `expected ${from} to pass through`);
  }
});

test('filters bulk and newsletter messages using mailing headers', () => {
  const cases = [
    { headers: { 'List-Unsubscribe': '<mailto:unsubscribe@shop.example>' } },
    { headers: { 'list-id': 'Weekly Offers <offers.shop.example>' } },
    { headers: { 'Precedence': 'bulk' } },
    { headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } },
    { headers: { 'X-Campaign-ID': 'spring-2026' } },
  ];

  for (const overrides of cases) {
    const decision = filterMessage(
      message({
        from: 'Shop Updates <updates@shop.example>',
        subject: 'This week at our store',
        text: 'Here is what is new this week.',
        ...overrides,
      }),
      { tenant: BUSINESS }
    );
    assert.equal(decision.filtered, true);
    assert.equal(decision.category, FILTER_CATEGORIES.BULK_NEWSLETTER);
    assert.equal(decision.reasonCode, 'BULK_MAILING_HEADERS');
    assert.match(decision.reason, /bulk\/newsletter headers/i);
  }

  // A normal precedence header is not bulk mail, and header matching is case-insensitive.
  const normal = filterMessage(
    message({ headers: { precedence: 'normal', 'x-custom': 'yes' } }),
    { tenant: BUSINESS }
  );
  assert.equal(normal.filtered, false);

  const caseInsensitive = filterMessage(
    message({ headers: { 'LIST-UNSUBSCRIBE': '<https://shop.example/unsub>' } }),
    { tenant: BUSINESS }
  );
  assert.equal(caseInsensitive.filtered, true);
});

test('filters promotional emails without flagging customer discount/offer enquiries', () => {
  const promoFromMarketing = filterMessage(
    message({
      from: 'Deals <deals@shop.example>',
      subject: 'Weekend deals are here',
      text: 'Shop now and save 30% on all orders. Offer ends Sunday. Unsubscribe from this list.',
    }),
    { tenant: BUSINESS }
  );
  assert.equal(promoFromMarketing.filtered, true);
  assert.equal(promoFromMarketing.category, FILTER_CATEGORIES.PROMOTION);
  assert.equal(promoFromMarketing.reasonCode, 'PROMOTIONAL_CONTENT');
  assert.match(promoFromMarketing.reason, /promotional\/marketing/i);

  const promoGenericSender = filterMessage(
    message({
      from: 'Store <store@shop.example>',
      subject: 'Mega Sale - Flat 50% Off This Weekend!',
      text: 'Shop now and save up to 50%. Offer ends Sunday. Unsubscribe from this list.',
    }),
    { tenant: BUSINESS }
  );
  assert.equal(promoGenericSender.filtered, true);
  assert.equal(promoGenericSender.category, FILTER_CATEGORIES.PROMOTION);

  const promoFooter = filterMessage(
    message({
      from: 'news@shop.example',
      subject: 'Quarterly product news',
      text: 'Read our latest launch. You are receiving this email because you subscribed. Manage your preferences.',
    }),
    { tenant: BUSINESS }
  );
  assert.equal(promoFooter.filtered, true);
  assert.equal(promoFooter.category, FILTER_CATEGORIES.PROMOTION);

  const borderline = [
    message({
      from: 'priya@customer.example',
      subject: 'Bulk order enquiry - need 100 units',
      text: 'Can you offer a discount on 100 units? Please share your quote and invoice details.',
    }),
    message({
      from: 'billing@customer.example',
      subject: 'Question about invoice and delivery',
      text: 'Our last payment failed. Please confirm the delivery timeline and resend the invoice.',
    }),
    message({
      from: 'purchasing@customer.example',
      subject: 'Special offer inquiry for bulk order',
      text: 'We saw your special offer. Please confirm whether it applies to a wholesale order of 500 pieces.',
    }),
    message({
      from: 'sales@customer.example',
      subject: 'Need 50% advance payment terms?',
      text: 'Can we discuss payment terms and a possible discount for our next order?',
    }),
  ];

  for (const inquiry of borderline) {
    const decision = filterMessage(inquiry, { tenant: BUSINESS });
    assert.equal(decision.filtered, false, `should keep genuine enquiry: ${inquiry.subject}`);
    assert.equal(decision.status, 'pending');
    assert.equal(decision.shouldProcess, true);
  }
});

test('filters automated notifications, OTPs, password resets and auto-replies', () => {
  const automatedCases = [
    {
      label: 'notifications sender',
      input: message({
        from: 'Notifications <notifications@github.example>',
        subject: 'New comment on your issue',
        text: 'Someone commented on your issue.',
      }),
      pattern: /automated notification/i,
    },
    {
      label: 'OTP notification',
      input: message({
        from: 'Service <service@bank.example>',
        subject: 'Your verification code',
        text: 'Your OTP is 123456. It expires in 10 minutes.',
      }),
      pattern: /automated notification/i,
    },
    {
      label: 'password reset',
      input: message({
        from: 'Accounts <accounts@saas.example>',
        subject: 'Password reset requested',
        text: 'Use the link to reset your password. If you did not request this, ignore this email.',
      }),
      pattern: /automated notification/i,
    },
    {
      label: 'order shipped',
      input: message({
        from: 'Dispatch <dispatch@shop.example>',
        subject: 'Your order #1234 has shipped',
        text: 'Your package is out for delivery.',
      }),
      pattern: /automated notification/i,
    },
    {
      label: 'auto reply subject',
      input: message({
        from: 'Rahul <rahul@customer.example>',
        subject: 'Automatic reply: Out of Office',
        text: 'I am currently out of the office and will return next week.',
      }),
      pattern: /auto-reply|out-of-office/i,
    },
    {
      label: 'Auto-Submitted header',
      input: message({
        from: 'Rahul <rahul@customer.example>',
        headers: { 'Auto-Submitted': 'auto-replied' },
        subject: 'Re: Your quote',
        text: 'Thanks for your email.',
      }),
      pattern: /automated notification/i,
    },
  ];

  for (const { label, input, pattern } of automatedCases) {
    const decision = filterMessage(input, { tenant: BUSINESS });
    assert.equal(decision.filtered, true, `expected ${label} to be filtered`);
    assert.equal(decision.category, FILTER_CATEGORIES.AUTOMATED_NOTIFICATION);
    assert.equal(decision.reasonCode, 'AUTOMATED_NOTIFICATION');
    assert.match(decision.reason, pattern);
    assert.equal(decision.shouldRunAI, false);
    assert.equal(decision.shouldIngestHindsight, false);
  }

  const borderline = [
    message({
      from: 'priya@customer.example',
      subject: 'OTP not received',
      text: 'I did not receive the OTP for my order. Please help me complete the payment.',
    }),
    message({
      from: 'priya@customer.example',
      subject: 'Order confirmation not received',
      text: 'I placed an order yesterday but have not received any confirmation. Please check.',
    }),
    message({
      from: 'priya@customer.example',
      subject: 'Payment confirmation needed',
      text: 'Please confirm whether our payment was received for invoice #55.',
    }),
    message({
      from: 'priya@customer.example',
      subject: 'Need help with my booking',
      text: 'I need to change my appointment time. Please call me.',
    }),
  ];

  for (const inquiry of borderline) {
    const decision = filterMessage(inquiry, { tenant: BUSINESS });
    assert.equal(decision.filtered, false, `should keep genuine enquiry: ${inquiry.subject}`);
  }
});

test('filters delivery failures and bounce notifications without filtering customer complaints', () => {
  const bounceCases = [
    message({
      from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.example>',
      subject: 'Delivery Status Notification (Failure)',
      text: 'Address not found. The response was 550 5.1.1.',
    }),
    message({
      from: 'postmaster@shop.example',
      subject: 'Undelivered Mail Returned to Sender',
      text: 'Delivery to the following recipient failed permanently.',
    }),
    message({
      from: 'bounces@shop.example',
      subject: 'Message not delivered',
      text: 'The following message could not be delivered.',
    }),
    message({
      from: 'system@shop.example',
      subject: 'Returned mail: see transcript for details',
      text: 'This is the mail system at host shop.example.',
    }),
    message({
      from: 'robot@shop.example',
      headers: {
        'X-Failed-Recipients': 'customer@example.com',
        'Content-Type': 'multipart/report; report-type=delivery-status; boundary=abc',
      },
      subject: 'Mail System Error',
      text: 'Delivery report.',
    }),
  ];

  for (const input of bounceCases) {
    const decision = filterMessage(input, { tenant: BUSINESS });
    assert.equal(decision.filtered, true, `expected bounce to be filtered: ${input.subject}`);
    assert.equal(decision.category, FILTER_CATEGORIES.BOUNCE);
    assert.equal(decision.reasonCode, 'DELIVERY_FAILURE_BOUNCE');
    assert.match(decision.reason, /bounce|delivery failure|delivery-failure/i);
  }

  const borderlines = [
    message({
      from: 'billing@customer.example',
      subject: 'Payment bounced - please resend invoice',
      text: 'Our bank transfer bounced due to a limit. Please resend the invoice so we can pay again.',
    }),
    message({
      from: 'customer@example.com',
      subject: 'Delivery failed for my order, please help',
      text: 'The courier says my delivery failed and I have not received my order. Please help.',
    }),
    message({
      from: 'customer@example.com',
      subject: 'Question about undeliverable address',
      text: 'Can you confirm the correct address before you ship my order?',
    }),
  ];

  for (const inquiry of borderlines) {
    const decision = filterMessage(inquiry, { tenant: BUSINESS });
    assert.equal(decision.filtered, false, `should keep genuine complaint: ${inquiry.subject}`);
  }
});

test('handles malformed/empty input and raw Gmail-style headers safely', () => {
  assert.doesNotThrow(() => filterMessage(null));
  assert.doesNotThrow(() => filterMessage({}));
  assert.doesNotThrow(() => filterMessage({ headers: [null, { name: null, value: 1 }] }));

  const empty = filterMessage({}, { tenant: BUSINESS });
  assert.equal(empty.filtered, false);
  assert.equal(empty.status, 'pending');

  const gmailStyle = filterMessage({
    payload: {
      headers: [
        { name: 'From', value: 'Store <newsletter@shop.example>' },
        { name: 'List-Unsubscribe', value: '<mailto:unsub@shop.example>' },
        { name: 'Subject', value: 'Newsletter' },
      ],
    },
    snippet: 'Some content',
  });
  assert.equal(gmailStyle.filtered, true);
  assert.equal(gmailStyle.category, FILTER_CATEGORIES.BULK_NEWSLETTER);
});
