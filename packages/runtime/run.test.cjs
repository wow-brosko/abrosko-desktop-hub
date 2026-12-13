'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, parseArgs, childEnv } = require('./run.cjs');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
const ABS = path.resolve(os.tmpdir(), 'fake-codex.exe');

function fixture({ settings = {}, route = {}, raw } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-fx-'));
  const s = {
    schemaVersion: 1,
    delivery: { enabled: true },
    routes: {
      telegram: { enabled: true, routeKey: 'tg-main', tokenRef: 'TG_FIXTURE_TOKEN' },
      codex: { enabled: true, routeKey: 'cx-main' }
    },
    ...settings
  };
  fs.writeFileSync(path.join(dir, 'settings.json'), raw !== undefined ? raw : JSON.stringify(s));
  if (route !== null) {
    fs.writeFileSync(path.join(dir, 'bridge-route.json'), JSON.stringify({
      schemaVersion: 1, telegramRouteKey: 'tg-main', codexRouteKey: 'cx-main',
      chatId: 111, userId: 111, threadId: 'thread-1', codexPath: ABS, workspacePath: dir, ...route
    }));
  }
  return dir;
}

function harness(extra = {}) {
  const h = { lines: [], ticks: 0, closed: 0, bridgeArgs: null, botArgs: null, locks: [], released: 0, adapterArgs: null, order: [] };
  h.deps = {
    env: { TG_FIXTURE_TOKEN: TOKEN, PATH: 'x', TELEGRAM_BOT_TOKEN: 'leak' },
    out: (l) => h.lines.push(l),
    createBot: (a) => { h.botArgs = a; h.order.push('bot'); return { getUpdates() {}, sendMessage() {} }; },
    createBridge: (a) => {
      h.bridgeArgs = a; h.order.push('bridge');
      return { tick: async () => { h.ticks++; h.order.push('tick'); }, close: async () => { h.closed++; } };
    },
    CodexAppServerAdapter: class { constructor(a) { h.adapterArgs = a; } async runTurn() {} },
    acquire: async (ep) => { h.locks.push(ep); h.order.push('lock'); return { release: async () => { h.released++; } }; },
    sleep: async () => {},
    ...extra
  };
  return h;
}

test('parseArgs requires absolute --state-dir, rejects unknown and conflicting flags', () => {
  assert.throws(() => parseArgs([]), { code: 'usage' });
  assert.throws(() => parseArgs(['--state-dir', 'rel']), { code: 'usage' });
  assert.throws(() => parseArgs(['--state-dir', ABS, '--token', 'x']), { code: 'usage' });
  assert.throws(() => parseArgs(['--state-dir', ABS, '--enroll', '--once']), { code: 'usage' });
  assert.equal(parseArgs(['--state-dir', ABS, '--once']).once, true);
});

test('--once: valid fixture takes both locks before any bot use and ticks once', async () => {
  const dir = fixture();
  const h = harness();
  const code = await main(['--state-dir', dir, '--once'], h.deps);
  assert.equal(code, 0);
  assert.equal(h.ticks, 1);
  assert.equal(h.locks.length, 2);
  assert.notEqual(h.locks[0], h.locks[1]);
  assert.deepEqual(h.order.slice(0, 3), ['lock', 'lock', 'bot']);
  assert.equal(h.bridgeArgs.enroll, false);
  assert.deepEqual(h.bridgeArgs.route, { chatId: 111, userId: 111, threadId: 'thread-1', botId: '123456' });
  assert.equal(h.bridgeArgs.file, path.join(dir, 'telegram-codex.sqlite'));
  assert.equal(h.botArgs.token, TOKEN);
  assert.equal(h.closed, 1);
  assert.equal(h.released, 2);
  assert.deepEqual(h.lines, ['once_ok']);
});

test('--check validates settings without starting a transport or acquiring worker locks', async () => {
  const dir = fixture();
  const h = harness();
  assert.equal(await main(['--state-dir', dir, '--check'], h.deps), 0);
  assert.deepEqual(h.lines, ['config_ok']);
  assert.equal(h.locks.length, 0);
  assert.equal(h.botArgs, null);
});

test('--enroll passes enroll=true and ticks once', async () => {
  const dir = fixture();
  const h = harness();
  assert.equal(await main(['--state-dir', dir, '--enroll'], h.deps), 0);
  assert.equal(h.bridgeArgs.enroll, true);
  assert.equal(h.ticks, 1);
  assert.deepEqual(h.lines, ['enrolled']);
});

