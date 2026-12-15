// Who may see and act on automated results. The fields live on each person in lib/team.mjs:
//   person.automationSuites  'all' | 'none'   Automation on or off (default on; an old list of suite ids
//                                             reads as on): on, they see the suites of their workbooks
//   person.startRuns         boolean          ▶ Run and ⤒ Import Results (default true for a tester; never
//                                             for a viewer), only while Automation is on
// The owner (the host at the laptop, or with the admin link) sees everything and may act.
// Seeing a run also needs its workbook: mayOpen(person, run.attach.book), checked by the caller.

const isOwner = (person) => !!person && person.role === 'owner';

/** May this person see this suite's results? */
export function canSeeSuite(person, suiteId) {
  if (!person) return false;
  if (isOwner(person)) return true;
  const v = person.automationSuites;
  if (v === 'none' || v === false) return false;
  return !(Array.isArray(v) && !v.length); // a list of suites from before reads as on
}

/** May this person import results, delete or move runs, and link suites? */
export function canAct(person) {
  if (!person) return false;
  if (isOwner(person)) return true;
  if (person.role !== 'tester') return false;
  if (!canSeeSuite(person, '')) return false; // Automation off
  return person.startRuns !== false;
}
