// The downloaded workbook carries a "Test Run Summary" sheet: for each test suite, one row per cycle
// that has results (Total, Pass, Fail, Other, Not run, Executed, Pass %, Fail %), counted as Summary
// counts them (retired cases left out), and the cycles not started yet. The file itself never changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import { createServer } from '../server.mjs';
import { buildSampleXlsx } from '../dev/sample-workbook.mjs';

const BOOK = 'CMS Sign Off (sample).xlsx';
const TAB = 'CMS 2.20.1';

async function start(book = BOOK, buffer = null) {
  const dir = mkdtempSync(join(tmpdir(), 'testrun-sumsheet-'));
  const sheets = join(dir, 'sheets');
  mkdirSync(join(sheets, '.testrun'), { recursive: true });
  writeFileSync(join(sheets, '.testrun', 'app.json'), JSON.stringify({ user: 'Host' }));
  writeFileSync(join(sheets, book), buffer || await buildSampleXlsx());
  const server = createServer({ sheetsDir: sheets, ghPath: '/nope/gh' });
  const base = await server.listenOn(0);
  const call = async (fn, ...args) => (await fetch(`${base}api/call/${fn}`, { method: 'POST', headers: { 'X-Test-Run': '1', 'content-type': 'application/json' }, body: JSON.stringify({ book, args }) })).json();
  const boot = await call('api_bootstrap');
  assert.equal((await call('api_saveSetup', { tabs: boot.tabs.map((t) => ({ name: t.name, ...t.detected })) })).ok, true);
  const download = async () => {
    const r = await fetch(`${base}api/books/download?name=${encodeURIComponent(book)}`, { headers: { 'X-Test-Run': '1' } });
    assert.equal(r.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
    return wb;
  };
  return { call, download, file: () => readFileSync(join(sheets, book)), close: () => server.close() };
}

/** The sheet's rows as text, trailing blanks dropped. */
function rowsOf(ws) {
  const out = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = [];
    for (let c = 1; c <= 9; c++) row.push(ws.getCell(r, c).text);
    while (row.length && row[row.length - 1] === '') row.pop();
    out.push(row);
  }
  return out;
}

/** A test suite's part of the sheet: its table rows (without the header) and its note line. */
function suitePart(rows, tab) {
  const at = rows.findIndex((r) => r.length === 1 && r[0] === tab);
  assert.ok(at >= 0, `a part for ${tab}`);
  const out = { header: null, cycles: [], note: '' };
  for (let i = at + 1; i < rows.length && rows[i].length; i++) {
    if (rows[i][0] === 'Cycle') out.header = rows[i];
    else if (rows[i].length === 1) out.note = rows[i][0];
    else out.cycles.push(rows[i]);
  }
  return out;
}

test('the download has a Test Run Summary sheet: every cycle run, per test suite; the workbook itself is not changed', async () => {
  const s = await start();
  try {
    const m = await s.call('api_loadTab', TAB, 'v2.12');
    const byId = Object.fromEntries(m.cases.map((c) => [c.id, c]));
    const ref = (id) => ({ tab: TAB, key: byId[id].key, sh: byId[id].sh, row: byId[id].row });
    // a retired case is left out of the counts (CMS/01 passed in v2.12)
    assert.equal((await s.call('api_retireCase', { ...ref('CMS/01'), cycle: 'v2.12', kind: 'deprecated', reason: 'Gone' })).ok, true);
    // a second cycle with two results, and a third not started
    assert.equal((await s.call('api_startCycle', TAB, 'v2.13')).ok, true);
    const m2 = await s.call('api_loadTab', TAB, 'v2.13');
    const at = (id) => m2.cases.find((c) => c.id === id);
    for (const [id, status] of [['CMS/04', 'Pass'], ['CMS/05', 'Fail']]) {
      const c = at(id);
      const r = await s.call('api_mark', { tab: TAB, key: c.key, sh: c.sh, row: c.row, cycle: 'v2.13', expect: '', status });
      assert.equal(r.ok, true, r.error);
    }
    assert.equal((await s.call('api_startCycle', TAB, 'v2.14')).ok, true);

    const before = s.file();
    const wb = await s.download();
    assert.ok(s.file().equals(before), 'the workbook on disk is exactly as it was');
    const ws = wb.getWorksheet('Test Run Summary');
    assert.ok(ws, 'the sheet is there');
    const rows = rowsOf(ws);
    assert.equal(rows[0][0], 'Test Run Summary');
    assert.match(rows[1][0], /^.+ · downloaded \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'the workbook and when, no name');

    const part = suitePart(rows, TAB);
    assert.deepEqual(part.header, ['Cycle', 'Total', 'Pass', 'Fail', 'Other (NA, skipped)', 'Not run', 'Executed', 'Pass %', 'Fail %']);
    assert.deepEqual(part.cycles, [
      // v2.12 without the retired CMS/01: 17 cases, 3 pass, 2 fail, 2 other (NA)
      ['v2.12', '17', '3', '2', '2', '10', '41%', '60%', '40%'],
      ['v2.13', '17', '1', '1', '0', '15', '12%', '50%', '50%'],
    ], 'only cycles with results, oldest first');
    assert.equal(part.note, 'Not started yet: v2.14');

    // every other test suite of the workbook has its part too, each row adding up
    for (const t of (await s.call('api_bootstrap')).tabs.filter((x) => x.detected.role === 'manual' && x.name !== TAB)) {
      const p = suitePart(rows, t.name);
      for (const r of p.cycles) assert.equal(Number(r[1]), Number(r[2]) + Number(r[3]) + Number(r[4]) + Number(r[5]), `${t.name} ${r[0]} adds up`);
      assert.ok(p.cycles.length || /^No cycle run yet\./.test(p.note), `${t.name}: its cycles, or that none was run`);
    }
    // numbers are numbers, so they add up in Excel too
    const firstCycle = rows.findIndex((r) => r[0] === 'v2.12') + 1;
    assert.equal(typeof ws.getCell(firstCycle, 2).value, 'number');
  } finally { s.close(); }
});

test('a test suite with nothing run says so, and names its cycles', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Fresh');
  ws.getRow(1).values = ['S .No', 'Scenario', 'Test Status / r1', 'Comment / r1', 'Test Status / r2', 'Comment / r2'];
  ws.getRow(2).values = ['T-1', 'Something to test', '', '', '', ''];
  const s = await start('Fresh.xlsx', Buffer.from(await wb.xlsx.writeBuffer()));
  try {
    const rows = rowsOf((await s.download()).getWorksheet('Test Run Summary'));
    const part = suitePart(rows, 'Fresh');
    assert.deepEqual([part.header, part.cycles], [null, []], 'no table');
    assert.equal(part.note, 'No cycle run yet. Not started yet: r1, r2');
  } finally { s.close(); }
});
