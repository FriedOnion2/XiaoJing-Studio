/**
 * 四大能力（识图 / 思考 / 迭代 / 记忆管理）外部 API 分开导入、脱敏导出与针对性连通探测。
 */
import { normalizeProtocol } from './api-adapters.mjs';
import { CAPABILITY_ROLES, resolveRoleTarget } from './capability-router.mjs';

const VALID_ROLES = new Set(CAPABILITY_ROLES);

function unquote(v) {
  const s = String(v ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1).trim();
  return s;
}

export function parseCapabilitySnippet(rawInput, role = '') {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return normalizeObj(rawInput, role);
  }
  const text = String(rawInput ?? '').trim();
  if (!text) throw new Error('导入内容不能为空');
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const obj = Array.isArray(parsed) ? parsed[0] : (Array.isArray(parsed?.providers) ? parsed.providers[0] : parsed);
      if (obj && typeof obj === 'object') return normalizeObj(obj, role);
    } catch {}
  }
  const kv = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const eq = line.indexOf('=');
    const col = line.indexOf(':');
    const sep = eq > 0 && (col < 0 || eq < col) ? eq : col;
    if (sep <= 0) continue;
    const k = line.slice(0, sep).replace(/^export\s+/i, '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const v = unquote(line.slice(sep + 1));
    if (v) kv[k] = v;
  }
  if (!Object.keys(kv).length) throw new Error('无法识别导入片段，请贴入 JSON 或 KEY=VALUE 格式');
  return normalizeObj(kv, role);
}

function pickField(obj, keys) {
  const lower = {};
  for (const [k, v] of Object.entries(obj || {})) {
    lower[String(k).toLowerCase().replace(/[^a-z0-9]/g, '')] = v;
  }
  for (const k of keys) {
    const val = lower[k.toLowerCase().replace(/[^a-z0-9]/g, '')];
    if (val !== undefined && val !== null && String(val).trim() !== '') return val;
  }
  return undefined;
}

function normalizeObj(obj, role) {
  const inner = (role && obj[role] && typeof obj[role] === 'object') ? obj[role] : obj;
  const baseURL = String(pickField(inner, ['baseURL', 'baseUrl', 'base_url', 'openaiBaseUrl', 'apiBase', 'endpoint', 'url']) || '').trim();
  const apiKey = String(pickField(inner, ['apiKey', 'api_key', 'openaiApiKey', 'geminiApiKey', 'anthropicApiKey', 'secretKey', 'key', 'token']) || '').trim();
  const model = String(pickField(inner, ['model', 'modelName', 'modelId']) || '').trim();
  const rawProto = String(pickField(inner, ['protocol', 'transport', 'type', 'providerType']) || '').trim();
  const protocol = role === 'memory_embed'
    ? (rawProto || 'openai-embed')
    : normalizeProtocol(rawProto, baseURL);
  const modeRaw = String(pickField(inner, ['mode']) || '').trim();
  const mode = modeRaw || (protocol === 'agy-cli' ? 'agy-cli' : (role === 'memory_embed' && !baseURL ? 'bge-local' : 'external'));
  const out = {
    mode,
    protocol,
    baseURL,
    model,
    apiKey,
    name: String(pickField(inner, ['name', 'label']) || '').trim(),
    reasoningEffort: String(pickField(inner, ['reasoningEffort', 'reasoning_effort']) || '').trim(),
    thinkingBudget: Number(pickField(inner, ['thinkingBudget', 'thinking_budget']) || 0) || undefined,
    dimensions: Number(pickField(inner, ['dimensions', 'dims']) || 0) || undefined,
    temperature: pickField(inner, ['temperature']) != null ? Number(pickField(inner, ['temperature'])) : undefined,
    maxTokens: pickField(inner, ['maxTokens', 'max_tokens']) != null ? Number(pickField(inner, ['maxTokens', 'max_tokens'])) : undefined,
    timeoutMs: pickField(inner, ['timeoutMs', 'timeout_ms']) != null ? Number(pickField(inner, ['timeoutMs', 'timeout_ms'])) : undefined,
  };
  if (mode === 'external' && !baseURL && protocol === 'gemini-native') out.baseURL = 'https://generativelanguage.googleapis.com/v1beta';
  if (mode === 'external' && !baseURL && protocol === 'anthropic') out.baseURL = 'https://api.anthropic.com/v1';
  if (mode === 'external' && (!out.baseURL || (!out.model && role !== 'memory_embed'))) {
    throw new Error('外部 API 导入至少需要提供 baseURL 和 model');
  }
  return out;
}

