'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { buildChildEnv, isCredentialValue } = require('./child-env.cjs');

// SYNTHETIC sentinels only.
const TG = '900001:SYNTHETICSENTINELTOKENAAAAAAAAAA';
const GH = 'ghp_' + 'S'.repeat(36);
const SK = 'sk-proj-' + 'S'.repeat(30);

test('only allowlisted names pass; unrelated and inherited CODEX_HOME are dropped', () => {
  const env = buildChildEnv({ Path: 'p', TEMP: 't', HUB_SYNTHETIC_SECRET: 'x', CODEX_HOME: path.resolve(os.tmpdir(), 'inherited') });
  assert.deepEqual(env, { Path: 'p', TEMP: 't' });
});

test('credential-looking values in allowed vars are dropped, including explicit secrets', () => {
  const env = buildChildEnv({
    PATH: `a;${GH}`, TEMP: `${SK}`, TMP: 'https://u:' + 'synthpass@example.invalid/', HOME: 'x-EXPLICIT-SENTINEL-y', LANG: 'C'
  }, { secrets: ['EXPLICIT-SENTINEL'] });
  assert.deepEqual(env, { LANG: 'C' });
  assert.ok(isCredentialValue(`z${TG}z`));
});

test('CODEX_HOME comes only from configuration and must be absolute', () => {
  const home = path.resolve(os.tmpdir(), 'dedicated-home');
  assert.equal(buildChildEnv({}, { codexHome: home }).CODEX_HOME, home);
  assert.equal(buildChildEnv({}, { codexHome: 'relative' }).CODEX_HOME, undefined);
});
