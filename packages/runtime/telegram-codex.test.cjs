'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createBridge, createBot } = require('./telegram-codex.cjs');

const ROUTE = { chatId: 111, userId: 111, threadId: 'thread-1' };
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgcx-')), 'state.db');
const msg = (id, text, over = {}) => ({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text, chat: { id: 111, type: 'private' }, from: { id: 111, is_bot: false }, ...over } });

function fakeBot(initial) {
  const b = {
    updates: [...initial], sent: [], calls: [], hangSend: false,
    async getUpdates({ offset }) {
      b.calls.push(offset);
      if (offset === -1) return b.updates.slice(-1);
      return b.updates.filter((u) => u.update_id >= offset);
    },
    async sendMessage(m) {
      if (b.hangSend) return new Promise(() => {});
      b.sent.push(m); return { message_id: 1 };
    }
  };
  return b;
}
const fakeCodex = () => { const c = { turns: [], reply: (t) => `echo:${t}`, async runTurn(a) { c.turns.push(a); return { turnId: `t${c.turns.length}`, text: c.reply(a.text) }; } }; return c; };

test('enrollment discards old updates; only new text is dispatched both ways', async () => {
  const file = tmp();
  const bot = fakeBot([msg(1, 'old1'), msg(2, 'old2')]);
  const codex = fakeCodex();
  const br = createBridge({ file, bot, codex, route: ROUTE, enroll: true });
  await br.tick();
  assert.equal(bot.calls[0], -1);
  bot.updates.push(
    msg(3, 'hello'),
    msg(4, 'x', { chat: { id: 111, type: 'group' } }),
    msg(5, 'x', { from: { id: 222 } }),
    msg(6, 'x', { chat: { id: 999, type: 'private' } }),
    msg(7, '/approve yes'),
    { update_id: 8, message: { chat: { id: 111, type: 'private' }, from: { id: 111 }, photo: [] } },
    { update_id: 9, edited_message: { text: 'e' } },
    msg(10, 'bot', { from: { id: 111, is_bot: true } }),
    msg(11, 'impossible future date', { date: Math.floor(Date.now() / 1000) + 60 }),
    msg(12, '  /approve yes')
  );
  await br.tick();
  assert.deepEqual(codex.turns, [{ threadId: 'thread-1', text: 'hello' }]);
  assert.deepEqual(bot.sent, [{ chat_id: 111, text: 'echo:hello' }]);
  await br.tick();
  assert.equal(codex.turns.length, 1);
  assert.equal(bot.sent.length, 1);
  await br.close();
});

test('fails closed without enroll flag, and when state or fence is lost', async () => {
  const file = tmp();
  const args = { bot: fakeBot([]), codex: fakeCodex(), route: ROUTE };
  assert.throws(() => createBridge({ file, ...args }), { code: 'enrollment_required' });
  const br = createBridge({ file, ...args, enroll: true });
  await br.tick();
  await br.close();
  await createBridge({ file, ...args }).close();
  assert.throws(() => createBridge({ file, ...args, enroll: true }), { code: 'already_enrolled_or_state_lost' });
  assert.throws(() => createBridge({ file, ...args, route: { ...ROUTE, threadId: 'other' } }), { code: 'route_mismatch' });
  fs.rmSync(file);
  assert.throws(() => createBridge({ file, ...args }), { code: 'state_lost' });
  assert.throws(() => createBridge({ file, ...args, enroll: true }), { code: 'already_enrolled_or_state_lost' });
});

test('crash during turn: no replay, no duplicate turn', async () => {
  const file = tmp();
  const bot = fakeBot([]);
  const codex = fakeCodex();
  const hang = { turns: 0, runTurn() { hang.turns++; return new Promise(() => {}); } };
  const b1 = createBridge({ file, bot, codex: hang, route: ROUTE, enroll: true });
  await b1.tick();
  bot.updates.push(msg(5, 'work'));
  b1.tick(); // never settles: simulated crash
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hang.turns, 1);
  const b2 = createBridge({ file, bot, codex, route: ROUTE });
  await b2.tick();
  await b2.tick();
  assert.equal(codex.turns.length, 0);
  assert.equal(bot.sent.length, 0);
  const st = new DatabaseSync(file).prepare('SELECT state FROM inbox').all();
  assert.deepEqual(st.map((r) => r.state), ['ambiguous']);
  await b2.close();
});

