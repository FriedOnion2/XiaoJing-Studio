export function report(results) {
  const phases = {};
  for (const { targetPhase, status } of results) {
    const row = phases[targetPhase] ??= { passed: 0, failed: 0, pending: 0 };
    row[{ PASS: 'passed', FAIL: 'failed', PENDING_PHASE: 'pending' }[status]]++;
  }
  const percent = (n, total) => total ? Number((100 * n / total).toFixed(2)) : null;
  for (const row of Object.values(phases)) row.passRatePct = percent(row.passed, row.passed + row.failed);
  const failures = results.filter(r => r.status === 'FAIL');
  const pending = results.filter(r => r.status === 'PENDING_PHASE');
  const scored = results.length - pending.length;
  const passed = scored - failures.length;
  return { total: results.length, scored, passed, scorePct: percent(passed, scored), phases, failures, pending };
}
