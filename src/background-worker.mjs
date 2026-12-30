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

export function createBackgroundTaskManager({ agentToolbox, llmEngine, personaEngine, qqService, memoryLifecycle, desk, traceHub, configStore }) {
  const jobs = new Map();
  const snapshot = ({ controller, ...task }) => ({ ...task, files: [...task.files] });
  const active = key => [...jobs.values()].find(t => t.convKey === key && t.status === 'running');
  const getActiveTask = key => active(key) ? snapshot(active(key)) : null;
  const listTasks = () => [...jobs.values()].map(snapshot);
  function cancelTask(key) {
    const t = jobs.get(key) || active(key);
    if (t?.status !== 'running') return { ok: false };
    t.status = 'cancelled';
    t.controller.abort();
    return { ok: true, taskId: t.id };
  }

  function submitTask({ convKey, userId, userText, messages, systemPrompt, memoryGateContext, role = 'thinking', onMilestone, onDone }) {
    const existing = active(convKey);
    if (existing) return { ok: false, taskId: existing.id };
    for (const [id, old] of jobs) {
      if (jobs.size < 100) break;
      if (old.status !== 'running') jobs.delete(id);
    }
    const t = { id: randomUUID(), convKey, userId, userText, status: 'running', startedAt: Date.now(),
      steps: 0, lastTool: '', files: [], controller: new AbortController() };
    jobs.set(t.id, t);
    const { signal } = t.controller;
    let reportedPreview = false;
    let finalAttempted = false;
    async function deliver(text, imagePath) {
      signal.throwIfAborted();
      const owner = configStore?.load?.()?.qq?.ownerQQ;
      if (owner && String(owner) !== String(userId)) throw Error('主人账号已变更');
      const receipt = await qqService.sendOwnerMessage(text, { imagePath, signal, expectedOwner: userId });
      if (receipt?.ok === false || receipt?.interrupted) throw Error(receipt.reason || 'QQ 发送中断');
      if (!receipt?.historyRecorded) memoryLifecycle?.appendConversationTurn('qq:' + convKey,
        { assistantContent: text, keepRecent: 12, ownerChannel: 'qq_private' });
    }
    async function execute() {
      try {
        signal.throwIfAborted();
        const result = await agentToolbox.runToolLoop({
          scope: 'qq_owner_private', isOwner: true, allowBrowser: true, memoryGateContext, maxSteps: 48, signal,
          messages: messages || [{ role: 'user', content: userText }],
          systemPrompt: systemPrompt ?? personaEngine.buildSystemPrompt({ channel: 'qq_private', useAgentTools: true, queryText: userText }).prompt,
          llmChat: opts => llmEngine.chat({ ...opts, channel: 'qq', role, correlationId: t.id, signal }),
          async onToolResult(row) {
            signal.throwIfAborted();
            t.steps++;
            t.lastTool = row.name;
            t.lastOk = row.ok;
            if (!row.ok) return;
            t.files = [...new Set([...t.files, ...(row.files || [])])];
            if (reportedPreview) return;
            const preview = row.files?.find(file => imageStamp(desk, file, t.startedAt));
            if (!preview) return;
            reportedPreview = true;
            const progress = '第一版出来了，给你看看。';
            try {
              if (onMilestone) await onMilestone(progress, snapshot(t), signal);
              else await deliver(progress, preview);
            } catch (error) { traceHub?.record({ channel: 'qq', stage: 'info', summary: '进展发送失败 ' + error.message }); }
          },
        });
        signal.throwIfAborted();
        const text = String(result.text || '').replace(/\[\[\s*(?:SEND_IMAGE|TOOL|STICKER):[\s\S]*?\]\]/gi, '').trim();
        const file = result.latestImg;
        const imagePath = file && result.imageStamp && imageStamp(desk, file, t.startedAt) === result.imageStamp ? file : undefined;
        finalAttempted = true;
        await deliver(text || (imagePath ? '老爹，看看这一版。' : '这次没拿到可交付的结果。'), imagePath);
        signal.throwIfAborted();
        t.status = result.stalled ? 'failed' : (result.budgetExhausted || result.exhausted) ? 'paused_budget' : 'completed';
      } catch (error) {
        if (!signal.aborted) {
          t.status = 'failed';
          if (!finalAttempted) await deliver('这次没能继续做下去，任务已经停了。').catch(() => {});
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
  return { submitTask, getActiveTask, listTasks, cancelTask };
}
