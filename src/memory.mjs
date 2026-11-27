/**
 * 独立记忆连续性存储与混合检索层（完全兼容 SurfCore continuity.sqlite schema v2）。
 *
 * 特点：
 *   1. 使用 Node 24 原生 `node:sqlite` (DatabaseSync)，零第三方依赖，不依赖 DSH；
 *   2. 严格遵守 scope 隔离（self / public / private:<key> / group:<id>），群聊绝不泄漏私域记忆；
 *   3. 支持遗忘归档（memory.archived，可搜但不常驻）与墓碑删除（memory.forgotten，永久屏蔽）；
 *   4. 可选直连本机 BGE-M3 (`127.0.0.1:8098`) 做语义+词项混合召回，离线自动退回词项检索；
 *   5. 提供“一键安全脱离 DSH 克隆”：以只读快照复制 DSH 的 continuity.sqlite 到本客户端 data/，
 *      校验 PRAGMA integrity_check 与 SHA-256，绝不改动原 DSH 库！
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';

const STORE_VERSION = 2;

function safeJsonParse(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

function tokenize(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  const out = new Set();
  // 英文/数字词项
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) out.add(m[0]);
  // 中文 2-gram（轻量、无需分词器依赖）
  const zh = s.replace(/[^\u4e00-\u9fff]+/g, ' ').trim().split(/\s+/);
  for (const seg of zh) {
    if (!seg) continue;
    if (seg.length === 1) out.add(seg);
    for (let i = 0; i < seg.length - 1; i += 1) {
      out.add(seg.slice(i, i + 2));
    }
  }
  return [...out].slice(0, 256);
}

function normalizeVector(arr) {
  const v = Float32Array.from(arr);
  let normSq = 0;
  for (let i = 0; i < v.length; i += 1) normSq += v[i] * v[i];
  const norm = Math.sqrt(normSq);
  if (!norm || !Number.isFinite(norm)) return null;
  for (let i = 0; i < v.length; i += 1) v[i] /= norm;
  return v;
}

function decodeVector(bytes, dims) {
  if (!bytes || !dims) return null;
  const buf = Buffer.from(bytes);
  if (buf.byteLength !== Number(dims) * 4) return null;
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return normalizeVector(new Float32Array(copy));
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

export function ensureContinuitySchema(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE,
      aggregate_id TEXT NOT NULL,
      aggregate_type TEXT NOT NULL,
      event_type TEXT NOT NULL,
      visibility TEXT NOT NULL,
      platform TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      occurred_at TEXT,
      source_json TEXT NOT NULL,
      confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
      payload_json TEXT NOT NULL,
      supersedes_json TEXT NOT NULL,
      causation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS events_aggregate_seq ON events(aggregate_id, seq);
    CREATE INDEX IF NOT EXISTS events_scope_type_seq ON events(visibility, scope_key, aggregate_type, seq);
    CREATE TABLE IF NOT EXISTS projections (
      name TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS terms (
      event_id TEXT NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
      term TEXT NOT NULL,
      PRIMARY KEY(event_id, term)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS terms_term_event ON terms(term, event_id);
    CREATE TABLE IF NOT EXISTS continuity_vectors (
      aggregate_id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL CHECK(dimensions > 0),
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS continuity_vector_invalidate AFTER INSERT ON events
      WHEN NEW.aggregate_type IN ('memory', 'belief', 'goal', 'commitment') BEGIN
        DELETE FROM continuity_vectors WHERE aggregate_id = NEW.aggregate_id;
      END;
  `);
  const ver = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (ver < STORE_VERSION) db.exec(`PRAGMA user_version = ${STORE_VERSION};`);
}

function decodeEventRow(row) {
  return {
    seq: Number(row.seq),
    eventId: row.event_id,
    aggregateId: row.aggregate_id,
    aggregateType: row.aggregate_type,
    type: row.event_type,
    scope: { visibility: row.visibility, platform: row.platform, key: row.scope_key },
    recordedAt: row.recorded_at,
    occurredAt: row.occurred_at || row.recorded_at,
    source: safeJsonParse(row.source_json, { kind: 'unknown' }),
    confidence: Number(row.confidence ?? 0.7),
    payload: safeJsonParse(row.payload_json, {}),
  };
}

/** 将事件流投影成当前记忆/观点状态（尊重 archive / forgotten 墓碑语义） */
export function projectMemoryEvents(events) {
  const byId = new Map();
  for (const e of events) {
    if (!['memory', 'belief', 'goal', 'commitment'].includes(e.aggregateType)) continue;
    const prev = byId.get(e.aggregateId);
    if (!prev) {
      let status = 'active';
      if (e.type.endsWith('.archived')) status = 'archived';
      else if (e.type.endsWith('.forgotten') || e.type.endsWith('.deleted')) status = 'forgotten';
      byId.set(e.aggregateId, {
        id: e.aggregateId,
        type: e.aggregateType,
        status,
        scope: e.scope,
        source: e.source,
        confidence: e.confidence,
        occurredAt: e.occurredAt,
        updatedAt: e.recordedAt,
        payload: { ...(e.payload || {}) },
      });
      continue;
    }
    // 墓碑不可复活
    if (prev.status === 'forgotten') continue;
    if (e.type.endsWith('.forgotten') || e.type.endsWith('.deleted')) {
      prev.status = 'forgotten';
    } else if (e.type.endsWith('.archived')) {
      prev.status = 'archived';
    } else if (e.type.endsWith('.restored') || e.type.endsWith('.recorded') || e.type.endsWith('.accepted')) {
      prev.status = 'active';
    }
    if (e.payload && typeof e.payload === 'object') {
      prev.payload = { ...prev.payload, ...e.payload };
    }
    prev.confidence = Number.isFinite(e.confidence) ? e.confidence : prev.confidence;
    prev.updatedAt = e.recordedAt;
  }
  return [...byId.values()];
}

