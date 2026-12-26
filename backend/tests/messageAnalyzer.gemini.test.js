'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMessageAnalyzer, cleanInlineQuotedHistory } = require('../services/messageAnalyzer');

const response = {
  intent: 'enquiry', confidence: 0.94, needs_attention: false,
  summary: 'Customer requests a quotation for multiple products.',
  products: [
    { name: 'Sony TV 60 inch', quantity: 3, unit: 'pcs', quoted_price: null, currency: null },
    { name: 'Headphones', quantity: null, unit: null, quoted_price: null, currency: null },
    { name: 'Sony music system', quantity: 1, unit: 'pcs', quoted_price: null, currency: null },
  ],
  requested_delivery_date: null,
  customer_details: { name: null, company: null, email: null, phone: null, gstin: null, address: null },
  attention_reason: null,
};

test('Gemini is used as primary provider and preserves every product line', async () => {
  const oldGemini = process.env.GEMINI_API_KEY;
  const oldGroq = process.env.GROQ_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.GROQ_API_KEY;
  let prompt = '';
  const analyzer = createMessageAnalyzer({
    geminiService: { async extractJson(value) { prompt = value; return response; } },
    groqService: { async extractJson() { throw new Error('Groq should not be called'); } },
  });
  try {
    const result = await analyzer.analyzeMessage({
      subject: 'Quotation request',
      body: 'Need 3 Sony TV 60 inch, headphones and 1 Sony music system. On Fri, 25 Dec 2026 at 18:21, buyer@example.com wrote: old quoted content',
    });
    assert.equal(result.fallback_used, false);
    assert.equal(result.products.length, 3);
    assert.equal(result.products[1].quantity, null);
    assert.doesNotMatch(prompt, /18:21|old quoted content/);
  } finally {
    if (oldGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldGemini;
    if (oldGroq === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = oldGroq;
  }
});

test('inline Gmail attribution is stripped without dropping the latest message', () => {
  const clean = cleanInlineQuotedHistory('Please deliver by 4 January. On Fri, 25 Dec 2026 at 18:21, buyer@example.com wrote: previous message');
  assert.equal(clean, 'Please deliver by 4 January.');
});
