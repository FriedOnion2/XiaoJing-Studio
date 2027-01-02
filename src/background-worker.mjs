import { selectArtifact, attachmentOptions } from './outbox-drafts.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

export function createHeavyScheduler() {
  const owners = [], wakes = [];
  let busy = false;
  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (owners.length || wakes.length) {
        const job = owners.shift() || wakes.shift();
        job.signal?.removeEventListener('abort', job.cancel);
        try {
          job.signal?.throwIfAborted();
          const result = await job.execute(job.signal);
          job.signal?.throwIfAborted();
          job.resolve(result);
        } catch (error) { job.reject(error); }
      }
    } finally { busy = false; }
  }
  function run(execute, { autonomous = false, signal } = {}) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const queue = autonomous ? wakes : owners;
      const job = { execute, resolve, reject, signal, cancel() {
        queue.splice(queue.indexOf(job), 1);
        reject(signal.reason);
      } };
      queue.push(job);
      signal?.addEventListener('abort', job.cancel, { once: true });
      void drain();
    });
  }
  return { run };
}

export function imageStamp(desk, file, since) {
  if (!/\.(png|jpe?g|webp|gif)$/i.test(file)) return;
  try {
    const st = fs.statSync(desk.resolveSafePath(file));
    if (st.isFile() && st.size && st.mtimeMs >= since) return [st.mtimeMs, st.size, st.ino].join('/');
  } catch { /* Removed or inaccessible files cannot be sent. */ }
}

