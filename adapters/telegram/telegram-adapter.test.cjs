'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { TelegramAdapter } = require('./telegram-adapter.cjs');
const { Store } = require('../../packages/core/store.cjs');
const { Service } = require('../../packages/core/service.cjs');

const TOKEN = '1234567890:' + 'A'.repeat(30); // synthetic
const OWNER = { role: 'owner', account: 'a', projects: ['p'] };
const CONN = { role: 'connector', account: 'a', projects: ['p'], connector: 'c' };
const CHAN = { role: 'channel', account: 'a', projects: ['p'] };

function setup() {
  const svc = new Service(new Store(':memory:'));
  const chat = svc.register(OWNER, { project: 'p', connector: 'c', source_thread: 't', title: 'T' });
  svc.ingest(CONN, { event_id: 'e1', chat_id: chat.id, source_seq: 1, kind: 'public_message', phase: 'final', text: 'done AKIA' + 'ZZZZZZZZZZZZZZZZ' }); // passes core text(); only the mirror redaction catches it
  return svc;
}
const res = (status, json, bad) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (bad) throw new Error('bad json'); return json; } });
const okRes = res(200, { ok: true, result: { message_id: 7 } });
const make =(svc, transport) => new TelegramAdapter({ token: TOKEN, chatId: '42', principal: CHAN, service: svc, transport });

test('requires explicit credentials and channel principal', () => {
  const svc = setup();
  assert.throws(() => new TelegramAdapter({ chatId: '1', principal: CHAN, service: svc, transport() {} }), /token_required/);
  assert.throws(() => new TelegramAdapter({ token: TOKEN, chatId: 'x', principal: CHAN, service: svc, transport() {} }), /chat_required/);
  assert.throws(() => new TelegramAdapter({ token: TOKEN, chatId: '1', principal: OWNER, service: svc, transport() {} }), /principal/);
});

test('sends redacted text once and does not resend', async () => {
  const svc = setup(), calls = [];
  const a = make(svc, async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return okRes; });
  assert.equal(JSON.stringify(a).includes(TOKEN), false);
  assert.deepEqual((await a.deliverPending()).map(r => r.status), ['sent']);
  assert.deepEqual(await a.deliverPending(), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.match(calls[0].body.text, /\[REDACTED\]/);
  assert.equal(calls[0].body.text.includes('ZZZZ'), false);
});

test('transport failure is acked unknown and not retried', async () => {
  const svc = setup();
  let n = 0;
  const a = make(svc, async () => { n++; throw new Error('boom'); });
  assert.deepEqual((await a.deliverPending()).map(r => r.status), ['unknown']);
  await a.deliverPending();
  assert.equal(n, 1);
  assert.equal(svc.store.one('SELECT status FROM outbox').status, 'unknown');
});

for (const [name, r] of [
  ['http 500', res(500, { ok: false })],
  ['http 200 without json ok', res(200, { ok: false, result: { message_id: 7 } })],
  ['missing message id', res(200, { ok: true, result: {} })],
  ['invalid message id', res(200, { ok: true, result: { message_id: '7' } })],
  ['zero message id', res(200, { ok: true, result: { message_id: 0 } })],
  ['unparseable body', res(200, null, true)],
  ['legacy bare ok object', { ok: true, status: 200 }]
]) {
  test('unconfirmed response is unknown, not sent, not retried: ' + name, async () => {
    const svc = setup(); let n = 0;
    const a = make(svc, async () => { n++; return r; });
    assert.equal((await a.deliverPending())[0].status, 'unknown');
    assert.deepEqual(await a.deliverPending(), []);
    assert.equal(n, 1);
    assert.equal(svc.store.one('SELECT status FROM outbox').status, 'unknown');
  });
}

test('redirect error and timeout are unknown and never leak the token', async () => {
  const svc = setup(); const logs = [];
  const orig = console.error; console.error = (...x) => logs.push(x.join(' '));
  try {
    const a = make(svc, async () => { throw new TypeError('fetch failed https://api.telegram.org/bot' + TOKEN); });
    assert.equal((await a.deliverPending())[0].status, 'unknown');
  } finally { console.error = orig; }
  assert.equal(logs.join('\n').includes(TOKEN), false);
});

test('timeout option is bounded', () => {
  const svc = setup();
  assert.throws(() => new TelegramAdapter({ token: TOKEN, chatId: '1', principal: CHAN, service: svc, transport() {}, timeoutMs: 600000 }), /timeout_invalid/);
});
