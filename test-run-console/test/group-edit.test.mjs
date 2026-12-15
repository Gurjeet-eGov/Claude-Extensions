// Changing a case's Feature / Sub feature from Run: renaming a whole section (✎ beside its name), and
// moving one case (✎ Edit). Merged blocks and rows that continue the row above keep the other cases
// where they were.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import { createServer } from '../server.mjs';

async function start(book, build) {
  const dir = mkdtempSync(join(tmpdir(), 'testrun-group-'));
  const sheets = join(dir, 'sheets');
  mkdirSync(join(sheets, '.testrun'), { recursive: true });
  writeFileSync(join(sheets, '.testrun', 'app.json'), JSON.stringify({ user: 'Host' }));
  const wb = new ExcelJS.Workbook();
  build(wb);
  writeFileSync(join(sheets, book), Buffer.from(await wb.xlsx.writeBuffer()));
  const server = createServer({ sheetsDir: sheets, ghPath: '/nope/gh' });
  const base = await server.listenOn(0);
  const call = async (fn, ...args) => (await fetch(`${base}api/call/${fn}`, { method: 'POST', headers: { 'X-Test-Run': '1', 'content-type': 'application/json' }, body: JSON.stringify({ book, args }) })).json();
  const boot = await call('api_bootstrap');
  assert.equal((await call('api_saveSetup', { tabs: boot.tabs.map((t) => ({ name: t.name, ...t.detected })) })).ok, true);
  const file = async () => { const x = new ExcelJS.Workbook(); await x.xlsx.load(readFileSync(join(sheets, book))); return x.worksheets[0]; };
  return { call, file, close: () => server.close() };
}

const paths = (m) => m.paths.map((p) => [p.name, p.steps[0].cases]);
const caseOf = (m, id) => m.cases.find((c) => c.id === id);

// Feature and Sub feature both in the tab; "WhatsApp" merged over two sections, "Citizen" over one
function bothColumns(wb) {
  const ws = wb.addWorksheet('CMS');
  ws.getRow(1).values = ['S .No', 'Scenario', 'Feature', 'Sub feature', 'Test Status / c1', 'Comment / c1'];
  [
    ['CMS/01', 'Search by number', 'Employee', 'Search Complaint', '', 'checked by hand'],
    ['CMS/02', 'Search by mobile', 'Employee', 'Search Complaint', '', ''],
    ['CMS/03', 'Create with all fields', 'Employee', 'Create Complaint', '', ''],
    ['CMS/04', 'File over WhatsApp', 'WhatsApp', 'Chatbot', '', ''],
    ['CMS/05', 'Bot replies', '', 'Chatbot', '', ''],
    ['CMS/06', 'Employee replies on WhatsApp', '', 'Employee', '', ''],
    ['CMS/07', 'Timeline actors', 'Citizen', 'Timeline', '', ''],
    ['CMS/08', 'Timeline times', '', 'Timeline', '', ''],
  ].forEach((r, i) => { ws.getRow(i + 2).values = r; });
  ws.mergeCells('C5:C7'); // WhatsApp: CMS/04–06 (two sections)
  ws.mergeCells('C8:C9'); // Citizen: CMS/07–08 (one section)
}

test('renaming a section writes every case in it; a merged block inside it stays merged, one across two sections is split', async () => {
  const s = await start('CMS.xlsx', bothColumns);
  try {
    let m = await s.call('api_loadTab', 'CMS', '');
    assert.deepEqual(paths(m), [
      ['Employee · Search Complaint', ['CMS/01', 'CMS/02']],
      ['Employee · Create Complaint', ['CMS/03']],
      ['WhatsApp · Chatbot', ['CMS/04', 'CMS/05']],
      ['WhatsApp · Employee', ['CMS/06']],
      ['Citizen · Timeline', ['CMS/07', 'CMS/08']],
    ]);
    const keys = (name) => m.paths.find((p) => p.name === name).steps[0].cases;

    // a section's Sub feature, renamed
    let r = await s.call('api_setGroup', { tab: 'CMS', keys: keys('Employee · Search Complaint'), feature: 'Employee', subFeature: 'Search and Filter' });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([r.cases, r.changed], [2, ['subFeature']], 'only what changed is written');
    m = await s.call('api_loadTab', 'CMS', '');
    assert.deepEqual(paths(m)[0], ['Employee · Search and Filter', ['CMS/01', 'CMS/02']]);

    // renamed to a name another section has: they are one section
    r = await s.call('api_setGroup', { tab: 'CMS', keys: keys('Employee · Create Complaint'), subFeature: 'Search and Filter' });
    assert.equal(r.ok, true, r.error);
    m = await s.call('api_loadTab', 'CMS', '');
    assert.deepEqual(paths(m)[0], ['Employee · Search and Filter', ['CMS/01', 'CMS/02', 'CMS/03']]);

    // "Citizen" merged over its own section only: the merge stays, its first cell renamed
    r = await s.call('api_setGroup', { tab: 'CMS', keys: keys('Citizen · Timeline'), feature: 'Resident' });
    assert.equal(r.ok, true, r.error);
    // "WhatsApp" merged over two sections: split, the other section keeps "WhatsApp"
    r = await s.call('api_setGroup', { tab: 'CMS', keys: keys('WhatsApp · Chatbot'), feature: 'Bot' });
    assert.equal(r.ok, true, r.error);
    m = await s.call('api_loadTab', 'CMS', '');
    assert.deepEqual(paths(m).slice(1), [
      ['Bot · Chatbot', ['CMS/04', 'CMS/05']],
      ['WhatsApp · Employee', ['CMS/06']],
      ['Resident · Timeline', ['CMS/07', 'CMS/08']],
    ]);
    const ws = await s.file();
    assert.deepEqual(ws.model.merges, ['C8:C9'], 'the Citizen merge stays; the WhatsApp one is split');
    assert.deepEqual([5, 6, 7, 8].map((r2) => ws.getCell(r2, 3).text), ['Bot', 'Bot', 'WhatsApp', 'Resident']);

    // refused: nothing at all, and cases that are gone
    assert.equal((await s.call('api_setGroup', { tab: 'CMS', keys: ['CMS/06'], feature: '', subFeature: '' })).code, 'BAD_INPUT');
    assert.equal((await s.call('api_setGroup', { tab: 'CMS', keys: ['CMS/99'], feature: 'X' })).code, 'NO_CASE');
  } finally { s.close(); }
});

