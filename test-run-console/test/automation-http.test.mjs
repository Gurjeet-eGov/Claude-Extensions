// Automation over HTTP (/api/automation/*): link a suite, import results (one file, several,
// a zip), the run view's data, Excel made on demand, delete, re-attach, keeping the last N runs,
// and who may read or act: a viewer reads but doesn't import; someone without the workbook sees nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import { createServer } from '../server.mjs';
import { buildSampleXlsx } from '../dev/sample-workbook.mjs';
import { hashKey, newKey } from '../lib/team.mjs';

const BOOK = 'CMS Sign Off (sample).xlsx';
const TAB = 'CMS 2.20.1';
const fx = (name) => readFileSync(new URL(`./fixtures/automation/${name}`, import.meta.url));
const KEYS = { viewer: newKey(), tester: newKey(), outsider: newKey() };

async function start({ keep, app } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'testrun-autohttp-'));
  const sheets = join(dir, 'sheets');
  mkdirSync(join(sheets, '.testrun'), { recursive: true });
  // a team: a viewer, a tester, and a tester given another workbook only
  writeFileSync(join(sheets, '.testrun', 'app.json'), JSON.stringify({
    user: 'Host',
    team: { enabled: true, people: [
      { id: 'v1', name: 'Meera', role: 'viewer', hash: hashKey(KEYS.viewer) },
      { id: 't1', name: 'Priya', role: 'tester', hash: hashKey(KEYS.tester) },
      { id: 't2', name: 'Rahul', role: 'tester', hash: hashKey(KEYS.outsider), books: ['Bomet UAT.xlsx'] },
    ] },
    ...(keep ? { automation: { keep } } : {}),
    ...(app || {}),
  }));
  const server = createServer({ sheetsDir: sheets, ghPath: '/nope/gh' });
  writeFileSync(join(sheets, BOOK), await buildSampleXlsx());
  const base = await server.listenOn(0);
  const req = async (method, path, { body, raw, type, key } = {}) => {
    const headers = { 'X-Test-Run': '1' };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (raw !== undefined && type) headers['content-type'] = type;
    const r = await fetch(base + path.replace(/^\//, ''), { method, headers, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get('content-type') || '';
    if (ct.startsWith('application/json')) return { status: r.status, ...JSON.parse(buf.toString('utf8')) };
    return { status: r.status, type: ct, disposition: r.headers.get('content-disposition'), buf };
  };
  const call = (fn, ...args) => req('POST', `/api/call/${fn}`, { body: { book: BOOK, args } });
  const boot = await call('api_bootstrap');
  await call('api_saveSetup', { tabs: boot.tabs.map((t) => ({ name: t.name, ...t.detected })) });
  const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const importFile = (suite, name, buf, attach = { book: BOOK, tab: TAB, cycle: 'v2.12' }, extra = {}, key) =>
    req('POST', `/api/automation/import?${q({ suite, name, ...attach, ...extra })}`, { raw: buf, key });
  return { server, base, sheets, req, call, q, importFile, close: () => server.close() };
}

/** The Playwright fixture as an earlier run: its first failing test passed then. */
const earlierPlaywright = () => Buffer.from(fx('playwright-junit.xml').toString('utf8').replace('2026-11-24T04:53:00.000Z', '2026-11-22T12:35:00.000Z').replace(/<failure message="assign[\s\S]*?<\/failure>/, ''));

test('link a suite, import results, read the run view\'s data, download Excel, delete', async () => {
  const s = await start();
  try {
    const empty = await s.req('GET', '/api/automation');
    assert.deepEqual([empty.ok, empty.suites, empty.runs, empty.keep, empty.canAct, empty.isOwner], [true, [], [], 2, true, true]);
    const linked = await s.req('POST', '/api/automation/suites', { body: { name: 'CMS Automation', repo: 'https://github.com/Gurjeet-eGov/CMS-Automation', casePattern: 'CMS/\\d+', masking: 'otp=\\d{6}' } });
    assert.equal(linked.ok, true, linked.error);
    assert.deepEqual([linked.suite.id, linked.suite.repo, linked.created], ['cms-automation', 'Gurjeet-eGov/CMS-Automation', true]);
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { name: 'Bad', casePattern: '(' } })).code, 'BAD_INPUT');
    const id = linked.suite.id;

    // a dry run first: what the file holds, nothing kept
    const pre = await s.req('POST', `/api/automation/preview?suite=${id}&name=results.xml`, { raw: fx('playwright-junit.xml') });
    assert.deepEqual([pre.ok, pre.format, pre.formatLabel, pre.totals.total, pre.totals.failed], [true, 'junit', 'JUnit XML', 5, 2]);
    assert.equal((await s.req('GET', '/api/automation')).runs.length, 0);
    assert.equal((await s.req('POST', `/api/automation/preview?suite=${id}&name=notes.txt`, { raw: Buffer.from('hello') })).code, 'BAD_FORMAT');

    // never without a workbook › test suite › cycle that exists
    assert.equal((await s.req('POST', `/api/automation/import?suite=${id}&name=r.xml`, { raw: fx('robot-xunit.xml') })).code, 'NO_ATTACH');
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), { book: BOOK, tab: TAB })).code, 'NO_ATTACH', 'no cycle');
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), { book: BOOK, tab: TAB, cycle: 'v9.99' })).code, 'NO_CYCLE');
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), { book: BOOK, tab: 'Nope', cycle: 'v2.12' })).ok, false);
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), { book: 'Gone.xlsx', tab: TAB, cycle: 'v2.12' })).code, 'NO_BOOK');
    assert.equal((await s.importFile('nope', 'r.xml', fx('robot-xunit.xml'))).code, 'NO_SUITE');
    assert.equal((await s.req('GET', '/api/automation')).runs.length, 0, 'nothing was kept');

    const first = await s.importFile(id, 'results.xml', earlierPlaywright(), undefined, { branch: 'master', env: 'net_two' });
    assert.equal(first.ok, true, first.error);
    const second = await s.importFile(id, 'results.xml', fx('playwright-junit.xml'), undefined, { branch: 'master', env: 'net_two' });
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.run.attach, { book: BOOK, tab: TAB, cycle: 'v2.12' });
    assert.equal(second.run.passRate, 40, '2 passed of 5, the skipped one included');
    assert.equal(second.run.tests, undefined, 'the summary, not the tests');

    const list = await s.req('GET', '/api/automation');
    assert.deepEqual(list.runs.map((r) => r.id), [second.run.id, first.run.id], 'newest first');
    assert.deepEqual([list.runs[0].prev.id, list.runs[0].prev.passRate], [first.run.id, 60], 'for "↓ from 60%"');
    assert.equal(list.suites[0].format, 'junit');

    const one = await s.req('GET', `/api/automation/run?id=${second.run.id}`);
    assert.equal(one.ok, true);
    assert.equal(one.run.tests.length, 5);
    assert.equal(one.previous.id, first.run.id);
    assert.equal(one.compare.newFailures.length, 1);
    assert.equal(one.compare.stillFailing.length, 1);
    assert.equal(one.causes.length, 2);
    assert.deepEqual(one.history.runs.map((r) => r.id), [first.run.id, second.run.id]);
    const gro = one.run.tests.find((t) => t.title.includes('GRO assigns'));
    assert.deepEqual(one.history.byTest[gro.id], ['pass', 'fail']);
    assert.deepEqual(gro.caseIds, ['CMS/02']);
    assert.deepEqual(one.files.map((f) => f.file).sort(), ['api/search.spec.ts', 'pgr/assign.spec.ts']);
    assert.deepEqual(one.kept.map((m) => m.id), [second.run.id, first.run.id]);
    assert.equal((await s.req('GET', '/api/automation/run?id=20200101-000000-abcdef')).code, 'GONE');

    // Excel, made now
    const x = await s.req('GET', `/api/automation/excel?id=${second.run.id}`);
    assert.equal(x.status, 200);
    assert.equal(x.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(decodeURIComponent(x.disposition), /CMS Automation - .* - results\.xlsx/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.buf);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'Results']);
    const res = wb.getWorksheet('Results');
    assert.deepEqual(res.getRow(1).values.slice(1), ['Suite', 'File', 'Test', 'Tags', 'Case IDs', 'Status', 'Duration (s)', 'Retries', 'Message']);
    assert.equal(res.rowCount, 6);
    const groRow = res.getRows(2, 5).find((r) => String(r.getCell(3).value).includes('GRO assigns'));
    assert.deepEqual([groRow.getCell(2).value, groRow.getCell(5).value, groRow.getCell(6).value, groRow.getCell(7).value], ['pgr/assign.spec.ts', 'CMS/02', 'Failed', 30]);
    const sum = wb.getWorksheet('Summary');
    const rowOf = (k) => sum.getRows(1, sum.rowCount).find((r) => r.getCell(1).value === k);
    assert.equal(rowOf('Failed').getCell(2).value, 2);
    assert.equal(rowOf('Test cycle').getCell(2).value, 'v2.12');
    assert.ok(!existsSync(join(s.sheets, '.testrun', 'automation', 'runs', `${second.run.id}.xlsx`)), 'never kept');

    // delete
    const del = await s.req('POST', '/api/automation/delete', { body: { id: first.run.id } });
    assert.equal(del.ok, true);
    assert.deepEqual(del.kept.map((m) => m.id), [second.run.id]);
    assert.ok(!existsSync(join(s.sheets, '.testrun', 'automation', 'runs', `${first.run.id}.json.gz`)));
    assert.equal((await s.req('GET', `/api/automation/run?id=${first.run.id}`)).code, 'GONE');
    assert.equal((await s.req('POST', '/api/automation/delete', { body: { id: first.run.id } })).code, 'GONE');
  } finally { s.close(); }
});

