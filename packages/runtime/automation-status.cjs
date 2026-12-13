'use strict';
// Public-safe, bounded local status/history for the WinForms shell: <state-dir>/automation-status.json.
//
// Contains only fixed codes, counters, timestamps and short opaque refs (first 12 hex chars of the plan key, which
// also serve as handles for the settings `cancel` list). No chat/thread/turn/account ids, route keys, prompts, paths
// or payloads. Written atomically (temp + rename), only when something changed or on a slow heartbeat.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const STATUS_FILE = 'automation-status.json';
const MAX_PLANS = 20;
const MAX_HISTORY = 30;
const HEARTBEAT_MS = 60000;
const STATES = new Set(['off', 'observing', 'dispatch_armed', 'dispatch_held', 'invalid', 'unavailable', 'error']);
const CODE = /^[A-Za-z0-9_]{1,48}$/;
const code = (v) => (typeof v === 'string' && CODE.test(v) ? v : 'unknown');
const int = (v) => (Number.isSafeInteger(v) ? v : null);

function buildStatus({ now, state, mode, revision, holdReason, selected, quota, plans, history }) {
  return {
    schemaVersion: 1,
    updatedAt: int(now),
    state: STATES.has(state) ? state : 'error',
    mode: mode === 'dispatch' || mode === 'observe' ? mode : null,
    revision: int(revision),
    holdReason: holdReason ? code(holdReason) : null,
    selectedRoutes: int(selected) ?? 0,
    quota: quota ? { state: code(quota.state), generation: int(quota.generation) } : null,
    plans: (plans || []).slice(0, MAX_PLANS).map((p) => ({
      ref: String(p.key).slice(0, 12), status: code(p.status), reasons: (p.reasons || []).slice(0, 8).map(code),
      plannedAt: int(p.plannedAt), updatedAt: int(p.updatedAt)
    })),
    history: (history || []).slice(0, MAX_HISTORY).map((e) => ({
      at: int(e.at), ref: String(e.key).slice(0, 12), kind: code(e.kind), reasons: (e.reasons || []).slice(0, 8).map(code)
    }))
  };
}

function createStatusWriter({ dir, clock = Date.now }) {
  const file = path.join(dir, STATUS_FILE);
  let lastBody = null, lastAt = 0;
  // Never throws; a failed write must not affect automation.
  function write(fields) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      const status = buildStatus({ now: clock(), ...fields });
      const { updatedAt, ...rest } = status;
      const body = JSON.stringify(rest);
      if (body === lastBody && clock() - lastAt < HEARTBEAT_MS) return false;
      try { const st = fs.lstatSync(file); if (!st.isFile()) return false; } catch (e) { if (!e || e.code !== 'ENOENT') return false; }
      fs.writeFileSync(tmp, JSON.stringify(status), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
      lastBody = body; lastAt = clock();
      return true;
    } catch { return false; }
    finally { try { fs.unlinkSync(tmp); } catch { /* no temporary file left */ } }
  }
  return { write, file };
}

module.exports = { createStatusWriter, buildStatus, STATUS_FILE, MAX_PLANS, MAX_HISTORY };
