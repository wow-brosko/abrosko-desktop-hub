'use strict';
// Opt-in observation, planning and (guarded, injected) continuation dispatch for the standalone worker.
//
// Wires the existing pieces together and adds no scheduling logic of its own:
//   rate-limit probe (read-only account/rateLimits/read) -> quota observer -> existing scheduler/config (SQLite).
//
// Safety rules (all fail closed):
//  - Global OFF by default. Nothing is opened, spawned or persisted unless <state-dir>/automation.json exists,
//    validates and says enabled === true. The file is re-read and re-validated on every worker loop; any change
//    is applied, and anything invalid/removed/disabled turns the stored scheduler config OFF and cancels every
//    planned or blocked plan (cancel, never replay).
//  - Only routes that are currently enrolled (resolver/`routes`) may be selected (<= 8, exact keys).
//  - DISPATCH IS HELD unless ALL of: settings say mode:'dispatch' (schemaVersion 2), an `enqueueContinuation` that
//    declares `durableIdempotent === true` was injected, `getRoutes` was injected, and the route is selected,
//    enabled and has a binding. Otherwise the scheduler probe returns nothing (-> PROBE_FAILED -> blocked) and the
//    queue refuses with a "not sent" error, so nothing is ever sent and no approval is ever answered.
//  - When armed, every plan is re-verified immediately before dispatch from fresh read-only facts
//    (packages/runtime/automation-facts.cjs): both quota windows, exact newest failed usageLimitExceeded turn,
//    thread identity, idle, not archived, same account (local keyed hash), no newer turn, route still selected.
//  - Diagnostics are fixed lowercase codes only; no ids, paths, prompts or payloads leave this module.
//
// Injection contract (owned jointly with the routing side):
//   getRoutes()  -> [{ key, chatId, threadId, enabled, binding }]  (sync or async), the CURRENT enrolled routes
//   enqueueContinuation({ key, routeKey, threadId, expectedTurnId, account, text, binding, checkSettings }) -> Promise
//        The transport claims the interrupted turn durably, then checks the observed turn again before starting it.
//        Codex App Server has no conditional turn/start, so the final check and start remain separate requests.
//        Any other rejection is treated as "unknown whether sent" and is never retried.
//        The function object must carry `durableIdempotent = true` to arm dispatch.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const cfgMod = require('../automation/automation-config.cjs');
const { createConfigStore } = cfgMod;
const { createScheduler } = require('../automation/automation-scheduler.cjs');
const { createQuotaObserver } = require('../automation/quota-observer.cjs');
const { createTaskFacts, accountFingerprint, readAccount } = require('./automation-facts.cjs');
const { createStatusWriter } = require('./automation-status.cjs');

const SETTINGS_FILE = 'automation.json';
const DB_FILE = 'automation.sqlite';
const MAX_BYTES = 64 * 1024;
const MAX_CHATS = 8;
const MAX_CATALOG_ROUTES = 32;
const MAX_DELAY_MS = 86400000;
const DEFAULT_PROBE_MS = 60000;
const MAX_CANCEL = 20;
const ALLOWED_V1 = ['schemaVersion', 'enabled', 'mode', 'chats', 'delayMs', 'prompt', 'probeIntervalMs'];
const ALLOWED_V2 = ['schemaVersion', 'enabled', 'mode', 'routes', 'delayMs', 'prompt', 'conditions', 'probeIntervalMs', 'revision', 'cancel'];
const ALLOWED_ROUTE = ['key', 'enabled', 'delayMs', 'prompt', 'conditions'];
const ROUTE_KEY = /^[A-Za-z0-9._:-]{1,100}$/;
const CANCEL_REF = /^[a-f0-9]{12}$/;
const ACTOR = 'automation-file';

const coded = (code) => Object.assign(new Error(code), { code });
const notSent = (code) => Object.assign(new Error(code), { code, notSent: true });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const okId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256;
const legacyKey = (chatId) => `tg${chatId}`;

