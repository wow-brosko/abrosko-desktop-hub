'use strict';
// Deterministic restart/takeover lifecycle checks for the Telegram<->Codex bridge.
// Real SQLite in a temp root; synthetic Telegram bot and Codex; no network, processes or env access.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createBridge } = require('./telegram-codex.cjs');

const NOW = 1_700_000_000_000;
const route = { chatId: 111, userId: 222, threadId: 'synthetic-thread' };

function tempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bridge-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state.sqlite');
}

function msg(id, text, { dateOffset = 0, chat = route.chatId, from = route.userId } = {}) {
  return {
    update_id: id,
    message: {
      text, date: Math.floor(NOW / 1000) + dateOffset,
      chat: { id: chat, type: 'private' }, from: { id: from, is_bot: false }
    }
  };
}

function syntheticBot(updates = []) {
  const bot = {
    updates, sent: [], offsets: [], holdSend: null,
    async getUpdates({ offset }) {
      bot.offsets.push(offset);
      return offset === -1 ? [] : bot.updates.filter(u => bot.ignoreOffset || u.update_id >= offset);
    },
    async sendMessage({ chat_id, text }) {
      bot.sent.push({ chat_id, text });
      if (bot.holdSend) await bot.holdSend;
      return { message_id: bot.sent.length };
    }
  };
  return bot;
}

function syntheticCodex(reply = 'synthetic reply') {
  const codex = {
    turns: [], hold: null,
    async runTurn(p) {
      codex.turns.push(p.text);
      if (codex.hold) await codex.hold;
      return { turnId: `turn-${codex.turns.length}`, text: reply };
    }
  };
  return codex;
}

async function enrolled(file, bot, codex) {
  const b = createBridge({ file, bot, codex, route, enroll: true, now: () => NOW });
  await b.tick();
  await b.close();
}

const open = (file, bot, codex) => createBridge({ file, bot, codex, route, now: () => NOW });

