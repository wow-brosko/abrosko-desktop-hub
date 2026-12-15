'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { CodexAppServerAdapter } = require('./app-server.cjs');
const { accountFingerprint, accountFingerprintFromAccount } = require('../../packages/runtime/automation-facts.cjs');

const T = 'thread-1', U = 'turn-1';
const ok = (id, result) => ({ id, result });
const agent = (text, threadId = T, turnId = U) => ({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
const tool = () => ({ method: 'item/completed', params: { threadId: T, turnId: U, item: { type: 'commandExecution', command: 'secret' } } });
const done = (status = 'completed', threadId = T, id = U) => ({ method: 'turn/completed', params: { threadId, turn: { id, status } } });

// Scripted fake channel. script(msg, api) is called for each client message.
function harness(script, opts = {}) {
  const sent = [];
  let handlers, closed = 0;
  const api = { emit: m => setImmediate(() => handlers.onMessage(m)), emitNow: m => handlers.onMessage(m), close: () => handlers.onClose() };
  const channel = {
    setHandlers: h => { handlers = h; },
    send: m => { sent.push(m); script(m, api); },
    close: () => { closed++; }
  };
  const adapter = new CodexAppServerAdapter({ channelFactory: () => channel, timeoutMs: 200, ...opts });
  return { adapter, sent, closed: () => closed };
}
const happy = (extra = (m, api) => {}) => (m, api) => {
  if (m.method === 'initialize') api.emit(ok(m.id, {}));
  else if (m.method === 'thread/resume') api.emit(ok(m.id, { thread: { id: T } }));
  else if (m.method === 'turn/start') extra(m, api);
};
const fails = async (p, code, phase) => {
  await assert.rejects(p, e => { assert.equal(e.code, code); assert.equal(e.message, code); if (phase) assert.equal(e.phase, phase); return true; });
};

test('happy path: protocol order, exact input, only agentMessage text', async () => {
  const h = harness(happy((m, api) => {
    api.emit(ok(m.id, { turn: { id: U } }));
    api.emit(tool()); api.emit(agent('hello')); api.emit(done());
  }));
  assert.deepEqual(await h.adapter.runTurn({ threadId: T, text: 'hi' }), { turnId: U, text: 'hello' });
  assert.deepEqual(h.sent.map(m => m.method), ['initialize', 'initialized', 'thread/resume', 'turn/start']);
  assert.deepEqual(h.sent[3].params, {
    threadId: T, input: [{ type: 'text', text: 'hi', text_elements: [] }],
    approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
  });
  assert.equal(h.closed(), 1);
});

test('profile mode preserves Codex policies and still denies requests for approval', async () => {
  const approval = { id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: T, turnId: U } };
  const h = harness(happy((m, api) => {
    api.emit(ok(m.id, { turn: { id: U } }));
    api.emit(approval); api.emit(agent('done')); api.emit(done());
  }), { executionMode: 'profile' });
  await h.adapter.runTurn({ threadId: T, text: 'sample' });
  const start = h.sent.find(m => m.method === 'turn/start');
  assert.equal(Object.hasOwn(start.params, 'sandboxPolicy'), false);
  assert.equal(Object.hasOwn(start.params, 'approvalPolicy'), false);
  assert.deepEqual(h.sent.find(m => m.id === approval.id), { id: 99, result: { decision: 'decline' } });
});

test('continuation starts only after the latest interrupted turn, account, quota and local selection agree', async () => {
  const expectedTurnId = 'interrupted-turn';
  for (const mismatch of [null, 'email', 'newer', 'account', 'quota', 'active', 'local', 'activity-event']) {
    const h = harness((m, api) => {
      const responses = {
        initialize: {},
        'thread/resume': { thread: { id: T } },
        'account/read': mismatch === 'email' ? { account: { type: 'chatgpt', email: 'example@invalid.test' } }
          : { account: { type: 'chatgpt' }, userId: mismatch === 'account' ? 'other-user' : 'fixture-user' },
        'account/rateLimits/read': { rateLimits: { primary: { usedPercent: mismatch === 'quota' ? 100 : 10 }, secondary: { usedPercent: 20 } } },
        'thread/list': { data: [{ id: T }] },
        'thread/read': { thread: { id: T, status: { type: mismatch === 'active' ? 'active' : 'idle' } } },
        'thread/turns/list': { data: [{ id: mismatch === 'newer' ? 'manual-turn' : expectedTurnId,
          status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } }] },
        'turn/start': { turn: { id: U } }
      };
      if (m.method === 'thread/turns/list' && mismatch === 'activity-event') {
        api.emit({ method: 'thread/status/changed', params: { threadId: T, status: { type: 'active' } } });
      }
      if (responses[m.method]) api.emit(ok(m.id, responses[m.method]));
      if (m.method === 'turn/start') { api.emit(agent('continued')); api.emit(done()); }
    }, { executionMode: 'profile' });
    const shouldStart = mismatch === null || mismatch === 'email';
    const request = h.adapter.runTurn({ threadId: T, text: 'continue', continuation: {
      expectedTurnId, account: mismatch === 'email'
        ? accountFingerprintFromAccount({ type: 'chatgpt', email: 'EXAMPLE@invalid.test' }) : accountFingerprint('fixture-user'),
      permitted: () => mismatch !== 'local'
    } });
    if (!shouldStart) await fails(request, mismatch === 'activity-event' ? 'codex_continuation_conflict' : 'codex_continuation_refused', 'before_start');
    else assert.equal((await request).text, 'continued');
    const start = h.sent.find((m) => m.method === 'turn/start');
    assert.equal(Boolean(start), shouldStart);
    if (start) {
      assert.equal(h.sent.at(-2).method, 'thread/turns/list');
      assert.equal(Object.hasOwn(start.params, 'approvalPolicy'), false);
    }
  }
});

