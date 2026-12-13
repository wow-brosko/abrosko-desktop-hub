'use strict';
// Minimal two-way Telegram <-> one explicit Codex thread poll dispatcher.
//
// Safety model (fail closed):
//  - Explicit opt-in: a bridge only runs against a state file that is already enrolled, or when enroll=true
//    on a pristine install. Enrollment writes a separate fence file (<file>.enrolled). If the SQLite state is
//    lost/replaced while the fence exists (or the fence is lost while state exists) construction throws, so a
//    lost state can never cause old updates to be replayed.
//  - Enrollment is "start from now": getUpdates offset -1 sets a watermark; everything older is discarded.
//  - Only exact numeric private chat + exact numeric non-bot from-user, plain text, no /commands, <= MAX_IN.
//  - One SQLite store; offset + inbox rows commit in one transaction. Every message is durably claimed
//    ('running') before runTurn and every outbound message is durably claimed ('sending') before sendMessage.
//  - Restart holds all previously buffered work and never retries ambiguous work.
//  - Output is redacted with the existing mirror redaction and bounded; nothing is logged.
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { redactMirrorText } = require('../../adapters/codex/mirror-redaction.cjs');

const API_HOST = 'https://api.telegram.org';
const MAX_IN = 4000;
const MAX_OUT = 4000; // Telegram hard limit is 4096
const MAX_POLL_SECONDS = 30;
const MAX_BODY = 1024 * 1024;
const BATCH = 20;
const SEND_TIMEOUT_MS = 15000;
const MAX_MESSAGE_AGE_SECONDS = 300;

function fail(code, definite) {
  const e = new Error(code);
  e.code = code;
  if (definite) e.definite = true;
  return e;
}
const isId = (n) => Number.isSafeInteger(n) && n !== 0;

