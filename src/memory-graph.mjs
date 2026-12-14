/**
 * HippoRAG 2 启发式双层记忆图谱与作用域隔离 PPR 引擎（零第三方依赖，复用 node:sqlite）。
 *
 * 设计原则：
 *   1. 纯旁路表（memory_graph_nodes / memory_graph_mentions / memory_graph_edges），
 *      不改动原 events / terms / continuity_vectors 表结构与事件溯源语义；
 *   2. 严格作用域与墓碑隔离：在线 PPR 仅在当前 viewer 可见且 active 的记忆子图上运行，
 *      群聊绝不可能跨边激活私域节点，forgotten/superseded 节点自动排除；
 *   3. 零在线 LLM：在线召回仅用已算好的 query 向量 + 实体命中 + 单跳种子跑内存 PPR（约 2~5ms），
 *      OpenIE 实体/关系抽取只在离线睡眠期或显式补建时执行。
 */
import {
  extractHeuristicGraph,
  extractGraphWithLlm,
  isValidEntity,
  normalizeEntityLabel,
  OPAQUE_ID_RE,
  toEntityKey,
} from './memory-graph-extract.mjs';

function normalizeVec(arr) {
  const v = Float32Array.from(arr);
  let normSq = 0;
  for (let i = 0; i < v.length; i += 1) normSq += v[i] * v[i];
  const norm = Math.sqrt(normSq);
  if (!norm || !Number.isFinite(norm)) return null;
  for (let i = 0; i < v.length; i += 1) v[i] /= norm;
  return v;
}

function decodeVec(bytes, dims) {
  if (!bytes || !dims) return null;
  const buf = Buffer.from(bytes);
  if (buf.byteLength !== Number(dims) * 4) return null;
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return normalizeVec(new Float32Array(copy));
}

function dotCosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

