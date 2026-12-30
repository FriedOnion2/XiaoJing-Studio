/**
 * 记忆引擎进程内只读热缓存（基于 SQLite 变更指纹，兼容 WAL 多进程并发）。
 *
 * 解决扩容痛点：
 *   避免每次 recall() 全表读 events、重复 JSON 投影、重复中文 2-gram 分词、
 *   重复解码数千条 1024 维 Float32 向量与重复加载图谱表；
 *   库无变更时单次指纹校验 < 0.2ms，1 万～5 万条记忆下依然维持毫秒级响应。
 */
import fs from 'node:fs';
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
  return `${vecCnt}|${vecTs}|${gNodes}|${gNodeTs}|${gMentions}|${gEdges}|${gEdgeTs}`;
}

export function createMemorySnapshotCache() {
  let cached = null;

  let projection;
  const prepared = new WeakMap();
  const perf = { fullBuilds: 0, incrementalUpdates: 0, incrementalEventsApplied: 0,
    cacheHits: 0, lastProjectionMs: 0, avgRecallMs: 0 };
  let recalls = 0;

  function invalidate(reset = false) {
    cached = null;
    if (reset) projection = null;
  }

  function getProjection(db, file, { decodeEventRow, projectMemoryEvents }, viewer) {
    const start = performance.now();
    const stat = fs.statSync(file, { bigint: true });
    const identity = [path.resolve(file), stat.dev, stat.ino, stat.birthtimeNs].join('|');
    // Pin the count, tail and delta to the same WAL snapshot. Separate COUNT
    // and MAX so SQLite can use its page count and primary key fast paths.
    db.exec('SAVEPOINT memory_projection');
    try {
      const { count, seq, tail } = db.prepare(
        'SELECT (SELECT COUNT(*) FROM events) AS count, COALESCE((SELECT MAX(seq) FROM events),0) AS seq, ' +
        '(SELECT event_id FROM events ORDER BY seq DESC LIMIT 1) AS tail').get();
      let p = projection;
      if (p && (p.identity !== identity || count < p.count || seq < p.lastAppliedSeq ||
          (seq === p.lastAppliedSeq && (count !== p.count || tail !== p.tail)))) p = null;
      let rows;
      if (p && seq > p.lastAppliedSeq) {
        rows = db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(p.lastAppliedSeq);
        if (rows.length !== count - p.count || (p.count &&
            db.prepare('SELECT event_id FROM events WHERE seq = ?').get(p.lastAppliedSeq)?.event_id !== p.tail)) p = null;
      }
      if (!p || rows) {
        const full = !p;
        if (full) {
          rows = db.prepare('SELECT * FROM events ORDER BY seq').all();
          p = { identity, events: [], byAggregateId: new Map() };
        }
        const events = rows.map(decodeEventRow);
        p.items = projectMemoryEvents(events, p);
        for (const event of events) p.events.push(event);
        Object.assign(p, { count, lastAppliedSeq: seq, tail });
        projection = p;
        cached = null;
        if (full) perf.fullBuilds++;
        else {
          perf.incrementalUpdates++;
          perf.incrementalEventsApplied += events.length;
        }
        perf.lastProjectionMs = performance.now() - start;
      } else perf.cacheHits++;

      if (!viewer) return p.items;
      // No cross-scope effects: filtering the shared projection suffices.
      if (!p.refs.size && !p.mixedScopes) return p.items;
      // Preserve scope-before-supersession semantics, retaining only one viewer.
      const key = JSON.stringify([viewer.includeGlobal !== false, viewer.privateKeys,
        viewer.groupId, Boolean(viewer.includeAllGroups)]);
      if (p.view?.key !== key) p.view = { key, offset: 0 };
      const view = p.view;
      if (!view.items || view.offset !== count) {
        const visible = p.events.slice(view.offset).filter(e => matchesViewerScope(e.scope, viewer));
        view.items = projectMemoryEvents(visible, view);
        view.offset = count;
      }
      return view.items;
    } finally {
      db.exec('RELEASE memory_projection');
    }
  }

  function getSnapshot(db, dbFile, {
    decodeEventRow,
    projectMemoryEvents,
    itemText,
    tokenize,
    decodeVector,
    needVectors = true,
  }) {
    const projectedAll = getProjection(db, dbFile, { decodeEventRow, projectMemoryEvents });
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

    const activeAndArchived = [];
    const preparedDocs = new Map();
    const byId = new Map();

    for (const it of projectedAll) {
      byId.set(it.id, it);
      if (it.status === 'active' || it.status === 'archived') {
        activeAndArchived.push(it);
        if (!prepared.has(it)) {
          const body = itemText(it);
          prepared.set(it, { body, bodyLower: body.toLowerCase(), termsSet: new Set(tokenize(body)) });
        }
        preparedDocs.set(it.id, prepared.get(it));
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
      eventCount: projection.count,
      projectedAll,
      activeAndArchived,
      byId,
      preparedDocs,
      vectorsById,
      graph: { nodesByKey, mentionsByAgg, mentionsByEntity, relationEdgesByAgg, synonymAdj },
    };
    return { ...cached, cacheHit: false };
  }

  return { getSnapshot, getProjection, invalidate,
    recordRecall(ms) { perf.avgRecallMs += (ms - perf.avgRecallMs) / ++recalls; },
    getPerfMetrics: () => ({ ...perf }),
  };
}