test('several files in one upload, or a zip, make one run; the third run of a cycle removes the oldest', async () => {
  const s = await start();
  try {
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'Notifications API', casePattern: 'NOTIF/\\d+' } })).suite.id;
    const boundary = 'testrunBoundary42';
    const part = (name, buf, type) => Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), buf, Buffer.from('\r\n')]);
    const body = Buffer.concat([part('robot.xml', fx('robot-xunit.xml'), 'text/xml'), part('ctrf.json', fx('ctrf-report.json'), 'application/json'), Buffer.from(`--${boundary}--\r\n`)]);
    const at = s.q({ book: BOOK, tab: TAB, cycle: 'v2.12' });
    const multi = await s.req('POST', `/api/automation/import?suite=${id}&${at}`, { raw: body, type: `multipart/form-data; boundary=${boundary}` });
    assert.equal(multi.ok, true, multi.error);
    assert.equal(multi.run.totals.total, 9);
    assert.equal(multi.run.source.fileName, '2 files');
    assert.equal(multi.run.source.format, 'mixed');
    assert.deepEqual([multi.run.branch, multi.run.sha, multi.run.env], ['develop', 'c81e09d', 'staging'], 'from the CTRF file when the form leaves them empty');

    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file('surefire/TEST-LoginTest.xml', fx('surefire.xml'));
    zip.file('cypress/results-1.xml', fx('cypress-junit.xml'));
    const zipped = await s.importFile(id, 'test-results.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    assert.equal(zipped.ok, true, zipped.error);
    assert.equal(zipped.run.totals.total, 7);
    assert.deepEqual(zipped.removed, []);

    // the oldest by when it ran (the Cypress file in the zip ran on 21 Nov), not by when it came in
    assert.ok(zipped.run.startedAt < multi.run.startedAt);
    const third = await s.importFile(id, 'results.xml', fx('playwright-junit.xml'));
    assert.equal(third.ok, true, third.error);
    assert.deepEqual(third.removed.map((m) => m.id), [zipped.run.id], 'the oldest of that suite and cycle');
    assert.deepEqual(third.kept.map((m) => m.id), [third.run.id, multi.run.id]);
    // another cycle is another group
    const elsewhere = await s.importFile(id, 'results.xml', fx('robot-xunit.xml'), { book: BOOK, tab: 'CMS 2.20.1 Features', cycle: 'v2.20' });
    assert.deepEqual(elsewhere.removed, []);
    assert.equal((await s.req('GET', '/api/automation')).runs.length, 3);

    // attach to another cycle
    const moved = await s.req('POST', '/api/automation/reattach', { body: { id: elsewhere.run.id, book: BOOK, tab: TAB, cycle: 'v2.12' } });
    assert.equal(moved.ok, true, moved.error);
    assert.equal(moved.run.attach.tab, TAB);
    assert.deepEqual(moved.removed.map((m) => m.id), [multi.run.id], 'the new cycle\'s oldest makes room (same start; it came in first)');
    assert.equal((await s.req('POST', '/api/automation/reattach', { body: { id: third.run.id, book: BOOK, tab: TAB, cycle: 'v0' } })).code, 'NO_CYCLE');

    // deleting the workbook deletes its runs
    assert.equal((await s.req('POST', '/api/books/delete', { body: { name: BOOK } })).ok, true);
    assert.equal((await s.req('GET', '/api/automation')).runs.length, 0);
  } finally { s.close(); }
});

