/**
 * 能力路由解析器：将 对话 / 识图 / 思考 / 迭代 / 记忆管理 解耦为独立可配置的 API 槽位，
 * 同时在未单独导入外部 API 时 100% 平滑兼容原有默认行为。
 */
import { normalizeProtocol } from './api-adapters.mjs';

export const CAPABILITY_ROLES = ['vision', 'vision_fallback', 'thinking', 'evolution', 'evolution_skill', 'memory_llm', 'memory_embed'];

function findProvider(cfg, id) {
  const list = cfg.llm?.providers || [];
  const hit = list.find((p) => p.id === id);
  if (hit) return hit;
  const raw = String(id || '').trim();
  if (raw.startsWith('agy:')) {
    const model = raw.slice(4).trim();
    if (model) {
      return {
        id: raw,
        name: `Antigravity 实时模型 (${model})`,
        transport: 'agy-cli',
        protocol: 'agy-cli',
        baseURL: 'agy-cli://local',
        cliPath: '',
        model,
        apiKeyEnv: '',
        supportsVision: /gemini|claude/i.test(model),
        inputPricePer1MCNY: 0,
        outputPricePer1MCNY: 0,
      };
    }
  }
  return null;
}

function buildExternalTarget({ id, name, slot, apiKey, defaultBase = '', defaultModel = '' }) {
  const baseURL = String(slot?.baseURL || defaultBase).trim();
  const protocol = normalizeProtocol(slot?.protocol || slot?.transport, baseURL);
  return {
    provider: {
      id,
      name: String(slot?.name || name || id),
      transport: protocol === 'agy-cli' ? 'agy-cli' : protocol,
      protocol,
      baseURL: protocol === 'agy-cli' ? 'agy-cli://local' : baseURL,
      cliPath: String(slot?.cliPath || ''),
      model: String(slot?.model || defaultModel).trim(),
      apiKeyEnv: String(slot?.apiKeyEnv || ''),
      supportsVision: Boolean(slot?.supportsVision ?? (id.includes('vision'))),
      reasoningEffort: String(slot?.reasoningEffort || ''),
      thinkingBudget: Number(slot?.thinkingBudget || 0),
      temperature: slot?.temperature != null ? Number(slot.temperature) : null,
      maxTokens: slot?.maxTokens != null ? Number(slot.maxTokens) : null,
      timeoutMs: slot?.timeoutMs != null ? Number(slot.timeoutMs) : null,
      stripThinkTags: slot?.stripThinkTags !== false,
      inputPricePer1MCNY: Number(slot?.inputPricePer1MCNY || 0),
      outputPricePer1MCNY: Number(slot?.outputPricePer1MCNY || 0),
    },
    apiKey: String(apiKey || ''),
  };
}

function resolveChatDefault(configStore, cfg, overrideProviderId = '') {
  const list = cfg.llm?.providers || [];
  const wanted = overrideProviderId || cfg.llm?.activeProviderId;
  const provider = findProvider(cfg, wanted) || list[0];
  if (!provider) throw new Error('尚未配置任何模型通道，请在「模型与额度」中添加');
  const apiKey = configStore.getSecret(`provider:${provider.id}`, provider.apiKeyEnv || '');
  return { provider: { ...provider, protocol: normalizeProtocol(provider.protocol || provider.transport, provider.baseURL) }, apiKey, mode: 'provider' };
}

