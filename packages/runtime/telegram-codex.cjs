'use strict';
// Two-way Telegram delivery to explicitly bound Codex threads.
//
// Safety model (fail closed):
//  - Explicit opt-in: a bridge only runs against a state file that is already enrolled, or when enroll=true
//    on a pristine install. Enrollment writes a separate fence file (<file>.enrolled). If the SQLite state is
//    lost/replaced while the fence exists (or the fence is lost while state exists) construction throws, so a
//    lost state can never cause old updates to be replayed.
//  - Enrollment is "start from now": getUpdates offset -1 sets a watermark; everything older is discarded.
//  - Only exact private chat and non-bot user IDs, with bounded text and supported routing commands.
//  - One SQLite store; offset + inbox rows commit in one transaction. Every message is durably claimed
//    ('running') before runTurn and every outbound message is durably claimed ('sending') before sendMessage.
//  - Restart preserves confirmed unstarted work and never retries ambiguous work.
//  - Output is redacted with the existing mirror redaction and bounded; nothing is logged.
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { redactMirrorText } = require('../../adapters/codex/mirror-redaction.cjs');
const { parseCatalog, bindToEnrollment, routeGeneration, CATALOG_CODES } = require('./route-catalog.cjs');

const API_HOST = 'https://api.telegram.org';
const MAX_IN = 4000;
const MAX_OUT = 4000; // Telegram hard limit is 4096
const MAX_POLL_SECONDS = 30;
const MAX_BODY = 1024 * 1024;
const BATCH = 20;
const SEND_TIMEOUT_MS = 15000;
const MAX_ROUTES = 8;
const MAX_PARALLEL = 4; // upper bound of routes with a turn in flight at once
const DEFAULT_PARALLEL = 3;
const ROUTE_BATCH = 5; // turns per route per tick: a chatty route cannot hold a worker slot forever
const OUTBOX_MAX_AGE_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 30 * 1000;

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
// Two mutually exclusive route modes:
//  - `route`  : legacy single route (schema 1). State format and pin are unchanged, so already enrolled
//               databases keep working (only nullable columns are added).
//  - `routes` : opt-in multi private-chat format. It needs FRESH enrollment in its own state file; its pin
//               (bot id + the sorted set of chat/user/thread triples) can never equal a legacy pin, so a legacy
//               database is never silently adopted and a multi database is never opened by a different set.
// Both modes use one bot, one getUpdates offset, and per-route durable queues (inbox/outbox rows carry route_id).
function validRoute(r) {
  return !!r && isId(r.chatId) && isId(r.userId) && r.chatId > 0 && r.userId > 0
    && typeof r.threadId === 'string' && !!r.threadId.trim();
}

// Optional `catalog`: a function returning the raw route-catalog JSON object (or null when the file is absent).
// It is re-read every tick. It can only select threads for chat/user pairs that are already enrolled; once it
// has been used the bridge refuses to run without a valid, non-regressing catalog (see docs).
const COMMAND_ROUTE = /^\/(?:route|chat) ([a-z][a-z0-9_-]{0,31})$/;
const CLOCK_SKEW_SECONDS = 30;
const MAX_CHOICE_REPLY = 3500;

