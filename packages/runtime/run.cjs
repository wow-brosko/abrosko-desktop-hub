'use strict';
// Standalone Telegram <-> Codex entry point with one bot and explicitly enrolled routes.
//
//   node run.cjs --state-dir <abs dir> [--enroll | --once]
//
// Fail-closed rules:
//  - Nothing is polled, spawned or printed (beyond a fixed error code) until native settings.json
//    (schemaVersion 1) validates: delivery.enabled, routes.telegram.enabled and routes.codex.enabled all === true,
//    and both route keys exactly equal the keys in the local private bridge-route.json.
//  - The bot token is read only from the environment variable named by routes.telegram.tokenRef; never from
//    argv or JSON, and it is removed from the environment handed to the Codex child.
//  - Locks (state dir + bot id) are both held before the first getUpdates call.
//  - Enrollment happens only with an explicit --enroll, once. A missing/lost enrollment is an error, never a
//    silent re-enroll.
//  - Output is limited to fixed lowercase codes. No names, paths, ids or message text are ever printed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { createStatusReporter } = require('../../adapters/codex/connector-status.cjs');
const { buildChildEnv } = require('./child-env.cjs');
const { readCatalogRaw, CATALOG_CODES } = require('./route-catalog.cjs');

const SETTINGS_FILE = 'settings.json';
const ROUTE_FILE = 'bridge-route.json';
const DB_FILE = 'telegram-codex.sqlite';
const MAX_JSON_BYTES = 64 * 1024;
const MAX_ROUTES = 8;
const ROUTE_KEY = /^[A-Za-z0-9._:-]{1,100}$/;
const TOKEN_REF = /^[A-Za-z_][A-Za-z0-9_.-]{0,47}$/;
const DEFAULT_DELAYS = { pollMs: 2000, errorMs: 10000, pausedMs: 10000 };
const CODEX_SYSTEM_ENV = new Set([
  'path', 'pathext', 'systemroot', 'windir', 'systemdrive', 'comspec',
  'temp', 'tmp', 'tmpdir', 'localappdata', 'appdata', 'userprofile', 'homedrive', 'homepath', 'home',
  'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
  'commonprogramfiles', 'commonprogramfiles(x86)', 'commonprogramw6432',
  'processor_architecture', 'number_of_processors', 'lang', 'lc_all', 'lc_ctype', 'term'
]);

function fail(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}
const WORKER_ERROR_CODES = new Set([
  'already_enrolled_or_state_lost', 'api_error', 'bad_bot', 'bad_codex', 'bad_file', 'bad_json',
  'bad_offset', 'bad_response', 'bad_result', 'bad_route', 'bad_send', 'bad_token', 'closed',
  'codex_disabled', 'config_changed', 'delivery_disabled', 'enrollment_required', 'execution_mode_invalid',
  'fence_missing', 'file_invalid', 'file_missing', 'file_too_large', 'file_unreadable', 'http_4xx',
  'http_error', 'internal_error', 'json_invalid', 'lock_unavailable', 'network', 'no_fetch',
  'offset_invalid', 'route_invalid', 'route_key_invalid', 'route_mismatch', 'route_schema',
  'settings_invalid', 'settings_schema', 'state_lost', 'telegram_disabled', 'token_missing',
  'token_ref_invalid', 'too_large', 'usage', 'workspace_invalid'
]);
const safeCode = (e) => (WORKER_ERROR_CODES.has(e?.code) || CATALOG_CODES.has(e?.code) ? e.code : 'internal_error');
const isPosId = (n) => Number.isSafeInteger(n) && n > 0;
const isAbs = (p) => typeof p === 'string' && p.length > 0 && p.length <= 1024 && !p.includes('\0') && path.isAbsolute(p);

// ---------- args ----------
function parseArgs(argv) {
  const opts = { stateDir: null, enroll: false, once: false, check: false };
  if (!Array.isArray(argv)) throw fail('usage');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--enroll') opts.enroll = true;
    else if (a === '--once') opts.once = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--state-dir') {
      if (opts.stateDir !== null || i + 1 >= argv.length) throw fail('usage');
      opts.stateDir = argv[++i];
    } else if (typeof a === 'string' && a.startsWith('--state-dir=')) {
      if (opts.stateDir !== null) throw fail('usage');
      opts.stateDir = a.slice('--state-dir='.length);
    } else throw fail('usage');
  }
  if ([opts.enroll, opts.once, opts.check].filter(Boolean).length > 1) throw fail('usage');
  if (!isAbs(opts.stateDir)) throw fail('usage');
  opts.stateDir = path.resolve(opts.stateDir);
  return opts;
}