function rows(file, table) {
  const db = new DatabaseSync(file);
  try { return db.prepare(`SELECT update_id, state FROM ${table} ORDER BY update_id`).all().map(r => ({ ...r })); }
  finally { db.close(); }
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('restart holds buffered replies and already accepted turns without sending or running them', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());

  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO inbox(update_id,text,state) VALUES (7,'queued work','queued'),(8,'running work','running'),(9,'finished','done');
    INSERT INTO outbox(update_id,text,state) VALUES (4,'buffered reply','pending'),(5,'mid send','sending'),(6,'delivered','sent')`);
  db.close();

  const bot = syntheticBot();
  const codex = syntheticCodex();
  const b = open(file, bot, codex);
  await b.tick();
  await b.tick();
  await b.close();

  assert.deepEqual(codex.turns, []);
  assert.deepEqual(bot.sent, []);
  assert.deepEqual(rows(file, 'inbox'), [
    { update_id: 7, state: 'ambiguous' }, { update_id: 8, state: 'ambiguous' }, { update_id: 9, state: 'done' }
  ]);
  assert.deepEqual(rows(file, 'outbox'), [
    { update_id: 4, state: 'held' }, { update_id: 5, state: 'ambiguous' }, { update_id: 6, state: 'sent' }
  ]);
});

const R1 = { chatId: 111, userId: 111, threadId: 'thread-a' };
const R2 = { chatId: 222, userId: 222, threadId: 'thread-b' };
const multi = (file, bot, codex, extra = {}) => createBridge({ file, bot, codex, routes: [R2, R1], botId: '42', now: () => NOW, ...extra });
const mmsg = (id, text, chat) => msg(id, text, { chat, from: chat });

async function multiEnrolled(file) {
  const b = multi(file, syntheticBot(), syntheticCodex(), { enroll: true });
  await b.tick();
  await b.close();
}

function raw(file, sql) {
  const db = new DatabaseSync(file);
  try { return db.prepare(sql).all().map(r => ({ ...r })); } finally { db.close(); }
}

test('multi-route: one poll, per-route threads, replies to source chat, cross-route isolation, no duplicates on restart', async t => {
  const file = tempState(t);
  await multiEnrolled(file);
  const bot = syntheticBot([mmsg(1, 'a1', 111), mmsg(2, 'b1', 222), mmsg(3, 'x', 333), msg(4, 'wrong user', { chat: 222, from: 111 })]);
  const seen = [];
  const codex = { async runTurn(p) { seen.push([p.threadId, p.text]); return { turnId: 't', text: `re:${p.threadId}:${p.text}` }; } };
  const b = multi(file, bot, codex);
  await b.tick();
  await b.close();
  assert.deepEqual(bot.offsets, [0]); // one poll from a fresh enrollment without prior updates
  assert.deepEqual(seen.sort(), [['thread-a', 'a1'], ['thread-b', 'b1']]);
  assert.deepEqual(bot.sent.sort((x, y) => x.chat_id - y.chat_id), [
    { chat_id: 111, text: 're:thread-a:a1' }, { chat_id: 222, text: 're:thread-b:b1' }
  ]);
  bot.ignoreOffset = true; // Telegram redelivers: persisted offset must still prevent duplicates
  const again = multi(file, bot, codex);
  await again.tick();
  await again.close();
  assert.equal(seen.length, 2);
  assert.equal(bot.sent.length, 2);
  assert.equal(bot.offsets.at(-1), 5);
});

test('multi-route: pin is exact; legacy single-route and different route sets cannot open it, and vice versa', async t => {
  const file = tempState(t);
  await multiEnrolled(file);
  const code = (c) => (e) => e.code === c;
  const mk = (o) => () => createBridge({ file, bot: syntheticBot(), codex: syntheticCodex(), now: () => NOW, ...o });
  assert.throws(mk({ route: R1 }), code('route_mismatch'));
  assert.throws(mk({ routes: [R1], botId: '42' }), code('route_mismatch'));
  assert.throws(mk({ routes: [R1, R2], botId: '43' }), code('route_mismatch'));
  assert.throws(mk({ routes: [R1, { ...R2, userId: 999 }], botId: '42' }), code('route_mismatch'));
  assert.throws(mk({ routes: [R1, { ...R2, chatId: 111 }], botId: '42' }), code('bad_route'));
  assert.throws(mk({ routes: [R1, { ...R2, threadId: 'thread-a' }], botId: '42' }), code('bad_route'));
  assert.throws(mk({ route: R1, routes: [R1] }), code('bad_route'));
  await mk({ routes: [R1, R2], botId: '42' })().close(); // order-independent
  // a legacy enrolled db is never adopted by the multi format
  const legacy = tempState(t);
  await enrolled(legacy, syntheticBot(), syntheticCodex());
  assert.throws(() => createBridge({ file: legacy, bot: syntheticBot(), codex: syntheticCodex(), routes: [route, R2], botId: '42' }), code('route_mismatch'));
  await open(legacy, syntheticBot(), syntheticCodex()).close();
});

test('restart: never-started stamped rows stay queued with original timestamps; stale/legacy/foreign are not run', async t => {
  const file = tempState(t);
  await multiEnrolled(file);
  const T = NOW;
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO inbox(update_id,text,state,route_id,queued_at) VALUES
      (10,'fresh a','queued','r0',${T - 5000}),
      (11,'fresh b','queued','r1',${T - 6000}),
      (12,'stale','queued','r0',${T - 400000}),
      (13,'legacy unstamped','queued',NULL,NULL),
      (14,'foreign route','queued','r9',${T - 1000}),
      (15,'future clock','queued','r0',${T + 600000}),
      (16,'running','running','r1',${T - 1000}),
      (17,'unknown','ambiguous','r0',${T - 1000});
    INSERT INTO outbox(update_id,text,state,route_id,created_at) VALUES
      (20,'fresh reply','pending','r1',${T - 1000}),
      (21,'stale reply','pending','r0',${T - 3600000}),
      (22,'legacy reply','pending',NULL,NULL),
      (23,'mid send','sending','r0',${T - 1000}),
      (24,'sent','sent','r0',${T - 1000})`);
  db.close();
  const bot = syntheticBot();
  const seen = [];
  const codex = { async runTurn(p) { seen.push([p.threadId, p.text]); return { turnId: 't', text: 'ok' }; } };
  const b = multi(file, bot, codex);
  assert.deepEqual(raw(file, 'SELECT update_id,state,queued_at FROM inbox ORDER BY update_id'), [
    { update_id: 10, state: 'queued', queued_at: T - 5000 }, { update_id: 11, state: 'queued', queued_at: T - 6000 },
    { update_id: 12, state: 'expired', queued_at: T - 400000 }, { update_id: 13, state: 'ambiguous', queued_at: null },
    { update_id: 14, state: 'ambiguous', queued_at: T - 1000 }, { update_id: 15, state: 'ambiguous', queued_at: T + 600000 },
    { update_id: 16, state: 'ambiguous', queued_at: T - 1000 }, { update_id: 17, state: 'ambiguous', queued_at: T - 1000 }
  ]);
  assert.deepEqual(raw(file, 'SELECT update_id,state FROM outbox ORDER BY update_id'), [
    { update_id: 20, state: 'pending' }, { update_id: 21, state: 'held' }, { update_id: 22, state: 'held' },
    { update_id: 23, state: 'ambiguous' }, { update_id: 24, state: 'sent' }
  ]);
  await b.tick();
  await b.close();
  assert.deepEqual(seen.sort(), [['thread-a', 'fresh a'], ['thread-b', 'fresh b']]);
  assert.ok(bot.sent.some(s => s.chat_id === 222 && s.text === 'fresh reply')); // pending reply 20 retried to its own route only
  assert.equal(bot.sent.some(s => ['stale reply', 'legacy reply', 'mid send'].includes(s.text)), false);
  assert.equal(raw(file, "SELECT state FROM inbox WHERE update_id IN (12,13,14,15,16,17) AND state IN ('done','running','queued')").length, 0);
  assert.equal(raw(file, "SELECT state FROM outbox WHERE update_id IN (21,22,23)").every(r => r.state !== 'sent'), true);
});

