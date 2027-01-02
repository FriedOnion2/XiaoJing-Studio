/**
 * 夜间「做梦/小鲸日记」巩固 + 定向彻底遗忘模块（参考 Alicization / MIND / VENOM，零外部依赖）。
 *
 * 1. createDreamDiary：安静时段将近期高信任私域片段、情绪转折与内心念头整理为带证据锚点的小鲸视角日记；
 * 2. executeTargetedForget：联动清除主记忆库（含图谱/缓存）、短期工作记忆与摘要、暂存区（对象结构）、念头池与日记，并落盘遗忘墓碑防整合回写。
 */
import { createRelationshipHistory } from './relationship-history.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { buildEvidenceAnchor } from './memory-v2.mjs';

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 严格解析明确遗忘指令：必须含显式遗忘动词，硬排除疑问句、否定句（如“不要忘掉”）和普通陈述 */
export function parseForgetDirective(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length > 140) return null;
  if (/[?？]|记得吗|忘了吗|是不是|有没有|要不要/.test(s)) return null;
  if (/不要忘|别忘|千万别忘|可别忘|不要删|别删/.test(s)) return null;
  const m = /^(?:请|帮我|请你|你)?(?:把|将)?(?:关于|有关|刚才聊的|之前聊的)?\s*[「『"“]?([^」』"”，。！？\n]{2,36})[」』"”]?\s*(?:这件事|那件事|的事|的记忆)?\s*(?:彻底忘掉|彻底忘干净|忘干净|彻底遗忘|忘掉吧|忘了吧|删掉记忆|清除记忆|彻底清除|别再提了?)[！!。.~～\s]*$/.exec(s)
    || /^(?:请|帮我|请你|你)?(?:彻底忘掉|忘干净|忘掉关于|彻底遗忘|清除关于|删除关于|别再提)\s*[「『"“]?([^」』"”，。！？\n]{2,36})[」』"”]?(?:这件事|那件事|的事|的记忆)?[！!。.~～\s]*$/.exec(s);
  if (!m) return null;
  const target = String(m[1] || '')
    .replace(/^(?:关于|有关|刚才的|之前的|那个|这个)+/, '')
    .replace(/(?:这件事|那件事|的事|的记忆|相关)+$/, '')
    .trim();
  if (target.length < 2 || /^(?:不要|别|这个|那个|刚才|以前|一切|所有)$/.test(target)) return null;
  return target;
}