test('crash during send: no duplicate outbound send or turn', async () => {
  const file = tmp();
  const bot = fakeBot([]);
  const codex = fakeCodex();
  const b1 = createBridge({ file, bot, codex, route: ROUTE, enroll: true });
  await b1.tick();
  bot.updates.push(msg(5, 'hi'));
  bot.hangSend = true;
  b1.tick();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(codex.turns.length, 1);
  bot.hangSend = false;
  const b2 = createBridge({ file, bot, codex, route: ROUTE });
  await b2.tick();
  assert.equal(codex.turns.length, 1);
  assert.equal(bot.sent.length, 0);
  const st = new DatabaseSync(file).prepare('SELECT state FROM outbox').all();
  assert.deepEqual(st.map((r) => r.state), ['ambiguous']);
  await b2.close();
});

test('outbound is redacted, bounded, and withheld when unsafe; turn errors do not send', async () => {
  const file = tmp();
  const bot = fakeBot([]);
  const codex = fakeCodex();
  const br = createBridge({ file, bot, codex, route: ROUTE, enroll: true });
  await br.tick();
  const secret = 'ghp_' + 'a'.repeat(30);
  codex.reply = (t) => (t === 'a' ? `key ${secret} ok` : t === 'b' ? 'z'.repeat(5000) : 'fine');
  bot.updates.push(msg(5, 'a'), msg(6, 'b'));
  await br.tick();
  assert.equal(bot.sent.length, 1);
  assert.ok(!bot.sent[0].text.includes(secret));
  assert.match(bot.sent[0].text, /\[REDACTED\]/);
  codex.runTurn = async () => { throw new Error('boom'); };
  bot.updates.push(msg(7, 'c'));
  await br.tick();
  assert.equal(bot.sent.length, 1);
  await br.close();
});

test('createBot: official host, redirect error, abort signal, capped poll, no token leaks', async () => {
  const token = '123456789:' + 'A'.repeat(30);
  let seen;
  const ok = (result) => async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, result })); };
  const bot = createBot({ token, fetch: ok([]) });
  await bot.getUpdates({ offset: -1, timeout: 9999 });
  assert.equal(seen.url, `https://api.telegram.org/bot${token}/getUpdates`);
  assert.equal(seen.init.redirect, 'error');
  assert.ok(seen.init.signal instanceof AbortSignal);
  assert.equal(JSON.parse(seen.init.body).timeout, 30);
  await createBot({ token, fetch: ok({ message_id: 2 }) }).sendMessage({ chat_id: 111, text: 'x' });
  assert.equal(seen.url.endsWith('/sendMessage'), true);
  await assert.rejects(() => bot.sendMessage({ chat_id: 111, text: 'x'.repeat(5000) }), { code: 'bad_send' });
  const leaky = createBot({ token, fetch: async (u) => { throw new Error(`fail ${u}`); } });
  await assert.rejects(() => leaky.getUpdates({ offset: 0 }), (e) => e.code === 'network' && !String(e.message + e.stack).includes(token));
  const body = createBot({ token, fetch: async () => new Response(`secret ${token}`, { status: 400 }) });
  await assert.rejects(() => body.getUpdates({ offset: 0 }), (e) => e.code === 'http_4xx' && !e.message.includes(token));
  const big = createBot({ token, fetch: async () => new Response('x'.repeat(2 * 1024 * 1024)) });
  await assert.rejects(() => big.getUpdates({ offset: 0 }), { code: 'too_large' });
  assert.throws(() => createBot({ token: 'bad', fetch: ok([]) }), { code: 'bad_token' });
});