test('multi-route: a hung route does not starve the other; per-route batch is bounded', async t => {
  const file = tempState(t);
  await multiEnrolled(file);
  const bot = syntheticBot([mmsg(1, 'stuck', 111), mmsg(2, 'free', 222)]);
  const hang = deferred();
  const seen = [];
  const codex = { async runTurn(p) { seen.push(p.text); if (p.text === 'stuck') await hang.promise; return { turnId: 't', text: `re:${p.text}` }; } };
  const b = multi(file, bot, codex);
  const tick = b.tick();
  for (let i = 0; i < 50 && bot.sent.length === 0; i++) await new Promise(r => setImmediate(r));
  assert.deepEqual(bot.sent, [{ chat_id: 222, text: 're:free' }]); // served while route a is still running
  hang.resolve();
  await tick;
  await b.close();
  assert.deepEqual(seen.sort(), ['free', 'stuck']);

  // bounded: one route with many queued rows only runs ROUTE_BATCH (5) per tick
  const f2 = tempState(t);
  await multiEnrolled(f2);
  const many = syntheticBot(Array.from({ length: 8 }, (_, i) => mmsg(i + 1, `m${i}`, 111)));
  const c2 = syntheticCodex();
  const b2 = multi(f2, many, c2);
  await b2.tick();
  assert.equal(c2.turns.length, 5);
  await b2.tick();
  assert.equal(c2.turns.length, 8);
  await b2.close();
});

test('takeover during a running turn: new worker holds it and the stale worker cannot publish a reply', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());

  const oldBot = syntheticBot([msg(1, 'do it')]);
  const oldCodex = syntheticCodex();
  const release = deferred();
  oldCodex.hold = release.promise;
  const oldWorker = open(file, oldBot, oldCodex);
  const oldTick = oldWorker.tick();
  while (oldCodex.turns.length === 0) await new Promise(r => setImmediate(r));
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 1, state: 'running' }]);

  const newBot = syntheticBot([msg(1, 'do it')]);
  const newCodex = syntheticCodex();
  const newWorker = open(file, newBot, newCodex);
  await newWorker.tick();
  assert.deepEqual(newCodex.turns, []);
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 1, state: 'ambiguous' }]);

  release.resolve();
  await oldTick;
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 1, state: 'ambiguous' }]);
  assert.deepEqual(rows(file, 'outbox'), []);
  assert.deepEqual(oldBot.sent, []);
  assert.deepEqual(newBot.sent, []);
  await oldWorker.close();
  await newWorker.close();
});

