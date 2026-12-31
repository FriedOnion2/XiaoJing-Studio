import fs from 'node:fs';
import path from 'node:path';
import { isAgyCliProvider } from '../llm.mjs';
import { AGY_INSTALL_CMD, resolveAgyBinary } from '../agy-cli.mjs';
import { probeTcpPort } from '../qq-onebot.mjs';
import { getOnboardingStatus } from '../onboarding.mjs';
import { clearStageAsset, importStageAsset, resolveStageState } from '../stage-assets.mjs';
import { createVersionChecker } from '../version-check.mjs';
import { gateChatMemory } from '../companion-cognition.mjs';
import { assembleContextBlocks, gatedMemoryBlocks } from '../context-budget.mjs';
import { readJsonBody, sendJson } from './http.mjs';

export function createCoreRoutes({
  configStore, traceHub, personaEngine, memoryEngine, budgetLedger, memoryVault, memoryLifecycle,
  webExplorer, biliExplorer, ttsClient, exploreCache, interestLoop, mcpClient, qqService,
  autonomousLoop, dataDir, uiDir, versionChecker = null,
}) {
  const verChecker = versionChecker || createVersionChecker();
  let probeCache = { at: 0, data: null, pending: null };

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

  async function buildIndependenceStatus(cfg, mem) {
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
        optional: true,
        title: bge.mode === 'external' ? '外部向量 Embedding API' : '语义向量检索 (可选扩展)',
        independent: Boolean(bge.ok),
        detail: bge.ok ? `在线 · ${bge.model}` : '关键词检索模式（已就绪 · 可选接云端 Embedding 开启语义召回）',
      },
      {
        key: 'tts',
        optional: true,
        title: tts.mode === 'browser' ? '语音朗读 (浏览器原生 speechSynthesis)' : tts.mode === 'openai-speech' ? '云端语音合成 (/v1/audio/speech)' : '本机语音合成 voxd (可选扩展)',
        independent: Boolean(tts.ok),
        detail: tts.mode === 'browser'
          ? '已就绪 · 零本地算力门槛即可让立绘开口说话'
          : tts.ok
            ? `在线 · ${tts.model || '可播放语音回复'}`
            : '未启用（可选切至浏览器原生朗读或云端 TTS）',
      },
      {
        key: 'qq',
        optional: true,
        title: 'QQ OneBot 通道 (可选扩展)',
        independent: Boolean(cfg.qq?.enabled),
        detail: cfg.qq?.enabled ? '已配置并启用 OneBot 直连' : '未启用（可选接 NapCat / LLOneBot / Lagrange）',
      },
      {
        key: 'ego',
        optional: true,
        title: 'Ego / 桌面无头浏览器深读 (可选扩展)',
        independent: Boolean(webExplorer.hasEgoBrowser() || webExplorer.hasHeadlessBrowser()),
        detail: webExplorer.hasEgoBrowser() ? 'Ego Lite 已就绪' : webExplorer.hasHeadlessBrowser() ? 'Chrome/Edge 无头渲染已就绪' : '未安装（普通联网搜索与权威源不受影响）',
      },
      {
        key: 'dsh_coexist',
        optional: true,
        title: '当前本机旧 DSH / SurfCore 状态',
        independent: !dshPort43129 && !surfcorePort3100,
        detail: `DSH(43129): ${dshPort43129 ? '运行中' : '未运行'} · SurfCore(3100): ${surfcorePort3100 ? '运行中' : '未运行'}`,
      },
    ];
    const coreItems = items.filter((i) => !i.optional && i.key !== 'dsh_coexist');
    return {
      detachedScore: coreItems.filter((i) => i.independent).length,
      totalCore: coreItems.length,
      items,
      dshPort43129,
      surfcorePort3100,
    };
  }

  return [
    ['GET /api/overview', async (_req, res) => {
      const cfg = configStore.load();
      const persona = personaEngine.inspect('direct');
      const memory = memoryEngine.stats();
      const budget = budgetLedger.checkGate('direct');
      const qq = await qqService.status();
      const autonomous = autonomousLoop.status();
      const independence = await buildIndependenceStatus(cfg, memory);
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
        stage: resolveStageState({ configStore, dataDir, uiDir }),
        traceStats: traceHub.stats(),
      });
    }],
    ['GET /api/stage', async (_req, res) => {
      sendJson(res, 200, { ok: true, stage: resolveStageState({ configStore, dataDir, uiDir }) });
    }],
    ['POST /api/stage/import', async (req, res) => {
      const body = await readJsonBody(req, 18 * 1024 * 1024);
      const imported = importStageAsset(dataDir, { slot: body.slot, dataUrl: body.dataUrl });
      configStore.save({ ui: { stageEnabled: true } });
      traceHub.record({ channel: 'system', stage: 'info', summary: `已导入自定义${imported.slot === 'speaking' ? '说话' : '待机'}立绘（${imported.fileName}）` });
      sendJson(res, 200, { ok: true, imported, stage: resolveStageState({ configStore, dataDir, uiDir }) });
    }],
    ['POST /api/stage/clear', async (req, res) => {
      const body = await readJsonBody(req);
      const cleared = clearStageAsset(dataDir, { slot: body.slot || 'all' });
      traceHub.record({ channel: 'system', stage: 'info', summary: `已清除自定义立绘（${body.slot || 'all'}）` });
      sendJson(res, 200, { ok: true, cleared, stage: resolveStageState({ configStore, dataDir, uiDir }) });
    }],
    ['POST /api/config', async (req, res) => {
      const body = await readJsonBody(req);
      const updated = configStore.save(body);
      probeCache = { at: 0, data: null, pending: null };
      if (body.autonomous && typeof body.autonomous === 'object') {
        if (updated.autonomous?.enabled) {
          autonomousLoop.stop();
          autonomousLoop.start();
        } else if (body.autonomous.enabled === false) {
          autonomousLoop.stop({ forgetSchedule: true });
        }
      }
      traceHub.record({ channel: 'system', stage: 'info', summary: '运行配置已更新（自动备份并热生效）' });
      sendJson(res, 200, { ok: true, config: updated, secrets: configStore.getMaskedSecretsSummary(updated) });
    }],
    ['POST /api/secrets', async (req, res) => {
      const body = await readJsonBody(req);
      const result = configStore.setSecret(body.key, body.value);
      probeCache = { at: 0, data: null, pending: null };
      traceHub.record({ channel: 'system', stage: 'info', summary: `凭据已更新：${result.key}（${result.configured ? result.masked : '已清除'}）` });
      sendJson(res, 200, { ok: true, result, secrets: configStore.getMaskedSecretsSummary() });
    }],
    ['GET /api/persona/inspect', async (_req, res, urlObj) => {
      const channel = urlObj.searchParams.get('channel') || 'direct';
      const sampleQuery = urlObj.searchParams.get('query') || '';
      const info = personaEngine.inspect(channel);
      const memPreview = { text: '', items: [], mode: 'skipped', chars: 0, candidateCount: 0 };
      if (sampleQuery) {
        const { memory = {} } = configStore.load();
        const viewer = channel === 'qq_group'
          ? { includeGlobal: false, includeAllGroups: true }
          : { includeGlobal: true, privateKeys: ['direct', 'pet'] };
        const raw = await memoryEngine.recall({ query: sampleQuery, viewer, deferHeatRecord: true,
          reconsolidate: false, maxChars: channel === 'qq_group' ? 1600 : 2200 });
        const gate = gateChatMemory(raw, {}, { channel, queryText: sampleQuery, viewer,
          forbiddenTopics: memory.forbiddenTopics, doNotMention: memory.doNotMention });
        const budget = assembleContextBlocks(gatedMemoryBlocks(gate));
        Object.assign(memPreview, { text: budget.text, chars: budget.totalChars, mode: raw.mode,
          candidateCount: raw.items.length, items: raw.items.filter(it => budget.recallIds.includes(it.id)) });
      }
      const assembled = personaEngine.buildSystemPrompt({ channel, queryText: sampleQuery, memoryBlock: memPreview.text });
      sendJson(res, 200, { ok: true, inspect: info, assembled, memoryPreview: memPreview });
    }],
    ['GET /api/persona/raw', async (_req, res) => {
      sendJson(res, 200, { ok: true, ...personaEngine.getIdentityRaw() });
    }],
    ['POST /api/persona/raw', async (req, res) => {
      const body = await readJsonBody(req);
      const saved = personaEngine.saveIdentityRaw(body.content);
      const audit = personaEngine.audit();
      traceHub.record({
        channel: 'system',
        stage: 'info',
        summary: `已保存 IDENTITY.md（rev:${saved.revision} · ${saved.chars}字，已自动备份）`,
      });
      sendJson(res, 200, { ok: true, saved, audit });
    }],
    ['GET /api/traces', async (_req, res, urlObj) => {
      const channel = urlObj.searchParams.get('channel') || '';
      const stage = urlObj.searchParams.get('stage') || '';
      sendJson(res, 200, { ok: true, stats: traceHub.stats(), events: traceHub.list({ channel, stage }) });
    }],
    ['GET /api/version', async (_req, res, urlObj) => {
      const force = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('force') === '1';
      const info = await verChecker.checkForUpdates({ force });
      sendJson(res, 200, info);
    }],
  ];
}
