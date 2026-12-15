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

test('restart: never-started stamped rows stay queued with original timestamps; ambiguous work stays held', async t => {
  const file = tempState(t);
  await multiEnrolled(file);
  const T = NOW;
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO inbox(update_id,text,state,route_id,queued_at) VALUES
      (10,'fresh a','queued','r0',${T - 5000}),
      (11,'fresh b','queued','r1',${T - 6000}),
      (12,'old backlog','queued','r0',${T - 400000}),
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
    { update_id: 12, state: 'queued', queued_at: T - 400000 }, { update_id: 13, state: 'ambiguous', queued_at: null },
    { update_id: 14, state: 'ambiguous', queued_at: T - 1000 }, { update_id: 15, state: 'ambiguous', queued_at: T + 600000 },
    { update_id: 16, state: 'ambiguous', queued_at: T - 1000 }, { update_id: 17, state: 'ambiguous', queued_at: T - 1000 }
  ]);
  assert.deepEqual(raw(file, 'SELECT update_id,state FROM outbox ORDER BY update_id'), [
    { update_id: 20, state: 'pending' }, { update_id: 21, state: 'held' }, { update_id: 22, state: 'held' },
    { update_id: 23, state: 'ambiguous' }, { update_id: 24, state: 'sent' }
  ]);
  await b.tick();
  await b.close();
  assert.deepEqual(seen.sort(), [['thread-a', 'fresh a'], ['thread-a', 'old backlog'], ['thread-b', 'fresh b']]);
  assert.ok(bot.sent.some(s => s.chat_id === 222 && s.text === 'fresh reply')); // pending reply 20 retried to its own route only
  assert.equal(bot.sent.some(s => ['stale reply', 'legacy reply', 'mid send'].includes(s.text)), false);
  assert.equal(raw(file, "SELECT state FROM inbox WHERE update_id IN (13,14,15,16,17) AND state IN ('done','running','queued')").length, 0);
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

// ---------- route catalog: one private chat, several Codex sessions ----------
const CR = (key, over = {}) => ({ key, label: `Session ${key}`, chatId: 111, userId: 222, threadId: `thread-${key}`, enabled: true, ...over });
const CAT = (routes, revision = 1) => ({ schemaVersion: 1, revision, routes });
function catalogBridge(file, bot, codex, holder, extra = {}) {
  return createBridge({ file, bot, codex, route, now: () => NOW, catalog: () => (holder.value === undefined ? null : holder.value), ...extra });
}
const codexLog = () => {
  const c = { turns: [], async runTurn(p) { c.turns.push([p.threadId, p.text]); return { turnId: `t${c.turns.length}`, text: `re:${p.threadId}:${p.text}` }; } };
  return c;
};

test('catalog: two sessions on one chat; no guess; selection applies in update order; exact thread before and after switch', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const bot = syntheticBot([
    msg(1, 'before any choice'), msg(2, '/routes'), msg(3, '/route t1'), msg(4, 'to one'),
    msg(5, '/route t2'), msg(6, 'to two'), msg(7, '/route nope'), msg(8, 'still two')
  ]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  assert.deepEqual(codex.turns, [['thread-t1', 'to one'], ['thread-t2', 'to two'], ['thread-t2', 'still two']]);
  assert.match(bot.sent[0].text, /No active session/);
  assert.match(bot.sent[1].text, /t1: Session t1/);
  assert.match(bot.sent[1].text, /t2: Session t2/);
  assert.equal(bot.sent.every(s => s.chat_id === 111), true);
  assert.deepEqual(raw(file, 'SELECT chat_id,route_key,update_id FROM route_choice'), [{ chat_id: 111, route_key: 't2', update_id: 5 }]);
  await b.close();
});

test('catalog: a single enabled route is selected automatically; several are never guessed', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('only'), CR('off', { enabled: false })]) };
  const bot = syntheticBot([msg(1, 'hello')]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  assert.deepEqual(codex.turns, [['thread-only', 'hello']]);
  await b.close();
});

test('catalog: one private chat can run independent sessions even when the first is busy', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const bot = syntheticBot([msg(1, '/route t1'), msg(2, 'slow'), msg(3, '/route t2'), msg(4, 'fast')]);
  const slow = deferred(), fast = deferred();
  const bridge = catalogBridge(file, bot, {
    async runTurn({ threadId }) {
      if (threadId === 'thread-t1') await slow.promise;
      else fast.resolve();
      return { turnId: threadId, text: 'done' };
    }
  }, holder);
  const tick = bridge.tick();
  let deadline;
  try {
    await Promise.race([fast.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('second session did not start')), 2000);
    })]);
  } finally {
    clearTimeout(deadline);
    slow.resolve();
    await tick;
    await bridge.close();
  }
  assert.equal(rows(file, 'inbox').filter((row) => row.state === 'done').length, 2);
});

