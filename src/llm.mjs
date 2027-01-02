/**
 * 直连 OpenAI 兼容 LLM 引擎（完全不依赖 DSH Harness）。
 *
 * 解决交接文档中提到的三大问题：
 *   1. 脱离 DSH：直接调用任何 OpenAI-compatible 端点（云端 DeepSeek/中转/OpenRouter 或本地 Ollama/vLLM）；
 *   2. 告别盲 400：捕获并脱敏记录完整 HTTP 状态码、x-request-id、cf-ray、上游错误 type/code/message；
 *   3. 单一真相源每日额度：直接读 config.budget + data/usage-YYYY-MM-DD.json，消除“双额度文件互相覆盖”。
 */
import { isTransientNetworkError, waitForRetry } from './network-retry.mjs';
export { isTransientNetworkError };
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { redactSensitiveText } from './trace.mjs';
import { AGY_AUTH_RE, probeAgyModels, runAgyChat } from './agy-cli.mjs';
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

export function createLlmEngine(configStore, traceHub, budgetLedger, { fetchImpl = globalThis.fetch, spawnImpl = null, sharedAgyAuthState = null } = {}) {
  const cooldownUntil = new Map(); // id or familyKey -> expiry timestamp (ms)
  const invalidModelUntil = new Map(); // id -> expiry timestamp (ms)
  const agyAuthState = sharedAgyAuthState || { blockedUntil: 0 };
  const COOLDOWN_MS = 3 * 60 * 1000;
  const INVALID_MODEL_COOLDOWN_MS = 6 * 60 * 60 * 1000;
  const AGY_AUTH_COOLDOWN_MS = 30 * 60 * 1000;

  function isAgyAuthError(err) {
    return Boolean(err && (err.code === 'AGY_AUTH_REQUIRED' || AGY_AUTH_RE.test(String(err.message || err))));
  }

  function resolveProvider(providerId = '', role = 'chat') {
    const cfg = configStore.load();
    const resolved = resolveRoleTarget(configStore, role, { overrideProviderId: providerId });
    return { provider: resolved.provider, apiKey: resolved.apiKey, mode: resolved.mode, llmCfg: cfg.llm || {} };
  }

  function modelFamilyKey(provider) {
    const m = String(provider?.model || '').toLowerCase();
    if (!isAgyCliProvider(provider)) return `ext:${provider?.id || m}`;
    if (/^gemini-(?:4-|helium-)/.test(m)) return 'agy:gemini-4';
    if (/^claude-/.test(m)) return 'agy:claude';
    return `agy:${m}`;
  }

  function isRetryableFallbackError(err) {
    if (!err || err.code === 'BUDGET_BLOCKED') return false;
    if (isAgyAuthError(err) || isTransientNetworkError(err)) return true;
    if (err.diagnostics?.httpStatus === 429) return true;
    const msg = String(err.message || err);
    return /429|RESOURCE_EXHAUSTED|quota\s*reached|rate[\s_-]*limit|Too Many Requests|invalid model selection|FAILED_PRECONDITION|User location is not supported|响应超时|timeout|ETIMEDOUT|aborted|fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(msg);
  }

  const memoryNetCircuit = new Map(); // key: `${baseURL}|${model}` -> { fails, until }
  function memoryNetKey(provider) {
    return `${String(provider?.baseURL || '').trim()}|${String(provider?.model || '').trim()}`;
  }
  function isMemoryNetInCooldown(provider, role, now = Date.now()) {
    if (role !== 'memory_llm' || isAgyCliProvider(provider)) return false;
    const rec = memoryNetCircuit.get(memoryNetKey(provider));
    return Boolean(rec && now < rec.until);
  }
  function recordMemoryNetResult(provider, role, ok, err = null) {
    if (role !== 'memory_llm' || isAgyCliProvider(provider)) return;
    const key = memoryNetKey(provider);
    if (ok) {
      memoryNetCircuit.delete(key);
      return;
    }
    if (!isTransientNetworkError(err) && !/响应超时|timeout|ETIMEDOUT/i.test(String(err?.message || ''))) return;
    const prev = memoryNetCircuit.get(key) || { fails: 0, until: 0 };
    const fails = prev.fails + 1;
    const cdMin = fails >= 4 ? 60 : (fails === 3 ? 30 : (fails >= 2 ? 10 : 0));
    memoryNetCircuit.set(key, { fails, until: cdMin > 0 ? Date.now() + cdMin * 60_000 : 0 });
  }

  function isInCooldown(provider, now = Date.now()) {
    if (isAgyCliProvider(provider) && now < (agyAuthState.blockedUntil || 0)) return true;
    const pExp = cooldownUntil.get(provider?.id) || 0;
    const fExp = cooldownUntil.get(modelFamilyKey(provider)) || 0;
    return now < pExp || now < fExp;
  }

  function parseQuotaResetCooldownMs(msg) {
    const raw = String(msg || '');
    const resetMatch = raw.match(/Resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
    if (resetMatch && (resetMatch[1] || resetMatch[2] || resetMatch[3])) {
      const totalSec = (Number(resetMatch[1] || 0) * 3600) + (Number(resetMatch[2] || 0) * 60) + Number(resetMatch[3] || 0);
      if (totalSec > 0) return Math.min(12 * 3600_000, Math.max(COOLDOWN_MS, totalSec * 1000));
    }
    const retryAfter = raw.match(/retry[- ]?after[:\s]+(\d+)\s*(?:s|sec|seconds)?/i);
    if (retryAfter && Number(retryAfter[1]) > 0) {
      return Math.min(12 * 3600_000, Math.max(COOLDOWN_MS, Number(retryAfter[1]) * 1000));
    }
    return 0;
  }

  function markCooldown(provider, err) {
    const msg = String(err?.message || '');
    if (isAgyAuthError(err)) {
      agyAuthState.blockedUntil = Date.now() + AGY_AUTH_COOLDOWN_MS;
      return;
    }
    if (/invalid model selection|is not recognized as a known model/i.test(msg)) {
      if (provider?.id) invalidModelUntil.set(provider.id, Date.now() + INVALID_MODEL_COOLDOWN_MS);
      return;
    }
    const isQuota = err?.diagnostics?.httpStatus === 429 || /429|RESOURCE_EXHAUSTED|quota\s*reached|rate[\s_-]*limit|Too Many Requests/i.test(msg);
    if (!isQuota) return; // 单次超时不拉黑整条通道或家族，仅本次请求切备选重试
    const cooldownMs = parseQuotaResetCooldownMs(msg) || COOLDOWN_MS;
    const until = Date.now() + cooldownMs;
    if (provider?.id) cooldownUntil.set(provider.id, until);
    if (/Individual quota reached|RESOURCE_EXHAUSTED|Resets?\s+in/i.test(msg)) {
      cooldownUntil.set(modelFamilyKey(provider), until);
    }
  }

  function buildFallbackCandidates(cfg, primary, role, now = Date.now(), textOnly = false) {
    const wantDeep = role === 'thinking' || role === 'evolution';
    const primaryFamily = modelFamilyKey(primary);
    const agyAuthBlocked = now < (agyAuthState.blockedUntil || 0);
    const all = (cfg.llm?.providers || [])
      .filter((p) => p && p.id !== primary.id && now >= (invalidModelUntil.get(p.id) || 0) && !(agyAuthBlocked && isAgyCliProvider(p)))
      .map((p) => {
        const isAgy = isAgyCliProvider(p);
        const key = isAgy ? '' : configStore.getSecret(`provider:${p.id}`, p.apiKeyEnv || '');
        if (!isAgy && !key && !(textOnly && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(p.baseURL))) return null; // 跳过未配置密钥的外部接口，避免无效报错
        const fam = modelFamilyKey(p);
        const m = String(p.model || '').toLowerCase();
        const tierMatch = wantDeep ? /(?:medium|high|xhigh)/.test(m) : /(?:low|medium)/.test(m);
        const score = (fam !== primaryFamily ? 20 : 0) + (!isInCooldown(p, now) ? 10 : 0) + (tierMatch ? 4 : 0) + (isAgy ? 2 : 1);
        return { provider: { ...p, protocol: normalizeProtocol(p.protocol || p.transport, p.baseURL) }, apiKey: key, score };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);
    return textOnly ? all.filter(t => !isAgyCliProvider(t.provider)) : all;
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
    textOnly = false,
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

    const primaryResolved = resolveProvider(providerId, role);
    const cfg = configStore.load();
    const { llmCfg } = primaryResolved;
    const now = Date.now();
    // Public ambient messages must never reach a tool-capable CLI, even on retry.
    const fallbacks = buildFallbackCandidates(cfg, primaryResolved.provider, role, now, textOnly);
    // 若未强制指定具体通道，且主通道正处于冷却期（429 或 memory_llm 连续网络熔断）、同时存在健康备选，优先直切备选省去空等
    const primaryCooled = isInCooldown(primaryResolved.provider, now) || isMemoryNetInCooldown(primaryResolved.provider, role, now);
    const healthyFallbacks = fallbacks.filter((f) => !isInCooldown(f.provider, now) && !isMemoryNetInCooldown(f.provider, role, now));
    const queue = textOnly ? (isAgyCliProvider(primaryResolved.provider) ? fallbacks : [primaryResolved, ...fallbacks])
      : (!providerId && primaryCooled && healthyFallbacks.length > 0)
      ? [...healthyFallbacks, primaryResolved]
      : [primaryResolved, ...fallbacks];

    const budgetMs = Math.max(1, Math.ceil(Number(primaryResolved.provider.timeoutMs ?? llmCfg.timeoutMs) || 90000));
    const timeout = AbortSignal.timeout(budgetMs);
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const limit = textOnly ? queue.length : Math.min(queue.length, 4);
    let networkFailed = false;
    let emitted = false;
    const trackDelta = stream && typeof onDelta === 'function'
      ? (d) => { if (d && !signal.aborted) { emitted = true; onDelta(d); } }
      : onDelta;

    let lastErr = null;
    for (let idx = 0; idx < limit && idx < queue.length; idx += 1) {
      signal.throwIfAborted();
      const target = queue[idx];
      if (isAgyCliProvider(target.provider) && Date.now() < (agyAuthState.blockedUntil || 0)) {
        const authErr = new Error('agy CLI 登录凭据已过期（冷却熔断中，已跳过启动防连续弹窗），请手动在终端执行一次 agy 登录后恢复');
        authErr.code = 'AGY_AUTH_REQUIRED';
        lastErr = authErr;
        continue;
      }
      const execute = () => executeSingleProvider({
        provider: target.provider, apiKey: target.apiKey, llmCfg, channel, role, system,
        messages, temperature, maxTokens, stream, onDelta: trackDelta, correlationId, signal,
      });
      try {
        let res;
        try {
          res = await execute();
        } catch (err) {
          signal.throwIfAborted();
          // CLI owns its own retry loop. Never replay a partially delivered stream.
          if (emitted || isAgyCliProvider(target.provider) || !isTransientNetworkError(err)) throw err;
          await waitForRetry(0, signal, 500);
          signal.throwIfAborted();
          res = await execute();
        }
        signal.throwIfAborted();
        recordMemoryNetResult(target.provider, role, true);
        return res;
      } catch (err) {
        signal.throwIfAborted();
        lastErr = err;
        recordMemoryNetResult(target.provider, role, false, err);
        markCooldown(target.provider, err);
        const authErr = isAgyAuthError(err);
        if (!emitted && isTransientNetworkError(err)) {
          networkFailed = true;
          // Rank before applying the three-fallback cap, preserving score order within each tier.
          const independent = ({ provider }) => !isAgyCliProvider(provider)
            && !isInCooldown(provider) && !isMemoryNetInCooldown(provider, role, Date.now())
            && (isAgyCliProvider(target.provider) || provider.baseURL !== target.provider.baseURL);
          const rest = queue.splice(idx + 1);
          queue.push(...rest.sort((a, b) => Number(independent(b)) - Number(independent(a))));
        }
        if (authErr) {
          const rest = queue.splice(idx + 1);
          queue.push(...rest.filter(q => !isAgyCliProvider(q.provider)));
        } else if (isInCooldown(target.provider)) {
          // 刚因 429/限额拉黑同家族通道时，立即跳过队列里同家族待试通道（如 claude-medium -> claude-low）
          const rest = queue.splice(idx + 1);
          const healthy = rest.filter(q => !isInCooldown(q.provider));
          queue.push(...(healthy.length ? healthy : rest));
        }
        const hasMore = idx + 1 < Math.min(limit, queue.length);
        if (textOnly && !emitted) continue;
        const canRetry = !emitted && hasMore && isRetryableFallbackError(err);
        if (!canRetry) throw err;
        const next = queue[idx + 1].provider;
        const errMsg = String(err?.message || '');
        const reasonTag = isTransientNetworkError(err) ? '网络瞬断' : authErr
          ? '需重新登录'
          : (/FAILED_PRECONDITION|User location is not supported/i.test(errMsg)
            ? '地区受限'
            : (/invalid model selection|is not recognized as a known model/i.test(errMsg)
              ? '模型不可用'
              : (/超时|timeout|ETIMEDOUT|aborted/i.test(errMsg) ? '超时' : '429/限额')));
        traceHub.record({
          correlationId,
          channel,
          stage: 'info',
          level: 'warn',
          summary: `通道 ${target.provider.model} 触发 ${reasonTag}，自动切换备选：${next.model}`,
          meta: { failedId: target.provider.id, nextId: next.id, reason: reasonTag },
        });
      }
    }
    if (textOnly && !emitted) return { text: '', localOnly: !networkFailed };
    throw lastErr;
  }

  async function executeSingleProvider({
    provider,
    apiKey,
    llmCfg,
    channel,
    role,
    system,
    messages,
    temperature,
    maxTokens,
    stream,
    onDelta,
    correlationId,
    signal,
  }) {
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
          signal, provider,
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
      throw new Error(`模型请求失败（网络/超时）：${msg}`, { cause: error });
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