// ---------- Bot API client ----------
function createBot({ token, fetch: fetchImpl } = {}) {
  if (typeof token !== 'string' || !/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) throw fail('bad_token');
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw fail('no_fetch');

  async function call(method, payload, timeoutMs) {
    let res;
    try {
      res = await f(`${API_HOST}/bot${token}/${method}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw fail('network'); // never propagate the cause: it may embed the token URL
    }
    if (!res || typeof res.status !== 'number') throw fail('bad_response');
    if (res.status >= 300) throw fail(res.status < 500 && res.status >= 400 ? 'http_4xx' : 'http_error', res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408);
    const len = Number(res.headers && res.headers.get && res.headers.get('content-length'));
    if (Number.isFinite(len) && len > MAX_BODY) throw fail('too_large');
    let text;
    try { text = await readCapped(res); } catch (e) { throw e.code ? e : fail('network'); }
    let json;
    try { json = JSON.parse(text); } catch { throw fail('bad_json'); }
    if (!json || json.ok !== true) throw fail('api_error');
    return json.result;
  }

  return {
    async getUpdates({ offset, limit = BATCH, timeout = 0 } = {}) {
      const t = Math.max(0, Math.min(MAX_POLL_SECONDS, Math.trunc(Number(timeout) || 0)));
      const l = Math.max(1, Math.min(100, Math.trunc(Number(limit) || BATCH)));
      if (!Number.isSafeInteger(offset)) throw fail('bad_offset');
      const r = await call('getUpdates', { offset, limit: l, timeout: t, allowed_updates: ['message'] }, (t + 10) * 1000);
      if (!Array.isArray(r) || r.length > l) throw fail('bad_result');
      return r;
    },
    async sendMessage({ chat_id, text }) {
      if (!isId(chat_id) || typeof text !== 'string' || !text || text.length > 4096) throw fail('bad_send');
      const r = await call('sendMessage', { chat_id, text }, SEND_TIMEOUT_MS);
      if (!r || !Number.isSafeInteger(r.message_id) || r.message_id < 1) throw fail('bad_result');
      return { message_id: r.message_id };
    }
  };
}

async function readCapped(res) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_BODY) { try { await reader.cancel(); } catch {} throw fail('too_large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const t = await res.text();
  if (t.length > MAX_BODY) throw fail('too_large');
  return t;
}

// ---------- Bridge ----------
function createBridge({ file, bot, codex, route, enroll = false, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file) throw fail('bad_file');
  if (!bot || typeof bot.getUpdates !== 'function' || typeof bot.sendMessage !== 'function') throw fail('bad_bot');
  if (!codex || typeof codex.runTurn !== 'function') throw fail('bad_codex');
  if (!route || !isId(route.chatId) || !isId(route.userId) || route.chatId <= 0 || route.userId <= 0
    || typeof route.threadId !== 'string' || !route.threadId.trim()) throw fail('bad_route');
  const { chatId, userId, threadId } = route;
  const fence = `${file}.enrolled`;
  const dbExists = fs.existsSync(file);
  const fenceExists = fs.existsSync(fence);

  if (enroll) {
    if (fenceExists || dbExists) throw fail('already_enrolled_or_state_lost');
  } else {
    if (!dbExists) throw fail(fenceExists ? 'state_lost' : 'enrollment_required');
    if (!fenceExists) throw fail('fence_missing');
  }

  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=2000');
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(update_id INTEGER PRIMARY KEY, text TEXT NOT NULL, state TEXT NOT NULL, turn_id TEXT);
    CREATE TABLE IF NOT EXISTS outbox(update_id INTEGER PRIMARY KEY, text TEXT NOT NULL, state TEXT NOT NULL);`);
  const getMeta = (k) => { const r = db.prepare('SELECT v FROM meta WHERE k=?').get(k); return r ? r.v : null; };
  const setMeta = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
  const txn = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  };

  let enrolled = getMeta('enrolled') === '1';
  const routeKey = JSON.stringify([chatId, userId, threadId, route.botId ?? null]);
  try {
    if (enrolled) {
      if (enroll) throw fail('already_enrolled_or_state_lost');
      if (!fenceExists) throw fail('fence_missing');
      if (getMeta('route') !== routeKey) throw fail('route_mismatch');
      // Restart recovery: never retry anything that may have started.
      txn(() => {
        db.exec("UPDATE inbox SET state='ambiguous' WHERE state IN ('queued','running')");
        db.exec("UPDATE outbox SET state='ambiguous' WHERE state='sending'");
        db.exec("UPDATE outbox SET state='held' WHERE state='pending'");
      });
    } else if (!enroll) {
      throw fail('enrollment_required');
    }
  } catch (e) { db.close(); throw e; }

  let chain = Promise.resolve();
  let closed = false;

  async function doEnroll() {
    const upd = await bot.getUpdates({ offset: -1, limit: 1, timeout: 0 });
    let mark = 0;
    for (const u of Array.isArray(upd) ? upd : []) if (validUpdateId(u?.update_id) && u.update_id + 1 > mark) mark = u.update_id + 1;
    fs.writeFileSync(fence, 'enrolled\n', { flag: 'wx' }); // fence first: a crash after this fails closed
    txn(() => { setMeta('offset', mark); setMeta('route', routeKey); setMeta('enrolled', 1); });
    enrolled = true;
  }

  function accept(u) {
    if (!u || !validUpdateId(u.update_id)) return null;
    const m = u.message;
    if (!m || typeof m !== 'object' || typeof m.text !== 'string') return null;
    if (!m.chat || m.chat.type !== 'private' || m.chat.id !== chatId) return null;
    if (!m.from || m.from.id !== userId || m.from.is_bot !== false) return null;
    const age = Math.floor(now() / 1000) - m.date;
    if (!Number.isSafeInteger(m.date) || age < -30 || age > MAX_MESSAGE_AGE_SECONDS) return null;
    if (!m.text.trim() || m.text.length > MAX_IN || m.text.trimStart().startsWith('/')) return null;
    return m.text;
  }

  function validUpdateId(id) { return Number.isSafeInteger(id) && id >= 0 && id < Number.MAX_SAFE_INTEGER; }

  async function poll() {
    const saved = getMeta('offset');
    const offset = Number(saved);
    if (saved === null || !validUpdateId(offset)) throw fail('offset_invalid');
    const upd = await bot.getUpdates({ offset, limit: BATCH, timeout: 0 });
    if (!Array.isArray(upd)) return;
    let next = offset;
    const rows = [];
    for (const u of upd) {
      if (!u || !validUpdateId(u.update_id) || u.update_id < offset) continue; // never replay old
      if (u.update_id + 1 > next) next = u.update_id + 1;
      const text = accept(u);
      if (text !== null) rows.push([u.update_id, text]);
    }
    if (next === offset) return;
    txn(() => {
      const ins = db.prepare("INSERT OR IGNORE INTO inbox(update_id,text,state) VALUES(?,?,'queued')");
      for (const [id, text] of rows) ins.run(id, text);
      setMeta('offset', next);
    });
  }

  async function sendPending() {
    for (;;) {
      const row = db.prepare("SELECT update_id,text FROM outbox WHERE state='pending' ORDER BY update_id LIMIT 1").get();
      if (!row) return;
      if (!db.prepare("UPDATE outbox SET state='sending' WHERE update_id=? AND state='pending'").run(row.update_id).changes) continue;
      let state = 'sent';
      try {
        const reply = await bot.sendMessage({ chat_id: chatId, text: row.text });
        if (!Number.isSafeInteger(reply?.message_id) || reply.message_id < 1) state = 'ambiguous';
      }
      catch (e) { state = e && e.definite ? 'failed' : 'ambiguous'; }
      db.prepare("UPDATE outbox SET state=? WHERE update_id=? AND state='sending'").run(state, row.update_id);
    }
  }

  async function runQueued() {
    for (;;) {
      const row = db.prepare("SELECT update_id,text FROM inbox WHERE state='queued' ORDER BY update_id LIMIT 1").get();
      if (!row) return;
      if (!db.prepare("UPDATE inbox SET state='running' WHERE update_id=? AND state='queued'").run(row.update_id).changes) continue;
      let out = null, turnId = null, state = 'done';
      try {
        const r = await codex.runTurn({ threadId, text: row.text });
        if (r && typeof r.turnId === 'string') turnId = r.turnId.slice(0, 200);
        out = r && typeof r.text === 'string' ? redactMirrorText(r.text, MAX_OUT) : { ok: false };
      } catch (error) {
        state = error?.phase === 'before_start' ? 'turn_error' : 'ambiguous';
      }
      if (state === 'done' && !out.ok) state = 'withheld';
      txn(() => {
        const updated = db.prepare("UPDATE inbox SET state=?, turn_id=? WHERE update_id=? AND state='running'").run(state, turnId, row.update_id);
        if (updated.changes && state === 'done') db.prepare("INSERT INTO outbox(update_id,text,state) VALUES(?,?,'pending')").run(row.update_id, out.text);
      });
      await sendPending();
    }
  }

  function tick() {
    const run = chain.then(async () => {
      if (closed) throw fail('closed');
      if (!enrolled) { await doEnroll(); return; }
      await sendPending();
      await poll();
      await runQueued();
    });
    chain = run.catch(() => {});
    return run;
  }

  async function close() {
    if (closed) return;
    closed = true;
    await chain;
    db.close();
  }

  return { tick, close };
}

module.exports = { createBridge, createBot };
