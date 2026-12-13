'use strict';
// Final mirror text redaction contract.
// Invariant: any text returned with ok:true passes core/contracts text() (no credential-like shape),
// so it can be ingested as a public_message and sent to a channel. If that cannot be shown, ok:false
// and the caller must not mirror the text.
const C = require('../../packages/core/contracts.cjs');

// First entry is the exact shape core/contracts rejects (kept unanchored on purpose, so e.g. "task-<long>" is covered).
const PATTERNS = [
  /(?:github_pat_|ghp_|sk-ant-|sk-)[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+\S{16,}/g,
  /\b\d{7,}:[A-Za-z0-9_-]{25,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g
];
const MARK = '[REDACTED]';

function redactMirrorText(input, max = 12000) {
  if (typeof input !== 'string') return { ok: false, text: '', redactions: 0, reason: 'not_text' };
  let text = input, redactions = 0;
  for (const re of PATTERNS) text = text.replace(re, () => { redactions++; return MARK; });
  if (text.length > max) return { ok: false, text: '', redactions, reason: 'too_long' };
  if (!text.trim()) return { ok: false, text: '', redactions, reason: 'empty' };
  try { C.text(text, max); } catch (e) { return { ok: false, text: '', redactions, reason: e.code || 'contract_rejected' }; }
  return { ok: true, text, redactions };
}

module.exports = { redactMirrorText, MARK };
