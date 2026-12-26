'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateContextualReply } = require('../services/replyDraftService');

test('Gemini reply generation uses the original request and tenant context', async () => {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  let promptSeen = '';
  try {
    const reply = await generateContextualReply({
      geminiService: { async chat(prompt, context) { promptSeen = prompt + context; return 'Hello, we received your request. Could you confirm the headphone quantity?'; } },
      contextFormatter: (context) => JSON.stringify(context),
      message: { subject: 'Quotation', text: 'Need 3 Sony TVs and headphones. Send quotation.' },
      analysis: { intent: 'enquiry', products: [{ name: 'Sony TV', quantity: 3 }, { name: 'Headphones', quantity: null }] },
      context: { inventory: [{ name: 'Sony TV', availableStock: 8 }] },
    });
    assert.match(reply, /confirm the headphone quantity/i);
    assert.match(promptSeen, /Never mention internal catalogue\/database gaps/);
    assert.match(promptSeen, /Sony TV/);
  } finally {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  }
});
