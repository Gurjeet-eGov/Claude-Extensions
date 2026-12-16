// Reaching Test Run from outside the laptop.
//
// startTunnel(): a Cloudflare quick tunnel (`cloudflared tunnel --url ...`).
// It needs no account and gives a random https://<words>.trycloudflare.com
// address, new on every start. With a name, it runs that Cloudflare named
// tunnel instead (`cloudflared tunnel run --url ... <name>`), which serves a
// fixed address on the owner's own domain.
//
// publishAddress(): writes the current address to a secret GitHub gist with
// the owner's `gh` login, through the GitHub client (lib/github.mjs: POST or
// PATCH /gists). The hosted page (GitHub Pages) reads that gist, so invite
// links keep working when the tunnel address changes.
//
// checkAddress(): does an address really reach this Test Run? (below)
import { spawn } from 'node:child_process';
import { promises as dns } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { findCommand, createGithub } from './github.mjs';

export { findCommand }; // where it always was, for lib/publish.mjs and the server

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

const READY_RE = /Registered tunnel connection|Connection [0-9a-f-]+ registered/i;

/**
 * Start a tunnel to http://127.0.0.1:<port>: a quick tunnel, or the named tunnel
 * `name` (serving `url`). Resolves { url, stop(), child } once it is up, or rejects.
 * onExit(code) is called if the tunnel stops by itself later.
 */