test('bot-id lock is shared across state dirs; dir lock differs', async () => {
  const a = harness(), b = harness();
  await main(['--state-dir', fixture(), '--once'], a.deps);
  await main(['--state-dir', fixture(), '--once'], b.deps);
  assert.notEqual(a.locks[0], b.locks[0]);
  assert.equal(a.locks[1], b.locks[1]);
});

test('lock failure: nothing created or polled, locks released', async () => {
  const dir = fixture();
  let n = 0;
  const h = harness({ acquire: async () => { if (++n === 2) throw new Error('busy'); return { release: async () => { h.released++; } }; } });
  assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 1);
  assert.equal(h.botArgs, null);
  assert.equal(h.bridgeArgs, null);
  assert.equal(h.released, 1);
  assert.deepEqual(h.lines, ['error lock_unavailable']);
});

const refusals = [
  ['delivery disabled', { settings: { delivery: { enabled: false } } }, 'delivery_disabled'],
  ['telegram disabled', { settings: { routes: { telegram: { enabled: false, routeKey: 'tg-main', tokenRef: 'TG_FIXTURE_TOKEN' }, codex: { enabled: true, routeKey: 'cx-main' } } } }, 'telegram_disabled'],
  ['codex disabled', { settings: { routes: { telegram: { enabled: true, routeKey: 'tg-main', tokenRef: 'TG_FIXTURE_TOKEN' }, codex: { enabled: false, routeKey: 'cx-main' } } } }, 'codex_disabled'],
  ['enabled truthy string', { settings: { delivery: { enabled: 'true' } } }, 'delivery_disabled'],
  ['wrong schema', { settings: { schemaVersion: 2 } }, 'settings_schema'],
  ['telegram key mismatch', { route: { telegramRouteKey: 'other' } }, 'route_mismatch'],
  ['codex key mismatch', { route: { codexRouteKey: 'CX-MAIN' } }, 'route_mismatch'],
  ['route missing', { route: null }, 'file_missing'],
  ['route schema', { route: { schemaVersion: 99 } }, 'route_schema'],
  ['mixed route schemas', { route: { schemaVersion: 2 } }, 'route_invalid'],
  ['invalid execution mode', { route: { executionMode: 'unrestricted' } }, 'execution_mode_invalid'],
  ['profile mode missing Codex home', { route: { executionMode: 'profile' } }, 'execution_mode_invalid'],
  ['negative chat', { route: { chatId: -5 } }, 'route_invalid'],
  ['relative codex path', { route: { codexPath: 'codex' } }, 'route_invalid'],
  ['relative workspace', { route: { workspacePath: 'ws' } }, 'route_invalid'],
  ['invalid json', { raw: '{nope' }, 'json_invalid'],
  ['oversized settings', { raw: ' '.repeat(70 * 1024) }, 'file_too_large']
];
for (const [name, fx, code] of refusals) {
  test(`refuses: ${name} (no locks, bot, bridge or output beyond code)`, async () => {
    const dir = fixture(fx);
    const h = harness();
    assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 2);
    assert.deepEqual(h.lines, [`error ${code}`]);
    assert.equal(h.locks.length, 0);
    assert.equal(h.botArgs, null);
    assert.equal(h.bridgeArgs, null);
  });
}

test('token only from env named by tokenRef; missing or malformed refuses; argv token impossible', async () => {
  const dir = fixture();
  let h = harness();
  delete h.deps.env.TG_FIXTURE_TOKEN;
  assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 2);
  assert.deepEqual(h.lines, ['error token_missing']);
  h = harness();
  h.deps.env.TG_FIXTURE_TOKEN = 'garbage';
  assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 2);
  // tokenRef that looks like a pasted token is refused
  const bad = fixture({ settings: { routes: { telegram: { enabled: true, routeKey: 'tg-main', tokenRef: TOKEN }, codex: { enabled: true, routeKey: 'cx-main' } } } });
  h = harness();
  assert.equal(await main(['--state-dir', bad, '--once'], h.deps), 2);
  assert.deepEqual(h.lines, ['error token_ref_invalid']);
});

test('output never contains token, ids, thread, or paths', async () => {
  const dir = fixture();
  const h = harness({ createBridge: () => ({ tick: async () => { throw Object.assign(new Error(`${TOKEN} ${dir}`), {}); }, close: async () => {} }) });
  await main(['--state-dir', dir, '--once'], h.deps);
  const all = h.lines.join('\n');
  for (const s of [TOKEN, dir, 'thread-1', '111', 'tg-main', ABS]) assert.ok(!all.includes(s));
  assert.deepEqual(h.lines, ['error internal_error']);
});