function createBridge({ file, bot, codex, route, routes: multiRoutes, botId = null, enroll = false, now = Date.now, concurrency = DEFAULT_PARALLEL, catalog: catalogSource, account = '' } = {}) {
  if (typeof file !== 'string' || !file) throw fail('bad_file');
  if (!bot || typeof bot.getUpdates !== 'function' || typeof bot.sendMessage !== 'function') throw fail('bad_bot');
  if (!codex || typeof codex.runTurn !== 'function') throw fail('bad_codex');
  let routes, routeKey;
  if (multiRoutes !== undefined) {
    if (route !== undefined || !Array.isArray(multiRoutes) || multiRoutes.length < 1 || multiRoutes.length > MAX_ROUTES
      || !multiRoutes.every(validRoute)) throw fail('bad_route');
    const sorted = multiRoutes.map((r) => ({ chatId: r.chatId, userId: r.userId, threadId: r.threadId }))
      .sort((a, b) => a.chatId - b.chatId || a.userId - b.userId || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
    // Cross-route isolation: one chat -> one route, one thread -> one route.
    if (new Set(sorted.map((r) => r.chatId)).size !== sorted.length
      || new Set(sorted.map((r) => r.threadId)).size !== sorted.length) throw fail('bad_route');
    routes = sorted.map((r, i) => ({ ...r, id: `r${i}` }));
    routeKey = JSON.stringify(['multi2', botId, routes.map((r) => [r.chatId, r.userId, r.threadId])]);
  } else {
    if (!validRoute(route)) throw fail('bad_route');
    routes = [{ chatId: route.chatId, userId: route.userId, threadId: route.threadId, id: 'r0' }];
    routeKey = JSON.stringify([route.chatId, route.userId, route.threadId, route.botId ?? null]);
  }
  const routeById = new Map(routes.map((r) => [r.id, r]));
  const routeByChat = new Map(routes.map((r) => [r.chatId, r]));
  const botKey = String(multiRoutes !== undefined ? (botId ?? '') : (route.botId ?? ''));
  const catalogPin = JSON.stringify(['catalog1', routeKey]);
  const parallel = Math.max(1, Math.min(MAX_PARALLEL, Math.trunc(Number(concurrency)) || 1));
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
    CREATE TABLE IF NOT EXISTS outbox(update_id INTEGER PRIMARY KEY, text TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS continuation_claims(
      key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, failed_turn TEXT NOT NULL, state TEXT NOT NULL,
      UNIQUE(thread_id, failed_turn));
    CREATE TABLE IF NOT EXISTS route_choice(chat_id INTEGER PRIMARY KEY, route_key TEXT NOT NULL, route_gen TEXT NOT NULL, update_id INTEGER NOT NULL);`);
  const getMeta = (k) => { const r = db.prepare('SELECT v FROM meta WHERE k=?').get(k); return r ? r.v : null; };
  const setMeta = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
  const txn = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  };

  // Additive, nullable columns only (idempotent; safe for databases enrolled by the single-route format).
  function ensureColumns() {
    txn(() => {
      const have = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
      const add = (t, col, def) => { if (!have(t).has(col)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${def}`); };
      add('inbox', 'route_id', 'TEXT'); add('inbox', 'queued_at', 'INTEGER'); add('inbox', 'started_at', 'INTEGER');
      add('outbox', 'route_id', 'TEXT'); add('outbox', 'created_at', 'INTEGER');
      add('outbox', 'telegram_message_id', 'INTEGER');
      // Frozen binding of accepted work (catalog mode). NULL = legacy row bound to the enrolled thread.
      for (const c of ['route_key TEXT', 'route_gen TEXT', 'thread_id TEXT', 'bot_key TEXT']) add('inbox', c.split(' ')[0], c.split(' ')[1]);
      for (const c of ['chat_id', 'user_id', 'catalog_rev']) add('inbox', c, 'INTEGER');
    });
  }

  let enrolled = getMeta('enrolled') === '1';
  try {
    if (enrolled) {
      if (enroll) throw fail('already_enrolled_or_state_lost');
      if (!fenceExists) throw fail('fence_missing');
      const catalogActive = getMeta('catalog_used') === '1';
      if (getMeta('route') !== (catalogActive ? catalogPin : routeKey)) throw fail('route_mismatch');
      if (catalogActive && typeof catalogSource !== 'function') throw fail('catalog_required');
      ensureColumns();
      // Restart recovery. Conservative: only work that is provably never started is kept.
      //  inbox  running                      -> ambiguous (may have started; never rerun)
      //  inbox  queued, stamped, route known -> stays queued with its ORIGINAL queued_at (claim to 'running' is
      //                                         the durable start marker, so 'queued' means never started);
      //                                         legacy/unstamped/foreign/clock-skewed -> ambiguous
      //  outbox sending                      -> ambiguous (send may have happened)
      //  outbox pending, stamped, fresh      -> stays pending (claimed before every send, so no side effect yet)
      //                                         legacy/unstamped/stale/foreign -> held
      const t = Number(now());
      txn(() => {
        db.exec("UPDATE inbox SET state='ambiguous' WHERE state='running'");
        const setIn = db.prepare("UPDATE inbox SET state=? WHERE update_id=? AND state='queued'");
        for (const r of db.prepare("SELECT update_id,route_id,queued_at,started_at FROM inbox WHERE state='queued'").all()) {
          let s = 'ambiguous';
          if (routeById.has(r.route_id) && Number.isSafeInteger(r.queued_at) && r.started_at === null) {
            const age = t - r.queued_at;
            if (age >= -CLOCK_SKEW_MS) s = null;
          }
          if (s) setIn.run(s, r.update_id);
        }
        db.exec("UPDATE outbox SET state='ambiguous' WHERE state='sending'");
        const setOut = db.prepare("UPDATE outbox SET state='held' WHERE update_id=? AND state='pending'");
        for (const r of db.prepare("SELECT update_id,route_id,created_at FROM outbox WHERE state='pending'").all()) {
          const age = t - r.created_at;
          const fresh = routeById.has(r.route_id) && Number.isSafeInteger(r.created_at)
            && age <= OUTBOX_MAX_AGE_MS && age >= -CLOCK_SKEW_MS;
          if (!fresh) setOut.run(r.update_id);
        }
      });
    } else if (!enroll) {
      throw fail('enrollment_required');
    } else {
      ensureColumns();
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

  // ---------- route catalog (optional) ----------
  // cat: snapshot for the current tick, or null when no catalog is in use. coveredChats only ever grows: a chat
  // that was once catalog-controlled never falls back to its enrolled thread.
  let cat = null;
  const coveredChats = new Set();
  try { for (const c of JSON.parse(getMeta('catalog_chats') || '[]')) if (isId(c)) coveredChats.add(c); } catch { /* none */ }
  const genOf = (cr) => routeGeneration({ botKey, account, route: cr });

  function loadCatalog() {
    const used = getMeta('catalog_used') === '1';
    if (typeof catalogSource !== 'function') { if (used) throw fail('catalog_required'); cat = null; return; }
    let raw;
    try { raw = catalogSource(); } catch (e) { throw fail(CATALOG_CODES.has(e?.code) ? e.code : 'catalog_invalid'); }
    if (raw === null || raw === undefined) { if (used) throw fail('catalog_missing'); cat = null; return; }
    const parsed = bindToEnrollment(parseCatalog(raw), routes);
    if (used) {
      const rev = Number(getMeta('catalog_rev'));
      if (!Number.isSafeInteger(rev) || parsed.revision < rev) throw fail('catalog_rollback');
      if (parsed.revision === rev && parsed.hash !== getMeta('catalog_hash')) throw fail('catalog_conflict');
    }
    const byKey = new Map(parsed.routes.map((x) => [x.key, x]));
    const byChat = new Map();
    for (const x of parsed.routes) { if (!byChat.has(x.chatId)) byChat.set(x.chatId, []); byChat.get(x.chatId).push(x); }
    if (!used || Number(getMeta('catalog_rev')) !== parsed.revision) {
      txn(() => {
        for (const c of byChat.keys()) coveredChats.add(c);
        // Older workers cannot interpret catalog bindings. Refuse them the same database instead of rerouting work.
        if (!used) setMeta('route', catalogPin);
        setMeta('catalog_used', 1); setMeta('catalog_rev', parsed.revision); setMeta('catalog_hash', parsed.hash);
        setMeta('catalog_chats', JSON.stringify([...coveredChats].sort((a, b) => a - b)));
      });
    }
    cat = { revision: parsed.revision, byKey, byChat };
  }

  // Active session of a chat. A stored choice is honoured only while it still names the same enabled binding
  // (same generation); otherwise the user must choose again. Auto-select only when there is no choice at all and
  // exactly one enabled route exists. Never guesses between several.
  function resolveRoute(chatId, updateId) {
    if (!cat) return null;
    const ch = db.prepare('SELECT route_key,route_gen FROM route_choice WHERE chat_id=?').get(chatId);
    if (ch) {
      const cr = cat.byKey.get(ch.route_key);
      return cr && cr.enabled && cr.chatId === chatId && genOf(cr) === ch.route_gen ? cr : null;
    }
    const enabled = (cat.byChat.get(chatId) || []).filter((x) => x.enabled);
    if (enabled.length !== 1) return null;
    setChoice(chatId, enabled[0], updateId);
    return enabled[0];
  }
  function setChoice(chatId, cr, updateId) {
    db.prepare(`INSERT INTO route_choice(chat_id,route_key,route_gen,update_id) VALUES(?,?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET route_key=excluded.route_key, route_gen=excluded.route_gen, update_id=excluded.update_id`)
      .run(chatId, cr.key, genOf(cr), updateId);
  }
  function listText(chatId, active) {
    const enabled = ((cat && cat.byChat.get(chatId)) || []).filter((x) => x.enabled);
    if (!enabled.length) return 'No sessions are available.';
    const lines = enabled.map((x) => `${active && active.key === x.key ? '* ' : '- '}${x.key}: ${x.label}`);
    const head = active ? 'Sessions (* active). Switch with /route <key>:' : 'Sessions. Choose one with /route <key>:';
    return [head, ...lines].join('\n').slice(0, MAX_CHOICE_REPLY);
  }

  function validUpdateId(id) { return Number.isSafeInteger(id) && id >= 0 && id < Number.MAX_SAFE_INTEGER; }

  // Returns { route, kind, ... } only for an exact private chat id + exact non-bot user id of ONE enrolled route.
  // kind: 'text' | 'list' | 'select'. The immutable enrollment alone decides who may speak.
  // A queued selection applies in update order even after downtime, so its following text keeps the intended thread.
  function classify(u) {
    if (!u || !validUpdateId(u.update_id)) return null;
    const m = u.message;
    if (!m || typeof m !== 'object' || typeof m.text !== 'string') return null;
    if (!m.chat || m.chat.type !== 'private') return null;
    const r = routeByChat.get(m.chat.id);
    if (!r) return null;
    if (!m.from || m.from.id !== r.userId || m.from.is_bot !== false) return null;
    if (!Number.isSafeInteger(m.date) || m.date <= 0) return null;
    const age = Math.floor(now() / 1000) - m.date;
    if (age < -CLOCK_SKEW_SECONDS) return null;
    const covered = coveredChats.has(r.chatId);
    if (!m.text.trim() || m.text.length > MAX_IN) return null;
    if (m.text.trimStart().startsWith('/')) {
      if (!covered) return null;
      if (m.text === '/routes' || m.text === '/chats') return { route: r, kind: 'list' };
      const c = COMMAND_ROUTE.exec(m.text);
      return c ? { route: r, kind: 'select', key: c[1] } : null;
    }
    return { route: r, kind: 'text', text: m.text, replyTo: m.reply_to_message?.message_id ?? null };
  }

  function recordReply(id, a, text, state, stamp) {
    db.prepare("INSERT OR IGNORE INTO inbox(update_id,text,state,route_id,queued_at) VALUES(?,?,?,?,?)")
      .run(id, a.kind === 'text' ? a.text : (a.kind === 'list' ? '/routes' : `/route ${a.key}`), state, a.route.id, stamp);
    db.prepare("INSERT OR IGNORE INTO outbox(update_id,text,state,route_id,created_at) VALUES(?,?,'pending',?,?)")
      .run(id, text, a.route.id, stamp);
  }

  function replyRoute(a) {
    if (!Number.isSafeInteger(a.replyTo) || a.replyTo <= 0) return null;
    const binding = db.prepare(`SELECT i.route_key,i.route_gen FROM outbox o JOIN inbox i ON i.update_id=o.update_id
      WHERE o.route_id=? AND o.telegram_message_id=? AND o.state='sent'`).get(a.route.id, a.replyTo);
    if (!binding || !binding.route_gen) return null;
    const route = cat?.byKey.get(binding.route_key);
    return route?.enabled && route.chatId === a.route.chatId && genOf(route) === binding.route_gen ? route : null;
  }

  // One update, inside the poll transaction, in ascending update_id order.
  function apply(id, a, stamp) {
    const chatId = a.route.chatId;
    if (!coveredChats.has(chatId)) { // legacy chat: unchanged behaviour
      db.prepare("INSERT OR IGNORE INTO inbox(update_id,text,state,route_id,queued_at) VALUES(?,?,'queued',?,?)")
        .run(id, a.text, a.route.id, stamp);
      return;
    }
    if (a.kind === 'list') {
      const active = resolveRoute(chatId, id);
      recordReply(id, a, listText(chatId, active), 'command', stamp);
    } else if (a.kind === 'select') {
      const cr = cat && cat.byKey.get(a.key);
      if (cr && cr.enabled && cr.chatId === chatId) {
        setChoice(chatId, cr, id);
        recordReply(id, a, `Active session: ${cr.label}`, 'command', stamp);
      } else {
        recordReply(id, a, 'Unknown or unavailable session. Send /routes.', 'command', stamp);
      }
    } else {
      const cr = a.replyTo === null ? resolveRoute(chatId, id) : replyRoute(a);
      if (!cr) {
        const warning = a.replyTo === null ? 'No active session. Send /routes, then /route <key>.'
          : 'This reply has no current session binding. Send a new message or choose a session with /routes.';
        recordReply(id, a, warning, 'unrouted', stamp);
        return;
      }
      // Binding is frozen with the work: thread, chat, user, bot/account generation and catalog revision.
      db.prepare(`INSERT OR IGNORE INTO inbox(update_id,text,state,route_id,queued_at,route_key,route_gen,thread_id,chat_id,user_id,bot_key,catalog_rev)
        VALUES(?,?,'queued',?,?,?,?,?,?,?,?,?)`)
        .run(id, a.text, a.route.id, stamp, cr.key, genOf(cr), cr.threadId, cr.chatId, cr.userId, botKey, cat.revision);
    }
  }

  async function poll() {
    const saved = getMeta('offset');
    const offset = Number(saved);
    if (saved === null || !validUpdateId(offset)) throw fail('offset_invalid');
    const upd = await bot.getUpdates({ offset, limit: BATCH, timeout: 0 });
    if (!Array.isArray(upd)) return;
    let next = offset;
    const items = [];
    const seen = new Set();
    for (const u of upd) {
      if (!u || !validUpdateId(u.update_id) || u.update_id < offset) continue; // never replay old
      if (u.update_id + 1 > next) next = u.update_id + 1;
      if (seen.has(u.update_id)) continue;
      seen.add(u.update_id);
      const a = classify(u);
      if (a !== null) items.push([u.update_id, a]);
    }
    if (next === offset) return;
    items.sort((x, y) => x[0] - y[0]); // stable ascending order: a selection applies to later messages only
    const stamp = Number(now());
    txn(() => {
      // Offset, rows, selection changes and replies commit together; queued_at is stamped once and never rewritten.
      for (const [id, a] of items) apply(id, a, stamp);
      setMeta('offset', next);
    });
  }

  // Per-route: outbound chat id always comes from the row's own route, never from another route.
  async function sendPending(r) {
    for (;;) {
      const row = db.prepare("SELECT update_id,text,created_at FROM outbox WHERE state='pending' AND route_id=? ORDER BY update_id LIMIT 1").get(r.id);
      if (!row) return;
      if (Number(now()) - row.created_at > OUTBOX_MAX_AGE_MS) {
        db.prepare("UPDATE outbox SET state='held' WHERE update_id=? AND state='pending'").run(row.update_id);
        continue;
      }
      if (!db.prepare("UPDATE outbox SET state='sending' WHERE update_id=? AND state='pending'").run(row.update_id).changes) continue;
      let state = 'sent';
      let messageId = null;
      try {
        const reply = await bot.sendMessage({ chat_id: r.chatId, text: row.text });
        if (Number.isSafeInteger(reply?.message_id) && reply.message_id > 0) messageId = reply.message_id;
        else state = 'ambiguous';
      }
      catch (e) { state = e && e.definite ? 'failed' : 'ambiguous'; }
      db.prepare("UPDATE outbox SET state=?, telegram_message_id=? WHERE update_id=? AND state='sending'")
        .run(state, messageId, row.update_id);
    }
  }

  // Serial inside one route (preserves its order and one-turn-at-a-time per thread); bounded per tick so one
  // chatty route yields its slot to the others.
  async function runQueued({ route: r, threadId: targetThread }) {
    for (let n = 0; n < ROUTE_BATCH; n++) {
      if (cat) loadCatalog();
      const row = db.prepare(`SELECT update_id,text,route_key,route_gen,thread_id,chat_id FROM inbox
        WHERE state='queued' AND route_id=? AND COALESCE(thread_id,?)=? ORDER BY update_id LIMIT 1`).get(r.id, r.threadId, targetThread);
      if (!row) return;
      let threadId = r.threadId;
      if (row.route_gen != null) {
        // Work frozen to a catalog binding runs only while that exact binding is still current and enabled.
        // Otherwise it is held explicitly (never retargeted to another thread, chat or account).
        const cr = cat && cat.byKey.get(row.route_key);
        const same = !!cr && cr.enabled && cr.chatId === r.chatId && cr.userId === r.userId && row.chat_id === r.chatId
          && cr.threadId === row.thread_id && genOf(cr) === row.route_gen;
        if (!same) { db.prepare("UPDATE inbox SET state='held_route' WHERE update_id=? AND state='queued'").run(row.update_id); continue; }
        threadId = row.thread_id;
      }
      if (!db.prepare("UPDATE inbox SET state='running', started_at=? WHERE update_id=? AND state='queued'").run(Number(now()), row.update_id).changes) continue;
      let out = null, turnId = null, state = 'done';
      try {
        const res = await codex.runTurn({ threadId, text: row.text });
        if (res && typeof res.turnId === 'string') turnId = res.turnId.slice(0, 200);
        out = res && typeof res.text === 'string' ? redactMirrorText(res.text, MAX_OUT) : { ok: false };
      } catch (error) {
        state = error?.phase === 'before_start' ? 'turn_error' : 'ambiguous';
      }
      if (state === 'done' && !out.ok) state = 'withheld';
      txn(() => {
        const updated = db.prepare("UPDATE inbox SET state=?, turn_id=? WHERE update_id=? AND state='running'").run(state, turnId, row.update_id);
        if (updated.changes && state === 'done') {
          db.prepare("INSERT INTO outbox(update_id,text,state,route_id,created_at) VALUES(?,?,'pending',?,?)").run(row.update_id, out.text, r.id, Number(now()));
        }
      });
      await sendPending(r);
    }
  }

  // Schedule threads separately even if several were selected in the same private chat.
  function queuedThreads() {
    const lanes = db.prepare(`SELECT route_id,thread_id FROM inbox WHERE state='queued'
      GROUP BY route_id,thread_id ORDER BY MIN(update_id)`).all();
    const unique = new Map();
    for (const lane of lanes) {
      const route = routeById.get(lane.route_id);
      if (!route) continue;
      const threadId = lane.thread_id ?? route.threadId;
      unique.set(`${route.id}:${threadId}`, { route, threadId });
    }
    return [...unique.values()];
  }

  // Bound simultaneous work and rotate the starting point across ticks.
  let rotate = 0;
  async function forEachRoute(list, fn) {
    const order = list.map((_, i) => list[(i + rotate) % list.length]);
    let next = 0;
    let firstError = null;
    const worker = async () => {
      while (next < order.length) {
        const r = order[next++];
        try { await fn(r); } catch (e) { if (!firstError) firstError = e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, order.length) }, worker));
    if (firstError) throw firstError;
  }

  function serialize(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  function tick() {
    return serialize(async () => {
      if (closed) throw fail('closed');
      if (!enrolled) { await doEnroll(); return; }
      loadCatalog(); // fail closed: an invalid/removed/rolled-back catalog stops the whole cycle
      await forEachRoute(routes, sendPending);
      await poll();
      await forEachRoute(routes, sendPending); // routing acknowledgements use the same outbox
      await forEachRoute(queuedThreads(), runQueued);
      rotate++;
    });
  }

  function continuationRoutes() {
    if (closed || !enrolled) throw fail('closed');
    loadCatalog();
    const catalogRoutes = cat ? [...cat.byKey.values()] : [];
    const legacy = routes.filter((r) => !coveredChats.has(r.chatId))
      .map((r) => ({ ...r, key: 'tg' + r.chatId, enabled: true }));
    if (legacy.some((r) => cat?.byKey.has(r.key))) throw fail('catalog_ambiguous');
    return [...catalogRoutes, ...legacy].map((r) => ({
      key: r.key, chatId: r.chatId, threadId: r.threadId, enabled: r.enabled, binding: genOf(r)
    }));
  }

  const refusal = () => Object.assign(fail('continuation_refused'), { notSent: true });
  const conflict = () => Object.assign(fail('continuation_conflict'), { notSent: true, conflict: true });

  function enqueueContinuation({ key, routeKey, threadId, expectedTurnId, account, text, binding, checkSettings }) {
    return serialize(async () => {
      function permitted() {
        try {
          if (checkSettings() !== true || !continuationRoutes().some((r) => r.key === routeKey &&
            r.threadId === threadId && r.enabled && r.binding === binding)) return false;
          const legacy = routes.find((r) => r.threadId === threadId);
          const pending = db.prepare(`SELECT 1 FROM inbox WHERE state IN ('queued','running')
            AND (thread_id=? OR (thread_id IS NULL AND route_id=?)) LIMIT 1`).get(threadId, legacy?.id ?? null);
          return !pending;
        } catch { return false; }
      }
      if (!permitted()) throw refusal();
      try { await poll(); } catch { throw refusal(); }
      if (!permitted()) throw refusal();
      const claim = db.prepare(`INSERT OR IGNORE INTO continuation_claims(key,thread_id,failed_turn,state)
        VALUES(?,?,?,'claimed')`).run(key, threadId, expectedTurnId);
      if (!claim.changes) {
        const previous = db.prepare('SELECT state FROM continuation_claims WHERE thread_id=? AND failed_turn=?').get(threadId, expectedTurnId);
        if (previous?.state === 'completed') return;
        if (previous?.state === 'conflict') throw conflict();
        throw fail('continuation_uncertain');
      }
      try {
        await codex.runTurn({ threadId, text, continuation: { expectedTurnId, account, permitted } });
        db.prepare("UPDATE continuation_claims SET state='completed' WHERE key=?").run(key);
      } catch (e) {
        if (e?.phase === 'before_start' && e.code === 'codex_continuation_conflict') {
          db.prepare("UPDATE continuation_claims SET state='conflict' WHERE key=?").run(key);
          throw conflict();
        }
        if (e?.phase === 'before_start') {
          db.prepare("DELETE FROM continuation_claims WHERE key=? AND state='claimed'").run(key);
          throw refusal();
        }
        // A crash or error after turn/start may have executed the command. Keep the claim across quota episodes.
        throw fail('continuation_uncertain');
      }
    });
  }
  enqueueContinuation.durableIdempotent = true;

  async function close() {
    if (closed) return;
    closed = true;
    await chain;
    db.close();
  }

  return { tick, close, continuationRoutes, enqueueContinuation };
}

module.exports = { createBridge, createBot };
