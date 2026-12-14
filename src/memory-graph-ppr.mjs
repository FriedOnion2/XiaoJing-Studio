/**
 * 局部 3 跳子图 PPR 与突触可塑性边权引擎（HippoRAG 2 扩容版，零第三方依赖）。
 *
 * 扩容保障：
 *   1. 直接消费进程内热缓存（graphSnapshot），在线零 SQLite 扫描、零向量 BLOB 重复解码；
 *   2. 边权融入突触可塑性：高信任加权 (1.25x) × 时间衰减 × 再巩固热度 LTP（锚点保底）；
 *   3. 种子出发有界 BFS 切出局部邻域（默认上限 900 节点、每跳每点限 Top-28 邻边），
 *      全库长到 1 万～5 万条记忆时单次 PPR 依然恒定在几毫秒内；
 *   4. 严格限定在 viewer 可见且 active 的记忆子图内，杜绝跨作用域泄密与墓碑复活。
 */
import { isValidEntity } from './memory-graph-extract.mjs';

const DIGEST_TITLE_RE = /复盘沉淀|早报|整合\d+轮|周刊/;

function dotCosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function isCompatibleModel(storedModel, queryModel) {
  const m = String(storedModel || '').trim().toLowerCase();
  const q = String(queryModel || '').trim().toLowerCase();
  if (!m || !q) return true;
  if (m === q) return true;
  return m.includes('bge-m3') && q.includes('bge-m3');
}

