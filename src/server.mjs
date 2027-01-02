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
import { APP_ROOT, createConfigStore } from './config.mjs';
import { createTraceHub } from './trace.mjs';
import { createPersonaEngine } from './persona.mjs';
import { createMemoryVaultBridge } from './memory-vault.mjs';
import { createMemoryLifecycle } from './memory-lifecycle.mjs';
import { createMemoryEngine } from './memory.mjs';
import { createBudgetLedger, createLlmEngine } from './llm.mjs';
import { createQqOneBotService, probeTcpPort } from './qq-onebot.mjs';
import { createAgentToolbox } from './agent-toolbox.mjs';
import { createAutonomousLoop, createWakeDrafts } from './autonomous.mjs';
import { createTtsClient } from './tts.mjs';
import { createWebExplorer, ensureDomesticNoProxy } from './web-explore.mjs';
import { createBiliExplorer } from './bili-explore.mjs';
import { createExploreCache } from './explore-cache.mjs';
import { createAuthorityExplorer } from './authority-sources.mjs';
import { createEgoExplorer } from './ego-explorer.mjs';
import { createInterestLoop } from './interest-loop.mjs';
import { createSelfSkillsStore } from './self-skills.mjs';
import { createXiaojingDesk } from './xiaojing-desk.mjs';
import { createTaskLedger } from './task-ledger.mjs';
import { createCreativeReview } from './creative-review.mjs';
import { createCreativeStudio } from './creative-studio.mjs';
import { createHeavyScheduler, createBackgroundTaskManager } from './background-worker.mjs';
import { createSelfEvolutionEngine } from './self-evolution.mjs';
import { createHumanVerifyService } from './human-verify.mjs';
import { createVisionEngine } from './vision.mjs';
import { createImageSourceFinder } from './image-source.mjs';
import { createMcpClient } from './mcp-client.mjs';
import { createDirectChatService } from './direct-chat.mjs';
import { createGroupAmbientStore } from './group-ambient.mjs';
import { createStickerStore } from './sticker-store.mjs';
import { createReminderService } from './reminders.mjs';
import { createScreenWatcher } from './screen-watch.mjs';
import { createWatchTogetherService } from './watch-together.mjs';
import { createSystemAudioService } from './system-audio.mjs';
import { createVideoWatchService } from './video-watch.mjs';
import { createPersonaAutonomy } from './persona-autonomy.mjs';
import { createAgentWatcher } from './agent-watcher.mjs';
import { createDuplexVoiceManager } from './duplex-voice.mjs';
import { runningVersion } from './version-check.mjs';
import { exportCharacterPack, importCharacterPack } from './character-pack.mjs';
import { probeLocalEmbeddingOnFirstBoot } from './onboarding.mjs';
import { sendJson, readJsonBody } from './routes/http.mjs';
import { createCoreRoutes } from './routes/core-routes.mjs';
import { createMemoryRoutes } from './routes/memory-routes.mjs';
import { createCapabilityRoutes } from './routes/capability-routes.mjs';
import { createChatRoutes } from './routes/chat-routes.mjs';
import { createChannelRoutes } from './routes/channel-routes.mjs';
import { createExploreRoutes } from './routes/explore-routes.mjs';
import { createEvolutionRoutes } from './routes/evolution-routes.mjs';
import { createCompanionRoutes } from './routes/companion-routes.mjs';
import { createCognitiveWorld } from './cognitive-world.mjs';
import { createEvolutionLab } from './evolution-lab.mjs';
import { resolveCharacterStaticFile } from './stage-assets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(APP_ROOT, 'ui');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
const STATIC_UI_FILES = new Set([
  '/', '/index.html', '/overlay.html', '/styles.css', '/app.js', '/speech.js', '/common.js', '/capabilities.js', '/evolution.js', '/verify.js', '/companion.js',
  '/xiaojing.png', '/xiaojing.ico', '/favicon.ico',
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

function isLoopbackHost(hostHeader, expectedPort = null) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  let host = raw;
  let port = '';
  if (raw.startsWith('[')) {
    const idx = raw.indexOf(']');
    if (idx < 0) return false;
    host = raw.slice(1, idx);
    const rest = raw.slice(idx + 1);
    if (rest) {
      if (!rest.startsWith(':')) return false;
      port = rest.slice(1);
    }
  } else {
    const parts = raw.split(':');
    if (parts.length > 2) return false;
    host = parts[0];
    port = parts[1] || '';
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return false;
  if (port && !/^\d+$/.test(port)) return false;
  if (expectedPort && port && Number(port) !== Number(expectedPort)) return false;
  return true;
}


export function createXiaoJingApp({
  dataDir = path.join(APP_ROOT, 'data'),
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  spawnImpl = null,
  lookupImpl = undefined,
  renderImpl = undefined,
} = {}) {
  ensureDomesticNoProxy();
  const startedAt = new Date().toISOString();
  const configStore = createConfigStore({ dataDir });
  const traceHub = createTraceHub({ dataDir });
  const personaEngine = createPersonaEngine(configStore);
  const memoryEngine = createMemoryEngine(configStore, { fetchImpl });
  const budgetLedger = createBudgetLedger(configStore);
  const sharedAgyAuthState = { blockedUntil: 0 };
  const llmEngine = createLlmEngine(configStore, traceHub, budgetLedger, { fetchImpl, spawnImpl, sharedAgyAuthState });
  const memoryVault = createMemoryVaultBridge(configStore);
  const memoryLifecycle = createMemoryLifecycle({ configStore, memoryEngine, llmEngine, traceHub });
  const webExplorer = createWebExplorer(configStore, traceHub, {
    fetchImpl,
    ...(lookupImpl ? { lookupImpl } : {}),
    ...(renderImpl ? { renderImpl } : {}),
  });
  const visionEngine = createVisionEngine({
    configStore,
    traceHub,
    budgetLedger,
    fetchImpl,
    sharedAgyAuthState,
    ...(spawnImpl ? { spawnImpl } : {}),
    ...(lookupImpl ? { lookupImpl } : {}),
  });
  const videoWatcher = createVideoWatchService({
    dataDir,
    visionEngine,
    traceHub,
    fetchImpl,
    ...(spawnImpl ? { spawnImpl } : {}),
  });
  const biliExplorer = createBiliExplorer(traceHub, { fetchImpl, dataDir, videoWatcher });
  const xiaojingDesk = createXiaojingDesk({ dataDir, rootDir: configStore.load()?.desk?.rootDir || '', traceHub });
  const cognitiveWorld = createCognitiveWorld({ dataDir });
  const evolutionLab = createEvolutionLab({ dataDir });
  // Evidence writes must never change the outcome of the original operation.
  function observe(action) {
    try { action(); }
    catch (error) { traceHub.record({ level: 'warn', summary: '证据同步失败 ' + error.message }); }
  }
  const selfSkills = createSelfSkillsStore({ dataDir, traceHub, xiaojingDesk, configStore,
    onStatus: (id, status) => evolutionLab.syncProposal(id, status),
    onChange: () => observe(() => cognitiveWorld.syncFromEvidence({ selfSkills })) });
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
    configStore, desk: xiaojingDesk,
    webExplorer,
    authorityExplorer,
    egoExplorer,
    exploreCache,
    memoryEngine,
    llmEngine,
    visionEngine,
    biliExplorer,
    traceHub,
  });
  const imageSourceFinder = createImageSourceFinder({ traceHub, webExplorer, fetchImpl });
  const mcpClient = createMcpClient({ configStore, traceHub, fetchImpl, ...(spawnImpl ? { spawnImpl } : {}) });
  const groupAmbient = createGroupAmbientStore({ dataDir });
  const stickerStore = createStickerStore({ dataDir, visionEngine });
  const screenWatcher = createScreenWatcher({ dataDir, visionEngine, ...(spawnImpl ? { spawnImpl } : {}) });
  const systemAudio = createSystemAudioService({ configStore, traceHub, fetchImpl, ...(spawnImpl ? { spawnImpl } : {}) });
  const watchTogether = createWatchTogetherService({ configStore, screenWatcher, visionEngine, llmEngine, personaEngine, stickerStore, ttsClient, systemAudio, traceHub });
  const selfEvolution = createSelfEvolutionEngine({
    cognitiveWorld, evolutionLab,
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
  let reminderService = null;
  let autonomousLoop = null;
  const personaAutonomy = createPersonaAutonomy({ dataDir, memoryEngine, traceHub });
  const agentWatcher = createAgentWatcher({ ...(spawnImpl ? { spawnImpl } : {}), traceHub });
  const voiceRequests = new Set();
  const duplexVoice = createDuplexVoiceManager({
    memoryEngine, personaAutonomy, traceHub, timeline: watchTogether.timeline,
    abortGeneration: () => { for (const req of voiceRequests) req.abort(); },
    abortVision: watchTogether.abortVision,
  });
  const creativeReview = createCreativeReview({ dataDir, desk: xiaojingDesk,
    onVerified: () => observe(() => cognitiveWorld.syncFromEvidence({ creativeReview })) });
  const creativeStudio = createCreativeStudio({ heavyScheduler: createHeavyScheduler(), desk: xiaojingDesk, fetchImpl, traceHub });
  const taskLedger = createTaskLedger({ dataDir, desk: xiaojingDesk,
    onDeliveryFailed: ({ task, error }) => observe(() => evolutionLab.captureFailure({
      source: 'task_ledger', category: 'delivery_failed', summary: String(error || 'delivery_failed'),
      evidence: { taskId: task.id, at: task.updatedAt, deliveryStatus: task.deliveryStatus },
      targetScope: task.lastTool || 'task',
    })),
    onStatus: task => observe(() => {
      if (task.status === 'completed') cognitiveWorld.syncFromEvidence({ taskLedger });
      if (['failed', 'delivery_failed'].includes(task.status))
        evolutionLab.captureFailure({ source: 'task_ledger', category: task.status,
          summary: task.lastError || task.stage || task.status, evidence: { taskId: task.id, at: task.updatedAt },
          targetScope: task.lastTool || 'task' });
    }),
  });
  taskLedger.recoverInterruptedTasks();
  observe(() => cognitiveWorld.syncFromEvidence({ creativeReview, taskLedger, selfSkills }));
  const agentToolbox = createAgentToolbox({ taskLedger, creativeReview, interestLoop,
    desk: xiaojingDesk, creativeStudio, visionEngine, stickerStore, selfSkills, webExplorer, egoExplorer, biliExplorer, memory: memoryEngine,
    reminders: { addReminder: args => reminderService.addReminder(args) },
    onGoalsChange: () => autonomousLoop.refreshSchedule(),
    scheduleWake: args => autonomousLoop.scheduleWake(args),
    mcpClient, personaAutonomy, configStore, traceHub,
  });
  const outboxDrafts = createWakeDrafts(configStore, Date.now, (draft, status) => {
    if (draft.taskId && taskLedger.getTask(draft.taskId)) taskLedger.markDelivery(draft.taskId, status);
  }, taskLedger);
  const backgroundWorker = createBackgroundTaskManager({ taskLedger, outboxDrafts, creativeReview,
    agentToolbox, llmEngine, personaEngine, memoryLifecycle, desk: xiaojingDesk, traceHub, configStore,
    qqService: { sendOwnerMessage: (...args) => qqService.sendOwnerMessage(...args) },
  });

  const qqService = createQqOneBotService({
    onReplyFailure: failure => observe(() => evolutionLab.captureFailure(failure)),
    desk: xiaojingDesk, outboxDrafts, cognitiveWorld, agentToolbox, backgroundWorker,
    configStore, personaEngine, memoryEngine, memoryLifecycle, memoryVault, llmEngine, traceHub,
    webExplorer, biliExplorer, egoExplorer, visionEngine, imageSourceFinder, mcpClient, selfSkills, selfEvolution, videoWatcher, interestLoop, humanVerify,
    groupAmbient, stickerStore, personaAutonomy, ttsClient, systemAudio, getReminderService: () => reminderService,
    onOwnerReply: (ch) => autonomousLoop?.recordOwnerReply?.(ch),
    fetchImpl, ...(lookupImpl ? { lookupImpl } : {}), WebSocketImpl,
  });
  reminderService = createReminderService({ dataDir, qqService, traceHub });
  autonomousLoop = createAutonomousLoop({ cognitiveWorld, creativeReview, taskLedger, outboxDrafts,
    agentToolbox,
    isOwnerBusy: () => backgroundWorker.listTasks().some((t) => t.status === 'running'),
    configStore, personaEngine, memoryEngine, memoryLifecycle, memoryVault, llmEngine, interestLoop, biliExplorer, visionEngine, qqService, selfEvolution, selfSkills, humanVerify, personaAutonomy, traceHub,
  });

  const directChatService = createDirectChatService({ cognitiveWorld, outboxDrafts,
    agentToolbox,
    watchTogether,
    configStore, traceHub, personaEngine, memoryEngine, budgetLedger, llmEngine, memoryVault,
    memoryLifecycle, webExplorer, biliExplorer, visionEngine, selfSkills, ttsClient, humanVerify,
    egoExplorer, interestLoop, imageSourceFinder, mcpClient, stickerStore, reminderService, screenWatcher, qqService, selfEvolution, videoWatcher, personaAutonomy,
    onOwnerReply: (ch) => autonomousLoop?.recordOwnerReply?.(ch),
    dataDir,
  });
  const routes = new Map([
    ['GET /api/persona/state', async (_req, res) => {
      const st = personaAutonomy.load();
      const nowPlaying = await screenWatcher?.getNowPlayingMediaCached?.({ ttlMs: 20000 }).catch(() => null);
      sendJson(res, 200, { ok: true, state: st, prosody: personaAutonomy.getProsody(), nowPlaying });
    }],
    ['GET /api/agents/status', async (_req, res) => {
      sendJson(res, 200, agentWatcher.getStatus());
    }],
    ['GET /api/character-pack/export', async (_req, res) => {
      const pack = exportCharacterPack({ configStore, personaEngine, personaAutonomy, stickerStore });
      sendJson(res, 200, { ok: true, pack });
    }],
    ['POST /api/character-pack/import', async (req, res) => {
      const body = await readJsonBody(req, 512 * 1024);
      const pack = body?.pack || body;
      const result = importCharacterPack(pack, { configStore, dataDir });
      sendJson(res, 200, result);
    }],
    ...createCoreRoutes({
      configStore, traceHub, personaEngine, memoryEngine, budgetLedger, memoryVault, memoryLifecycle,
      webExplorer, biliExplorer, ttsClient, exploreCache, interestLoop, mcpClient, qqService,
      autonomousLoop, dataDir, uiDir: UI_DIR,
    }),
    ...createMemoryRoutes({
      configStore, traceHub, memoryEngine, memoryVault, memoryLifecycle, personaAutonomy, personaEngine, stickerStore,
    }),
    ...createCapabilityRoutes({
      configStore, traceHub, memoryEngine, llmEngine, visionEngine, mcpClient,
    }),
    ...createChatRoutes({
      directChatService, voiceRequests,
    }),
    ...createChannelRoutes({
      configStore, ttsClient, personaAutonomy, qqService, autonomousLoop, biliExplorer,
    }),
    ...createExploreRoutes({
      webExplorer, biliExplorer, exploreCache, authorityExplorer, humanVerify, egoExplorer,
      interestLoop, imageSourceFinder,
    }),
    ...createEvolutionRoutes({
      selfSkills, selfEvolution,
    }),
    ...createCompanionRoutes({ interestLoop, cognitiveWorld, evolutionLab, selfEvolution, memoryEngine, taskLedger, creativeReview, creativeStudio, configStore, autonomousLoop, backgroundWorker,
      xiaojingDesk,
      stickerStore, reminderService, groupAmbient, screenWatcher, watchTogether, systemAudio, duplexVoice, agentWatcher, personaAutonomy, traceHub,
    }),
  ]);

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

  async function handleRequest(req, res) {
    const actualPort = Number(server.address()?.port || 0);
    if (!isLoopbackHost(req.headers.host, actualPort)) {
      sendJson(res, 403, { ok: false, error: '禁止非本机回环 Host 访问' });
      return;
    }
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, app: 'xiaojing-studio', version: runningVersion,
        ...(isAuthorized(req, urlObj) && { pid: process.pid, startedAt }),
        memoryPerf: memoryEngine.getPerfMetrics(), port: actualPort });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/character/')) {
      const charAsset = resolveCharacterStaticFile(pathname, { dataDir, uiDir: UI_DIR });
      if (!charAsset) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const buf = fs.readFileSync(charAsset.filePath);
      res.writeHead(200, {
        'content-type': charAsset.mimeType,
        'content-length': buf.length,
        'cache-control': charAsset.isCustom ? 'no-store' : 'public, max-age=3600',
      });
      res.end(buf);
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
      if (rel === 'index.html' || rel === 'overlay.html') {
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
      if (req.method === 'GET' && pathname.startsWith('/api/stickers/file/')) {
        const name = decodeURIComponent(pathname.slice('/api/stickers/file/'.length));
        const full = stickerStore.resolveStickerFile(name);
        if (!full) {
          sendJson(res, 404, { ok: false, error: '表情包不存在' });
          return;
        }
        const ext = path.extname(full).toLowerCase();
        const mime = ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'image/png';
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600' });
        res.end(fs.readFileSync(full));
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/tts/audio/')) {
        const key = pathname.slice('/api/tts/audio/'.length);
        const entry = ttsClient.readAudioWithMime?.(key);
        if (!entry?.bytes) {
          sendJson(res, 404, { ok: false, error: '音频不存在' });
          return;
        }
        res.writeHead(200, { 'content-type': entry.mimeType || 'audio/wav', 'cache-control': 'private, max-age=3600' });
        res.end(entry.bytes);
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

      const experimentAction = req.method === 'POST' && /^\/api\/evolution\/lab\/([\w-]+)\/(propose|evaluate)$/.exec(pathname);
      if (experimentAction) return await routes.get('POST /api/evolution/lab/:id/' + experimentAction[2])(req, res, experimentAction[1]);
      const selection = req.method === 'POST' && /^\/api\/creative\/projects\/([^/]+)\/select-best$/.exec(pathname);
      if (selection) return await routes.get('POST /api/creative/projects/:id/select-best')(req, res, decodeURIComponent(selection[1]));
      const action = req.method === 'POST' && /^\/api\/tasks\/([\w-]+)\/(resume|pause)$/.exec(pathname);
      if (action) return await routes.get('POST /api/tasks/:id/' + action[2])(req, res, action[1]);
      const handler = routes.get(`${req.method} ${pathname}`);
      if (handler) {
        await handler(req, res, urlObj);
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

  async function listen(port = null, host = '127.0.0.1') {
    host = String(host || '127.0.0.1').trim().toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw Error('仅允许绑定本机回环地址，拒绝监听：' + host);
    const targetPort = port == null ? (configStore.load().server?.port || 3210) : port;
    let addr, url;
    // Some Windows configurations allocate ephemeral ports that Fetch disallows.
    // Retry only OS-assigned ports, before starting any service or publishing the URL.
    for (let attempt = 0; ; attempt++) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(targetPort, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      addr = server.address();
      url = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + addr.port;
      if (targetPort !== 0) break;
      try {
        const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok || (await response.json()).port !== addr.port) throw Error('本机临时端口自检失败');
        break;
      } catch (error) {
        await new Promise(done => server.close(done));
        if (error.cause?.message !== 'bad port' || attempt >= 4) throw error;
      }
    }
    traceHub.record({
      channel: 'system',
      stage: 'info',
      summary: `小鲸独立客户端服务已启动：${url}（无 DSH 依赖）`,
    });
    if (configStore.isFirstBootConfig?.()) {
      void probeLocalEmbeddingOnFirstBoot(configStore, { fetchImpl }).catch(() => {});
    }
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
    reminderService.start();
    if (addr.port !== 0) agentWatcher.start();
    return { host, port: addr.port, url, token: configStore.consoleToken };
  }

  function close() {
    for (const task of backgroundWorker.listTasks()) if (task.status === 'running') backgroundWorker.pauseTask(task.id);
    qqService.stop();
    autonomousLoop.stop();
    agentWatcher.stop();
    reminderService.stop();
    watchTogether.stop();
    systemAudio.shutdown();
    try { evolutionLab.flush(); } catch (error) {
      traceHub.record({ channel: 'system', stage: 'info', level: 'warn', summary: 'Evolution Lab 失败计数写入失败', meta: { error: error.code } });
    }
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    xiaojingDesk,
    selfSkills,
    agentToolbox,
    listen,
    close,
    configStore,
    traceHub,
    personaEngine,
    memoryEngine,
    memoryLifecycle, backgroundWorker, creativeReview, taskLedger, outboxDrafts, cognitiveWorld, evolutionLab,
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
    for (const scope of ['direct', 'autonomous']) {
      const section = app.agentToolbox.buildToolboxPromptSection({ scope });
      console.log('[learning]', scope, ['reach_public','knowledge_graph','study_method','make_work','growth_journal'].filter(name => section.includes(name+'(')).join(','));
    }
    console.log(`[小鲸独立舱] 服务已就绪：${url}`);
    console.log(`[小鲸独立舱] 运行底座：Node ${process.version}（零 DSH 依赖）`);
  }).catch((err) => {
    console.error('[小鲸独立舱] 启动失败：', err?.message || err);
    process.exit(1);
  });
}
