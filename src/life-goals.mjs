import { mergeBookmarks } from './desk-reading.mjs';
import { roundProgress } from './task-ledger.mjs';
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

export function needsArtifact(text) {
  return /blender|godot|zotero|文献|代码|作品|创作|画图|绘制|建模|渲染|脚本|编程|画画|插画|程序|网页|游戏|动画|python|html|写.{0,6}文件/i.test(text);
}
export function acceptsArtifact(text, files, ledger) {
  if (!ledger || !needsArtifact(text)) return true;
  return files.some(file => {
    if (!ledger.verify(file).ok) return false;
    if (/godot/i.test(text)) return /(?:^|[\\/])project\.godot$/i.test(file) || ledger.verify(file + '/project.godot').ok;
    if (/zotero|文献/i.test(text)) return /\.(json|bib)$/i.test(file);
    if (/渲染|render/i.test(text)) return /\.(png|jpe?g)$/i.test(file);
    if (/blender|插画|画图|画画/i.test(text)) return /\.(png|jpe?g|blend|svg)$/i.test(file);
    if (/代码|脚本|编程|程序|python|网页|html/i.test(text)) return /\.(py|[cm]?[jt]sx?|html?|css|gd|rs|go|cpp|c|java|cs|lua|sh|ps1)$/i.test(file);
    return true;
  });
}
const isProject = g => g.kind !== 'one_shot' || g.checkpoint || needsArtifact(g.title + ' ' + g.description);