test('continuation claims survive a restart and suppress duplicate episodes after an uncertain start', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1')]) };
  const bot = syntheticBot();
  let attempts = 0;
  const codex = {
    async runTurn({ continuation }) {
      assert.equal(continuation.expectedTurnId, 'failed-turn');
      assert.equal(continuation.permitted(), true);
      attempts++;
      throw Object.assign(new Error('interrupted response'), { phase: 'start_unconfirmed' });
    }
  };
  const first = catalogBridge(file, bot, codex, holder);
  const binding = first.continuationRoutes()[0];
  const request = { ...binding, routeKey: binding.key, expectedTurnId: 'failed-turn', text: 'continue',
    key: 'plan-first', checkSettings: () => true };
  await assert.rejects(first.enqueueContinuation({ ...request, checkSettings: () => false }), { notSent: true });
  await assert.rejects(first.enqueueContinuation(request), { code: 'continuation_uncertain' });
  await first.close();
  const second = catalogBridge(file, bot, codex, holder);
  await assert.rejects(second.enqueueContinuation({ ...request, key: 'plan-second' }), { code: 'continuation_uncertain' });
  await second.close();
  assert.equal(attempts, 1);
});

test('continuation yields to a user command that arrived since the most recent polling tick', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1')]) };
  const bot = syntheticBot();
  const codex = codexLog();
  const bridge = catalogBridge(file, bot, codex, holder);
  const binding = bridge.continuationRoutes()[0];
  bot.updates.push(msg(1, 'user continuation'));
  await assert.rejects(bridge.enqueueContinuation({ ...binding, routeKey: binding.key, expectedTurnId: 'failed-turn',
    text: 'auto continuation', key: 'quota-plan', checkSettings: () => true }), { notSent: true });
  assert.equal(rows(file, 'inbox')[0].state, 'queued');
  await bridge.tick();
  await bridge.close();
  assert.deepEqual(codex.turns, [['thread-t1', 'user continuation']]);
});

test('catalog: service restart keeps the choice and offset; nothing is replayed', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const bot = syntheticBot([msg(1, '/route t2'), msg(2, 'first')]);
  const codex = codexLog();
  const b1 = catalogBridge(file, bot, codex, holder);
  await b1.tick();
  await b1.close();
  bot.updates.push(msg(3, 'after restart'));
  bot.ignoreOffset = true; // redelivery must not duplicate
  const b2 = catalogBridge(file, bot, codex, holder);
  await b2.tick();
  await b2.close();
  assert.deepEqual(codex.turns, [['thread-t2', 'first'], ['thread-t2', 'after restart']]);
});

test('catalog: disabling or rebinding holds queued work explicitly and never redirects it', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const codex = codexLog();
  // 6 work items: the per-route batch (5) leaves the last one queued, then t1 is rebound to another thread
  const bot = syntheticBot([msg(1, '/route t1'), ...[2, 3, 4, 5, 6, 7].map(i => msg(i, `w${i}`))]);
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  assert.equal(codex.turns.length, 5);
  holder.value = CAT([CR('t1', { threadId: 'thread-rebound' }), CR('t2')], 2);
  await b.tick(); // queued work is held, not run on thread-rebound or thread-t2
  await b.close();
  assert.deepEqual(codex.turns.map(x => x[0]), Array(5).fill('thread-t1'));
  assert.deepEqual(rows(file, 'inbox').map(r => r.state), ['command', 'done', 'done', 'done', 'done', 'done', 'held_route']);

  // disabled: same hold; and later messages need a fresh explicit choice
  const f2 = tempState(t);
  await enrolled(f2, syntheticBot(), syntheticCodex());
  const h2 = { value: CAT([CR('t1'), CR('t2')]) };
  const bot2 = syntheticBot([msg(1, '/route t1')]);
  const codex2 = codexLog();
  const c2 = catalogBridge(f2, bot2, codex2, h2);
  await c2.tick();
  h2.value = CAT([CR('t1', { enabled: false }), CR('t2')], 2);
  bot2.updates.push(msg(2, 'after disable'));
  await c2.tick();
  await c2.close();
  assert.equal(codex2.turns.length, 0);
  assert.deepEqual(rows(f2, 'inbox').map(r => r.state), ['command', 'unrouted']);
  assert.match(bot2.sent.at(-1).text, /No active session/);
});

