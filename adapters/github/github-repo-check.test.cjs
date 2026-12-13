'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createGithubRepoCheck } = require('./github-repo-check.cjs');

const TOKEN = 'ghp_' + 'A'.repeat(36); // synthetic
const res = (status, json) => ({ status, json: async () => json });
const make = (transport, extra = {}) => createGithubRepoCheck({ owner: 'octo', repo: 'hello', token: TOKEN, transport, ...extra });

test('validates explicit config', () => {
  const t = async () => res(200, {});
  assert.throws(() => createGithubRepoCheck({ repo: 'r', token: TOKEN, transport: t }), /owner_invalid/);
  assert.throws(() => createGithubRepoCheck({ owner: 'a/b', repo: 'r', token: TOKEN, transport: t }), /owner_invalid/);
  assert.throws(() => createGithubRepoCheck({ owner: 'o', repo: '..', token: TOKEN, transport: t }), /repo_invalid/);
  assert.throws(() => createGithubRepoCheck({ owner: 'o', repo: 'r', transport: t }), /token_required/);
  assert.throws(() => make(t, { timeoutMs: 999999 }), /timeout_invalid/);
});

test('sends one authenticated read-only GET to the official API with redirect error', async () => {
  const calls = [];
  const c = make(async (url, init) => { calls.push({ url, init }); return res(200, { full_name: 'Octo/Hello', private: true }); });
  const r = await c.check();
  assert.deepEqual(r, { ok: true, repo: { full_name: 'Octo/Hello', private: true, archived: false } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/octo/hello');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + TOKEN);
  assert.equal(calls[0].init.body, undefined);
});

test('maps failures to fixed reasons without leaking the token', async () => {
  const cases = [[401, 'github_unauthorized'], [403, 'github_forbidden'], [404, 'github_not_found'], [500, 'github_http_error'], [302, 'github_http_error']];
  for (const [status, reason] of cases) assert.deepEqual(await make(async () => res(status, {})).check(), { ok: false, reason });
  const thrown = await make(async () => { throw new TypeError('redirect to evil with ' + TOKEN); }).check();
  assert.deepEqual(thrown, { ok: false, reason: 'github_request_failed' });
  assert.deepEqual(await make(async () => res(200, { full_name: 'other/repo' })).check(), { ok: false, reason: 'github_unexpected_response' });
  assert.deepEqual(await make(async () => ({ status: 200, json: async () => { throw new Error(TOKEN); } })).check(), { ok: false, reason: 'github_request_failed' });
});

test('token is not exposed through serialization', () => {
  const c = make(async () => res(200, {}));
  assert.equal(JSON.stringify(c).includes(TOKEN), false);
  assert.equal(require('node:util').inspect(c).includes(TOKEN), false);
});
