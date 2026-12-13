import { execFileSync } from 'node:child_process'
import { extname, basename } from 'node:path'

import { createRequire } from 'node:module'
const { buildChildEnv, isCredentialValue } = createRequire(import.meta.url)('../packages/runtime/child-env.cjs')

const root = new URL('..', import.meta.url)
const gitEnv = { ...buildChildEnv(process.env), GIT_TERMINAL_PROMPT: '0' }
const fatal = (code) => { console.error('publication audit: error', code); process.exit(2) }
const git = (args, encoding) => {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding,
      env: gitEnv,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'], // git stderr is never captured or forwarded
    })
  } catch {
    return fatal('git_failed') // fixed code only: no raw execFile error, argv, path or stderr
  }
}
const paths = git(['ls-files', '-z', '--cached'], 'utf8').split('\0').filter(Boolean)
if (paths.length === 0) { console.error('Stage the source tree before running the publication audit.'); process.exit(1) } // stage contract kept

const forbiddenExtensions = new Set([
  '.log', '.jsonl', '.db', '.sqlite', '.sqlite3', '.pem', '.key', '.pfx', '.kdbx',
  '.zip', '.exe', '.dll', '.msi', '.png', '.jpeg', '.jpg', '.webp', '.mp4',
])
const forbiddenName = /^(?:auth\.json|settings\.json|bridge-route\.json(?:\.bak|\.tmp-.*)?|connector\.json|automation(?:-status)?\.json(?:\.bak|\.tmp-.*|\.[a-f0-9-]+\.tmp)?|route-catalog\.json(?:\.bak|\.tmp-.*)?|source-byte-counts\.json|.*\.sqlite\.enrolled|known_hosts|id_rsa|id_ed25519|\.env(?:\..*)?)$/i
const privateDirectory = /(?:^|\/)(?:private-history|evidence|node_modules|artifacts|\.codex|\.ssh)(?:\/|$)/i
const findings = [
  ['provider-token', /(?:gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-|ant-|svcacct-)[A-Za-z0-9_-]{25,}|\b\d{7,14}:[A-Za-z0-9_-]{32,})/],
  ['key-material', /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----\r?\n[A-Za-z0-9/+=]{30,}/],
  ['credential-url', /https?:\/\/[A-Za-z0-9._%+~-]{1,60}:[^/\s@]{6,100}@/],
  ['private-workspace-path', /(?:[a-z]:[\\/]+Users[\\/]+[a-z0-9_.-]{2,}|\/(?:home|Users)\/[a-z0-9_.-]{2,})(?:[\\/]|(?=['"\s]))/i],
  ['existing-provider-fingerprint', /\bSHA256:[A-Za-z0-9/+]{36,48}(?:={0,2})(?=['"\s]|$)/],
  ['private-repository-or-host', /(?:github\.com\/wow-brosko\/(?:server-control-center|ai-student|abrosko)(?:[/'"\s]|$)|\b(?:[a-z0-9-]+\.)?abrosko\.ru\b)/i],
  ['codex-session-id', /\b01[a-f0-9]{6}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/i],
  ['personal-contact', /[a-z0-9._%+-]+@(?:gmail|outlook|hotmail|icloud|yandex|mail)\.[a-z.]{2,8}\b/i],
]

let count = 0
for (const path of paths) {
  if (isCredentialValue(path) || /[\x00-\x1f\x7f]/.test(path) || findings.some(([, pattern]) => pattern.test(path))) {
    console.error('publication audit: prohibited filename contents')
    count++
    continue
  }
  const name = basename(path)
  if (name !== '.env.example' && (forbiddenName.test(name) || forbiddenExtensions.has(extname(name).toLowerCase()) || privateDirectory.test(path))) {
    console.error('publication audit: prohibited filename:', path)
    count++
    continue
  }
  const bytes = git(['show', ':' + path])
  if (bytes.length > 1024 * 1024 || bytes.includes(0)) {
    console.error('publication audit: binary or oversized input:', path)
    count++
    continue
  }
  const source = bytes.toString('utf8')
  for (const [label, pattern] of findings) {
    if (!pattern.test(source)) continue
    console.error('publication audit:', label, 'in', path)
    count++
  }
}
if (count > 0) process.exitCode = 1
else console.log('Publication audit checked', paths.length, 'tracked text files.')
