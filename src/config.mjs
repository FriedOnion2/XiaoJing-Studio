/**
 * 统一配置与脱敏凭据管理（单一真相源，消除 config.json 与独立额度文件互相覆盖的问题）。
 *
 * 目录布局：
 *   <dataDir>/config.json          运行配置（模型列表、人格预算、QQ/自主设置、统一每日额度）
 *   <dataDir>/secrets.local.json   本地密钥（mode 0600，绝不进入日志、备份或前端明文返回）
 *   <dataDir>/usage-YYYY-MM-DD.json 当日 token / 费用账本
 *   <dataDir>/_backups/            修改前自动快照
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBinary } from './agy-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return candidates[0] || '';
}

export function detectDefaultPaths() {
  const legacyHome = 'F:\\鱼';
  const home = process.env.XY_HOME || (fs.existsSync(legacyHome) ? legacyHome : path.join(APP_ROOT, 'workspace'));
  const coreDir = path.join(home, 'core');
  const legacyVaultDb = 'F:\\记忆库\\memory.db';
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const dshCandidates = [
    process.env.DSH_HOME,
    path.join(appData, 'dsh-desktop', 'harness'),
    path.join(os.homedir(), '.dsh'),
  ].filter(Boolean);

  let detectedDshContinuityDb = '';
  for (const base of dshCandidates) {
    const charsDir = path.join(base, 'surfcore', 'characters');
    const curFile = path.join(charsDir, 'current.json');
    try {
      if (fs.existsSync(curFile)) {
        const cur = JSON.parse(fs.readFileSync(curFile, 'utf8').replace(/^\uFEFF/, ''));
        if (cur?.id) {
          const candidate = path.join(charsDir, cur.id, 'memory', 'continuity.sqlite');
          if (fs.existsSync(candidate)) {
            detectedDshContinuityDb = candidate;
            break;
          }
        }
      }
    } catch {}
  }

  return {
    homeDir: home,
    coreDir,
    identityFile: path.join(coreDir, 'IDENTITY.md'),
    qunFile: path.join(coreDir, 'QUN.md'),
    loopFile: path.join(coreDir, 'LOOP.md'),
    skillsFile: path.join(coreDir, 'SKILLS.md'),
    knowledgeFile: path.join(coreDir, 'KNOWLEDGE.md'),
    selfDocFile: path.join(coreDir, '我是谁.md'),
    autonomousDir: path.join(home, 'autonomous'),
    vaultDb: process.env.XY_VAULT ? path.join(process.env.XY_VAULT, 'memory.db') : (fs.existsSync(legacyVaultDb) ? legacyVaultDb : ''),
    detectedDshContinuityDb,
  };
}

export function createDefaultConfig(dataDir, { hasAgy = resolveAgyBinary().found } = {}) {
  const detected = detectDefaultPaths();
  const localDb = path.join(dataDir, 'continuity.sqlite');
  return {
    version: 1,
    server: {
      host: '127.0.0.1',
      port: Number(process.env.XIAOJING_PORT) || 3210,
    },
    paths: {
      homeDir: detected.homeDir,
      coreDir: detected.coreDir,
      identityFile: detected.identityFile,
      qunFile: detected.qunFile,
      loopFile: detected.loopFile,
      knowledgeFile: detected.knowledgeFile,
      autonomousDir: detected.autonomousDir,
      // 默认优先共享本机现有 continuity.sqlite（与原通路共用同一份记忆库，SQLite WAL 并发安全）
      // 若本机未检测到现有库，再退回客户端自身 data/continuity.sqlite；仍可选一键克隆独立副本
      continuityDb: detected.detectedDshContinuityDb || localDb,
      localContinuityDb: localDb,
      dshSourceContinuityDb: detected.detectedDshContinuityDb,
      vaultDb: detected.vaultDb,
    },
    persona: {
      roleName: '小鲸',
      ownerTitle: '老爹',
      // 默认常驻核心核（约 3,500–5,600 字，避免静态规则过长稀释注意力；长篇话题/排错章节按当前对话关键词动态唤醒）
      pinnedHeadings: [
        '我绝对不能做的事',
        '我是谁',
        '模型更换不改变我是谁',
        '不表演人设',
        '说话方式：别把聊天说成报告',
        '语境优先、性别对称与反说教',
        '先当人，再当验收方',
        '别把自己管得太死',
        '他的指令优先于我的默认限制',
        '我可以主动跟他说话',
        '我不绑定任何模型',
      ],
      // 默认在日常聊天中跳过纯工程排错纪律章节（若对话明确提到排错/文档再按需动态唤醒）
      excludedHeadings: [
        '五、我踩过的坑',
        '六·七、改任何东西之前，先查文档',
      ],
      budgets: {
        directChatChars: 5600,
        qqPrivateChars: 4800,
        qqGroupChars: 3400,
        autonomousChars: 4800,
      },
      includeHumanStyleProtocol: true,
      includeQunSummaryInGroup: true,
      includeKnowledgeInChat: false,
    },
    memory: {
      enabled: true,
      forbiddenTopics: [],
      maxCharsPrivate: 3200,
      maxCharsGroup: 2000,
      semanticCoreChars: 750,
      recallLimit: 10,
      autoWriteChat: true,
      useStagingGate: true,
      stagingTtlHours: 48,
      vaultObservationsEnabled: true,
      bgeEnabled: true,
      bgeBaseUrl: 'http://127.0.0.1:8098',
      minVectorSimilarity: 0.58,
      archiveRecoverSimilarity: 0.68,
      graphPprEnabled: true,
      graphPprMaxExpand: 3,
      graphPprDamping: 0.65,
      graphPprMaxLocalNodes: 900,
      graphSynonymThreshold: 0.82,
      graphLlmUpgrade: false,
      autoDedupLowTrust: true,
      lowTrustDedupThreshold: 0.90,
      autoArchiveLowTrustDays: 60,
      autoArchiveMaxImportance: 55,
      vaultEntityBridgeEnabled: true,
      llm: {
        mode: 'inherit',
        providerId: '',
        protocol: 'openai-chat',
        baseURL: '',
        model: '',
        temperature: 0.2,
        maxTokens: 800,
        timeoutMs: 45000,
        autoConsolidateWithLlm: false,
      },
      embedding: {
        mode: 'bge-local',
        enabled: true,
        protocol: 'openai-embed',
        baseURL: '',
        model: 'BAAI/bge-m3',
        dimensions: 0,
        timeoutMs: 6000,
      },
    },
    llm: {
      activeProviderId: hasAgy ? 'antigravity-hydrogen-low' : 'default-openai',
      temperature: 0.85,
      maxTokens: 1600,
      timeoutMs: 90000,
      historyTurns: 16,
      providers: [
        {
          id: 'antigravity-hydrogen-low',
          name: 'Antigravity 官方 CLI (Gemini 4 Hydrogen Low)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-hydrogen-low',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-hydrogen-medium',
          name: 'Antigravity 官方 CLI (Gemini 4 Hydrogen Medium · 思考增强)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-hydrogen-medium',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-hydrogen-xhigh',
          name: 'Antigravity 官方 CLI (Gemini 4 Hydrogen XHigh · 自我升级专用)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-hydrogen-xhigh',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-neon-low',
          name: 'Antigravity 官方 CLI (Gemini 4 Neon Low)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-neon-low',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-neon-medium',
          name: 'Antigravity 官方 CLI (Gemini 4 Neon Medium · 保留备选)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-neon-medium',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-neon-high',
          name: 'Antigravity 官方 CLI (Gemini 4 Neon High)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'gemini-4-neon-high',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-claude-sonnet-low',
          name: 'Antigravity 官方 CLI (Claude Sonnet 5.5 Low · 备选容灾)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'claude-sonnet-5-5-low',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'antigravity-claude-sonnet-medium',
          name: 'Antigravity 官方 CLI (Claude Sonnet 5.5 Medium · 思考备选)',
          transport: 'agy-cli',
          baseURL: 'agy-cli://local',
          cliPath: '',
          model: 'claude-sonnet-5-5-medium',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
        {
          id: 'default-openai',
          name: '云端模型接口（DeepSeek / OpenAI 兼容 / 中转）',
          transport: 'openai',
          baseURL: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKeyEnv: 'XIAOJING_API_KEY',
          supportsVision: false,
          inputPricePer1MCNY: 2.0,
          outputPricePer1MCNY: 3.0,
        },
        {
          id: 'local-ollama',
          name: '本地 Ollama / vLLM（完全离线）',
          transport: 'openai',
          baseURL: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:14b',
          apiKeyEnv: '',
          supportsVision: false,
          inputPricePer1MCNY: 0,
          outputPricePer1MCNY: 0,
        },
      ],
    },
    budget: {
      // 单一真相源：不再有第二份 shadow token-budget.json 覆盖
      dailyMaxCNY: 20,
      dailyMaxTokens: 0, // 0 = 不限
      alertRatio: 0.8,
      perChannelCNY: {
        direct: 0,
        qq: 20,
        autonomous: 5,
      },
    },
    qq: {
      // 默认关闭：防止在现有 SurfCore bridge 仍运行时抢占/重复回复
      enabled: false,
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      snowlumaHomeDir: '',
      ownerQQ: '',
      proactiveVoiceEnabled: true,
      proactiveVoiceDailyLimit: 2,
      allowedGroups: [],
      allowedPrivates: [],
      groupRequireMention: true,
      groupAmbientJoinEnabled: false,
      groupAmbientMaxPerHour: 3,
      groupAmbientMinGapMinutes: 8,
      splitLongReplies: true,
      bubbleMode: 'legacy',
      maxSingleMessageChars: 450,
      protectedIds: [],
      protectedNames: [],
    },
    tts: {
      enabled: false,
      mode: hasAgy ? 'voxd' : 'browser',
      baseUrl: 'http://127.0.0.1:8765',
      apiKeyEnv: '',
      model: 'tts-1',
      voice: 'alloy',
      character: '',
      maxChars: 140,
      timeoutMs: 45000,
    },
    autonomous: {
      enabled: false,
      mode: 'balanced',
      intervalMinutes: 60,
      activeHoursStart: 0,
      activeHoursEnd: 0,
      softWeightDailyBudget: 15,
      useLlmOnWake: false,
      autoBrowseOnWake: true,
      autoBiliOnWake: true,
      pushBiliToBiliDm: true,
      pushToOwnerQQ: true,
      maxDailyQqPush: 5,
      minPushIntervalMinutes: 120,
      autoReflectDaily: true,
      reflectHourStart: 22,
      quietHoursStart: 1,
      quietHoursEnd: 7,
      biliDmPollMinutes: 3,
      morningBriefEnabled: true,
      morningBriefHour: 7,
      morningBriefMinute: 40,
    },
    ui: {
      stageEnabled: true,
    },
    explore: {
      enabled: true,
      chatWebSearchDefault: false,
      maxProactiveRounds: 12,
      maxDirectivesPerRound: 4,
      maxTotalLookups: 24,
      rssFeeds: [
        { name: '阮一峰科技爱好者周刊', url: 'https://www.ruanyifeng.com/blog/atom.xml' },
        { name: 'Hacker News 精选', url: 'https://hnrss.org/frontpage' },
      ],
    },
    thinking: {
      enabled: true,
      mode: hasAgy ? 'provider' : 'inherit',
      providerId: hasAgy ? 'antigravity-hydrogen-medium' : '',
      protocol: 'openai-chat',
      baseURL: '',
      model: '',
      reasoningEffort: '',
      thinkingBudget: 0,
      temperature: 0.6,
      maxTokens: 2400,
      timeoutMs: 120000,
      stripThinkTags: true,
      applyToAutonomous: true,
      applyToInterest: true,
      applyToProactiveSearch: false,
      applyToQq: false,
    },
    evolution: {
      enabled: true,
      autoEnableSafeSkills: true,
      mode: hasAgy ? 'provider' : 'inherit',
      providerId: hasAgy ? 'antigravity-neon-high' : '',
      protocol: 'openai-chat',
      baseURL: '',
      model: hasAgy ? 'gemini-4-neon-high' : '',
      skillProviderId: hasAgy ? 'antigravity-neon-medium' : '',
      skillModel: hasAgy ? 'gemini-4-neon-medium' : '',
      temperature: 0.25,
      maxTokens: 4096,
      timeoutMs: 120000,
    },
    vision: {
      enabled: true,
      mode: hasAgy ? 'agy-cli' : 'inherit',
      providerId: '',
      protocol: 'openai-chat',
      baseURL: '',
      model: hasAgy ? 'gemini-4-hydrogen-low' : '',
      fallbackMode: hasAgy ? 'agy-cli' : 'inherit',
      fallbackProviderId: '',
      fallbackProtocol: 'openai-chat',
      fallbackBaseURL: '',
      fallbackModel: hasAgy ? 'claude-sonnet-5-5-low' : '',
      maxTokens: 600,
      timeoutMs: 45000,
      enableInQq: true,
      enableInDirect: true,
      enableInBili: true,
      enableInBrowse: true,
    },
    desk: {
      rootDir: '',
    },
    mcp: {
      servers: [],
    },
  };
}

function preset(mode, intervalMinutes, minPushIntervalMinutes, maxDailyQqPush, maxSteps, hourly) {
  const free = mode === 'free';
  return {
    autonomous: { mode, intervalMinutes, minPushIntervalMinutes, maxDailyQqPush, maxSteps,
      useLlmOnWake: free, deskCreationAutoApproved: mode !== 'conservative',
      scriptAutoApproved: free, decoupleWakeFromPush: free },
    qq: { groupAmbientJoinEnabled: hourly > 0, groupAmbientMaxPerHour: hourly || 3, groupAmbientMinGapMinutes: 8 },
    explore: { enabled: true, chatWebSearchDefault: free },
  };
}

export const AUTONOMY_PRESETS = {
  conservative: preset('conservative', 90, 80, 10, 3, 0),
  balanced: preset('balanced', 60, 45, 18, 6, 1),
  free: preset('free', 35, 25, 30, 10, 3),
};

// Project only public controls. Old installations keep their existing wake/tool defaults.
export function resolveEffectiveAutonomy(cfg = {}) {
  const explicit = typeof cfg.autonomyLevel === 'string' && Object.hasOwn(AUTONOMY_PRESETS, cfg.autonomyLevel);
  const level = explicit ? cfg.autonomyLevel : 'conservative';
  const base = explicit ? AUTONOMY_PRESETS[level] : preset('balanced', 60, 120, 5, 6, 0);
  const result = { autonomyLevel: level, legacy: !explicit };
  for (const [section, values] of Object.entries(base)) {
    result[section] = {};
    for (const [key, fallback] of Object.entries(values)) {
      result[section][key] = cfg[section]?.[key] ?? fallback;
    }
  }
  if (!explicit) {
    result.autonomous.scriptAutoApproved = cfg.autonomous?.scriptAutoApproved ?? true;
    result.autonomous.maxSteps = cfg.autonomous?.maxSteps ?? AUTONOMY_PRESETS[result.autonomous.mode]?.autonomous?.maxSteps ?? 6;
  }
  return result;
}

export function maskSecret(secret) {
  const s = String(secret ?? '').trim();
  if (!s) return '';
  if (s.length <= 8) return '********';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function atomicWriteFile(filePath, content, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function createConfigStore({ dataDir = path.join(APP_ROOT, 'data') } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  const secretsFile = path.join(dataDir, 'secrets.local.json');
  const tokenFile = path.join(dataDir, 'console-token');
  const backupsDir = path.join(dataDir, '_backups');
  let firstBootCreated = !fs.existsSync(configFile);

  function ensureConsoleToken() {
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (/^[a-f0-9]{32,96}$/.test(existing)) return existing;
    } catch {}
    const next = crypto.randomBytes(24).toString('hex');
    atomicWriteFile(tokenFile, `${next}\n`, { mode: 0o600 });
    return next;
  }

  let lastLoadError = '';

  function load() {
    const defaults = createDefaultConfig(dataDir);
    if (!fs.existsSync(configFile)) {
      lastLoadError = '';
      atomicWriteFile(configFile, `${JSON.stringify(defaults, null, 2)}\n`, { mode: 0o600 });
      return defaults;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        lastLoadError = '配置文件格式错误（顶层必须是 JSON 对象，已保留原文件未覆盖）';
        return defaults;
      }
      lastLoadError = '';
      const baseline = typeof raw.autonomyLevel === 'string' && Object.hasOwn(AUTONOMY_PRESETS, raw.autonomyLevel)
        ? deepMerge(defaults, AUTONOMY_PRESETS[raw.autonomyLevel]) : defaults;
      return deepMerge(baseline, raw);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        lastLoadError = '';
        atomicWriteFile(configFile, `${JSON.stringify(defaults, null, 2)}\n`, { mode: 0o600 });
        return defaults;
      }
      // 保留损坏的原文件避免覆盖现场；仅返回内存兜底配置并记录可恢复错误
      lastLoadError = `配置文件读取或 JSON 解析失败（已保留原文件未覆盖）：${String(err?.message || err).slice(0, 160)}`;
      return defaults;
    }
  }

  function save(patch) {
    const current = load();
    if (lastLoadError) {
      throw new Error(lastLoadError);
    }
    const switching = typeof patch?.autonomyLevel === 'string' && Object.hasOwn(AUTONOMY_PRESETS, patch.autonomyLevel)
      && patch.autonomyLevel !== current.autonomyLevel;
    const next = deepMerge(switching ? deepMerge(current, AUTONOMY_PRESETS[patch.autonomyLevel]) : current, patch);
    backupFile(configFile, 'config');
    atomicWriteFile(configFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    return next;
  }

  function readSecrets(throwOnCorrupt = false) {
    if (!fs.existsSync(secretsFile)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(secretsFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        if (throwOnCorrupt) throw new Error('密钥文件顶层必须是 JSON 对象，已保留原文件未覆盖');
        return {};
      }
      return raw;
    } catch (err) {
      if (throwOnCorrupt) throw new Error(`密钥文件解析失败（已保留原文件未覆盖）：${String(err?.message || err).slice(0, 120)}`);
      return {};
    }
  }

  function setSecret(key, value) {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey || cleanKey.length > 120) throw new Error('无效的密钥键名');
    const all = readSecrets(true);
    const val = String(value ?? '').trim();
    if (!val) delete all[cleanKey];
    else all[cleanKey] = val;
    atomicWriteFile(secretsFile, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    return { key: cleanKey, configured: Boolean(val), masked: maskSecret(val) };
  }

  function getSecret(key, envFallback = '') {
    const all = readSecrets();
    if (all[key]) return String(all[key]);
    if (envFallback && process.env[envFallback]) return String(process.env[envFallback]);
    return '';
  }

  function getMaskedSecretsSummary(config = load()) {
    const all = readSecrets();
    const providers = {};
    for (const p of config.llm?.providers || []) {
      const localVal = all[`provider:${p.id}`] || '';
      const envVal = p.apiKeyEnv ? (process.env[p.apiKeyEnv] || '') : '';
      const active = localVal || envVal;
      providers[p.id] = {
        configured: Boolean(active),
        source: localVal ? 'local' : envVal ? `env:${p.apiKeyEnv}` : 'none',
        masked: maskSecret(active),
      };
    }
    const qqWs = all['qq:wsToken'] || '';
    const qqHttp = all['qq:httpToken'] || '';
    const ttsKey = all['tts:apiKey'] || '';
    const roles = {};
    for (const r of ['vision', 'vision_fallback', 'thinking', 'evolution', 'memory_llm', 'memory_embed']) {
      const val = all[`role:${r}`] || '';
      roles[r] = { configured: Boolean(val), source: val ? 'local' : 'none', masked: maskSecret(val) };
    }
    return {
      providers,
      roles,
      qq: {
        wsToken: { configured: Boolean(qqWs), masked: maskSecret(qqWs) },
        httpToken: { configured: Boolean(qqHttp), masked: maskSecret(qqHttp) },
      },
      tts: {
        apiKey: { configured: Boolean(ttsKey), masked: maskSecret(ttsKey) },
      },
    };
  }

  function backupFile(srcPath, category = 'misc') {
    if (!srcPath || !fs.existsSync(srcPath)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(backupsDir, category);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(srcPath);
    const dest = path.join(dir, `${stamp}-${base}`);
    fs.copyFileSync(srcPath, dest);
    return dest;
  }

  return {
    dataDir,
    configFile,
    secretsFile,
    backupsDir,
    consoleToken: ensureConsoleToken(),
    load,
    save,
    getSecret,
    setSecret,
    getMaskedSecretsSummary,
    backupFile,
    isFirstBootConfig: () => firstBootCreated,
    clearFirstBootFlag: () => { firstBootCreated = false; },
  };
}