export function startTunnel({ port, bin, name = '', url: fixed = '', timeoutMs = 30000, onExit } = {}) {
  const cmd = findCommand('cloudflared', bin);
  if (!cmd) return Promise.reject(Object.assign(new Error('cloudflared is not installed. Install it with: brew install cloudflared'), { code: 'NO_TUNNEL' }));
  const args = name
    ? ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${port}`, name]
    : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let done = false;
    let seen = '';
    const finish = (err, url) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) { try { child.kill(); } catch { /* gone */ } reject(err); return; }
      resolve({ url, child, stop: () => { try { child.kill(); } catch { /* gone */ } } });
    };
    const read = (chunk) => {
      seen = (seen + chunk.toString('utf8')).slice(-8000);
      if (name) { if (READY_RE.test(seen)) finish(null, fixed); return; }
      const m = URL_RE.exec(seen);
      if (m) finish(null, m[0]);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (e) => finish(Object.assign(new Error(`Could not start cloudflared: ${e.message}`), { code: 'TUNNEL_FAILED' })));
    child.on('exit', (code) => {
      if (!done) finish(Object.assign(new Error(`cloudflared stopped before ${name ? `tunnel "${name}" connected` : 'it gave an address'} (exit ${code}). ${seen.split('\n').filter(Boolean).slice(-2).join(' ')}`.trim()), { code: 'TUNNEL_FAILED' }));
      else if (onExit) onExit(code);
    });
    const timer = setTimeout(() => finish(Object.assign(new Error(`cloudflared did not ${name ? 'connect' : 'give an address'} within ${Math.round(timeoutMs / 1000)} seconds. Check your internet connection.`), { code: 'TUNNEL_FAILED' })), timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// Does an address really reach this Test Run?
//
// cloudflared prints a quick tunnel's address before Cloudflare serves it, and
// now and then a quick tunnel never goes live at all: its name never appears in
// DNS while cloudflared keeps running. So the server asks for /api/status at the
// address and compares the instance id with its own before it hands the address
// out, and again every few minutes after.
//
// The name is looked up at trycloudflare.com's own name servers, not through
// this computer's resolver: a resolver that is asked too early remembers "no
// such name" for a minute, and teammates on the same network share it.

const CHECK_ZONE = 'trycloudflare.com';
let zoneServers = { at: 0, ips: [] };

async function authoritativeServers() {
  if (zoneServers.ips.length && Date.now() - zoneServers.at < 3600000) return zoneServers.ips;
  const names = await dns.resolveNs(CHECK_ZONE);
  const ips = (await Promise.all(names.slice(0, 4).map((n) => dns.resolve4(n).catch(() => [])))).flat();
  if (!ips.length) throw Object.assign(new Error(`no name server for ${CHECK_ZONE}`), { code: 'NO_NS' });
  zoneServers = { at: Date.now(), ips };
  return ips;
}

/** IPv4 addresses for host. A quick tunnel's name is asked of its zone's own servers; anything else, of the system. */
async function lookupHost(host) {
  if (host === CHECK_ZONE || host.endsWith(`.${CHECK_ZONE}`)) {
    try {
      const r = new dns.Resolver({ timeout: 3000, tries: 1 });
      r.setServers(await authoritativeServers());
      return await r.resolve4(host);
    } catch (e) {
      if (e.code === 'ENOTFOUND' || e.code === 'ENODATA') throw e; // the zone's own answer: no such name yet
      // Name servers out of reach (a network that allows only its own resolver): ask the system instead.
    }
  }
  return (await dns.lookup(host, { all: true, family: 4 })).map((a) => a.address);
}

/** GET url's /api/status, connecting to ip. Resolves { status, body }. */
function getStatus(url, ip, timeoutMs) {
  const u = new URL('/api/status', url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method: 'GET',
      headers: { 'X-Test-Run': '1', 'cache-control': 'no-cache' },
      timeout: timeoutMs,
      lookup: ip ? (h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)) : undefined,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 65536) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Does url reach the Test Run whose instance id is `instance`? Resolves
 * { state, detail }:
 *   ok       it does;
 *   missing  the name does not exist (yet);
 *   other    something else answers there (Cloudflare's "tunnel not found" page, another Test Run);
 *   unknown  this computer could not tell (its own connection, a firewall, a time-out).
 * Never rejects. lookup(host) can be given for tests.
 */
export async function checkAddress(url, instance, { timeoutMs = 8000, lookup = lookupHost } = {}) {
  let u;
  try { u = new URL(url); } catch { return { state: 'unknown', detail: 'not an address' }; }
  let ip = '';
  if (!/^(127\.|\[::1\]$|localhost$)/.test(u.hostname)) {
    try {
      const ips = await lookup(u.hostname);
      if (!ips.length) return { state: 'missing', detail: `${u.hostname} has no address yet` };
      ip = ips[0];
    } catch (e) {
      if (e.code === 'ENOTFOUND' || e.code === 'ENODATA') return { state: 'missing', detail: `${u.hostname} is not in DNS yet` };
      return { state: 'unknown', detail: `DNS: ${e.code || e.message}` };
    }
  }
  let r;
  try { r = await getStatus(u, ip, timeoutMs); } catch (e) { return { state: 'unknown', detail: e.code || e.message }; }
  let j = null;
  try { j = JSON.parse(r.body); } catch { /* not Test Run */ }
  if (j && j.app === 'test-run' && j.instance === instance) return { state: 'ok', detail: '' };
  if (j && j.app === 'test-run') return { state: 'other', detail: 'another Test Run answers there' };
  return { state: 'other', detail: `the address answers ${r.status}, not this host-server` };
}

/**
 * Write { app, url, updatedAt } to the gist (created on first use, secret).
 * Resolves the gist id. Needs `gh auth login` (its default scopes include gist).
 */
export async function publishAddress({ gist, url, ghPath, github, now = new Date().toISOString() }) {
  if (!github && !findCommand('gh', ghPath)) throw Object.assign(new Error('The GitHub CLI (gh) is not installed, so the address cannot be kept in a gist. Install it and run: gh auth login'), { code: 'NO_GH' });
  const gh = github || createGithub({ ghPath });
  const content = JSON.stringify({ app: 'test-run', url, updatedAt: now }, null, 2);
  const files = { 'test-run.json': { content } };
  if (gist) {
    await gh.updateGist(gist, { files }, { timeoutMs: 20000 });
    return gist;
  }
  const out = await gh.createGist({ description: 'Test Run: where the shared Test Run is reachable (kept up to date by Test Run)', public: false, files }, { timeoutMs: 20000 });
  const id = out && out.id;
  if (!id) throw new Error('GitHub did not return a gist id.');
  return id;
}
