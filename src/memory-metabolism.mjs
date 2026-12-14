/**
 * 记忆库长期扩容新陈代谢引擎（零外部依赖，严格遵守事件溯源与高低信任红线）。
 *
 * 两大机制防止万级记忆膨胀退化：
 *   1. consolidateLowTrustDuplicates：对同作用域低信任外源探索卡片按 BGE 向量做语义去重，
 *      保留最新/信息量最高的一条，将其余重复抓包标记为 memory.superseded 并移出热图谱；
 *   2. autoArchiveStaleLowTrust：将超过阈值天数（默认 60 天）、从未被唤起、低重要度的
 *      低信任外源卡片自动转入 memory.archived（移出热图谱但仍可高相似唤起）。
 *      硬红线：高信任记忆与锚点绝不被自动去重或自动归档。
 */
import crypto from 'node:crypto';
import { removeMemoryGraph } from './memory-graph.mjs';

const DEDUP_LOW_TRUST_CHANNELS = new Set([
  'curiosity_explore',
  'web',
  'explore',
  'interest_loop',
  'bili',
  'consolidation_untrusted',
  'external',
]);

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function normImportance100(payload, confidence = 0.5) {
  const raw = Number(payload?.importance);
  if (Number.isFinite(raw)) return raw > 1 ? raw : raw * 100;
  return (Number(confidence) || 0.5) * 100;
}

