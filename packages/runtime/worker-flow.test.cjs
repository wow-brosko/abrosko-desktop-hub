'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { main } = require('./run.cjs');

const tokenRef = 'HUB_SYNTHETIC_TOKEN';
const token = '7654321:' + 'X'.repeat(26);
const chatId = 111;
const threadId = 'synthetic-thread';

function update(updateId, text) {
  return {
    update_id: updateId,
    message: {
      text, date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false },
    },
  };
}

test('standalone worker delivers a fresh message through both wire adapters and does not replay on restart', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-bridge-flow-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const settings = {
    schemaVersion: 1,
    delivery: { enabled: true },
    routes: {
      telegram: { enabled: true, tokenRef, routeKey: 'tg-sample' },
      codex: { enabled: true, routeKey: 'cx-sample' },
    },
  };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(settings));
  await fs.writeFile(path.join(dir, 'bridge-route.json'), JSON.stringify({
    schemaVersion: 1, chatId, userId: chatId, threadId, codexPath: path.join(dir, 'fake-codex.exe'),
    telegramRouteKey: 'tg-sample', codexRouteKey: 'cx-sample', workspacePath: dir,
  }));

  const updates = [update(5, 'previous message')];
  const sends = [];
  const turns = [];
  const deps = {
    env: { [tokenRef]: token },
    out: () => {},
    acquire: async () => ({ release: async () => {} }),
    fetch: async (target, call) => {
      const url = new URL(target);
      assert.equal(url.host, 'api.telegram.org');
      assert.equal(call.redirect, 'error');
      const body = JSON.parse(call.body);
      if (url.pathname.endsWith('/getUpdates')) {
        const batch = body.offset === -1 ? updates.slice(-1) : updates.filter(x => x.update_id >= body.offset);
        return new Response(JSON.stringify({ ok: true, result: batch }));
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 17 } }));
    },
    spawn: (_file, args, opts) => {
      assert.deepEqual(args, ['app-server']);
      assert.equal(opts.env[tokenRef], undefined);
      assert.equal(opts.shell, false);

      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = () => {};
      child.kill = () => true;
      const send = msg => setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n')));
      child.stdin.write = value => {
        const m = JSON.parse(value);
        if (m.method === 'initialize') send({ id: m.id, result: {} });
        if (m.method === 'thread/resume') send({ id: m.id, result: { thread: { id: threadId } } });
        if (m.method === 'turn/start') {
          turns.push(m.params);
          send({ id: m.id, result: { turn: { id: 'synthetic-turn' } } });
          send({
            method: 'item/completed',
            params: { threadId, turnId: 'synthetic-turn', item: { type: 'agentMessage', id: 'm1', text: 'Finished' } },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: 'synthetic-turn', status: 'completed' } },
          });
        }
        return true;
      };
      return child;
    },
  };
  const args = ['--state-dir', dir];
  assert.equal(await main([...args, '--enroll'], deps), 0);
  assert.equal(turns.length, 0);
  updates.push(update(6, 'current request'));
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].input[0].text, 'current request');
  assert.equal(turns[0].approvalPolicy, 'never');
  assert.deepEqual(turns[0].sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.deepEqual(sends, [{ chat_id: chatId, text: 'Finished' }]);

  settings.delivery.enabled = false;
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(settings));
  updates.push(update(7, 'not sent while disabled'));
  assert.equal(await main([...args, '--once'], deps), 2);
  assert.equal(turns.length, 1);
  assert.equal(sends.length, 1);
});

test('opt-in multi-route worker (schema 2): one poll feeds two chats/threads and each reply goes to its source chat', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-bridge-multi-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    schemaVersion: 1,
    delivery: { enabled: true },
    routes: {
      telegram: { enabled: true, tokenRef, routeKey: 'tg-sample' },
      codex: { enabled: true, routeKey: 'cx-sample' },
    },
  }));
  await fs.writeFile(path.join(dir, 'bridge-route.json'), JSON.stringify({
    schemaVersion: 2, telegramRouteKey: 'tg-sample', codexRouteKey: 'cx-sample',
    codexPath: path.join(dir, 'fake-codex.exe'), workspacePath: dir,
    routes: [
      { chatId: 111, userId: 111, threadId: 'thread-a' },
      { chatId: 222, userId: 222, threadId: 'thread-b' },
    ],
  }));

  const mk = (id, text, chat, from = chat) => ({
    update_id: id,
    message: { text, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: 'private' }, from: { id: from, is_bot: false } },
  });
  const updates = [mk(5, 'previous', 111)];
  const polls = [];
  const sends = [];
  const turns = [];
  const deps = {
    env: { [tokenRef]: token },
    out: () => {},
    acquire: async () => ({ release: async () => {} }),
    fetch: async (target, call) => {
      const url = new URL(target);
      const body = JSON.parse(call.body);
      if (url.pathname.endsWith('/getUpdates')) {
        polls.push(body.offset);
        const batch = body.offset === -1 ? updates.slice(-1) : updates.filter(x => x.update_id >= body.offset);
        return new Response(JSON.stringify({ ok: true, result: batch }));
      }
      sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 17 } }));
    },
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = () => {};
      child.kill = () => true;
      let thread = null;
      const send = msg => setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n')));
      child.stdin.write = value => {
        const m = JSON.parse(value);
        if (m.method === 'initialize') send({ id: m.id, result: {} });
        if (m.method === 'thread/resume') { thread = m.params.threadId; send({ id: m.id, result: { thread: { id: thread } } }); }
        if (m.method === 'turn/start') {
          turns.push({ thread, text: m.params.input[0].text });
          send({ id: m.id, result: { turn: { id: `turn-${thread}` } } });
          send({ method: 'item/completed', params: { threadId: thread, turnId: `turn-${thread}`, item: { type: 'agentMessage', id: 'm1', text: `reply from ${thread}` } } });
          send({ method: 'turn/completed', params: { threadId: thread, turn: { id: `turn-${thread}`, status: 'completed' } } });
        }
        return true;
      };
      return child;
    },
  };
  const args = ['--state-dir', dir];
  assert.equal(await main([...args, '--enroll'], deps), 0);
  updates.push(mk(6, 'for a', 111), mk(7, 'for b', 222), mk(8, 'wrong user in b', 222, 111), mk(9, 'unknown chat', 333));
  polls.length = 0;
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.deepEqual(polls, [6]); // exactly one getUpdates per cycle for both routes
  assert.deepEqual(turns.slice().sort((x, y) => x.text.localeCompare(y.text)), [
    { thread: 'thread-a', text: 'for a' }, { thread: 'thread-b', text: 'for b' },
  ]);
  assert.deepEqual(sends.slice().sort((x, y) => x.chat_id - y.chat_id), [
    { chat_id: 111, text: 'reply from thread-a' }, { chat_id: 222, text: 'reply from thread-b' },
  ]);
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.equal(turns.length, 2); // no duplicates on a shared offset after restart
  assert.equal(sends.length, 2);

  // The old single-route settings must not adopt this multi-route database.
  await fs.writeFile(path.join(dir, 'bridge-route.json'), JSON.stringify({
    schemaVersion: 1, telegramRouteKey: 'tg-sample', codexRouteKey: 'cx-sample', chatId: 111, userId: 111,
    threadId: 'thread-a', codexPath: path.join(dir, 'fake-codex.exe'), workspacePath: dir,
  }));
  assert.equal(await main([...args, '--once'], deps), 1);
  assert.equal(turns.length, 2);
});