export function createLifeGoals({ dataDir = path.resolve('data'), clock = () => new Date(), onChange, taskLedger } = {}) {
  const file = path.join(dataDir, 'life-goals.json');
  const time = () => +clock();
  function listGoals() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).goals; }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  function linkProject(goal, round) {
    if (!taskLedger) return;
    const task = taskLedger.getTask(goal.id);
    if (!task && !isProject(goal)) return;
    const status = { paused: 'checkpointed', completed: 'completed', abandoned: 'cancelled' }[goal.status]
      || (task?.status === 'running' ? 'running' : goal.checkpoint || task?.projectPaused ? 'checkpointed' : 'queued');
    const stage = { paused: '手动暂停', completed: '已完成', abandoned: '已取消' }[goal.status]
      || (status === 'running' ? '自主创作' : goal.checkpoint ? '保留断点' : '等待计划');
    const patch = {
      ...(round && roundProgress(task, round)),
      stage, status, projectPaused: goal.status === 'paused',
      lastError: status === 'completed' ? '' : task?.lastError || '',
      title: goal.title, goal: [goal.title, goal.description].filter(Boolean).join(' '),
      nextStep: goal.checkpoint?.nextAction || (goal.status === 'active' ? goal.schedule.nextRunAt : ''),
      artifacts: [...new Set([...(task?.artifacts || []), ...(goal.checkpoint?.artifacts || [])])] };
    if (task) return taskLedger.updateTask(task.id, patch);
    return taskLedger.createTask({ ...patch, id: goal.id, kind: 'autonomous_project', projectId: goal.id });
  }
  function persist(goals, goal, round) {
    linkProject(goal, round);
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
        // Partial saves only change fields that were supplied. An empty string
        // or array still clears a field, and checkpoint:null clears the whole plan.
        stepSummary: String(checkpoint.stepSummary ?? old.checkpoint?.stepSummary ?? '').trim().slice(-1200),
        nextAction: clip(checkpoint.nextAction ?? old.checkpoint?.nextAction),
        obstacle: clip(checkpoint.obstacle ?? old.checkpoint?.obstacle, 180),
        tried: clip(checkpoint.tried ?? old.checkpoint?.tried, 180),
        reading: mergeBookmarks(old.checkpoint?.reading, checkpoint.reading),
        artifacts: strings(checkpoint.artifacts ?? old.checkpoint?.artifacts),
        updatedAt: checkpoint === old.checkpoint ? checkpoint.updatedAt : stamp,
      } : null,
      progressNotes: notes.slice(-50), createdAt: old.createdAt || stamp, updatedAt: stamp,
    };
  }
  function restoreProjects() {
    if (!taskLedger) return;
    const goals = listGoals();
    let active = 0, changed = false;
    for (const g of goals) {
      const linked = taskLedger.getTask(g.id);
      if (g.status !== 'active' || (!isProject(g) && !linked)) continue;
      if (++active > 3) {
        g.status = 'paused';
        changed = true;
        linkProject(g);
      } else if (!linked) linkProject(g);
    }
    if (changed) atomicWriteFile(file, JSON.stringify({ goals }, null, 2), { mode: 0o600 });
  }
  function createGoal(input, round) {
    const goals = listGoals(), goal = normalize(input);
    if (goal.status === 'completed' && !verified(goal)) throw Error('请先提交可验收的书桌作品');
    goals.push(goal);
    return persist(goals, goal, round);
  }
  function updateGoal(id, input, round) {
    const goals = listGoals(), index = goals.findIndex(g => g.id === id);
    if (index < 0) throw Error('找不到目标');
    const old = goals[index];
    if (input.status === 'completed' && !verified(old)) throw Error('请先提交可验收的书桌作品');
    goals[index] = normalize(input, old);
    return persist(goals, goals[index], round);
  }
  function upsertCheckpoint(input, round) {
    const projectId = round.creativeProjectId;
    const active = listGoals().filter(g => g.status === 'active' && g.checkpoint);
    const existing = active.find(g => {
      if ((g.intentId || '') !== (input.intentId || '')) return false;
      const task = taskLedger?.getTask(g.id);
      if (projectId) return g.id === projectId || task?.projectId === projectId || task?.creativeProjectId === projectId;
      if (input.intentId) return true;
      // An anonymous wake can only extend another anonymous checkpoint.
      // The default title alone cannot identify a project.
      return !task?.creativeProjectId && g.kind === (input.kind || 'one_shot')
        && g.title === input.title && g.description === input.description;
    });
    if (existing) {
      const previous = existing.checkpoint;
      return updateGoal(existing.id, { checkpoint: { ...input.checkpoint,
        nextAction: previous.nextAction || input.checkpoint.nextAction,
        stepSummary: [previous.stepSummary, input.checkpoint.stepSummary].filter(Boolean).join('；').slice(-1200),
        artifacts: [...new Set([...(previous.artifacts || []), ...(input.checkpoint.artifacts || [])])],
      } }, round);
    }
    try { return createGoal(input, round); }
    catch (error) {
      if (error.code !== 'PROJECT_LIMIT') throw error;
      return createGoal({ ...input, status: 'paused' }, round);
    }
  }
  function saveCheckpoint(id, checkpoint, round) {
    return updateGoal(id, { checkpoint }, round);
  }
  function verified(goal) {
    const files = [...(taskLedger?.getTask(goal.id)?.artifacts || []), ...(goal.checkpoint?.artifacts || [])];
    return acceptsArtifact(goal.title + ' ' + goal.description, files, taskLedger);
  }
  function completeRun(id, now = time()) {
    const goal = listGoals().find(g => g.id === id);
    if (!goal || goal.status !== 'active' || !verified(goal)) return goal;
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
        cp?.obstacle && '问题 ' + clip(cp.obstacle, 90), cp?.tried && '尝试过 ' + clip(cp.tried, 90),
        cp && '最近断点 ' + String(cp.stepSummary || '').slice(-180),
        cp && '成果 ' + clip(cp.artifacts.join(', '), 100), clip(g.description, 100), clip(g.progressNotes.at(-1), 80)].filter(Boolean).join(' ');
    }).join('\n').slice(0, Math.max(0, maxChars));
  }
  return { restoreProjects, listGoals, createGoal, updateGoal, saveCheckpoint, upsertCheckpoint, pickDueGoals, buildGoalsPromptBlock, completeRun };
}
