'use strict';

/**
 * Minimal Groq (OpenAI-compatible) chat-completions client.
 *
 * This module intentionally exposes only text/JSON generation. It never sends
 * tools, function calls, or credentials to callers and does not perform any
 * business actions.
 */

const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_SYSTEM_PROMPT =
  'You are a careful JSON extraction engine. Return only valid JSON matching the requested schema.';

function getGroqUrl(options = {}) {
  if (options.apiUrl) return options.apiUrl;
  if (process.env.GROQ_API_URL) return process.env.GROQ_API_URL;
  if (process.env.GROQ_BASE_URL) {
    return `${process.env.GROQ_BASE_URL.replace(/\/+$/, '')}/chat/completions`;
  }
  return DEFAULT_GROQ_URL;
}

function getGroqModel(options = {}) {
  return options.model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
}

function getFetchImpl(options = {}) {
  const fetchImpl = options.fetch || global.fetch;
  if (typeof fetchImpl !== 'function') {
    const err = new Error('No fetch implementation is available for Groq requests.');
    err.code = 'GROQ_FETCH_UNAVAILABLE';
    throw err;
  }
  return fetchImpl;
}

function parseJsonText(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const fenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (fenced && fenced !== trimmed) candidates.push(fenced);

  // Handle explanations wrapped around a single JSON object.
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (_) {
      // Try the next candidate.
    }
  }
  return null;
}

function extractMessageContent(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return null;
}

/**
 * Call Groq chat completions.
 * @param {Array<{role:string, content:string}>} messages
 * @param {object} options - { apiKey, model, apiUrl, fetch, timeoutMs, temperature, maxTokens, responseFormat }
 * @returns {Promise<string>} assistant message content
 */
async function chatCompletion(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    const err = new Error('Groq chat completion requires at least one message.');
    err.code = 'GROQ_INVALID_MESSAGES';
    throw err;
  }

  const apiKey = options.apiKey || process.env.GROQ_API_KEY;
  if (!apiKey) {
    const err = new Error('GROQ_API_KEY is not set in environment variables.');
    err.code = 'GROQ_API_KEY_MISSING';
    throw err;
  }

  const fetchImpl = getFetchImpl(options);
  const url = getGroqUrl(options);
  const model = getGroqModel(options);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : 20_000;

  const requestBody = {
    model,
    messages: messages.map((m) => ({
      role: String(m.role || 'user'),
      content: String(m.content ?? ''),
    })),
    temperature: typeof options.temperature === 'number' ? options.temperature : 0,
    max_tokens:
      typeof options.maxTokens === 'number' && options.maxTokens > 0
        ? options.maxTokens
        : 1200,
    response_format: options.responseFormat || { type: 'json_object' },
  };

  // Deliberately never include tools / functions / tool_choice: the analyzer
  // is read-only and must not be able to trigger external actions.
  const controller =
    typeof AbortController !== 'undefined' && timeoutMs > 0
      ? new AbortController()
      : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
      const timeoutErr = new Error(`Groq request timed out after ${timeoutMs}ms.`);
      timeoutErr.code = 'GROQ_TIMEOUT';
      throw timeoutErr;
    }
    const wrapped = new Error(`Groq request failed: ${err?.message || 'network error'}`);
    wrapped.code = 'GROQ_NETWORK_ERROR';
    wrapped.cause = err;
    throw wrapped;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response || typeof response !== 'object') {
    const err = new Error('Groq returned an empty/invalid HTTP response.');
    err.code = 'GROQ_INVALID_RESPONSE';
    throw err;
  }

  if (response.ok === false || (typeof response.status === 'number' && response.status >= 400)) {
    let detail = '';
    try {
      if (typeof response.text === 'function') {
        detail = await response.text();
      } else if (typeof response.json === 'function') {
        const body = await response.json();
        detail = body?.error?.message || JSON.stringify(body);
      }
    } catch (_) {
      // Ignore body parsing failure; status is enough context.
    }
    const err = new Error(
      `Groq API error (${response.status || 'unknown'}): ${String(detail).slice(0, 300)}`
    );
    err.code = 'GROQ_API_ERROR';
    err.status = response.status;
    throw err;
  }

  let data;
  try {
    data = typeof response.json === 'function' ? await response.json() : response;
  } catch (err) {
    const wrapped = new Error('Groq returned a non-JSON HTTP body.');
    wrapped.code = 'GROQ_INVALID_RESPONSE';
    wrapped.cause = err;
    throw wrapped;
  }

  const content = extractMessageContent(data);
  if (typeof content !== 'string' || !content.trim()) {
    const err = new Error('Groq response did not include assistant content.');
    err.code = 'GROQ_EMPTY_RESPONSE';
    throw err;
  }

  return content;
}

/**
 * Request structured JSON from Groq. Returns parsed object or null when the
 * model response is not valid JSON. API/network errors are thrown for callers
 * to handle (e.g. fall back to the lightweight classifier).
 */
async function extractJson(prompt, schema = '', options = {}) {
  const systemPrompt = options.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  let schemaHint = '';
  if (schema) {
    const schemaText = typeof schema === 'string' ? schema : JSON.stringify(schema, null, 2);
    schemaHint = `\n\nOutput JSON schema:\n${schemaText}`;
  }

  const messages = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `${String(prompt || '')}${schemaHint}\n\nRespond with ONLY a single valid JSON object.`,
    },
  ];

  const content = await chatCompletion(messages, {
    ...options,
    responseFormat: { type: 'json_object' },
  });
  return parseJsonText(content);
}

module.exports = {
  chatCompletion,
  extractJson,
  parseJsonText,
  DEFAULT_GROQ_MODEL,
  DEFAULT_GROQ_URL,
  DEFAULT_SYSTEM_PROMPT,
};
