'use strict';
// Standalone local entry point. Local SQLite only: no network, no listeners.
// Command states are kept distinct:
//   waiting -> accepted (claimed; NOT proof of execution)
//   accepted + observation (a session was seen; still NOT completion)
//   completed only via ack with explicit non-empty evidence text.
// Claimed (accepted) commands are never handed out again; ambiguous outcomes are ack'd 'unknown'.
const fs = require('node:fs');
const path = require('node:path');
const C = require('./contracts.cjs');
const { Store } = require('./store.cjs');
const { Service } = require('./service.cjs');

const ACCOUNT = 'local', PROJECT = 'local', CONNECTOR = 'local-fixture';
const OWNER = Object.freeze({ role: 'owner', account: ACCOUNT, projects: [PROJECT] });
const CONN = Object.freeze({ role: 'connector', account: ACCOUNT, projects: [PROJECT], connector: CONNECTOR });

function needFile(file) {
  if (typeof file !== 'string' || !file) C.fail('db_required');
  return file;
}

function openHub(file, { create = false } = {}) {
  needFile(file);
  if (file !== ':memory:') {
    if (!fs.existsSync(file)) {
      if (!create) C.fail('db_missing', 404);
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    }
  }
  const store = new Store(file);
  store.db.exec(`CREATE TABLE IF NOT EXISTS command_observations(command_id TEXT PRIMARY KEY REFERENCES commands(id),source TEXT NOT NULL,observed_at TEXT NOT NULL);`);
  const service = new Service(store);

  function status() {
    const by = {};
    for (const r of store.all('SELECT status,COUNT(*) n FROM commands GROUP BY status')) by[r.status] = r.n;
    const observed = store.one("SELECT COUNT(*) n FROM command_observations o JOIN commands c ON c.id=o.command_id WHERE c.status='accepted'").n;
    return {
      network: false,
      chats: store.one('SELECT COUNT(*) n FROM chats').n,
      commands: by,
      accepted_session_observed: observed,
      accepted_unobserved: (by.accepted || 0) - observed,
      completed_with_evidence: by.completed || 0
    };
  }

  function enqueue({ request_id, text, thread = 'default', title = 'Local fixture' }) {
    const chat = service.register(OWNER, { project: PROJECT, connector: CONNECTOR, source_thread: thread, title });
    // Same request_id + same payload returns the existing row; different payload is request_conflict.
    const q = service.command(OWNER, { request_id, chat_id: chat.id, kind: 'message', text });
    return { id: q.id, request_id: q.request_id, status: q.status, chat_id: chat.id };
  }

  function claim({ id } = {}) {
    let target = id;
    if (!target) { const next = service.inbox(CONN)[0]; if (!next) return { claimed: false }; target = next.id; }
    const q = service.claimCommand(CONN, target);
    if (!q) return { claimed: false, reason: 'not_waiting' };
    return { claimed: true, id: q.id, status: q.status, payload: JSON.parse(q.payload) };
  }

  function observe({ id, source }) {
    C.id(id); C.text(source, 120);
    return store.tx(() => {
      const q = store.one('SELECT * FROM commands WHERE id=?', id);
      if (!q) C.fail('not_found', 404);
      if (q.status !== 'accepted') C.fail('observe_requires_accepted', 409);
      store.run('INSERT OR IGNORE INTO command_observations(command_id,source,observed_at) VALUES(?,?,?)', id, source, new Date().toISOString());
      return { id, status: q.status, observed: true };
    });
  }

  function ack({ id, status: st, evidence = '' }) {
    if (!['completed', 'failed', 'unknown'].includes(st)) C.fail('invalid_ack');
    if (st === 'completed' && (typeof evidence !== 'string' || !evidence.trim())) C.fail('evidence_required');
    const q = service.ackCommand(CONN, id, st, evidence);
    return { id: q.id, status: q.status, evidence: q.result };
  }

  return { store, service, status, enqueue, claim, observe, ack, close: () => store.close() };
}

function initHub(file) {
  const hub = openHub(file, { create: true });
  const s = hub.status();
  hub.close();
  return s;
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv, o = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) C.fail('invalid_args');
    const k = a.slice(2);
    if (k === 'next') { o.next = true; continue; }
    if (i + 1 >= rest.length) C.fail('invalid_args');
    o[k] = rest[++i];
  }
  return { cmd, o };
}

function run(argv, env = process.env) {
  const { cmd, o } = parseArgs(argv);
  const file = o.db || env.ABROSKO_HUB_DB;
  if (!file) C.fail('db_required');
  if (cmd === 'init') return initHub(file);
  const hub = openHub(file);
  try {
    switch (cmd) {
      case 'status': return hub.status();
      case 'enqueue': return hub.enqueue({ request_id: o['request-id'], text: o.text, thread: o.thread, title: o.title });
      case 'claim': if (!o.id && !o.next) C.fail('invalid_args'); return hub.claim({ id: o.id });
      case 'observe': return hub.observe({ id: o.id, source: o.source });
      case 'ack': return hub.ack({ id: o.id, status: o.status, evidence: o.evidence });
      default: return C.fail('unknown_command');
    }
  } finally { hub.close(); }
}

if (require.main === module) {
  try { process.stdout.write(JSON.stringify(run(process.argv.slice(2))) + '\n'); }
  catch (e) { process.stderr.write(JSON.stringify({ error: e.code || 'internal_error' }) + '\n'); process.exitCode = 1; }
}

module.exports = { openHub, initHub, run, parseArgs, OWNER, CONN };