test('notifications preceding the turn/start response are honored', async () => {
  const h = harness(happy((m, api) => {
    api.emitNow(agent('early')); api.emitNow(done());
    api.emit(ok(m.id, { turn: { id: U } }));
  }));
  assert.deepEqual(await h.adapter.runTurn({ threadId: T, text: 'hi' }), { turnId: U, text: 'early' });
});

test('wrong-thread and wrong-turn events are ignored', async () => {
  const h = harness(happy((m, api) => {
    api.emit(ok(m.id, { turn: { id: U } }));
    api.emit(agent('other thread', 'thread-x')); api.emit(done('completed', 'thread-x'));
    api.emit(agent('other turn', T, 'turn-x')); api.emit(done('completed', T, 'turn-x'));
    api.emit(agent('mine')); api.emit(done());
  }));
  assert.equal((await h.adapter.runTurn({ threadId: T, text: 'hi' })).text, 'mine');
});

test('thread mismatch on resume fails before any turn/start', async () => {
  const h = harness((m, api) => {
    if (m.method === 'initialize') api.emit(ok(m.id, {}));
    else if (m.method === 'thread/resume') api.emit(ok(m.id, { thread: { id: 'other' } }));
  });
  await fails(h.adapter.runTurn({ threadId: T, text: 'hi' }), 'codex_thread_mismatch', 'before_start');
  assert.equal(h.sent.some(m => m.method === 'turn/start'), false);
});

test('failed or interrupted turn is an error; accepted phase reported', async () => {
  for (const [status, code] of [['failed', 'codex_turn_failed'], ['interrupted', 'codex_turn_interrupted']]) {
    const h = harness(happy((m, api) => { api.emit(ok(m.id, { turn: { id: U } })); api.emit(agent('partial')); api.emit(done(status)); }));
    await fails(h.adapter.runTurn({ threadId: T, text: 'hi' }), code, 'observed');
  }
});

