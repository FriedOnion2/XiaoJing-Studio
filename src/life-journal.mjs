import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from './trace.mjs';

function label(value) {
  const s = String(value || '');
  if (/<\/?(?:think|reasoning)|思维链|密钥|token|secret|password|authorization|api[-_ ]?key|[a-z0-9_-]{32,}/i.test(s)) return '[已隐藏]';
  return redactSensitiveText(s).slice(0, 120);
}

// Only project metadata. Never serialize tool payloads, replies, thought text or exceptions.
export function appendLifeJournal(dataDir, result, reason, at) {
  const { taskCompleted, artifactsCreated, wantsToShare, shareAllowed, shareSucceeded } = result;
  const shareDecision = shareSucceeded ? 'sent' : !wantsToShare ? 'silent' : shareAllowed ? 'failed' : 'blocked';
  const shareReason = { sent: '已送达', silent: '未提交分享', failed: '发送未成功', blocked: '静默、限额或通道限制' }[shareDecision];
  const chosenGoal = label(result.chosenGoal);
  const toolsUsed = result.toolsUsed || [];
  const status = result.budgetExhausted ? '工具额度用尽，已保存断点' : taskCompleted ? '已完成'
    : result.mode === 'error' ? '唤醒异常' : '未完成或休息';
  const row = {
    at, reason, chosenGoal, toolsUsed, taskCompleted, artifactsCreated, wantsToShare, shareAllowed, shareSucceeded,
    artifacts: (result.artifacts || []).map(label), nextPlan: label(result.nextPlan), shareDecision, shareReason,
    summary: [chosenGoal || result.mode || '自主唤醒', status, toolsUsed.join('、')].filter(Boolean).join(' · '),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.appendFileSync(path.join(dataDir, 'life-journal.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
}

export function readLifeJournal(dataDir, limit) {
  const count = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 30)));
  const file = path.join(dataDir, 'life-journal.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n').reverse()) {
    try { rows.push(JSON.parse(line)); } catch { continue; }
    if (rows.length >= count) break;
  }
  return rows;
}