test('takeover during an outbound send: new worker marks it ambiguous and never resends it', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());

  const oldBot = syntheticBot([msg(1, 'hello')]);
  const release = deferred();
  oldBot.holdSend = release.promise;
  const oldWorker = open(file, oldBot, syntheticCodex());
  const oldTick = oldWorker.tick();
  while (oldBot.sent.length === 0) await new Promise(r => setImmediate(r));
  assert.deepEqual(rows(file, 'outbox'), [{ update_id: 1, state: 'sending' }]);

  const newBot = syntheticBot([msg(1, 'hello')]);
  const newCodex = syntheticCodex();
  const newWorker = open(file, newBot, newCodex);
  await newWorker.tick();
  assert.deepEqual(rows(file, 'outbox'), [{ update_id: 1, state: 'ambiguous' }]);
  assert.deepEqual(newBot.sent, []);
  assert.deepEqual(newCodex.turns, []);

  release.resolve();
  await oldTick;
  assert.deepEqual(rows(file, 'outbox'), [{ update_id: 1, state: 'ambiguous' }]);
  assert.equal(oldBot.sent.length, 1);
  await oldWorker.close();
  await newWorker.close();
});

test('missing state or fence is denied and never replays', async t => {
  const file = tempState(t);
  const fence = `${file}.enrolled`;
  const code = (c) => (e) => e.code === c;
  const args = () => ({ file, bot: syntheticBot(), codex: syntheticCodex(), route });

  assert.throws(() => createBridge(args()), code('enrollment_required'));
  assert.equal(fs.existsSync(file), false);

  await enrolled(file, syntheticBot(), syntheticCodex());
  assert.throws(() => createBridge({ ...args(), enroll: true }), code('already_enrolled_or_state_lost'));

  fs.renameSync(file, `${file}.bak`);
  assert.throws(() => createBridge(args()), code('state_lost'));
  assert.throws(() => createBridge({ ...args(), enroll: true }), code('already_enrolled_or_state_lost'));
  fs.renameSync(`${file}.bak`, file);

  fs.renameSync(fence, `${fence}.bak`);
  assert.throws(() => createBridge(args()), code('fence_missing'));
  fs.renameSync(`${fence}.bak`, fence);

  assert.throws(() => createBridge({ ...args(), route: { ...route, threadId: 'other-thread' } }), code('route_mismatch'));
  const b = createBridge(args());
  await b.close();
});

test('stale, future, foreign and command messages are skipped and never replayed after restart', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());

  const updates = [
    msg(1, 'too old', { dateOffset: -400 }),
    msg(2, 'from future', { dateOffset: 120 }),
    msg(3, 'wrong chat', { chat: 999 }),
    msg(4, 'wrong user', { from: 999 }),
    msg(5, '/command'),
    msg(6, 'fresh')
  ];
  const bot = syntheticBot(updates);
  const codex = syntheticCodex();
  const first = open(file, bot, codex);
  await first.tick();
  await first.close();
  assert.deepEqual(codex.turns, ['fresh']);
  assert.deepEqual(bot.sent, [{ chat_id: route.chatId, text: 'synthetic reply' }]);
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 6, state: 'done' }]);

  // Telegram redelivers everything regardless of offset; the persisted watermark must still reject it.
  bot.ignoreOffset = true;
  const second = open(file, bot, codex);
  await second.tick();
  await second.close();
  assert.equal(bot.offsets.at(-1), 7);
  assert.deepEqual(codex.turns, ['fresh']);
  assert.equal(bot.sent.length, 1);
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 6, state: 'done' }]);
});
