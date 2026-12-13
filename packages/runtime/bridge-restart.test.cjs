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
