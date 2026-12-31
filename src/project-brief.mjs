import { redactSensitiveText } from './trace.mjs';

export const defaultActivity = '继续上次自主活动';
export const defaultDescription = '根据上次工具结果继续，避免重复执行。';
export const defaultNext = '核对上次成果，继续完成剩余步骤';

const normalized = s => String(s || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const safe = s => redactSensitiveText(s).replace(/[\x00-\x1f]/g, ' ').replace(/\[\[/g, '［［').trim();
const clip = (s, n) => safe(s).slice(0, n).toWellFormed();
const tail = (s, n) => safe(s).slice(-n).toWellFormed();
const label = (s, n) => s.length <= n ? s : '…' + s.slice(1 - n).toWellFormed();

function adjacentEdition(a, b) {
  const sequence = path => /^(.*?)(\d{1,4})(\.[^.\/]+)$/.exec(path);
  const first = sequence(a), next = sequence(b);
  return first && next && first[1] === next[1] && !/\d$/.test(first[1])
    && first[3] === next[3] && Number(first[2]) + 1 === Number(next[2]);
}

export function fileRelationship(left, right) {
  const outputs = cp => (cp?.artifacts || []).filter(Boolean).map(normalized);
  const books = cp => (cp?.reading || []).map(x => x.path).filter(Boolean).map(normalized);
  const a = outputs(left), b = outputs(right);
  // Two different products can cite the same reading material.
  if (a.length && b.length) {
    if (b.some(file => a.includes(file))) return 3;
    if (b.length === 1 && adjacentEdition(a.at(-1), b[0])) return 2;
    return 0;
  }
  const first = [...a, ...books(left)], second = [...b, ...books(right)];
  if (!first.length && !second.length) return 1;
  return second.some(file => first.includes(file)) ? 2 : 0;
}

// Capture versions only for files actually produced, not mentioned paths or entire projects.
// A text change of the same size must still invalidate the version. Large outputs remain unversioned.
const hashLimit = 16 * 1024 * 1024;
function inspect(ledger, file, digest = false) {
  if (!ledger?.verify) return null;
  const current = ledger.verify(file);
  if (!current.ok || !digest || current.size > hashLimit) return current;
  return ledger.verify(file, { fingerprint: true });
}

export function lastOutputs(ledger, previous, outputs, artifacts) {
  const active = new Set(artifacts);
  const list = new Map((previous || []).filter(item => active.has(item.path)).map(item => [item.path, item]));
  for (const file of (outputs || []).slice(-3)) {
    if (!active.has(file)) continue;
    const result = inspect(ledger, file, true);
    list.delete(file);
    list.set(file, { path: file, ...(result?.ok && result.digest && { digest: result.digest }) });
  }
  return [...list.values()].slice(-3);
}

function recentFiles(goal, ledger) {
  const cp = goal.checkpoint;
  const seen = new Set();
  const files = [];
  const artifacts = cp?.artifacts || [];
  for (const { path, digest } of [...(cp?.lastOutputs || [])].reverse().concat(artifacts.slice().reverse().map(path => ({ path })))) {
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const current = inspect(ledger, path, !!digest);
    const status = !current ? '' : !current.ok ? '无法核验' : !digest ? '可读取，旧版未记录'
      : !current.digest ? '版本待核对' : current.digest === digest ? '版本一致' : '已变更，需复查';
    files.push({ path, status });
    if (files.length === 3) break;
  }
  return files;
}

const generated = /^(?:读过 |正文尚未送达 |[a-z][a-z_0-9]* (?:完成|失败)(?: |，|$))/;
export function writtenSummary(text) {
  // Preserve the original legacy checkpoint on disk. Skip tool lists in the short view.
  return String(text || '').split('；').filter(part => {
    const tokens = part.split('，');
    // Earlier code kept only the last 400 characters, sometimes starting mid-path.
    return !generated.test(part.trim()) && !(tokens.length > 1 &&
      tokens.slice(1).every(token => generated.test(token.trim())));
  }).join('；');
}

export function projectTitle(goal, reference) {
  if (goal.title !== defaultActivity) return goal.title;
  const shortId = String(goal.id || '').slice(0, 8);
  return '自主活动 · ' + (reference ? label(safe(reference), 55) + ' · ' : '') + shortId;
}

export function projectView(goal, ledger) {
  const cp = goal.checkpoint;
  const recent = recentFiles(goal, ledger);
  const reading = cp?.reading || [];
  const reference = cp?.lastOutputs?.at(-1)?.path || reading.findLast(r => r.next)?.path || recent[0]?.path || reading.at(-1)?.path;
  const title = projectTitle(goal, reference);
  return { title, recent, step: writtenSummary(cp?.stepSummary), reference: safe(reference || ''),
    total: cp?.artifacts?.length || 0 };
}

function goalLine(g, ledger, limit) {
  const cp = g.checkpoint;
  const { title, recent, step, total } = projectView(g, ledger);
  const id = safe(g.id);
  if (id.length + 2 >= limit) return '';
  const room = limit - id.length - 1;
  const primary = g.title === defaultActivity ? label(title, Math.min(86, room))
    : clip(title, Math.min(90, Math.ceil(room / 2)));
  const initial = id + ' ' + primary;
  const next = cp?.nextAction && cp.nextAction !== defaultNext && '下一步 ' + clip(cp.nextAction, 140);
  const files = recent.map(f => label(safe(f.path), 90) + (f.status ? '（' + f.status + '）' : ''));
  const extras = [
    next, cp?.obstacle && '问题 ' + clip(cp.obstacle, 90), cp?.tried && '尝试过 ' + clip(cp.tried, 90),
    step && '最近断点 ' + tail(step, 180), files.length && '近期文件 ' + files.join('、'),
    total > files.length && '共 ' + total + ' 个文件，可按需查看',
    cp?.activity && '上轮操作 ' + tail(cp.activity, 150),
    g.description !== defaultDescription && clip(g.description, 100), clip(g.progressNotes?.at(-1), 80),
    g.kind,
  ];
  let line = initial;
  for (const part of extras) {
    if (!part) continue;
    const budget = limit - line.length - 1;
    if (budget < 8) break;
    line += ' ' + (part.length <= budget ? part : clip(part, budget - 1) + '…');
  }
  return line;
}

export function goalsBrief(goals, ledger, maxChars) {
  if (!goals.length || maxChars < 1) return '';
  const limit = Math.floor(maxChars);
  const result = [];
  let left = limit;
  // Reserve room for every selected goal. Never cut another project's identifier in half.
  for (const [i, g] of goals.entries()) {
    const count = goals.length - i;
    const share = Math.max(80, Math.floor((left + 1) / count) - 1);
    const line = goalLine(g, ledger, Math.min(left, share));
    if (!line) break;
    result.push(line);
    left -= line.length + 1;
    if (left <= 0) break;
  }
  return result.join('\n');
}
