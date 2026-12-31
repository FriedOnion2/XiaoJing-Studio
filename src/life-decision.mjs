import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

export function decideLifeActivity({ personaState = {}, activeTasks = [], drafts = [],
  recentActivities = [], isQuietHours = false, canPushOwner = false, nowMs = Date.now() } = {}) {
  const { energy = 0.75, drives = {}, pad = {} } = personaState;
  const { curiosity = personaState.curiosity ?? 0.5, social = personaState.social ?? 0.5 } = drives;
  const { p = 0, a = 0.4, d = 0.5 } = pad;
  const tasks = activeTasks.filter(t => !t.status || ['active', 'queued', 'running', 'checkpointed', 'pending'].includes(t.status));
  const draft = drafts.filter(item => (!item.status || item.status === 'pending')
    && (!item.expiresAt || Date.parse(item.expiresAt) > nowMs))
    .sort((x, y) => y.relevance - x.relevance)[0];
  const recent = recentActivities.slice(-20).filter(r => !r.at || nowMs - Date.parse(r.at) < 12 * 3600000)
    .map(r => r.activity || r).reverse();
  const feedback = recentActivities.slice(-40).filter(r => r.outcome &&
    (!r.at || nowMs - Date.parse(r.at) < 7 * 86400000)).reverse();
  const lastProject = feedback.find(row => row.activity === 'continue_project');
  const task = lastProject?.outcome === 'failed'
    ? tasks.find(t => t.id !== lastProject.targetTaskId) || tasks[0] : tasks[0];
  const reflections = [];
  const scores = {};
  const reasons = {};
  function offer(name, base, reason) {
    const penalty = recent.reduce((sum, activity, i) =>
      sum + (activity === name ? (i === 0 ? 55 : 12 / i) : 0), 0);
    const history = feedback.filter(r => r.activity === name);
    let failures = 0;
    for (const row of history) {
      if (row.outcome !== 'failed') break;
      failures++;
    }
    let adjustment = 0;
    if (failures >= 2) {
      adjustment = -Math.min(36, failures * 12);
      reflections.push(name + ' 最近连续失败 ' + failures + ' 次，先换个方向或方法。');
    } else if (history[0]?.outcome === 'completed' && history[0].selfSatisfaction >= 7) {
      adjustment = 5;
      reason += '上次完成后自己很满意。';
    }
    scores[name] = Math.round(base + adjustment - penalty);
    reasons[name] = reason;
  }
  if (energy > 0.22) {
    if (task) offer('continue_project', 58 + energy * 50 + d * 6, '手头还有未完项目，趁有精力接着上次的进度做。');
    offer('explore_interest', 20 + curiosity * 43 + energy * 18 + a * 8, '还有精力，挑一个好奇的问题深入看看。');
    if (!isQuietHours && canPushOwner && (draft || social > 0.65))
      offer('share_with_owner', 16 + social * 44 + p * 8 + (draft ? 30 + 18 * (draft.relevance ?? 0.65) : 0),
        draft ? '有个还新鲜的发现，适合顺口和老爹聊聊。' : '现在方便聊天，想和老爹分享近况。');
  }
  offer('write_journal', 35 + (isQuietHours ? 12 : 0) - p * 9 + (1 - a) * 8,
    isQuietHours ? '夜里安静，写几句随笔留给自己。' : '换个节奏，整理一下最近的想法。');
  offer('rest_quietly', 85 * (1 - energy) - a * 6, '留点安静时间恢复精力。');
  const activity = Object.keys(scores).sort((x, y) => scores[y] - scores[x])[0];
  return { activity, reason: reflections.join('') + reasons[activity], scoreBreakdown: scores,
    ...(activity === 'continue_project' && { targetTaskId: task.id }),
    ...(activity === 'share_with_owner' && draft && { targetDraftId: draft.id }) };
}

export function createLifeDecisionHistory(dataDir) {
  const file = path.join(dataDir, 'life-decisions.json');
  function list() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  function save(rows) {
    // Keep the original 20-decision window for unpaired plans.
    let plans = 0;
    const kept = rows.toReversed().filter(row => row.outcome || ++plans <= 20).slice(0, 40).reverse();
    atomicWriteFile(file, JSON.stringify(kept));
  }
  function recordOutcome({ activity, outcome, energySpent = 0, selfSatisfaction = null,
    targetTaskId = '', projectPending = false, note = '', nowMs = Date.now(), decisionAt }) {
    if (!activity || !['completed', 'failed', 'interrupted', 'skipped'].includes(outcome))
      throw Error('无效的活动或执行结果');
    const rows = list();
    const index = decisionAt ? rows.findLastIndex(r => !r.outcome && r.at === decisionAt) : -1;
    const row = { ...rows[index], activity, outcome, energySpent, selfSatisfaction, ...(projectPending && { projectPending: true }),
      targetTaskId, note: String(note).slice(0, 300), at: new Date(nowMs).toISOString() };
    if (index >= 0) rows.splice(index, 1);
    save([...rows, row]);
    return row;
  }
  return { list, recordOutcome, decide(input = {}) {
    const recentActivities = list();
    const decision = decideLifeActivity({ ...input, recentActivities });
    const row = { ...decision, at: new Date(input.nowMs ?? Date.now()).toISOString() };
    save([...recentActivities, row]);
    return decision;
  } };
}