export function ensureGraphSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_graph_nodes (
      entity_key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'entity',
      model TEXT,
      dimensions INTEGER,
      vector BLOB,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_graph_mentions (
      aggregate_id TEXT NOT NULL,
      entity_key TEXT NOT NULL REFERENCES memory_graph_nodes(entity_key) ON DELETE CASCADE,
      weight REAL NOT NULL DEFAULT 1.0,
      source TEXT NOT NULL DEFAULT 'heuristic',
      updated_at TEXT NOT NULL,
      PRIMARY KEY(aggregate_id, entity_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS mgm_entity_agg ON memory_graph_mentions(entity_key, aggregate_id);
    CREATE TABLE IF NOT EXISTS memory_graph_edges (
      src_key TEXT NOT NULL REFERENCES memory_graph_nodes(entity_key) ON DELETE CASCADE,
      dst_key TEXT NOT NULL REFERENCES memory_graph_nodes(entity_key) ON DELETE CASCADE,
      edge_type TEXT NOT NULL,
      relation TEXT NOT NULL DEFAULT '',
      weight REAL NOT NULL DEFAULT 1.0,
      aggregate_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY(src_key, dst_key, edge_type, aggregate_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS mge_dst ON memory_graph_edges(dst_key, edge_type);
    CREATE INDEX IF NOT EXISTS mge_agg ON memory_graph_edges(aggregate_id);
  `);
}

function loadKnownEntityLabels(db) {
  try {
    return db.prepare('SELECT entity_key, label FROM memory_graph_nodes').all();
  } catch {
    return [];
  }
}

/** 将一条记忆的实体与三元组写入旁路图谱，同时按正文精确匹配已有实体建立跨记忆连边 */
export function upsertMemoryGraph(db, aggregateId, graphData, { fullText = '', knownNodes = null } = {}) {
  const aggId = String(aggregateId || '').trim();
  if (!aggId) return { entities: 0, triples: 0 };
  const nowIso = new Date().toISOString();
  const source = graphData?.source === 'llm' ? 'llm' : 'heuristic';

  const entityMap = new Map();
  for (const e of (graphData?.entities || [])) {
    const label = normalizeEntityLabel(e?.label || e);
    if (!isValidEntity(label)) continue;
    const key = toEntityKey(label);
    if (!key) continue;
    const w = Number.isFinite(Number(e?.weight)) ? Number(e.weight) : 1.0;
    const prev = entityMap.get(key);
    if (!prev || w > prev.weight) entityMap.set(key, { key, label, weight: w });
  }

  // 跨记忆实体对齐：扫描已有已核验实体（不引入新噪声节点，只把正文明确提到的已知概念连起来）
  const lowText = String(fullText || '').normalize('NFKC').toLowerCase();
  if (lowText.length >= 6) {
    const known = Array.isArray(knownNodes) ? knownNodes : loadKnownEntityLabels(db);
    let extra = 0;
    for (const row of known) {
      if (extra >= 10) break;
      const k = String(row.entity_key || '');
      if (!k || entityMap.has(k)) continue;
      const hasCjk = /[\u4e00-\u9fff]/.test(k);
      if (hasCjk ? k.length < 2 : k.length < 4) continue;
      if (lowText.includes(k)) {
        entityMap.set(k, { key: k, label: String(row.label || k), weight: 0.95 });
        extra += 1;
      }
    }
  }

  const upsertNode = db.prepare(`
    INSERT INTO memory_graph_nodes(entity_key, label, kind, updated_at)
    VALUES (?, ?, 'entity', ?)
    ON CONFLICT(entity_key) DO UPDATE SET
      label = CASE WHEN length(excluded.label) > length(memory_graph_nodes.label) THEN excluded.label ELSE memory_graph_nodes.label END,
      updated_at = excluded.updated_at
  `);
  const upsertMention = db.prepare(`
    INSERT OR REPLACE INTO memory_graph_mentions(aggregate_id, entity_key, weight, source, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const upsertEdge = db.prepare(`
    INSERT OR REPLACE INTO memory_graph_edges(src_key, dst_key, edge_type, relation, weight, aggregate_id, updated_at)
    VALUES (?, ?, 'relation', ?, ?, ?, ?)
  `);

  // LLM 升级或重抽时清掉该条记忆旧的 mentions 与 relation edges（不影响其他记忆与同义边）
  db.prepare('DELETE FROM memory_graph_mentions WHERE aggregate_id = ?').run(aggId);
  db.prepare("DELETE FROM memory_graph_edges WHERE edge_type = 'relation' AND aggregate_id = ?").run(aggId);

  for (const e of entityMap.values()) {
    upsertNode.run(e.key, e.label, nowIso);
    upsertMention.run(aggId, e.key, e.weight, source, nowIso);
  }

  let tripleCount = 0;
  for (const t of (graphData?.triples || [])) {
    const sk = String(t?.srcKey || '').trim().toLowerCase();
    const ok = String(t?.dstKey || '').trim().toLowerCase();
    if (!sk || !ok || sk === ok || !entityMap.has(sk) || !entityMap.has(ok)) continue;
    const rel = String(t?.relation || '相关').slice(0, 16);
    const w = Number.isFinite(Number(t?.weight)) ? Number(t.weight) : 1.0;
    upsertEdge.run(sk, ok, rel, w, aggId, nowIso);
    tripleCount += 1;
  }
  return { entities: entityMap.size, triples: tripleCount, source };
}

export function removeMemoryGraph(db, aggregateId) {
  const aggId = String(aggregateId || '').trim();
  if (!aggId) return;
  try {
    db.prepare('DELETE FROM memory_graph_mentions WHERE aggregate_id = ?').run(aggId);
    db.prepare("DELETE FROM memory_graph_edges WHERE edge_type = 'relation' AND aggregate_id = ?").run(aggId);
  } catch {}
}

export function getGraphStats(db) {
  try {
    const nodes = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_graph_nodes').get()?.c || 0);
    const embeddedNodes = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_graph_nodes WHERE vector IS NOT NULL').get()?.c || 0);
    const mentions = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_graph_mentions').get()?.c || 0);
    const indexedMemories = Number(db.prepare('SELECT COUNT(DISTINCT aggregate_id) AS c FROM memory_graph_mentions').get()?.c || 0);
    const llmIndexedMemories = Number(db.prepare("SELECT COUNT(DISTINCT aggregate_id) AS c FROM memory_graph_mentions WHERE source = 'llm'").get()?.c || 0);
    const relationEdges = Number(db.prepare("SELECT COUNT(*) AS c FROM memory_graph_edges WHERE edge_type = 'relation'").get()?.c || 0);
    const synonymEdges = Number(db.prepare("SELECT COUNT(*) AS c FROM memory_graph_edges WHERE edge_type = 'synonym'").get()?.c || 0);
    return { nodes, embeddedNodes, mentions, indexedMemories, llmIndexedMemories, relationEdges, synonymEdges };
  } catch {
    return { nodes: 0, embeddedNodes: 0, mentions: 0, indexedMemories: 0, llmIndexedMemories: 0, relationEdges: 0, synonymEdges: 0 };
  }
}

export function selectUnembeddedGraphNodes(db, limit = 40, targetModel = '') {
  const cap = Math.max(1, Math.min(500, Number(limit) || 40));
  const m = String(targetModel || '').trim().toLowerCase();
  // 优先给高频有区分度（且非不透明ID）的实体算向量，最大化同义边与在线种子覆盖率
  const rows = db.prepare(`
    SELECT n.entity_key, n.label, n.model, n.dimensions, COUNT(m.aggregate_id) AS df
    FROM memory_graph_nodes n
    LEFT JOIN memory_graph_mentions m ON m.entity_key = n.entity_key
    GROUP BY n.entity_key
    ORDER BY df DESC, n.updated_at DESC
  `).all();
  const out = [];
  for (const r of rows) {
    if (out.length >= cap) break;
    const key = String(r.entity_key || '');
    if (!key || OPAQUE_ID_RE.test(key) || !isValidEntity(r.label)) continue;
    const rm = String(r.model || '').trim().toLowerCase();
    const missing = !r.dimensions || (m && rm && rm !== m && !(m.includes('bge-m3') && rm.includes('bge-m3')));
    if (missing) out.push({ key, label: String(r.label) });
  }
  return out;
}

export function saveGraphNodeVectors(db, entries = []) {
  if (!Array.isArray(entries) || !entries.length) return 0;
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE memory_graph_nodes
    SET model = ?, dimensions = ?, vector = ?, updated_at = ?
    WHERE entity_key = ?
  `);
  let updated = 0;
  for (const e of entries) {
    if (!e?.key || !e?.vector) continue;
    const vec = e.vector instanceof Float32Array ? e.vector : normalizeVec(e.vector);
    if (!vec) continue;
    const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    stmt.run(String(e.model || ''), vec.length, blob, nowIso, String(e.key));
    updated += 1;
  }
  return updated;
}

/**
 * 基于已有节点向量构建双向同义词边（Synonymy Edges）。
 * 当传入 incrementalKeys 时仅计算 O(k * N) 增量新边，避免万级节点下 O(N^2) 全量重算卡顿。
 */
export function rebuildSynonymEdgesOnDb(db, {
  synThreshold = 0.82,
  maxNeighbors = 5,
  targetModel = '',
  incrementalKeys = null,
} = {}) {
  const rows = db.prepare('SELECT entity_key, model, dimensions, vector FROM memory_graph_nodes WHERE vector IS NOT NULL').all();
  const tm = String(targetModel || '').trim().toLowerCase();
  const nodes = [];
  for (const r of rows) {
    const key = String(r.entity_key || '');
    if (!key || OPAQUE_ID_RE.test(key)) continue;
    const rm = String(r.model || '').trim().toLowerCase();
    if (tm && rm && rm !== tm && !(tm.includes('bge-m3') && rm.includes('bge-m3'))) continue;
    const vec = decodeVec(r.vector, r.dimensions);
    if (!vec) continue;
    nodes.push({ key, vec });
  }
  const nowIso = new Date().toISOString();
  const incSet = Array.isArray(incrementalKeys) && incrementalKeys.length > 0
    ? new Set(incrementalKeys.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean))
    : null;

  if (!incSet) {
    db.prepare("DELETE FROM memory_graph_edges WHERE edge_type = 'synonym'").run();
  }
  if (nodes.length < 2) return { nodesChecked: nodes.length, synonymEdges: 0, incremental: Boolean(incSet) };

  const threshold = Math.max(0.65, Math.min(0.98, Number(synThreshold) || 0.82));
  const topK = Math.max(1, Math.min(10, Number(maxNeighbors) || 5));
  const best = new Map();

  if (incSet) {
    // O(k * N) 增量模式：仅为新增/更新向量的节点重算同义邻居
    const delStmt = db.prepare("DELETE FROM memory_graph_edges WHERE edge_type = 'synonym' AND (src_key = ? OR dst_key = ?)");
    for (const k of incSet) delStmt.run(k, k);
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      if (!incSet.has(a.key)) continue;
      for (let j = 0; j < nodes.length; j += 1) {
        if (i === j) continue;
        const b = nodes[j];
        if (a.vec.length !== b.vec.length) continue;
        const sim = dotCosine(a.vec, b.vec);
        if (sim < threshold) continue;
        if (!best.has(a.key)) best.set(a.key, []);
        best.get(a.key).push({ key: b.key, sim });
      }
    }
  } else {
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j += 1) {
        const b = nodes[j];
        if (a.vec.length !== b.vec.length) continue;
        const sim = dotCosine(a.vec, b.vec);
        if (sim < threshold) continue;
        if (!best.has(a.key)) best.set(a.key, []);
        if (!best.has(b.key)) best.set(b.key, []);
        best.get(a.key).push({ key: b.key, sim });
        best.get(b.key).push({ key: a.key, sim });
      }
    }
  }

  const insert = db.prepare(`
    INSERT OR REPLACE INTO memory_graph_edges(src_key, dst_key, edge_type, relation, weight, aggregate_id, updated_at)
    VALUES (?, ?, 'synonym', '同义', ?, '', ?)
  `);
  const pairSeen = new Set();
  let count = 0;
  for (const [src, list] of best.entries()) {
    list.sort((x, y) => y.sim - x.sim);
    for (const nb of list.slice(0, topK)) {
      const canon = src < nb.key ? `${src}|${nb.key}` : `${nb.key}|${src}`;
      if (pairSeen.has(canon)) continue;
      pairSeen.add(canon);
      insert.run(src < nb.key ? src : nb.key, src < nb.key ? nb.key : src, Number(nb.sim.toFixed(4)), nowIso);
      count += 1;
    }
  }
  const totalSyn = Number(db.prepare("SELECT COUNT(*) AS c FROM memory_graph_edges WHERE edge_type = 'synonym'").get()?.c || count);
  return { nodesChecked: nodes.length, synonymEdges: totalSyn, addedEdges: count, incremental: Boolean(incSet) };
}

export { extractHeuristicGraph, extractGraphWithLlm };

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

/**
 * 在当前 viewer 可见且 active 的记忆子图内执行 HippoRAG 2 风格双路播种 PPR。
 * 严格零在线 LLM 调用，绝不跨作用域或复活墓碑/替代记忆。
 */
export function runScopedGraphPpr(db, {
  visibleItems = [],
  directScores = new Map(),
  query = '',
  qVec = null,
  qModel = '',
  options = {},
} = {}) {
  const t0 = Date.now();
  const activeItems = visibleItems.filter((it) => it && it.status === 'active');
  if (!activeItems.length) {
    return { expanded: new Map(), seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: 0 };
  }

  const activeIds = activeItems.map((it) => String(it.id));
  const activeSet = new Set(activeIds);
  const mentions = [];
  for (let i = 0; i < activeIds.length; i += 400) {
    const chunk = activeIds.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    try {
      const rows = db.prepare(`SELECT aggregate_id, entity_key, weight FROM memory_graph_mentions WHERE aggregate_id IN (${ph})`).all(...chunk);
      for (const r of rows) mentions.push(r);
    } catch {
      return { expanded: new Map(), seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: Date.now() - t0 };
    }
  }
  if (!mentions.length) {
    return { expanded: new Map(), seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: Date.now() - t0 };
  }

  const rawDf = new Map();
  for (const m of mentions) {
    const ek = String(m.entity_key);
    rawDf.set(ek, (rawDf.get(ek) || 0) + 1);
  }
  // 过滤过泛超级枢纽与噪声实体（仅屏蔽真正泛化到 >18% 且 >45 条记忆的通用词，保留核心高频兴趣主题并由 IDF 平滑降权）
  const maxHubDf = activeIds.length >= 40 ? Math.max(45, Math.floor(activeIds.length * 0.18)) : Infinity;
  const df = new Map();
  for (const [ek, cnt] of rawDf.entries()) {
    if (cnt > maxHubDf) continue;
    if (!isValidEntity(ek)) continue;
    df.set(ek, cnt);
  }
  if (!df.size) {
    return { expanded: new Map(), seedCount: 0, nodeCount: 0, edgeCount: 0, elapsedMs: Date.now() - t0 };
  }
  const filteredMentions = mentions.filter((m) => df.has(String(m.entity_key)));
  const entityKeys = [...df.keys()];
  const entityKeySet = new Set(entityKeys);
  const entityIndex = new Map(entityKeys.map((k, idx) => [k, idx]));
  const E = entityKeys.length;
  const passageIds = [...new Set(filteredMentions.map((m) => String(m.aggregate_id)))];
  const passageIndex = new Map(passageIds.map((id, idx) => [id, E + idx]));
  const N = E + passageIds.length;

  // 拉取可见实体节点的 label 与向量
  const entityMeta = new Map();
  for (let i = 0; i < entityKeys.length; i += 400) {
    const chunk = entityKeys.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT entity_key, label, model, dimensions, vector FROM memory_graph_nodes WHERE entity_key IN (${ph})`).all(...chunk);
    for (const r of rows) {
      const vec = (qVec && r.vector && isCompatibleModel(r.model, qModel)) ? decodeVec(r.vector, r.dimensions) : null;
      entityMeta.set(String(r.entity_key), {
        label: String(r.label || r.entity_key),
        vec: (vec && vec.length === qVec?.length) ? vec : null,
      });
    }
  }

  // 构建严格作用域内的无向加权邻接表
  const adj = Array.from({ length: N }, () => []);
  const outWeight = new Float64Array(N);
  let edgeCount = 0;
  const addUndirected = (u, v, w) => {
    if (u === v || w <= 0) return;
    adj[u].push([v, w]);
    adj[v].push([u, w]);
    outWeight[u] += w;
    outWeight[v] += w;
    edgeCount += 1;
  };

  const passageEntityNeighbors = new Map();
  for (const m of filteredMentions) {
    const ek = String(m.entity_key);
    const aggId = String(m.aggregate_id);
    const eIdx = entityIndex.get(ek);
    const pIdx = passageIndex.get(aggId);
    if (eIdx == null || pIdx == null) continue;
    const idf = 1 / Math.log2(2 + (df.get(ek) || 1));
    const w = (Number(m.weight) || 1) * idf;
    addUndirected(eIdx, pIdx, w);
    if (!passageEntityNeighbors.has(aggId)) passageEntityNeighbors.set(aggId, []);
    passageEntityNeighbors.get(aggId).push(eIdx);
  }

  // 同一条单主题记忆内共现的核心实体建立轻量关联边（跳过多话题汇总/复盘记忆，避免把当天无关话题粘在一起）
  const activeTitleById = new Map(activeItems.map((it) => [String(it.id), String(it.payload?.title || '')]));
  const DIGEST_TITLE_RE = /复盘沉淀|早报|整合\d+轮|周刊/;
  for (const [aggId, eList] of passageEntityNeighbors.entries()) {
    if (eList.length < 2 || eList.length > 5) continue;
    if (DIGEST_TITLE_RE.test(activeTitleById.get(aggId) || '')) continue;
    for (let i = 0; i < eList.length; i += 1) {
      const u = eList[i];
      const idfU = 1 / Math.log2(2 + (df.get(entityKeys[u]) || 1));
      for (let j = i + 1; j < eList.length; j += 1) {
        const v = eList[j];
        const idfV = 1 / Math.log2(2 + (df.get(entityKeys[v]) || 1));
        addUndirected(u, v, 0.45 * Math.min(idfU, idfV));
      }
    }
  }

  // 仅加载来源于当前可见 active 记忆的 relation 边，以及两端都在可见实体集内的 synonym 边
  for (let i = 0; i < activeIds.length; i += 400) {
    const chunk = activeIds.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT src_key, dst_key, weight FROM memory_graph_edges WHERE edge_type = 'relation' AND aggregate_id IN (${ph})`).all(...chunk);
    for (const r of rows) {
      const u = entityIndex.get(String(r.src_key));
      const v = entityIndex.get(String(r.dst_key));
      if (u != null && v != null) addUndirected(u, v, (Number(r.weight) || 1) * 1.15);
    }
  }
  const synRows = db.prepare("SELECT src_key, dst_key, weight FROM memory_graph_edges WHERE edge_type = 'synonym'").all();
  for (const r of synRows) {
    const sk = String(r.src_key);
    const dk = String(r.dst_key);
    if (!entityKeySet.has(sk) || !entityKeySet.has(dk)) continue;
    addUndirected(entityIndex.get(sk), entityIndex.get(dk), (Number(r.weight) || 0.85) * 0.95);
  }

  // 双路播种：1) Query 命中的实体节点；2) 单跳检索命中的高分记忆节点
  const qLow = String(query || '').normalize('NFKC').toLowerCase().trim();
  const qBi = bigrams(qLow);
  const entSeedTh = Number(options.entitySeedThreshold ?? 0.58);
  const entCandidates = [];
  for (let i = 0; i < E; i += 1) {
    const ek = entityKeys[i];
    const meta = entityMeta.get(ek);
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
    if (qVec && meta?.vec) {
      const sim = dotCosine(qVec, meta.vec);
      if (sim >= entSeedTh) sem = sim;
    }
    const raw = Math.max(lex, sem);
    if (raw > 0) {
      const idf = 1 / Math.log2(2 + (df.get(ek) || 1));
      entCandidates.push({ idx: i, score: raw * idf });
    }
  }
  entCandidates.sort((a, b) => b.score - a.score);

  const p = new Float64Array(N);
  let seedSum = 0;
  let seedCount = 0;
  for (const c of entCandidates.slice(0, 8)) {
    p[c.idx] += c.score;
    seedSum += c.score;
    seedCount += 1;
  }

  const passageSeedWeight = Number(options.passageSeedWeight ?? 0.55);
  const directList = [...directScores.entries()]
    .filter(([aggId, d]) => passageIndex.has(aggId) && (d.relevance || 0) >= 0.10 && !DIGEST_TITLE_RE.test(activeTitleById.get(aggId) || ''))
    .sort((a, b) => (b[1].relevance || 0) - (a[1].relevance || 0))
    .slice(0, 5);
  for (const [aggId, d] of directList) {
    const pIdx = passageIndex.get(aggId);
    const w = (Number(d.relevance) || 0) * passageSeedWeight;
    p[pIdx] += w;
    seedSum += w;
    seedCount += 1;
  }
  if (seedSum <= 0) {
    return { expanded: new Map(), seedCount: 0, nodeCount: N, edgeCount, elapsedMs: Date.now() - t0 };
  }
  for (let i = 0; i < N; i += 1) p[i] /= seedSum;

  // 幂迭代个性化 PageRank
  const damping = Math.max(0.2, Math.min(0.85, Number(options.damping ?? 0.65)));
  const iterations = Math.max(8, Math.min(35, Number(options.iterations ?? 20)));
  let r = Float64Array.from(p);
  let next = new Float64Array(N);
  const teleport = 1 - damping;
  for (let iter = 0; iter < iterations; iter += 1) {
    for (let i = 0; i < N; i += 1) next[i] = teleport * p[i];
    for (let u = 0; u < N; u += 1) {
      const ru = r[u];
      const ow = outWeight[u];
      if (ru <= 1e-10 || ow <= 0) continue;
      const share = (damping * ru) / ow;
      const nbs = adj[u];
      for (let k = 0; k < nbs.length; k += 1) {
        next[nbs[k][0]] += share * nbs[k][1];
      }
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
    if (isDirect) {
      if (score > maxSeedPpr) maxSeedPpr = score;
    } else if (score > maxNewPpr) {
      maxNewPpr = score;
    }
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
    const nbs = passageEntityNeighbors.get(aggId) || [];
    const bridges = nbs
      .map((eIdx) => ({ label: entityMeta.get(entityKeys[eIdx])?.label || entityKeys[eIdx], score: r[eIdx] }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((b) => b.label);
    expanded.set(aggId, { pprScore, graphScore, bridgeEntities: bridges });
  }
  return { expanded, seedCount, nodeCount: N, edgeCount, elapsedMs: Date.now() - t0 };
}
