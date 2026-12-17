// Run › Test Status in a browser test: a multi-select dropdown (dropdown() in ui/client.js)
// with ↻ beside its title. showOnly(page) shows every case (the field reads All);
// showOnly(page, 'To do', 'Fail') ticks just those entries.
export async function showOnly(p, ...labels) {
  const reset = p.locator('[data-action=status-reset]');
  if (await reset.isEnabled()) await reset.click();
  await p.locator('#statusFilter > .grow', { hasText: /^All$/ }).waitFor();
  if (!labels.length) return;
  await p.locator('#statusFilter').click();
  for (const label of labels) {
    await p.locator('.multi-pop label.check', { has: p.locator('.dd-label').getByText(label, { exact: true }) }).locator('input').check();
  }
  await p.keyboard.press('Escape');
  for (const label of labels) await p.locator('.filter-tag', { hasText: label }).waitFor();
}