// ---------- bounded local reads ----------
function readJson(file) {
  let st;
  try { st = fs.lstatSync(file); } catch { throw fail('file_missing'); }
  if (!st.isFile()) throw fail('file_invalid'); // also rejects symlinks
  if (st.size > MAX_JSON_BYTES) throw fail('file_too_large');
  let text;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(MAX_JSON_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_JSON_BYTES) throw fail('file_too_large');
    text = buf.toString('utf8', 0, n);
  } catch (e) {
    throw e && e.code === 'file_too_large' ? e : fail('file_unreadable');
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignored */ }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let v;
  try { v = JSON.parse(text); } catch { throw fail('json_invalid'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail('json_invalid');
  return v;
}
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

// Validates settings + route and returns the resolved config (never printed).
function loadConfig(stateDir, env) {
  const s = readJson(path.join(stateDir, SETTINGS_FILE));
  if (s.schemaVersion !== 1) throw fail('settings_schema');
  const delivery = obj(s.delivery);
  const routes = obj(s.routes);
  const tg = routes && obj(routes.telegram);
  const cx = routes && obj(routes.codex);
  if (!delivery || !tg || !cx) throw fail('settings_invalid');
  if (delivery.enabled !== true) throw fail('delivery_disabled');
  if (tg.enabled !== true) throw fail('telegram_disabled');
  if (cx.enabled !== true) throw fail('codex_disabled');
  if (typeof tg.routeKey !== 'string' || !ROUTE_KEY.test(tg.routeKey)
    || typeof cx.routeKey !== 'string' || !ROUTE_KEY.test(cx.routeKey)) throw fail('route_key_invalid');
  if (typeof tg.tokenRef !== 'string' || !TOKEN_REF.test(tg.tokenRef)) throw fail('token_ref_invalid');

  const r = readJson(path.join(stateDir, ROUTE_FILE));
  // schemaVersion 1: one fixed route (unchanged). schemaVersion 2: explicit opt-in list of private-chat routes
  // sharing one bot, one codex executable/workspace; it needs its own fresh enrollment (see docs).
  if (r.schemaVersion !== 1 && r.schemaVersion !== 2) throw fail('route_schema');
  if (r.telegramRouteKey !== tg.routeKey || r.codexRouteKey !== cx.routeKey) throw fail('route_mismatch');
  const okThread = (t) => typeof t === 'string' && !!t.trim() && t.length <= 256;
  let multi = null;
  if (r.schemaVersion === 1) {
    if (!isPosId(r.chatId) || !isPosId(r.userId)) throw fail('route_invalid');
    if (!okThread(r.threadId)) throw fail('route_invalid');
  } else {
    if (r.chatId !== undefined || r.userId !== undefined || r.threadId !== undefined) throw fail('route_invalid');
    if (!Array.isArray(r.routes) || r.routes.length < 1 || r.routes.length > MAX_ROUTES) throw fail('route_invalid');
    multi = r.routes.map((x) => {
      const o = obj(x);
      if (!o || !isPosId(o.chatId) || !isPosId(o.userId) || !okThread(o.threadId)) throw fail('route_invalid');
      return { chatId: o.chatId, userId: o.userId, threadId: o.threadId };
    });
    if (new Set(multi.map((x) => x.chatId)).size !== multi.length
      || new Set(multi.map((x) => x.threadId)).size !== multi.length) throw fail('route_invalid');
    multi.sort((a, b) => a.chatId - b.chatId || a.userId - b.userId || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
  }
  if (!isAbs(r.codexPath) || !isAbs(r.workspacePath) || (r.codexHome !== undefined && !isAbs(r.codexHome))) throw fail('route_invalid');
  // Settings' own codex home (if any) must not contradict the route's dedicated home.
  if (typeof cx.homePath === 'string' && cx.homePath && r.codexHome !== undefined
    && path.resolve(cx.homePath).toLowerCase() !== path.resolve(r.codexHome).toLowerCase()) throw fail('route_mismatch');

  const codexHome = r.codexHome || (isAbs(cx.homePath) ? cx.homePath : undefined);
  const executionMode = r.executionMode === undefined ? 'preview' : r.executionMode;
  if ((executionMode !== 'preview' && executionMode !== 'profile') || (executionMode === 'profile' && !codexHome)) {
    throw fail('execution_mode_invalid');
  }
  const token = env && env[tg.tokenRef];
  if (typeof token !== 'string' || !/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) throw fail('token_missing');
  return {
    tokenRef: tg.tokenRef,
    token,
    botId: token.slice(0, token.indexOf(':')),
    ...(multi
      ? { routes: multi }
      : { route: { chatId: r.chatId, userId: r.userId, threadId: r.threadId, botId: token.slice(0, token.indexOf(':')) } }),
    codexPath: r.codexPath,
    codexHome,
    executionMode,
    workspacePath: r.workspacePath
  };
}

function fingerprint(c) {
  return crypto.createHash('sha256').update(JSON.stringify([
    c.tokenRef, c.botId, c.route === undefined ? c.routes : c.route, c.codexPath, c.codexHome || null, c.workspacePath || null, c.executionMode
  ])).digest('hex');
}

// ---------- locks ----------
function lockEndpoint(kind, id) {
  const h = crypto.createHash('sha256').update(`abrosko-telegram-codex:${kind}:${id}`).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\.\\pipe\\abrosko-tgcx-${kind}-${h}` : `\0abrosko-tgcx-${kind}-${h}`;
}
function canonicalDir(dir) {
  let real;
  try { real = fs.realpathSync.native(dir); } catch { real = path.resolve(dir); }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
async function acquireLocks(acquire, stateDir, botId) {
  const held = [];
  try {
    for (const endpoint of [lockEndpoint('dir', canonicalDir(stateDir)), lockEndpoint('bot', botId)]) {
      try { held.push(await acquire(endpoint)); } catch { throw fail('lock_unavailable'); }
    }
  } catch (e) {
    await Promise.all(held.map((h) => Promise.resolve().then(() => h.release()).catch(() => {})));
    throw e;
  }
  return () => Promise.all(held.map((h) => Promise.resolve().then(() => h.release()).catch(() => {}))).then(() => undefined);
}

// ---------- codex child env ----------
// Explicit allowlist (shared helper); the configured Telegram credential is dropped even when embedded in an
// allowed value, as are generic credential-looking values. CODEX_HOME comes only from configuration.
function childEnv(base, cfg) {
  return buildChildEnv(base, {
    allow: [...CODEX_SYSTEM_ENV],
    excludeNames: [cfg.tokenRef],
    secrets: [cfg.token],
    codexHome: cfg.codexHome
  });
}

function makeAdapter(cfg, deps) {
  const env = childEnv(deps.env, cfg);
  const cwd = cfg.workspacePath;
  const baseSpawn = deps.spawn || childProcess.spawn;
  const spawn = (cmd, args, options) => baseSpawn(cmd, args, { ...options, cwd, env });
  const Adapter = deps.CodexAppServerAdapter || require('../../adapters/codex/app-server.cjs').CodexAppServerAdapter;
  return new Adapter({
    codexPath: cfg.codexPath, spawn, codexEnv: env, codexHome: cfg.codexHome, workspacePath: cwd,
    executionMode: cfg.executionMode, secrets: [cfg.token]
  });
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

// ---------- main ----------
// deps (all optional, for tests): env, out(line), createBot, createBridge, CodexAppServerAdapter, spawn, acquire,
// sleep(ms, signal), signal, delays.
async function main(argv, deps = {}) {
  const out = deps.out || ((line) => process.stdout.write(line + '\n'));
  const say = (line) => { try { out(line); } catch { /* ignored */ } };
  const env = deps.env || process.env;
  const delays = { ...DEFAULT_DELAYS, ...(deps.delays || {}) };
  const sleep = deps.sleep || defaultSleep;
  const signal = deps.signal;
  let opts, cfg;
  try {
    opts = parseArgs(argv);
    cfg = loadConfig(opts.stateDir, env);
    if (cfg.workspacePath) {
      let st; try { st = fs.statSync(cfg.workspacePath); } catch { st = null; }
      if (!st || !st.isDirectory()) throw fail('workspace_invalid');
    }
  } catch (e) { say(`error ${safeCode(e)}`); return 2; }
  if (opts.check) { say('config_ok'); return 0; }

  const tgx = require('./telegram-codex.cjs');
  const createBot = deps.createBot || tgx.createBot;
  const createBridge = deps.createBridge || tgx.createBridge;
  const acquire = deps.acquire || require('../../adapters/codex/single-instance.cjs').acquire;

  let release = null, bridge = null;
  let autoRt = null;
  let quotaCheck = null;
  const report = createStatusReporter({ dir: opts.stateDir });
  try {
    release = await acquireLocks(acquire, opts.stateDir, cfg.botId);
    const bot = createBot({ token: cfg.token, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    const codex = makeAdapter(cfg, { env, spawn: deps.spawn, CodexAppServerAdapter: deps.CodexAppServerAdapter });
    bridge = createBridge({
      file: path.join(opts.stateDir, DB_FILE), bot, codex, enroll: opts.enroll,
      // Optional local route catalog, re-read every tick; absent file = unused (and fail closed once used).
      catalog: () => readCatalogRaw(opts.stateDir),
      account: cfg.codexHome ? 'h:' + crypto.createHash('sha256').update(canonicalDir(cfg.codexHome)).digest('hex').slice(0, 16) : '',
      ...(cfg.routes ? { routes: cfg.routes, botId: cfg.botId } : { route: cfg.route })
    });

    if (opts.enroll) { await bridge.tick(); say('enrolled'); return 0; }
    if (opts.once) { await bridge.tick(); say('once_ok'); return 0; }
    report.enable();

    const start = fingerprint(cfg);
    let last = 'running';
    say(last);
    const note = (s) => { if (s !== last) { last = s; say(s); } };
    // Opt-in quota automation (docs/telegram-codex.md). Without the local configuration nothing
    // below loads, opens or prints anything.
    let autoLast = null;
    const autoFile = path.join(opts.stateDir, 'automation.json');
    const autoStep = async () => {
      try {
        if (!autoRt) {
          if (!fs.existsSync(autoFile) && !fs.existsSync(path.join(opts.stateDir, 'automation.sqlite'))) return;
          const { createAutomationRuntime } = require('./automation-runtime.cjs');
          const routes = (cfg.routes || [cfg.route]).map((r) => ({ chatId: r.chatId, threadId: r.threadId }));
          let enqueueContinuation;
          if (cfg.executionMode === 'profile' && bridge.enqueueContinuation?.durableIdempotent) {
            enqueueContinuation = (work) => bridge.enqueueContinuation({
              ...work,
              checkSettings: () => !signal?.aborted && fingerprint(loadConfig(opts.stateDir, env)) === start && work.checkSettings()
            });
            enqueueContinuation.durableIdempotent = true;
          }
          autoRt = createAutomationRuntime({
            stateDir: opts.stateDir, routes, profileSeed: cfg.codexHome || null,
            getRoutes: bridge.continuationRoutes,
            enqueueContinuation,
            openProbeSession: () => {
              if (!cfg.codexHome) throw fail('bad_codex'); // a dedicated profile home is required
              const aenv = childEnv(env, cfg);
              return require('../../adapters/codex/rate-limit-probe.cjs').createAppServerSession({
                codexPath: cfg.codexPath, codexHome: cfg.codexHome, codexEnv: aenv, allowTaskFacts: true,
                spawn: (c, a, o) => (deps.spawn || childProcess.spawn)(c, a, { ...o, cwd: cfg.workspacePath, env: aenv })
              });
            }
          });
        }
        const s = await autoRt.step();
        if (s && s !== autoLast) { autoLast = s; say(s); }
      } catch { if (autoLast !== 'automation_error') { autoLast = 'automation_error'; say('automation_error'); } }
    };
    while (!(signal && signal.aborted)) {
      let delay = delays.pollMs;
      let now;
      try { now = loadConfig(opts.stateDir, env); } catch (e) {
        report.clearPing();
        report.tick();
        note(`paused ${safeCode(e)}`); // settings no longer valid: no polling this cycle
        await sleep(delays.pausedMs, signal);
        continue;
      }
      if (fingerprint(now) !== start) { say('error config_changed'); return 1; }
      let bridgeReady = false;
      try { await bridge.tick(); bridgeReady = true; report.pingOk(); note('running'); }
      catch (e) { report.pingFailed(); note(`retry ${safeCode(e)}`); delay = delays.errorMs; }
      report.tick();
      if (bridgeReady && !quotaCheck) quotaCheck = autoStep().finally(() => { quotaCheck = null; });
      await sleep(delay, signal);
    }
    say('stopped');
    return 0;
  } catch (e) {
    say(`error ${safeCode(e)}`);
    return 1;
  } finally {
    if (quotaCheck) await quotaCheck;
    if (autoRt) autoRt.close();
    if (bridge) { try { await bridge.close(); } catch { /* ignored */ } }
    if (release) { try { await release(); } catch { /* ignored */ } }
  }
}

if (require.main === module) {
  const ac = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => ac.abort());
  main(process.argv.slice(2), { signal: ac.signal }).then((code) => { process.exitCode = code; });
}

module.exports = { main, parseArgs, loadConfig, childEnv, DB_FILE, SETTINGS_FILE, ROUTE_FILE };
