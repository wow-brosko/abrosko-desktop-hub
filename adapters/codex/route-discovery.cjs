'use strict';
// Local Codex route discovery. Name-only: never opens or reads session files,
// never follows symlinks/reparse points, never returns filesystem paths.
const nodeFs = require('node:fs');
const path = require('node:path');

const STATES = Object.freeze(['active_file_present', 'archived_file_present', 'missing', 'ambiguous', 'unknown_scan']);
const DEFAULT_LIMITS = Object.freeze({ maxDirectories: 1600, maxEntries: 20000 });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

class ScanFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

function scanRoot(fs, root, nested, budget, wanted, found) {
  let st;
  try { st = fs.lstatSync(root); } catch (e) {
    if (e && e.code === 'ENOENT') return 'absent';
    throw new ScanFailure('io_error');
  }
  if (st.isSymbolicLink()) throw new ScanFailure('reparse_rejected');
  if (!st.isDirectory()) throw new ScanFailure('not_directory');

  // depth: 0 root (years), 1 year (months), 2 month (days), 3 day (files)
  const walk = (dir, depth) => {
    if (++budget.directories > budget.maxDirectories) throw new ScanFailure('quota_exceeded');
    let d;
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) throw new ScanFailure('reparse_rejected');
      d = fs.opendirSync(dir);
    } catch (error) {
      throw error instanceof ScanFailure ? error : new ScanFailure('io_error');
    }
    try {
      let ent;
      const subdirs = [];
      while ((ent = d.readSync()) !== null) {
        if (++budget.entries > budget.maxEntries) throw new ScanFailure('quota_exceeded');
        if (ent.isSymbolicLink()) throw new ScanFailure('reparse_rejected');
        const filesHere = nested ? depth === 3 : depth === 0;
        if (ent.isDirectory()) {
          if (!nested || depth >= 3) continue;
          const re = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
          if (re.test(ent.name)) subdirs.push(ent.name);
        } else if (ent.isFile() && filesHere) {
          const m = ROLLOUT_RE.exec(ent.name);
          const id = m && m[1].toLowerCase();
          if (id && wanted.has(id)) found.set(id, (found.get(id) || 0) + 1);
        } else if (!ent.isFile()) {
          // Unknown entry type (could be a non-symlink reparse point): refuse.
          throw new ScanFailure('reparse_rejected');
        }
      }
      d.closeSync(); d = null;
      for (const s of subdirs) walk(path.join(dir, s), depth + 1);
    } finally {
      if (d) { try { d.closeSync(); } catch { /* ignore */ } }
    }
  };
  walk(root, 0);
  return 'ok';
}

function scanOne(fs, root, nested, budget, wanted) {
  const found = new Map();
  try {
    const status = scanRoot(fs, root, nested, budget, wanted, found);
    return { status, found, reason: null };
  } catch (e) {
    return { status: 'failed', found, reason: e instanceof ScanFailure ? e.code : 'io_error' };
  }
}

function checkProfile(fs, directory) {
  for (let part = path.resolve(directory); ; part = path.dirname(part)) {
    try {
      const info = fs.lstatSync(part);
      if (info.isSymbolicLink()) return 'reparse_rejected';
      if (!info.isDirectory()) return 'not_directory';
    } catch (error) {
      return error?.code === 'ENOENT' ? 'profile_absent' : 'io_error';
    }
    if (path.dirname(part) === part) return null;
  }
}

/**
 * @param {{profileDir:string, routes:{routeId:string, uuid:string}[], limits?:object, fs?:object}} input
 * @returns {{routes:{routeId:string,state:string}[], aggregates:object, scan:object}}
 */
function discoverRoutes({ profileDir, routes, limits, fs = nodeFs } = {}) {
  if (typeof profileDir !== 'string' || !profileDir || !path.isAbsolute(profileDir)) throw new TypeError('profileDir must be an absolute path');
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(profileDir)) throw new TypeError('profileDir must use a local drive');
  if (!Array.isArray(routes)) throw new TypeError('routes must be an array');
  const lim = { ...DEFAULT_LIMITS, ...(limits || {}) };
  for (const k of ['maxDirectories', 'maxEntries']) {
    if (!Number.isInteger(lim[k]) || lim[k] < 1 || lim[k] > DEFAULT_LIMITS[k]) {
      throw new TypeError(`${k} is outside the supported range`);
    }
  }

  const wanted = new Set();
  for (const r of routes) {
    if (r && typeof r.uuid === 'string' && UUID_RE.test(r.uuid)) wanted.add(r.uuid.toLowerCase());
  }
  const budget = { directories: 0, entries: 0, maxDirectories: lim.maxDirectories, maxEntries: lim.maxEntries };
  const reason = checkProfile(fs, profileDir);
  const blocked = reason && { status: 'failed', found: new Map(), reason };
  const active = blocked || scanOne(fs, path.join(profileDir, 'sessions'), true, budget, wanted);
  const archived = blocked || scanOne(fs, path.join(profileDir, 'archived_sessions'), false, budget, wanted);
  const complete = active.status !== 'failed' && archived.status !== 'failed';

  const out = routes.map(r => {
    const routeId = r && r.routeId;
    if (!r || typeof r.uuid !== 'string' || !UUID_RE.test(r.uuid)) return { routeId, state: 'unknown_scan' };
    const id = r.uuid.toLowerCase();
    const a = active.found.get(id) || 0, b = archived.found.get(id) || 0;
    let state;
    if (a + b > 1) state = 'ambiguous';
    else if (!complete) state = 'unknown_scan'; // a hit or a miss cannot be trusted
    else if (a === 1) state = 'active_file_present';
    else if (b === 1) state = 'archived_file_present';
    else state = 'missing';
    return { routeId, state };
  });

  const counts = Object.fromEntries(STATES.map(s => [s, 0]));
  for (const r of out) counts[r.state]++;
  return {
    routes: out,
    aggregates: { total: out.length, ...counts },
    scan: {
      complete,
      sessions: { status: active.status, reason: active.reason },
      archivedSessions: { status: archived.status, reason: archived.reason },
      directoriesVisited: budget.directories,
      entriesVisited: budget.entries
    }
  };
}

module.exports = { discoverRoutes, STATES, DEFAULT_LIMITS };
