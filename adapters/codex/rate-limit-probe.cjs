'use strict';
// Read-only rate-limit probe for ONE dedicated Codex profile.
// - The only protocol method this module can ever send is `account/rateLimits/read` (plus the
//   initialize handshake). It never starts turns, resets limits, spends credits or runs commands.
// - Transport is injected: request(method, params) -> Promise<result>. A stdio transport bound to a
//   dedicated profile home is provided as an opt-in helper; nothing here touches the network itself.
// - Output is a small normalized snapshot (percentages, reset times, reached-type string). Errors carry
//   fixed codes only: never payloads, paths, account data or messages.
const METHOD = 'account/rateLimits/read';
const { isAbsolute } = require('node:path');
const LIMIT_ID = 'codex';
const TURNS_METHOD = 'thread/turns/list';
const SLOTS = ['primary', 'secondary'];
const PROFILE_ID = /^[A-Za-z0-9._:-]{1,60}$/;

const codeErr = code => Object.assign(new Error(code), { code });
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// window -> null (absent) | {invalid:true} | {usedPercent, resetsAt(ms|null), windowMins(int|null)}
function normalizeWindow(w) {
  if (w === undefined || w === null) return null;
  if (!isObj(w)) return { invalid: true };
  const used = w.usedPercent;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return { invalid: true };
  let resetsAt = null;
  if (w.resetsAt !== undefined && w.resetsAt !== null) {
    // Unix SECONDS on the wire; milliseconds everywhere inside the hub.
    if (!Number.isSafeInteger(w.resetsAt) || w.resetsAt <= 0 || w.resetsAt > 4e10) return { invalid: true };
    resetsAt = w.resetsAt * 1000;
  }
  const mins = Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null;
  return { usedPercent: used, resetsAt, windowMins: mins };
}

// Pure. Picks the `codex` bucket (rateLimitsByLimitId.codex preferred, else single-bucket rateLimits whose
// limitId is absent or 'codex'). Any other bucket is "unrelated" and is never used.
function normalizeRateLimits(result) {
  if (!isObj(result)) return { ok: false, code: 'RATE_LIMIT_RESULT_INVALID' };
  let bucket = null, source = null;
  const byId = result.rateLimitsByLimitId;
  if (byId !== undefined && byId !== null) {
    if (!isObj(byId)) return { ok: false, code: 'RATE_LIMIT_RESULT_INVALID' };
    if (Object.prototype.hasOwnProperty.call(byId, LIMIT_ID)) { bucket = byId[LIMIT_ID]; source = 'byLimitId'; }
  }
  if (bucket === null) {
    const single = result.rateLimits;
    if (single === undefined || single === null) return { ok: false, code: byId ? 'RATE_LIMIT_UNRELATED' : 'RATE_LIMIT_RESULT_INVALID' };
    if (!isObj(single)) return { ok: false, code: 'RATE_LIMIT_RESULT_INVALID' };
    if (single.limitId !== undefined && single.limitId !== null && single.limitId !== LIMIT_ID) return { ok: false, code: 'RATE_LIMIT_UNRELATED' };
    bucket = single; source = 'rateLimits';
  }
  if (!isObj(bucket)) return { ok: false, code: 'RATE_LIMIT_RESULT_INVALID' };
  if (bucket.limitId !== undefined && bucket.limitId !== null && bucket.limitId !== LIMIT_ID) return { ok: false, code: 'RATE_LIMIT_UNRELATED' };
  const windows = { primary: normalizeWindow(bucket.primary), secondary: normalizeWindow(bucket.secondary) };
  if (!windows.primary && !windows.secondary) return { ok: false, code: 'RATE_LIMIT_RESULT_INVALID' };
  const t = bucket.rateLimitReachedType;
  // reachedType: string (non-empty) | null (explicitly none/absent) | undefined-like 'invalid' for wrong types
  let reachedType = null, typeValid = true;
  if (t !== undefined && t !== null) { if (typeof t === 'string' && t.trim() && t.length <= 80) reachedType = t.trim(); else typeValid = false; }
  return { ok: true, source, windows, reachedType, typeValid };
}

function withTimeout(promise, ms) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(codeErr('RATE_LIMIT_TIMEOUT')), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

// read() -> {ok:true, profileId, observedAt, source, windows, reachedType, typeValid} | {ok:false, code}
function createRateLimitProbe({ request, profileId, clock = Date.now, timeoutMs = 15000 } = {}) {
  if (typeof request !== 'function') throw codeErr('RATE_LIMIT_TRANSPORT_REQUIRED');
  if (typeof profileId !== 'string' || !PROFILE_ID.test(profileId)) throw codeErr('RATE_LIMIT_PROFILE_REQUIRED');
  async function read() {
    let result;
    try { result = await withTimeout(Promise.resolve().then(() => request(METHOD, undefined)), timeoutMs); }
    catch (e) { return { ok: false, code: e && e.code === 'RATE_LIMIT_TIMEOUT' ? 'RATE_LIMIT_TIMEOUT' : 'RATE_LIMIT_REQUEST_FAILED' }; }
    const n = normalizeRateLimits(result);
    if (!n.ok) return n;
    return { ...n, profileId, observedAt: clock() };
  }
  read.profileId = profileId;
  return read;
}