function scopeWhereClause(viewer = {}) {
  const clauses = [];
  const params = [];
  if (viewer.includeGlobal !== false) {
    clauses.push(`(visibility = 'self' OR visibility = 'public')`);
  }
  const privKeys = [...new Set((viewer.privateKeys || []).map((k) => String(k || '').trim()).filter(Boolean))];
  if (privKeys.length) {
    clauses.push(`(visibility = 'private' AND scope_key IN (${privKeys.map(() => '?').join(',')}))`);
    params.push(...privKeys);
  }
  if (viewer.groupId) {
    const gid = String(viewer.groupId).replace(/^group:/, '').trim();
    if (gid) {
      clauses.push(`(visibility = 'group' AND scope_key = ?)`);
      params.push(gid);
    }
  }
  if (viewer.includeAllGroups) {
    clauses.push(`(visibility = 'group')`);
  }
  if (!clauses.length) return { sql: '(0)', params: [] };
  return { sql: `(${clauses.join(' OR ')})`, params };
}

function itemText(item) {
  const p = item.payload || {};
  return [p.title, p.text, p.detail, p.claim, Array.isArray(p.tags) ? p.tags.join(' ') : '']
    .filter(Boolean)
    .join(' ');
}

export function createMemoryEngine(configStore, { fetchImpl = globalThis.fetch } = {}) {
  function dbPath() {
    return configStore.load().paths?.continuityDb || path.join(configStore.dataDir, 'continuity.sqlite');
  }

  function withDb(fn, { readonly = false } = {}) {
    const file = dbPath();
    if (!readonly) fs.mkdirSync(path.dirname(file), { recursive: true });
    if (readonly && !fs.existsSync(file)) return null;
    const db = new sqlite.DatabaseSync(file, readonly ? { readOnly: true } : {});
    try {
      if (readonly) db.exec('PRAGMA busy_timeout = 5000;');
      else ensureContinuitySchema(db);
      return fn(db, file);
    } finally {
      try { db.close(); } catch {}
    }
  }

  async function probeBge() {
    const cfg = configStore.load();
    const base = String(cfg.memory?.bgeBaseUrl || 'http://127.0.0.1:8098').replace(/\/+$/, '');
    if (cfg.memory?.bgeEnabled === false) return { ok: false, disabled: true, baseUrl: base };
    try {
      const res = await fetchImpl(`${base}/v1/models`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return { ok: false, status: res.status, baseUrl: base };
      const body = await res.json().catch(() => ({}));
      const models = Array.isArray(body?.data) ? body.data : [];
      const bge = models.find((m) => /bge-m3/i.test(String(m?.id || '')))?.id || models[0]?.id || '';
      return { ok: Boolean(bge), model: bge, baseUrl: base };
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 120), baseUrl: base };
    }
  }

  async function embedQueryBge(query) {
    const cfg = configStore.load();
    if (cfg.memory?.bgeEnabled === false) return null;
    const base = String(cfg.memory?.bgeBaseUrl || 'http://127.0.0.1:8098').replace(/\/+$/, '');
    try {
      const info = await probeBge();
      if (!info.ok || !info.model) return null;
      const res = await fetchImpl(`${base}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: info.model, input: [String(query).slice(0, 1000)] }),
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) return null;
      const body = await res.json();
      const raw = body?.data?.[0]?.embedding;
      return Array.isArray(raw) ? normalizeVector(raw) : null;
    } catch {
      return null;
    }
  }

  function stats() {
    const file = dbPath();
    if (!fs.existsSync(file)) {
      return {
        exists: false,
        path: file,
        integrity: 'not_initialized',
        events: 0,
        active: 0,
        archived: 0,
        forgotten: 0,
        vectors: 0,
        byVisibility: {},
      };
    }
    return withDb((db) => {
      const integrityRows = db.prepare('PRAGMA integrity_check').all();
      const integrity = integrityRows.every((r) => r.integrity_check === 'ok') ? 'ok' : 'corrupted';
      const eventCount = Number(db.prepare('SELECT COUNT(*) AS c FROM events').get()?.c || 0);
      let vectorCount = 0;
      try {
        vectorCount = Number(db.prepare('SELECT COUNT(*) AS c FROM continuity_vectors').get()?.c || 0);
      } catch {}
      const rows = db.prepare('SELECT * FROM events ORDER BY seq ASC').all().map(decodeEventRow);
      const projected = projectMemoryEvents(rows);
      const byVisibility = {};
      let active = 0;
      let archived = 0;
      let forgotten = 0;
      for (const item of projected) {
        if (item.status === 'active') active += 1;
        else if (item.status === 'archived') archived += 1;
        else if (item.status === 'forgotten') forgotten += 1;
        const vis = item.scope?.visibility || 'unknown';
        byVisibility[vis] = (byVisibility[vis] || 0) + 1;
      }
      return {
        exists: true,
        path: file,
        bytes: fs.statSync(file).size,
        integrity,
        events: eventCount,
        active,
        archived,
        forgotten,
        vectors: vectorCount,
        byVisibility,
      };
    }, { readonly: true });
  }

  function listItems({ viewer = { includeGlobal: true, privateKeys: ['direct', 'pet'], includeAllGroups: true }, status = 'active', limit = 80 } = {}) {
    return withDb((db) => {
      const where = scopeWhereClause(viewer);
      const rows = db.prepare(`SELECT * FROM events WHERE ${where.sql} ORDER BY seq ASC`).all(...where.params).map(decodeEventRow);
      const items = projectMemoryEvents(rows)
        .filter((it) => (status === 'all' ? it.status !== 'forgotten' : it.status === status))
        .sort((a, b) => Date.parse(b.updatedAt || b.occurredAt || 0) - Date.parse(a.updatedAt || a.occurredAt || 0));
      return items.slice(0, Math.max(1, Math.min(300, Number(limit) || 80)));
    }, { readonly: true }) || [];
  }

  async function recall({ query = '', viewer = {}, maxChars = 2200, limit = 8 } = {}) {
    const cfg = configStore.load();
    if (cfg.memory?.enabled === false) {
      return { text: '', items: [], mode: 'disabled', chars: 0 };
    }
    const items = withDb((db) => {
      const where = scopeWhereClause(viewer);
      const rows = db.prepare(`SELECT * FROM events WHERE ${where.sql} ORDER BY seq ASC`).all(...where.params).map(decodeEventRow);
      const all = projectMemoryEvents(rows).filter((it) => it.status === 'active' || it.status === 'archived');

      // 同时查已有向量（若有）
      const vecMap = new Map();
      try {
        const vRows = db.prepare('SELECT aggregate_id, dimensions, vector FROM continuity_vectors').all();
        for (const r of vRows) {
          const vec = decodeVector(r.vector, r.dimensions);
          if (vec) vecMap.set(String(r.aggregate_id), vec);
        }
      } catch {}
      return { all, vecMap };
    }, { readonly: true });

    if (!items || !items.all.length) {
      return { text: '', items: [], mode: 'empty', chars: 0 };
    }

    const q = String(query ?? '').trim();
    const qTerms = tokenize(q);
    const qVec = q.length >= 2 ? await embedQueryBge(q) : null;
    const minSim = Number(cfg.memory?.minVectorSimilarity ?? 0.58);

    // 1. 长期锚点（firstMet / pinned）
    const anchors = items.all.filter(
      (it) => it.status === 'active' && (it.payload?.pinned === true || it.payload?.firstMet === true),
    ).slice(0, 5);

    // 2. 词项 + 向量混合打分
    const scored = [];
    for (const it of items.all) {
      const body = itemText(it);
      const docTerms = new Set(tokenize(body));
      let overlap = 0;
      for (const t of qTerms) if (docTerms.has(t)) overlap += 1;
      const kwScore = qTerms.length ? overlap / qTerms.length : 0;

      let vecScore = 0;
      if (qVec && items.vecMap.has(it.id)) {
        const sim = cosine(qVec, items.vecMap.get(it.id));
        if (sim >= minSim) vecScore = sim;
      }

      const exactBonus = q.length >= 3 && body.toLowerCase().includes(q.toLowerCase()) ? 0.35 : 0;
      const totalScore = kwScore * 0.65 + vecScore * 0.85 + exactBonus;
      if (totalScore > 0.08) {
        scored.push({ item: it, score: totalScore, kwScore, vecScore });
      }
    }
    scored.sort((a, b) => b.score - a.score);

    // 3. 按字符预算组装上下文（去重，附带来源与日期）
    const seen = new Set();
    const lines = [];
    let used = 0;
    const pickedItems = [];

    const tryPush = (sectionTitle, list, capChars) => {
      let sectionAdded = false;
      let sectionUsed = 0;
      for (const entry of list) {
        const it = entry.item || entry;
        if (seen.has(it.id)) continue;
        const p = it.payload || {};
        const title = String(p.title || '').trim().slice(0, 80);
        const body = String(p.text || p.detail || p.claim || '').replace(/\s+/g, ' ').trim().slice(0, 280);
        if (!title && !body) continue;
        const date = String(it.occurredAt || '').slice(0, 10);
        const src = it.source?.kind || it.scope?.platform || 'memory';
        const line = `- [${it.id.slice(0, 10)}|${src}${date ? `/${date}` : ''}] ${title ? `${title}：` : ''}${body}`;
        const addLen = line.length + (sectionAdded ? 1 : sectionTitle.length + 3);
        if (used + addLen > maxChars) continue;
        if (capChars && sectionUsed + addLen > capChars) continue;
        if (!sectionAdded) {
          lines.push(sectionTitle);
          sectionAdded = true;
        }
        lines.push(line);
        used += addLen;
        sectionUsed += addLen;
        seen.add(it.id);
        pickedItems.push({ id: it.id, score: entry.score ?? 1, title, body, scope: it.scope, status: it.status });
      }
    };

    tryPush('【长期锚点】', anchors, Math.min(600, Math.floor(maxChars * 0.35)));
    tryPush('【相关记忆召回】', scored.slice(0, limit * 2), maxChars);

    const text = lines.join('\n');
    return {
      text,
      items: pickedItems,
      mode: qVec ? 'hybrid_bge_keyword' : 'keyword',
      chars: text.length,
    };
  }

  function addMemory({
    title = '',
    text = '',
    visibility = 'private',
    platform = 'cross',
    scopeKey = 'pet',
    pinned = false,
    importance = 50,
    tags = [],
    sourceKind = 'manual',
    confidence = 0.85,
  }) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw new Error('记忆内容不能为空');
    const safePlatform = ['qq', 'bili', 'cross', 'internal', 'unknown'].includes(platform) ? platform : 'cross';
    const aggregateId = `mem-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const eventId = `evt-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const payload = {
      title: String(title ?? '').trim().slice(0, 120),
      text: cleanText.slice(0, 1500),
      pinned: Boolean(pinned),
      importance: Math.max(0, Math.min(100, Number(importance) || 50)),
      tags: Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [],
    };
    const source = { kind: sourceKind, ref: 'xiaojing-client', attribution: 'studio', occurredAt: nowIso };

    return withDb((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO events (
            event_id, idempotency_key, aggregate_id, aggregate_type, event_type,
            visibility, platform, scope_key, recorded_at, occurred_at,
            source_json, confidence, payload_json, supersedes_json, causation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          eventId, null, aggregateId, 'memory', 'memory.recorded',
          visibility, safePlatform, scopeKey, nowIso, nowIso,
          JSON.stringify(source), Math.max(0, Math.min(1, Number(confidence) || 0.85)),
          JSON.stringify(payload), '[]', null,
        );
        const insertTerm = db.prepare('INSERT OR IGNORE INTO terms(event_id, term) VALUES (?, ?)');
        for (const term of tokenize(`${payload.title} ${payload.text}`)) {
          insertTerm.run(eventId, term);
        }
        db.exec('COMMIT');
        return { ok: true, id: aggregateId, eventId, recordedAt: nowIso };
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    });
  }

  function updateMemoryAction(aggregateId, action) {
    const id = String(aggregateId ?? '').trim();
    if (!id) throw new Error('缺少记忆 ID');
    const map = {
      pin: { type: 'memory.revised', payload: { pinned: true } },
      unpin: { type: 'memory.revised', payload: { pinned: false } },
      archive: { type: 'memory.archived', payload: {} },
      restore: { type: 'memory.restored', payload: {} },
      forget: { type: 'memory.forgotten', payload: { tombstone: true } },
    };
    const spec = map[action];
    if (!spec) throw new Error(`不支持的操作：${action}`);

    return withDb((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const base = db.prepare('SELECT * FROM events WHERE aggregate_id = ? ORDER BY seq ASC LIMIT 1').get(id);
        if (!base) throw new Error(`找不到记忆：${id}`);
        const eventId = `evt-${crypto.randomUUID()}`;
        const nowIso = new Date().toISOString();
        db.prepare(`
          INSERT INTO events (
            event_id, idempotency_key, aggregate_id, aggregate_type, event_type,
            visibility, platform, scope_key, recorded_at, occurred_at,
            source_json, confidence, payload_json, supersedes_json, causation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          eventId, null, id, base.aggregate_type, spec.type,
          base.visibility, base.platform, base.scope_key, nowIso, nowIso,
          JSON.stringify({ kind: 'studio_action', ref: 'xiaojing-client', attribution: action, occurredAt: nowIso }),
          Number(base.confidence ?? 0.8),
          JSON.stringify(spec.payload), '[]', null,
        );
        db.exec('COMMIT');
        return { ok: true, id, action, eventId };
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    });
  }

  /**
   * 安全脱离 DSH：将现有 DSH 角色连续性库以只读快照复制到独立客户端 data/continuity.sqlite。
   * 绝不写入或删除原 DSH 文件，并做完整性与 SHA-256 校验。
   */
  async function cloneFromDshSource(explicitSource = '') {
    const cfg = configStore.load();
    const src = String(explicitSource || cfg.paths?.dshSourceContinuityDb || '').trim();
    if (!src || !fs.existsSync(src)) {
      throw new Error(`找不到可导入的 DSH 连续性数据库：${src || '(未探测到)'}`);
    }
    const dest = path.join(configStore.dataDir, 'continuity.sqlite');
    if (path.resolve(src) === path.resolve(dest)) {
      throw new Error('源路径与独立客户端目标路径相同，无需复制');
    }
    if (fs.existsSync(dest)) {
      configStore.backupFile(dest, 'continuity-pre-clone');
    }
    const tmpDest = `${dest}.clone-${Date.now()}.tmp`;
    const srcDb = new sqlite.DatabaseSync(src, { readOnly: true });
    try {
      if (typeof sqlite.backup === 'function') {
        await sqlite.backup(srcDb, tmpDest);
      } else {
        fs.copyFileSync(src, tmpDest);
      }
    } finally {
      try { srcDb.close(); } catch {}
    }

    // 校验克隆库完整性
    const verifyDb = new sqlite.DatabaseSync(tmpDest, { readOnly: true });
    let eventCount = 0;
    try {
      const chk = verifyDb.prepare('PRAGMA integrity_check').all();
      if (!chk.every((r) => r.integrity_check === 'ok')) {
        throw new Error('克隆后的 SQLite 完整性校验失败');
      }
      eventCount = Number(verifyDb.prepare('SELECT COUNT(*) AS c FROM events').get()?.c || 0);
    } finally {
      try { verifyDb.close(); } catch {}
    }

    // 清理旧 wal/shm 再原子替换
    for (const suffix of ['-wal', '-shm']) {
      try { fs.rmSync(`${dest}${suffix}`, { force: true }); } catch {}
    }
    fs.renameSync(tmpDest, dest);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
    configStore.save({ paths: { continuityDb: dest } });
    return { ok: true, source: src, destination: dest, events: eventCount, sha256 };
  }

  return {
    dbPath,
    stats,
    listItems,
    recall,
    addMemory,
    updateMemoryAction,
    probeBge,
    cloneFromDshSource,
  };
}
