// A workbook as people write them: Feature and Sub feature with some cells left blank on purpose and a
// Feature merged over several rows; a status header with the cycle name after a plain space
// ("Test Status v2.12"); a Release column, which Test Run no longer uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import { XBook } from '../lib/xlsx-book.mjs';
import { createServer } from '../server.mjs';

const BOOK = 'CMS.xlsx';
const TAB = 'En. 2.20';
const HEAD = ['S .No', 'Scenario', 'Feature', 'Sub feature', 'Test Type', 'Release', 'Test Status v2.12', 'Comment v2.12'];

async function workbook() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(TAB);
  ws.getRow(1).values = HEAD;
  const rows = [
    ['CMS/052', 'Saved departments cannot be deleted', 'Self-serve sign-up', 'Configurator', 'Functional', '3.0', 'Pass', ''],
    ['CMS/053', 'Onboarding needs a GRO in every department', 'Self-serve sign-up', 'Configurator', 'Validation', '', '', ''],
    ['CMS/054', 'The mic listens in English', '', 'Speech to text', 'Functional', '', '', ''],
    ['CMS/055', 'The mic listens in French', 'WhatsApp', 'Chatbot', 'Functional', '', '', ''],
    ['CMS/056', 'The mic listens in Portuguese', '', 'Chatbot', 'Functional', '', '', ''],
    ['CMS/057', 'A complaint over WhatsApp', '', '', 'Functional', '', '', ''],
    ['CMS/058', 'Branding images before sign-in', 'Citizen identity', '', 'Functional', '', '', ''],
    ['CMS/059', 'Nothing to group by', '', '', 'Functional', '', '', ''],
  ];
  rows.forEach((r, i) => { ws.getRow(i + 2).values = r; });
  ws.mergeCells('C5:C7'); // "WhatsApp" written once over CMS/055–057
  for (let r = 2; r <= 9; r++) ws.getCell(r, 7).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Pass,Fail,NA (Skipped)"'] };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('the xlsx back end gives merged blocks the way Sheets does', async () => {
  const book = await XBook.fromBuffer(await workbook(), BOOK);
  const sh = book.getSheetByName(TAB);
  const merged = sh.getRange(2, 3, 8, 1).getMergedRanges();
  assert.deepEqual(merged.map((r) => [r.getRow(), r.getLastRow(), r.getColumn(), r.getLastColumn()]), [[5, 7, 3, 3]]);
  assert.deepEqual(sh.getRange(2, 4, 8, 1).getMergedRanges(), [], 'none in Sub feature');
  assert.deepEqual(sh.getRange(5, 3, 3, 1).getDisplayValues().map((r) => r[0]), ['WhatsApp', '', ''], 'merged followers read empty');
});

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'testrun-cols-'));
  const sheets = join(dir, 'sheets');
  mkdirSync(join(sheets, '.testrun'), { recursive: true });
  writeFileSync(join(sheets, '.testrun', 'app.json'), JSON.stringify({ user: 'Host' }));
  writeFileSync(join(sheets, BOOK), await workbook());
  const server = createServer({ sheetsDir: sheets, ghPath: '/nope/gh' });
  const base = await server.listenOn(0);
  const call = async (fn, ...args) => (await fetch(`${base}api/call/${fn}`, { method: 'POST', headers: { 'X-Test-Run': '1', 'content-type': 'application/json' }, body: JSON.stringify({ book: BOOK, args }) })).json();
  const boot = await call('api_bootstrap');
  const saved = await call('api_saveSetup', { tabs: boot.tabs.map((t) => ({ name: t.name, ...t.detected })) });
  assert.equal(saved.ok, true, saved.error);
  return { call, close: () => server.close() };
}

test('Run: blank cells stay blank ("–"), a merged Feature covers its rows, Release is just another column', async () => {
  const s = await start();
  try {
    const m = await s.call('api_loadTab', TAB, '');
    assert.equal(m.ok, true, m.error);
    assert.deepEqual(m.paths.map((p) => [p.name, p.steps[0].cases]), [
      ['Self-serve sign-up · Configurator', ['CMS/052', 'CMS/053']],
      ['– · Speech to text', ['CMS/054']],
      ['WhatsApp · Chatbot', ['CMS/055', 'CMS/056']],
      ['WhatsApp · –', ['CMS/057']],
      ['Citizen identity · –', ['CMS/058']],
      ['', ['CMS/059']],
    ]);
    assert.equal(m.fields.release, undefined, 'no Release field');
    assert.equal(m.release, undefined);
    const c52 = m.cases.find((c) => c.id === 'CMS/052');
    assert.deepEqual(c52.extras.find((x) => x.label === 'Release'), { label: 'Release', value: '3.0' }, 'shown as an extra column');
    assert.ok(m.cases.every((c) => c.tier !== 0), 'nothing is "new in release"');
    const add = await s.call('api_addColumns', TAB, ['release']);
    assert.deepEqual([add.ok, add.added], [true, []], 'a Release column is not added any more');
  } finally { s.close(); }
});

test('starting a cycle on a "Test Status v2.12" tab always gives a cycle Test Run reads', async () => {
  const s = await start();
  try {
    // each new cycle copies the latest cycle's header style: a name with a digit keeps the plain space…
    const r1 = await s.call('api_startCycle', TAB, 'v2.13');
    assert.equal(r1.ok, true, r1.error);
    // …and one without a digit gets " / ", so it still reads as a cycle (it used to become "Test Status test")
    const r2 = await s.call('api_startCycle', TAB, 'test');
    assert.equal(r2.ok, true, r2.error);
    const m = await s.call('api_loadTab', TAB, 'test');
    assert.deepEqual(m.cycles.map((c) => [c.label, c.hasComment]), [['v2.12', true], ['v2.13', true], ['test', true]]);
    const top = (await s.call('api_detectTab', TAB, 1)).top[0];
    assert.deepEqual(top.slice(6), ['Test Status v2.12', 'Comment v2.12', 'Test Status v2.13', 'Comment v2.13', 'Test Status / test', 'Comment / test']);
    assert.equal((await s.call('api_startCycle', TAB, 'TEST')).code, 'EXISTS');
  } finally { s.close(); }
});
