import { goalsBrief, fileRelationship, lastOutputs, projectView } from './project-brief.mjs';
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
  return /blender|godot|zotero|文献|代码|作品|创作|画图|绘制|建模|渲染|render|脚本|编程|画画|插画|程序|网页|游戏|动画|python|html|写.{0,6}文件/i.test(text);
}

const changeStep = /补(?:上|写|充|齐|完|一个)|修改|改写|重做|重写|重画|新建|替换|绘制|添加|修复|调整|另存|渲染|导出|生成并验收|render/i;
const namedFile = /(?:修改|改写|重写|新建|替换|修复|调整|另存为?|导出为?)\s*(?:文件\s*)?["'“「\x60]?([^\s"'“”「」\x60<>，。；、：:]+?\.[a-z][a-z0-9]{0,8})(?![a-z0-9_.])/giu;
const normalizedPath = s => s.replaceAll('\\', '/').replace(/^\.\//, '').normalize('NFC').toLowerCase();

// Manual confirmation may use verified earlier work. Automatic completion of
// an edit needs relevant output from this round, even if the old file survives.
export function acceptsGoalWork(goal, files, ledger, { currentOnly = false, intent = '' } = {}) {
  const step = goal?.checkpoint?.nextAction || '';
  const text = [goal?.title, goal?.description, step, intent].filter(Boolean).join(' ');
  const action = step || (ledger ? goal?.title || intent : '');
  if (currentOnly && !changeStep.test(action)) return true;
  if (currentOnly && !files.length) return false;
  if (!ledger) return true;
  const expected = [...action.matchAll(namedFile)].map(m => normalizedPath(m[1]));
  if (expected.some(name => !files.some(file => {
    const normalized = normalizedPath(file);
    return (normalized === name || (!name.includes('/') && normalized.endsWith('/' + name))) && ledger.verify(file).ok;
  }))) return false;
  return acceptsArtifact(text, files, ledger);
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
  function readState() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return { goals: [] }; throw err; }
  }
  const listGoals = () => readState().goals;
  const projectTask = id => taskLedger?.getProjectTask(id);
  function projectPatch(goal, round) {
    if (!taskLedger) return;
    const task = projectTask(goal.id);
    if (!task && !isProject(goal) && !round?.asProject) return;
    const status = { paused: 'checkpointed', completed: 'completed', abandoned: 'cancelled' }[goal.status]
      || (task?.status === 'running' ? 'running' : goal.checkpoint || task?.projectPaused ? 'checkpointed' : 'queued');
    const stage = { paused: '手动暂停', completed: '已完成', abandoned: '已取消' }[goal.status]
      || (status === 'running' ? '自主创作' : goal.checkpoint ? '保留断点' : '等待计划');
    return {
      ...(round?.rows && roundProgress(task, round)),
      stage, status, projectPaused: goal.status === 'paused',
      lastError: status === 'completed' ? '' : task?.lastError || '',
      title: goal.title, goal: [goal.title, goal.description].filter(Boolean).join(' '),
      nextStep: goal.checkpoint?.nextAction || (goal.status === 'active' ? goal.schedule.nextRunAt : ''),
      artifacts: [...new Set([...(task?.artifacts || []), ...(goal.checkpoint?.artifacts || [])])] };
  }
  // Keep the last mirror operation in the authoritative file. Replaying it
  // after interruption is safe even if the ledger write already succeeded.
  function replayMirror({ goals, projectMirror }, { recovering = false } = {}) {
    if (!projectMirror || !taskLedger || !goals.some(goal => goal.id === projectMirror.projectId)) return;
    const { projectId, patch, syncId } = projectMirror;
    const interrupted = recovering && patch.status === 'running';
    taskLedger.projectMirror(projectId, interrupted ? { ...patch, status: 'checkpointed', stage: '保留断点',
      lastError: '服务重启已保留断点，可一键继续' } : patch, syncId);
  }
  function writeState(state) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  }
  function persist(state, goal, round) {
    replayMirror(state);
    const patch = projectPatch(goal, round);
    if (patch) {
      taskLedger.projectMirror(goal.id, patch, undefined, { checkOnly: true });
      state.projectMirror = { projectId: goal.id, patch, syncId: randomUUID() };
    }
    writeState(state);
    try { if (patch) replayMirror(state); }
    finally { onChange?.(); }
    return goal;
  }
  function normalize(input, old = {}, round) {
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
    const paths = checkpoint?.artifacts ?? old.checkpoint?.artifacts;
    // Move verified rewrites into the retained window before applying the 50-file cap.
    const written = new Set(round?.outputs || []);
    const artifacts = strings(written.size && Array.isArray(paths)
      ? [...paths.filter(file => !written.has(file)), ...written] : paths);
    const outputs = checkpoint && lastOutputs(taskLedger, old.checkpoint?.lastOutputs, round?.outputs, artifacts);
    const activity = round?.activity ?? old.checkpoint?.activity;
    // Only the host can issue or clear a receipt. A model-supplied checkpoint
    // or a simple metadata edit cannot claim that a tool ran.
    const lastBatch = Object.hasOwn(round || {}, 'lastBatch') ? round.lastBatch : old.checkpoint?.lastBatch;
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
        artifacts,
        ...(outputs?.length && { lastOutputs: outputs }),
        ...(lastBatch && { lastBatch }),
        ...(activity && { activity: clip(activity, 380) }),
        updatedAt: checkpoint === old.checkpoint ? checkpoint.updatedAt : stamp,
      } : null,
      progressNotes: notes.slice(-50), createdAt: old.createdAt || stamp, updatedAt: stamp,
    };
  }
  function restoreProjects() {
    if (!taskLedger) return;
    const state = readState(), { goals } = state;
    replayMirror(state, { recovering: true });
    let active = 0;
    for (const g of goals) {
      const linked = projectTask(g.id);
      if (g.status !== 'active' || (!isProject(g) && !linked)) continue;
      if (++active > 3) {
        g.status = 'paused';
        persist(state, g);
      } else if (!linked) taskLedger.projectMirror(g.id, projectPatch(g));
    }
  }
  function migrateLegacyPlan(onReadError) {
    const state = readState();
    if (state.legacyPlanMigrated) return;
    let plan;
    try { plan = JSON.parse(fs.readFileSync(path.join(dataDir, 'autonomous-plan.json'), 'utf8')); }
    catch (err) {
      if (err.code !== 'ENOENT') onReadError?.(err);
      return;
    }
    state.legacyPlanMigrated = true;
    if (state.goals.length || typeof plan?.goal !== 'string' || !plan.goal.trim() || !Number.isFinite(Date.parse(plan.at))) {
      writeState(state);
      return;
    }
    const goal = normalize({ title: plan.goal, schedule: { nextRunAt: plan.at } });
    state.goals.push(goal);
    try { persist(state, goal); }
    catch (error) {
      if (error.code !== 'PROJECT_LIMIT') throw error;
      goal.status = 'paused';
      persist(state, goal);
    }
  }
  function createGoal(input, round) {
    const state = readState(), goal = normalize(input, {}, round);
    if (goal.status === 'completed' && !verified(goal)) throw Error('请先提交可验收的书桌作品');
    state.goals.push(goal);
    return persist(state, goal, round);
  }
  function updateGoal(id, input, round) {
    const state = readState(), { goals } = state, index = goals.findIndex(g => g.id === id);
    if (index < 0) throw Error('找不到目标');
    const old = goals[index];
    if (input.status === 'completed' && !verified(old)) throw Error('请先提交可验收的书桌作品');
    goals[index] = normalize(input, old, round);
    return persist(state, goals[index], round);
  }
  function upsertCheckpoint(input, round = {}) {
    const projectId = round.creativeProjectId;
    // File overlap is only a hint. It cannot override an explicit delay.
    const active = pickDueGoals().filter(g => g.checkpoint);
    const candidates = active.filter(g => {
      if ((g.intentId || '') !== (input.intentId || '')) return false;
      const task = projectTask(g.id);
      if (projectId) return g.id === projectId || task?.projectId === projectId || task?.creativeProjectId === projectId;
      if (input.intentId) return true;
      // An anonymous wake can only extend another anonymous checkpoint.
      // The default title alone cannot identify a project.
      return !task?.creativeProjectId && g.kind === (input.kind || 'one_shot')
        && g.title === input.title && g.description === input.description;
    });
    const matches = candidates.map(goal => ({ goal, strength: projectId || input.intentId
      ? 4 : fileRelationship(goal.checkpoint, { ...input.checkpoint, lastBatch: round.lastBatch }) })).filter(row => row.strength > 0)
      .sort((a, b) => b.strength - a.strength);
    const existing = matches.length && matches[0].strength !== matches[1]?.strength && matches[0].goal;
    if (existing) {
      const previous = existing.checkpoint;
      return updateGoal(existing.id, { checkpoint: { ...input.checkpoint,
        nextAction: previous.nextAction || input.checkpoint.nextAction,
        stepSummary: round.activity && previous.stepSummary != null ? previous.stepSummary :
          [previous.stepSummary, input.checkpoint.stepSummary].filter(Boolean).join('；').slice(-1200),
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
    const files = [...(projectTask(goal.id)?.artifacts || []), ...(goal.checkpoint?.artifacts || [])];
    return acceptsGoalWork(goal, files, taskLedger);
  }
  function completeRun(id, now = time()) {
    const goal = listGoals().find(g => g.id === id);
    if (!goal || goal.status !== 'active' || !verified(goal)) return goal;
    const patch = goal.kind === 'one_shot' ? { status: 'completed' }
      : { schedule: { nextRunAt: nextSlot(goal.schedule, +now) } };
    return updateGoal(id, { ...patch, checkpoint: null, progressNote: iso(now) + ' 完成本次任务' });
  }
  // Explicit completion can happen in a private conversation or a wake.
  // A later disconnect does not undo it, but reopening the project does.
  function settleCompletions(closed, personaAutonomy, traceHub) {
    if (!closed?.size) return;
    try {
      const ids = listGoals().filter(g => closed.has(g.id) && g.status === 'completed' && g.intentId)
        .map(g => g.intentId);
      if (ids.length) personaAutonomy?.markIntentFired?.(ids, time(), { projectCompleted: true });
    } catch {
      traceHub?.record?.({ channel: 'system', stage: 'info', level: 'warn', summary: '已结项待办的状态未能同步' });
    }
  }
  function pickDueGoals(now = time()) {
    return listGoals().filter(g => g.status === 'active' && Date.parse(g.schedule.nextRunAt) <= +new Date(now))
      .sort((a, b) => b.priority - a.priority || a.schedule.nextRunAt.localeCompare(b.schedule.nextRunAt));
  }
  function buildGoalsPromptBlock({ maxChars = 700, goals = pickDueGoals() } = {}) {
    return goalsBrief(goals, taskLedger, maxChars);
  }
  function displayGoal(goal) {
    return projectView(goal, taskLedger);
  }
  return { displayGoal, restoreProjects, migrateLegacyPlan, listGoals, createGoal, updateGoal, saveCheckpoint, upsertCheckpoint, pickDueGoals, buildGoalsPromptBlock, completeRun, settleCompletions };
}
