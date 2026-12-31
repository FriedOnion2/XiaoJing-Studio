import { createRelationshipHistory } from '../relationship-history.mjs';
import { importMemoriesIncremental } from '../memory-import.mjs';
import { createDreamDiary, executeTargetedForget } from '../dream-and-forget.mjs';
import { buildLegacyCapsule, publishLegacyCapsule } from '../legacy-capsule.mjs';
import { readJsonBody, sendJson } from './http.mjs';

export function createMemoryRoutes({
  configStore, traceHub, memoryEngine, memoryVault, memoryLifecycle, personaAutonomy = null, personaEngine = null, stickerStore = null,
}) {
  const relationship = createRelationshipHistory({ dataDir: configStore.dataDir });
  const dreamDiary = createDreamDiary({
    dataDir: configStore.dataDir,
    memoryEngine,
    personaAutonomy,
    traceHub,
  });
  return [
    ['GET /api/memory/relationship', async (_req, res) => {
      sendJson(res, 200, { ok: true, ...relationship.list() });
    }],
    ['PATCH /api/memory/relationship', async (req, res) => {
      const body = await readJsonBody(req);
      const ok = relationship.update(body.id, body);
      sendJson(res, ok ? 200 : 400, { ok });
    }],
    ['DELETE /api/memory/relationship', async (_req, res, urlObj) => {
      const ok = !!relationship.remove(urlObj.searchParams.get('id'));
      sendJson(res, ok ? 200 : 404, { ok });
    }],
    ['GET /api/memory/list', async (_req, res, urlObj) => {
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
    }],
    ['GET /api/memory/timeline', async (_req, res, urlObj) => {
      const trust = urlObj.searchParams.get('trust') || 'all';
      const status = urlObj.searchParams.get('status') || 'all';
      const limit = Number(urlObj.searchParams.get('limit') || 80);
      const timeline = memoryEngine.getTimeline({ trust, status, limit });
      sendJson(res, 200, { ok: true, ...timeline });
    }],
    ['GET /api/memory/lifecycle', async (_req, res) => {
      sendJson(res, 200, { ok: true, lifecycle: memoryLifecycle.status(), vault: memoryVault.stats(), memory: memoryEngine.stats() });
    }],
    ['POST /api/memory/consolidate', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, result: await memoryLifecycle.consolidateStaging({ useLlm: Boolean(body.useLlm), forceAll: Boolean(body.forceAll) }) });
    }],
    ['POST /api/memory/archive-search', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, memoryVault.searchArchive({ query: body.query || '', limit: body.limit || 5, kind: body.kind || '' }));
    }],
    ['POST /api/memory/recall', async (req, res) => {
      const body = await readJsonBody(req);
      const channel = body.channel || 'direct';
      const viewer = channel === 'qq_group'
        ? { includeGlobal: false, groupId: body.groupId || '', includeAllGroups: !body.groupId }
        : { includeGlobal: true, privateKeys: ['direct', 'pet', ...(configStore.load().qq?.ownerQQ ? [`private:${configStore.load().qq.ownerQQ}`] : [])] };
      const result = await memoryEngine.recall({
        query: body.query || '',
        viewer,
        reconsolidate: false,
        maxChars: Number(body.maxChars) || 2200,
        limit: Number(body.limit) || 8,
      });
      sendJson(res, 200, { ok: true, result });
    }],
    ['POST /api/memory/add', async (req, res) => {
      const body = await readJsonBody(req);
      const added = memoryEngine.addMemory(body);
      traceHub.record({ channel: 'system', stage: 'info', summary: `新增连续性记忆：${added.id}` });
      sendJson(res, 200, { ok: true, added, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/action', async (req, res) => {
      const body = await readJsonBody(req);
      const resAct = memoryEngine.updateMemoryAction(body.id, body.action);
      traceHub.record({ channel: 'system', stage: 'info', summary: `记忆操作 ${body.action}：${body.id}` });
      sendJson(res, 200, { ok: true, result: resAct, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/clone-dsh', async (req, res) => {
      const body = await readJsonBody(req);
      const cloned = await memoryEngine.cloneFromDshSource(body.sourcePath || '');
      traceHub.record({
        channel: 'system',
        stage: 'info',
        summary: `已只读克隆 DSH 连续性库至独立目录（${cloned.events} 事件 · SQLite 完整性检查通过 · 快照 SHA256 ${cloned.sha256}）`,
      });
      sendJson(res, 200, { ok: true, cloned, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/import', async (req, res) => {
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
    }],
    ['POST /api/memory/rebuild-vectors', async (req, res) => {
      const body = await readJsonBody(req);
      const result = await memoryEngine.backfillVectors(Number(body.limit) || 40, {
        forceRebuild: Boolean(body.forceRebuild),
        purgeMismatch: Boolean(body.purgeMismatch),
      });
      sendJson(res, 200, { ok: true, result, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/clear-vectors', async (req, res) => {
      const body = await readJsonBody(req);
      const result = memoryEngine.purgeMismatchedVectors({
        targetModel: body.targetModel || '',
        targetDimensions: Number(body.targetDimensions || 0),
      });
      sendJson(res, 200, { ok: true, result, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/rebuild-graph', async (req, res) => {
      const body = await readJsonBody(req);
      const result = await memoryEngine.backfillGraph({
        limit: Number(body.limit) || 40,
        useLlm: false,
        rebuildSynonyms: body.rebuildSynonyms !== false,
        embedLimit: Number(body.embedLimit) || 40,
        forceFullSynonyms: Boolean(body.forceFullSynonyms),
      });
      sendJson(res, 200, { ok: true, result, stats: memoryEngine.stats() });
    }],
    ['POST /api/memory/metabolism', async (req, res) => {
      const body = await readJsonBody(req);
      const result = memoryEngine.runMetabolism({
        dedupThreshold: body.dedupThreshold,
        archiveMaxAgeDays: body.archiveMaxAgeDays,
        dedupLimit: Number(body.dedupLimit) || 40,
        archiveLimit: Number(body.archiveLimit) || 30,
      });
      sendJson(res, 200, { ok: true, result, stats: memoryEngine.stats() });
    }],
    ['GET /api/memory/dream-diary', async (_req, res, urlObj) => {
      const limit = Number(urlObj.searchParams.get('limit') || 14);
      sendJson(res, 200, { ok: true, items: dreamDiary.list(limit) });
    }],
    ['POST /api/memory/dream-diary/run', async (req, res) => {
      const body = await readJsonBody(req);
      const entry = dreamDiary.consolidateNightly({ days: Number(body.days) || 7 });
      sendJson(res, 200, { ok: true, entry, items: dreamDiary.list(10) });
    }],
    ['POST /api/memory/forget-topic', async (req, res) => {
      const body = await readJsonBody(req);
      const cfg = configStore.load();
      const result = executeTargetedForget({
        topic: body.topic || body.query || '',
        dataDir: configStore.dataDir,
        memoryEngine,
        ownerQQ: cfg.qq?.ownerQQ || '',
        traceHub,
      });
      sendJson(res, result.ok ? 200 : 400, { ...result, stats: memoryEngine.stats() });
    }],
    ['GET /api/memory/legacy/preview', async (_req, res, urlObj) => {
      const maxMemories = Number(urlObj.searchParams.get('maxMemories') || 80);
      const capsule = buildLegacyCapsule({
        configStore, personaEngine, memoryEngine, personaAutonomy, stickerStore,
        dataDir: configStore.dataDir, maxMemories, requirePublishable: urlObj.searchParams.get('requirePublishable') === 'true',
      });
      sendJson(res, 200, {
        ok: capsule.ok,
        safety: capsule.safety,
        privacyMode: capsule.privacyMode, filteredPrivateCount: capsule.filteredPrivateCount,
        stats: capsule.stats,
        exportedAt: capsule.exportedAt,
        filesPreview: Object.fromEntries(Object.entries(capsule.files).map(([k, v]) => [k, v.slice(0, 1200)])),
      });
    }],
    ['POST /api/memory/legacy/publish', async (req, res) => {
      const body = await readJsonBody(req);
      const capsule = buildLegacyCapsule({
        configStore, personaEngine, memoryEngine, personaAutonomy, stickerStore,
        requirePublishable: body.requirePublishable === true,
        dataDir: configStore.dataDir, maxMemories: Number(body.maxMemories) || 80,
      });
      const result = await publishLegacyCapsule({
        capsule,
        dataDir: configStore.dataDir,
        publicGist: body.publicGist !== false,
        dryRun: body.dryRun !== false,
      });
      if (result.ok && !result.dryRun) {
        traceHub.record({
          channel: 'memory',
          stage: 'info',
          summary: `公开记忆胶囊已发布至 GitHub Gist（${result.stats.memories} 条核心记忆）：${result.url}`,
        });
      }
      sendJson(res, result.ok ? 200 : 400, result);
    }],
  ];
}