test('codex adapter gets scrubbed env (no token, no telegram vars), dedicated home and workspace', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ws-'));
  const home = path.resolve(os.tmpdir(), 'dedicated-codex-home');
  const dir = fixture({ route: { codexHome: home, workspacePath: ws } });
  const h = harness();
  const spawned = [];
  h.deps.spawn = (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return {}; };
  h.deps.CodexAppServerAdapter = class {
    constructor(a) { h.adapterArgs = a; a.spawn('c', ['app-server'], { env: { HUB_UNRELATED_SECRET: 'synthetic secret' } }); }
  };
  assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 0);
  const env = h.adapterArgs.codexEnv;
  assert.equal(env.TG_FIXTURE_TOKEN, undefined);
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.PATH, 'x');
  assert.equal(env.CODEX_HOME, home);
  assert.equal(h.adapterArgs.codexPath, ABS);
  assert.ok(spawned[0].opts.env === env, 'spawn uses the filtered environment');
  assert.equal(spawned[0].opts.cwd, ws);
});

test('childEnv drops values embedding the token', () => {
  const env = childEnv({ Path: `x${TOKEN}y`, TEMP: 'test-temp', HUB_UNRELATED_SECRET: 'synthetic secret' }, { tokenRef: 'T', token: TOKEN });
  assert.deepEqual(env, { TEMP: 'test-temp' });
});

test('childEnv drops generic credential-looking values and inherited CODEX_HOME (synthetic)', () => {
  const env = childEnv({
    TEMP: 'ok', TMP: 'v ghp_' + 'S'.repeat(36), HOME: 'https://u:' + 'synthpw@example.invalid/', CODEX_HOME: '/synthetic/inherited', T: TOKEN
  }, { tokenRef: 'T', token: TOKEN });
  assert.deepEqual(env, { TEMP: 'ok' });
});

test('missing workspace directory refuses before locks', async () => {
  const dir = fixture({ route: { workspacePath: path.resolve(os.tmpdir(), 'no-such-ws-dir-xyz') } });
  const h = harness();
  assert.equal(await main(['--state-dir', dir, '--once'], h.deps), 2);
  assert.deepEqual(h.lines, ['error workspace_invalid']);
  assert.equal(h.locks.length, 0);
});

test('worker: reloads settings each cycle, pauses without polling when invalid, resumes, stops on abort', async () => {
  const dir = fixture();
  const settingsFile = path.join(dir, 'settings.json');
  const good = fs.readFileSync(settingsFile, 'utf8');
  const ac = new AbortController();
  const h = harness();
  const sleeps = [];
  let cycle = 0;
  h.deps.signal = ac.signal;
  h.deps.delays = { pollMs: 5, errorMs: 7, pausedMs: 9 };
  h.deps.sleep = async (ms) => {
    sleeps.push(ms);
    cycle++;
    if (cycle === 1) fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(good), delivery: { enabled: false } }));
    if (cycle === 2) fs.writeFileSync(settingsFile, good);
    if (cycle === 3) ac.abort();
  };
  assert.equal(await main(['--state-dir', dir], h.deps), 0);
  assert.equal(h.ticks, 2); // cycle 0 and cycle 2; paused cycle did not tick
  assert.deepEqual(sleeps, [5, 9, 5]);
  assert.deepEqual(h.lines, ['running', 'paused delivery_disabled', 'running', 'stopped']);
  assert.equal(h.bridgeArgs.enroll, false); // never silent re-enroll
  assert.equal(h.closed, 1);
  assert.equal(h.released, 2);
});

test('worker: tick error backs off with a code only and continues; changed route stops the worker', async () => {
  const dir = fixture();
  const ac = new AbortController();
  let fails = 1;
  const h = harness({
    signal: ac.signal,
    delays: { pollMs: 1, errorMs: 3, pausedMs: 1 },
    createBridge: () => ({
      tick: async () => { if (fails-- > 0) { const e = new Error('network'); e.code = 'network'; throw e; } },
      close: async () => { h.closed++; }
    })
  });
  const sleeps = [];
  let n = 0;
  h.deps.sleep = async (ms) => {
    sleeps.push(ms);
    if (++n === 2) {
      const r = path.join(dir, 'bridge-route.json');
      fs.writeFileSync(r, JSON.stringify({ ...JSON.parse(fs.readFileSync(r, 'utf8')), threadId: 'thread-2' }));
    }
  };
  assert.equal(await main(['--state-dir', dir], h.deps), 1);
  assert.deepEqual(sleeps, [3, 1]);
  assert.deepEqual(h.lines, ['running', 'retry network', 'running', 'error config_changed']);
  assert.equal(h.released, 2);
});