test('moving one case with ✎ Edit: a new pair makes a new section, None leaves a cell blank, the comment is left alone', async () => {
  const s = await start('CMS.xlsx', bothColumns);
  try {
    let m = await s.call('api_loadTab', 'CMS', 'c1');
    const c2 = caseOf(m, 'CMS/02');
    let r = await s.call('api_updateCase', { tab: 'CMS', key: c2.key, sh: c2.sh, row: c2.row, cycle: 'c1', fields: { feature: 'Employee', subFeature: 'Edit Complaint' } });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.written, ['subFeature'], 'the Feature it already had is not written');
    m = await s.call('api_loadTab', 'CMS', 'c1');
    assert.deepEqual(paths(m).slice(0, 2), [['Employee · Search Complaint', ['CMS/01']], ['Employee · Edit Complaint', ['CMS/02']]], 'a section of its own, where its row is');

    // None: the Feature cell left blank ("–")
    const c1 = caseOf(m, 'CMS/01');
    r = await s.call('api_updateCase', { tab: 'CMS', key: c1.key, sh: c1.sh, row: c1.row, cycle: 'c1', fields: { feature: '' } });
    assert.equal(r.ok, true, r.error);
    m = await s.call('api_loadTab', 'CMS', 'c1');
    assert.equal(paths(m)[0][0], '– · Search Complaint');
    assert.equal(caseOf(m, 'CMS/01').comments[0], 'checked by hand', 'no "Updated:" note: the comment is as it was');

    // a case under a merged Feature moves alone: the merge is split, its neighbours keep "WhatsApp"
    const c5 = caseOf(m, 'CMS/05');
    r = await s.call('api_updateCase', { tab: 'CMS', key: c5.key, sh: c5.sh, row: c5.row, cycle: 'c1', fields: { feature: 'Citizen' } });
    assert.equal(r.ok, true, r.error);
    m = await s.call('api_loadTab', 'CMS', 'c1');
    assert.deepEqual(paths(m).filter((p) => /WhatsApp|Citizen · Chatbot/.test(p[0])), [
      ['WhatsApp · Chatbot', ['CMS/04']],
      ['Citizen · Chatbot', ['CMS/05']],
      ['WhatsApp · Employee', ['CMS/06']],
    ]);
  } finally { s.close(); }
});

test('a tab with only a Sub feature column: rows that continue the row above stay where they were', async () => {
  const s = await start('Inbox.xlsx', (wb) => {
    const ws = wb.addWorksheet('Inbox');
    ws.getRow(1).values = ['S .No', 'Scenario', 'Sub feature', 'Test Status / c1', 'Comment / c1'];
    [['T-1', 'Open the inbox', 'Inbox', '', ''], ['T-2', 'Filter it', '', '', ''], ['T-3', 'Sort it', '', '', ''], ['T-4', 'Pick a place', 'Maps', '', '']]
      .forEach((r, i) => { ws.getRow(i + 2).values = r; });
  });
  try {
    let m = await s.call('api_loadTab', 'Inbox', 'c1');
    assert.deepEqual(paths(m), [['Inbox', ['T-1', 'T-2', 'T-3']], ['Maps', ['T-4']]]);
    const t1 = caseOf(m, 'T-1');
    const r = await s.call('api_updateCase', { tab: 'Inbox', key: t1.key, sh: t1.sh, row: t1.row, cycle: 'c1', fields: { subFeature: 'Search' } });
    assert.equal(r.ok, true, r.error);
    m = await s.call('api_loadTab', 'Inbox', 'c1');
    assert.deepEqual(paths(m), [['Search', ['T-1']], ['Inbox', ['T-2', 'T-3']], ['Maps', ['T-4']]], 'T-2 and T-3 did not follow T-1');
    const ws = await s.file();
    assert.deepEqual([2, 3, 4].map((r2) => ws.getCell(r2, 3).text), ['Search', 'Inbox', ''], '"Inbox" written where T-2 inherited it; T-3 still continues');
    // a blank would join the section above: refused
    const t3 = caseOf(m, 'T-3');
    assert.equal((await s.call('api_updateCase', { tab: 'Inbox', key: t3.key, sh: t3.sh, row: t3.row, cycle: 'c1', fields: { subFeature: '' } })).code, 'BAD_INPUT');
    assert.equal((await s.call('api_setGroup', { tab: 'Inbox', keys: ['T-4'], subFeature: '' })).code, 'BAD_INPUT');
  } finally { s.close(); }
});