test('the host\'s keep setting (app.json automation.keep) decides how many runs stay', async () => {
  const s = await start({ keep: 1 });
  try {
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS' } })).suite.id;
    const a = await s.importFile(id, 'a.xml', earlierPlaywright());
    const b = await s.importFile(id, 'b.xml', fx('playwright-junit.xml'));
    assert.deepEqual(b.removed.map((m) => m.id), [a.run.id]);
    assert.equal((await s.req('GET', '/api/automation')).keep, 1);
    const old = await s.importFile(id, 'old.xml', earlierPlaywright());
    assert.equal(old.code, 'TOO_OLD', 'older than the one kept: refused, not kept and removed at once');
    const app = JSON.parse(readFileSync(join(s.sheets, '.testrun', 'app.json'), 'utf8'));
    assert.deepEqual(app.automation, { keep: 1, checkEvery: 5, excludeEnvironments: ['github-pages'] }, 'kept when app.json is saved');
  } finally { s.close(); }
});

test('a viewer reads results but cannot import or change them; without the workbook, a run cannot be seen', async () => {
  const s = await start();
  try {
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS Automation', masking: ['s3cr3t-value'] } })).suite.id;
    const run = (await s.importFile(id, 'results.xml', fx('playwright-junit.xml'))).run;

    const v = await s.req('GET', '/api/automation', { key: KEYS.viewer });
    assert.deepEqual([v.ok, v.canAct, v.isOwner, v.runs.length], [true, false, false, 1]);
    assert.deepEqual(v.suites[0].masking, [], 'masking rules (they may name a secret) only for those who can change them');
    assert.equal((await s.req('GET', `/api/automation/run?id=${run.id}`, { key: KEYS.viewer })).ok, true);
    assert.equal((await s.req('GET', `/api/automation/excel?id=${run.id}`, { key: KEYS.viewer })).status, 200, 'and download it');
    const imp = await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), undefined, {}, KEYS.viewer);
    assert.deepEqual([imp.status, imp.code], [403, 'FORBIDDEN']);
    assert.equal((await s.req('POST', `/api/automation/preview?suite=${id}`, { raw: fx('robot-xunit.xml'), key: KEYS.viewer })).status, 403);
    assert.equal((await s.req('POST', '/api/automation/delete', { body: { id: run.id }, key: KEYS.viewer })).status, 403);
    assert.equal((await s.req('POST', '/api/automation/reattach', { body: { id: run.id, book: BOOK, tab: TAB, cycle: 'v2.12' }, key: KEYS.viewer })).status, 403);
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { name: 'Mine' }, key: KEYS.viewer })).status, 403);

    // a tester may import and link (startRuns defaults to on), but only the host unlinks a suite
    const t = await s.req('GET', '/api/automation', { key: KEYS.tester });
    assert.deepEqual([t.canAct, t.suites[0].masking], [true, ['s3cr3t-value']]);
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), undefined, {}, KEYS.tester)).ok, true);
    assert.equal((await s.req('POST', '/api/automation/suites/remove', { body: { id }, key: KEYS.tester })).status, 403);

    // given another workbook only: the run and its targets are not there for them
    const o = await s.req('GET', '/api/automation', { key: KEYS.outsider });
    assert.deepEqual([o.ok, o.runs.length, o.suites.length], [true, 0, 1]);
    assert.equal((await s.req('GET', `/api/automation/run?id=${run.id}`, { key: KEYS.outsider })).code, 'GONE');
    assert.equal((await s.req('GET', `/api/automation/excel?id=${run.id}`, { key: KEYS.outsider })).code, 'GONE');
    assert.equal((await s.req('GET', `/api/automation/targets?book=${encodeURIComponent(BOOK)}`, { key: KEYS.outsider })).status, 403);
    assert.equal((await s.importFile(id, 'r.xml', fx('robot-xunit.xml'), undefined, {}, KEYS.outsider)).code, 'FORBIDDEN');
    assert.equal((await s.req('POST', '/api/automation/delete', { body: { id: run.id }, key: KEYS.outsider })).code, 'GONE');

    // the attach pickers: a workbook's test suites and their cycles
    const tg = await s.req('GET', `/api/automation/targets?book=${encodeURIComponent(BOOK)}`, { key: KEYS.tester });
    const tab = tg.tabs.find((x) => x.name === TAB);
    assert.deepEqual([tab.cycles, tab.current], [['v2.12'], 'v2.12']);

    // the host unlinks the suite: its runs go too
    const rm = await s.req('POST', '/api/automation/suites/remove', { body: { id } });
    assert.deepEqual([rm.ok, rm.runs], [true, 2]);
    assert.deepEqual((await s.req('GET', '/api/automation')).runs, []);
  } finally { s.close(); }
});

