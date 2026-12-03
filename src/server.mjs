/**
 * 小鲸独立运行与调校客户端 · 本地 HTTP 控制服务（严格仅监听 127.0.0.1，零外部依赖）。
 *
 * 安全设计：
 *   1. 严格绑定 127.0.0.1 回环接口，校验 Origin 防止跨站 CSRF/DNS Rebinding；
 *   2. 所有 /api/* 写操作与敏感读接口校验本机随机令牌 `x-xj-token`；
 *   3. 绝不向前端或日志输出任何 API Key / OneBot Token 明文；
 *   4. 所有对话历史按独立客户端 session 保存在 data/direct-chat.json，不干扰 DSH。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ROOT, atomicWriteFile, createConfigStore } from './config.mjs';
import { createTraceHub } from './trace.mjs';
import { createPersonaEngine } from './persona.mjs';
import { createMemoryVaultBridge } from './memory-vault.mjs';
import { createMemoryLifecycle } from './memory-lifecycle.mjs';
import { createMemoryEngine } from './memory.mjs';
import { createBudgetLedger, createLlmEngine, isAgyCliProvider } from './llm.mjs';
import { AGY_INSTALL_CMD, resolveAgyBinary } from './agy-cli.mjs';
import { createQqOneBotService, probeTcpPort } from './qq-onebot.mjs';
import { createAutonomousLoop } from './autonomous.mjs';
import { createTtsClient } from './tts.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { createWebExplorer } from './web-explore.mjs';
import { createBiliExplorer } from './bili-explore.mjs';
import { createExploreCache } from './explore-cache.mjs';
import { createAuthorityExplorer } from './authority-sources.mjs';
import { createEgoExplorer } from './ego-explorer.mjs';
import { createInterestLoop } from './interest-loop.mjs';
import { gatherAutoOnlineContext } from './auto-grounding.mjs';
import { runChatWithProactiveSearch } from './proactive-search.mjs';
import { createSelfSkillsStore } from './self-skills.mjs';
import { createSelfEvolutionEngine } from './self-evolution.mjs';
import { createHumanVerifyService } from './human-verify.mjs';
import { createVisionEngine } from './vision.mjs';
import { createImageSourceFinder, hasImageSourceIntent } from './image-source.mjs';
import { exportCapabilityConfig, importCapabilityConfig, resetCapabilityConfig, testCapabilityConnection } from './capability-import.mjs';
import { importMemoriesIncremental } from './memory-import.mjs';
import { CAPABILITY_ROLES, resolveRoleTarget } from './capability-router.mjs';
import { createMcpClient } from './mcp-client.mjs';
import { bootstrapWorkspace, getOnboardingStatus } from './onboarding.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(APP_ROOT, 'ui');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};
const STATIC_UI_FILES = new Set([
  '/', '/index.html', '/styles.css', '/app.js', '/capabilities.js', '/evolution.js', '/verify.js',
  '/xiaojing.png', '/xiaojing.ico', '/favicon.ico',
  '/character/idle-loop.mp4',
]);

function isLoopbackOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function createXiaoJingApp({
  dataDir = path.join(APP_ROOT, 'data'),
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  spawnImpl = null,
  lookupImpl = undefined,
  renderImpl = undefined,
} = {}) {
  const configStore = createConfigStore({ dataDir });
  const traceHub = createTraceHub({ dataDir });
  const personaEngine = createPersonaEngine(configStore);
  const memoryEngine = createMemoryEngine(configStore, { fetchImpl });
  const budgetLedger = createBudgetLedger(configStore);
  const llmEngine = createLlmEngine(configStore, traceHub, budgetLedger, { fetchImpl, spawnImpl });
  const memoryVault = createMemoryVaultBridge(configStore);
  const memoryLifecycle = createMemoryLifecycle({ configStore, memoryEngine, llmEngine, traceHub });
  const webExplorer = createWebExplorer(configStore, traceHub, {
    fetchImpl,
    ...(lookupImpl ? { lookupImpl } : {}),
    ...(renderImpl ? { renderImpl } : {}),
  });
  const biliExplorer = createBiliExplorer(traceHub, { fetchImpl });
  const visionEngine = createVisionEngine({
    configStore,
    traceHub,
    budgetLedger,
    fetchImpl,
    ...(spawnImpl ? { spawnImpl } : {}),
    ...(lookupImpl ? { lookupImpl } : {}),
  });
  const selfSkills = createSelfSkillsStore({ dataDir, traceHub });
  const ttsClient = createTtsClient(configStore, { fetchImpl });
  const exploreCache = createExploreCache(dataDir);
  const authorityExplorer = createAuthorityExplorer(traceHub, { fetchImpl });
  const humanVerify = createHumanVerifyService({
    configStore,
    traceHub,
    webExplorer,
    memoryEngine,
    exploreCache,
    ...(spawnImpl ? { spawnImpl } : {}),
    ...(lookupImpl ? { lookupImpl } : {}),
  });
  const egoExplorer = createEgoExplorer({
    exploreCache,
    llmEngine,
    visionEngine,
    configStore,
    traceHub,
    humanVerify,
    ...(spawnImpl ? { spawnImpl } : {}),
    fetchImpl,
    ...(lookupImpl ? { lookupImpl } : {}),
  });
  const interestLoop = createInterestLoop({
    configStore,
    webExplorer,
    authorityExplorer,
    egoExplorer,
    exploreCache,
    memoryEngine,
    llmEngine,
    visionEngine,
    traceHub,
  });
  const imageSourceFinder = createImageSourceFinder({ traceHub });
  const mcpClient = createMcpClient({ configStore, traceHub, fetchImpl, ...(spawnImpl ? { spawnImpl } : {}) });
  const qqService = createQqOneBotService({
    configStore, personaEngine, memoryEngine, memoryLifecycle, memoryVault, llmEngine, traceHub,
    webExplorer, biliExplorer, egoExplorer, visionEngine, imageSourceFinder, mcpClient, selfSkills, interestLoop, humanVerify, fetchImpl, WebSocketImpl,
  });
  const selfEvolution = createSelfEvolutionEngine({
    appRoot: APP_ROOT,
    dataDir,
    configStore,
    personaEngine,
    memoryEngine,
    memoryLifecycle,
    llmEngine,
    interestLoop,
    selfSkills,
    traceHub,
  });
  const autonomousLoop = createAutonomousLoop({
    configStore, personaEngine, memoryEngine, memoryLifecycle, memoryVault, llmEngine, interestLoop, biliExplorer, visionEngine, qqService, selfEvolution, selfSkills, humanVerify, traceHub,
  });

  const chatHistoryFile = path.join(dataDir, 'direct-chat-history.json');
  let directHistoryEpoch = 0;
  let lastDirectImages = { urls: [], at: 0 };
  let probeCache = { at: 0, data: null, pending: null };

  function readDirectHistory() {
    try {
      const arr = JSON.parse(fs.readFileSync(chatHistoryFile, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function saveDirectHistory(messages) {
    atomicWriteFile(chatHistoryFile, `${JSON.stringify(messages.slice(-120), null, 2)}\n`, { mode: 0o600 });
  }

  function isAuthorized(req, urlObj) {
    if (!isLoopbackOrigin(req.headers.origin)) return false;
    const rawToken = req.headers['x-xj-token'] ?? urlObj.searchParams.get('token') ?? '';
    const token = Array.isArray(rawToken) ? String(rawToken[0] || '') : String(rawToken);
    if (!token) return false;
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(String(configStore.consoleToken || ''), 'utf8');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async function getCachedRuntimeProbes() {
    const now = Date.now();
    if (probeCache.data && (now - probeCache.at) < 8000) return probeCache.data;
    if (probeCache.pending) return probeCache.pending;
    probeCache.pending = Promise.all([
      memoryEngine.probeBge().catch(() => ({ ok: false })),
      ttsClient.probe().catch(() => ({ ok: false })),
      probeTcpPort(43129).catch(() => false),
      probeTcpPort(3100).catch(() => false),
    ]).then(([bge, tts, dshPort43129, surfcorePort3100]) => {
      const data = { bge, tts, dshPort43129, surfcorePort3100 };
      probeCache = { at: Date.now(), data, pending: null };
      return data;
    }).catch((err) => {
      probeCache.pending = null;
      throw err;
    });
    return probeCache.pending;
  }

  async function buildIndependenceStatus() {
    const cfg = configStore.load();
    const mem = memoryEngine.stats();
    const { bge, tts, dshPort43129, surfcorePort3100 } = await getCachedRuntimeProbes();
    const secrets = configStore.getMaskedSecretsSummary(cfg);
    const activeProvider = (cfg.llm?.providers || []).find((p) => p.id === cfg.llm?.activeProviderId) || cfg.llm?.providers?.[0];
    const isAgy = Boolean(activeProvider && isAgyCliProvider(activeProvider));
    const agyInfo = isAgy ? resolveAgyBinary(activeProvider.cliPath || '') : null;
    const providerKeyReady = activeProvider
      ? (isAgy
        ? Boolean(agyInfo?.found)
        : (secrets.providers[activeProvider.id]?.configured || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(activeProvider.baseURL || '')))
      : false;

    const dbIsShared = Boolean(
      cfg.paths?.dshSourceContinuityDb
      && mem.path
      && path.resolve(mem.path) === path.resolve(cfg.paths.dshSourceContinuityDb),
    );
    const items = [
      {
        key: 'runtime',
        title: '运行底座（脱离 DSH 进程）',
        independent: true,
        detail: `Node ${process.version} 独立运行，无第三方 npm 或 DSH 插件依赖`,
      },
      {
        key: 'identity',
        title: '核心人格真相源（与原通路共享）',
        independent: fs.existsSync(cfg.paths?.identityFile || ''),
        detail: cfg.paths?.identityFile || '未配置',
      },
      {
        key: 'llm',
        title: '直连推理通道（绕开 DSH Harness）',
        independent: providerKeyReady,
        detail: activeProvider
          ? isAgy
            ? `${activeProvider.name} · ${activeProvider.model}${providerKeyReady ? `（已就绪 · ${agyInfo.bin}）` : `（待安装 agy CLI：${AGY_INSTALL_CMD}）`}`
            : `${activeProvider.name} · ${activeProvider.model}${providerKeyReady ? '（已就绪）' : '（待填 API Key）'}`
          : '未配置模型通道',
      },
      {
        key: 'memory',
        title: '共享连续性记忆库 (SQLite WAL)',
        independent: mem.exists && mem.integrity === 'ok',
        detail: mem.exists
          ? `${dbIsShared ? '与原通路共享同一份记忆库（WAL 并发安全）' : '使用独立副本库'} · ${mem.events} 事件 / ${mem.active} 活动记忆`
          : '尚未初始化（自动共享现有库或首次写入时初始化）',
      },
      {
        key: 'bge',
        title: bge.mode === 'external' ? '外部向量 Embedding API' : '本机 BGE-M3 语义召回 (127.0.0.1:8098)',
        independent: bge.ok,
        detail: bge.ok ? `在线 · ${bge.model}` : '未在线（自动降级为本地词项检索，不影响运行）',
      },
      {
        key: 'tts',
        title: '本机语音合成 voxd (127.0.0.1:8765)',
        independent: tts.ok,
        detail: tts.ok ? '在线 · 可播放语音回复' : '未在线（文字对话不受影响）',
      },
      {
        key: 'dsh_coexist',
        title: '当前本机旧 DSH / SurfCore 状态',
        independent: !dshPort43129 && !surfcorePort3100,
        detail: `DSH(43129): ${dshPort43129 ? '运行中' : '未运行'} · SurfCore(3100): ${surfcorePort3100 ? '运行中' : '未运行'}`,
      },
    ];
    return {
      detachedScore: items.filter((i) => i.key !== 'dsh_coexist' && i.independent).length,
      totalCore: items.length - 1,
      items,
      dshPort43129,
      surfcorePort3100,
    };
  }

  async function handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, app: 'xiaojing-studio', port: Number(server.address()?.port || configStore.load().server?.port || 3210) });
      return;
    }

    // 静态前端资源（首页安全注入本机回环令牌，仅限 127.0.0.1）
    if (req.method === 'GET' && STATIC_UI_FILES.has(pathname)) {
      const rel = pathname === '/' ? 'index.html' : pathname === '/favicon.ico' ? 'xiaojing.ico' : pathname.slice(1);
      const file = path.join(UI_DIR, rel);
      if (!fs.existsSync(file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(file);
      if (ext === '.png' || ext === '.ico' || ext === '.mp4') {
        const buf = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': MIME_TYPES[ext], 'content-length': buf.length, 'cache-control': 'public, max-age=3600' });
        res.end(buf);
        return;
      }
      let body = fs.readFileSync(file, 'utf8');
      if (rel === 'index.html') {
        body = body.replaceAll('{{XJ_CONSOLE_TOKEN}}', configStore.consoleToken);
      }
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] || 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }

    // 其余全部是 /api/*，强制回环令牌鉴权
    if (!isAuthorized(req, urlObj)) {
      sendJson(res, 401, { ok: false, error: '未授权：缺少有效的本机令牌 x-xj-token' });
      return;
    }

    try {
      // ── 总览与独立性看板 ──
      if (req.method === 'GET' && pathname === '/api/overview') {
        const cfg = configStore.load();
        const persona = personaEngine.inspect('direct');
        const memory = memoryEngine.stats();
        const budget = budgetLedger.checkGate('direct');
        const qq = await qqService.status();
        const autonomous = autonomousLoop.status();
        const independence = await buildIndependenceStatus();
        sendJson(res, 200, {
          ok: true,
          config: cfg,
          secrets: configStore.getMaskedSecretsSummary(cfg),
          persona,
          memory,
          memoryLifecycle: memoryLifecycle.status(),
          memoryVault: memoryVault.stats(),
          budget,
          qq,
          autonomous,
          independence,
          onboarding: getOnboardingStatus(configStore),
          mcpServers: mcpClient.getServers({ includeDisabled: true }),
          explore: {
            hasEgoBrowser: webExplorer.hasEgoBrowser(),
            egoBrowserPath: webExplorer.egoBrowserPath(),
            hasHeadlessBrowser: webExplorer.hasHeadlessBrowser(),
            bili: biliExplorer.status(),
            cacheCount: exploreCache.listRecent(60).length,
            interestGraph: interestLoop.loadGraph(),
          },
          traceStats: traceHub.stats(),
        });
        return;
      }

      // ── 配置读写与密钥更新（脱敏） ──
      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const updated = configStore.save(body);
        if (body.autonomous && typeof body.autonomous === 'object') {
          if (updated.autonomous?.enabled) {
            autonomousLoop.stop();
            autonomousLoop.start();
          } else if (body.autonomous.enabled === false) {
            autonomousLoop.stop();
          }
        }
        traceHub.record({ channel: 'system', stage: 'info', summary: '运行配置已更新（自动备份并热生效）' });
        sendJson(res, 200, { ok: true, config: updated, secrets: configStore.getMaskedSecretsSummary(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/secrets') {
        const body = await readJsonBody(req);
        const result = configStore.setSecret(body.key, body.value);
        traceHub.record({ channel: 'system', stage: 'info', summary: `凭据已更新：${result.key}（${result.configured ? result.masked : '已清除'}）` });
        sendJson(res, 200, { ok: true, result, secrets: configStore.getMaskedSecretsSummary() });
        return;
      }

      // ── 人格检视 / 提示词预览 / 安全编辑 / 核心审计 ──
      if (req.method === 'GET' && pathname === '/api/persona/inspect') {
        const channel = urlObj.searchParams.get('channel') || 'direct';
        const sampleQuery = urlObj.searchParams.get('query') || '';
        const info = personaEngine.inspect(channel);
        const memPreview = sampleQuery
          ? await memoryEngine.recall({
            query: sampleQuery,
            viewer: channel === 'qq_group'
              ? { includeGlobal: false, includeAllGroups: true }
              : { includeGlobal: true, privateKeys: ['direct', 'pet'] },
            maxChars: channel === 'qq_group' ? 1600 : 2200,
          })
          : { text: '', items: [], mode: 'skipped', chars: 0 };
        const assembled = personaEngine.buildSystemPrompt({ channel, memoryBlock: memPreview.text });
        sendJson(res, 200, { ok: true, inspect: info, assembled, memoryPreview: memPreview });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/persona/raw') {
        sendJson(res, 200, { ok: true, ...personaEngine.getIdentityRaw() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/persona/raw') {
        const body = await readJsonBody(req);
        const saved = personaEngine.saveIdentityRaw(body.content);
        const audit = personaEngine.audit();
        traceHub.record({
          channel: 'system',
          stage: 'info',
          summary: `已保存 IDENTITY.md（rev:${saved.revision} · ${saved.chars}字，已自动备份）`,
        });
        sendJson(res, 200, { ok: true, saved, audit });
        return;
      }

      // ── 记忆连续性管理与一键脱离 DSH 克隆 ──
      if (req.method === 'GET' && pathname === '/api/memory/list') {
        const status = urlObj.searchParams.get('status') || 'active';
        const scope = urlObj.searchParams.get('scope') || 'all';
        const limit = Number(urlObj.searchParams.get('limit') || 100);
        const viewer = scope === 'private'
          ? { includeGlobal: false, privateKeys: ['direct', 'pet', ...(configStore.load().qq?.ownerQQ ? [`private:${configStore.load().qq.ownerQQ}`] : [])] }
          : scope === 'group'
            ? { includeGlobal: false, includeAllGroups: true }
            : { includeGlobal: true, privateKeys: ['direct', 'pet', ...(configStore.load().qq?.ownerQQ ? [`private:${configStore.load().qq.ownerQQ}`] : [])], includeAllGroups: true };
        const items = memoryEngine.listItems({ viewer, status, limit });
        sendJson(res, 200, { ok: true, stats: memoryEngine.stats(), items });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/memory/lifecycle') {
        sendJson(res, 200, { ok: true, lifecycle: memoryLifecycle.status(), vault: memoryVault.stats(), memory: memoryEngine.stats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/consolidate') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: await memoryLifecycle.consolidateStaging({ useLlm: Boolean(body.useLlm), forceAll: Boolean(body.forceAll) }) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/archive-search') {
        const body = await readJsonBody(req);
        sendJson(res, 200, memoryVault.searchArchive({ query: body.query || '', limit: body.limit || 5, kind: body.kind || '' }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/recall') {
        const body = await readJsonBody(req);
        const channel = body.channel || 'direct';
        const viewer = channel === 'qq_group'
          ? { includeGlobal: false, groupId: body.groupId || '', includeAllGroups: !body.groupId }
          : { includeGlobal: true, privateKeys: ['direct', 'pet', ...(configStore.load().qq?.ownerQQ ? [`private:${configStore.load().qq.ownerQQ}`] : [])] };
        const result = await memoryEngine.recall({
          query: body.query || '',
          viewer,
          maxChars: Number(body.maxChars) || 2200,
          limit: Number(body.limit) || 8,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/add') {
        const body = await readJsonBody(req);
        const added = memoryEngine.addMemory(body);
        traceHub.record({ channel: 'system', stage: 'info', summary: `新增连续性记忆：${added.id}` });
        sendJson(res, 200, { ok: true, added, stats: memoryEngine.stats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/action') {
        const body = await readJsonBody(req);
        const resAct = memoryEngine.updateMemoryAction(body.id, body.action);
        traceHub.record({ channel: 'system', stage: 'info', summary: `记忆操作 ${body.action}：${body.id}` });
        sendJson(res, 200, { ok: true, result: resAct, stats: memoryEngine.stats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/clone-dsh') {
        const body = await readJsonBody(req);
        const cloned = await memoryEngine.cloneFromDshSource(body.sourcePath || '');
        traceHub.record({
          channel: 'system',
          stage: 'info',
          summary: `已只读克隆 DSH 连续性库至独立目录（${cloned.events} 事件 · SHA256 校验通过）`,
        });
        sendJson(res, 200, { ok: true, cloned, stats: memoryEngine.stats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/import') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const result = await importMemoriesIncremental(memoryEngine, body);
        if (!result.dryRun) {
          traceHub.record({
            channel: 'system',
            stage: 'info',
            summary: `增量导入记忆 ${result.importedCount} 条（跳过重复 ${result.skippedDuplicates} 条 · 向量 ${result.vectorsUpdated}）`,
          });
        }
        sendJson(res, 200, { ...result, stats: memoryEngine.stats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/rebuild-vectors') {
        const body = await readJsonBody(req);
        const result = await memoryEngine.backfillVectors(Number(body.limit) || 40, { forceRebuild: Boolean(body.forceRebuild) });
        sendJson(res, 200, { ok: true, result, stats: memoryEngine.stats() });
        return;
      }

      // ── 四大能力外部 API 分开导入、导出与连通测试 ──
      if (req.method === 'GET' && pathname === '/api/capabilities/overview') {
        const secrets = configStore.getMaskedSecretsSummary();
        const slots = {};
        for (const role of CAPABILITY_ROLES) {
          const resolved = resolveRoleTarget(configStore, role);
          const p = resolved.provider || resolved;
          slots[role] = {
            mode: resolved.mode,
            protocol: p.protocol || 'openai-chat',
            baseURL: p.baseURL || '',
            model: p.model || '',
            hasKey: Boolean(secrets.roles?.[role]?.configured || resolved.apiKey),
            maskedKey: secrets.roles?.[role]?.masked || '',
          };
        }
        sendJson(res, 200, { ok: true, slots });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/capabilities/import') {
        const body = await readJsonBody(req);
        const result = importCapabilityConfig(configStore, body);
        traceHub.record({ channel: 'system', stage: 'info', summary: `能力槽位「${result.role}」已分开导入（${result.imported.protocol} · ${result.imported.model || result.imported.baseURL}）` });
        sendJson(res, 200, { ...result, secrets: configStore.getMaskedSecretsSummary(result.config) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/capabilities/reset') {
        const body = await readJsonBody(req);
        const result = resetCapabilityConfig(configStore, body.role);
        traceHub.record({ channel: 'system', stage: 'info', summary: `能力槽位「${result.role}」已重置为默认方式` });
        sendJson(res, 200, { ...result, secrets: configStore.getMaskedSecretsSummary(result.config) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/capabilities/test') {
        const body = await readJsonBody(req);
        const probe = await testCapabilityConnection({
          configStore, llmEngine, visionEngine, memoryEngine, role: body.role || 'thinking', livePing: Boolean(body.livePing),
        });
        sendJson(res, 200, { ok: true, probe });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/capabilities/export') {
        const role = urlObj.searchParams.get('role') || 'thinking';
        sendJson(res, 200, { ok: true, template: exportCapabilityConfig(configStore, role) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/onboarding/status') {
        sendJson(res, 200, { ok: true, ...getOnboardingStatus(configStore) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/onboarding/bootstrap') {
        const body = await readJsonBody(req);
        const out = bootstrapWorkspace(configStore, body);
        traceHub.record({ channel: 'system', stage: 'info', summary: `完成新手引导初始化（创建 ${out.createdFiles.length} 个基础文件）` });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/mcp/servers') {
        sendJson(res, 200, { ok: true, servers: mcpClient.getServers({ includeDisabled: true }) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mcp/servers') {
        const body = await readJsonBody(req);
        const cur = [...(configStore.load()?.mcp?.servers || [])];
        if (body.action === 'remove' && body.id) {
          const next = cur.filter((s) => s.id !== body.id);
          configStore.save({ mcp: { servers: next } });
          sendJson(res, 200, { ok: true, servers: next });
          return;
        }
        const id = String(body.id || `mcp-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '-');
        const item = {
          id,
          name: String(body.name || id).slice(0, 48),
          transport: body.transport === 'http' ? 'http' : 'stdio',
          command: String(body.command || '').trim(),
          args: Array.isArray(body.args) ? body.args.map(String) : String(body.args || '').split(/\s+/).filter(Boolean),
          url: String(body.url || '').trim(),
          headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
          enabled: body.enabled !== false,
          allowInGroup: Boolean(body.allowInGroup),
          tools: Array.isArray(body.tools) ? body.tools : (cur.find((x) => x.id === id)?.tools || []),
        };
        const idx = cur.findIndex((s) => s.id === id);
        if (idx >= 0) cur[idx] = item;
        else cur.push(item);
        configStore.save({ mcp: { servers: cur } });
        sendJson(res, 200, { ok: true, server: item, servers: cur });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mcp/test') {
        const body = await readJsonBody(req);
        const probed = await mcpClient.testServer(body.server || body.id);
        sendJson(res, 200, probed);
        return;
      }

      // ── 模型连通性测试（只读 /models，不扣生成费用） ──
      if (req.method === 'POST' && pathname === '/api/llm/test') {
        const body = await readJsonBody(req);
        const probe = await llmEngine.testProviderConnection(body.providerId || '');
        sendJson(res, 200, { ok: true, probe });
        return;
      }

      // ── 直连对话舱（流式 SSE 输出，完全独立于 DSH） ──
      if (req.method === 'GET' && pathname === '/api/chat/history') {
        sendJson(res, 200, { ok: true, messages: readDirectHistory() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/clear') {
        directHistoryEpoch += 1;
        saveDirectHistory([]);
        memoryLifecycle.clearConversation('direct');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/send') {
        const turnHistoryEpoch = directHistoryEpoch;
        const body = await readJsonBody(req, 14 * 1024 * 1024);
        const images = Array.isArray(body.images) ? body.images.filter((x) => typeof x === 'string' && x.startsWith('data:image/')).slice(0, 3) : [];
        const rawText = String(body.text ?? '').trim();
        const userText = rawText || (images.length ? '请看看我刚发的图片' : '');
        if (!userText && !images.length) {
          sendJson(res, 400, { ok: false, error: '消息不能为空' });
          return;
        }
        const cfg = configStore.load();
        const corrId = traceHub.newCorrelationId('direct');
        const ownerPrivateKeys = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])];
        const recalled = await memoryEngine.recall({
          query: userText,
          viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys },
          maxChars: cfg.memory?.maxCharsPrivate ?? 2200,
          limit: cfg.memory?.recallLimit ?? 8,
        });
        let directImageContext = '';
        let directSourceContext = '';
        let visionInfo = null;
        if (images.length > 0) {
          lastDirectImages = { urls: images.slice(0, 3), at: Date.now() };
        }
        if (images.length > 0 && cfg.vision?.enabled !== false && cfg.vision?.enableInDirect !== false) {
          const vis = await visionEngine.describeImages({
            dataUrls: images,
            prompt: '老爹刚在独立舱里发了这些图片给你看。请客观简洁地描述图里的画面主体、文字内容、表情梗或细节（240字内，纯文本）。',
            channel: 'direct',
            correlationId: corrId,
          });
          if (vis?.ok && vis.description) {
            directImageContext = `【老爹刚发的图片内容（视觉模型 ${vis.model} 识别）】\n${vis.description}`;
            visionInfo = { model: vis.model, count: vis.count };
          }
        }
        if (hasImageSourceIntent(userText)) {
          const targetDataUrl = images[0] || ((Date.now() - lastDirectImages.at) <= 15 * 60 * 1000 ? lastDirectImages.urls[0] : '');
          if (targetDataUrl) {
            const srcRes = await imageSourceFinder.findSource({ dataUrl: targetDataUrl, channel: 'direct', correlationId: corrId });
            if (srcRes?.contextText) directSourceContext = srcRes.contextText;
          } else {
            directSourceContext = '【老爹想找图片来源，但当前消息及最近15分钟对话里没有图片。请提示老爹附上图片再来找。】';
          }
        }
        const online = (body.withWebSearch || cfg.explore?.enabled !== false)
          ? await gatherAutoOnlineContext({
            text: userText,
            forceSearch: Boolean(body.withWebSearch),
            webExplorer,
            biliExplorer,
            egoExplorer,
            visionEngine: cfg.vision?.enabled !== false && cfg.vision?.enableInBili !== false ? visionEngine : null,
            allowBrowser: true,
            traceHub,
            channel: 'direct',
            correlationId: corrId,
          })
          : { text: '', info: null };
        const mergedOnline = {
          text: [directImageContext, directSourceContext, online.text].filter(Boolean).join('\n\n'),
          info: online.info,
        };
        const webContext = mergedOnline.text;
        const webSearchInfo = online.info;
        const skillCtx = selfSkills.buildSkillContextForText(userText);
        const semanticObs = memoryVault.loadSemanticObservations({ maxChars: cfg.memory?.semanticCoreChars ?? 750 });
        const crossDigest = memoryLifecycle.buildCrossChannelDigest({ excludeChannel: 'direct' });
        const interestSelf = interestLoop.getInterestSummaryText();
        const browseDigest = humanVerify.buildBrowseAndVerifyDigest();
        const openLoopsBlock = memoryLifecycle.buildOpenLoopsBlock();
        const combinedMemory = [semanticObs.text, interestSelf, browseDigest, openLoopsBlock, crossDigest, recalled.text, skillCtx.text].filter(Boolean).join('\n\n');
        const promptPack = personaEngine.buildSystemPrompt({
          channel: 'direct',
          memoryBlock: combinedMemory,
          extraContext: webContext,
          queryText: userText,
          allowArchiveDirective: true,
        });

        const history = readDirectHistory();
        const keepRecent = cfg.llm?.historyTurns || 16;
        const { messages } = memoryLifecycle.getConversationContext('direct', { keepRecent });
        const recent = messages.length ? messages : history.slice(-keepRecent).map((m) => ({ role: m.role, content: m.content }));

        // 使用 SSE 流式输出给前端
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const emit = (event, data) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        emit('meta', {
          correlationId: corrId,
          revision: promptPack.revision,
          breakdown: promptPack.breakdown,
          recalledCount: recalled.items.length,
          recallMode: recalled.mode,
          webSearch: webSearchInfo,
        });

        try {
          const chatOut = await runChatWithProactiveSearch({
            llmEngine,
            personaEngine,
            memoryVault,
            allowArchive: true,
            allowBrowser: true,
            webExplorer,
            biliExplorer,
            egoExplorer,
            visionEngine,
            mcpClient,
            traceHub,
            channel: 'direct',
            personaChannel: 'direct',
            role: body.deepThinking ? 'thinking' : 'chat',
            proactiveRole: (!body.deepThinking && cfg.thinking?.applyToProactiveSearch) ? 'thinking' : '',
            providerId: body.deepThinking ? '' : (body.providerId || ''),
            memoryBlock: combinedMemory,
            initialOnline: mergedOnline,
            messages: [...recent, { role: 'user', content: userText }],
            userText,
            stream: true,
            allowProactive: cfg.explore?.enabled !== false,
            maxRounds: cfg.explore?.maxProactiveRounds ?? 12,
            maxDirectivesPerRound: cfg.explore?.maxDirectivesPerRound ?? 4,
            maxTotalLookups: cfg.explore?.maxTotalLookups ?? 24,
            correlationId: corrId,
            onDelta: (delta) => emit('delta', { delta: String(delta || '').replace(/\*\*/g, '') }),
            onProactiveSearch: (directive) => emit('meta', {
              correlationId: corrId,
              proactiveSearch: directive,
            }),
          });
          const result = chatOut.result;

          const cleanReply = normalizeHumanReply(result.text) || result.text;
          const nowIso = new Date().toISOString();
          if (directHistoryEpoch === turnHistoryEpoch) {
            const latestHistory = readDirectHistory();
            latestHistory.push({ id: `u-${Date.now()}`, role: 'user', content: userText, at: nowIso });
            latestHistory.push({
              id: `a-${Date.now()}`,
              role: 'assistant',
              content: cleanReply,
              at: nowIso,
              model: result.model,
              requestId: result.requestId,
              latencyMs: result.latencyMs,
              usage: result.usage,
              revision: promptPack.revision,
            });
            saveDirectHistory(latestHistory);
            memoryLifecycle.appendConversationTurn('direct', { userContent: userText, assistantContent: cleanReply, keepRecent, ownerChannel: 'direct' });
          }

          if (body.remember !== false) {
            memoryLifecycle.ingestChatTurn({ title: '独立舱对话', userText, replyText: cleanReply });
          }

          let audio = null;
          if (body.withVoice && cfg.tts?.enabled) {
            try { audio = await ttsClient.synthesize(cleanReply); } catch {}
          }

          emit('done', {
            text: cleanReply,
            reasoning: result.reasoning || '',
            model: result.model,
            providerName: result.providerName,
            requestId: result.requestId,
            latencyMs: result.latencyMs,
            usage: result.usage,
            revision: promptPack.revision,
            audio,
            budget: budgetLedger.checkGate('direct'),
          });
        } catch (error) {
          emit('error', {
            message: String(error?.message || error),
            diagnostics: error?.diagnostics || null,
          });
        }
        res.end();
        return;
      }

      // ── QQ OneBot 独立通道启停 ──
      if (req.method === 'POST' && pathname === '/api/qq/start') {
        const body = await readJsonBody(req);
        const st = await qqService.start({ force: Boolean(body.force) });
        configStore.save({ qq: { enabled: true } });
        sendJson(res, 200, { ok: true, qq: st });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/qq/stop') {
        const st = qqService.stop();
        configStore.save({ qq: { enabled: false } });
        sendJson(res, 200, { ok: true, qq: st });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/qq/launch-snowluma') {
        const result = await qqService.launchSnowLuma();
        sendJson(res, 200, { ok: true, result, qq: await qqService.status() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/qq/send-test') {
        const body = await readJsonBody(req);
        const result = await qqService.sendPrivateTest(body);
        sendJson(res, 200, result);
        return;
      }

      // ── 自主唤醒循环 ──
      if (req.method === 'POST' && pathname === '/api/autonomous/start') {
        sendJson(res, 200, { ok: true, autonomous: autonomousLoop.start() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/autonomous/stop') {
        sendJson(res, 200, { ok: true, autonomous: autonomousLoop.stop() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/autonomous/wake-once') {
        const body = await readJsonBody(req);
        const result = body.morningBrief
          ? await autonomousLoop.sendMorningBriefOnce({ force: true, useLlm: body.withLlm ?? null })
          : await autonomousLoop.runWakeOnce({ withLlm: body.withLlm, consolidate: Boolean(body.consolidate) });
        sendJson(res, 200, { ok: true, result, autonomous: autonomousLoop.status() });
        return;
      }

      // ── TTS 合成与音频读取 ──
      if (req.method === 'POST' && pathname === '/api/tts/speak') {
        const body = await readJsonBody(req);
        const result = await ttsClient.synthesize(body.text || '');
        sendJson(res, 200, result);
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/tts/audio/')) {
        const key = pathname.slice('/api/tts/audio/'.length);
        const bytes = ttsClient.readAudio(key);
        if (!bytes) {
          sendJson(res, 404, { ok: false, error: '音频不存在' });
          return;
        }
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'private, max-age=3600' });
        res.end(bytes);
        return;
      }

      // ── 自由联网探索（多引擎搜索 / 网页阅读 / RSS 巡航） ──
      if (req.method === 'POST' && pathname === '/api/explore/search') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await webExplorer.search(body));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/explore/read') {
        const body = await readJsonBody(req);
        const page = await webExplorer.readPage(body);
        const digest = exploreCache.spillAndSummarize({
          title: page.title,
          url: page.url,
          source: page.mode,
          rawText: page.text,
          links: page.links,
        });
        sendJson(res, 200, { ...page, digest });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/explore/rss') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await webExplorer.readRss(body));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/explore/interactive') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await egoExplorer.exploreInteractive(body));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/explore/vision') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await egoExplorer.analyzeScreenshot(body));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/explore/authority') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await authorityExplorer.query(body));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/explore/cache') {
        sendJson(res, 200, { ok: true, items: exploreCache.listRecent(20) });
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/explore/shot/')) {
        const name = decodeURIComponent(pathname.slice('/api/explore/shot/'.length));
        const bytes = exploreCache.readScreenshot(name);
        if (!bytes) { sendJson(res, 404, { ok: false, error: '截图不存在' }); return; }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600' });
        res.end(bytes);
        return;
      }

      // ── 兴趣图谱与自主探索闭环 ──
      if (req.method === 'GET' && pathname === '/api/interest') {
        sendJson(res, 200, { ok: true, graph: interestLoop.loadGraph(), cardsFile: interestLoop.cardsFile });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/interest/topic') {
        const body = await readJsonBody(req);
        const item = interestLoop.addTopic(body);
        sendJson(res, 200, { ok: true, item, graph: interestLoop.loadGraph() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/interest/remove') {
        const body = await readJsonBody(req);
        const graph = interestLoop.removeTopic(body.id);
        sendJson(res, 200, { ok: true, graph });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/interest/run') {
        const body = await readJsonBody(req);
        const result = await interestLoop.runCuriosityCycle(body);
        sendJson(res, 200, { ...result, graph: interestLoop.loadGraph() });
        return;
      }

      // ── B 站只读浏览与检索（热门 / 搜视频 / 视频详情 / 空间动态） ──
      if (req.method === 'GET' && pathname === '/api/bili/popular') {
        const pn = Number(urlObj.searchParams.get('pn') || 1);
        const ps = Number(urlObj.searchParams.get('ps') || 10);
        sendJson(res, 200, await biliExplorer.fetchPopular({ pn, ps }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/bili/search') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await biliExplorer.searchVideos(body));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/bili/video') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await biliExplorer.fetchVideoDetail(body.bvid || body.url || ''));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/bili/dynamics') {
        sendJson(res, 200, await biliExplorer.fetchMyDynamics());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/bili/dm-history') {
        const size = Number(urlObj.searchParams.get('size') || 12);
        sendJson(res, 200, await biliExplorer.fetchOwnerDmHistory({ size }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/image/source') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await imageSourceFinder.findSource({
          imageUrl: body.imageUrl || '',
          dataUrl: body.dataUrl || '',
          filePath: body.filePath || '',
          only: Array.isArray(body.only) ? body.only : undefined,
          channel: 'direct',
        }));
        return;
      }

      // ── 人工协助验证中心（弹出可见浏览器窗口由老爹亲自过验证，绝不自动绕过） ──
      if (req.method === 'GET' && pathname === '/api/verify/list') {
        const includeBlocked = urlObj.searchParams.get('includeBlocked') === '1';
        const includeCompleted = urlObj.searchParams.get('includeCompleted') === '1';
        sendJson(res, 200, humanVerify.listRequests({ includeBlocked, includeCompleted }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/verify/open') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await humanVerify.openVerifyWindow({
          id: body.id || '',
          source: body.source || '',
          url: body.url || '',
          shared: Boolean(body.shared),
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/verify/resolve') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await humanVerify.resolveAndRead({
          id: body.id,
          source: body.source || '',
          userAction: body.userAction || 'verification',
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/verify/dismiss') {
        const body = await readJsonBody(req);
        sendJson(res, 200, humanVerify.updateRequestStatus({
          id: body.id,
          source: body.source || '',
          action: 'dismiss',
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/verify/retry') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await humanVerify.retryPendingReads({
          limit: Number(body.limit) || 5,
        }));
        return;
      }

      // ── 三层自我迭代（认知复盘 + 沙盒自建技能 + 代码 Self-PR 提案与回滚） ──
      if (req.method === 'GET' && pathname === '/api/evolution/overview') {
        sendJson(res, 200, { ok: true, ...selfEvolution.overview() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/evolution/reflect') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await selfEvolution.runCognitiveReflection({
          focus: body.focus || '',
          useLlm: body.useLlm !== false,
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/evolution/propose-code') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await selfEvolution.proposeCodeUpgrade({
          goal: body.goal || '',
          targetFiles: Array.isArray(body.targetFiles) ? body.targetFiles : [],
          runSandboxTests: false,
        }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/evolution/approve') {
        const body = await readJsonBody(req);
        sendJson(res, 200, selfEvolution.approveProposal(body.id, { runSandboxTests: body.runSandboxTests !== false }));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/evolution/reject') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, proposal: selfEvolution.rejectProposal(body.id, body.reason || '') });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/evolution/rollback') {
        const body = await readJsonBody(req);
        sendJson(res, 200, selfEvolution.rollbackSnapshot(body.snapshotId || ''));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/skills/propose') {
        const body = await readJsonBody(req);
        if (body.goal) {
          sendJson(res, 200, await selfEvolution.proposeSkillFromGoal({ goal: body.goal }));
        } else {
          sendJson(res, 200, { ok: true, skill: selfSkills.proposeSkill(body) });
        }
        return;
      }
      if (req.method === 'POST' && pathname === '/api/skills/status') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, skill: selfSkills.setSkillStatus(body.id, body.status) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/skills/delete') {
        const body = await readJsonBody(req);
        sendJson(res, 200, selfSkills.deleteSkill(body.id));
        return;
      }

      // ── 链路诊断事件列表 + 实时 SSE ──
      if (req.method === 'GET' && pathname === '/api/traces') {
        const channel = urlObj.searchParams.get('channel') || '';
        const stage = urlObj.searchParams.get('stage') || '';
        sendJson(res, 200, { ok: true, stats: traceHub.stats(), events: traceHub.list({ channel, stage }) });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/traces/stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const unsub = traceHub.subscribe((entry) => {
          res.write(`data: ${JSON.stringify(entry)}\n\n`);
        });
        req.on('close', unsub);
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知接口：${req.method} ${pathname}` });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message || error) });
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      } else {
        try { res.end(); } catch {}
      }
    });
  });

  function listen(port = null, host = '127.0.0.1') {
    const targetPort = port == null ? (configStore.load().server?.port || 3210) : port;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(targetPort, host, () => {
        const addr = server.address();
        traceHub.record({
          channel: 'system',
          stage: 'info',
          summary: `小鲸独立客户端服务已启动：http://${host}:${addr.port}（无 DSH 依赖）`,
        });
        if (configStore.load().qq?.enabled) {
          void (async () => {
            try {
              const has3000 = await probeTcpPort(3000);
              const has3001 = await probeTcpPort(3001);
              if (!has3000 && !has3001) {
                await qqService.launchSnowLuma().catch((e) => {
                  traceHub.record({ channel: 'qq', stage: 'filtered', level: 'warn', summary: `自动拉起 SnowLuma 跳过：${e?.message || e}` });
                });
              }
              await qqService.start({ force: false });
            } catch (err) {
              traceHub.record({ channel: 'qq', stage: 'filtered', level: 'warn', summary: `QQ 自动启动跳过：${err?.message || err}` });
            }
          })();
        }
        if (configStore.load().autonomous?.enabled) {
          autonomousLoop.start();
        }
        resolve({ host, port: addr.port, url: `http://${host}:${addr.port}`, token: configStore.consoleToken });
      });
    });
  }

  function close() {
    qqService.stop();
    autonomousLoop.stop();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    listen,
    close,
    configStore,
    traceHub,
    personaEngine,
    memoryEngine,
    memoryLifecycle,
    memoryVault,
    budgetLedger,
    llmEngine,
    qqService,
    autonomousLoop,
  };
}

// 直接运行 `node src/server.mjs` 时启动服务
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const app = createXiaoJingApp();
  app.listen().then(({ url }) => {
    console.log(`[小鲸独立舱] 服务已就绪：${url}`);
    console.log(`[小鲸独立舱] 运行底座：Node ${process.version}（零 DSH 依赖）`);
  }).catch((err) => {
    console.error('[小鲸独立舱] 启动失败：', err?.message || err);
    process.exit(1);
  });
}
