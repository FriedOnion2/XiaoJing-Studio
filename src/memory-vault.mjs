/**
 * 全量记忆保险箱只读桥接层（F:\记忆库\memory.db）。
 *
 * 职责：
 *   1. 纯只读投影 `observations` 表中的高置信活跃判断（老爹画像/关系/待定/踩坑），
 *      作为私域常驻语义核心块，彻底打通“双库割裂”；群聊严禁调用；
 *   2. 提供冷档案按需检索 `searchArchive()`（FTS5 + LIKE 兜底），
 *      供小鲸在需要翻查历史日记、研究笔记或旧会话时通过 [[RECALL_ARCHIVE: 关键词]] 调取；
 *   3. 绝不写入或修改原 F:\记忆库\memory.db，文件缺失时优雅降级返回空。
 */
import fs from 'node:fs';
import * as sqlite from 'node:sqlite';

const KIND_LABELS = {
  profile: '老爹画像',
  relation: '我们的关系',
  open: '待定事项',
  pitfall: '踩坑提醒',
  system: '系统认知',
  knowledge: '外部知识',
};

const KIND_ORDER = ['profile', 'relation', 'open', 'pitfall', 'system', 'knowledge'];

function sanitizeFtsQuery(query) {
  const tokens = String(query ?? '')
    .replace(/["'`*():^~\\/-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 1)
    .slice(0, 6);
  if (!tokens.length) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export function createMemoryVaultBridge(configStore) {
  function vaultPath() {
    return configStore.load().paths?.vaultDb || '';
  }

  function withVault(fn) {
    const file = vaultPath();
    if (!file || !fs.existsSync(file)) return null;
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      return fn(db, file);
    } catch {
      return null;
    } finally {
      try { db.close(); } catch {}
    }
  }

  function stats() {
    const file = vaultPath();
    if (!file || !fs.existsSync(file)) {
      return { exists: false, path: file, docs: 0, activeObservations: 0 };
    }
    return withVault((db) => {
      let docs = 0;
      let activeObservations = 0;
      try { docs = Number(db.prepare('SELECT COUNT(*) AS c FROM docs').get()?.c || 0); } catch {}
      try { activeObservations = Number(db.prepare("SELECT COUNT(*) AS c FROM observations WHERE status = 'active'").get()?.c || 0); } catch {}
      return { exists: true, path: file, docs, activeObservations };
    }) || { exists: false, path: file, docs: 0, activeObservations: 0 };
  }

  function loadSemanticObservations({ maxChars = 750, includeKnowledge = false } = {}) {
    const cfg = configStore.load();
    if (cfg.memory?.vaultObservationsEnabled === false) {
      return { text: '', items: [], chars: 0 };
    }
    const rows = withVault((db) => {
      try {
        return db.prepare(`
          SELECT id, kind, subject, claim, confidence, updated_at
          FROM observations
          WHERE status = 'active'
          ORDER BY confidence DESC, updated_at DESC
          LIMIT 60
        `).all();
      } catch {
        return [];
      }
    });
    if (!Array.isArray(rows) || !rows.length) return { text: '', items: [], chars: 0 };

    const allowed = new Set(includeKnowledge ? KIND_ORDER : KIND_ORDER.filter((k) => k !== 'knowledge'));
    const sorted = rows
      .filter((r) => allowed.has(String(r.kind || '')))
      .sort((a, b) => {
        const ka = KIND_ORDER.indexOf(String(a.kind || ''));
        const kb = KIND_ORDER.indexOf(String(b.kind || ''));
        if (ka !== kb) return ka - kb;
        return Number(b.confidence || 0) - Number(a.confidence || 0);
      });

    const lines = ['【常驻语义画像（来自已核验观察库）】'];
    let used = lines[0].length;
    const picked = [];
    for (const r of sorted) {
      const label = KIND_LABELS[r.kind] || r.kind;
      const subj = String(r.subject || '').trim();
      const claim = String(r.claim || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!claim) continue;
      const line = `- [${label}${subj ? `·${subj}` : ''}] ${claim}`;
      if (used + line.length + 1 > maxChars) continue;
      lines.push(line);
      used += line.length + 1;
      picked.push({ id: r.id, kind: r.kind, subject: subj, claim, confidence: Number(r.confidence || 0) });
    }
    if (!picked.length) return { text: '', items: [], chars: 0 };
    const text = lines.join('\n');
    return { text, items: picked, chars: text.length };
  }

  function searchArchive({ query = '', limit = 5, kind = '', maxChars = 1400 } = {}) {
    const q = String(query ?? '').trim();
    if (q.length < 2) return { ok: false, items: [], text: '', count: 0 };
    const cap = Math.max(1, Math.min(10, Number(limit) || 5));

    const items = withVault((db) => {
      const ftsQ = sanitizeFtsQuery(q);
      let rows = [];
      if (ftsQ) {
        try {
          const sql = kind
            ? `SELECT d.id, d.kind, d.ref, d.ts, d.title, d.body FROM docs_fts f JOIN docs d ON d.id = f.rowid WHERE docs_fts MATCH ? AND d.kind = ? LIMIT ?`
            : `SELECT d.id, d.kind, d.ref, d.ts, d.title, d.body FROM docs_fts f JOIN docs d ON d.id = f.rowid WHERE docs_fts MATCH ? LIMIT ?`;
          rows = kind ? db.prepare(sql).all(ftsQ, kind, cap) : db.prepare(sql).all(ftsQ, cap);
        } catch {}
      }
      if (!rows.length) {
        const like = `%${q.slice(0, 40)}%`;
        try {
          const sql = kind
            ? `SELECT id, kind, ref, ts, title, body FROM docs WHERE kind = ? AND (title LIKE ? OR body LIKE ?) ORDER BY id DESC LIMIT ?`
            : `SELECT id, kind, ref, ts, title, body FROM docs WHERE title LIKE ? OR body LIKE ? ORDER BY id DESC LIMIT ?`;
          rows = kind ? db.prepare(sql).all(kind, like, like, cap) : db.prepare(sql).all(like, like, cap);
        } catch {}
      }
      return rows.map((r) => ({
        id: r.id,
        kind: String(r.kind || ''),
        ref: String(r.ref || ''),
        ts: r.ts || null,
        title: String(r.title || '').trim().slice(0, 80),
        excerpt: String(r.body || '').replace(/\s+/g, ' ').trim().slice(0, 260),
      }));
    }) || [];

    if (!items.length) return { ok: true, items: [], text: '', count: 0 };
    const lines = [`【历史冷档案检索：「${q}」命中 ${items.length} 条】`];
    let used = lines[0].length;
    for (const it of items) {
      const line = `- [archive#${it.id}|${it.kind}] ${it.title ? `${it.title}：` : ''}${it.excerpt}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return { ok: true, items, text: lines.join('\n'), count: items.length };
  }

  /** 热图谱实体桥接冷档案（仅主人私域只读）：拿 PPR 激活出的高权重实体顺藤摸瓜翻查历史日记/研究/旧会话 */
  function searchArchiveByEntities({ entities = [], limit = 2, maxChars = 480 } = {}) {
    const cfg = configStore.load();
    if (cfg.memory?.vaultEntityBridgeEnabled === false) {
      return { ok: true, items: [], text: '', count: 0, matchedEntities: [] };
    }
    const cleanEntities = [...new Set(
      (Array.isArray(entities) ? entities : [])
        .map((e) => String(e || '').trim())
        .filter((e) => e.length >= 2 && e.length <= 24),
    )].slice(0, 3);
    if (!cleanEntities.length) {
      return { ok: true, items: [], text: '', count: 0, matchedEntities: [] };
    }
    const cap = Math.max(1, Math.min(4, Number(limit) || 2));
    const hits = [];
    const seenIds = new Set();
    const matchedEntities = [];
    for (const ent of cleanEntities) {
      if (hits.length >= cap) break;
      const res = searchArchive({ query: ent, limit: cap, maxChars });
      let entMatched = false;
      for (const it of (res?.items || [])) {
        if (hits.length >= cap) break;
        if (seenIds.has(it.id)) continue;
        seenIds.add(it.id);
        hits.push({ ...it, entity: ent });
        entMatched = true;
      }
      if (entMatched) matchedEntities.push(ent);
    }
    if (!hits.length) return { ok: true, items: [], text: '', count: 0, matchedEntities: [] };
    const lines = [`【冷档案实体联想（经热图谱「${matchedEntities.join('、')}」唤起 · 仅主人私域只读）】`];
    let used = lines[0].length;
    for (const it of hits) {
      const line = `- [archive#${it.id}|${it.kind}] ${it.title ? `${it.title}：` : ''}${String(it.excerpt || '').slice(0, 160)}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return { ok: true, items: hits, text: lines.length > 1 ? lines.join('\n') : '', count: hits.length, matchedEntities };
  }

  return { vaultPath, stats, loadSemanticObservations, searchArchive, searchArchiveByEntities };
}