function appendLifecycleEvent(db, item, eventType, payload, attribution) {
  const base = db.prepare('SELECT * FROM events WHERE aggregate_id = ? ORDER BY seq ASC LIMIT 1').get(item.id);
  if (!base) return false;
  const eventId = `evt-${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO events (
      event_id, idempotency_key, aggregate_id, aggregate_type, event_type,
      visibility, platform, scope_key, recorded_at, occurred_at,
      source_json, confidence, payload_json, supersedes_json, causation_id,
      trust_level, source_channel
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId, null, item.id, base.aggregate_type, eventType,
    base.visibility, base.platform, base.scope_key, nowIso, nowIso,
    JSON.stringify({
      kind: 'metabolism',
      trustLevel: 'low',
      channel: item.sourceChannel || base.source_channel || 'curiosity_explore',
      ref: 'xiaojing-client',
      attribution,
      occurredAt: nowIso,
    }),
    Number(base.confidence ?? 0.7),
    JSON.stringify(payload || {}),
    '[]',
    null,
    'low',
    item.sourceChannel || base.source_channel || 'curiosity_explore',
  );
  return true;
}

/** 低信任外源探索卡片语义去重（仅同域同模型比较，保留最新且内容更完整的一条） */
export function consolidateLowTrustDuplicatesOnDb(db, {
  activeItems = [],
  vectorsById = new Map(),
  threshold = 0.90,
  sameTitleThreshold = 0.84,
  maxSuperseded = 40,
} = {}) {
  const th = Math.max(0.75, Math.min(0.99, Number(threshold) || 0.90));
  const titleTh = Math.max(0.70, Math.min(th, Number(sameTitleThreshold) || 0.84));
  const cap = Math.max(1, Math.min(200, Number(maxSuperseded) || 40));

  const byBucket = new Map();
  for (const it of activeItems) {
    if (it.status !== 'active' || it.trustLevel !== 'low') continue;
    const ch = String(it.sourceChannel || it.source?.kind || '').toLowerCase();
    if (!DEDUP_LOW_TRUST_CHANNELS.has(ch)) continue;
    const vEntry = vectorsById.get(it.id);
    if (!vEntry?.vec) continue;
    const bucketKey = `${it.scope?.visibility || ''}|${it.scope?.key || ''}|${vEntry.model || ''}`;
    if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
    byBucket.get(bucketKey).push({ item: it, vec: vEntry.vec });
  }

  const supersededIds = new Set();
  const pairs = [];
  for (const list of byBucket.values()) {
    if (list.length < 2) continue;
    // 最新优先；同日时正文更长者优先保留
    list.sort((a, b) => {
      const ta = Date.parse(a.item.updatedAt || a.item.occurredAt || 0) || 0;
      const tb = Date.parse(b.item.updatedAt || b.item.occurredAt || 0) || 0;
      if (Math.abs(tb - ta) > 3_600_000) return tb - ta;
      return String(b.item.payload?.text || '').length - String(a.item.payload?.text || '').length;
    });

    for (let i = 0; i < list.length && pairs.length < cap; i += 1) {
      const keeper = list[i];
      if (supersededIds.has(keeper.item.id)) continue;
      const kTitle = String(keeper.item.payload?.title || '').trim().toLowerCase();
      for (let j = i + 1; j < list.length && pairs.length < cap; j += 1) {
        const cand = list[j];
        if (supersededIds.has(cand.item.id)) continue;
        const sim = cosine(keeper.vec, cand.vec);
        const cTitle = String(cand.item.payload?.title || '').trim().toLowerCase();
        const sameSpecificTitle = Boolean(kTitle && kTitle === cTitle && kTitle.startsWith('自由探索：'));
        if (sim >= th || (sameSpecificTitle && sim >= titleTh)) {
          supersededIds.add(cand.item.id);
          pairs.push({ dup: cand.item, keeperId: keeper.item.id, sim: Number(sim.toFixed(4)) });
        }
      }
    }
  }

  let supersededCount = 0;
  for (const p of pairs) {
    if (appendLifecycleEvent(db, p.dup, 'memory.superseded', {
      supersededBy: p.keeperId,
      reason: 'low_trust_semantic_dedup',
      similarity: p.sim,
    }, 'semantic_dedup')) {
      removeMemoryGraph(db, p.dup.id);
      supersededCount += 1;
    }
  }
  return { checkedBuckets: byBucket.size, supersededCount, pairs: pairs.map((p) => ({ id: p.dup.id, keeperId: p.keeperId, sim: p.sim })) };
}

/** 睡眠期自动冷归档：仅针对超龄、零召回、低重要度的低信任外源卡片，绝不碰高信任记忆与锚点 */
export function autoArchiveStaleLowTrustOnDb(db, {
  activeItems = [],
  heat = {},
  maxAgeDays = 60,
  maxImportance = 55,
  limit = 30,
  nowMs = Date.now(),
} = {}) {
  const ageCutoffMs = Math.max(7, Number(maxAgeDays) || 60) * 86_400_000;
  const impCap = Math.max(10, Math.min(80, Number(maxImportance) || 55));
  const cap = Math.max(1, Math.min(100, Number(limit) || 30));

  const stale = [];
  for (const it of activeItems) {
    if (it.status !== 'active' || it.trustLevel !== 'low') continue;
    const p = it.payload || {};
    if (p.pinned || p.anchor || p.firstMet) continue;
    const imp = normImportance100(p, it.confidence);
    if (imp > impCap) continue;
    const h = heat?.[it.id];
    const recallCnt = Number(p.recallCount || 0) + Number(h?.count || 0);
    if (recallCnt > 0) continue;
    const ts = Date.parse(h?.lastAt || p.lastSeenAt || it.updatedAt || it.occurredAt || '');
    if (!Number.isFinite(ts) || (nowMs - ts) < ageCutoffMs) continue;
    stale.push({ item: it, ts });
  }
  stale.sort((a, b) => a.ts - b.ts);

  let archivedCount = 0;
  const archivedIds = [];
  for (const entry of stale.slice(0, cap)) {
    if (appendLifecycleEvent(db, entry.item, 'memory.archived', {
      archivedReason: 'stale_low_trust_auto_archive',
    }, 'auto_archive')) {
      removeMemoryGraph(db, entry.item.id);
      archivedCount += 1;
      archivedIds.push(entry.item.id);
    }
  }
  return { candidates: stale.length, archivedCount, archivedIds };
}
