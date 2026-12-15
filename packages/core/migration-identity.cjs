'use strict';
// Offline migration identity comparison. Read-only: two SQLite copies are opened readOnly and per-route files
// named by the operator-supplied manifests are streamed through SHA-256. No writes, no network, no live state,
// and no path is ever taken from database content. Output is aggregate counts and stable reason codes only:
// no ids, hashes, paths, offsets, or contents.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const REQUIRED_TABLES = ['chats', 'events', 'commands', 'outbox'];
const OPTIONAL_TABLES = ['command_observations', 'bridge_inbox', 'bridge_source', 'incoming_bundle_parts', 'codex_system_alerts'];
const QUEUE_TABLES = new Set(['commands', 'outbox', ...OPTIONAL_TABLES]);
const DEFAULT_MAX_ROWS = 100000;
const DEFAULT_MAX_ROUTES = 1000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_ROUTE_ID = 256;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const quote = (n) => '"' + String(n).replace(/"/g, '""') + '"';

// ---- manifests ----
// manifest: { <routeId>: { file: <path string>, offset: <non-negative byte offset> } }
function checkManifest(m, maxRoutes) {
  if (!isObj(m)) return 'invalid';
  const keys = Object.keys(m);
  if (keys.length > maxRoutes) return 'too_many_routes';
  for (const k of keys) {
    const e = m[k];
    if (!k || k.length > MAX_ROUTE_ID || !isObj(e) || typeof e.file !== 'string' || e.file === '' || e.file.includes('\0')
      || !Number.isSafeInteger(e.offset) || e.offset < 0) return 'invalid';
  }
  return null;
}

// ---- database comparison ----
function openCopy(file) {
  try {
    if (!fs.statSync(file).isFile()) return null;
    return new DatabaseSync(file, { readOnly: true });
  } catch { return null; }
}

function tableInfo(db, table) {
  const cols = db.prepare(`PRAGMA table_info(${quote(table)})`).all();
  if (!cols.length) return null;
  return {
    names: cols.map((c) => c.name),
    pk: cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
  };
}

// Canonical, type-tagged encoding: integers, reals, text, blobs and NULL never collide with one another.
function enc(v) {
  if (v === null || v === undefined) return 'n';
  if (typeof v === 'bigint') return 'i' + v.toString();
  if (typeof v === 'number') return 'r' + (Object.is(v, -0) ? '-0' : String(v));
  if (typeof v === 'string') return 't' + v.length + ':' + v;
  if (v instanceof Uint8Array) return 'b' + Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex');
  return 'x';
}

function readTable(db, table, info, maxRows) {
  const sql = `SELECT ${info.names.map(quote).join(',')} FROM ${quote(table)} ORDER BY ${info.pk.map(quote).join(',')} LIMIT ${maxRows + 1}`;
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  const rows = new Map();
  let n = 0;
  for (const r of stmt.iterate()) {
    if (++n > maxRows) return { truncated: true };
    const vals = info.names.map((c) => enc(r[c]));
    const key = crypto.createHash('sha256').update(info.pk.map((c) => enc(r[c])).join('|')).digest('hex');
    const value = crypto.createHash('sha256');
    for (const field of vals) value.update(field).update('|');
    rows.set(key, value.digest('hex'));
  }
  return { rows, count: n };
}

function compareTable(sdb, ddb, table, maxRows) {
  let si, di;
  try { si = tableInfo(sdb, table); di = tableInfo(ddb, table); } catch { return { status: 'unreadable' }; }
  if (!si || !di) return { status: si || di ? 'presence_differs' : 'absent' };
  if (si.names.join('\0') !== di.names.join('\0') || si.pk.join('\0') !== di.pk.join('\0')) return { status: 'schema_differs' };
  if (!si.pk.length) return { status: 'no_primary_key' };
  let a, b;
  try { a = readTable(sdb, table, si, maxRows); b = readTable(ddb, table, di, maxRows); } catch { return { status: 'unreadable' }; }
  if (a.truncated || b.truncated) return { status: 'too_large' };
  let onlySource = 0, onlyDest = 0, changed = 0;
  for (const [k, v] of a.rows) {
    if (!b.rows.has(k)) onlySource++;
    else if (b.rows.get(k) !== v) changed++;
  }
  for (const k of b.rows.keys()) if (!a.rows.has(k)) onlyDest++;
  return { status: 'compared', source_rows: a.count, dest_rows: b.count, only_in_source: onlySource, only_in_dest: onlyDest, changed };
}

// ---- route file hashing ----
// Streams the file; records size, SHA-256, and the byte (not character) at index offset-1.
function hashFile(file, offset, maxBytes) {
  return new Promise((resolve) => {
    let st;
    try { st = fs.statSync(file); } catch { return resolve({ state: 'missing' }); }
    if (!st.isFile()) return resolve({ state: 'missing' });
    if (st.size > maxBytes) return resolve({ state: 'too_large' });
    const h = crypto.createHash('sha256');
    let pos = 0, prev = null;
    const s = fs.createReadStream(file);
    s.on('data', (chunk) => {
      h.update(chunk);
      if (offset > 0 && offset - 1 >= pos && offset - 1 < pos + chunk.length) prev = chunk[offset - 1 - pos];
      pos += chunk.length;
      if (pos > maxBytes) s.destroy(new Error('too_large'));
    });
    s.on('error', (e) => resolve({ state: e && e.message === 'too_large' ? 'too_large' : (e && e.code === 'ENOENT' ? 'missing' : 'unreadable') }));
    s.on('end', () => resolve({ state: 'ok', size: pos, digest: h.digest('hex'), prev }));
  });
}

async function compareMigrationIdentity({ sourceDb, destDb, sourceManifest, destManifest, maxRows = DEFAULT_MAX_ROWS, maxRoutes = DEFAULT_MAX_ROUTES, maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const result = { dry_run: true, network: false, state_applied: false, ok: false, complete: false, reasons: [] };
  const add = (r) => { if (!result.reasons.includes(r)) result.reasons.push(r); };
  if (typeof sourceDb !== 'string' || typeof destDb !== 'string' || sourceManifest === undefined || destManifest === undefined
    || !Number.isSafeInteger(maxRows) || maxRows < 1 || !Number.isSafeInteger(maxRoutes) || maxRoutes < 1 || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    add('inputs_missing');
    return result;
  }
  const sm = checkManifest(sourceManifest, maxRoutes), dm = checkManifest(destManifest, maxRoutes);
  if (sm) add('source_manifest_' + sm);
  if (dm) add('dest_manifest_' + dm);
  if (sm || dm) return result;
  try { if (fs.realpathSync(sourceDb) === fs.realpathSync(destDb)) { add('same_database_input'); return result; } } catch { /* reported below */ }

  let incomplete = false, queueIncomplete = false;
  const sdb = openCopy(sourceDb), ddb = openCopy(destDb);
  result.tables = {};
  try {
    if (!sdb) add('source_db_unreadable');
    if (!ddb) add('dest_db_unreadable');
    if (!sdb || !ddb) { incomplete = true; queueIncomplete = true; }
    else {
      for (const t of [...REQUIRED_TABLES, ...OPTIONAL_TABLES]) {
        const optional = OPTIONAL_TABLES.includes(t);
        const r = compareTable(sdb, ddb, t, maxRows);
        if (optional && r.status === 'absent') { result.tables[t] = { compared: false }; continue; }
        if (r.status === 'compared') {
          result.tables[t] = { compared: true, source_rows: r.source_rows, dest_rows: r.dest_rows, only_in_source: r.only_in_source, only_in_dest: r.only_in_dest, changed: r.changed };
          if (r.only_in_source || r.only_in_dest || r.changed) add('table_rows_differ');
        } else {
          result.tables[t] = { compared: false, reason: r.status };
          incomplete = true;
          if (QUEUE_TABLES.has(t)) queueIncomplete = true;
          add('table_' + r.status);
        }
      }
    }
  } finally {
    for (const d of [sdb, ddb]) { try { d && d.close(); } catch { /* ignore */ } }
  }

  // Route ids are compared internally; only counts leave this function.
  const sk = Object.keys(sourceManifest), dk = Object.keys(destManifest);
  const routes = { source: sk.length, dest: dk.length, only_in_source: 0, only_in_dest: 0, matched: 0, identical: 0, missing_files: 0, drifted: 0, unreadable: 0, offset_mismatch: 0, offset_out_of_range: 0, offset_not_at_line_boundary: 0 };
  const dset = new Set(dk), sset = new Set(sk);
  for (const k of sk) if (!dset.has(k)) routes.only_in_source++;
  for (const k of dk) if (!sset.has(k)) routes.only_in_dest++;
  for (const k of sk.filter((x) => dset.has(x)).sort()) {
    routes.matched++;
    const s = sourceManifest[k], d = destManifest[k];
    const [fs_, fd_] = [await hashFile(s.file, s.offset, maxFileBytes), await hashFile(d.file, d.offset, maxFileBytes)];
    let bad = false;
    if (fs_.state === 'missing' || fd_.state === 'missing') { routes.missing_files++; incomplete = true; queueIncomplete = true; continue; }
    if (fs_.state !== 'ok' || fd_.state !== 'ok') { routes.unreadable++; incomplete = true; queueIncomplete = true; continue; }
    if (s.offset !== d.offset) { routes.offset_mismatch++; bad = true; }
    else {
      if (s.offset > fs_.size || s.offset > fd_.size) { routes.offset_out_of_range++; bad = true; }
      else if (s.offset > 0 && (fs_.prev !== 0x0a || fd_.prev !== 0x0a)) { routes.offset_not_at_line_boundary++; bad = true; }
    }
    if (fs_.digest !== fd_.digest || fs_.size !== fd_.size) { routes.drifted++; bad = true; }
    if (!bad) routes.identical++;
  }
  result.routes = routes;
  if (routes.only_in_source || routes.only_in_dest) add('route_sets_differ');
  if (routes.missing_files) add('route_files_missing');
  if (routes.unreadable) add('route_files_unreadable');
  if (routes.drifted) add('route_file_drift');
  if (routes.offset_mismatch) add('route_offset_mismatch');
  if (routes.offset_out_of_range) add('route_offset_out_of_range');
  if (routes.offset_not_at_line_boundary) add('route_offset_not_at_line_boundary');
  if (queueIncomplete) add('queue_verification_incomplete');
  result.complete = !incomplete;
  result.ok = result.reasons.length === 0;
  return result;
}

module.exports = { compareMigrationIdentity };

if (require.main === module) {
  const a = process.argv.slice(2), get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const load = (file) => {
    let fd;
    try {
      if (!fs.lstatSync(file).isFile()) return null;
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(1024 * 1024 + 1);
      const size = fs.readSync(fd, buf, 0, buf.length, 0);
      if (size === buf.length) return null;
      return JSON.parse(buf.toString('utf8', 0, size).replace(/^\uFEFF/, ''));
    } catch { return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const sf = get('--source-manifest'), df = get('--dest-manifest');
  compareMigrationIdentity({
    sourceDb: get('--source-db'), destDb: get('--dest-db'),
    sourceManifest: sf ? load(sf) : undefined, destManifest: df ? load(df) : undefined,
  }).then((r) => { process.stdout.write(JSON.stringify(r) + '\n'); process.exitCode = r.ok ? 0 : 1; });
}
