// Sharing Test Run with a team: invite keys, what testers and viewers may do,
// requests through a tunnel, CORS for the hosted page, the quick tunnel and
// the gist that keeps its address findable. Fake cloudflared and gh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { createServer } from '../server.mjs';
import { buildSampleXlsx } from '../dev/sample-workbook.mjs';
import { makeFakeCloudflared, makeFakeGh } from '../dev/fake-tools.mjs';
import { checkAddress } from '../lib/share.mjs';
import { inviteLink, normalizeTeam, addPerson, personForKey, isLocalRequest, mayCall, pagesUrlFromRemote, cleanUrl, cleanSuites, setRole, publicPeople, maySeeSuite, mayStartRuns } from '../lib/team.mjs';

const BOOK = 'CMS Sign Off (sample).xlsx';
const TAB = 'CMS 2.20.1';
const TUNNEL_HOST = 'quick-brown-fox.trycloudflare.com';

/** A stand-in for the console on GitHub Pages: /test-run/ serves a page with the console's marker; anything else is 404. */
async function hostedPage() {
  const srv = http.createServer((req, res) => {
    if (req.url === '/test-run/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!DOCTYPE html><meta name="test-run-console" content="1"><title>Test Run</title>'); return; }
    res.writeHead(404); res.end('Not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${srv.address().port}`;
  return { url: `${root}/test-run/`, missing: `${root}/not-deployed/`, close: () => srv.close() };
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** The fake tunnel's addresses lead nowhere, so tests say what checking an address finds (by default: it reaches this Test Run). */
const reaches = async () => ({ state: 'ok', detail: '' });

async function start({ ghFail = false, cloudflared = {}, sheets: given, restartDelays, tunnelCheck = reaches, tunnelTimes } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'testrun-team-'));
  const sheets = given || join(dir, 'sheets');
  const tools = mkdtempSync(join(tmpdir(), 'testrun-tools-'));
  const cf = makeFakeCloudflared(tools, cloudflared);
  const gh = makeFakeGh(tools, { fail: ghFail });
  const logs = [];
  const server = createServer({ sheetsDir: sheets, tunnelBin: cf.bin, ghPath: gh.bin, tailscaleBin: '/nope/tailscale', restartDelays, tunnelCheck, tunnelTimes, log: (m) => logs.push(m) });
  if (!given) writeFileSync(join(sheets, BOOK), await buildSampleXlsx());
  const base = await server.listenOn(0);
  const port = new URL(base).port;
  /** A request as it arrives through a tunnel: the public host name and a forwarding header. */
  const remote = (method, path, { key, body, origin, headers = {} } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = { 'X-Test-Run': '1', Host: TUNNEL_HOST, 'X-Forwarded-For': '203.0.113.7', ...headers };
    if (key) h.Authorization = `Bearer ${key}`;
    if (origin) h.Origin = origin;
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, path, method, headers: h }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { j = { text: b }; } resolve({ status: res.statusCode, headers: res.headers, ...j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
  const local = async (method, path, body) => {
    const r = await fetch(base + path.replace(/^\//, ''), { method, headers: { 'X-Test-Run': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json()) };
  };
  const call = (fn, args = [], who = {}) => (who.key
    ? remote('POST', `/api/call/${fn}`, { key: who.key, body: { book: BOOK, args } })
    : local('POST', `/api/call/${fn}`, { book: BOOK, args }));
  if (!given) {
    const boot = await call('api_bootstrap');
    await call('api_saveSetup', [{ tabs: boot.tabs.map((t) => ({ name: t.name, ...t.detected })) }]);
    await call('api_addColumns', [TAB, ['testedBy']]);
  }
  // A fixed address that reaches this very server (so "Check" works without the internet).
  const fixed = base.replace(/\/$/, '');
  return { server, base, fixed, sheets, remote, local, call, cf, gh, logs, close: () => server.close() };
}

const keyOf = (link) => new URLSearchParams(link.split('#')[1]).get('join');

test('without an invite key, a request through a tunnel learns nothing and changes nothing', async () => {
  const s = await start();
  try {
    const st = await s.remote('GET', '/api/status');
    assert.deepEqual([st.ok, st.app, st.auth], [true, 'test-run', 'required']);
    assert.equal(st.book, undefined, 'no workbook names');
    const app = await s.remote('GET', '/api/app');
    assert.deepEqual([app.status, app.code], [401, 'AUTH']);
    assert.match(app.error, /not shared/, 'sharing is off by default');
    assert.equal((await s.remote('POST', '/api/call/api_loadTab', { body: { book: BOOK, args: [TAB] } })).status, 401);
    assert.equal((await s.remote('GET', '/api/app', { key: 'x'.repeat(32) })).status, 401, 'a made-up key');
    const spoof = await s.remote('GET', '/api/app', { headers: { Host: `127.0.0.1:${new URL(s.base).port}` } });
    assert.equal(spoof.status, 401, 'a tunnel that rewrites Host to 127.0.0.1 is still not the owner (forwarding header)');
  } finally { s.close(); }
});

test('testers mark results under their own name; viewers only look; Setup stays with the owner', async () => {
  const s = await start();
  try {
    const on = await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', fixedUrl: s.fixed });
    assert.equal(on.ok, true, on.error);
    assert.deepEqual([on.checks.fixed.ok, on.checks.fixed.message], [true, 'Reaches this Test Run.'], 'saving a fixed address checks it reaches this Test Run');
    const johnDoe = await s.local('POST', '/api/team/people', { name: 'John Doe (QA)', role: 'tester' });
    assert.equal(johnDoe.ok, true, johnDoe.error);
    assert.equal(johnDoe.linkWarning, '', 'a fixed address lasts');
    assert.ok(johnDoe.link.startsWith(`${s.fixed}/#join=`));
    const boss = await s.local('POST', '/api/team/people', { name: 'Manager', role: 'viewer' });
    const tester = { key: keyOf(johnDoe.link) };
    const viewer = { key: keyOf(boss.link) };
    assert.equal(/hash|"key"/.test(JSON.stringify(johnDoe.people)), false, 'keys and hashes never leave the server in listings');
    assert.equal(statSync(join(s.sheets, '.testrun', 'app.json')).mode & 0o777, 0o600, 'the file holding the keys is readable by the owner only');

    const me = await s.remote('GET', '/api/app', { key: tester.key });
    assert.deepEqual(me.me, { name: 'John Doe (QA)', role: 'tester', local: false, admin: false });
    assert.equal(me.sheetsDir, '', 'no laptop paths for remote people');
    const d = await s.call('api_loadTab', [TAB, ''], tester);
    const c = d.cases.find((x) => x.id === 'CMS/04');
    const m = await s.call('api_mark', [{ tab: TAB, key: c.key, sh: c.sh, row: c.row, cycle: 'v2.12', expect: '', status: 'Pass' }], tester);
    assert.equal(m.ok, true, m.error);
    assert.equal(m.testedBy, 'John Doe (QA)', 'Tested by is the teammate, not the laptop owner');
    assert.equal((await s.call('api_saveSetup', [{ tabs: [] }], tester)).status, 403, 'Setup is the owner\'s');
    assert.equal((await s.call('api_startCycle', [TAB, 'v9'], tester)).status, 403, 'so are cycles');
    assert.equal((await s.call('api_removeCycle', [TAB, 'Test Status / v2.12'], tester)).status, 403, 'starting or removing them');
    assert.equal((await s.remote('GET', '/api/team', { key: tester.key })).status, 403);
    assert.equal((await s.remote('POST', '/api/app', { key: tester.key, body: { user: 'x' } })).status, 403);
    // Test Run Extension: testers read the media limits and keep their own selection; the host sets the limits and makes Complete Reports
    assert.equal((await s.remote('GET', '/api/media', { key: tester.key })).quality, '1080p');
    assert.equal((await s.remote('POST', '/api/media', { key: tester.key, body: { quality: '720p' } })).status, 403);
    assert.equal((await s.remote('POST', '/api/complete-report', { key: tester.key, body: { book: BOOK } })).status, 403);
    assert.equal((await s.remote('GET', `/api/complete-report?book=${encodeURIComponent(BOOK)}`, { key: tester.key })).status, 403);
    await s.remote('POST', '/api/current', { key: tester.key, body: { book: BOOK, tab: TAB, cycle: 'v2.12', caseKey: 'CMS/04' } });
    assert.equal((await s.remote('GET', '/api/current', { key: tester.key })).current.caseKey, 'CMS/04');
    assert.equal((await s.local('GET', '/api/current')).current, null, 'each person has their own');
    assert.equal((await s.remote('POST', '/api/evidence/remove', { key: viewer.key, body: { book: BOOK, tab: TAB, cycle: 'v2.12', key: 'CMS/04' } })).status, 403, 'viewers do not touch evidence');

    assert.equal((await s.call('api_summary', [TAB, ''], viewer)).ok, true, 'viewers see the summary');
    const vm = await s.call('api_mark', [{ tab: TAB, key: c.key, sh: c.sh, row: c.row, cycle: 'v2.12', expect: 'Pass', status: '' }], viewer);
    assert.deepEqual([vm.status, vm.code], [403, 'FORBIDDEN']);
    assert.equal((await s.remote('POST', '/api/note-bug', { key: viewer.key, body: { title: 'x' } })).status, 403);
    const dl = await s.remote('GET', `/api/books/download?name=${encodeURIComponent(BOOK)}`, { key: viewer.key });
    assert.equal(dl.status, 200, 'anyone invited may download the workbook');

    const status = await s.remote('GET', '/api/status', { key: tester.key });
    assert.equal(status.consoleUrl, `${s.fixed}/`, 'Bug Reporter is told where to open the console');
    const seen = await s.local('GET', '/api/team');
    assert.ok(seen.people.find((p) => p.name === 'John Doe (QA)').lastSeen, 'last seen is kept');

    // A lost link can be copied again: the same link, still working.
    const id = seen.people.find((p) => p.name === 'John Doe (QA)').id;
    assert.equal(seen.people.find((p) => p.id === id).canCopy, true);
    const again = await s.local('POST', '/api/team/people/link', { id });
    assert.equal(again.ok, true, again.error);
    assert.equal(again.link, johnDoe.link, 'the same link as when they were added');
    assert.equal((await s.remote('POST', '/api/team/people/link', { key: tester.key, body: { id } })).status, 403, 'only the owner, at the laptop');
    // A new link replaces the old one; removing someone shuts them out at once.
    const rot = await s.local('POST', '/api/team/people/update', { id, rotate: true });
    assert.equal((await s.remote('GET', '/api/app', { key: tester.key })).status, 401, 'old link stops working');
    assert.equal((await s.local('POST', '/api/team/people/link', { id })).link, rot.link, 'Copy link now gives the new one');
    assert.equal((await s.remote('GET', '/api/app', { key: keyOf(rot.link) })).status, 200, 'new link works');
    await s.local('POST', '/api/team/people/update', { id, role: 'viewer' });
    assert.equal((await s.remote('GET', '/api/app', { key: keyOf(rot.link) })).me.role, 'viewer', 'role changes apply at once');
    await s.local('POST', '/api/team/people/remove', { id });
    assert.equal((await s.remote('GET', '/api/app', { key: keyOf(rot.link) })).status, 401);
    await s.local('POST', '/api/team', { enabled: false });
    assert.equal((await s.remote('GET', '/api/app', { key: viewer.key })).status, 401, 'turning sharing off shuts everyone out');
  } finally { s.close(); }
});

test('a teammate can be given one workbook instead of all', async () => {
  const s = await start();
  try {
    await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', fixedUrl: s.fixed });
    const OTHER = 'Bomet UAT.xlsx';
    writeFileSync(join(s.sheets, OTHER), await buildSampleXlsx());
    const bad = await s.local('POST', '/api/team/people', { name: 'Nobody', role: 'tester', books: ['Missing.xlsx'] });
    assert.equal(bad.code, 'BAD_INPUT', 'only workbooks that exist');
    const add = await s.local('POST', '/api/team/people', { name: 'Ravi', role: 'tester', books: [OTHER] });
    assert.equal(add.ok, true, add.error);
    assert.deepEqual(add.people.find((p) => p.name === 'Ravi').books, [OTHER], 'listed with their workbook');
    const ravi = { key: keyOf(add.link) };
    const app = await s.remote('GET', '/api/app', { key: ravi.key });
    assert.deepEqual(app.books.map((b) => b.name), [OTHER], 'they see only their workbook');
    assert.equal(app.last.book, '', 'not the host\'s open one');
    assert.equal((await s.call('api_bootstrap', [], ravi)).code, 'FORBIDDEN', 'another workbook is refused');
    assert.equal((await s.remote('POST', '/api/call/api_bootstrap', { key: ravi.key, body: { book: OTHER, args: [] } })).ok, true, 'theirs opens');
    assert.equal((await s.remote('POST', '/api/books/select', { key: ravi.key, body: { name: BOOK } })).code, 'FORBIDDEN');
    assert.equal((await s.remote('GET', `/api/books/download?name=${encodeURIComponent(BOOK)}`, { key: ravi.key })).status, 403);
    assert.deepEqual((await s.remote('GET', '/api/suites', { key: ravi.key })).suites.map((x) => x.book), [OTHER], 'Bug Reporter offers only theirs');
    assert.equal((await s.remote('GET', '/api/status', { key: ravi.key })).book, null, 'the host\'s open workbook is not named');
    assert.equal((await s.remote('GET', `/api/evidence/file?book=${encodeURIComponent(BOOK)}&tab=x&cycle=x&key=x`, { key: ravi.key })).status, 403, 'nor its evidence');
    assert.equal((await s.remote('POST', '/api/evidence/remove', { key: ravi.key, body: { book: BOOK, tab: TAB, cycle: 'v2.12', key: 'CMS/01' } })).code, 'FORBIDDEN');
    assert.equal((await s.remote('GET', `/api/ext/suite?book=${encodeURIComponent(BOOK)}&tab=${encodeURIComponent(TAB)}`, { key: ravi.key })).code, 'FORBIDDEN', 'nor in Test Run Extension');
    // All workbooks again
    const id = add.people.find((p) => p.name === 'Ravi').id;
    const all = await s.local('POST', '/api/team/people/update', { id, books: 'all' });
    assert.equal(all.people.find((p) => p.id === id).books, null);
    assert.deepEqual((await s.remote('GET', '/api/app', { key: ravi.key })).books.map((b) => b.name).sort(), [OTHER, BOOK].sort());
    // Kept across a restart (app.json), and never in the listing with keys
    assert.equal(JSON.stringify(all.people).includes('hash'), false);
  } finally { s.close(); }
});

test('Access › Users: each person\'s Automation (on or off) and Start runs, set by the owner only', async () => {
  const s = await start();
  try {
    await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', fixedUrl: s.fixed });
    const before = await s.local('POST', '/api/team/people', { name: 'Ravi', role: 'tester' });
    assert.deepEqual(before.suites, [], 'no suites.json: no linked suites');
    const ravi = before.people.find((p) => p.name === 'Ravi');
    assert.deepEqual([ravi.automationSuites, ravi.startRuns], ['all', true], 'a tester has Automation on and may start runs');
    const id = ravi.id;
    const set = (body) => s.local('POST', '/api/team/people/automation', { id, ...body });
    const of = (r) => { const p = r.people.find((x) => x.id === id); return [p.automationSuites, p.startRuns]; };
    // Automation off: no automated results, and no starting runs until it is on again
    assert.deepEqual(of(await set({ automation: false })), ['none', true], 'Start runs is kept for when Automation is on again');
    const refusedRuns = await set({ startRuns: true });
    assert.deepEqual([refusedRuns.code, /Automation off/.test(refusedRuns.error)], ['BAD_INPUT', true], 'Start runs needs Automation on');
    assert.deepEqual(of(await set({ automation: true })), ['all', true]);
    assert.deepEqual(of(await set({ automationSuites: 'none' })), ['none', true], 'the old field, all or none, still works');
    assert.deepEqual(of(await set({ automationSuites: 'all' })), ['all', true]);
    for (const bad of [['cms'], 'cms', 'everything', 42, null, 'true', { id: 'cms' }]) {
      assert.equal((await set({ automation: bad })).code, 'BAD_INPUT', `refused: ${JSON.stringify(bad)}`);
    }
    assert.equal((await set({ automationSuites: ['cms'] })).code, 'BAD_INPUT', 'no lists of suites any more');
    assert.deepEqual(of(await s.local('GET', '/api/team')), ['all', true], 'a refused change changes nothing');
    assert.equal((await set({})).code, 'BAD_INPUT', 'nothing to change');
    assert.equal((await set({ startRuns: 'yes' })).code, 'BAD_INPUT', 'Start runs is true or false');
    assert.equal((await set({ startRuns: false })).people.find((p) => p.id === id).startRuns, false);
    assert.equal((await set({ startRuns: true, automation: true })).people.find((p) => p.id === id).startRuns, true, 'both at once');

    // View only never starts runs: forced off on the change, and refused after it
    const viewer = await s.local('POST', '/api/team/people/update', { id, role: 'viewer' });
    assert.deepEqual([viewer.people.find((p) => p.id === id).role, viewer.people.find((p) => p.id === id).startRuns], ['viewer', false]);
    const refused = await set({ startRuns: true });
    assert.deepEqual([refused.code, /View only/.test(refused.error)], ['BAD_INPUT', true]);
    assert.equal((await set({ automation: true })).ok, true, 'a viewer still sees automated results');
    const back = await s.local('POST', '/api/team/people/update', { id, role: 'tester' });
    assert.equal(back.people.find((p) => p.id === id).startRuns, true, 'back to Update status: a tester\'s default');
    assert.equal((await s.local('POST', '/api/team/people/automation', { id: 'nobody', startRuns: false })).code, 'GONE');

    // The owner only: not a tester, not through a tunnel
    const mate = await s.local('POST', '/api/team/people', { name: 'Mate', role: 'tester' });
    const r = await s.remote('POST', '/api/team/people/automation', { key: keyOf(mate.link), body: { id: mate.people.find((p) => p.name === 'Mate').id, startRuns: false } });
    assert.equal(r.status, 403, 'a tester cannot change it, not even for themselves');
    assert.equal((await s.local('GET', '/api/team')).people.find((p) => p.name === 'Mate').startRuns, true);
    const listed = JSON.stringify((await s.local('GET', '/api/team')).people);
    assert.equal(/hash|"key"/.test(listed), false, 'still no keys in the listing');

    // Kept in app.json across a restart
    s.close();
    const again = await start({ sheets: s.sheets });
    try {
      const p = (await again.local('GET', '/api/team')).people.find((x) => x.id === id);
      assert.deepEqual([p.role, p.automationSuites, p.startRuns], ['tester', 'all', true]);
    } finally { again.close(); }
  } finally { s.close(); }
});

test('the admin link: the owner from another computer can do everything the laptop can', async () => {
  const s = await start();
  try {
    await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', fixedUrl: s.fixed });
    const made = await s.local('POST', '/api/team/admin', { action: 'new' });
    assert.equal(made.ok, true, made.error);
    assert.equal(made.admin.exists, true);
    assert.equal(JSON.stringify(made.admin).includes('key'), false, 'the key is not listed');
    const admin = { key: keyOf(made.link) };
    const me = await s.remote('GET', '/api/app', { key: admin.key });
    const ownerName = (await s.local('GET', '/api/app')).me.name;
    assert.deepEqual(me.me, { name: ownerName, role: 'owner', local: false, admin: true }, 'it is the owner, under their own name');
    assert.equal(me.sheetsDir, '', 'laptop paths stay on the laptop');
    assert.equal((await s.remote('GET', '/api/team', { key: admin.key })).ok, true, 'team settings');
    assert.equal((await s.call('api_saveSetup', [{ tabs: (await s.call('api_bootstrap', [], admin)).tabs.map((t) => ({ name: t.name, ...t.detected })) }], admin)).ok, true, 'Setup');
    const imp = await new Promise((resolve, reject) => {
      buildSampleXlsx().then((bytes) => {
        const r = http.request({ host: '127.0.0.1', port: new URL(s.base).port, path: `/api/books/import?name=${encodeURIComponent('Remote.xlsx')}`, method: 'POST', headers: { 'X-Test-Run': '1', Host: TUNNEL_HOST, 'X-Forwarded-For': '203.0.113.7', Authorization: `Bearer ${admin.key}`, 'content-length': bytes.length } }, (res) => {
          let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(JSON.parse(b)));
        });
        r.on('error', reject);
        r.end(bytes);
      });
    });
    assert.equal(imp.ok, true, imp.error);
    assert.equal((await s.remote('POST', '/api/app', { key: admin.key, body: { user: 'Host' } })).ok, true, 'your name');
    const del = await s.remote('POST', '/api/books/delete', { key: admin.key, body: { name: 'Remote.xlsx' } });
    assert.equal(del.ok, true, del.error);
    assert.equal(existsSync(join(s.sheets, 'Remote.xlsx')), false, 'and delete a workbook');
    // Copy gives the same link; a new one replaces it; removing it shuts it out
    assert.equal((await s.local('POST', '/api/team/admin', { action: 'copy' })).link, made.link);
    const fresh = await s.local('POST', '/api/team/admin', { action: 'new' });
    assert.equal((await s.remote('GET', '/api/app', { key: admin.key })).status, 401, 'the old admin link stops working');
    assert.equal((await s.remote('GET', '/api/app', { key: keyOf(fresh.link) })).me.role, 'owner');
    await s.local('POST', '/api/team/admin', { action: 'remove' });
    assert.equal((await s.remote('GET', '/api/app', { key: keyOf(fresh.link) })).status, 401);
    // A tester still cannot touch the team
    const t = await s.local('POST', '/api/team/people', { name: 'T', role: 'tester' });
    assert.equal((await s.remote('POST', '/api/team/admin', { key: keyOf(t.link), body: { action: 'new' } })).status, 403);
    assert.equal((await s.remote('POST', '/api/books/delete', { key: keyOf(t.link), body: { name: BOOK } })).status, 403, 'nor delete a workbook');
    assert.equal(existsSync(join(s.sheets, BOOK)), true);
  } finally { s.close(); }
});

test('the hosted page may call it cross-origin (CORS), with the key as the only credential', async () => {
  const s = await start();
  try {
    await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', fixedUrl: s.fixed });
    const p = await s.local('POST', '/api/team/people', { name: 'A', role: 'tester' });
    const pre = await s.remote('OPTIONS', '/api/app', { origin: 'https://owner.github.io', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, x-test-run' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], 'https://owner.github.io');
    assert.match(pre.headers['access-control-allow-headers'], /Authorization/);
    const r = await s.remote('GET', '/api/app', { key: keyOf(p.link), origin: 'https://owner.github.io' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['access-control-allow-origin'], 'https://owner.github.io');
    assert.equal(r.headers['access-control-allow-credentials'], undefined, 'no cookies, ever');
    const page = await fetch(s.base);
    assert.equal(page.status, 200);
  } finally { s.close(); }
});

test('sharing: a quick tunnel gives the address, the gist keeps it, links point at the hosted page', async () => {
  const s = await start();
  const hp = await hostedPage();
  try {
    const saved = await s.local('POST', '/api/team', { enabled: true, publish: true, hostedUrl: hp.url });
    assert.deepEqual([saved.checks.hosted.ok, saved.checks.hosted.code], [true, 'LIVE'], 'the hosted page is checked when saved');
    const early = await s.local('POST', '/api/team/people', { name: 'Too early', role: 'tester' });
    assert.deepEqual([early.code, early.ok], ['NO_ADDRESS', false], 'no link is made that cannot find the laptop');
    assert.equal((await s.local('GET', '/api/team')).people.length, 0, 'and nobody is added');
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.ok, true, on.error);
    assert.equal(on.canInvite, true);
    assert.equal(on.address.tunnel.url, s.cf.url);
    assert.equal(on.address.effective, s.cf.url);
    assert.deepEqual(JSON.parse(readFileSync(s.cf.log, 'utf8').trim()).slice(-2), ['--url', `http://127.0.0.1:${new URL(s.base).port}`], 'the tunnel points at this server');
    assert.equal(on.team.gist, s.gh.id, 'a gist was made');
    const gh = JSON.parse(readFileSync(s.gh.log, 'utf8').trim().split('\n')[0]);
    assert.deepEqual(gh.args.slice(0, 4), ['api', '-X', 'POST', 'gists']);
    assert.equal(gh.body.public, false, 'a secret gist');
    assert.deepEqual(JSON.parse(gh.body.files['test-run.json'].content).url, s.cf.url);

    const p = await s.local('POST', '/api/team/people', { name: 'Ravi', role: 'tester' });
    assert.ok(p.link.startsWith(`${hp.url}#join=`), p.link);
    assert.match(p.link, /&gist=0123456789abcdef/);
    assert.equal(p.linkWarning, '');

    const off = await s.local('POST', '/api/team/share', { on: false });
    assert.equal(off.address.tunnel.running, false);
    await s.local('POST', '/api/team/share', { on: true });
    const lines = readFileSync(s.gh.log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, 'same address: the gist is not rewritten');
  } finally { s.close(); hp.close(); }
});

test('a hosted page that is not live is reported, and links name the address meanwhile', async () => {
  const s = await start();
  const hp = await hostedPage();
  try {
    const repo = await s.local('POST', '/api/team', { enabled: true, publish: true, hostedUrl: 'https://github.com/Owner/Repo/tree/branch/test-run-console' });
    assert.equal(repo.code, 'BAD_INPUT', 'a github.com repository page is refused');
    assert.match(repo.error, /GitHub Pages address/);
    const missing = await s.local('POST', '/api/team', { hostedUrl: hp.missing });
    assert.deepEqual([missing.checks.hosted.ok, missing.checks.hosted.code], [false, 'NOT_LIVE']);
    await s.local('POST', '/api/team/share', { on: true });
    const p = await s.local('POST', '/api/team/people', { name: 'Ravi', role: 'tester' });
    assert.equal(p.link.split('#')[0], `${s.cf.url}/`, 'the link opens the console on the laptop directly');
    assert.match(p.linkWarning, /not live yet/);
    const fixedUp = await s.local('POST', '/api/team', { hostedUrl: hp.url });
    assert.equal(fixedUp.checks.hosted.ok, true);
    const p2 = await s.local('POST', '/api/team/people', { name: 'Asha', role: 'viewer' });
    assert.ok(p2.link.startsWith(hp.url), 'once live, links open the hosted page');
  } finally { s.close(); hp.close(); }
});

test('a dropped tunnel comes back by itself with its new address in the gist; sharing resumes when Test Run restarts', async () => {
  const urls = ['https://first-try.trycloudflare.com', 'https://second-try.trycloudflare.com'];
  const s = await start({ cloudflared: { urls, exitAfterMs: 1500 }, restartDelays: [100] });
  let s2 = null;
  try {
    await s.local('POST', '/api/team', { enabled: true, publish: true });
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.address.tunnel.url, urls[0]);
    assert.equal(on.team.sharing, true);
    // cloudflared exits: Test Run notices, says so, and starts it again
    const gistWrites = () => readFileSync(s.gh.log, 'utf8').trim().split('\n').length;
    const back = await until(async () => { const t = await s.local('GET', '/api/team'); return t.address.tunnel.url === urls[1] && gistWrites() === 2 && t; });
    assert.equal(back.address.effective, urls[1]);
    const gists = readFileSync(s.gh.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(gists.map((g) => JSON.parse(g.body.files['test-run.json'].content).url), urls, 'the gist follows the new address');
    assert.deepEqual(gists[1].args.slice(0, 3), ['api', '-X', 'PATCH'], 'the same gist is updated');
    // Test Run stops (Ctrl+C) and starts again: sharing comes back on
    await s.local('POST', '/api/team/share', { on: false });
    assert.equal(s.server.share.wanted(), false, 'Stop means stop');
    await s.local('POST', '/api/team/share', { on: true });
    s.server.share.stop({ forget: false });
    s.close();
    s2 = await start({ sheets: s.sheets });
    assert.equal(s2.server.share.wanted(), true, 'a restarted Test Run shares again');
  } finally { s.close(); if (s2) s2.close(); }
});

const gistUrls = (s) => (existsSync(s.gh.log) ? readFileSync(s.gh.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((g) => g.body && g.body.files).map((g) => JSON.parse(g.body.files['test-run.json'].content).url) : []);

test('a quick tunnel address goes in links and the gist only once it reaches this host-server; one that never does is replaced', async () => {
  const urls = ['https://never-live.trycloudflare.com', 'https://second-try.trycloudflare.com'];
  const asked = [];
  const tunnelCheck = async (url, instance) => {
    asked.push([url, instance]);
    return url === urls[0] ? { state: 'missing', detail: 'never-live.trycloudflare.com is not in DNS yet' } : { state: 'ok', detail: '' };
  };
  const s = await start({ cloudflared: { urls }, restartDelays: [100], tunnelCheck, tunnelTimes: { waitMs: 800, everyMs: 50 } });
  try {
    await s.local('POST', '/api/team', { enabled: true, publish: true });
    const pending = s.local('POST', '/api/team/share', { on: true });
    const checking = await until(async () => { const t = await s.local('GET', '/api/team'); return t.address.tunnel.checking === urls[0] && t; });
    assert.deepEqual([checking.address.tunnel.url, checking.address.effective, checking.canInvite], ['', '', false], 'not handed out while it is being checked');
    assert.equal(checking.address.tunnel.running, true);
    assert.deepEqual(gistUrls(s), [], 'nor written to the gist');
    const early = await s.local('POST', '/api/team/people', { name: 'Too early', role: 'tester' });
    assert.equal(early.code, 'NO_ADDRESS', 'no invite link for an address not seen to work');
    await pending;
    const back = await until(async () => { const t = await s.local('GET', '/api/team'); return t.address.tunnel.url === urls[1] && gistUrls(s).length === 1 && t; });
    assert.equal(back.address.tunnel.checking, '');
    assert.deepEqual(gistUrls(s), [urls[1]], 'only the address that works reaches the gist');
    assert.ok(asked.every(([, id]) => /^[0-9a-f]{16}$/.test(id)) && new Set(asked.map(([, id]) => id)).size === 1, 'checked against this Test Run\'s own instance id');
    assert.ok(s.logs.some((m) => /never-live\.trycloudflare\.com, but it did not reach this host-server within 1 seconds \(never-live\.trycloudflare\.com is not in DNS yet\)\. Trying a new tunnel/.test(m)), s.logs.join('\n'));
    assert.equal(readFileSync(s.cf.log, 'utf8').trim().split('\n').length, 2, 'a second tunnel was opened');
  } finally { s.close(); }
});

test('an address this host-server cannot check at all is shared anyway, and says so', async () => {
  const s = await start({ tunnelCheck: async () => ({ state: 'unknown', detail: 'ECONNRESET' }), tunnelTimes: { unsureMs: 150, waitMs: 5000, everyMs: 30 } });
  try {
    await s.local('POST', '/api/team', { enabled: true, publish: true });
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.address.tunnel.url, s.cf.url);
    assert.match(on.address.tunnel.unsure, /could not check that the address reaches it \(ECONNRESET\), so it is shared unchecked/);
    assert.deepEqual(gistUrls(s), [s.cf.url]);
  } finally { s.close(); }
});

test('a shared address that stops reaching this host-server is replaced, while cloudflared keeps running', async () => {
  const urls = ['https://went-dark.trycloudflare.com', 'https://fresh-one.trycloudflare.com'];
  let first = 'ok';
  const tunnelCheck = async (url) => (url === urls[0] ? { state: first, detail: first === 'other' ? 'the address answers 530, not this host-server' : first === 'unknown' ? 'ETIMEDOUT' : '' } : { state: 'ok', detail: '' });
  const s = await start({ cloudflared: { urls }, restartDelays: [50], tunnelCheck, tunnelTimes: { watchMs: 60, recheckMs: 30, everyMs: 20 } });
  try {
    await s.local('POST', '/api/team', { enabled: true, publish: true });
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.address.tunnel.url, urls[0]);
    first = 'unknown'; // this computer's own connection hiccups: nothing is replaced
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await s.local('GET', '/api/team')).address.tunnel.url, urls[0], 'a check that cannot tell does not replace the tunnel');
    first = 'other'; // Cloudflare stops serving it
    const back = await until(async () => { const t = await s.local('GET', '/api/team'); return t.address.tunnel.url === urls[1] && gistUrls(s).length === 2 && t; });
    assert.deepEqual(gistUrls(s), urls, 'the gist follows the new address');
    assert.match(back.address.tunnel.notice, /the address went-dark\.trycloudflare\.com stopped reaching this host-server \(the address answers 530, not this host-server\), so Test Run opened a new tunnel\./);
    const off = await s.local('POST', '/api/team/share', { on: false });
    assert.deepEqual([off.address.tunnel.notice, off.address.tunnel.running], ['', false], 'Stop clears it');
  } finally { s.close(); }
});

test('checking an address: this Test Run, another one, a Cloudflare error page, no such name, no answer', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url !== '/api/status' || req.headers['x-test-run'] !== '1') { res.writeHead(404); res.end(); return; }
    const host = req.headers.host.split(':')[0];
    if (host === 'error.example') { res.writeHead(530, { 'content-type': 'text/html' }); res.end('<h1>Error 1033</h1>'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'test-run', instance: host === 'other.example' ? 'beef' : 'abc123' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const lookup = async (h) => {
    if (h.endsWith('.trycloudflare.com')) throw Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' });
    if (h === 'slow.example') throw Object.assign(new Error('queryA ETIMEOUT'), { code: 'ETIMEOUT' });
    return ['127.0.0.1'];
  };
  try {
    assert.deepEqual(await checkAddress(`http://127.0.0.1:${port}`, 'abc123'), { state: 'ok', detail: '' });
    assert.equal((await checkAddress(`http://ours.example:${port}`, 'abc123', { lookup })).state, 'ok', 'connects where the lookup says');
    assert.deepEqual(await checkAddress(`http://other.example:${port}`, 'abc123', { lookup }), { state: 'other', detail: 'another Test Run answers there' });
    assert.deepEqual(await checkAddress(`http://error.example:${port}`, 'abc123', { lookup }), { state: 'other', detail: 'the address answers 530, not this host-server' });
    assert.deepEqual(await checkAddress('https://not-yet.trycloudflare.com', 'abc123', { lookup }), { state: 'missing', detail: 'not-yet.trycloudflare.com is not in DNS yet' });
    assert.deepEqual(await checkAddress('https://slow.example', 'abc123', { lookup }), { state: 'unknown', detail: 'DNS: ETIMEOUT' });
  } finally { srv.close(); }
  assert.equal((await checkAddress(`http://127.0.0.1:${port}`, 'abc123')).state, 'unknown', 'nothing listening: cannot tell');
});

test('a fixed address through a Cloudflare named tunnel: Test Run runs it', async () => {
  const s = await start();
  try {
    const bad = await s.local('POST', '/api/team', { enabled: true, mode: 'fixed', tunnelName: 'no spaces allowed' });
    assert.equal(bad.code, 'BAD_INPUT');
    await s.local('POST', '/api/team', { mode: 'fixed', fixedUrl: s.fixed, tunnelName: 'test-run' });
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.ok, true, on.error);
    assert.deepEqual([on.address.tunnel.kind, on.address.tunnel.running, on.address.effective], ['named', true, s.fixed]);
    assert.deepEqual(JSON.parse(readFileSync(s.cf.log, 'utf8').trim()), ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${new URL(s.base).port}`, 'test-run']);
    assert.equal(on.checks.fixed.ok, true);
    const off = await s.local('POST', '/api/team/share', { on: false });
    assert.equal(off.address.tunnel.running, false);
  } finally { s.close(); }
});

test('sharing problems are reported, not thrown', async () => {
  const s = await start({ ghFail: true });
  const hp = await hostedPage();
  try {
    await s.local('POST', '/api/team', { enabled: true, publish: true, hostedUrl: hp.url });
    const on = await s.local('POST', '/api/team/share', { on: true });
    assert.equal(on.address.tunnel.url, s.cf.url, 'the tunnel still works');
    assert.match(on.team.publishError, /Bad credentials/);
    const p = await s.local('POST', '/api/team/people', { name: 'Ravi', role: 'tester' });
    assert.match(p.link, /&server=https%3A%2F%2Fquick-brown-fox/, 'without the gist, the link names the address');
    assert.match(p.linkWarning, /gist is not ready/);
    assert.equal((await s.local('POST', '/api/team', { fixedUrl: 'ftp://x' })).code, 'BAD_INPUT');
  } finally { s.close(); hp.close(); }
  const srv = createServer({ sheetsDir: mkdtempSync(join(tmpdir(), 'testrun-team-')), tunnelBin: '/nope/cloudflared' });
  await srv.listenOn(0);
  try {
    srv.share.enable();
    await srv.share.start();
    assert.match(srv.share.info().address.tunnel.error, /brew install cloudflared/);
  } finally { srv.close(); }
});

test('team helpers: invite links, keys, local requests, permissions, the Pages address', () => {
  const team = normalizeTeam({ enabled: true });
  const { person, key } = addPerson(team, { name: 'A', role: 'nonsense' });
  assert.equal(person.role, 'tester', 'unknown roles become tester');
  assert.equal(personForKey(team, key), person);
  assert.equal(normalizeTeam({ enabled: true, people: [{ ...person }] }).people[0].key, key, 'the key is kept when it matches its hash');
  assert.equal(normalizeTeam({ enabled: true, people: [{ ...person, key: 'x'.repeat(32) }] }).people[0].key, '', 'a key that does not match is dropped');
  const { key: _k, ...older } = person;
  assert.equal(normalizeTeam({ enabled: true, people: [older] }).people[0].key, '', 'people added before keys were kept: no copy, New link once');
  assert.equal(personForKey(team, key + 'x'), null);
  assert.equal(personForKey({ ...team, enabled: false }, key), null);
  assert.deepEqual(inviteLink(team, 'https://a.example', 'K'), { link: 'https://a.example/#join=K', warning: inviteLink(team, 'https://a.example', 'K').warning });
  assert.match(inviteLink(team, 'https://a.example', 'K').warning, /changes when sharing restarts/);
  assert.equal(inviteLink({ ...team, mode: 'fixed', fixedUrl: 'https://a.example' }, 'https://a.example', 'K').warning, '', 'a fixed address lasts');
  assert.equal(normalizeTeam({ fixedUrl: 'https://a.example' }).mode, 'fixed', 'an existing fixed address keeps working after the upgrade');
  assert.equal(normalizeTeam({}).mode, 'quick');
  const hosted = { ...team, hostedUrl: 'https://o.github.io/r/test-run', publish: true, gist: 'abc' };
  assert.equal(inviteLink(hosted, 'https://a.example', 'K', { hostedLive: false }).link, 'https://a.example/#join=K', 'not live: straight to the laptop');
  assert.equal(inviteLink({ ...team, hostedUrl: 'https://o.github.io/r/test-run', publish: true, gist: 'abc' }, '', 'K').link, 'https://o.github.io/r/test-run/#join=K&gist=abc');
  assert.deepEqual([inviteLink(team, '', 'K').link, /no address yet/.test(inviteLink(team, '', 'K').warning)], ['', true]);
  assert.equal(inviteLink({ ...team, hostedUrl: 'https://o.github.io/r/test-run' }, '', 'K').link, '', 'a hosted page alone cannot find the laptop');
  const req = (host, extra = {}) => ({ headers: { host, ...extra } });
  assert.equal(isLocalRequest(req('127.0.0.1:5178'), 5178), true);
  assert.equal(isLocalRequest(req('localhost:5178'), 5178), true);
  assert.equal(isLocalRequest(req('127.0.0.1:5178', { 'cf-connecting-ip': '1.2.3.4' }), 5178), false);
  assert.equal(isLocalRequest(req('x.trycloudflare.com'), 5178), false);
  assert.equal(mayCall({ role: 'viewer' }, 'api_summary'), true);
  assert.equal(mayCall({ role: 'viewer' }, 'api_mark'), false);
  assert.equal(mayCall({ role: 'tester' }, 'api_mark'), true);
  assert.equal(mayCall({ role: 'tester' }, 'api_saveSetup'), false);
  assert.equal(mayCall({ role: 'owner' }, 'api_saveSetup'), true);
  assert.equal(pagesUrlFromRemote('https://github.com/Gurjeet-eGov/Claude-Extensions.git'), 'https://gurjeet-egov.github.io/Claude-Extensions/test-run/');
  assert.equal(pagesUrlFromRemote('git@github.com:Org/repo.git'), 'https://org.github.io/repo/test-run/');
  assert.equal(cleanUrl('https://x.example/path/'), 'https://x.example/path');
  assert.equal(cleanUrl('javascript:alert(1)'), '');
});

test('team helpers: Automation on or off, and Start runs, per person', () => {
  assert.deepEqual([cleanSuites(), cleanSuites(''), cleanSuites('all'), cleanSuites('none'), cleanSuites(false), cleanSuites([]), cleanSuites(['a', 'a', ' b ', '', 3])], ['all', 'all', 'all', 'none', 'none', 'none', 'all'],
    'a list of suites from before suites had workbooks reads as on; an empty one as off');
  assert.equal(cleanSuites('cms'), 'all', 'one id: on');
  assert.equal(cleanSuites({ x: 1 }), 'all', 'junk reads as the default');
  const team = normalizeTeam({ enabled: true });
  const t = addPerson(team, { name: 'T', role: 'tester' }).person;
  const v = addPerson(team, { name: 'V', role: 'viewer', startRuns: true }).person;
  assert.deepEqual([t.automationSuites, t.startRuns], ['all', true], 'a tester: Automation on, may start runs');
  assert.deepEqual([v.automationSuites, v.startRuns], ['all', false], 'View only never starts runs, whatever was asked');
  // normalize keeps them (it drops unknown keys), and fills them in for people added before they existed
  const kept = normalizeTeam({ enabled: true, people: [{ ...t, automationSuites: ['cms'], startRuns: false, extra: 1 }, { ...v, startRuns: true }] }).people;
  assert.deepEqual([kept[0].automationSuites, kept[0].startRuns, kept[0].extra], ['all', false, undefined], 'a saved list of suites reads as Automation on');
  assert.equal(kept[1].startRuns, false, 'a viewer stored with Start runs on is read as off');
  const { automationSuites: _a, startRuns: _s, ...older } = t;
  const old = normalizeTeam({ enabled: true, people: [older, { ...older, role: 'viewer' }] }).people;
  assert.deepEqual(old.map((p) => [p.automationSuites, p.startRuns]), [['all', true], ['all', false]], 'older people get the defaults');
  assert.equal(normalizeTeam({ enabled: true, people: [{ ...t, automationSuites: 'none' }] }).people[0].automationSuites, 'none');
  // Changing access: View only turns Start runs off; Update status gives the default back
  const p = { ...t, startRuns: true };
  setRole(p, 'viewer');
  assert.deepEqual([p.role, p.startRuns], ['viewer', false]);
  setRole(p, 'tester');
  assert.deepEqual([p.role, p.startRuns], ['tester', true]);
  p.startRuns = false;
  setRole(p, 'tester');
  assert.equal(p.startRuns, false, 'the same access again changes nothing');
  setRole(p, 'owner');
  assert.equal(p.role, 'tester', 'only the two roles');
  // What the page sees
  const pub = publicPeople({ people: [{ ...t, automationSuites: ['cms'], startRuns: false }] })[0];
  assert.deepEqual([pub.automationSuites, pub.startRuns, 'key' in pub, 'hash' in pub], ['all', false, false, false], 'a saved list reads as on');
  // For the automation routes
  assert.equal(maySeeSuite({ role: 'owner', automationSuites: 'none' }, 'cms'), true, 'the owner sees every suite');
  assert.equal(maySeeSuite({ role: 'viewer', automationSuites: 'all' }, 'cms'), true);
  assert.equal(maySeeSuite({ role: 'tester', automationSuites: ['notif'] }, 'cms'), true, 'a list from before: on, every suite of their workbooks');
  assert.equal(maySeeSuite({ role: 'tester', automationSuites: 'none' }, 'cms'), false);
  assert.equal(maySeeSuite(null, 'cms'), false);
  assert.equal(mayStartRuns({ role: 'owner' }, 'cms'), true);
  assert.equal(mayStartRuns({ role: 'tester', automationSuites: ['cms'], startRuns: true }, 'cms'), true);
  assert.equal(mayStartRuns({ role: 'tester', automationSuites: 'none', startRuns: true }, 'cms'), false, 'not with Automation off');
  assert.equal(mayStartRuns({ role: 'tester', automationSuites: 'all', startRuns: false }, 'cms'), false);
  assert.equal(mayStartRuns({ role: 'viewer', automationSuites: 'all', startRuns: true }, 'cms'), false, 'never View only');
});
