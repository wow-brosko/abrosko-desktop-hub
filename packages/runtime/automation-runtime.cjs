'use strict';
// Opt-in observation and planning for the standalone worker.
//
// Wires the existing pieces together and adds no scheduling logic of its own:
//   rate-limit probe (read-only account/rateLimits/read) -> quota observer -> existing scheduler/config (SQLite).
//
// Safety rules (all fail closed):
//  - Global OFF by default. Nothing is opened, spawned or persisted unless <state-dir>/automation.json exists,
//    validates and says enabled === true. The file is re-read and re-validated on every worker loop; any change
//    is applied, and anything invalid/removed/disabled turns the stored scheduler config OFF and cancels every
//    planned or blocked plan (cancel, never replay).
//  - Only chats that are already enrolled in the bridge route may be selected (<= 8, exact ids).
//  - DISPATCH IS HELD. The scheduler's task/account probe deliberately returns nothing, so every re-check ends in
//    PROBE_FAILED -> blocked, and the queue handed to the scheduler can only throw. Fresh task facts (exact thread
//    id, latest turn id, typed usage-limit failure, idle, not archived, same account) are not wired yet, so nothing
//    is ever sent to a chat and no approval is ever answered.
//  - Diagnostics are fixed lowercase codes only; no ids, paths, prompts or payloads leave this module.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const cfgMod = require('../automation/automation-config.cjs');
const { createConfigStore } = cfgMod;
const { createScheduler } = require('../automation/automation-scheduler.cjs');
const { createQuotaObserver } = require('../automation/quota-observer.cjs');

const SETTINGS_FILE = 'automation.json';
const DB_FILE = 'automation.sqlite';
const MAX_BYTES = 8 * 1024;
const MAX_CHATS = 8;
const MAX_DELAY_MS = 86400000;
const DEFAULT_PROBE_MS = 60000;
const ALLOWED_KEYS = ['schemaVersion', 'enabled', 'mode', 'chats', 'delayMs', 'prompt', 'probeIntervalMs'];
const ACTOR = 'automation-file';

const coded = (code) => Object.assign(new Error(code), { code });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const routeIdFor = (chatId) => `tg${chatId}`;

// -> { kind: 'absent' } | { kind: 'invalid' } | { kind: 'ok', s }
function readSettings(file, byChat) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return { kind: e && e.code === 'ENOENT' ? 'absent' : 'invalid' }; }
  if (!st.isFile() || st.size > MAX_BYTES) return { kind: 'invalid' };
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return { kind: 'invalid' }; // private file only
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { kind: 'invalid' }; }
  if (text.length > MAX_BYTES) return { kind: 'invalid' };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return { kind: 'ok', s: validateSettings(JSON.parse(text), byChat) }; } catch { return { kind: 'invalid' }; }
}

function validateSettings(v, byChat) {
  if (!isObj(v) || Object.keys(v).some((k) => !ALLOWED_KEYS.includes(k))) throw coded('automation_invalid');
  if (v.schemaVersion !== 1 || typeof v.enabled !== 'boolean') throw coded('automation_invalid');
  if (v.mode !== undefined && v.mode !== 'observe') throw coded('automation_invalid'); // no dispatch mode exists yet
  if (!v.enabled) return { enabled: false };
  if (!Array.isArray(v.chats) || v.chats.length < 1 || v.chats.length > MAX_CHATS) throw coded('automation_invalid');
  const chats = [];
  for (const c of v.chats) {
    if (!Number.isSafeInteger(c) || c <= 0 || !byChat.has(c) || chats.includes(c)) throw coded('automation_invalid');
    chats.push(c);
  }
  chats.sort((a, b) => a - b);
  let delayMs = cfgMod.DEFAULT_DELAY_MS;
  if (v.delayMs !== undefined) {
    if (!Number.isSafeInteger(v.delayMs) || v.delayMs < 0 || v.delayMs > MAX_DELAY_MS) throw coded('automation_invalid');
    delayMs = v.delayMs;
  }
  const prompt = v.prompt === undefined ? cfgMod.defaults().prompt : cfgMod.validatePrompt(v.prompt);
  let probeIntervalMs = DEFAULT_PROBE_MS;
  if (v.probeIntervalMs !== undefined) {
    if (!Number.isSafeInteger(v.probeIntervalMs) || v.probeIntervalMs < 15000 || v.probeIntervalMs > 600000) throw coded('automation_invalid');
    probeIntervalMs = v.probeIntervalMs;
  }
  return { enabled: true, chats, delayMs, prompt, probeIntervalMs };
}

function openDb(file) {
  const d = new DatabaseSync(file);
  d.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL;');
  return {
    db: d,
    one: (sql, ...a) => d.prepare(sql).get(...a),
    all: (sql, ...a) => d.prepare(sql).all(...a),
    run: (sql, ...a) => d.prepare(sql).run(...a),
    tx(fn) {
      d.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        if (r && typeof r.then === 'function') throw new Error('async transaction refused');
        d.exec('COMMIT');
        return r;
      } catch (e) { try { d.exec('ROLLBACK'); } catch { /* ignored */ } throw e; }
    },
    close: () => d.close()
  };
}

