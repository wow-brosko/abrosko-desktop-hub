'use strict';
// Narrow read-only GitHub check: GET https://api.github.com/repos/{owner}/{repo} with an explicit token.
// Nothing is read from the environment or disk. HTTPS to the official API host only; redirects are errors.
// The token lives only in a closure and never appears in results, errors or logs.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const TOKEN = /^[A-Za-z0-9_\-]{20,255}$/;
const HOST = 'api.github.com';

function fail(code) { return Object.assign(new Error(code), { code }); }

function createGithubRepoCheck({ owner, repo, token, transport, timeoutMs = 10000 } = {}) {
  if (typeof owner !== 'string' || !OWNER.test(owner)) throw fail('github_owner_invalid');
  if (typeof repo !== 'string' || !REPO.test(repo)) throw fail('github_repo_invalid');
  if (typeof token !== 'string' || !TOKEN.test(token)) throw fail('github_token_required');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw fail('github_timeout_invalid');
  const f = transport || globalThis.fetch;
  if (typeof f !== 'function') throw fail('github_transport_required');
  const url = `https://${HOST}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (new URL(url).hostname !== HOST) throw fail('github_url_invalid');

  const api = {
    toJSON() { return { adapter: 'github', owner, repo }; },
    // Returns { ok, reason?, repo? }. Never throws for remote/transport problems.
    async check() {
      let res, json = null;
      try {
        res = await f(url, {
          method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'desktop-hub-onboarding' }
        });
        if (res?.status >= 200 && res.status < 300 && typeof res.json === 'function') json = await res.json();
      } catch { return { ok: false, reason: 'github_request_failed' }; }
      const status = res?.status;
      if (status === 401) return { ok: false, reason: 'github_unauthorized' };
      if (status === 403) return { ok: false, reason: 'github_forbidden' };
      if (status === 404) return { ok: false, reason: 'github_not_found' };
      if (!(status >= 200 && status < 300)) return { ok: false, reason: 'github_http_error' };
      if (!json || typeof json.full_name !== 'string' || json.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return { ok: false, reason: 'github_unexpected_response' };
      return { ok: true, repo: { full_name: json.full_name, private: json.private === true, archived: json.archived === true } };
    }
  };
  return Object.freeze(api);
}

module.exports = { createGithubRepoCheck };