function normalizeRoutes(list) {
  const out = [];
  const keys = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    if (!isObj(r) || !Number.isSafeInteger(r.chatId) || !okId(r.threadId)) continue;
    const key = r.key === undefined ? legacyKey(r.chatId) : r.key;
    if (typeof key !== 'string' || !ROUTE_KEY.test(key) || keys.has(key)) continue;
    keys.add(key);
    out.push({ key, chatId: r.chatId, threadId: r.threadId, enabled: r.enabled !== false, binding: r.binding === undefined ? null : r.binding });
  }
  return out;
}

// -> { kind: 'absent' } | { kind: 'invalid' } | { kind: 'ok', s }
function readSettings(file, routes) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return { kind: e && e.code === 'ENOENT' ? 'absent' : 'invalid' }; }
  if (!st.isFile() || st.size > MAX_BYTES) return { kind: 'invalid' };
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return { kind: 'invalid' }; // private file only
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { kind: 'invalid' }; }
  if (text.length > MAX_BYTES) return { kind: 'invalid' };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return { kind: 'ok', s: validateSettings(JSON.parse(text), routes) }; } catch { return { kind: 'invalid' }; }
}

function validDelay(v) {
  if (!Number.isSafeInteger(v) || v < 0 || v > MAX_DELAY_MS) throw coded('automation_invalid');
  return v;
}

