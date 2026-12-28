/**
 * 记忆条目增量分开导入器（支持 JSON 数组/对象 与 Markdown 笔记/知识卡片）。
 * 安全护栏：只增量追加、绝不覆盖现有 continuity.sqlite；默认锁定 private/pet 作用域，防止误注入群聊。
 */
import crypto from 'node:crypto';

function normSig(title, text) {
  const s = `${String(title || '').trim()} ${String(text || '').trim()}`
    .toLowerCase()
    .replace(/\s+/g, '')
    .slice(0, 180);
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function parseMemoryImportInput(rawInput, { defaultVisibility = 'private', defaultScopeKey = 'pet' } = {}) {
  const entries = [];
  if (Array.isArray(rawInput) || (rawInput && typeof rawInput === 'object')) {
    const arr = Array.isArray(rawInput)
      ? rawInput
      : (Array.isArray(rawInput.items) ? rawInput.items : (Array.isArray(rawInput.memories) ? rawInput.memories : [rawInput]));
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const text = String(r.text ?? r.content ?? r.body ?? r.summary ?? '').trim();
      if (!text) continue;
      entries.push({
        title: String(r.title || '').trim().slice(0, 120),
        text: text.slice(0, 1500),
        quote: String(r.quote || '').trim().slice(0, 200),
        tags: Array.isArray(r.tags) ? r.tags.slice(0, 8) : [],
        importance: r.importance ?? 55,
        pinned: Boolean(r.pinned),
        emotional: Boolean(r.emotional),
        visibility: String(r.visibility || defaultVisibility),
        scopeKey: String(r.scopeKey || defaultScopeKey),
        evidence: String(r.evidence || '导入'),
      });
    }
    return entries;
  }

  const raw = String(rawInput ?? '').trim();
  if (!raw) throw new Error('导入内容不能为空');
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return parseMemoryImportInput(JSON.parse(raw), { defaultVisibility, defaultScopeKey });
    } catch {}
  }

  // Markdown 列表或分段（兼容 knowledge-cards.md 与普通笔记）
  let currentHeading = '';
  const blocks = raw.split(/\r?\n/);
  for (const line of blocks) {
    const t = line.trim();
    if (!t) continue;
    const hm = /^#{1,4}\s+(.+)$/.exec(t);
    if (hm) {
      currentHeading = hm[1].trim().slice(0, 80);
      continue;
    }
    const bm = /^[-*]\s+(?:\[[^\]]+\]\s*)?(.+)$/.exec(t);
    const body = (bm ? bm[1] : t).replace(/\*\*/g, '').trim();
    if (body.length < 4) continue;
    const splitIdx = body.indexOf('→');
    const title = splitIdx > 0 && splitIdx < 48
      ? body.slice(0, splitIdx).trim()
      : (currentHeading || '导入记忆');
    const text = splitIdx > 0 && splitIdx < 48 ? body.slice(splitIdx + 1).trim() : body;
    entries.push({
      title: title.slice(0, 120),
      text: text.slice(0, 1500),
      quote: '',
      tags: ['imported'],
      importance: 55,
      pinned: false,
      emotional: false,
      visibility: defaultVisibility,
      scopeKey: defaultScopeKey,
      evidence: '导入',
    });
  }
  return entries;
}

export async function importMemoriesIncremental(memoryEngine, {
  rawText = '',
  items = null,
  visibility = 'private',
  scopeKey = 'pet',
  allowGroup = false,
  dedupe = true,
  dryRun = false,
  autoBackfillVectors = true,
} = {}) {
  const targetVis = (!allowGroup && visibility === 'group') ? 'private' : (['private', 'self', 'public', 'group'].includes(visibility) ? visibility : 'private');
  const targetKey = String(scopeKey || 'pet').trim() || 'pet';
  const parsed = parseMemoryImportInput(items || rawText, { defaultVisibility: targetVis, defaultScopeKey: targetKey });
  if (!parsed.length) throw new Error('未解析出有效的记忆条目');

  const existingSigs = new Set();
  if (dedupe) {
    const existing = memoryEngine.listItems({ status: 'all', limit: 300 }) || [];
    for (const it of existing) {
      const p = it.payload || {};
      existingSigs.add(normSig(p.title, p.text || p.detail || p.claim || ''));
    }
  }

  const batchSeen = new Set();
  const toAdd = [];
  let skippedDuplicates = 0;
  for (const item of parsed.slice(0, 200)) {
    const finalVis = (!allowGroup && item.visibility === 'group') ? targetVis : (['private', 'self', 'public', 'group'].includes(item.visibility) ? item.visibility : targetVis);
    const finalKey = finalVis === 'group' ? targetKey : (item.scopeKey || targetKey);
    const sig = normSig(item.title, item.text);
    if (dedupe && (existingSigs.has(sig) || batchSeen.has(sig))) {
      skippedDuplicates += 1;
      continue;
    }
    batchSeen.add(sig);
    toAdd.push({ ...item, visibility: finalVis, scopeKey: finalKey });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      parsedCount: parsed.length,
      readyCount: toAdd.length,
      skippedDuplicates,
      preview: toAdd.slice(0, 10),
    };
  }

  const addedIds = [];
  for (const it of toAdd) {
    const res = memoryEngine.addMemory({
      title: it.title,
      text: it.text,
      quote: it.quote,
      evidence: it.evidence,
      visibility: it.visibility,
      platform: 'cross',
      scopeKey: it.scopeKey,
      pinned: it.pinned,
      emotional: it.emotional,
      importance: it.importance,
      tags: [...new Set([...(it.tags || []), 'imported'])].slice(0, 8),
      sourceKind: 'manual_import',
      asyncEmbed: false,
    });
    if (res?.id) addedIds.push(res.id);
  }

  let vectorsUpdated = 0;
  if (autoBackfillVectors && addedIds.length > 0 && typeof memoryEngine.backfillVectors === 'function') {
    const vecRes = await memoryEngine.backfillVectors(Math.min(20, addedIds.length)).catch(() => ({ updated: 0 }));
    vectorsUpdated = Number(vecRes?.updated || 0);
  }

  return {
    ok: true,
    dryRun: false,
    parsedCount: parsed.length,
    importedCount: addedIds.length,
    skippedDuplicates,
    vectorsUpdated,
    addedIds: addedIds.slice(0, 20),
  };
}
