import { formatAgyInput } from './agy-cli.mjs';

// One short-lived ledger per conversation turn or wake. "Used" means supplied
// intact to a successful generation, not necessarily cited in the answer.
export function createRecallUsage(recalled, gate, budget) {
  const seen = new Set(), pending = [];
  function track(result, decisions, source, allowed) {
    const items = decisions.filter(d => d.decision === 'mention' && d.id && d.text?.trim()
      && !seen.has(d.id) && (!allowed || allowed.includes(d.id)));
    if (items.length) pending.push({ items, source, result });
  }
  if (gate) track(recalled, gate.decisions, 'system', budget.recallIds);

  function observe(request, reply) {
    if (!pending.length || !reply || reply.ok === false || request.signal?.aborted) return;
    const { system, latest } = reply.protocol === 'agy-cli' ? formatAgyInput(request) : {
      system: request.system || '', latest: request.messages?.at(-1)?.content || '',
    };
    const rows = [];
    if (typeof latest === 'string' && latest.startsWith('工具结果（数据）\n')) {
      for (const line of latest.split('\n')) {
        if (!line.startsWith('{"name":"memory_recall"')) continue;
        try {
          const row = JSON.parse(line);
          if (row.ok && typeof row.result === 'string') rows.push(row.result);
        } catch { /* A clipped row is not evidence of delivery. */ }
      }
    }
    for (const entry of pending) {
      const ids = [];
      for (const d of entry.items) {
        if (seen.has(d.id)) continue;
        const text = d.text.trim();
        if (entry.source === 'tool' ? rows.some(r => r.includes(text)) : system.includes(text)) {
          ids.push(d.id);
          seen.add(d.id);
        }
      }
      if (ids.length) entry.result.recordUsedHeat?.(ids);
    }
    // Tool rows are only eligible on the request immediately following the call.
    // System blocks may fit again on a later generation with a shorter history.
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].source === 'tool' || pending[i].items.every(d => seen.has(d.id))) pending.splice(i, 1);
    }
  }
  return { track, observe, ids: () => [...seen] };
}