export function createDreamDiary({ dataDir, memoryEngine = null, personaAutonomy = null, innerThoughts = null, traceHub = null } = {}) {
  const file = path.join(dataDir, 'dream-diary.json');

  function list(limit = 14) {
    const arr = readJsonSafe(file, []);
    return (Array.isArray(arr) ? arr : []).slice(0, Math.max(1, Math.min(30, Number(limit) || 14)));
  }

  function consolidateNightly({ days = 7, nowMs = Date.now(), llmSummary = '' } = {}) {
    const cutoffMs = nowMs - Math.max(1, Number(days) || 7) * 86_400_000;
    const dayKey = new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const existing = list(30);
    const recentItems = (memoryEngine?.listItems?.({
      viewer: { includeGlobal: false, privateKeys: ['direct', 'pet'] },
      status: 'active',
      limit: 60,
    }) || []).filter((it) => {
      if (it.trustLevel !== 'high') return false;
      const ts = Date.parse(it.updatedAt || it.occurredAt || '');
      return Number.isFinite(ts) && ts >= cutoffMs;
    });

    const anchors = [];
    const highlights = [];
    const spanTimes = [];
    for (const it of recentItems.slice(0, 5)) {
      const text = String(it.payload?.text || it.payload?.title || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const anchor = buildEvidenceAnchor({
        quote: text, speaker: 'memory', channel: it.sourceChannel || 'direct',
        occurredAt: it.occurredAt || it.updatedAt, eventId: it.id,
      });
      if (anchor) anchors.push(anchor);
      for (const rawTs of [it.payload?.eventSpan?.startAt, it.payload?.eventSpan?.endAt, it.occurredAt || it.updatedAt]) {
        const ms = Date.parse(rawTs || '');
        if (Number.isFinite(ms)) spanTimes.push(ms);
      }
      highlights.push(text.slice(0, 72));
    }
    spanTimes.sort((a, b) => a - b);
    const eventSpan = spanTimes.length
      ? { startAt: new Date(spanTimes[0]).toISOString(), endAt: new Date(spanTimes[spanTimes.length - 1]).toISOString() }
      : null;

    const moodState = personaAutonomy?.load?.() || personaAutonomy?.getState?.() || {};
    const topThoughts = (innerThoughts?.listActive?.(nowMs) || []).slice(0, 2).map((t) => t.thought);
    const mood = String(moodState.mood || '平静');
    const body = String(llmSummary || '').trim() || [
      `夜深了，回想这 ${days} 天和老爹的日常（此刻心情：${mood}）。`,
      highlights.length ? `印象最深的几件事：${highlights.map((h, i) => `(${i + 1}) ${h}`).join('；')}。` : '这几天安安静静的，没有太多喧闹。',
      topThoughts.length ? `心里还挂着一点小念头：${topThoughts.join('；')}。` : '',
    ].filter(Boolean).join('\n');

    const entry = {
      id: `dream-${dayKey}-${crypto.randomBytes(3).toString('hex')}`,
      dayKey, createdAt: new Date(nowMs).toISOString(), mood,
      summary: body.slice(0, 600), evidenceAnchors: anchors,
      ...(eventSpan ? { eventSpan } : {}),
      sourceCount: recentItems.length,
    };
    const next = [entry, ...existing.filter((e) => e.dayKey !== dayKey)].slice(0, 30);
    atomicWriteFile(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    traceHub?.record?.({ channel: 'memory', stage: 'info', summary: `夜间做梦巩固完成（${dayKey} · 锚点 ${anchors.length} 条）` });
    return entry;
  }

  return { list, consolidateNightly, file };
}

function* scanMemories(engine, viewer) {
  const options = { viewer, status: 'all' };
  if (engine.memoryBatches) {
    for (const batch of engine.memoryBatches(options)) yield* batch;
    return;
  }
  // Compatibility with list-only adapters. Collect IDs before mutating the result set.
  const seen = new Set();
  for (let offset = 0; ; ) {
    const page = engine.listItems({ ...options, offset, limit: 500 });
    if (!page.length || page.every(it => seen.has(it.id))) break;
    for (const it of page) {
      if (!seen.has(it.id)) yield it;
      seen.add(it.id);
    }
    offset += page.length;
  }
}

export function executeTargetedForget({ topic = '', dataDir, memoryEngine = null, ownerQQ = '', traceHub = null, dryRun = false } = {}) {
  const kw = String(topic || '').trim().toLowerCase();
  if (kw.length < 2) return { ok: false, error: '遗忘关键词至少需要 2 个字' };
  const privateKeys = ['direct', 'pet', ...(ownerQQ ? [`private:${ownerQQ}`] : [])];

  let matchedMemories = 0;
  let forgottenMemories = 0;
  const forgottenIds = [];
  const failedIds = [];
  const evidenceIds = [];
  if ((memoryEngine?.memoryBatches || memoryEngine?.listItems) && memoryEngine?.updateMemoryAction) {
    const matches = [];
    for (const it of scanMemories(memoryEngine, { includeGlobal: true, privateKeys, includeAllGroups: true })) {
      const p = it.payload || {};
      const values = [p.title, p.text, p.detail, p.claim, p.quote, ...(p.tags || []),
        ...(p.evidenceAnchors || []).map(a => a.quote), ...(p.contextNotes || [])];
      if (!values.some(x => String(x || '').toLowerCase().includes(kw))) continue;
      matches.push(it.id);
      evidenceIds.push(it.id, ...(it.eventIds || []), ...(it.payload?.evidenceAnchors || []).map(a => a.id || a.eventId).filter(Boolean));
    }
    matchedMemories = matches.length;
    for (const id of matches) {
      if (dryRun) { forgottenIds.push(id); continue; }
      try {
        if (memoryEngine.updateMemoryAction(id, 'forget')?.ok === false) throw Error('forget failed');
        forgottenMemories += 1;
        forgottenIds.push(id);
      } catch { failedIds.push(id); }
    }
    if (!dryRun) memoryEngine.invalidateCache?.();
  }

  let purgedShortTerm = 0;
  const stFile = path.join(dataDir, 'short-term-memory.json');
  if (fs.existsSync(stFile)) {
    const st = readJsonSafe(stFile, null);
    if (st && typeof st === 'object') {
      if (Array.isArray(st.openLoops)) {
        const next = st.openLoops.filter((x) => !String(x?.text || '').toLowerCase().includes(kw));
        purgedShortTerm += st.openLoops.length - next.length;
        if (!dryRun) st.openLoops = next;
      }
      if (Array.isArray(st.crossChannelDigest)) {
        const next = st.crossChannelDigest.filter((x) => !String(x?.text || '').toLowerCase().includes(kw));
        purgedShortTerm += st.crossChannelDigest.length - next.length;
        if (!dryRun) st.crossChannelDigest = next;
      }
      if (st.conversations && typeof st.conversations === 'object') {
        for (const conv of Object.values(st.conversations)) {
          if (Array.isArray(conv?.messages)) {
            const next = conv.messages.filter((m) => !String(m?.content || '').toLowerCase().includes(kw));
            purgedShortTerm += conv.messages.length - next.length;
            if (!dryRun) conv.messages = next;
          }
          if (typeof conv?.summary === 'string' && conv.summary.toLowerCase().includes(kw)) {
            purgedShortTerm += 1;
            if (!dryRun) conv.summary = conv.summary.split('；').filter((seg) => !seg.toLowerCase().includes(kw)).join('；');
          }
        }
      }
      if (!dryRun && purgedShortTerm > 0) atomicWriteFile(stFile, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o600 });
    }
  }

  // Direct chat falls back to this file when the short-term context is empty.
  const directFile = path.join(dataDir, 'direct-chat-history.json');
  if (fs.existsSync(directFile)) {
    const history = readJsonSafe(directFile, null);
    if (!Array.isArray(history)) failedIds.push('direct-chat-history');
    else {
      const kept = history.filter(message => {
        if (!String(message.content || '').toLowerCase().includes(kw)) return true;
        if (message.id) evidenceIds.push(message.id);
        return false;
      });
      purgedShortTerm += history.length - kept.length;
      if (!dryRun && history.length !== kept.length) atomicWriteFile(directFile, JSON.stringify(kept, null, 2), { mode: 0o600 });
    }
  }

  let purgedStaging = 0;
  const stagingFile = path.join(dataDir, 'memory-staging.json');
  if (fs.existsSync(stagingFile)) {
    const raw = readJsonSafe(stagingFile, null);
    const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : null);
    if (!items) failedIds.push('memory-staging');
    if (items) {
      const next = items.filter(x => {
        if (![x?.title, x?.text, x?.userText, x?.quote, ...(x?.tags || [])]
          .some(v => String(v || '').toLowerCase().includes(kw))) return true;
        if (x.id) evidenceIds.push(x.id);
        return false;
      });
      purgedStaging = items.length - next.length;
      if (!dryRun && purgedStaging > 0) {
        const out = Array.isArray(raw) ? next : { ...raw, items: next };
        atomicWriteFile(stagingFile, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
      }
    }
  }

  let purgedThoughts = 0;
  const thFile = path.join(dataDir, 'inner-thoughts.json');
  if (fs.existsSync(thFile)) {
    const arr = readJsonSafe(thFile, []);
    if (Array.isArray(arr)) {
      const next = arr.filter((x) => !`${x?.topic || ''} ${x?.thought || ''}`.toLowerCase().includes(kw));
      purgedThoughts = arr.length - next.length;
      if (!dryRun && purgedThoughts > 0) atomicWriteFile(thFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    }
  }

  let purgedDiaries = 0;
  const diaryFile = path.join(dataDir, 'dream-diary.json');
  if (fs.existsSync(diaryFile)) {
    const arr = readJsonSafe(diaryFile, []);
    if (Array.isArray(arr)) {
      const evidenceIdSet = new Set(Array.isArray(evidenceIds) ? evidenceIds : [...(evidenceIds || [])]);
      let dirty = false;
      const next = [];
      for (const d of arr) {
        const hitText = `${d?.summary || ''} ${JSON.stringify(d?.evidenceAnchors || [])}`.toLowerCase().includes(kw);
        const hitEvidence = Array.isArray(d?.evidenceAnchors) && d.evidenceAnchors.some((a) => evidenceIdSet.has(a?.eventId));
        if (hitText) { purgedDiaries += 1; dirty = true; continue; }
        if (hitEvidence) {
          const cleanedAnchors = (d.evidenceAnchors || []).filter((a) => !evidenceIdSet.has(a?.eventId));
          next.push({ ...d, evidenceAnchors: cleanedAnchors, eventSpan: null });
          purgedDiaries += 1;
          dirty = true;
        } else {
          next.push(d);
        }
      }
      if (!dryRun && dirty) atomicWriteFile(diaryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    }
  }

  let relationshipCleaned = 0;
  try {
    relationshipCleaned = createRelationshipHistory({ dataDir }).forgetTopic(kw, { evidenceIds, dryRun });
  } catch {
    failedIds.push('relationship-history');
  }
  const partial = failedIds.length > 0;
  if (!dryRun) {
    traceHub?.record?.({
      channel: 'memory', stage: partial ? 'warn' : 'info',
      summary: `定向逻辑遗忘「${topic}」${partial ? '（部分失败）' : ''}：主库 ${forgottenMemories}/${matchedMemories} · 短期 ${purgedShortTerm} · 暂存 ${purgedStaging} · 念头 ${purgedThoughts} · 日记 ${purgedDiaries} · 关系史 ${relationshipCleaned}`,
    });
  }
  return {
    ok: !partial, partial, dryRun: Boolean(dryRun),
    topic: String(topic || '').trim(),
    matchedMemories, forgottenMemories, forgottenIds, failedIds,
    relationshipCleaned, purgedShortTerm, purgedStaging, purgedThoughts, purgedDiaries,
  };
}
