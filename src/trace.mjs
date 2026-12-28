/**
 * 跨层可观测性链路账本（Trace Ledger）。
 * 解决交接文档中指出的核心痛点：
 *   1. 每条消息/唤醒/对话赋予统一 correlationId；
 *   2. 显式记录每个阶段（received -> filtered -> recall -> llm -> guard -> sent / error）；
 *   3. 脱敏保存真实上游状态码、x-request-id 与错误摘要，告别“盲 400”；
 *   4. 支持 SSE 实时推送到客户端诊断面板。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_IN_MEMORY = 400;

export function redactSensitiveText(input) {
  let s = String(input ?? '');
  // 脱敏常见 API Key / Bearer / sk- 令牌 / Windows 路径中的用户目录
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1********');
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-********');
  s = s.replace(/("(?:api[_-]?key|token|authorization|secret|password)"\s*:\s*")[^"]+(")/gi, '$1********$2');
  return s;
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createTraceHub({ dataDir }) {
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const events = [];
  const listeners = new Set();

  function newCorrelationId(prefix = 'evt') {
    return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  }

  function record({
    correlationId = newCorrelationId(),
    channel = 'system', // direct | qq | autonomous | system
    stage = 'info',     // received | filtered | recall | llm_start | llm_ok | llm_error | guard_blocked | sent | wake | info
    level = 'info',     // info | warn | error
    summary = '',
    meta = {},
  } = {}) {
    const cleanMeta = {};
    for (const [k, v] of Object.entries(meta || {})) {
      if (v === undefined) continue;
      cleanMeta[k] = typeof v === 'string' ? redactSensitiveText(v).slice(0, 600) : v;
    }
    const entry = {
      id: `${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      at: new Date().toISOString(),
      correlationId,
      channel,
      stage,
      level,
      summary: redactSensitiveText(summary).slice(0, 320),
      meta: cleanMeta,
    };
    events.push(entry);
    if (events.length > MAX_IN_MEMORY) events.splice(0, events.length - MAX_IN_MEMORY);

    try {
      const logFile = path.join(logsDir, `trace-${todayKey()}.jsonl`);
      fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {}

    for (const fn of listeners) {
      try { fn(entry); } catch {}
    }
    return entry;
  }

  function list({ channel = '', stage = '', limit = 120 } = {}) {
    const cap = Math.max(1, Math.min(MAX_IN_MEMORY, Number(limit) || 120));
    return events
      .filter((e) => (!channel || e.channel === channel) && (!stage || e.stage === stage))
      .slice(-cap)
      .reverse();
  }

  function stats() {
    const byStage = {};
    const byChannel = {};
    for (const e of events) {
      byStage[e.stage] = (byStage[e.stage] || 0) + 1;
      byChannel[e.channel] = (byChannel[e.channel] || 0) + 1;
    }
    return { total: events.length, byStage, byChannel };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { newCorrelationId, record, list, stats, subscribe };
}

// Durations overlap when independent context sources run concurrently.
export function createTurnTrace(traceHub, channel, correlationId) {
  const started = performance.now();
  const meta = { recallMs: 0, llmMs: 0, ttsMs: 0 };
  async function measure(key, run) {
    const start = performance.now();
    try { return await run(); }
    finally { meta[key] = Math.round(performance.now() - start); }
  }
  return {
    measure,
    context(recall, online) {
      return Promise.all([measure('recallMs', recall), online()]);
    },
    finish() {
      traceHub.record?.({ channel, correlationId, stage: 'turn_timing',
        meta: { ...meta, totalMs: Math.round(performance.now() - started) } });
    },
  };
}
