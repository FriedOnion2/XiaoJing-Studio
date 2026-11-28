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
import { callHttpAdapter, extractErrorDiagnostics, normalizeProtocol, probeHttpProviderModels, stripReasoningTags } from './api-adapters.mjs';
import { resolveRoleTarget } from './capability-router.mjs';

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
    const z = () => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 });
    const empty = {
      date: dateKey,
      total: z(),
      channels: { direct: z(), qq: z(), autonomous: z() },
      roles: {},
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
        roles: raw.roles && typeof raw.roles === 'object' ? raw.roles : {},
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

  function record({ channel = 'direct', role = '', promptTokens = 0, completionTokens = 0, costCNY = 0 }) {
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
    if (role) {
      if (!u.roles[role]) u.roles[role] = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costCNY: 0, calls: 0 };
      apply(u.roles[role]);
    }
    atomicWriteFile(usageFile(dateKey), `${JSON.stringify(u, null, 2)}\n`, { mode: 0o600 });
    return u;
  }

  return { readUsage, checkGate, record };
}

export function createLlmEngine(configStore, traceHub, budgetLedger, { fetchImpl = globalThis.fetch, spawnImpl = null } = {}) {
  function resolveProvider(providerId = '', role = 'chat') {
    const cfg = configStore.load();
    const resolved = resolveRoleTarget(configStore, role, { overrideProviderId: providerId });
    return { provider: resolved.provider, apiKey: resolved.apiKey, mode: resolved.mode, llmCfg: cfg.llm || {} };
  }

  function estimateCost(provider, promptTokens, completionTokens) {
    const inPrice = Number(provider?.inputPricePer1MCNY || 0);
    const outPrice = Number(provider?.outputPricePer1MCNY || 0);
    return (promptTokens / 1_000_000) * inPrice + (completionTokens / 1_000_000) * outPrice;
  }

  function createThinkStreamFilter(onDelta) {
    if (typeof onDelta !== 'function') return null;
    let buf = '';
    let inThink = false;
    return (delta) => {
      buf += String(delta || '');
      while (buf) {
        if (inThink) {
          const end = buf.search(/<\/think>/i);
          if (end < 0) { buf = buf.slice(-9); return; }
          buf = buf.slice(end + 8);
          inThink = false;
          continue;
        }
        const start = buf.search(/<think>/i);
        if (start >= 0) {
          if (start > 0) onDelta(buf.slice(0, start));
          buf = buf.slice(start + 7);
          inThink = true;
          continue;
        }
        const lt = buf.lastIndexOf('<');
        if (lt >= 0 && buf.length - lt < 8 && '<think>'.startsWith(buf.slice(lt).toLowerCase())) {
          if (lt > 0) onDelta(buf.slice(0, lt));
          buf = buf.slice(lt);
          return;
        }
        onDelta(buf);
        buf = '';
      }
    };
  }

  /**
   * 发起对话补全（支持多协议与流式 onDelta），完整记录上游诊断信息与账本。
   */
  async function chat({
    channel = 'direct',
    role = 'chat',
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

    const { provider, apiKey, llmCfg } = resolveProvider(providerId, role);
    const timeoutMs = Math.max(5000, Number(provider.timeoutMs ?? llmCfg.timeoutMs) || 90000);
    const protocol = normalizeProtocol(provider.protocol || provider.transport, provider.baseURL);

    // 官方 Antigravity CLI (`agy`) 通道：不走 HTTP，直接通过官方 CLI 执行
    if (isAgyCliProvider(provider)) {
      const startedAt = Date.now();
      traceHub.record({
        correlationId,
        channel,
        stage: 'llm_start',
        summary: `调用 ${provider.name} (${provider.model}) [agy-cli/${role}]`,
        meta: { providerId: provider.id, model: provider.model, role, transport: 'agy-cli', stream: Boolean(stream) },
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
        budgetLedger.record({ channel, role, promptTokens, completionTokens, costCNY });
        traceHub.record({
          correlationId,
          channel,
          stage: 'llm_ok',
          summary: `agy CLI 回复完成（${content.length}字 · ${latencyMs}ms）`,
          meta: { providerId: provider.id, model: provider.model, role, transport: 'agy-cli', latencyMs, promptTokens, completionTokens },
        });
        return {
          text: content,
          reasoning: '',
          model: provider.model,
          providerId: provider.id,
          providerName: provider.name,
          protocol: 'agy-cli',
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
          meta: { providerId: provider.id, model: provider.model, role, latencyMs: Date.now() - startedAt, ...(error?.diagnostics || {}) },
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
      throw new Error(`模型通道「${provider.name}」尚未配置 API Key（请导入或填写密钥）`);
    }

    const effTemp = temperature == null ? Number(provider.temperature ?? llmCfg.temperature ?? 0.85) : Number(temperature);
    const effMax = maxTokens == null ? Number(provider.maxTokens ?? llmCfg.maxTokens ?? 1600) : Number(maxTokens);
    const startedAt = Date.now();
    const inputChars = String(system || '').length + (messages || []).reduce((acc, m) => acc + String(typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content || '')).length, 0);
    traceHub.record({
      correlationId,
      channel,
      stage: 'llm_start',
      summary: `调用 ${provider.name} (${provider.model}) [${protocol}/${role}]`,
      meta: { providerId: provider.id, model: provider.model, role, protocol, inputChars, stream: Boolean(stream) },
    });

    const mergedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const safeDelta = stream && provider.stripThinkTags !== false ? createThinkStreamFilter(onDelta) : onDelta;

    let adapterOut;
    try {
      adapterOut = await callHttpAdapter({
        provider: { ...provider, protocol },
        apiKey,
        system,
        messages,
        temperature: effTemp,
        maxTokens: effMax,
        stream,
        onDelta: safeDelta,
        signal: mergedSignal,
        fetchImpl,
      });
    } catch (error) {
      if (error?.diagnostics) {
        const d = error.diagnostics;
        traceHub.record({
          correlationId,
          channel,
          stage: 'llm_error',
          level: 'error',
          summary: `上游 HTTP ${d.httpStatus} (${d.errorType || 'upstream_error'}${d.requestId ? ` · req:${d.requestId}` : ''})：${d.errorMessage}`,
          meta: { providerId: provider.id, model: provider.model, role, protocol, ...d, inputChars, latencyMs: Date.now() - startedAt },
        });
        throw error;
      }
      const msg = redactSensitiveText(error?.message || String(error));
      traceHub.record({
        correlationId,
        channel,
        stage: 'llm_error',
        level: 'error',
        summary: `网络/超时异常：${msg}`,
        meta: { providerId: provider.id, model: provider.model, role, protocol, latencyMs: Date.now() - startedAt },
      });
      throw new Error(`模型请求失败（网络/超时）：${msg}`);
    }

    const stripped = provider.stripThinkTags !== false ? stripReasoningTags(adapterOut.text) : { text: String(adapterOut.text || ''), reasoning: '' };
    const content = stripped.text;
    const reasoning = [adapterOut.reasoning, stripped.reasoning].filter(Boolean).join('\n\n').trim();
    const usage = adapterOut.usage || {};
    const promptTokens = Number(usage.prompt_tokens || Math.ceil(inputChars * 0.65));
    const completionTokens = Number(usage.completion_tokens || Math.ceil(content.length * 0.7));
    const costCNY = estimateCost(provider, promptTokens, completionTokens);
    const latencyMs = Date.now() - startedAt;

    budgetLedger.record({ channel, role, promptTokens, completionTokens, costCNY });
    traceHub.record({
      correlationId,
      channel,
      stage: 'llm_ok',
      summary: `模型回复完成（${content.length}字 · ${latencyMs}ms · ¥${costCNY.toFixed(4)}）`,
      meta: {
        providerId: provider.id,
        model: provider.model,
        role,
        protocol,
        requestId: adapterOut.requestId || '',
        hasReasoning: Boolean(reasoning),
        promptTokens,
        completionTokens,
        costCNY,
        latencyMs,
      },
    });

    return {
      text: content,
      reasoning,
      model: provider.model,
      providerId: provider.id,
      providerName: provider.name,
      protocol,
      requestId: adapterOut.requestId || '',
      latencyMs,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costCNY },
      correlationId,
    };
  }

  async function testTargetConnection(target) {
    const provider = target?.provider;
    const apiKey = target?.apiKey || '';
    if (!provider) return { ok: false, errorMessage: '未配置目标通道' };
    if (isAgyCliProvider(provider)) {
      return probeAgyModels(provider, spawnImpl ? { spawnImpl } : {});
    }
    return probeHttpProviderModels(provider, apiKey, { fetchImpl });
  }

  /** 只读探测 /models 或 agy models（不消耗生成 token，验证连通性与鉴权） */
  async function testProviderConnection(providerId = '') {
    return testTargetConnection(resolveProvider(providerId, 'chat'));
  }

  return { resolveProvider, chat, testTargetConnection, testProviderConnection };
}