test('an upload over 20 MB is refused with 413', async () => {
  const s = await start();
  try {
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS' } })).suite.id;
    const big = Buffer.alloc(21 * 1024 * 1024, 32);
    const r = await s.req('POST', `/api/automation/preview?suite=${id}&name=big.xml`, { raw: big });
    assert.deepEqual([r.status, r.code], [413, 'TOO_BIG']);
  } finally { s.close(); }
});

test('a suite belongs to workbooks: the Automation tab, imports and moves follow them', async () => {
  const s = await start();
  try {
    const OTHER = 'Bomet UAT.xlsx';
    writeFileSync(join(s.sheets, OTHER), await buildSampleXlsx());
    const app = async (key) => (await s.req('GET', '/api/app', { key })).automationBooks;
    assert.deepEqual(await app(), [], 'no suite yet: no workbook shows Automation');

    // the workbooks are checked: ones that exist and may be opened, at least one
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { name: 'X', books: [] } })).code, 'BAD_INPUT');
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { name: 'X', books: ['Nope.xlsx'] } })).code, 'BAD_INPUT');
    const linked = await s.req('POST', '/api/automation/suites', { body: { name: 'CMS Automation', books: [BOOK] } });
    assert.equal(linked.ok, true, linked.error);
    assert.deepEqual(linked.suite.books, [BOOK]);
    const id = linked.suite.id;
    assert.deepEqual(await app(), [BOOK], 'Automation shows in its workbook only');
    assert.deepEqual(await app(KEYS.outsider), [], 'someone without that workbook: nowhere');

    // results attach only to a workbook the suite belongs to
    const call2 = (fn, ...args) => s.req('POST', `/api/call/${fn}`, { body: { book: OTHER, args } });
    const boot2 = await call2('api_bootstrap');
    await call2('api_saveSetup', { tabs: boot2.tabs.map((t) => ({ name: t.name, ...t.detected })) });
    const there = await s.importFile(id, 'r.xml', fx('playwright-junit.xml'), { book: OTHER, tab: TAB, cycle: 'v2.12' });
    assert.equal(there.code, 'NOT_IN_BOOK');
    assert.match(there.error, /isn't linked to “Bomet UAT”/);
    const here = await s.importFile(id, 'r.xml', fx('playwright-junit.xml'));
    assert.equal(here.ok, true, here.error);
    assert.equal((await s.req('POST', '/api/automation/reattach', { body: { id: here.run.id, book: OTHER, tab: TAB, cycle: 'v2.12' } })).code, 'NOT_IN_BOOK', 'nor moved to another one');

    // changed: both workbooks; left out of a change, the workbooks stay as they were
    const both = await s.req('POST', '/api/automation/suites', { body: { id, name: 'CMS Automation', books: [BOOK, OTHER] } });
    assert.deepEqual(both.suite.books, [BOOK, OTHER]);
    assert.deepEqual((await app()).sort(), [BOOK, OTHER].sort());
    const renamed = await s.req('POST', '/api/automation/suites', { body: { id, name: 'CMS Automation 2' } });
    assert.deepEqual(renamed.suite.books, [BOOK, OTHER]);
  } finally { s.close(); }
});

