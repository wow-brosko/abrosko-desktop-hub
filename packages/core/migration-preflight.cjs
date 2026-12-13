'use strict';
// Dry-run migration preflight. Read-only: opens snapshots with readOnly, never writes, no network.
// Output is aggregate counts and stable reason codes only; no ids, text, paths, or error messages.
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const SHAPE = { commands: ['id', 'status'], events: ['seq'], chats: ['id'] };
const STATUSES = ['waiting', 'accepted', 'completed', 'failed', 'unknown', 'invalidated'];

function inspect(file, side) {
  let db;
  try {
    try { fs.accessSync(file, fs.constants.R_OK); } catch { return { reason: side + '_missing' }; }
    try { db = new DatabaseSync(file, { readOnly: true }); } catch { return { reason: side + '_corrupt' }; }
    try {
      // Shape first: no data query until required tables/columns are confirmed.
      for (const [table, cols] of Object.entries(SHAPE)) {
        const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
        if (!cols.every((c) => have.has(c))) return { reason: side + '_schema_unsupported' };
      }
      const by = {};
      for (const r of db.prepare('SELECT status, COUNT(*) n FROM commands GROUP BY status').all()) by[r.status] = r.n;
      if (Object.keys(by).some((s) => !STATUSES.includes(s))) return { reason: side + '_schema_unsupported' };
      const one = (sql) => db.prepare(sql).get();
      return {
        counts: {
          commands: STATUSES.reduce((a, s) => a + (by[s] || 0), 0),
          commands_waiting: by.waiting || 0,
          commands_accepted: by.accepted || 0,
          commands_unknown: by.unknown || 0,
          events: one('SELECT COUNT(*) n FROM events').n,
          chats: one('SELECT COUNT(*) n FROM chats').n,
        },
        maxSeq: one('SELECT COALESCE(MAX(seq),0) m FROM events').m,
      };
    } catch { return { reason: side + '_corrupt' }; }
  } finally { try { db && db.close(); } catch { /* ignore */ } }
}

function checkCursor(file, maxSeq) {
  let raw;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      if (!fs.fstatSync(fd).isFile()) return { valid: false, reason: 'cursor_invalid_shape' };
      const buffer = Buffer.alloc(65537);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (read === buffer.length) return { valid: false, reason: 'cursor_too_large' };
      raw = buffer.subarray(0, read).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return { valid: false, reason: 'cursor_missing' }; }
  let j;
  try { j = JSON.parse(raw); } catch { return { valid: false, reason: 'cursor_invalid_json' }; }
  if (!j || typeof j !== 'object' || !Number.isSafeInteger(j.event_seq) || j.event_seq < 0) return { valid: false, reason: 'cursor_invalid_shape' };
  if (maxSeq !== undefined && j.event_seq > maxSeq) return { valid: false, reason: 'cursor_ahead_of_source' };
  return { valid: true, reason: null };
}

function preflight({ source, target, cursor, compare = false } = {}) {
  const result = { dry_run: true, network: false, state_applied: false, ok: false, reasons: [] };
  if (typeof source !== 'string' || typeof cursor !== 'string' || (compare && typeof target !== 'string')) {
    result.reasons.push('inputs_missing');
    return result;
  }
  const s = inspect(source, 'source');
  if (s.reason) result.reasons.push(s.reason);
  const c = checkCursor(cursor, s.reason ? undefined : s.maxSeq);
  result.cursor = { valid: c.valid };
  if (c.reason) result.reasons.push(c.reason);
  if (s.counts) {
    result.source = s.counts;
    // accepted = claimed, NOT proof of execution; unknown = ambiguous outcome. Both stay fenced (never replayed).
    result.ambiguous = {
      accepted: s.counts.commands_accepted,
      unknown: s.counts.commands_unknown,
      fenced: s.counts.commands_accepted + s.counts.commands_unknown,
      replayable: s.counts.commands_waiting,
      processing_inferred: false,
    };
  }
  if (target !== undefined) {
    const t = inspect(target, 'target');
    if (t.reason) result.reasons.push(t.reason);
    else if (compare && s.counts) {
      result.target = t.counts;
      result.comparison = {};
      for (const k of Object.keys(s.counts)) result.comparison[k] = s.counts[k] === t.counts[k] ? 'equal' : 'differs';
      result.counts_match = Object.values(result.comparison).every((v) => v === 'equal');
      if (!result.counts_match) result.reasons.push('snapshot_counts_differ');
    }
  }
  result.ok = result.reasons.length === 0;
  return result;
}

module.exports = { preflight };

if (require.main === module) {
  const a = process.argv.slice(2), get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const r = preflight({ source: get('--source'), target: get('--target'), cursor: get('--cursor'), compare: a.includes('--compare') });
  process.stdout.write(JSON.stringify(r) + '\n');
  process.exitCode = r.ok ? 0 : 1;
}