export function createBackgroundTaskManager({ agentToolbox, llmEngine, personaEngine, qqService, memoryLifecycle, desk, traceHub, configStore, taskLedger, outboxDrafts, creativeReview }) {
  const jobs = new Map();
  const snapshot = ({ controller, ...task }) => ({ ...task, files: [...task.files] });
  const active = key => [...jobs.values()].find(t => t.convKey === key && t.status === 'running');
  const getActiveTask = key => active(key) ? snapshot(active(key)) : null;
  const listTasks = () => [...jobs.values()].map(snapshot);
  function cancelTask(key, pause = false) {
    const t = jobs.get(key) || active(key);
    if (t?.status !== 'running') return { ok: false };
    t.status = pause ? 'checkpointed' : 'cancelled';
    taskLedger?.updateTask(t.id, { status: t.status, stage: pause ? '手动暂停' : '已取消',
      nextStep: pause ? '检查已有成果，从上次工具调用处继续' : '' });
    t.controller.abort();
    return { ok: true, taskId: t.id };
  }

  function resumeTask(id, { onDone } = {}) {
    const task = taskLedger?.getTask(id);
    if (task?.kind !== 'owner_task' || !['paused_budget', 'checkpointed', 'failed'].includes(task.status))
      return { ok: false, error: '当前任务不可续做' };
    const owner = configStore?.load?.()?.qq?.ownerQQ;
    if (task.userId && owner && String(owner) !== String(task.userId)) return { ok: false, error: '主人账号已变更' };
    const content = ['从断点继续，先核对已有文件，避免重复执行。', '原目标：' + task.goal,
      '产物：' + JSON.stringify(task.artifacts.map(taskLedger.verify)), '下一步：' + task.nextStep,
      '上次错误：' + task.lastError, creativeReview?.buildRevisionBrief?.(task.projectId || task.id)].filter(Boolean).join('\n');
    return startTask({ convKey: task.convKey || id, userId: task.userId || owner, userText: task.goal,
      messages: [{ role: 'user', content }], onDone, maxSteps: task.stepBudget || 48 }, task);
  }
  function startTask({ convKey, userId, userText = '', messages, systemPrompt, memoryGateContext, recallUsage, role = 'thinking', onMilestone, onDone, maxSteps = 48 }, prior) {
    const existing = active(convKey);
    if (existing) return { ok: false, taskId: existing.id };
    for (const [id, old] of jobs) {
      if (jobs.size < 100) break;
      if (old.status !== 'running') jobs.delete(id);
    }
    const t = { id: prior?.id || randomUUID(), convKey, userId, userText, status: 'running', startedAt: Date.now(),
      steps: prior?.stepsDone || 0, lastTool: prior?.lastTool || '', files: prior?.artifacts || [], controller: new AbortController() };
    const progress = { status: 'running', stage: '执行中', maxSteps: t.steps + maxSteps,
      stepBudget: maxSteps, deliveryStatus: 'pending', deliveryError: '', lastError: '' };
    if (prior) taskLedger.updateTask(t.id, { ...progress, resumedCount: prior.resumedCount + 1 });
    else taskLedger?.createTask({ id: t.id, convKey, userId, goal: userText, ...progress });
    jobs.set(t.id, t);
    const { signal } = t.controller;
    let reportedPreview = false;
    let finalAttempted = false;
    let previewFailed = false;
    let finalReceipt;
    async function deliver(text, file) {
      signal.throwIfAborted();
      const owner = configStore?.load?.()?.qq?.ownerQQ;
      if (owner && String(owner) !== String(userId)) throw Error('主人账号已变更');
      const receipt = await qqService.sendOwnerMessage(text, { ...attachmentOptions(file), signal, expectedOwner: userId });
      if (finalAttempted && receipt?.deliveredText) finalReceipt = receipt;
      if (receipt?.ok === false || receipt?.interrupted || (file && !receipt?.ok)) throw Error(receipt.reason || 'QQ 发送中断');
      if (!receipt?.historyRecorded) memoryLifecycle?.appendConversationTurn('qq:' + convKey,
        { assistantContent: text, keepRecent: 12, ownerChannel: 'qq_private' });
    }
    async function execute() {
      try {
        signal.throwIfAborted();
        const result = await agentToolbox.runToolLoop({
          scope: 'qq_owner_private', creativeProjectId: prior?.projectId || t.id, creativeTitle: userText, isOwner: true, allowBrowser: true, memoryGateContext, recallUsage, maxSteps, signal,
          intentText: userText,
          messages: messages || [{ role: 'user', content: userText }],
          systemPrompt: systemPrompt ?? personaEngine?.buildSystemPrompt({ channel: 'qq_private', useAgentTools: true, queryText: userText }).prompt ?? '',
          llmChat: opts => llmEngine.chat({ ...opts, channel: 'qq', role, correlationId: t.id, signal }),
          async onToolResult(row) {
            signal.throwIfAborted();
            t.steps++;
            t.lastTool = row.name;
            t.lastOk = row.ok;
            const files = row.files || (row.result?.path ? [row.result.path] : []);
            if (row.creativeProjectId) {
              t.projectId = row.creativeProjectId;
              taskLedger?.updateTask(t.id, { projectId: t.projectId });
            }
            taskLedger?.recordStep(t.id, { ...row, files, stage: '执行中' });
            if (!row.ok) return;
            t.files = [...new Set([...t.files, ...files])];
            if (reportedPreview || outboxDrafts?.isQuiet?.()) return;
            const preview = files.find(file => imageStamp(desk, file, t.startedAt) && (!taskLedger || taskLedger.verify(file).ok));
            if (!preview) return;
            reportedPreview = true;
            const progress = '第一版出来了，给你看看。';
            try {
              if (onMilestone) await onMilestone(progress, snapshot(t), signal);
              else await deliver(progress, preview);
            } catch (error) {
              previewFailed = true;
              traceHub?.record({ channel: 'qq', stage: 'info', summary: '进展发送失败 ' + error.message });
            }
          },
        });
        signal.throwIfAborted();
        const text = String(result.text || '').replace(/\[\[\s*(?:SEND_IMAGE|TOOL|STICKER):[\s\S]*?\]\]/gi, '').trim();
        t.files = [...new Set([...t.files, ...(result.files || []), ...(result.latestImg ? [result.latestImg] : [])])];
        const checked = taskLedger?.updateTask(t.id, { status: 'verifying', stage: '验收中', artifacts: t.files });
        const invalid = checked?.artifactChecks.find(a => !a.ok);
        const file = result.latestImg;
        const imagePath = file && result.imageStamp && imageStamp(desk, file, t.startedAt) === result.imageStamp ? file : undefined;
        const status = result.stalled ? 'failed' : (result.budgetExhausted || result.exhausted) ? 'paused_budget'
          : invalid ? 'failed' : 'completed';
        const lastError = invalid ? invalid.path + '：' + invalid.error : result.stalled ? '工具未取得进展' : '';
        taskLedger?.updateTask(t.id, { status, lastError, stage: status === 'completed' ? '已完成' : '已停下',
          nextStep: status === 'completed' ? '' : result.nextStep || result.progressSummary || '核对已有成果，完成剩余步骤' });
        t.status = status;
        const artifact = status === 'completed' && (outboxDrafts || creativeReview) && t.files.length && (!result.imageStamp || imagePath)
          ? selectArtifact({ files: t.files, preferred: imagePath, creativeReview, verify: taskLedger?.verify,
            projectId: t.projectId || result.projectId || prior?.projectId || t.id, bestVersion: result.bestVersion }) : null;
        const content = text || (artifact || imagePath ? '老爹，看看这一版。' : '这次没拿到可交付的结果。');
        finalAttempted = true;
        try {
          if (artifact && outboxDrafts?.isQuiet?.()) {
            t.deliveryStatus = 'pending';
          } else {
            if (invalid) await deliver('作品暂未通过验收，已保存断点。');
            else await deliver(content, artifact?.artifactPath || imagePath);
            t.deliveryStatus = previewFailed && !imagePath && !artifact ? 'partial' : 'delivered';
          }
        } catch (err) {
          t.deliveryStatus = 'failed';
          t.deliveryError = String(err.message || err).slice(0, 300);
        }
        if (artifact && outboxDrafts && t.deliveryStatus !== 'delivered') {
          const draft = outboxDrafts.saveDraft({ ...artifact, topic: userText.trim().slice(0, 80) || '完成的作品',
            relatedProjectId: artifact.projectId, taskId: t.id, expectedOwner: userId,
            content, relevance: 1, sourceEvent: t.id, reasonToShare: t.deliveryError || '安静时段暂存' });
          if (finalReceipt) outboxDrafts.recordUploadFailure(draft.id, finalReceipt);
        }
        if (jobs.get(t.id) === t) taskLedger?.markDelivery(t.id, t.deliveryStatus, t.deliveryError);
      } catch (error) {
        if (!signal.aborted) {
          if (!finalAttempted) t.status = 'failed';
          if (!finalAttempted) taskLedger?.updateTask(t.id, { status: 'failed', stage: '任务异常',
            lastError: String(error.message || error).slice(0, 300), nextStep: '排查错误后继续' });
          if (!finalAttempted) {
            try {
              await deliver('这次没能继续做下去，任务已经停了。');
              t.deliveryStatus = 'delivered';
            } catch { t.deliveryStatus = 'failed'; }
            if (jobs.get(t.id) === t) taskLedger?.markDelivery(t.id, t.deliveryStatus);
          }
          t.error = String(error.message || error).slice(0, 300);
          traceHub?.record({ channel: 'qq', stage: 'info', summary: '后台任务失败 ' + t.id });
        }
      } finally {
        await onDone?.(snapshot(t));
      }
    }
    setImmediate(() => execute().catch(error => traceHub?.record({ channel: 'qq', stage: 'info', summary: error.message })));
    return { ok: true, taskId: t.id };
  }
  return { submitTask: options => startTask(options), resumeTask, getActiveTask, listTasks, cancelTask,
    pauseTask: id => cancelTask(id, true) };
}