// Opt-in stdio transport. The optional latest-turn read requests no conversation items.
// channelFactory() -> { setHandlers({onMessage,onClose}), send(obj), close() } (same shape as app-server.cjs).
// Without channelFactory, pass codexPath (absolute) + codexHome (the DEDICATED profile home).
//
// Read-only task facts (allowTaskFacts: true) additionally permit exactly these fixed-shape reads and nothing else:
//   account/read      -> {refreshToken:false}
//   thread/read       -> {threadId, includeTurns:false}
//   thread/list       -> {archived:<bool>, currentAccountOnly:true, includedThreadIds:[threadId], limit:1}
//   thread/turns/list -> {threadId, limit:1, sortDirection:'desc', itemsView:'notLoaded'}   (also via allowLatestTurn)
// Callers pass only {threadId} (and {archived} for thread/list); every other parameter is fixed here.
const validThreadId = (t) => typeof t === 'string' && t.trim() !== '' && t.length <= 256;
const FACT_ARGS = {
  'account/read': () => ({ refreshToken: false }),
  'thread/read': (p) => (validThreadId(p?.threadId) ? { threadId: p.threadId, includeTurns: false } : null),
  'thread/list': (p) => (validThreadId(p?.threadId) && typeof p.archived === 'boolean'
    ? { archived: p.archived, currentAccountOnly: true, includedThreadIds: [p.threadId], limit: 1 } : null)
};
function appServerChannelFactory({ channelFactory, codexPath, codexHome, codexEnv, spawn }) {
  if (channelFactory) return channelFactory;
  if (typeof codexPath !== 'string' || !isAbsolute(codexPath) ||
      typeof codexHome !== 'string' || !isAbsolute(codexHome)) {
    throw codeErr('RATE_LIMIT_TRANSPORT_REQUIRED');
  }
  return () => require('./app-server.cjs').createStdioChannel({
    spawn: spawn || require('node:child_process').spawn,
    codexPath, codexHome, codexEnv, maxLineBytes: 1024 * 1024
  });
}

function createAppServerRequest(options = {}) {
  const channelFactory = appServerChannelFactory(options);
  const once = { ...options, channelFactory, lifetimeMs: options.timeoutMs ?? 15000, maxRequests: 1, maxMessages: 200 };
  return (method, params) => withAppServerSession(once, (request) => request(method, params));
}