// routes: [{ chatId, threadId }] exactly as enrolled. createRequest() -> request(method, params) for the dedicated
// profile (see adapters/codex/rate-limit-probe.cjs createAppServerRequest); only called once automation is enabled.
function createAutomationRuntime({ stateDir, routes, profileSeed = null, createRequest = null, clock = Date.now } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || !Array.isArray(routes) || !routes.length) throw coded('automation_invalid');
  const file = path.join(stateDir, SETTINGS_FILE);
  const dbFile = path.join(stateDir, DB_FILE);
  const byChat = new Map(routes.map((r) => [r.chatId, r.threadId]));
  const profileId = 'cx-' + crypto.createHash('sha256').update(String(profileSeed || '')).digest('hex').slice(0, 16);

  let rt = null; // { db, config, scheduler }
  let observer = null;
  let applied = { sig: undefined, active: false, status: null };
  let current = null; // last validated enabled settings

  function ensure() {
    if (rt) return rt;
    const db = openDb(dbFile);
    const config = createConfigStore({ db, clock });
    // The scheduler's task/account probe returns nothing: every re-check is PROBE_FAILED -> blocked. The queue can
    // only fail. Together they hold dispatch until fresh task and account facts exist.
    const scheduler = createScheduler({
      db, config, clock,
      probe: async () => null,
      queue: async () => { throw coded('dispatch_held'); }
    });
    rt = { db, config, scheduler };
    return rt;
  }

  function goOff() {
    if (!rt && !fs.existsSync(dbFile)) return;
    const { config, scheduler } = ensure();
    const cur = config.get();
    if (cur.config.state !== 'off') config.setState('off', { expectedVersion: cur.version, actor: ACTOR });
    for (const p of scheduler.list()) {
      if (p.status === 'planned' || p.status === 'blocked') { try { scheduler.cancel(p.key, ACTOR); } catch { /* raced: already final */ } }
    }
  }

  function syncConfig(s) {
    const { config } = ensure();
    const targets = s.chats.map(routeIdFor);
    const cur = config.get();
    const c = cur.config;
    if (c.state === 'enabled' && c.targetMode === 'many' && JSON.stringify(c.targets) === JSON.stringify(targets)
      && c.delayMs === s.delayMs && c.prompt === s.prompt) return;
    config.update({ state: 'enabled', targetMode: 'many', targets, delayMs: s.delayMs, prompt: s.prompt },
      { expectedVersion: cur.version, actor: ACTOR });
  }

  function applyChange(f) {
    if (f.kind === 'ok' && f.s.enabled) {
      if (typeof createRequest !== 'function') throw coded('automation_unavailable');
      const request = createRequest();
      if (typeof request !== 'function') throw coded('automation_unavailable');
      const s = f.s;
      syncConfig(s);
      const { db, config, scheduler } = rt;
      current = s;
      const { createRateLimitProbe } = require('../../adapters/codex/rate-limit-probe.cjs');
      const probe = createRateLimitProbe({ request, profileId, clock });
      observer = createQuotaObserver({
        db, scheduler, config, probe, clock, profileId, minIntervalMs: s.probeIntervalMs,
        listRoutes: async () => {
          const selected = current ? current.chats : [];
          const confirmed = await Promise.all(selected.map(async (chatId) => {
            const threadId = byChat.get(chatId);
            let latest;
            try { latest = await request('thread/turns/list', { threadId }); }
            catch { return undefined; }
            if (!Array.isArray(latest?.data) || latest.data.length > 1) return undefined;
            const turn = latest.data[0];
            if (turn?.status !== 'failed' || turn.error?.codexErrorInfo !== 'usageLimitExceeded'
              || typeof turn.id !== 'string' || !turn.id || turn.id.length > 256) return null;
            return {
              routeId: routeIdFor(chatId), taskId: turn.id, binding: threadId, runtime: 'codex',
              active: false, limitInterrupted: true
            };
          }));
          // Unknown observations stay eligible for a later retry; never plan from a partial snapshot.
          return confirmed.includes(undefined) ? null : confirmed.filter(Boolean);
        }
      });
    } else {
      observer = null; current = null;
      goOff();
    }
  }

  const statusFor = (f) => (f.kind === 'ok' && f.s.enabled ? 'automation_observing'
    : f.kind === 'invalid' ? 'automation_invalid'
      : (rt || applied.touched) ? 'automation_off' : (f.kind === 'ok' ? 'automation_off' : null));

  // One worker-loop step. Never throws; returns a fixed status code or null (never opted in).
  async function step() {
    let f;
    try { f = readSettings(file, byChat); } catch { f = { kind: 'invalid' }; }
    const sig = f.kind === 'ok' ? JSON.stringify(f.s) : f.kind;
    if (sig !== applied.sig) {
      try {
        applyChange(f);
        applied = { sig, active: f.kind === 'ok' && f.s.enabled, touched: applied.touched || f.kind !== 'absent', status: null };
        applied.status = statusFor(f);
      } catch (e) {
        observer = null; current = null;
        try { goOff(); } catch { /* best effort; the observer is already detached */ }
        const code = e && e.code === 'automation_unavailable' ? 'automation_unavailable' : 'automation_error';
        applied = { sig: code === 'automation_unavailable' ? sig : undefined, active: false, touched: true, status: code };
        return code;
      }
    }
    if (!applied.active) return applied.status;
    try { await observer.onWorkerLoop(); } catch { return 'automation_error'; }
    return 'automation_observing';
  }

  // Read-only views for diagnostics and tests; no ids beyond what the caller already owns.
  const plans = () => (rt ? rt.scheduler.list().map((p) => ({ status: p.status, reasons: p.reasons })) : []);
  const configState = () => (rt ? rt.config.get().config.state : null);
  function close() { observer = null; if (rt) { try { rt.db.close(); } catch { /* ignored */ } rt = null; } }

  return { step, plans, configState, close };
}

module.exports = { createAutomationRuntime, validateSettings, readSettings, SETTINGS_FILE, DB_FILE };
