import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

export function decideLifeActivity({ personaState = {}, activeTasks = [], drafts = [],
  recentActivities = [], isQuietHours = false, canPushOwner = false, nowMs = Date.now() } = {}) {
  const { energy = 0.75, drives = {}, pad = {} } = personaState;
  const { curiosity = personaState.curiosity ?? 0.5, social = personaState.social ?? 0.5 } = drives;
  const { p = 0, a = 0.4, d = 0.5 } = pad;
  const task = activeTasks.find(t => !t.status || ['active', 'queued', 'running', 'checkpointed', 'pending'].includes(t.status));
  const draft = drafts.filter(item => (!item.status || item.status === 'pending')
    && (!item.expiresAt || Date.parse(item.expiresAt) > nowMs))
    .sort((x, y) => y.relevance - x.relevance)[0];
  const recent = recentActivities.slice(-20).filter(r => !r.at || nowMs - Date.parse(r.at) < 12 * 3600000)
    .map(r => r.activity || r).reverse();
  const scores = {};
  const reasons = {};
  function offer(name, base, reason) {
    const penalty = recent.reduce((sum, activity, i) =>
      sum + (activity === name ? (i === 0 ? 55 : 12 / i) : 0), 0);
    scores[name] = Math.round(base - penalty);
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
  return { activity, reason: reasons[activity], scoreBreakdown: scores,
    ...(activity === 'continue_project' && { targetTaskId: task.id }),
    ...(activity === 'share_with_owner' && draft && { targetDraftId: draft.id }) };
}

export function createLifeDecisionHistory(dataDir) {
  const file = path.join(dataDir, 'life-decisions.json');
  function list() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  return { list, decide(input) {
    const recentActivities = list();
    const decision = decideLifeActivity({ ...input, recentActivities });
    const row = { ...decision, at: new Date(input.nowMs ?? Date.now()).toISOString() };
    atomicWriteFile(file, JSON.stringify([...recentActivities.slice(-19), row]));
    return decision;
  } };
}
