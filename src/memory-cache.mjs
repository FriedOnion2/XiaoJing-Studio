/**
 * 记忆引擎进程内只读热缓存（基于 SQLite 变更指纹，兼容 WAL 多进程并发）。
 *
 * 解决扩容痛点：
 *   避免每次 recall() 全表读 events、重复 JSON 投影、重复中文 2-gram 分词、
 *   重复解码数千条 1024 维 Float32 向量与重复加载图谱表；
 *   库无变更时单次指纹校验 < 0.2ms，1 万～5 万条记忆下依然维持毫秒级响应。
 */
import path from 'node:path';

export function matchesViewerScope(scope = {}, viewer = {}) {
  const vis = String(scope?.visibility || '');
  const key = String(scope?.key ?? '');
  if (viewer.includeGlobal !== false && (vis === 'self' || vis === 'public')) return true;
  if (vis === 'private' && Array.isArray(viewer.privateKeys)) {
    for (const k of viewer.privateKeys) {
      const clean = String(k || '').trim();
      if (clean && clean === key) return true;
    }
  }
  if (vis === 'group') {
    if (viewer.includeAllGroups) return true;
    const gid = viewer.groupId ? String(viewer.groupId).replace(/^group:/, '').trim() : '';
    if (gid && key === gid) return true;
  }
  return false;
}

function readDbFingerprint(db, includeVectors = true) {
  const ev = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq, COUNT(*) AS cnt FROM events').get() || {};
  let vecCnt = 0;
  let vecTs = '';
  if (includeVectors) {
    try {
      const vr = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS ts FROM continuity_vectors").get();
      vecCnt = Number(vr?.cnt || 0);
      vecTs = String(vr?.ts || '');
    } catch {}
  }
  let gNodes = 0;
  let gNodeTs = '';
  let gMentions = 0;
  let gEdges = 0;
  let gEdgeTs = '';
  try {
    const nr = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS ts FROM memory_graph_nodes").get();
    const mr = db.prepare('SELECT COUNT(*) AS cnt FROM memory_graph_mentions').get();
    const er = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS ts FROM memory_graph_edges").get();
    gNodes = Number(nr?.cnt || 0);
    gNodeTs = String(nr?.ts || '');
    gMentions = Number(mr?.cnt || 0);
    gEdges = Number(er?.cnt || 0);
    gEdgeTs = String(er?.ts || '');
  } catch {}
  return `${Number(ev.maxSeq || 0)}|${Number(ev.cnt || 0)}|${vecCnt}|${vecTs}|${gNodes}|${gNodeTs}|${gMentions}|${gEdges}|${gEdgeTs}`;
}

export function createMemorySnapshotCache() {
  let cached = null;

  function invalidate() {
    cached = null;
  }

  function getSnapshot(db, dbFile, {
    decodeEventRow,
    projectMemoryEvents,
    itemText,
    tokenize,
    decodeVector,
    needVectors = true,
  }) {
    const normFile = path.resolve(String(dbFile || ''));
    const fp = readDbFingerprint(db, needVectors);
    const loadVectors = () => {
      const map = new Map();
      try {
        const vecRows = db.prepare('SELECT aggregate_id, model, dimensions, vector FROM continuity_vectors').all();
        for (const r of vecRows) {
          const vec = decodeVector(r.vector, r.dimensions);
          if (vec) map.set(String(r.aggregate_id), { model: String(r.model || ''), vec });
        }
      } catch {}
      return map;
    };

    if (cached && cached.file === normFile) {
      if (needVectors && cached.vectorsLoaded && cached.fingerprint === fp) {
        return { ...cached, cacheHit: true };
      }
      if (!needVectors && cached.baseFingerprint === fp) {
        return { ...cached, cacheHit: true };
      }
    }

    const rawRows = db.prepare('SELECT * FROM events ORDER BY seq ASC').all().map(decodeEventRow);
    const projectedAll = projectMemoryEvents(rawRows);
    const activeAndArchived = [];
    const preparedDocs = new Map();
    const byId = new Map();

    for (const it of projectedAll) {
      byId.set(it.id, it);
      if (it.status === 'active' || it.status === 'archived') {
        activeAndArchived.push(it);
        const body = itemText(it);
        preparedDocs.set(it.id, {
          body,
          bodyLower: body.toLowerCase(),
          termsSet: new Set(tokenize(body)),
        });
      }
    }

    const vectorsById = needVectors ? loadVectors() : new Map();

    // 预加载旁路图谱快照（单次解码所有实体向量与邻接索引）
    const nodesByKey = new Map();
    const mentionsByAgg = new Map();
    const mentionsByEntity = new Map();
    const relationEdgesByAgg = new Map();
    const synonymAdj = new Map();
    try {
      for (const r of db.prepare('SELECT entity_key, label, model, dimensions, vector FROM memory_graph_nodes').all()) {
        const vec = r.vector ? decodeVector(r.vector, r.dimensions) : null;
        nodesByKey.set(String(r.entity_key), {
          label: String(r.label || r.entity_key),
          model: String(r.model || ''),
          vec,
        });
      }
      for (const r of db.prepare('SELECT aggregate_id, entity_key, weight, source FROM memory_graph_mentions').all()) {
        const aggId = String(r.aggregate_id);
        const ek = String(r.entity_key);
        const entry = { aggId, entityKey: ek, weight: Number(r.weight) || 1, source: String(r.source || 'heuristic') };
        if (!mentionsByAgg.has(aggId)) mentionsByAgg.set(aggId, []);
        mentionsByAgg.get(aggId).push(entry);
        if (!mentionsByEntity.has(ek)) mentionsByEntity.set(ek, []);
        mentionsByEntity.get(ek).push(entry);
      }
      for (const r of db.prepare('SELECT src_key, dst_key, edge_type, relation, weight, aggregate_id FROM memory_graph_edges').all()) {
        const sk = String(r.src_key);
        const dk = String(r.dst_key);
        const w = Number(r.weight) || 1;
        if (r.edge_type === 'synonym') {
          if (!synonymAdj.has(sk)) synonymAdj.set(sk, []);
          if (!synonymAdj.has(dk)) synonymAdj.set(dk, []);
          synonymAdj.get(sk).push({ key: dk, weight: w });
          synonymAdj.get(dk).push({ key: sk, weight: w });
        } else {
          const aggId = String(r.aggregate_id || '');
          if (!relationEdgesByAgg.has(aggId)) relationEdgesByAgg.set(aggId, []);
          relationEdgesByAgg.get(aggId).push({ srcKey: sk, dstKey: dk, weight: w, relation: String(r.relation || '') });
        }
      }
    } catch {}

    cached = {
      file: normFile,
      fingerprint: needVectors ? fp : '',
      baseFingerprint: needVectors ? readDbFingerprint(db, false) : fp,
      vectorsLoaded: Boolean(needVectors),
      eventCount: rawRows.length,
      projectedAll,
      activeAndArchived,
      byId,
      preparedDocs,
      vectorsById,
      graph: { nodesByKey, mentionsByAgg, mentionsByEntity, relationEdgesByAgg, synonymAdj },
    };
    return { ...cached, cacheHit: false };
  }

  return { getSnapshot, invalidate };
}