test('turn/start rpc error and close before response are not retried and are ambiguous/failed', async () => {
  let starts = 0;
  const h = harness(happy((m, api) => { starts++; api.emit({ id: m.id, error: { code: 1, message: 'SECRET payload' } }); }));
  await assert.rejects(h.adapter.runTurn({ threadId: T, text: 'hi' }), e => { assert.equal(e.code, 'codex_rpc_error'); assert.equal(e.phase, 'start_unconfirmed'); assert.equal(e.accepted, false); assert.equal(JSON.stringify(e).includes('SECRET'), false); return true; });
  const h2 = harness(happy((m, api) => api.close()));
  await fails(h2.adapter.runTurn({ threadId: T, text: 'hi' }), 'codex_channel_closed', 'start_unconfirmed');
  assert.equal(starts, 1);
  assert.equal(h2.sent.filter(m => m.method === 'turn/start').length, 1);
});

test('termination after acceptance fails with accepted phase', async () => {
  const h = harness(happy((m, api) => { api.emit(ok(m.id, { turn: { id: U } })); setTimeout(() => api.close(), 5); }));
  await assert.rejects(h.adapter.runTurn({ threadId: T, text: 'hi' }), e => { assert.equal(e.code, 'codex_channel_closed'); assert.equal(e.accepted, true); return true; });
});

test('timeout closes channel', async () => {
  const h = harness(happy(() => {}), { timeoutMs: 20 });
  await fails(h.adapter.runTurn({ threadId: T, text: 'hi' }), 'codex_timeout', 'start_unconfirmed');
  assert.equal(h.closed(), 1);
});

test('approval requests are declined, never approved; unknown requests fail closed', async () => {
  const h = harness(happy((m, api) => {
    api.emit(ok(m.id, { turn: { id: U } }));
    api.emit({ method: 'item/commandExecution/requestApproval', id: 'a1', params: { command: 'rm -rf' } });
    api.emit({ method: 'item/fileChange/requestApproval', id: 'a2', params: {} });
    api.emit({ method: 'mcpServer/elicitation/request', id: 'a3', params: {} });
    api.emit(agent('ok')); api.emit(done());
  }));
  await h.adapter.runTurn({ threadId: T, text: 'hi' });
  const replies = h.sent.filter(m => !m.method);
  assert.deepEqual(replies.map(r => r.id), ['a1', 'a2', 'a3']);
  assert.deepEqual(replies.map(r => r.result), [{ decision: 'decline' }, { decision: 'decline' }, { action: 'decline' }]);
  assert.equal(JSON.stringify(h.sent).includes('accept'), false);

  const h2 = harness(happy((m, api) => { api.emit(ok(m.id, { turn: { id: U } })); api.emit({ method: 'tool/requestUserInput', id: 'q', params: {} }); }));
  await fails(h2.adapter.runTurn({ threadId: T, text: 'hi' }), 'codex_unsupported_request');
  assert.ok(h2.sent.find(m => m.id === 'q').error);
});

test('output and input are bounded', async () => {
  const h = harness(happy((m, api) => { api.emit(ok(m.id, { turn: { id: U } })); api.emit(agent('x'.repeat(50))); api.emit(done()); }), { maxOutputBytes: 10 });
  await fails(h.adapter.runTurn({ threadId: T, text: 'hi' }), 'codex_output_too_large');
  const h2 = harness(happy(), { maxInputBytes: 3 });
  await fails(h2.adapter.runTurn({ threadId: T, text: 'toolong' }), 'codex_input_invalid', 'before_start');
  assert.equal(h2.sent.length, 0);
});