export function importCapabilityConfig(configStore, { role, rawText = '', payload = null } = {}) {
  if (!VALID_ROLES.has(role)) throw new Error(`不支持的能力槽位：${role}`);
  const parsed = parseCapabilitySnippet(payload || rawText, role);
  const cleanNums = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''));

  let patch = {};
  if (role === 'vision') {
    patch = { vision: { enabled: true, ...cleanNums({ mode: parsed.mode, protocol: parsed.protocol, baseURL: parsed.baseURL, model: parsed.model, maxTokens: parsed.maxTokens, timeoutMs: parsed.timeoutMs }) } };
  } else if (role === 'vision_fallback') {
    patch = { vision: cleanNums({ fallbackMode: parsed.mode, fallbackProtocol: parsed.protocol, fallbackBaseURL: parsed.baseURL, fallbackModel: parsed.model }) };
  } else if (role === 'thinking') {
    patch = { thinking: { enabled: true, ...cleanNums({ mode: parsed.mode, protocol: parsed.protocol, baseURL: parsed.baseURL, model: parsed.model, reasoningEffort: parsed.reasoningEffort, thinkingBudget: parsed.thinkingBudget, temperature: parsed.temperature, maxTokens: parsed.maxTokens, timeoutMs: parsed.timeoutMs }) } };
  } else if (role === 'evolution') {
    patch = { evolution: { enabled: true, ...cleanNums({ mode: parsed.mode, protocol: parsed.protocol, baseURL: parsed.baseURL, model: parsed.model, temperature: parsed.temperature, maxTokens: parsed.maxTokens, timeoutMs: parsed.timeoutMs }) } };
  } else if (role === 'evolution_skill') {
    patch = { evolution: { enabled: true, ...cleanNums({ skillMode: parsed.mode, skillProtocol: parsed.protocol, skillBaseURL: parsed.baseURL, skillModel: parsed.model }) } };
  } else if (role === 'memory_llm') {
    patch = { memory: { llm: cleanNums({ mode: parsed.mode, protocol: parsed.protocol, baseURL: parsed.baseURL, model: parsed.model, temperature: parsed.temperature, maxTokens: parsed.maxTokens, timeoutMs: parsed.timeoutMs }) } };
  } else if (role === 'memory_embed') {
    if (parsed.mode === 'keyword') {
      patch = { memory: { bgeEnabled: false, embedding: { mode: 'keyword', enabled: false } } };
    } else {
      patch = {
        memory: {
          bgeEnabled: parsed.mode === 'bge-local' ? true : undefined,
          embedding: { enabled: true, ...cleanNums({ mode: parsed.mode, protocol: parsed.protocol, baseURL: parsed.baseURL, model: parsed.model || 'BAAI/bge-m3', dimensions: parsed.dimensions, timeoutMs: parsed.timeoutMs }) },
        },
      };
    }
  }

  const nextCfg = configStore.save(patch);
  let secretRes = null;
  if (parsed.apiKey) {
    secretRes = configStore.setSecret(`role:${role}`, parsed.apiKey);
  }
  return { ok: true, role, imported: { ...parsed, apiKey: undefined }, secret: secretRes, config: nextCfg };
}

export function resetCapabilityConfig(configStore, role) {
  if (!VALID_ROLES.has(role)) throw new Error(`不支持的能力槽位：${role}`);
  const patches = {
    vision: { vision: { mode: 'agy-cli', baseURL: '', model: 'gemini-4-hydrogen-low' } },
    vision_fallback: { vision: { fallbackMode: 'agy-cli', fallbackBaseURL: '', fallbackModel: 'claude-sonnet-5-5-low' } },
    thinking: { thinking: { mode: 'inherit', baseURL: '', model: '', reasoningEffort: '', thinkingBudget: 0 } },
    evolution: { evolution: { mode: 'provider', providerId: 'antigravity-neon-high', model: 'gemini-4-neon-high', baseURL: '' } },
    evolution_skill: { evolution: { skillMode: 'provider', skillProviderId: 'antigravity-neon-medium', skillModel: 'gemini-4-neon-medium', skillBaseURL: '' } },
    memory_llm: { memory: { llm: { mode: 'inherit', baseURL: '', model: '' } } },
    memory_embed: { memory: { embedding: { mode: 'bge-local', baseURL: '', model: 'BAAI/bge-m3', dimensions: 0 } } },
  };
  configStore.setSecret(`role:${role}`, '');
  const config = configStore.save(patches[role]);
  return { ok: true, role, config };
}