function bigrams(str) {
  const s = String(str || '').replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

function computeSynapseFactor(item, heat, nowMs) {
  const trustFactor = item.trustLevel === 'high' ? 1.25 : 0.85;
  const p = item.payload || {};
  const h = heat?.[item.id];
  const recallCnt = Number(p.recallCount || 0) + Number(h?.count || 0);
  const lastTouch = h?.lastAt || p.lastSeenAt || item.updatedAt || item.occurredAt;
  const ts = Date.parse(lastTouch || '');
  const ageDays = Number.isFinite(ts) && ts > 0 ? Math.max(0, (nowMs - ts) / 86_400_000) : 30;
  const recency = 0.25 + 0.75 * Math.exp(-ageDays / 60);
  const ltp = 1 + 0.22 * Math.min(1, Math.log1p(recallCnt) / 3);
  const isAnchor = item.trustLevel === 'high' && Boolean(p.pinned || p.anchor || p.firstMet);
  const plasticity = isAnchor ? Math.max(1.15, recency * ltp) : (recency * ltp);
  return trustFactor * plasticity;
}

export function runCachedLocalGraphPpr({
  graphSnapshot,
  visibleItems = [],
  directScores = new Map(),
  query = '',
  qVec = null,
  qModel = '',
  heat = {},
  nowMs = Date.now(),
  options = {},
} = {}) {
  const t0 = Date.now();
  if (!graphSnapshot?.mentionsByAgg) {
    return { expanded: new Map(), topEntities: [], seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: 0 };
  }

  const activeItems = visibleItems.filter((it) => it && it.status === 'active');
  if (!activeItems.length) {
    return { expanded: new Map(), topEntities: [], seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: 0 };
  }

  const activeById = new Map();
  const synapseById = new Map();
  const rawDf = new Map();
  const visibleMentionsByAgg = new Map();
  const visibleMentionsByEnt = new Map();

  for (const it of activeItems) {
    const aggId = String(it.id);
    activeById.set(aggId, it);
    const ms = graphSnapshot.mentionsByAgg.get(aggId);
    if (!ms || !ms.length) continue;
    synapseById.set(aggId, computeSynapseFactor(it, heat, nowMs));
    for (const m of ms) {
      rawDf.set(m.entityKey, (rawDf.get(m.entityKey) || 0) + 1);
    }
  }

  const maxHubDf = activeItems.length >= 40 ? Math.max(45, Math.floor(activeItems.length * 0.18)) : Infinity;
  const df = new Map();
  for (const [ek, cnt] of rawDf.entries()) {
    if (cnt <= maxHubDf && isValidEntity(ek)) df.set(ek, cnt);
  }
  if (!df.size) {
    return { expanded: new Map(), topEntities: [], seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: Date.now() - t0 };
  }

  for (const aggId of activeById.keys()) {
    const ms = graphSnapshot.mentionsByAgg.get(aggId);
    if (!ms) continue;
    const kept = [];
    for (const m of ms) {
      if (!df.has(m.entityKey)) continue;
      kept.push(m);
      if (!visibleMentionsByEnt.has(m.entityKey)) visibleMentionsByEnt.set(m.entityKey, []);
      visibleMentionsByEnt.get(m.entityKey).push(m);
    }
    if (kept.length) visibleMentionsByAgg.set(aggId, kept);
  }

  // 双路播种：1) Query 命中的可见实体节点；2) 单跳直接命中的可见记忆节点（排除多话题复盘广播）
  const qLow = String(query || '').normalize('NFKC').toLowerCase().trim();
  const qBi = bigrams(qLow);
  const entSeedTh = Number(options.entitySeedThreshold ?? 0.58);
  const entSeeds = [];
  for (const [ek, cnt] of df.entries()) {
    const meta = graphSnapshot.nodesByKey.get(ek);
    let lex = 0;
    if (qLow.length >= 2 && qLow.includes(ek)) {
      lex = 1.0;
    } else if (ek.length >= 3 && qBi.size >= 2) {
      const eBi = bigrams(ek);
      let hit = 0;
      for (const b of eBi) if (qBi.has(b)) hit += 1;
      const ratio = eBi.size ? hit / eBi.size : 0;
      if (ratio >= 0.5) lex = 0.65 * ratio;
    }
    let sem = 0;
    if (qVec && meta?.vec && meta.vec.length === qVec.length && isCompatibleModel(meta.model, qModel)) {
      const sim = dotCosine(qVec, meta.vec);
      if (sim >= entSeedTh) sem = sim;
    }
    const raw = Math.max(lex, sem);
    if (raw > 0) {
      const idf = 1 / Math.log2(2 + cnt);
      entSeeds.push({ key: ek, score: raw * idf });
    }
  }
  entSeeds.sort((a, b) => b.score - a.score);
  const topEntSeeds = entSeeds.slice(0, 8);

  const passageSeedWeight = Number(options.passageSeedWeight ?? 0.55);
  const topPassageSeeds = [...directScores.entries()]
    .filter(([aggId, d]) => {
      if (!visibleMentionsByAgg.has(aggId) || (d.relevance || 0) <= 0.08) return false;
      const title = String(activeById.get(aggId)?.payload?.title || '');
      return !DIGEST_TITLE_RE.test(title);
    })
    .sort((a, b) => (b[1].relevance || 0) - (a[1].relevance || 0))
    .slice(0, 5);

  if (!topEntSeeds.length && !topPassageSeeds.length) {
    return { expanded: new Map(), topEntities: [], seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: Date.now() - t0 };
  }
  return runLocalBfsAndPpr({
    t0, graphSnapshot, activeById, synapseById, df, visibleMentionsByAgg, visibleMentionsByEnt,
    topEntSeeds, topPassageSeeds, directScores, passageSeedWeight, options,
  });
}

function runLocalBfsAndPpr({
  t0,
  graphSnapshot,
  activeById,
  synonymAdj = graphSnapshot.synonymAdj,
  synapseById,
  df,
  visibleMentionsByAgg,
  visibleMentionsByEnt,
  topEntSeeds,
  topPassageSeeds,
  directScores,
  passageSeedWeight,
  options,
}) {
  const maxSteps = Math.max(2, Math.min(6, Number(options.maxGraphSteps ?? 5)));
  const maxLocalNodes = Math.max(80, Math.min(2000, Number(options.maxLocalNodes ?? 900)));
  const maxBranch = Math.max(8, Math.min(64, Number(options.maxBranchPerNode ?? 28)));

  // 预建当前可见范围内的 relation 实体邻接（仅来自当前可见 active 记忆）
  const visibleRelAdj = new Map();
  for (const aggId of visibleMentionsByAgg.keys()) {
    const rels = graphSnapshot.relationEdgesByAgg.get(aggId);
    if (!rels) continue;
    for (const r of rels) {
      if (!df.has(r.srcKey) || !df.has(r.dstKey)) continue;
      if (!visibleRelAdj.has(r.srcKey)) visibleRelAdj.set(r.srcKey, []);
      if (!visibleRelAdj.has(r.dstKey)) visibleRelAdj.set(r.dstKey, []);
      visibleRelAdj.get(r.srcKey).push({ key: r.dstKey, weight: r.weight });
      visibleRelAdj.get(r.dstKey).push({ key: r.srcKey, weight: r.weight });
    }
  }

  // 有界局部 BFS：只拉出种子 4 步（约 2~3 记忆跳）内的相关邻域，全库再大也恒定 O(1) 上界
  const localEntities = new Set();
  const localPassages = new Set();
  const queue = [];
  const totalNodes = () => localEntities.size + localPassages.size;

  for (const s of topEntSeeds) {
    if (!localEntities.has(s.key)) {
      localEntities.add(s.key);
      queue.push({ type: 'e', id: s.key, depth: 0 });
    }
  }
  for (const [aggId] of topPassageSeeds) {
    if (!localPassages.has(aggId)) {
      localPassages.add(aggId);
      queue.push({ type: 'p', id: aggId, depth: 0 });
    }
  }

  let head = 0;
  while (head < queue.length && totalNodes() < maxLocalNodes) {
    const cur = queue[head];
    head += 1;
    if (cur.depth >= maxSteps) continue;
    const nextDepth = cur.depth + 1;

    if (cur.type === 'e') {
      const mList = (visibleMentionsByEnt.get(cur.id) || [])
        .map((m) => ({ aggId: m.aggId, w: m.weight * (synapseById.get(m.aggId) || 1) }))
        .sort((a, b) => b.w - a.w)
        .slice(0, maxBranch);
      for (const item of mList) {
        if (totalNodes() >= maxLocalNodes) break;
        if (!localPassages.has(item.aggId)) {
          localPassages.add(item.aggId);
          queue.push({ type: 'p', id: item.aggId, depth: nextDepth });
        }
      }
      for (const nb of (visibleRelAdj.get(cur.id) || []).slice(0, maxBranch)) {
        if (totalNodes() >= maxLocalNodes) break;
        if (!localEntities.has(nb.key)) {
          localEntities.add(nb.key);
          queue.push({ type: 'e', id: nb.key, depth: nextDepth });
        }
      }
      for (const nb of (synonymAdj.get(cur.id) || []).slice(0, 8)) {
        if (totalNodes() >= maxLocalNodes) break;
        if (!df.has(nb.key)) continue;
        if (!localEntities.has(nb.key)) {
          localEntities.add(nb.key);
          queue.push({ type: 'e', id: nb.key, depth: nextDepth });
        }
      }
    } else {
      const eList = visibleMentionsByAgg.get(cur.id) || [];
      for (const m of eList) {
        if (totalNodes() >= maxLocalNodes) break;
        if (!localEntities.has(m.entityKey)) {
          localEntities.add(m.entityKey);
          queue.push({ type: 'e', id: m.entityKey, depth: nextDepth });
        }
      }
    }
  }

  const entityKeys = [...localEntities];
  const passageIds = [...localPassages];
  const E = entityKeys.length;
  const N = E + passageIds.length;
  const entityIndex = new Map(entityKeys.map((k, idx) => [k, idx]));
  const passageIndex = new Map(passageIds.map((id, idx) => [id, E + idx]));

  const adj = Array.from({ length: N }, () => []);
  const outWeight = new Float64Array(N);
  let edgeCount = 0;
  const addUndirected = (u, v, w) => {
    if (u == null || v == null || u === v || w <= 0) return;
    adj[u].push([v, w]);
    adj[v].push([u, w]);
    outWeight[u] += w;
    outWeight[v] += w;
    edgeCount += 1;
  };

  // 构建局部加权图：突触可塑性边权 + 单主题共现边 + 显式关系边 + 同义词边
  const passageEntityNeighbors = new Map();
  for (const aggId of passageIds) {
    const pIdx = passageIndex.get(aggId);
    const syn = synapseById.get(aggId) || 1;
    const ms = visibleMentionsByAgg.get(aggId) || [];
    const eIdxs = [];
    for (const m of ms) {
      const eIdx = entityIndex.get(m.entityKey);
      if (eIdx == null) continue;
      const idf = 1 / Math.log2(2 + (df.get(m.entityKey) || 1));
      const srcBoost = m.source === 'llm' ? 1.2 : 1.0;
      addUndirected(eIdx, pIdx, m.weight * srcBoost * idf * syn);
      eIdxs.push(eIdx);
    }
    passageEntityNeighbors.set(aggId, eIdxs);
    const title = String(activeById.get(aggId)?.payload?.title || '');
    if (eIdxs.length >= 2 && eIdxs.length <= 5 && !DIGEST_TITLE_RE.test(title)) {
      for (let i = 0; i < eIdxs.length; i += 1) {
        const idfU = 1 / Math.log2(2 + (df.get(entityKeys[eIdxs[i]]) || 1));
        for (let j = i + 1; j < eIdxs.length; j += 1) {
          const idfV = 1 / Math.log2(2 + (df.get(entityKeys[eIdxs[j]]) || 1));
          addUndirected(eIdxs[i], eIdxs[j], 0.45 * Math.min(idfU, idfV));
        }
      }
    }
  }

  for (const aggId of passageIds) {
    const rels = graphSnapshot.relationEdgesByAgg.get(aggId);
    if (!rels) continue;
    for (const r of rels) {
      addUndirected(entityIndex.get(r.srcKey), entityIndex.get(r.dstKey), (r.weight || 1) * 1.25);
    }
  }
  const synSeen = new Set();
  for (const ek of entityKeys) {
    for (const nb of (synonymAdj.get(ek) || [])) {
      if (!entityIndex.has(nb.key)) continue;
      const canon = ek < nb.key ? `${ek}|${nb.key}` : `${nb.key}|${ek}`;
      if (synSeen.has(canon)) continue;
      synSeen.add(canon);
      addUndirected(entityIndex.get(ek), entityIndex.get(nb.key), (nb.weight || 0.85) * 0.95);
    }
  }

  const p = new Float64Array(N);
  let seedSum = 0;
  let seedCount = 0;
  for (const s of topEntSeeds) {
    const idx = entityIndex.get(s.key);
    if (idx == null) continue;
    p[idx] += s.score;
    seedSum += s.score;
    seedCount += 1;
  }
  for (const [aggId, d] of topPassageSeeds) {
    const pIdx = passageIndex.get(aggId);
    if (pIdx == null) continue;
    const w = (Number(d.relevance) || 0) * passageSeedWeight;
    p[pIdx] += w;
    seedSum += w;
    seedCount += 1;
  }
  if (seedSum <= 0) {
    return { expanded: new Map(), topEntities: [], seedCount: 0, nodeCount: N, edgeCount, elapsedMs: Date.now() - t0 };
  }
  for (let i = 0; i < N; i += 1) p[i] /= seedSum;

  const damping = Math.max(0.2, Math.min(0.85, Number(options.damping ?? 0.65)));
  const iterations = Math.max(8, Math.min(30, Number(options.iterations ?? 18)));
  const teleport = 1 - damping;
  let r = Float64Array.from(p);
  let next = new Float64Array(N);
  for (let iter = 0; iter < iterations; iter += 1) {
    for (let i = 0; i < N; i += 1) next[i] = teleport * p[i];
    for (let u = 0; u < N; u += 1) {
      const ru = r[u];
      const ow = outWeight[u];
      if (ru <= 1e-10 || ow <= 0) continue;
      const share = (damping * ru) / ow;
      const nbs = adj[u];
      for (let k = 0; k < nbs.length; k += 1) next[nbs[k][0]] += share * nbs[k][1];
    }
    const tmp = r;
    r = next;
    next = tmp;
  }

  let maxSeedPpr = 0;
  let maxNewPpr = 0;
  for (let i = 0; i < passageIds.length; i += 1) {
    const score = r[E + i];
    const isDirect = p[E + i] > 0 || directScores.has(passageIds[i]);
    if (isDirect) { if (score > maxSeedPpr) maxSeedPpr = score; }
    else if (score > maxNewPpr) { maxNewPpr = score; }
  }
  const minPprScore = Number(options.minPprScore ?? 0.0025);
  const maxGraphScore = Number(options.maxGraphScore ?? 0.68);
  const expanded = new Map();
  for (let i = 0; i < passageIds.length; i += 1) {
    const aggId = passageIds[i];
    const pprScore = r[E + i];
    const isDirect = p[E + i] > 0 || directScores.has(aggId);
    const refMax = isDirect ? (maxSeedPpr || maxNewPpr) : (maxNewPpr || maxSeedPpr);
    if (!refMax || pprScore < minPprScore) continue;
    const relRatio = pprScore / refMax;
    if (!isDirect && relRatio < 0.08) continue;
    const absGain = Math.min(1, Math.sqrt(pprScore / 0.025));
    const graphScore = Math.pow(relRatio, 0.5) * absGain * maxGraphScore;
    if (graphScore <= 0.08) continue;
    const bridges = (passageEntityNeighbors.get(aggId) || [])
      .map((eIdx) => ({ label: graphSnapshot.nodesByKey.get(entityKeys[eIdx])?.label || entityKeys[eIdx], score: r[eIdx] }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((b) => b.label);
    expanded.set(aggId, { pprScore, graphScore, bridgeEntities: bridges });
  }

  const topEntities = entityKeys
    .map((ek, idx) => ({ key: ek, label: graphSnapshot.nodesByKey.get(ek)?.label || ek, score: r[idx] }))
    .filter((e) => e.score >= 0.01)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((e) => e.label);

  return { expanded, topEntities, seedCount, nodeCount: N, edgeCount, elapsedMs: Date.now() - t0 };
}
