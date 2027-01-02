import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { verifyArtifact } from './creative-studio.mjs';

const transitions = {
  queued: ['running', 'checkpointed', 'cancelled', 'failed', 'waiting_input'],
  running: ['waiting_input', 'paused_budget', 'checkpointed', 'verifying', 'completed', 'delivery_failed', 'failed', 'cancelled'],
  verifying: ['completed', 'checkpointed', 'paused_budget', 'delivery_failed', 'failed', 'cancelled'],
  waiting_input: ['running', 'checkpointed', 'cancelled'],
  paused_budget: ['running', 'checkpointed', 'cancelled'],
  checkpointed: ['running', 'cancelled'],
  failed: ['running', 'checkpointed', 'cancelled'],
  completed: ['delivery_failed'],
  delivery_failed: ['completed'],
  cancelled: [],
};
const deliveries = ['pending', 'delivered', 'partial', 'failed', 'not_required'];
const paths = items => [...new Set(items.filter(p => typeof p === 'string' && p.trim()))];

export function roundProgress(task, { rows, maxSteps, creativeProjectId }) {
  const previous = task?.stepsDone || 0;
  return {
    stepsDone: previous + rows.length, maxSteps: previous + maxSteps,
    lastTool: rows.at(-1)?.name || task?.lastTool || '',
    creativeProjectId: creativeProjectId || task?.creativeProjectId,
  };
}

export function createTaskLedger({ dataDir, desk, clock = () => new Date(), onStatus, onDeliveryFailed }) {
  const file = path.join(dataDir, 'task-ledger.json');
  const now = () => new Date(clock()).toISOString();
  const verify = (rel, options) => verifyArtifact(desk, rel, options);
  let tasks = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).tasks : [];
  function commit(next) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify({ tasks: next }, null, 2), { mode: 0o600 });
    tasks = next;
  }
  const getTask = id => structuredClone(tasks.find(t => t.id === id) || null);
  const getProjectTask = projectId => structuredClone(tasks.find(t =>
    t.kind === 'autonomous_project' && (t.projectId || t.id) === projectId) || null);
  function listTasks({ recheck = false } = {}) {
    const rows = structuredClone(tasks);
    if (recheck) for (const t of rows) t.artifactChecks = t.artifacts.map(verify);
    return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  function validate(task, old) {
    if (!Object.hasOwn(transitions, task.status) || !deliveries.includes(task.deliveryStatus)
      || !['owner_task', 'autonomous_project'].includes(task.kind)) throw Error('无效的任务状态或类型');
    if (task.kind === 'autonomous_project' && !task.projectPaused && !['completed', 'cancelled'].includes(task.status)
        && tasks.filter(t => t.id !== task.id && t.kind === task.kind && !t.projectPaused && !['completed', 'cancelled'].includes(t.status)).length >= 3)
      throw Object.assign(Error('同时活跃的自主项目最多 3 个，请先暂停或完成已有项目'), { code: 'PROJECT_LIMIT' });
    if (old && old.status !== task.status && !transitions[old.status].includes(task.status)
      && !(task.kind === 'autonomous_project' && ['queued', 'completed', 'cancelled', 'checkpointed'].includes(task.status)))
      throw Error('无法从 ' + old.status + ' 转为 ' + task.status);
  }
  function save(task, old) {
    validate(task, old);
    task.updatedAt = now();
    task.artifacts = paths(task.artifacts);
    if (!old || task.status === 'verifying' || task.status === 'completed' || JSON.stringify(old.artifacts) !== JSON.stringify(task.artifacts))
      task.artifactChecks = task.artifacts.map(verify);
    commit(old ? tasks.map(t => t.id === task.id ? task : t) : [...tasks, task]);
    if (old?.status !== task.status) onStatus?.(structuredClone(task));
    return structuredClone(task);
  }
  function createTask(input = {}) {
    const kind = input.kind || 'owner_task';
    const id = input.id || randomUUID();
    if (getTask(id)) throw Error('任务已存在');
    return save({ title: input.goal?.slice(0, 80) || '', goal: input.title || '', projectId: null,
      status: 'queued', stage: '', stepsDone: 0, maxSteps: 48, lastTool: '', artifacts: [], nextStep: '', lastError: '',
      deliveryStatus: kind === 'owner_task' ? 'pending' : 'not_required', resumedCount: 0,
      ...structuredClone(input), id, kind, createdAt: now() });
  }
  function updateTask(id, patch) {
    const old = tasks.find(t => t.id === id);
    if (!old) throw Error('任务不存在');
    return save({ ...old, ...structuredClone(patch), id, kind: old.kind, createdAt: old.createdAt }, old);
  }
  function projectMirror(projectId, patch, syncId, { checkOnly = false } = {}) {
    const old = getProjectTask(projectId);
    if (syncId && old?.goalSyncId === syncId) return old;
    const fields = { ...patch, projectId, ...(syncId && { goalSyncId: syncId }) };
    if (checkOnly) {
      validate({ ...old, ...fields, id: old?.id || projectId,
        kind: 'autonomous_project', deliveryStatus: old?.deliveryStatus || 'not_required' }, old);
      return;
    }
    return old ? updateTask(old.id, fields) : createTask({ ...fields, id: getTask(projectId) ? undefined : projectId,
      kind: 'autonomous_project' });
  }
  function recordStep(id, row = {}) {
    const t = getTask(id);
    return updateTask(id, { stepsDone: t.stepsDone + 1, lastTool: (typeof row === 'string' ? row : row.name || row.tool || row.lastTool) || '',
      ...(row.ok && row.skillId ? { skillIds: [...new Set([...(t.skillIds || []), row.skillId])] } : {}),
      stage: row.stage ?? t.stage, nextStep: row.nextStep ?? t.nextStep,
      lastError: row.ok === false ? String(row.error || '工具失败').slice(0, 300) : '',
      artifacts: [...t.artifacts, ...(row.ok === false ? [] : row.files || [])] });
  }
  function recordArtifact(id, item) {
    const rel = typeof item === 'string' ? item : item.path;
    const artifacts = getTask(id).artifacts.filter(p => p !== rel);
    return updateTask(id, { artifacts: [...artifacts, rel], artifactChecks: [...artifacts, rel].map(verify) });
  }
  function markDelivery(id, deliveryStatus, error = '') {
    const task = updateTask(id, { deliveryStatus, deliveryError: error });
    if (deliveryStatus === 'failed') onDeliveryFailed?.({ task: structuredClone(task), deliveryStatus, error });
    return task;
  }
  function recoverInterruptedTasks() {
    const recovered = [];
    const next = tasks.map(t => {
      const row = { ...t, artifactChecks: t.artifacts.map(verify) };
      if (['running', 'verifying'].includes(t.status)) {
        Object.assign(row, { status: 'checkpointed', stage: '保留断点', updatedAt: now(), lastError: '服务重启已保留断点，可一键继续' });
        recovered.push(row);
      }
      return row;
    });
    if (JSON.stringify(next) !== JSON.stringify(tasks)) commit(next);
    for (const row of recovered) onStatus?.(structuredClone(row));
    return structuredClone(recovered);
  }
  function deleteTask(id) {
    if (!getTask(id)) return false;
    commit(tasks.filter(t => t.id !== id));
    return true;
  }
  return { createTask, updateTask, recordStep, recordArtifact, markDelivery, listTasks, getTask, getProjectTask, projectMirror, recoverInterruptedTasks, deleteTask, verify };
}