// routes: normalized [{key, chatId, threadId, enabled, binding}] (a legacy array of {chatId, threadId} is accepted).
// -> normalized settings { schema, enabled, mode, revision, routes:[{key,delayMs,prompt,conditions}], delayMs, prompt,
//    conditions, probeIntervalMs, cancel }
function validateSettings(v, routesIn) {
  const routes = normalizeRoutes(routesIn);
  const byKey = new Map(routes.map((r) => [r.key, r]));
  if (!isObj(v) || (v.schemaVersion !== 1 && v.schemaVersion !== 2)) throw coded('automation_invalid');
  const schema = v.schemaVersion;
  if (Object.keys(v).some((k) => !(schema === 1 ? ALLOWED_V1 : ALLOWED_V2).includes(k)) || typeof v.enabled !== 'boolean') throw coded('automation_invalid');
  const mode = v.mode === undefined ? 'observe' : v.mode;
  if (mode !== 'observe' && !(schema === 2 && mode === 'dispatch')) throw coded('automation_invalid');
  let revision = null;
  if (schema === 2) {
    if (!Number.isSafeInteger(v.revision) || v.revision < 1 || v.revision > 2147483647) throw coded('automation_invalid');
    revision = v.revision;
  }
  let cancel = [];
  if (v.cancel !== undefined) {
    if (schema !== 2 || !Array.isArray(v.cancel) || v.cancel.length > MAX_CANCEL
      || v.cancel.some((c) => typeof c !== 'string' || !CANCEL_REF.test(c)) || new Set(v.cancel).size !== v.cancel.length) throw coded('automation_invalid');
    cancel = [...v.cancel].sort();
  }
  if (!v.enabled) return { schema, enabled: false, mode, revision, cancel };

  const picked = [];
  if (schema === 1) {
    if (!Array.isArray(v.chats) || v.chats.length < 1 || v.chats.length > MAX_CHATS) throw coded('automation_invalid');
    const seen = [];
    for (const c of v.chats) {
      if (!Number.isSafeInteger(c) || c <= 0 || routes.filter((r) => r.chatId === c).length !== 1 ||
        seen.includes(c)) throw coded('automation_invalid');
      seen.push(c);
    }
    seen.sort((a, b) => a - b);
    for (const c of seen) picked.push({ key: routes.find((r) => r.chatId === c).key, delayMs: null, prompt: null, conditions: null });
  } else {
    if (!Array.isArray(v.routes) || v.routes.length < 1 || v.routes.length > MAX_CATALOG_ROUTES) throw coded('automation_invalid');
    const seen = new Set();
    for (const r of v.routes) {
      if (!isObj(r) || Object.keys(r).some((k) => !ALLOWED_ROUTE.includes(k)) || typeof r.key !== 'string'
        || !ROUTE_KEY.test(r.key) || !byKey.has(r.key) || seen.has(r.key)) throw coded('automation_invalid');
      if (r.enabled !== undefined && typeof r.enabled !== 'boolean') throw coded('automation_invalid');
      seen.add(r.key);
      if (r.enabled === false) continue; // listed but not selected
      picked.push({
        key: r.key,
        delayMs: r.delayMs === undefined ? null : validDelay(r.delayMs),
        prompt: r.prompt === undefined ? null : cfgMod.validatePrompt(r.prompt),
        conditions: r.conditions === undefined ? null : cfgMod.validateConditions(r.conditions, true)
      });
    }
    if (!picked.length || picked.length > MAX_CHATS) throw coded('automation_invalid');
    picked.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  const delayMs = v.delayMs === undefined ? cfgMod.DEFAULT_DELAY_MS : validDelay(v.delayMs);
  const prompt = v.prompt === undefined ? cfgMod.defaults().prompt : cfgMod.validatePrompt(v.prompt);
  const conditions = { ...cfgMod.defaults().conditions, ...(v.conditions === undefined ? {} : cfgMod.validateConditions(v.conditions, true)) };
  let probeIntervalMs = DEFAULT_PROBE_MS;
  if (v.probeIntervalMs !== undefined) {
    if (!Number.isSafeInteger(v.probeIntervalMs) || v.probeIntervalMs < 15000 || v.probeIntervalMs > 600000) throw coded('automation_invalid');
    probeIntervalMs = v.probeIntervalMs;
  }
  if (mode === 'dispatch') {
    // The pre-dispatch safety conditions can never be loosened for a mode that actually sends.
    const loose = (c) => c && Object.entries(c).some(([key, value]) => key !== 'waitForCurrentTask' && value === false);
    if (loose(conditions) || picked.some((p) => loose(p.conditions))) throw coded('automation_invalid');
  }
  return { schema, enabled: true, mode, revision, routes: picked, delayMs, prompt, conditions, probeIntervalMs, cancel };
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

// routes: static [{ chatId, threadId }] and/or getRoutes(): see the injection contract above.
// createRequest() -> request(method, params) for the dedicated profile (see adapters/codex/rate-limit-probe.cjs
// createAppServerRequest; pass allowTaskFacts:true to enable dispatch verification); only called once enabled.
function createAutomationRuntime({ stateDir, routes = null, getRoutes = null, enqueueContinuation = null, profileSeed = null,
  createRequest = null, openProbeSession = null, clock = Date.now } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw coded('automation_invalid');
  if (!(Array.isArray(routes) && routes.length) && typeof getRoutes !== 'function') throw coded('automation_invalid');
  const file = path.join(stateDir, SETTINGS_FILE);
  const dbFile = path.join(stateDir, DB_FILE);
  const profileId = 'cx-' + crypto.createHash('sha256').update(String(profileSeed || '')).digest('hex').slice(0, 16);
  const resolve = async () => normalizeRoutes(typeof getRoutes === 'function' ? await getRoutes() : routes);
  const dispatchCapable = typeof enqueueContinuation === 'function' && enqueueContinuation.durableIdempotent === true
    && typeof getRoutes === 'function';
  const status = createStatusWriter({ dir: stateDir, clock });

  let rt = null; // { db, config, scheduler }
  let observer = null;
  let applied = { sig: undefined, active: false, status: null, touched: false };
  let current = null; // last validated enabled settings
  let live = new Map(); // key -> normalized route, refreshed every step
  let armed = false;
  let lastGood = null; // { revision, sig } of the last applied schema-2 file

  const selectedLive = (key) => {
    const r = live.get(key);
    return !!(current && current.routes.some((p) => p.key === key) && r && r.enabled && r.binding != null);
  };

  function ensure() {
    if (rt) return rt;
    const db = openDb(dbFile);
    db.db.exec('CREATE TABLE IF NOT EXISTS automation_file_revision(id INTEGER PRIMARY KEY, rev INTEGER NOT NULL, digest TEXT NOT NULL)');
    const config = createConfigStore({ db, clock });
    // Not armed: the probe returns nothing (-> PROBE_FAILED -> blocked) and the queue refuses before any side effect.
    let verify = null;
    const scheduler = createScheduler({
      db, config, clock,
      probe: async (arg) => (armed && verify ? verify(arg) : null),
      queue: async (routeId, text, requestKey) => {
        if (!armed || !dispatchCapable) throw notSent('dispatch_held');
        const r = live.get(routeId);
        if (!r || !selectedLive(routeId)) throw notSent('route_not_selected');
        const plan = rt && rt.scheduler.get(String(requestKey).replace(/^automation:/, ''));
        if (!plan || plan.routeId !== routeId || plan.snapshot.binding !== r.threadId ||
          plan.snapshot.bindingFingerprint !== r.binding || !okId(plan.taskId) || !okId(plan.snapshot.account)) throw notSent('plan_mismatch');
        const checkSettings = () => {
          const configured = readSettings(file, [...live.values()]);
          return configured.kind === 'ok' && configured.s.enabled && configured.s.mode === 'dispatch'
            && isDeepStrictEqual(configured.s, current) && !configured.s.cancel.includes(plan.key.slice(0, 12));
        };
        await enqueueContinuation({
          key: requestKey, routeKey: routeId, threadId: r.threadId, expectedTurnId: plan.taskId,
          account: plan.snapshot.account, text, binding: r.binding, checkSettings
        });
      }
    });
    rt = { db, config, scheduler, setVerify: (fn) => { verify = fn; } };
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
    const targets = s.routes.map((r) => r.key);
    const overrides = {};
    for (const r of s.routes) overrides[r.key] = { delayMs: r.delayMs, prompt: r.prompt, conditions: r.conditions };
    const cur = config.get();
    const c = cur.config;
    const stale = Object.keys(c.overrides).filter((k) => !(k in overrides));
    const same = c.state === 'enabled' && c.targetMode === 'many' && isDeepStrictEqual(c.targets, targets)
      && c.delayMs === s.delayMs && c.prompt === s.prompt && isDeepStrictEqual(c.conditions, s.conditions)
      && !stale.length && Object.entries(overrides).every(([k, o]) => {
        const e = c.overrides[k] || {};
        return (e.delayMs ?? null) === o.delayMs && (e.prompt ?? null) === o.prompt && isDeepStrictEqual(e.conditions ?? null, o.conditions);
      });
    if (same) return;
    const patchOver = { ...overrides };
    for (const k of stale) patchOver[k] = null;
    config.update({ state: 'enabled', targetMode: 'many', targets, delayMs: s.delayMs, prompt: s.prompt, conditions: s.conditions, overrides: patchOver },
      { expectedVersion: cur.version, actor: ACTOR });
  }

  function applyChange(f) {
    if (f.kind === 'ok' && f.s.enabled) {
      const req = typeof createRequest === 'function' ? createRequest() : null;
      if (typeof req !== 'function' && typeof openProbeSession !== 'function') throw coded('automation_unavailable');
      const readBatch = async (read) => {
        if (typeof openProbeSession !== 'function') return read(req);
        const session = await openProbeSession();
        try { return await read(session.request); }
        finally { session.close(); }
      };
      const s = f.s;
      syncConfig(s);
      const { db, config, scheduler } = rt;
      current = s;
      armed = s.mode === 'dispatch' && dispatchCapable;
      const { createRateLimitProbe } = require('../../adapters/codex/rate-limit-probe.cjs');
      const probe = createRateLimitProbe({ request: (method, params) => readBatch((request) => request(method, params)), profileId, clock });
      observer = createQuotaObserver({
        db, scheduler, config, probe, clock, profileId, minIntervalMs: s.probeIntervalMs,
        listRoutes: () => readBatch(async (batch) => {
          const account = armed ? await readAccount(batch) : null;
          if (armed && account === null) return null;
          const confirmed = await Promise.all(current.routes.map(async ({ key }) => {
            const route = live.get(key);
            if (!route || !route.enabled) return null; // not enrolled/enabled now: never plan
            const threadId = route.threadId;
            let latest;
            try { latest = await batch('thread/turns/list', { threadId }); }
            catch { return undefined; }
            if (!Array.isArray(latest?.data) || latest.data.length > 1) return undefined;
            const turn = latest.data[0];
            if (turn?.status !== 'failed' || turn.error?.codexErrorInfo !== 'usageLimitExceeded'
              || typeof turn.id !== 'string' || !turn.id || turn.id.length > 256) return null;
            return { routeId: key, taskId: turn.id, binding: threadId, bindingFingerprint: route.binding,
              account, runtime: 'codex', active: false, limitInterrupted: true };
          }));
          // Unknown observations stay eligible for a later retry; never plan from a partial snapshot.
          return confirmed.includes(undefined) ? null : confirmed.filter(Boolean);
        })
      });
      rt.setVerify(createTaskFacts({
        request: req, openSession: openProbeSession, readWindows: () => observer.readWindows(),
        resolveRoutes: async () => [...live.values()], isSelected: selectedLive
      }));
    } else {
      observer = null; current = null; armed = false;
      goOff();
    }
  }

  // Explicit cancel list: opaque plan refs (see automation-status.json). Only planned/blocked plans are touched;
  // an ambiguous or unknown ref does nothing.
  function applyCancels() {
    if (!rt || !current || !current.cancel.length) return;
    const plans = rt.scheduler.list();
    for (const ref of current.cancel) {
      const hits = plans.filter((p) => p.key.startsWith(ref));
      if (hits.length === 1 && (hits[0].status === 'planned' || hits[0].status === 'blocked')) {
        try { rt.scheduler.cancel(hits[0].key, ACTOR); } catch { /* raced */ }
      }
    }
  }

  const statusFor = (f) => (f.kind === 'ok' && f.s.enabled ? 'automation_observing'
    : f.kind === 'invalid' ? 'automation_invalid'
      : (rt || applied.touched) ? 'automation_off' : (f.kind === 'ok' ? 'automation_off' : null));

  // Schema 2 revisions must strictly progress; the same revision may only be re-read with identical content.
  function checkRevision(f) {
    if (f.kind !== 'ok') return f;
    if (!lastGood && fs.existsSync(dbFile)) {
      const saved = ensure().db.one('SELECT rev,digest FROM automation_file_revision WHERE id=1');
      if (saved) lastGood = { revision: saved.rev, digest: saved.digest };
    }
    if (!lastGood) return f;
    if (f.s.schema !== 2 || f.s.revision < lastGood.revision ||
      (f.s.revision === lastGood.revision && digestSettings(f.s) !== lastGood.digest)) return { kind: 'invalid' };
    return f;
  }

  const digestSettings = (settings) => crypto.createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  function rememberRevision(settings) {
    const revision = settings.revision;
    const digest = digestSettings(settings);
    if (rt) rt.db.run(`INSERT INTO automation_file_revision(id,rev,digest) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET rev=excluded.rev,digest=excluded.digest`, revision, digest);
    lastGood = { revision, digest };
  }

  function publish(code, f) {
    const enabled = f && f.kind === 'ok' && f.s.enabled;
    const mode = enabled ? f.s.mode : null;
    const state = code === 'automation_invalid' ? 'invalid' : code === 'automation_unavailable' ? 'unavailable' : code === 'automation_error' ? 'error'
      : !enabled ? 'off' : armed ? 'dispatch_armed' : mode === 'dispatch' ? 'dispatch_held' : 'observing';
    let plans = [], history = [], quota = null;
    if (rt) {
      try {
        plans = rt.scheduler.list().slice(-20).reverse().map((p) => ({ key: p.key, status: p.status, reasons: p.reasons, plannedAt: p.plannedAt, updatedAt: null }));
        history = rt.scheduler.history().slice(-30).reverse();
        if (observer && enabled) { const d = observer.diagnostics(); quota = { state: d.state, generation: d.generation }; }
      } catch { /* status is best effort */ }
    }
    status.write({
      state, mode, revision: enabled || (f && f.kind === 'ok') ? f.s.revision : null,
      holdReason: state === 'dispatch_held' ? (typeof getRoutes !== 'function' ? 'routes_unwired' : 'enqueue_unwired') : null,
      selected: enabled ? f.s.routes.length : 0, quota, plans, history
    });
  }

  // One worker-loop step. Never throws; returns a fixed status code or null (never opted in).
  async function step() {
    const optedIn = () => fs.existsSync(file) || fs.existsSync(dbFile);
    let list;
    try { list = await resolve(); } catch { list = null; }
    if (list === null || (typeof getRoutes === 'function' && !list.length)) {
      // Route resolution failed or is empty: hold everything this round, change nothing.
      armed = false;
      if (!optedIn()) return null;
      publish('automation_unavailable', null);
      return 'automation_unavailable';
    }
    live = new Map(list.map((r) => [r.key, r]));
    let f;
    try { f = readSettings(file, list); } catch { f = { kind: 'invalid' }; }
    try { f = checkRevision(f); }
    catch {
      armed = false;
      publish('automation_error', null);
      return 'automation_error';
    }
    const sig = f.kind === 'ok' ? JSON.stringify(f.s) : f.kind;
    if (sig !== applied.sig) {
      try {
        applyChange(f);
        applied = { sig, active: f.kind === 'ok' && f.s.enabled, touched: applied.touched || f.kind !== 'absent', status: null };
        applied.status = statusFor(f);
        if (f.kind === 'ok' && f.s.schema === 2) rememberRevision(f.s);
      } catch (e) {
        observer = null; current = null; armed = false;
        try { goOff(); } catch { /* best effort; the observer is already detached */ }
        const code = e && e.code === 'automation_unavailable' ? 'automation_unavailable' : 'automation_error';
        applied = { sig: code === 'automation_unavailable' ? sig : undefined, active: false, touched: true, status: code };
        publish(code, null);
        return code;
      }
    }
    if (!applied.active) {
      if (applied.status) publish(applied.status, f);
      return applied.status;
    }
    // Re-evaluated every loop: the injected hooks could be withdrawn, never added silently mid-run.
    armed = current.mode === 'dispatch' && dispatchCapable;
    let result = armed ? 'automation_dispatch_armed' : 'automation_observing';
    try { applyCancels(); await observer.onWorkerLoop(); } catch { result = 'automation_error'; }
    publish(result, f);
    return result;
  }

  // Read-only views for diagnostics and tests; no ids beyond what the caller already owns.
  const plans = () => (rt ? rt.scheduler.list().map((p) => ({ status: p.status, reasons: p.reasons })) : []);
  const configState = () => (rt ? rt.config.get().config.state : null);
  function close() { observer = null; armed = false; if (rt) { try { rt.db.close(); } catch { /* ignored */ } rt = null; } }

  return { step, plans, configState, close };
}

module.exports = { createAutomationRuntime, validateSettings, readSettings, accountFingerprint, SETTINGS_FILE, DB_FILE };
