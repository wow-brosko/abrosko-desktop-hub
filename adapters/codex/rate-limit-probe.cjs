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
function createAppServerRequest({ channelFactory, codexPath, codexHome, codexEnv, spawn, timeoutMs = 15000, clientInfo, allowLatestTurn = false, allowTaskFacts = false } = {}) {
  let factory = channelFactory;
  if (!factory) {
    if (typeof codexPath !== 'string' || !isAbsolute(codexPath) || typeof codexHome !== 'string' || !isAbsolute(codexHome)) {
      throw codeErr('RATE_LIMIT_TRANSPORT_REQUIRED');
    }
    factory = () => require('./app-server.cjs').createStdioChannel({ spawn: spawn || require('node:child_process').spawn, codexPath, codexHome, codexEnv, maxLineBytes: 1024 * 1024 });
  }
  const info = { name: 'abrosko_desktop_hub', title: 'Abrosko Desktop Hub', version: '1', ...(clientInfo || {}) };
  return function request(method, params) {
    return new Promise((resolve, reject) => {
      const turnsOk = method === TURNS_METHOD && (allowLatestTurn || allowTaskFacts);
      const factOk = allowTaskFacts && Object.prototype.hasOwnProperty.call(FACT_ARGS, method);
      if (method !== METHOD && !turnsOk && !factOk) return reject(codeErr('RATE_LIMIT_METHOD_FORBIDDEN'));
      if (turnsOk && !validThreadId(params?.threadId)) return reject(codeErr('RATE_LIMIT_METHOD_FORBIDDEN'));
      let args;
      if (turnsOk) args = { threadId: params.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' };
      else if (factOk) {
        args = FACT_ARGS[method](params);
        if (args === null) return reject(codeErr('RATE_LIMIT_METHOD_FORBIDDEN'));
      }
      let channel;
      try { channel = factory(); } catch { return reject(codeErr('RATE_LIMIT_SPAWN_FAILED')); }
      let settled = false, nextId = 1, count = 0;
      const pending = new Map();
      const timer = setTimeout(() => done(codeErr('RATE_LIMIT_TIMEOUT')), timeoutMs);
      const done = (err, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        for (const p of pending.values()) p.reject(err || codeErr('RATE_LIMIT_CHANNEL_CLOSED'));
        pending.clear();
        try { channel.close(); } catch { /* ignore */ }
        if (err) reject(err); else resolve(value);
      };
      const send = msg => { try { channel.send(msg); } catch { done(codeErr('RATE_LIMIT_CHANNEL_CLOSED')); throw codeErr('RATE_LIMIT_CHANNEL_CLOSED'); } };
      const call = (m, p) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { resolve: res, reject: rej }); send({ method: m, id, params: p }); });
      channel.setHandlers({
        onClose: () => done(codeErr('RATE_LIMIT_CHANNEL_CLOSED')),
        onMessage: msg => {
          if (settled || !isObj(msg) || ++count > 200) { if (count > 200) done(codeErr('RATE_LIMIT_PROTOCOL')); return; }
          if (typeof msg.method === 'string') {
            // Server-initiated requests (approvals, elicitations, ...) are never answered with consent.
            if (msg.id !== undefined && msg.id !== null) { try { channel.send({ id: msg.id, error: { code: -32601, message: 'unsupported' } }); } catch { /* ignore */ } }
            return;
          }
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.error !== undefined || !isObj(msg.result)) p.reject(codeErr('RATE_LIMIT_RPC_ERROR')); else p.resolve(msg.result);
        }
      });
      (async () => {
        await call('initialize', { clientInfo: info });
        send({ method: 'initialized', params: {} });
        done(null, await call(method, args));
      })().catch(e => done(e && typeof e.code === 'string' && e.code.startsWith('RATE_LIMIT_') ? e : codeErr('RATE_LIMIT_PROTOCOL')));
    });
  };
}

module.exports = { createRateLimitProbe, createAppServerRequest, normalizeRateLimits, METHOD, LIMIT_ID, SLOTS };
