/**
 * 直连 OpenAI 兼容 LLM 引擎（完全不依赖 DSH Harness）。
 *
 * 解决交接文档中提到的三大问题：
 *   1. 脱离 DSH：直接调用任何 OpenAI-compatible 端点（云端 DeepSeek/中转/OpenRouter 或本地 Ollama/vLLM）；
 *   2. 告别盲 400：捕获并脱敏记录完整 HTTP 状态码、x-request-id、cf-ray、上游错误 type/code/message；
 *   3. 单一真相源每日额度：直接读 config.budget + data/usage-YYYY-MM-DD.json，消除“双额度文件互相覆盖”。
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { redactSensitiveText } from './trace.mjs';
import { probeAgyModels, runAgyChat } from './agy-cli.mjs';

export function isAgyCliProvider(provider) {
  return provider?.transport === 'agy-cli' || /^agy-cli:/i.test(String(provider?.baseURL || ''));
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createBudgetLedger(configStore) {
  function usageFile(dateKey = todayKey()) {
    return path.join(configStore.dataDir, `usage-${dateKey}.json`);
  }

  function readUsage(dateKey = todayKey()) {
    const empty = {
      date: dateKey,
      total: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 },
      channels: {
        direct: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 },
        qq: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 },
        autonomous: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 },
      },
    };
    try {
      const raw = JSON.parse(fs.readFileSync(usageFile(dateKey), 'utf8'));
      return {
        ...empty,
        ...raw,
        total: { ...empty.total, ...(raw.total || {}) },
        channels: {
          direct: { ...empty.channels.direct, ...(raw.channels?.direct || {}) },
          qq: { ...empty.channels.qq, ...(raw.channels?.qq || {}) },
          autonomous: { ...empty.channels.autonomous, ...(raw.channels?.autonomous || {}) },
        },
      };
    } catch {
      return empty;
    }
  }

  function checkGate(channel = 'direct') {
    const cfg = configStore.load();
    const budget = cfg.budget || {};
    const usage = readUsage();

    const dailyMaxCNY = Number(budget.dailyMaxCNY || 0);
    const dailyMaxTokens = Number(budget.dailyMaxTokens || 0);
    const chMaxCNY = Number(budget.perChannelCNY?.[channel] || 0);
    const alertRatio = Number(budget.alertRatio || 0.8);

    const reasons = [];
    const warnings = [];

    if (dailyMaxCNY > 0) {
      if (usage.total.costCNY >= dailyMaxCNY) {
        reasons.push(`当日总费用已达上限（¥${usage.total.costCNY.toFixed(4)} / ¥${dailyMaxCNY}）`);
      } else if (usage.total.costCNY >= dailyMaxCNY * alertRatio) {
        warnings.push(`当日总费用已超过 ${Math.round(alertRatio * 100)}%`);
      }
    }
    if (dailyMaxTokens > 0 && usage.total.totalTokens >= dailyMaxTokens) {
      reasons.push(`当日总 token 已达上限（${usage.total.totalTokens} / ${dailyMaxTokens}）`);
    }
    const chUsage = usage.channels[channel] || { costCNY: 0 };
    if (chMaxCNY > 0 && chUsage.costCNY >= chMaxCNY) {
      reasons.push(`${channel} 通道费用已达上限（¥${chUsage.costCNY.toFixed(4)} / ¥${chMaxCNY}）`);
    }

    return {
      allowed: reasons.length === 0,
      blocked: reasons.length > 0,
      reasons,
      warnings,
      usage,
      limits: {
        dailyMaxCNY,
        dailyMaxTokens,
        channelMaxCNY: chMaxCNY,
        alertRatio,
      },
    };
  }

  function record({ channel = 'direct', promptTokens = 0, completionTokens = 0, costCNY = 0 }) {
    const dateKey = todayKey();
    const u = readUsage(dateKey);
    const pt = Math.max(0, Math.round(Number(promptTokens) || 0));
    const ct = Math.max(0, Math.round(Number(completionTokens) || 0));
    const tt = pt + ct;
    const cost = Math.max(0, Number(costCNY) || 0);

    const apply = (bucket) => {
      bucket.promptTokens += pt;
      bucket.completionTokens += ct;
      bucket.totalTokens += tt;
      bucket.costCNY = Math.round((bucket.costCNY + cost) * 1_000_000) / 1_000_000;
      bucket.calls += 1;
    };
    apply(u.total);
    if (!u.channels[channel]) {
      u.channels[channel] = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 };
    }
    apply(u.channels[channel]);
    atomicWriteFile(usageFile(dateKey), `${JSON.stringify(u, null, 2)}\n`, { mode: 0o600 });
    return u;
  }

  return { readUsage, checkGate, record };
}

export function createLlmEngine(configStore, traceHub, budgetLedger, { fetchImpl = globalThis.fetch, spawnImpl = null } = {}) {
  function resolveProvider(providerId = '') {
    const cfg = configStore.load();
    const list = cfg.llm?.providers || [];
    const wanted = providerId || cfg.llm?.activeProviderId;
    const provider = list.find((p) => p.id === wanted) || list[0];
    if (!provider) throw new Error('尚未配置任何模型通道，请在「模型与额度」中添加');
    const apiKey = configStore.getSecret(`provider:${provider.id}`, provider.apiKeyEnv || '');
    return { provider, apiKey, llmCfg: cfg.llm || {} };
  }

  function estimateCost(provider, promptTokens, completionTokens) {
    const inPrice = Number(provider?.inputPricePer1MCNY || 0);
    const outPrice = Number(provider?.outputPricePer1MCNY || 0);
    return (promptTokens / 1_000_000) * inPrice + (completionTokens / 1_000_000) * outPrice;
  }

  function extractErrorDiagnostics(status, headers, rawBody) {
    const requestId = headers?.get?.('x-request-id')
      || headers?.get?.('request-id')
      || headers?.get?.('openai-request-id')
      || headers?.get?.('cf-ray')
      || '';
    let parsed = null;
    try { parsed = JSON.parse(rawBody); } catch {}
    const errObj = parsed?.error || parsed || {};
    return {
      httpStatus: status,
      requestId: String(requestId || ''),
      errorType: String(errObj?.type || ''),
      errorCode: String(errObj?.code ?? ''),
      errorMessage: redactSensitiveText(String(errObj?.message || rawBody || `HTTP ${status}`)).slice(0, 500),
    };
  }

  /**
   * 发起对话补全（支持流式 onDelta 或一次性返回），完整记录上游诊断信息与账本。
   */
  async function chat({
    channel = 'direct',
    providerId = '',
    system = '',
    messages = [],
    temperature = null,
    maxTokens = null,
    stream = false,
    onDelta = null,
    correlationId = traceHub.newCorrelationId(channel),
    signal = null,
  }) {
    const gate = budgetLedger.checkGate(channel);
    if (gate.blocked) {
      const msg = `额度闸门拦截：${gate.reasons.join('；')}`;
      traceHub.record({
        correlationId,
        channel,
        stage: 'filtered',
        level: 'warn',
        summary: msg,
        meta: { reasons: gate.reasons },
      });
      const err = new Error(msg);
      err.code = 'BUDGET_BLOCKED';
      throw err;
    }

    const { provider, apiKey, llmCfg } = resolveProvider(providerId);
    const timeoutMs = Math.max(5000, Number(llmCfg.timeoutMs) || 90000);

    // 官方 Antigravity CLI (`agy`) 通道：不走 OpenAI HTTP，直接通过官方 CLI 执行
    if (isAgyCliProvider(provider)) {
      const startedAt = Date.now();
      traceHub.record({
        correlationId,
        channel,
        stage: 'llm_start',
        summary: `调用 ${provider.name} (${provider.model}) [agy-cli]`,
        meta: { providerId: provider.id, model: provider.model, transport: 'agy-cli', stream: Boolean(stream) },
      });
      try {
        const resAgy = await runAgyChat({
          provider,
          system,
          messages,
          timeoutMs,
          onDelta: stream ? onDelta : null,
          ...(spawnImpl ? { spawnImpl } : {}),
        });
        const content = resAgy.text || '';
        const promptTokens = Math.ceil((resAgy.inputChars || 0) * 0.65);
        const completionTokens = Math.ceil(content.length * 0.7);
        const costCNY = estimateCost(provider, promptTokens, completionTokens);
        const latencyMs = Date.now() - startedAt;
        budgetLedger.record({ channel, promptTokens, completionTokens, costCNY });
        traceHub.record({
          correlationId,
          channel,
          stage: 'llm_ok',
          summary: `agy CLI 回复完成（${content.length}字 · ${latencyMs}ms）`,
          meta: { providerId: provider.id, model: provider.model, transport: 'agy-cli', latencyMs, promptTokens, completionTokens },
        });
        return {
          text: content,
          model: provider.model,
          providerId: provider.id,
          providerName: provider.name,
          requestId: 'agy-cli',
          latencyMs,
          usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costCNY },
          correlationId,
        };
      } catch (error) {
        traceHub.record({
          correlationId,
          channel,
          stage: 'llm_error',
          level: 'error',
          summary: `agy CLI 失败：${redactSensitiveText(error?.message || String(error))}`,
          meta: { providerId: provider.id, model: provider.model, latencyMs: Date.now() - startedAt, ...(error?.diagnostics || {}) },
        });
        throw error;
      }
    }

    const base = String(provider.baseURL || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) {
      throw new Error(`模型通道 ${provider.name} 的 baseURL 无效`);
    }
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base);
    if (!apiKey && !isLocal) {
      throw new Error(`模型通道「${provider.name}」尚未配置 API Key（请在「模型与额度」中设置）`);
    }

    const fullMessages = [];
    if (system) fullMessages.push({ role: 'system', content: system });
    for (const m of messages) {
      if (!m || !m.role) continue;
      fullMessages.push({ role: m.role, content: m.content });
    }

    const payload = {
      model: provider.model,
      messages: fullMessages,
      temperature: temperature == null ? Number(llmCfg.temperature ?? 0.85) : Number(temperature),
      max_tokens: maxTokens == null ? Number(llmCfg.maxTokens ?? 1600) : Number(maxTokens),
      stream: Boolean(stream),
    };
    if (stream) payload.stream_options = { include_usage: true };

    const startedAt = Date.now();
    const inputChars = fullMessages.reduce((acc, m) => acc + String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).length, 0);
    traceHub.record({
      correlationId,
      channel,
      stage: 'llm_start',
      summary: `调用 ${provider.name} (${provider.model})`,
      meta: { providerId: provider.id, model: provider.model, inputChars, stream: Boolean(stream) },
    });

    const mergedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    let res;
    try {
      res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: mergedSignal,
      });
    } catch (error) {
      const msg = redactSensitiveText(error?.message || String(error));
      traceHub.record({
        correlationId,
        channel,
        stage: 'llm_error',
        level: 'error',
        summary: `网络/超时异常：${msg}`,
        meta: { providerId: provider.id, model: provider.model, latencyMs: Date.now() - startedAt },
      });
      throw new Error(`模型请求失败（网络/超时）：${msg}`);
    }

    if (!res.ok) {
      const rawBody = await res.text().catch(() => '');
      const diag = extractErrorDiagnostics(res.status, res.headers, rawBody);
      traceHub.record({
        correlationId,
        channel,
        stage: 'llm_error',
        level: 'error',
        summary: `上游 HTTP ${diag.httpStatus} (${diag.errorType || 'upstream_error'}${diag.requestId ? ` · req:${diag.requestId}` : ''})：${diag.errorMessage}`,
        meta: { providerId: provider.id, model: provider.model, ...diag, inputChars, latencyMs: Date.now() - startedAt },
      });
      const err = new Error(`模型请求失败 HTTP ${diag.httpStatus}${diag.requestId ? ` [req:${diag.requestId}]` : ''}：${diag.errorMessage}`);
      err.diagnostics = diag;
      throw err;
    }

    const responseReqId = res.headers?.get?.('x-request-id') || res.headers?.get?.('openai-request-id') || '';
    let content = '';
    let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

    if (stream && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const chunk = JSON.parse(data);
            const delta = chunk?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta) {
              content += delta;
              if (typeof onDelta === 'function') onDelta(delta);
            }
            if (chunk?.usage) usage = chunk.usage;
          } catch {}
        }
      }
    } else {
      const data = await res.json();
      content = String(data?.choices?.[0]?.message?.content ?? '');
      if (data?.usage) usage = data.usage;
    }

    const promptTokens = Number(usage.prompt_tokens || Math.ceil(inputChars * 0.65));
    const completionTokens = Number(usage.completion_tokens || Math.ceil(content.length * 0.7));
    const costCNY = estimateCost(provider, promptTokens, completionTokens);
    const latencyMs = Date.now() - startedAt;

    budgetLedger.record({ channel, promptTokens, completionTokens, costCNY });
    traceHub.record({
      correlationId,
      channel,
      stage: 'llm_ok',
      summary: `模型回复完成（${content.length}字 · ${latencyMs}ms · ¥${costCNY.toFixed(4)}）`,
      meta: {
        providerId: provider.id,
        model: provider.model,
        requestId: responseReqId,
        promptTokens,
        completionTokens,
        costCNY,
        latencyMs,
      },
    });

    return {
      text: content,
      model: provider.model,
      providerId: provider.id,
      providerName: provider.name,
      requestId: responseReqId,
      latencyMs,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costCNY },
      correlationId,
    };
  }

  /** 只读探测 /v1/models 或 agy models（不消耗生成 token，验证连通性与鉴权） */
  async function testProviderConnection(providerId = '') {
    const { provider, apiKey } = resolveProvider(providerId);
    if (isAgyCliProvider(provider)) {
      return probeAgyModels(provider, spawnImpl ? { spawnImpl } : {});
    }
    const base = String(provider.baseURL || '').replace(/\/+$/, '');
    const headers = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const startedAt = Date.now();
    try {
      const res = await fetchImpl(`${base}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        const diag = extractErrorDiagnostics(res.status, res.headers, raw);
        return { ok: false, latencyMs, ...diag };
      }
      const body = await res.json().catch(() => ({}));
      const models = Array.isArray(body?.data) ? body.data.map((m) => m.id).slice(0, 30) : [];
      const hasConfigured = models.includes(provider.model);
      return {
        ok: true,
        latencyMs,
        modelCount: Array.isArray(body?.data) ? body.data.length : 0,
        configuredModelFound: hasConfigured,
        sampleModels: models.slice(0, 12),
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        errorMessage: redactSensitiveText(error?.message || String(error)),
      };
    }
  }

  return { resolveProvider, chat, testProviderConnection };
}
