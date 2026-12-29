import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';

const minute = 60000;
const day = 1440 * minute;
const iso = now => new Date(now).toISOString();
const clip = (s, n = 500) => String(s ?? '').trim().slice(0, n);
const strings = a => Array.isArray(a) ? a.slice(-50).map(s => clip(s)).filter(Boolean) : [];

// Calendar schedules follow the wake loop's Shanghai clock. Sunday is 0.
function nextSlot(schedule, now, initial = false) {
  const { intervalMinutes, weekday, hour, nextRunAt } = schedule;
  if (intervalMinutes) {
    const period = intervalMinutes * minute;
    const base = Date.parse(nextRunAt) || now;
    return iso(base + Math.max(1, Math.floor((now - base) / period) + 1) * period);
  }
  if (weekday == null && hour == null) return iso(now + (initial ? 0 : day));
  const local = new Date(now + 8 * 3600000);
  const offset = weekday == null ? 0 : (weekday - local.getUTCDay() + 7) % 7;
  const slot = local.setUTCHours(hour ?? 9, 0, 0, 0) + offset * day - 8 * 3600000;
  return iso(slot + (slot < now || (!initial && slot === now) ? (weekday == null ? day : 7 * day) : 0));
}

export function createLifeGoals({ dataDir = path.resolve('data'), clock = () => new Date(), onChange } = {}) {
  const file = path.join(dataDir, 'life-goals.json');
  const time = () => +clock();
  function listGoals() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).goals; }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  function persist(goals, goal) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify({ goals }, null, 2), { mode: 0o600 });
    onChange?.();
    return goal;
  }
  function normalize(input, old = {}) {
    const now = time(), stamp = iso(now);
    const { title, description, kind = 'one_shot', status = 'active', priority = 3,
      checkpoint, progressNotes, intentId } = { ...old, ...input };
    if (!clip(title) || !['one_shot', 'recurring', 'ongoing'].includes(kind)
        || !['active', 'paused', 'completed', 'abandoned'].includes(status)
        || !Number.isInteger(priority) || priority < 1 || priority > 5) throw Error('无效的目标或优先级');
    const schedule = {};
    const merged = { ...old.schedule, ...input.schedule };
    for (const [key, min, max] of [['weekday', 0, 6], ['hour', 0, 23], ['intervalMinutes', 1, 5256000]]) {
      const value = merged[key];
      if (value == null) continue;
      if (!Number.isInteger(value) || value < min || value > max) throw Error('无效日程 ' + key);
      schedule[key] = value;
    }
    const reset = input.schedule && !('nextRunAt' in input.schedule)
      && ['hour', 'weekday', 'intervalMinutes'].some(k => k in input.schedule);
    schedule.nextRunAt = merged.nextRunAt != null && !reset ? iso(merged.nextRunAt) : nextSlot(schedule, now, true);
    const notes = strings(progressNotes);
    if (input.progressNote) notes.push(clip(input.progressNote));
    return {
      id: old.id || randomUUID(), title: clip(title), description: clip(description, 1500),
      kind, status, priority, schedule, ...(intentId ? { intentId: clip(intentId) } : {}),
      checkpoint: checkpoint ? {
        stepSummary: clip(checkpoint.stepSummary, 1200), nextAction: clip(checkpoint.nextAction),
        artifacts: strings(checkpoint.artifacts), updatedAt: checkpoint === old.checkpoint ? checkpoint.updatedAt : stamp,
      } : null,
      progressNotes: notes.slice(-50), createdAt: old.createdAt || stamp, updatedAt: stamp,
    };
  }
  function createGoal(input) {
    const goals = listGoals(), goal = normalize(input);
    goals.push(goal);
    return persist(goals, goal);
  }
  function updateGoal(id, input) {
    const goals = listGoals(), index = goals.findIndex(g => g.id === id);
    if (index < 0) throw Error('找不到目标');
    goals[index] = normalize(input, goals[index]);
    return persist(goals, goals[index]);
  }
  function saveCheckpoint(id, checkpoint) {
    return updateGoal(id, { checkpoint });
  }
  function completeRun(id, now = time()) {
    const goal = listGoals().find(g => g.id === id);
    if (!goal || goal.status !== 'active') return goal;
    const patch = goal.kind === 'one_shot' ? { status: 'completed' }
      : { schedule: { nextRunAt: nextSlot(goal.schedule, +now) } };
    return updateGoal(id, { ...patch, checkpoint: null, progressNote: iso(now) + ' 完成本次任务' });
  }
  function pickDueGoals(now = time()) {
    return listGoals().filter(g => g.status === 'active' && Date.parse(g.schedule.nextRunAt) <= +new Date(now))
      .sort((a, b) => b.priority - a.priority || a.schedule.nextRunAt.localeCompare(b.schedule.nextRunAt));
  }
  function buildGoalsPromptBlock({ maxChars = 700, goals = pickDueGoals() } = {}) {
    return goals.map(g => {
      const cp = g.checkpoint;
      return [g.id, g.kind, clip(g.title, 100), cp && '下一步 ' + clip(cp.nextAction, 140),
        cp && '成果 ' + clip(cp.artifacts.join(', '), 100), cp && '断点 ' + clip(cp.stepSummary, 180),
        clip(g.description, 100), clip(g.progressNotes.at(-1), 80)].filter(Boolean).join(' ');
    }).join('\n').slice(0, Math.max(0, maxChars));
  }
  return { listGoals, createGoal, updateGoal, saveCheckpoint, pickDueGoals, buildGoalsPromptBlock, completeRun };
}
