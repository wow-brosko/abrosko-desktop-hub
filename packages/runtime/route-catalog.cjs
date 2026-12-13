'use strict';
// Optional local route catalog: several Codex sessions (threads) behind ONE already-enrolled private chat.
//
// <state-dir>/route-catalog.json  (never created by this module; absent file = feature unused)
//   { "schemaVersion": 1, "revision": <int >= 1>,
//     "routes": [ { "key", "label", "chatId", "userId", "threadId", "enabled" }, ... ] }   (1..32 routes)
//
// The catalog is NOT an authority. It can only choose threads for chat/user pairs that the immutable enrollment
// (bridge-route.json + pinned database) already authorizes. Pure functions only; no database, no network.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CATALOG_FILE = 'route-catalog.json';
const MAX_CATALOG_ROUTES = 32;
const MAX_BYTES = 64 * 1024;
const MAX_LABEL = 64;
const MAX_THREAD = 256;
const KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const TOP_KEYS = ['schemaVersion', 'revision', 'routes'];
const ROUTE_KEYS = ['key', 'label', 'chatId', 'userId', 'threadId', 'enabled'];
const CATALOG_CODES = new Set([
  'catalog_invalid', 'catalog_missing', 'catalog_unauthorized', 'catalog_ambiguous',
  'catalog_rollback', 'catalog_conflict', 'catalog_required'
]);

function fail(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}
const isPosId = (n) => Number.isSafeInteger(n) && n > 0;
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (o, keys) => {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.prototype.hasOwnProperty.call(o, x));
};

// Validates untrusted catalog JSON. Returns a fresh, normalized object (never the input) including a content hash.
function parseCatalog(value) {
  if (!plain(value) || !exactKeys(value, TOP_KEYS)) throw fail('catalog_invalid');
  if (value.schemaVersion !== 1) throw fail('catalog_invalid');
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) throw fail('catalog_invalid');
  if (!Array.isArray(value.routes) || value.routes.length < 1 || value.routes.length > MAX_CATALOG_ROUTES) throw fail('catalog_invalid');
  const routes = value.routes.map((x) => {
    if (!plain(x) || !exactKeys(x, ROUTE_KEYS)) throw fail('catalog_invalid');
    if (typeof x.key !== 'string' || !KEY_RE.test(x.key)) throw fail('catalog_invalid');
    if (typeof x.label !== 'string' || x.label.length < 1 || x.label.length > MAX_LABEL || x.label !== x.label.trim()
      || /[\p{C}\p{Zl}\p{Zp}]/u.test(x.label)) throw fail('catalog_invalid');
    if (!isPosId(x.chatId) || !isPosId(x.userId)) throw fail('catalog_invalid');
    if (typeof x.threadId !== 'string' || !x.threadId.trim() || x.threadId.length > MAX_THREAD || /[\p{C}]/u.test(x.threadId)) throw fail('catalog_invalid');
    if (typeof x.enabled !== 'boolean') throw fail('catalog_invalid');
    return { key: x.key, label: x.label, chatId: x.chatId, userId: x.userId, threadId: x.threadId, enabled: x.enabled };
  });
  if (new Set(routes.map((r) => r.key)).size !== routes.length) throw fail('catalog_invalid');
  // A thread belongs to exactly one key; a chat belongs to exactly one user: no ambiguous binding.
  if (new Set(routes.map((r) => r.threadId)).size !== routes.length) throw fail('catalog_ambiguous');
  const userOfChat = new Map();
  for (const r of routes) {
    if (userOfChat.has(r.chatId) && userOfChat.get(r.chatId) !== r.userId) throw fail('catalog_ambiguous');
    userOfChat.set(r.chatId, r.userId);
  }
  routes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = crypto.createHash('sha256').update(JSON.stringify([
    1, value.revision, routes.map((r) => [r.key, r.label, r.chatId, r.userId, r.threadId, r.enabled])
  ])).digest('hex');
  return { schemaVersion: 1, revision: value.revision, routes, hash };
}

// endpoints: the immutable enrollment [{chatId,userId,threadId}]. Every catalog route must sit on an exactly
// enrolled chat AND user. A thread already enrolled for another chat can never be reused here.
function bindToEnrollment(catalog, endpoints) {
  const byChat = new Map(endpoints.map((e) => [e.chatId, e]));
  for (const r of catalog.routes) {
    const ep = byChat.get(r.chatId);
    if (!ep) throw fail('catalog_unauthorized');
    if (ep.userId !== r.userId) throw fail('catalog_ambiguous');
    for (const other of endpoints) if (other.threadId === r.threadId && other.chatId !== r.chatId) throw fail('catalog_ambiguous');
  }
  return catalog;
}

// Generation of one binding. Any change of bot, account, key, chat, user or thread yields a different value, so
// accepted work can prove it still targets exactly what was selected when it was accepted.
function routeGeneration({ botKey, account, route }) {
  return crypto.createHash('sha256').update(JSON.stringify([
    'rg1', botKey ?? '', account ?? '', route.key, route.chatId, route.userId, route.threadId
  ])).digest('hex').slice(0, 32);
}

// Reads the raw JSON. null = file absent. Anything else wrong (symlink, directory, oversize, bad JSON) throws.
function readCatalogRaw(stateDir) {
  const file = path.join(stateDir, CATALOG_FILE);
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw fail('catalog_invalid');
  }
  if (!st.isFile() || st.size > MAX_BYTES) throw fail('catalog_invalid');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw fail('catalog_invalid'); }
  if (text.length > MAX_BYTES) throw fail('catalog_invalid');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return JSON.parse(text); } catch { throw fail('catalog_invalid'); }
}

function readCatalog(stateDir) {
  const raw = readCatalogRaw(stateDir);
  return raw === null ? null : parseCatalog(raw);
}

module.exports = {
  CATALOG_FILE, CATALOG_CODES, MAX_CATALOG_ROUTES, KEY_RE,
  parseCatalog, bindToEnrollment, routeGeneration, readCatalogRaw, readCatalog
};