test('route catalog through the worker: two sessions on one private chat, restart, then fail closed when removed', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-bridge-catalog-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    schemaVersion: 1, delivery: { enabled: true },
    routes: { telegram: { enabled: true, tokenRef, routeKey: 'tg-sample' }, codex: { enabled: true, routeKey: 'cx-sample' } },
  }));
  await fs.writeFile(path.join(dir, 'bridge-route.json'), JSON.stringify({
    schemaVersion: 1, chatId, userId: chatId, threadId, codexPath: path.join(dir, 'fake-codex.exe'),
    telegramRouteKey: 'tg-sample', codexRouteKey: 'cx-sample', workspacePath: dir,
  }));
  const catalogFile = path.join(dir, 'route-catalog.json');
  const entry = (key, th) => ({ key, label: `Session ${key}`, chatId, userId: chatId, threadId: th, enabled: true });
  const writeCatalog = (revision, routes) => fs.writeFile(catalogFile, JSON.stringify({ schemaVersion: 1, revision, routes }));

  const updates = [update(5, 'previous')];
  const sends = [];
  const turns = [];
  const deps = {
    env: { [tokenRef]: token }, out: () => {}, acquire: async () => ({ release: async () => {} }),
    fetch: async (target, call) => {
      const url = new URL(target);
      const body = JSON.parse(call.body);
      if (url.pathname.endsWith('/getUpdates')) {
        const batch = body.offset === -1 ? updates.slice(-1) : updates.filter(x => x.update_id >= body.offset);
        return new Response(JSON.stringify({ ok: true, result: batch }));
      }
      sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 17 } }));
    },
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stdin = new EventEmitter();
      child.stdin.end = () => {}; child.kill = () => true;
      let thread = null;
      const send = msg => setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n')));
      child.stdin.write = value => {
        const m = JSON.parse(value);
        if (m.method === 'initialize') send({ id: m.id, result: {} });
        if (m.method === 'thread/resume') { thread = m.params.threadId; send({ id: m.id, result: { thread: { id: thread } } }); }
        if (m.method === 'turn/start') {
          turns.push({ thread, text: m.params.input[0].text });
          send({ id: m.id, result: { turn: { id: 'turn-x' } } });
          send({ method: 'item/completed', params: { threadId: thread, turnId: 'turn-x', item: { type: 'agentMessage', id: 'm1', text: `from ${thread}` } } });
          send({ method: 'turn/completed', params: { threadId: thread, turn: { id: 'turn-x', status: 'completed' } } });
        }
        return true;
      };
      return child;
    },
  };
  const args = ['--state-dir', dir];
  assert.equal(await main([...args, '--enroll'], deps), 0);

  await writeCatalog(1, [entry('t1', 'thread-t1'), entry('t2', 'thread-t2')]);
  updates.push(update(6, '/route t1'), update(7, 'one'), update(8, '/route t2'), update(9, 'two'));
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.deepEqual(turns, [{ thread: 'thread-t1', text: 'one' }, { thread: 'thread-t2', text: 'two' }]);
  assert.deepEqual(sends.map(s => s.chat_id), [chatId, chatId, chatId, chatId]);
  assert.equal(turns.some(x => x.thread === threadId), false); // the enrolled thread is never used silently

  updates.push(update(10, 'after restart'));
  assert.equal(await main([...args, '--once'], deps), 0);
  assert.deepEqual(turns.at(-1), { thread: 'thread-t2', text: 'after restart' });
  assert.equal(turns.length, 3);

  // removed catalog after use: fail closed, no fallback to the enrolled thread
  await fs.rm(catalogFile);
  updates.push(update(11, 'must not run'));
  assert.equal(await main([...args, '--once'], deps), 1);
  assert.equal(turns.length, 3);
  // a catalog naming an unenrolled chat is refused
  await writeCatalog(2, [{ ...entry('t1', 'thread-t1'), chatId: 999, userId: 999 }]);
  assert.equal(await main([...args, '--once'], deps), 1);
  assert.equal(turns.length, 3);
});