test('a suite\'s workbooks: an edit keeps the ones the editor can\'t open; a workbook taken out takes that suite\'s runs there with it', async () => {
  const s = await start();
  try {
    const OTHER = 'Bomet UAT.xlsx';
    writeFileSync(join(s.sheets, OTHER), await buildSampleXlsx());
    const call2 = (fn, ...args) => s.req('POST', `/api/call/${fn}`, { body: { book: OTHER, args } });
    const boot2 = await call2('api_bootstrap');
    await call2('api_saveSetup', { tabs: boot2.tabs.map((t) => ({ name: t.name, ...t.detected })) });
    const cms = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS Automation', books: [BOOK, OTHER] } })).suite;
    const notif = (await s.req('POST', '/api/automation/suites', { body: { name: 'Notifications', books: [BOOK] } })).suite;
    const inBook = await s.importFile(cms.id, 'r.xml', fx('playwright-junit.xml'));
    const inOther = await s.importFile(cms.id, 'r.xml', fx('playwright-junit.xml'), { book: OTHER, tab: TAB, cycle: 'v2.12' });
    const notifRun = await s.importFile(notif.id, 'r.xml', fx('playwright-junit.xml'));
    assert.deepEqual([inBook.ok, inOther.ok, notifRun.ok], [true, true, true]);

    // Rahul opens Bomet UAT only: his edit keeps CMS Sign Off, which he can't see, and can't add it
    const rahul = await s.req('POST', '/api/automation/suites', { body: { id: cms.id, name: 'CMS Automation', books: [OTHER] }, key: KEYS.outsider });
    assert.equal(rahul.ok, true, rahul.error);
    assert.deepEqual(rahul.suite.books.slice().sort(), [BOOK, OTHER].sort(), 'the workbook he can\'t open stays');
    assert.deepEqual(rahul.dropped, { runs: 0, books: [] });
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { id: cms.id, name: 'CMS Automation', books: [OTHER, BOOK] }, key: KEYS.outsider })).code, 'BAD_INPUT', 'nor can he tick it');
    const none = await s.req('POST', '/api/automation/suites', { body: { id: cms.id, name: 'CMS Automation', books: [] }, key: KEYS.outsider });
    assert.deepEqual([none.ok, none.suite.books], [true, [BOOK]], 'unticking his only one leaves the suite in the one he can\'t open');
    assert.deepEqual(none.dropped, { runs: 1, books: [OTHER] }, 'and its run there goes');

    // the host takes CMS Sign Off out too, keeping Bomet UAT: the suite's run in CMS Sign Off goes; the other suite's stays
    const moved = await s.req('POST', '/api/automation/suites', { body: { id: cms.id, name: 'CMS Automation', books: [OTHER] } });
    assert.deepEqual([moved.suite.books, moved.dropped], [[OTHER], { runs: 1, books: [BOOK] }]);
    const left = (await s.req('GET', '/api/automation')).runs.map((r) => r.id);
    assert.deepEqual(left, [notifRun.run.id], 'only the other suite\'s run is kept');
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { id: cms.id, name: 'CMS Automation 2' } })).dropped.runs, 0, 'a save that leaves the workbooks alone drops nothing');
  } finally { s.close(); }
});