export function resolveRoleTarget(configStore, role = 'chat', { overrideProviderId = '' } = {}) {
  const cfg = configStore.load();
  if (overrideProviderId) return resolveChatDefault(configStore, cfg, overrideProviderId);

  if (role === 'chat') return resolveChatDefault(configStore, cfg);

  if (role === 'thinking') {
    const t = cfg.thinking || {};
    if (t.mode === 'external' && t.baseURL && t.model) {
      const key = configStore.getSecret('role:thinking', t.apiKeyEnv || '');
      return { ...buildExternalTarget({ id: 'role:thinking', name: '思考专用外部 API', slot: t, apiKey: key }), mode: 'external' };
    }
    if (t.mode === 'provider' && t.providerId) {
      const p = findProvider(cfg, t.providerId);
      if (p) {
        const res = resolveChatDefault(configStore, cfg, p.id);
        return {
          provider: { ...res.provider, reasoningEffort: t.reasoningEffort || res.provider.reasoningEffort, thinkingBudget: t.thinkingBudget || res.provider.thinkingBudget },
          apiKey: res.apiKey,
          mode: 'provider',
        };
      }
    }
    return { ...resolveChatDefault(configStore, cfg), mode: 'inherit' };
  }

  if (role === 'evolution' || role === 'evolution_skill') {
    const evo = cfg.evolution || {};
    const wantSkill = role === 'evolution_skill';
    const slotMode = wantSkill
      ? (evo.skillMode || (evo.skillBaseURL && evo.skillModel ? 'external' : ((evo.skillProviderId || evo.skillModel) ? 'provider' : (evo.mode || 'provider'))))
      : (evo.mode || 'provider');
    if (slotMode === 'inherit') {
      return { ...resolveChatDefault(configStore, cfg), mode: 'inherit' };
    }
    if (slotMode === 'external') {
      const slot = wantSkill
        ? { baseURL: evo.skillBaseURL, protocol: evo.skillProtocol, model: evo.skillModel, apiKeyEnv: evo.skillApiKeyEnv, temperature: evo.temperature, maxTokens: evo.maxTokens, timeoutMs: evo.timeoutMs }
        : evo;
      if (slot.baseURL && slot.model) {
        const key = configStore.getSecret(wantSkill ? 'role:evolution_skill' : 'role:evolution', slot.apiKeyEnv || '');
        return { ...buildExternalTarget({ id: `role:${role}`, name: wantSkill ? '写技能专用外部 API' : '迭代专用外部 API', slot, apiKey: key }), mode: 'external' };
      }
    }
    const providers = cfg.llm?.providers || [];
    const slotModel = String((wantSkill ? (evo.skillModel || evo.model) : evo.model) || '').trim();
    const slotPid = wantSkill ? (evo.skillProviderId || evo.providerId) : evo.providerId;
    const byId = slotPid ? findProvider(cfg, slotPid) : null;
    const byModel = slotModel ? providers.find((p) => p.model === slotModel) : null;
    const chosen = byId || byModel;
    if (chosen) {
      const key = configStore.getSecret(`provider:${chosen.id}`, chosen.apiKeyEnv || '');
      return {
        provider: {
          ...chosen,
          ...(slotModel ? { model: slotModel } : {}),
          protocol: normalizeProtocol(chosen.protocol || chosen.transport, chosen.baseURL),
          ...(evo.temperature != null ? { temperature: Number(evo.temperature) } : {}),
          ...(evo.maxTokens != null ? { maxTokens: Number(evo.maxTokens) } : {}),
          ...(evo.timeoutMs != null ? { timeoutMs: Number(evo.timeoutMs) } : {}),
        },
        apiKey: key,
        mode: 'provider',
      };
    }
    return { ...resolveChatDefault(configStore, cfg), mode: 'inherit' };
  }

  if (role === 'memory_llm') {
    const ml = cfg.memory?.llm || {};
    if (ml.mode === 'external' && ml.baseURL && ml.model) {
      const key = configStore.getSecret('role:memory_llm', ml.apiKeyEnv || '');
      return { ...buildExternalTarget({ id: 'role:memory_llm', name: '记忆整理专用外部 API', slot: ml, apiKey: key }), mode: 'external' };
    }
    if (ml.mode === 'provider' && ml.providerId) {
      return { ...resolveChatDefault(configStore, cfg, ml.providerId), mode: 'provider' };
    }
    return { ...resolveChatDefault(configStore, cfg), mode: 'inherit' };
  }

  if (role === 'vision' || role === 'vision_fallback') {
    const v = cfg.vision || {};
    const isFb = role === 'vision_fallback';
    const mode = isFb ? (v.fallbackMode || 'agy-cli') : (v.mode || 'agy-cli');
    if (mode === 'inherit') {
      return { ...resolveChatDefault(configStore, cfg), mode: 'inherit' };
    }
    if (mode === 'external') {
      const slot = isFb ? { baseURL: v.fallbackBaseURL, protocol: v.fallbackProtocol, model: v.fallbackModel, apiKeyEnv: v.fallbackApiKeyEnv, timeoutMs: v.timeoutMs, maxTokens: v.maxTokens } : v;
      if (slot.baseURL && slot.model) {
        const key = configStore.getSecret(isFb ? 'role:vision_fallback' : 'role:vision', slot.apiKeyEnv || '');
        return { ...buildExternalTarget({ id: `role:${role}`, name: isFb ? '备用识图外部 API' : '识图专用外部 API', slot, apiKey: key }), mode: 'external' };
      }
    }
    if (mode === 'provider') {
      const pid = isFb ? v.fallbackProviderId : v.providerId;
      const p = pid ? findProvider(cfg, pid) : null;
      if (p) return { ...resolveChatDefault(configStore, cfg, p.id), mode: 'provider' };
    }
    const agyModel = isFb ? String(v.fallbackModel || 'claude-sonnet-5-5-low').trim() : String(v.model || 'gemini-4-hydrogen-low').trim();
    return {
      mode: 'agy-cli',
      provider: { id: `agy:${agyModel}`, name: `Antigravity Vision (${agyModel})`, transport: 'agy-cli', protocol: 'agy-cli', baseURL: 'agy-cli://local', model: agyModel, supportsVision: true },
      apiKey: '',
    };
  }

  if (role === 'memory_embed') {
    const emb = cfg.memory?.embedding || {};
    if (emb.mode === 'keyword') {
      return {
        mode: 'keyword',
        enabled: false,
        baseURL: String(emb.baseURL || '').trim(),
        model: String(emb.model || '').trim(),
        dimensions: Number(emb.dimensions || 0),
        timeoutMs: 3500,
        apiKey: '',
      };
    }
    if (emb.mode === 'external' && emb.baseURL) {
      return {
        mode: 'external',
        enabled: cfg.memory?.enabled !== false && emb.enabled !== false,
        baseURL: String(emb.baseURL).trim(),
        model: String(emb.model || 'BAAI/bge-m3').trim(),
        dimensions: Number(emb.dimensions || 0),
        timeoutMs: Math.max(2000, Number(emb.timeoutMs || 6000)),
        apiKey: configStore.getSecret('role:memory_embed', emb.apiKeyEnv || ''),
      };
    }
    return {
      mode: 'bge-local',
      enabled: cfg.memory?.bgeEnabled !== false,
      baseURL: String(cfg.memory?.bgeBaseUrl || 'http://127.0.0.1:8098').trim(),
      model: String(emb.model || ''),
      dimensions: 0,
      timeoutMs: 3500,
      apiKey: '',
    };
  }

  return resolveChatDefault(configStore, cfg);
}
