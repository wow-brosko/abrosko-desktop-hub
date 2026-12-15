'use strict';
// Shared child-process environment allowlisting. Pure: reads only the objects it is given (never process.env
// implicitly) and returns a fresh plain object. Never throws with, or logs, any value.
const path = require('node:path');

// Lowercase names that may be inherited. Everything else (including CODEX_HOME) must be supplied explicitly.
const SYSTEM_ENV_ALLOWLIST = Object.freeze([
  'path', 'pathext', 'systemroot', 'windir', 'systemdrive', 'comspec',
  'temp', 'tmp', 'tmpdir', 'localappdata', 'appdata', 'userprofile', 'homedrive', 'homepath', 'home',
  'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
  'commonprogramfiles', 'commonprogramfiles(x86)', 'commonprogramw6432',
  'processor_architecture', 'number_of_processors', 'lang', 'lc_all', 'lc_ctype', 'term'
]);

// Generic credential-looking substrings (a value is dropped if it merely contains one).
const CREDENTIAL_PATTERNS = Object.freeze([
  /\d{5,}:[A-Za-z0-9_-]{20,}/, // Telegram bot token shape
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/, // credential URL
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i
]);

function isCredentialValue(value, secrets = []) {
  if (typeof value !== 'string') return false;
  for (const s of secrets) if (typeof s === 'string' && s.length > 0 && value.includes(s)) return true;
  return CREDENTIAL_PATTERNS.some((re) => re.test(value));
}

// Builds a launch environment: only allowlisted names, minus excluded names, minus credential-looking values,
// then the explicitly configured CODEX_HOME (absolute path only) if given.
//   opts: { allow?: string[], secrets?: string[], excludeNames?: string[], codexHome?: string }
function buildChildEnv(base, opts = {}) {
  const allow = new Set((opts.allow || SYSTEM_ENV_ALLOWLIST).map((n) => String(n).toLowerCase()));
  const exclude = new Set((opts.excludeNames || []).map((n) => String(n).toLowerCase()));
  const secrets = opts.secrets || [];
  const out = {};
  if (base && typeof base === 'object') {
    for (const [k, v] of Object.entries(base)) {
      if (typeof v !== 'string' || v.includes('\0')) continue;
      const name = k.toLowerCase();
      if (!allow.has(name) || exclude.has(name) || name === 'codex_home') continue;
      if (isCredentialValue(v, secrets)) continue;
      out[k] = v;
    }
  }
  const home = opts.codexHome;
  if (typeof home === 'string' && home && !home.includes('\0') && path.isAbsolute(home) && !isCredentialValue(home, secrets)) {
    out.CODEX_HOME = home;
  }
  return out;
}

module.exports = { SYSTEM_ENV_ALLOWLIST, isCredentialValue, buildChildEnv };