test('catalog: queued work survives a restart with the same binding but is held after a remap', async t => {
  for (const rebind of [false, true]) {
    const file = tempState(t);
    await enrolled(file, syntheticBot(), syntheticCodex());
    const holder = { value: CAT([CR('t1'), CR('t2')]) };
    const bot = syntheticBot([msg(1, '/route t1'), ...[2, 3, 4, 5, 6, 7].map(i => msg(i, `w${i}`))]);
    const codex = codexLog();
    const before = catalogBridge(file, bot, codex, holder);
    await before.tick();
    await before.close();
    assert.equal(rows(file, 'inbox').at(-1).state, 'queued');

    if (rebind) holder.value = CAT([CR('t1', { threadId: 'thread-moved' }), CR('t2')], 2);
    const after = catalogBridge(file, bot, codex, holder);
    await after.tick();
    await after.close();
    assert.equal(rows(file, 'inbox').at(-1).state, rebind ? 'held_route' : 'done');
    assert.deepEqual(codex.turns, (rebind ? [2, 3, 4, 5, 6] : [2, 3, 4, 5, 6, 7]).map(i => ['thread-t1', `w${i}`]));
  }
});

test('catalog: a reply preserves its session after a switch and cannot follow a remapped binding', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const bot = syntheticBot([msg(1, '/route t1'), msg(2, 'first')]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  const replyTo = (id, text) => {
    const update = msg(id, text);
    update.message.reply_to_message = { message_id: 2 };
    return update;
  };

  await b.tick();
  bot.updates.push(msg(3, '/route t2'), replyTo(4, 'follow-up'), msg(5, 'active session'));
  await b.tick();
  holder.value = CAT([CR('t1', { threadId: 'thread-moved' }), CR('t2')], 2);
  bot.updates.push(replyTo(6, 'unavailable binding'));
  await b.tick();
  await b.close();

  assert.deepEqual(codex.turns.sort(), [['thread-t1', 'first'], ['thread-t1', 'follow-up'], ['thread-t2', 'active session']]);
  assert.equal(rows(file, 'inbox').at(-1).state, 'unrouted');
  assert.match(bot.sent.at(-1).text, /no current session binding/);
});

test('catalog: normal input is queued regardless of the 5 minute backlog; future or non-integer dates are rejected', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1')]) };
  const bot = syntheticBot([
    msg(1, '/route t1', { dateOffset: -3600 }), msg(5, 'old backlog', { dateOffset: -3500 }), msg(2, 'future', { dateOffset: 120 }),
    { update_id: 3, message: { text: 'nan date', date: 'x', chat: { id: 111, type: 'private' }, from: { id: 222, is_bot: false } } },
    msg(6, 'fresh')
  ]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  await b.close();
  assert.deepEqual(codex.turns, [['thread-t1', 'old backlog'], ['thread-t1', 'fresh']]);
  // Legacy chat bindings also retain authorized input.
  const f2 = tempState(t);
  await enrolled(f2, syntheticBot(), syntheticCodex());
  const b2 = open(f2, syntheticBot([msg(1, 'legacy backlog', { dateOffset: -400 })]), codex);
  await b2.tick();
  await b2.close();
  assert.deepEqual(codex.turns.at(-1), [route.threadId, 'legacy backlog']);
});

test('catalog: forged input cannot select, list, or reach a route (wrong user/chat/bot/group/command shapes)', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')]) };
  const bot = syntheticBot([
    msg(1, '/route t2', { from: 999 }), msg(2, '/routes', { chat: 999 }), msg(3, '/route t1'),
    { update_id: 4, message: { text: '/route t2', date: Math.floor(NOW / 1000), chat: { id: 111, type: 'group' }, from: { id: 222, is_bot: false } } },
    { update_id: 5, message: { text: '/route t2', date: Math.floor(NOW / 1000), chat: { id: 111, type: 'private' }, from: { id: 222, is_bot: true } } },
    msg(6, '/route t2 extra'), msg(7, '/ROUTE t2'), msg(8, '/route  t2'), msg(9, '/route t2@bot'), msg(10, 'text')
  ]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  await b.close();
  assert.deepEqual(codex.turns, [['thread-t1', 'text']]);
  assert.deepEqual(raw(file, 'SELECT route_key FROM route_choice'), [{ route_key: 't1' }]);
});