// ---------------------------------------------------------------------------------------------------------------
// Explicitly owned, reusable READ-ONLY session for one diagnostic batch.
//
// Why: createAppServerRequest spawns a fresh app-server per call. A fresh process has no loaded threads, so
// thread/read reports `notLoaded` and account/read can be answered before auth is warmed. One initialized stdio
// session lets a batch (account/read, thread/read, thread/list, thread/turns/list, rate limits) share one process.
//
// Honest limits (do not over-read results):
//  * A session we spawn is a SEPARATE client from the Desktop app. It does not see the Desktop's in-memory loaded
//    threads, so `notLoaded` stays "unknown", never "idle". The only way to load a thread is thread/resume, which
//    attaches/mutates a live session and is deliberately NOT allowed here. turn/start and turn/steer are not allowed
//    either (turn/steer needs expectedTurnId and is not a new turn).
//  * stdio has no shared-server option. Reaching the Desktop's own server needs an explicitly configured
//    socket/websocket, which this module does not open.
//  * Independent clients race: any fact is a point-in-time observation that may be stale on the next tick. Callers
//    must treat facts as bounded validation (fresh, re-checked right before acting), not as a lock.
//  * Bounds: request count, message count, per-request timeout and total lifetime are all capped; reaching any
//    bound closes the session. After close() every request rejects RATE_LIMIT_CHANNEL_CLOSED.
//  * Server-initiated requests (approvals, elicitations) are always refused, never approved.
//
// Usage: prefer withAppServerSession(opts, async (request) => ...) which always closes. Or own it:
//   const s = createAppServerSession(opts); try { await s.request(...) } finally { s.close(); }
function resolveAllowedArgs(method, params, { allowLatestTurn, allowTaskFacts }) {
  if (method === METHOD) return { ok: true, args: undefined };
  if (method === TURNS_METHOD && (allowLatestTurn || allowTaskFacts)) {
    return validThreadId(params?.threadId)
      ? { ok: true, args: { threadId: params.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' } } : { ok: false };
  }
  if (allowTaskFacts && Object.prototype.hasOwnProperty.call(FACT_ARGS, method)) {
    const args = FACT_ARGS[method](params);
    return args === null ? { ok: false } : { ok: true, args };
  }
  return { ok: false };
}

function createAppServerSession({ channelFactory, codexPath, codexHome, codexEnv, spawn, timeoutMs = 15000, lifetimeMs = 60000,
  maxRequests = 64, maxMessages = 2000, clientInfo, allowLatestTurn = false, allowTaskFacts = false } = {}) {
  const factory = appServerChannelFactory({ channelFactory, codexPath, codexHome, codexEnv, spawn });
  const info = { name: 'abrosko_desktop_hub', title: 'Abrosko Desktop Hub', version: '1', ...(clientInfo || {}) };
  const policy = { allowLatestTurn, allowTaskFacts };
  let channel = null, ready = null, closed = false, nextId = 1, requests = 0, messages = 0, lifeTimer = null;
  const pending = new Map();

  function shutdown(err) {
    if (closed) return;
    closed = true;
    if (lifeTimer) clearTimeout(lifeTimer);
    const e = err || codeErr('RATE_LIMIT_CHANNEL_CLOSED');
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(e); }
    pending.clear();
    if (channel) { try { channel.close(); } catch { /* ignore */ } }
  }
  const rawSend = (msg) => { try { channel.send(msg); } catch { shutdown(codeErr('RATE_LIMIT_CHANNEL_CLOSED')); throw codeErr('RATE_LIMIT_CHANNEL_CLOSED'); } };
  function call(method, args) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(codeErr('RATE_LIMIT_CHANNEL_CLOSED'));
      const id = nextId++;
      // A timed-out request makes later responses ambiguous, so it ends the whole session.
      const timer = setTimeout(() => shutdown(codeErr('RATE_LIMIT_TIMEOUT')), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { rawSend({ method, id, params: args }); } catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  function start() {
    if (ready) return ready;
    try { channel = factory(); } catch { shutdown(codeErr('RATE_LIMIT_SPAWN_FAILED')); return (ready = Promise.reject(codeErr('RATE_LIMIT_SPAWN_FAILED'))); }
    lifeTimer = setTimeout(() => shutdown(codeErr('RATE_LIMIT_TIMEOUT')), lifetimeMs);
    if (lifeTimer.unref) lifeTimer.unref();
    channel.setHandlers({
      onClose: () => shutdown(codeErr('RATE_LIMIT_CHANNEL_CLOSED')),
      onMessage: (msg) => {
        if (closed || !isObj(msg)) return;
        if (++messages > maxMessages) return shutdown(codeErr('RATE_LIMIT_PROTOCOL'));
        if (typeof msg.method === 'string') {
          // Approvals / elicitations / anything server-initiated: refuse, never consent.
          if (msg.id !== undefined && msg.id !== null) { try { channel.send({ id: msg.id, error: { code: -32601, message: 'unsupported' } }); } catch { /* ignore */ } }
          return;
        }
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error !== undefined || !isObj(msg.result)) p.reject(codeErr('RATE_LIMIT_RPC_ERROR')); else p.resolve(msg.result);
      }
    });
    ready = (async () => {
      await call('initialize', { clientInfo: info });
      rawSend({ method: 'initialized', params: {} });
    })().catch((e) => { const c = e && typeof e.code === 'string' && e.code.startsWith('RATE_LIMIT_') ? e : codeErr('RATE_LIMIT_PROTOCOL'); shutdown(c); throw c; });
    return ready;
  }

  async function request(method, params) {
    if (closed) throw codeErr('RATE_LIMIT_CHANNEL_CLOSED');
    const r = resolveAllowedArgs(method, params, policy); // allowlist first: forbidden methods never spawn anything
    if (!r.ok) throw codeErr('RATE_LIMIT_METHOD_FORBIDDEN');
    if (++requests > maxRequests) throw codeErr('RATE_LIMIT_PROTOCOL');
    try { await start(); return await call(method, r.args); }
    catch (e) { throw e && typeof e.code === 'string' && e.code.startsWith('RATE_LIMIT_') ? e : codeErr('RATE_LIMIT_PROTOCOL'); }
  }
  return { request, close: () => shutdown(), get closed() { return closed; } };
}

// Deterministic closure: the session is always closed when fn settles, however it settles.
async function withAppServerSession(opts, fn) {
  const session = createAppServerSession(opts);
  try { return await fn(session.request, session); }
  finally { session.close(); }
}

module.exports = { createRateLimitProbe, createAppServerRequest, createAppServerSession, withAppServerSession, normalizeRateLimits, METHOD, LIMIT_ID, SLOTS };
