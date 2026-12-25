'use strict';

function normalizePrivateKey(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\\n/g, '\n').trim();
}

module.exports = { normalizePrivateKey };