test('a suite linked before suites had workbooks belongs to the workbooks its runs are attached to', async () => {
  const s = await start();
  try {
    const old = await s.req('POST', '/api/automation/suites', { body: { name: 'Old Suite' } });
    assert.equal(old.suite.books, null, 'no workbooks given: none set');
    assert.deepEqual((await s.req('GET', '/api/app')).automationBooks, [BOOK], 'until then, every workbook');
    assert.equal((await s.importFile(old.suite.id, 'r.xml', fx('playwright-junit.xml'))).ok, true);
    s.close();
    // the next start gives it the workbooks of its runs
    const again = createServer({ sheetsDir: s.sheets, ghPath: '/nope/gh' });
    try {
      const suites = JSON.parse(readFileSync(join(s.sheets, '.testrun', 'automation', 'suites.json'), 'utf8')).suites;
      assert.deepEqual(suites.find((x) => x.id === old.suite.id).books, [BOOK]);
    } finally { again.close(); }
  } finally { s.close(); }
});

test('case-ID patterns: a suite has several; an import can give its own, for it only', async () => {
  const s = await start();
  try {
    const xml = Buffer.from(`<?xml version="1.0"?><testsuites><testsuite name="s" tests="4">
      <testcase name="files a complaint @CMS/001" classname="a.spec.ts" time="1"/>
      <testcase name="SEC/001 login is rate limited" classname="b.spec.ts" time="1"/>
      <testcase name="SEC-009 session expires" classname="b.spec.ts" time="1"/>
      <testcase name="smoke" classname="c.spec.ts" time="1"/></testsuite></testsuites>`);
    const linked = await s.req('POST', '/api/automation/suites', { body: { name: 'CMS 3.0', casePatterns: ['CMS/\\d+', 'SEC/\\d+', 'CMS/\\d+', ' '] } });
    assert.equal(linked.ok, true, linked.error);
    assert.deepEqual(linked.suite.casePatterns, ['CMS/\\d+', 'SEC/\\d+'], 'blanks and repeats dropped');
    const id = linked.suite.id;
    const bad = await s.req('POST', '/api/automation/suites', { body: { id, name: 'CMS 3.0', casePatterns: ['CMS/\\d+', '\\d*'] } });
    assert.deepEqual([bad.code, /“\\d\*”/.test(bad.error)], ['BAD_INPUT', true], 'the pattern that won\'t do is named');
    assert.equal((await s.req('POST', '/api/automation/suites', { body: { id, name: 'CMS 3.0', casePatterns: Array.from({ length: 11 }, (_, i) => `T${i}/\\d+`) } })).code, 'BAD_INPUT');

    // the check line on Import results: how many tests name a case ID, with the suite's patterns or this import's
    const pre = await s.req('POST', `/api/automation/preview?suite=${id}&name=r.xml`, { raw: xml });
    assert.deepEqual([pre.casePatterns, pre.cases], [['CMS/\\d+', 'SEC/\\d+'], { tests: 2, ids: ['CMS/001', 'SEC/001'], total: 2 }]);
    const own = await s.req('POST', `/api/automation/preview?suite=${id}&name=r.xml&pattern=${encodeURIComponent('SEC-\\d+')}&pattern=${encodeURIComponent('CMS/\\d+')}`, { raw: xml });
    assert.deepEqual([own.casePatterns, own.cases.ids], [['SEC-\\d+', 'CMS/\\d+'], ['CMS/001', 'SEC-009']]);
    assert.equal((await s.req('POST', `/api/automation/preview?suite=${id}&name=r.xml&pattern=(`, { raw: xml })).code, 'BAD_INPUT');

    // imported with its own: only those read its IDs, and the run keeps them; the suite keeps its own
    const im = await s.importFile(id, 'r.xml', xml, undefined, { pattern: 'SEC-\\d+' });
    assert.equal(im.ok, true, im.error);
    const run = (await s.req('GET', `/api/automation/run?id=${im.run.id}`)).run;
    assert.deepEqual(run.casePatterns, ['SEC-\\d+']);
    assert.deepEqual(run.tests.map((t) => t.caseIds), [[], [], ['SEC-009'], []]);
    const plain = await s.importFile(id, 'r.xml', xml);
    const run2 = (await s.req('GET', `/api/automation/run?id=${plain.run.id}`)).run;
    assert.deepEqual([run2.casePatterns, run2.tests.map((t) => t.caseIds)], [['CMS/\\d+', 'SEC/\\d+'], [['CMS/001'], ['SEC/001'], [], []]]);
    assert.deepEqual((await s.req('GET', '/api/automation')).suites[0].casePatterns, ['CMS/\\d+', 'SEC/\\d+'], 'the suite keeps its own');
  } finally { s.close(); }
});