export function exportCapabilityConfig(configStore, role) {
  if (!VALID_ROLES.has(role)) throw new Error(`不支持的能力槽位：${role}`);
  const target = resolveRoleTarget(configStore, role);
  const secrets = configStore.getMaskedSecretsSummary();
  const sec = secrets.roles?.[role] || { configured: false, masked: '' };
  const p = target.provider || target;
  return {
    role,
    mode: target.mode,
    protocol: p.protocol || 'openai-chat',
    baseURL: p.baseURL || '',
    model: p.model || '',
    ...(p.dimensions ? { dimensions: p.dimensions } : {}),
    ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
    hasApiKey: Boolean(sec.configured || target.apiKey),
    maskedKey: sec.masked || '',
    apiKey: '',
  };
}

// 1x1 透明 PNG（68 字节），用于真实验证识图 API 是否接受图片输入
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export async function testCapabilityConnection({
  configStore, llmEngine, visionEngine = null, memoryEngine = null, role = 'thinking', livePing = false,
}) {
  if (!VALID_ROLES.has(role)) throw new Error(`不支持的能力槽位：${role}`);

  if (role === 'memory_embed') {
    const info = await memoryEngine.probeBge({ force: true });
    if (info.mode === 'keyword') {
      const st = memoryEngine.stats();
      return {
        ok: true,
        role,
        mode: 'keyword',
        keywordOnly: true,
        model: 'keyword-actr',
        dimensions: 0,
        dbVectors: st.vectors || 0,
        message: info.message || '关键词检索模式（已就绪 · 可选接云端 Embedding 开启语义召回）',
        errorMessage: '',
      };
    }
    if (!info.ok) return { ok: false, role, ...info };
    const vecRes = await memoryEngine.embedText('小鲸连通测试');
    const st = memoryEngine.stats();
    return {
      ok: Boolean(vecRes?.vector?.length),
      role,
      mode: info.mode,
      model: vecRes?.model || info.model,
      dimensions: vecRes?.vector?.length || 0,
      dbVectors: st.vectors || 0,
      errorMessage: vecRes?.vector?.length ? '' : '接口可达但未返回有效向量',
    };
  }

  if (role === 'vision' || role === 'vision_fallback') {
    const target = resolveRoleTarget(configStore, role);
    if (target.mode === 'agy-cli') {
      const probe = await llmEngine.testTargetConnection(target);
      return { role, mode: target.mode, model: target.provider.model, ...probe };
    }
    if (livePing && visionEngine) {
      const vis = await visionEngine.describeImages({
        dataUrls: [TINY_PNG_DATA_URL],
        prompt: '请只回复「OK」二字。',
        role,
      });
      return {
        ok: Boolean(vis?.ok),
        role,
        mode: target.mode,
        model: vis?.model || target.provider.model,
        sampleReply: vis?.description || '',
        errorMessage: vis?.error || vis?.reason || '',
      };
    }
    const probe = await llmEngine.testTargetConnection(target);
    return { role, mode: target.mode, model: target.provider.model, ...probe };
  }

  const target = resolveRoleTarget(configStore, role);
  const probe = await llmEngine.testTargetConnection(target);
  if (livePing && probe.ok !== false) {
    try {
      const res = await llmEngine.chat({
        channel: 'system',
        role,
        system: '你是连通性自检助手，只需回复 OK。',
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 32,
        temperature: 0,
        stream: false,
      });
      return {
        ...probe,
        ok: true,
        role,
        mode: target.mode,
        model: res.model,
        liveReply: res.text.slice(0, 60),
        hasReasoning: Boolean(res.reasoning),
      };
    } catch (err) {
      return { ok: false, role, mode: target.mode, model: target.provider.model, errorMessage: String(err?.message || err) };
    }
  }
  return { role, mode: target.mode, model: target.provider.model, ...probe };
}
