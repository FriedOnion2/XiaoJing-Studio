import fs from 'node:fs';
import { grade } from './graders.mjs';
import { report } from './report.mjs';

const dir = new URL('./scenarios/', import.meta.url);
const results = [];
const ids = new Set();
for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()) {
  const lines = fs.readFileSync(new URL(file, dir), 'utf8').split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const row = { file, line: index + 1, targetPhase: 'v1.3-p1' };
    try {
      const scenario = JSON.parse(line);
      const { id, kind, targetPhase } = scenario;
      if (!id || ids.has(id) || !kind) throw Error('场景 ID 缺失、重复或缺少评分项');
      ids.add(id);
      Object.assign(row, { id, kind, targetPhase });
      if (['v1.3-p1', 'v1.3-p2', 'v1.4-p3', 'v1.4', 'v1.5-a', 'v1.5-b', 'v1.5-c', 'v1.6'].includes(targetPhase)) {
        await grade(scenario);
        row.status = 'PASS';
      } else throw Error('未知阶段 ' + targetPhase);
    } catch (error) {
      Object.assign(row, { status: 'FAIL', error: error.stack || String(error) });
    }
    results.push(row);
  }
}
const summary = report(results);
console.log(JSON.stringify(summary, null, 2));
if (summary.pending.length || summary.failures.length || !summary.scored || summary.total < 30) process.exitCode = 1;