test('default spawn: absolute path, fixed args, no shell, no secrets in errors', async () => {
  assert.throws(() => new CodexAppServerAdapter({ codexPath: 'codex' }), e => e.code === 'codex_path_invalid');
  const exe = path.resolve(path.sep, 'synthetic', 'codex.exe');
  let call;
  const spawn = (file, args, opts) => {
    call = { file, args, opts };
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdin = new EventEmitter();
    child.stdin.write = line => {
      const m = JSON.parse(line);
      const out = r => setImmediate(() => child.stdout.emit('data', Buffer.from(JSON.stringify(r) + '\n')));
      if (m.method === 'initialize') out(ok(m.id, {}));
      else if (m.method === 'thread/resume') out(ok(m.id, { thread: { id: T } }));
      else if (m.method === 'turn/start') setImmediate(() => child.stdout.emit('data', Buffer.from([ok(m.id, { turn: { id: U } }), agent('hey'), done()].map(x => JSON.stringify(x)).join('\n') + '\n')));
    };
    child.stdin.end = () => {}; child.kill = () => {};
    return child;
  };
  const a = new CodexAppServerAdapter({ codexPath: exe, spawn, timeoutMs: 500 });
  assert.deepEqual(await a.runTurn({ threadId: T, text: 'hi' }), { turnId: U, text: 'hey' });
  assert.equal(call.file, exe);
  assert.deepEqual(call.args, ['app-server']);
  assert.equal(call.opts.shell, false);
  assert.notEqual(call.opts.env, process.env);
  assert.equal(call.opts.stdio[2], 'ignore');
});

test('direct adapter uses the same fixed allowlist for a supplied environment', async () => {
  const exe = path.resolve(path.sep, 'synthetic', 'codex.exe');
  let env;
  const spawn = (_exe, _args, opts) => {
    env = opts.env;
    throw new Error('test spawn refused');
  };
  const adapter = new CodexAppServerAdapter({ codexPath: exe, spawn, codexEnv: { PATH: 'synthetic-bin', OTHER_SECRET: 'synthetic', CODEX_HOME: path.dirname(exe) } });
  await assert.rejects(adapter.runTurn({ threadId: 'sandbox-thread', text: 'sample' }), { code: 'codex_spawn_failed' });
  assert.deepEqual(env, { PATH: 'synthetic-bin' });
});

test('default launch env is an allowlist: no full process.env, CODEX_HOME only from config, credentials filtered', async () => {
  const SENT = 'SYNTHETIC_PARENT_SENTINEL';
  const names = ['HUB_SYNTHETIC_SECRET', 'CODEX_HOME', 'TMP', 'LANG'];
  const saved = names.map(name => process.env[name]);
  process.env.HUB_SYNTHETIC_SECRET = SENT;
  process.env.CODEX_HOME = path.resolve(path.sep, 'synthetic', 'inherited-home');
  process.env.TMP = 'x ghp_' + 'S'.repeat(36);
  process.env.LANG = 'C';
  try {
    const home = path.resolve(path.sep, 'synthetic', 'dedicated-home');
    let env;
    const spawn = (f, a, o) => { env = o.env; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stdin = new EventEmitter(); c.stdin.write = () => {}; c.stdin.end = () => {}; c.kill = () => {}; return c; };
    const exe = path.resolve(path.sep, 'synthetic', 'codex.exe');
    const a = new CodexAppServerAdapter({ codexPath: exe, codexHome: home, spawn, timeoutMs: 50 });
    await a.runTurn({ threadId: T, text: 'hi' }).catch(() => {});
    assert.equal(env.HUB_SYNTHETIC_SECRET, undefined);
    assert.equal(env.TMP, undefined);
    assert.equal(env.LANG, 'C');
    assert.equal(env.CODEX_HOME, home);
    const b = new CodexAppServerAdapter({ codexPath: exe, spawn, timeoutMs: 50 });
    await b.runTurn({ threadId: T, text: 'hi' }).catch(() => {});
    assert.equal(env.CODEX_HOME, undefined);
  } finally {
    for (const [i, name] of names.entries()) {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    }
  }
});

test('spawn failure surfaces only a fixed code, never the thrown detail', async () => {
  const SENT = 'SYNTHETIC_ERR_SENTINEL';
  const a = new CodexAppServerAdapter({ codexPath: path.resolve(path.sep, 'x', 'codex.exe'), spawn: () => { throw new Error(SENT); } });
  const e = await a.runTurn({ threadId: T, text: 'hi' }).catch(x => x);
  assert.equal(e.code, 'codex_spawn_failed');
  assert.ok(!JSON.stringify(e).includes(SENT) && !String(e.stack).includes(SENT));
});