test('renaming a test suite in Setup: its runs and evidence follow; testers and a workbook open in Excel are refused', async () => {
  const s = await start();
  try {
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS', casePattern: 'CMS/\\d+' } })).suite.id;
    const run = await s.importFile(id, 'r.xml', fx('playwright-junit.xml'));
    assert.equal(run.ok, true, run.error);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 7)]);
    const up = await s.req('POST', `/api/evidence?${s.q({ book: BOOK, tab: TAB, cycle: 'v2.12', key: 'CMS/04' })}`, { raw: png, type: 'application/octet-stream' });
    assert.equal(up.ok, true, up.error);

    const asTester = await s.req('POST', '/api/call/api_renameTab', { body: { book: BOOK, args: [TAB, 'Smoke'] }, key: KEYS.tester });
    assert.deepEqual([asTester.status, asTester.code], [403, 'FORBIDDEN'], 'Admin only');
    const lock = join(s.sheets, `~$${BOOK}`);
    writeFileSync(lock, '');
    assert.equal((await s.call('api_renameTab', TAB, 'Smoke')).code, 'EXCEL_OPEN', 'Excel would save over it');
    rmSync(lock);

    const r = await s.call('api_renameTab', TAB, 'Smoke');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual((await s.req('GET', '/api/automation')).runs.map((m) => m.attach.tab), ['Smoke'], 'the run is attached to the new name');
    assert.equal((await s.req('GET', `/api/automation/run?id=${run.run.id}`)).run.attach.tab, 'Smoke');
    const file = await s.req('GET', `/api/evidence/file?${s.q({ book: BOOK, tab: 'Smoke', cycle: 'v2.12', key: 'CMS/04', kind: 'photo' })}`);
    assert.equal(file.status, 200, 'the screenshot belongs to the new name');
    const loaded = await s.call('api_loadTab', 'Smoke', 'v2.12');
    assert.equal(loaded.ok, true, loaded.error);
    assert.equal((await s.req('GET', `/api/automation/cycle?${s.q({ book: BOOK, tab: 'Smoke', cycle: 'v2.12' })}`)).ok, true);
  } finally { s.close(); }
});

