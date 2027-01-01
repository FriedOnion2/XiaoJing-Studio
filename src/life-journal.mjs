import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveText } from './trace.mjs';

function label(value) {
  const s = String(value || '');
  if (/<\/?(?:think|reasoning)|思维链|密钥|token|secret|password|authorization|api[-_ ]?key|[a-z0-9_-]{32,}/i.test(s)) return '[已隐藏]';
  return redactSensitiveText(s).slice(0, 120);
}

const shareLabels = {
  delivered: '已送达', delivery_failed: '发送未成功', no_request: '未提交分享',
  quiet: '静默时段', privacy: '暂不打扰', active_chat: '正在对话', serious: '严肃对话保护',
  daily_limit: '当天额度已满', cooldown: '仍在冷却', duplicate: '与最近分享重复',
  no_channel: '通道未开放', filtered: '内容已过滤', blocked: '分享受限',
  attachment_changed: '所选附件已变化或无法核验',
  model_error: '模型未正常返回，未发送',
  project_changed: '项目已在别处更新，未发送',
};

function shareOutcome(result) {
  if (result.shareSucceeded) return 'delivered';
  if (!result.wantsToShare) return 'no_request';
  if (result.shareAllowed) return 'delivery_failed';
  const reason = result.entry?.pushSkipReason || '';
  if (result.toolUsage?.stopReason === 'model_error') return 'model_error';
  if (result.toolUsage?.stopReason === 'project_changed') return 'project_changed';
  if (/所选附件/.test(reason)) return 'attachment_changed';
  if (/静默/.test(reason)) return 'quiet';
  if (/想静静/.test(reason)) return 'privacy';
  if (/活跃私聊/.test(reason)) return 'active_chat';
  if (/严肃对话/.test(reason)) return 'serious';
  if (/已达上限/.test(reason)) return 'daily_limit';
  if (/间隔|退避/.test(reason)) return 'cooldown';
  if (/重复/.test(reason)) return 'duplicate';
  if (result.noShareChannel) return 'no_channel';
  return reason ? 'filtered' : 'blocked';
}

// Only project metadata. Never serialize tool payloads, replies, thought text or exceptions.
export function appendLifeJournal(dataDir, result, reason, at) {
  const { taskCompleted, artifactsCreated, wantsToShare, shareAllowed, shareSucceeded } = result;
  const shareDecision = shareSucceeded ? 'sent' : !wantsToShare ? 'silent' : shareAllowed ? 'failed' : 'blocked';
  const shareCode = shareOutcome(result);
  const shareReason = shareLabels[shareCode];
  const chosenGoal = label(result.chosenGoal);
  const toolsUsed = result.toolsUsed || [];
  const usage = result.toolUsage;
  const toolUsage = usage && Object.fromEntries(['limit', 'used', 'deskReads', 'repeatedPages', 'changedFiles', 'autoContinued', 'resumedReads',
    'manualContinued', 'manualResumed', 'undeliveredReads', 'undeliveredResults', 'explicitRereads', 'repeatedInReview',
    'explicitCompletions', 'unchangedViews', 'toolFailures', 'malformedCalls', 'incompleteCalls', 'unknownTools', 'restrictedTools', 'invalidArguments']
    .filter(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0 && usage[k] <= 80).map(k => [k, usage[k]]));
  if (usage && ['budget', 'repeated_read', 'repeated_tool', 'tool_error', 'model_error', 'project_changed', 'returned'].includes(usage.stopReason))
    toolUsage.stopReason = usage.stopReason;
  for (const [type, counters] of Object.entries({
    growth: ['hints', 'reads', 'questions', 'reflections', 'attempts', 'rechecks', 'withdrawals', 'duplicates', 'rejected'],
    interests: ['hints', 'reads', 'written', 'duplicates', 'rejected'],
  })) {
    if (!usage?.[type]) continue;
    toolUsage[type] = Object.fromEntries(counters.flatMap(k => {
      const n = usage[type][k];
      return Number.isSafeInteger(n) && n >= 0 && n <= 80 ? [[k, n]] : [];
    }));
  }
  const stopped = toolUsage?.stopReason === 'repeated_read' ? '重复阅读，已暂停'
    : toolUsage?.stopReason === 'repeated_tool' ? '工具结果重复，已暂停'
    : toolUsage?.stopReason === 'tool_error' ? '工具连续报错'
    : toolUsage?.stopReason === 'model_error' ? '模型未正常返回'
    : toolUsage?.stopReason === 'project_changed' ? '项目已在别处更新，本轮暂停'
    : result.mode === 'idle_rest_skip' ? '这次选择休息'
    : result.budgetExhausted ? (result.checkpointSaved ? '工具额度用尽，已保存断点' : '工具额度用尽')
    : '';
  const status = stopped ? (taskCompleted ? '已完成，' + stopped : stopped)
    : taskCompleted ? '已完成' : result.checkpointSaved ? '进度已保存'
    : shareSucceeded ? '已分享，未结项'
    : result.mode === 'error' ? '唤醒异常' : '未完成或休息';
  const row = {
    at, reason, chosenGoal, status, checkpointSaved: Boolean(result.checkpointSaved), toolsUsed,
    ...(toolUsage && { toolUsage }), taskCompleted, artifactsCreated, wantsToShare, shareAllowed, shareSucceeded,
    artifacts: (result.artifacts || []).map(label), nextPlan: label(result.nextPlan), shareDecision, shareCode, shareReason,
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