test('catalog: unauthorized, ambiguous, rolled back, removed and invalid catalogs fail closed without losing state', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const holder = { value: CAT([CR('t1'), CR('t2')], 3) };
  const bot = syntheticBot([msg(1, '/route t1'), msg(2, 'a')]);
  const codex = codexLog();
  const b = catalogBridge(file, bot, codex, holder);
  await b.tick();
  assert.equal(codex.turns.length, 1);
  bot.updates.push(msg(3, 'b'));
  const expect = async (value, c) => {
    holder.value = value;
    await assert.rejects(() => b.tick(), e => e.code === c);
    assert.equal(codex.turns.length, 1); // nothing ran, no silent fallback to the enrolled thread
  };
  await expect(undefined, 'catalog_missing');
  await expect({ schemaVersion: 1 }, 'catalog_invalid');
  await expect(CAT([CR('t1'), CR('t2')], 2), 'catalog_rollback');
  await expect(CAT([CR('t1', { label: 'changed' }), CR('t2')], 3), 'catalog_conflict');
  await expect(CAT([CR('t1', { chatId: 777, userId: 888 })], 4), 'catalog_unauthorized');
  await expect(CAT([CR('t1', { userId: 999 })], 4), 'catalog_ambiguous');
  holder.value = CAT([CR('t1'), CR('t2')], 3);
  await b.tick(); // restored: resumes at the persisted offset, work not lost
  assert.deepEqual(codex.turns.at(-1), ['thread-t1', 'b']);
  await b.close();
  // a bridge opened without any catalog source after use must refuse to run
  assert.throws(() => open(file, syntheticBot(), syntheticCodex()), e => e.code === 'catalog_required');
});

test('catalog: enrolment pin is wrapped for downgrade protection without changing the enrolled identity', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const before = raw(file, "SELECT k,v FROM meta WHERE k IN ('route','enrolled') ORDER BY k");
  const holder = { value: CAT([CR('t1')]) };
  const bot = syntheticBot([msg(1, 'x')]);
  const b = catalogBridge(file, bot, codexLog(), holder);
  await b.tick();
  await b.close();
  const after = raw(file, "SELECT k,v FROM meta WHERE k IN ('route','enrolled') ORDER BY k");
  assert.deepEqual(after, [before[0], { k: 'route', v: JSON.stringify(['catalog1', before[1].v]) }]);
  assert.equal(fs.existsSync(`${file}.enrolled`), true);
  assert.throws(() => catalogBridge(file, syntheticBot(), codexLog(), holder, { enroll: true }), e => e.code === 'already_enrolled_or_state_lost');
  assert.throws(() => createBridge({ file, bot: syntheticBot(), codex: codexLog(), route: { ...route, chatId: 5 }, catalog: () => holder.value }), e => e.code === 'route_mismatch');
});

test('catalog: legacy unstamped queued rows stay held and are never run; started work is never retried', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO inbox(update_id,text,state) VALUES (1,'legacy','queued');
    INSERT INTO inbox(update_id,text,state,route_id,queued_at,started_at) VALUES (2,'started','queued','r0',${NOW - 1000},${NOW - 900});
    INSERT INTO inbox(update_id,text,state,route_id,queued_at) VALUES (3,'running','running','r0',${NOW - 1000})`);
  db.close();
  const holder = { value: CAT([CR('t1')]) };
  const codex = codexLog();
  const b = catalogBridge(file, syntheticBot(), codex, holder);
  await b.tick();
  await b.close();
  assert.deepEqual(codex.turns, []);
  assert.deepEqual(rows(file, 'inbox').map(r => r.state), ['ambiguous', 'ambiguous', 'ambiguous']);
});

test('authorized backlog is processed once; future, foreign and unsupported commands are skipped', async t => {
  const file = tempState(t);
  await enrolled(file, syntheticBot(), syntheticCodex());
  const bot = syntheticBot([
    msg(1, 'old backlog', { dateOffset: -400 }),
    msg(2, 'from future', { dateOffset: 120 }),
    msg(3, 'wrong chat', { chat: 999 }),
    msg(4, 'wrong user', { from: 999 }),
    msg(5, '/command'),
    msg(6, 'fresh')
  ]);
  const codex = syntheticCodex();
  const first = open(file, bot, codex);
  await first.tick();
  await first.close();

  bot.ignoreOffset = true;
  const second = open(file, bot, codex);
  await second.tick();
  await second.close();
  assert.equal(bot.offsets.at(-1), 7);
  assert.deepEqual(codex.turns, ['old backlog', 'fresh']);
  assert.equal(bot.sent.length, 2);
  assert.deepEqual(rows(file, 'inbox'), [{ update_id: 1, state: 'done' }, { update_id: 6, state: 'done' }]);
});