test('renaming a workbook in Setup: its file, Test Run data, runs, suites, evidence, Access and publish ticks follow; old names still reach it', async () => {
  const s = await start({ app: { publish: { books: { [BOOK]: true } } } });
  try {
    const NEW = 'CMS Pilot sign off.xlsx';
    const id = (await s.req('POST', '/api/automation/suites', { body: { name: 'CMS', casePattern: 'CMS/\\d+', books: [BOOK] } })).suite.id;
    const run = await s.importFile(id, 'r.xml', fx('playwright-junit.xml'));
    assert.equal(run.ok, true, run.error);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 7)]);
    const up = await s.req('POST', `/api/evidence?${s.q({ book: BOOK, tab: TAB, cycle: 'v2.12', key: 'CMS/04' })}`, { raw: png, type: 'application/octet-stream' });
    assert.equal(up.ok, true, up.error);
    assert.equal((await s.req('POST', '/api/team/people/update', { body: { id: 't2', books: [BOOK] } })).ok, true);
    writeFileSync(join(s.sheets, 'Other.xlsx'), await buildSampleXlsx());

    const rename = (to, key) => s.req('POST', '/api/books/rename', { body: { from: BOOK, to }, key });
    assert.deepEqual([(await rename('X', KEYS.tester)).status, (await rename('X', KEYS.tester)).code], [403, 'FORBIDDEN'], 'Admin only');
    assert.match((await rename('  ')).error, /Give the workbook a name/);
    assert.equal((await rename('a/b')).code, 'BAD_INPUT');
    assert.equal((await rename('.hidden')).code, 'BAD_INPUT');
    assert.equal((await rename('other')).code, 'EXISTS', 'another workbook has that name, case ignored');
    const lock = join(s.sheets, `~$${BOOK}`);
    writeFileSync(lock, '');
    assert.equal((await rename('CMS Pilot sign off')).code, 'EXCEL_OPEN');
    rmSync(lock);
    assert.equal((await rename(BOOK)).unchanged, true);

    const r = await rename(' CMS Pilot sign off ');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.renamed, { from: BOOK, to: NEW });
    assert.deepEqual(r.books.map((b) => b.name), [NEW, 'Other.xlsx']);
    assert.deepEqual(r.automationBooks, [NEW]);
    assert.equal(existsSync(join(s.sheets, BOOK)), false);
    assert.ok(existsSync(join(s.sheets, NEW)));
    assert.ok(existsSync(join(s.sheets, '.testrun', 'CMS Pilot sign off.json')), 'its Test Run data moved');
    assert.ok(existsSync(join(s.sheets, '.testrun', 'evidence', 'CMS Pilot sign off')), 'its evidence folder moved');
    const boot = await s.req('POST', '/api/call/api_bootstrap', { body: { book: NEW, args: [] } });
    assert.equal(boot.book, NEW);
    assert.ok(boot.config && boot.config.tabs[TAB], 'its Setup is kept');
    const auto = await s.req('GET', '/api/automation');
    assert.deepEqual(auto.runs.map((m) => m.attach.book), [NEW]);
    assert.deepEqual(auto.suites.map((x) => x.books), [[NEW]]);
    assert.equal((await s.req('GET', `/api/automation/run?id=${run.run.id}`)).run.attach.book, NEW);
    assert.equal((await s.req('GET', `/api/evidence/file?${s.q({ book: NEW, tab: TAB, cycle: 'v2.12', key: 'CMS/04', kind: 'photo' })}`)).status, 200);
    const app = JSON.parse(readFileSync(join(s.sheets, '.testrun', 'app.json'), 'utf8'));
    assert.deepEqual(Object.keys(app.publish.books), [NEW], 'publish tick moved');
    assert.deepEqual(app.team.people.find((p) => p.id === 't2').books, [NEW], 'Access moved');

    // a page still on the old name (a teammate's, say) reaches the renamed workbook, never another one
    const old = await s.call('api_loadTab', TAB, 'v2.12');
    assert.deepEqual([old.ok, old.book], [true, NEW]);
    assert.equal((await s.req('GET', `/api/evidence/file?${s.q({ book: BOOK, tab: TAB, cycle: 'v2.12', key: 'CMS/04', kind: 'photo' })}`)).status, 200);
    // renamed again: the first name still finds it
    assert.equal((await s.req('POST', '/api/books/rename', { body: { from: NEW, to: 'CMS Pilot' } })).ok, true);
    assert.equal((await s.call('api_bootstrap')).book, 'CMS Pilot.xlsx');
  } finally { s.close(); }
});
