/**
 * 记忆 2.0 论文机制模块（零第三方依赖，直接服务 SQLite 连续记忆）：
 *   1. SimpleMem (arXiv:2601.02553)：入库前相对时间绝对化消歧 + 意图感知自适应召回规划；
 *   2. Agent Zero / Provenance-Aware Memory (arXiv:2608.29606)：双时间线 Provenance 标注（发生日 + 距今天数）；
 *   3. A-MEM (arXiv:2502.12110)：卡片盒双向演化（新记忆反向补充相关旧记忆的标签与关联上下文，严守信任隔离）；
 *   4. MIRIX (arXiv:2507.07957)：多模态视频 Resource Memory 索引检索。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 24 * 3_600_000;

function shanghaiDayStr(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

const TEMPORAL_QUERY_RE = /先后|先发生|后发生|哪个先|谁先|哪天|几号|什么时候|何时|上次|昨天|前天|前几天|之前|最早|最近|那天|时间线|顺序|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}[日号]/i;

/** 判定是否为时间先后/日期类查询 */
export function isTemporalQuery(query) {
  return TEMPORAL_QUERY_RE.test(String(query || '').trim());
}

/** 规范化轻量时间索引（最多 4 条，每条 cue <= 24 字，优先保留首条、末条与跨日转折点） */
export function normalizeTemporalAnchors(rawAnchors, { maxItems = 4, maxCueChars = 24 } = {}) {
  if (!Array.isArray(rawAnchors) || !rawAnchors.length) {
    return { temporalAnchors: [], eventSpan: null };
  }
  const parsed = [];
  const seen = new Set();
  for (const item of rawAnchors) {
    if (!item || typeof item !== 'object') continue;
    const ms = Date.parse(item.at || item.occurredAt || item.createdAt || '');
    if (!Number.isFinite(ms)) continue;
    const at = new Date(ms).toISOString();
    const day = shanghaiDayStr(ms);
    const cue = String(item.cue || item.title || item.text || '').replace(/\s+/g, ' ').trim().slice(0, maxCueChars);
    const dedupKey = `${day}|${cue}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    parsed.push({ ms, at, day, cue });
  }
  if (!parsed.length) return { temporalAnchors: [], eventSpan: null };
  parsed.sort((a, b) => a.ms - b.ms);

  const eventSpan = { startAt: parsed[0].at, endAt: parsed[parsed.length - 1].at };
  let picked = parsed;
  if (parsed.length > maxItems) {
    const keepIdx = new Set([0, parsed.length - 1]);
    for (let i = 1; i < parsed.length - 1 && keepIdx.size < maxItems; i += 1) {
      if (parsed[i].day !== parsed[i - 1].day) keepIdx.add(i);
    }
    for (let i = 1; i < parsed.length - 1 && keepIdx.size < maxItems; i += 1) {
      keepIdx.add(i);
    }
    picked = [...keepIdx].sort((a, b) => a - b).map((i) => parsed[i]);
  }
  return {
    temporalAnchors: picked.map(({ at, day, cue }) => ({ at, day, cue })),
    eventSpan,
  };
}

/** 紧凑格式化事件时间跨度（按上海时区） */
export function formatTemporalSpan(eventSpan) {
  if (!eventSpan || typeof eventSpan !== 'object') return '';
  const sMs = Date.parse(eventSpan.startAt || '');
  const eMs = Date.parse(eventSpan.endAt || eventSpan.startAt || '');
  if (!Number.isFinite(sMs)) return '';
  const sDay = shanghaiDayStr(sMs);
  const eDay = Number.isFinite(eMs) ? shanghaiDayStr(eMs) : sDay;
  return sDay === eDay ? sDay : `${sDay}~${eDay}`;
}

/** 提取结构化日期词项（YYYY-MM-DD / YYYY-MM / MM-DD），用于轻量 terms 索引 */
export function extractTemporalTerms(temporalAnchors = [], eventSpan = null) {
  const days = new Set();
  for (const a of (Array.isArray(temporalAnchors) ? temporalAnchors : [])) {
    if (a?.day && /^\d{4}-\d{2}-\d{2}$/.test(a.day)) days.add(a.day);
  }
  for (const raw of [eventSpan?.startAt, eventSpan?.endAt]) {
    const ms = Date.parse(raw || '');
    if (Number.isFinite(ms)) days.add(shanghaiDayStr(ms));
  }
  const tokens = new Set();
  for (const d of days) {
    tokens.add(d);
    tokens.add(d.slice(0, 7));
    tokens.add(d.slice(5, 10));
  }
  return [...tokens];
}

/** 1. SimpleMem：将相对时间词标注出北京时间绝对日期，防止跨天失真 */
export function disambiguateTemporalText(text, refMs = Date.now()) {
  const raw = String(text ?? '');
  if (!raw || raw.length > 2000) return raw;
  const rules = [
    { re: /(今早|今天|今晚)(?!\s*[（(]\d{4}-\d{2}-\d{2}[)）])/g, offsetDays: 0 },
    { re: /(昨晚|昨天)(?!\s*[（(]\d{4}-\d{2}-\d{2}[)）])/g, offsetDays: -1 },
    { re: /(前天|前晚)(?!\s*[（(]\d{4}-\d{2}-\d{2}[)）])/g, offsetDays: -2 },
    { re: /(明天|明早)(?!\s*[（(]\d{4}-\d{2}-\d{2}[)）])/g, offsetDays: 1 },
  ];
  let out = raw;
  for (const r of rules) {
    const dateStr = shanghaiDayStr(refMs + r.offsetDays * DAY_MS);
    out = out.replace(r.re, `$1(${dateStr})`);
  }
  return out;
}

/** 2. SimpleMem：意图感知自适应召回规划（轻闲聊省 token，复杂多跳全开） */
export function planMemoryRecallBudget(query, { maxChars = 3200, limit = 8 } = {}) {
  const q = String(query ?? '').trim();
  const deepRe = /之前|上次|以前|还记得|最早|历史|时间线|对比|总结|复盘|那次|那天|前几天|视频里|论文|怎么回事|为什么|原因|一直|变化|演进/i;
  const lightGreetRe = /^(?:早|早安|早上好|午安|晚安|你好|哈喽|hi|hello|在吗|嗯+|好呀|好的|行|ok|收到|谢谢|哈哈+|笑死|草|离谱|确实|可以|推|清掉|重试)[！!。.~～?\s]*$/i;

  if (!q || lightGreetRe.test(q) || (q.length <= 7 && !deepRe.test(q) && !/[A-Za-z0-9]{3,}/.test(q))) {
    return {
      tier: 'light',
      limit: Math.min(limit, 4),
      maxChars: Math.min(maxChars, 1100),
      enablePpr: false,
      enableVaultBridge: false,
    };
  }
  if (deepRe.test(q) || q.length >= 28) {
    return { tier: 'deep', limit, maxChars, enablePpr: true, enableVaultBridge: true };
  }
  return {
    tier: 'standard',
    limit,
    maxChars,
    enablePpr: true,
    enableVaultBridge: false,
  };
}

/** 3. Agent Zero / Provenance-Aware：显式标注事件真实发生日期与距今天数 */
export function formatProvenanceStamp(isoTime, nowMs = Date.now()) {
  const ts = Date.parse(String(isoTime || ''));
  if (!Number.isFinite(ts)) return '';
  const eventDay = shanghaiDayStr(ts);
  const todayDay = shanghaiDayStr(nowMs);
  const diffDays = Math.round((Date.parse(`${todayDay}T00:00:00Z`) - Date.parse(`${eventDay}T00:00:00Z`)) / DAY_MS);
  const shortDay = eventDay.slice(5); // MM-DD
  if (diffDays <= 0) return `${shortDay}·今天`;
  if (diffDays === 1) return `${shortDay}·昨天`;
  if (diffDays === 2) return `${shortDay}·前天`;
  return `${shortDay}·${diffDays}天前`;
}

function quickTokens(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9_]{3,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,4}/g)) {
    out.add(m[0]);
    if (m[0].length >= 3) {
      for (let i = 0; i <= m[0].length - 2; i += 1) out.add(m[0].slice(i, i + 2));
    }
  }
  return out;
}

/** 4. A-MEM：卡片盒双向演化（新记忆反向更新最相关旧记忆的标签与关联上下文，低信任绝不改高信任） */
export function evolveLinkedMemoriesOnDb(db, {
  newMemory,
  candidates = [],
  maxUpdates = 2,
  minOverlap = 0.22,
} = {}) {
  if (!db || !newMemory?.id) return { updated: 0, ids: [] };
  const newTrust = newMemory.trustLevel || 'low';
  const newTitle = String(newMemory.payload?.title || '').trim();
  const newText = String(newMemory.payload?.text || '').trim();
  const newTags = Array.isArray(newMemory.payload?.tags) ? newMemory.payload.tags.filter(Boolean) : [];
  const newMemberTag = newTags.find((t) => String(t).startsWith('member:')) || '';
  const newNonIdentityTags = newTags.filter((t) => !String(t).startsWith('member:'));
  const newToks = quickTokens(`${newTitle} ${newText} ${newNonIdentityTags.join(' ')}`);
  if (newToks.size < 2) return { updated: 0, ids: [] };

  const scored = [];
  for (const old of candidates || []) {
    if (!old || old.id === newMemory.id || old.status !== 'active') continue;
    // 严格信任隔离：低信任外源新知绝不反向修改高信任私域记忆
    if (newTrust !== 'high' && old.trustLevel === 'high') continue;
    if (old.scope?.visibility !== newMemory.scope?.visibility) continue;
    const oldScopeKey = old.scope?.key ?? old.scope?.scopeKey ?? '';
    const newScopeKey = newMemory.scope?.key ?? newMemory.scope?.scopeKey ?? '';
    if (!oldScopeKey || oldScopeKey !== newScopeKey) continue;
    // 群聊记忆严禁跨成员反向演化，防止不同群友身份标签串联污染
    if (old.scope?.visibility === 'group') {
      const oldMemberTag = (Array.isArray(old.payload?.tags) ? old.payload.tags : []).find((t) => String(t).startsWith('member:')) || '';
      if (oldMemberTag !== newMemberTag) continue;
    }
    const oldToks = quickTokens(`${old.payload?.title || ''} ${old.payload?.text || ''} ${(old.payload?.tags || []).filter((t) => !String(t).startsWith('member:')).join(' ')}`);
    if (!oldToks.size) continue;
    let inter = 0;
    for (const t of newToks) if (oldToks.has(t)) inter += 1;
    const overlap = inter / Math.max(2, Math.min(newToks.size, oldToks.size));
    if (overlap >= minOverlap) scored.push({ old, overlap });
  }

  scored.sort((a, b) => b.overlap - a.overlap);
  const targets = scored.slice(0, maxUpdates);
  const updatedIds = [];
  const nowIso = new Date().toISOString();
  const stamp = formatProvenanceStamp(newMemory.occurredAt || nowIso);
  const noteLine = `[关联演化 ${stamp}] ${newTitle || newText.slice(0, 48)}`;

  for (const { old } of targets) {
    const oldScopeKey = old.scope?.key ?? old.scope?.scopeKey ?? '';
    if (!oldScopeKey) continue;
    const prevTags = Array.isArray(old.payload?.tags) ? old.payload.tags : [];
    const mergedTags = [...new Set([...prevTags, ...newNonIdentityTags])].slice(0, 10);
    const prevNotes = Array.isArray(old.payload?.contextNotes) ? old.payload.contextNotes : [];
    if (prevNotes.some((n) => String(n).includes(newTitle || newText.slice(0, 24)))) continue;
    const nextNotes = [...prevNotes, noteLine].slice(-4);
    const nextPayload = { ...old.payload, tags: mergedTags, contextNotes: nextNotes };
    const evtId = `evt-${crypto.randomUUID()}`;
    db.prepare(`
      INSERT INTO events (
        event_id, idempotency_key, aggregate_id, aggregate_type, event_type,
        visibility, platform, scope_key, recorded_at, occurred_at,
        source_json, confidence, payload_json, supersedes_json, causation_id,
        trust_level, source_channel
      ) VALUES (?, ?, ?, 'memory', 'memory.revised', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
    `).run(
      evtId,
      `amem:${old.id}:${newMemory.id}`,
      old.id,
      old.scope?.visibility || 'private',
      old.scope?.platform || 'cross',
      oldScopeKey,
      nowIso,
      old.occurredAt || nowIso,
      JSON.stringify({ kind: 'amem_evolve', channel: 'internal', trustLevel: old.trustLevel || 'low', ref: newMemory.id }),
      Number(old.confidence ?? 0.85),
      JSON.stringify(nextPayload),
      newMemory.id,
      old.trustLevel || 'low',
      old.sourceChannel || 'internal',
    );
    updatedIds.push(old.id);
  }
  return { updated: updatedIds.length, ids: updatedIds };
}

/** 5. MIRIX：检索已观看视频的多模态 Resource Memory 索引 */

export function canRecallOwnerVideo(viewer, ownerQQ) {
  const keys = viewer?.privateKeys;
  const owner = String(ownerQQ || '').trim();
  return !viewer?.groupId && Array.isArray(keys) && keys.length > 0 &&
    keys.every(key => key === 'direct' || key === 'pet' || (owner && key === 'private:' + owner));
}

export function searchVideoResources(dataDir, query, { limit = 2 } = {}) {
  const q = String(query || '').trim();
  if (!dataDir || q.length < 2) return [];
  const indexFile = path.join(dataDir, 'explore-cache', 'videos', 'index.json');
  try {
    if (!fs.existsSync(indexFile)) return [];
    const list = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (!Array.isArray(list) || !list.length) return [];
    const qToks = quickTokens(q);
    const wantsVideo = /视频|b站|bilibili|bv[0-9a-z]+|刚才看|前几天看|里面说|画面|分镜/i.test(q);
    if (!qToks.size && !wantsVideo) return [];
    const scored = [];
    for (const item of list) {
      const hay = `${item.title || ''} ${item.author || ''} ${item.visualSummary || ''} ${item.transcriptExcerpt || ''}`.toLowerCase();
      let hits = 0;
      for (const t of qToks) if (hay.includes(t)) hits += 1;
      const ratio = qToks.size ? hits / qToks.size : 0;
      if (hits >= 1 && (ratio >= 0.25 || (wantsVideo && hits >= 1))) {
        scored.push({ item, score: ratio + hits * 0.15 + (wantsVideo ? 0.2 : 0) });
      }
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.item);
  } catch {
    return [];
  }
}

/** 6. VENOM Evidence-Preserving Memory：为摘要/巩固记忆保留原始对话证据锚点，防反复压缩失真 */
export function buildEvidenceAnchor({ quote = '', speaker = 'owner', channel = 'direct', occurredAt = '', eventId = '' } = {}) {
  const cleanQuote = String(quote || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (cleanQuote.length < 4) return null;
  const at = occurredAt && Number.isFinite(Date.parse(occurredAt))
    ? new Date(occurredAt).toISOString()
    : new Date().toISOString();
  const digest = crypto.createHash('sha1').update(`${speaker}|${channel}|${cleanQuote}`).digest('hex').slice(0, 10);
  return {
    id: eventId ? String(eventId).slice(0, 48) : `ev-${digest}`,
    speaker: String(speaker || 'owner').slice(0, 20),
    channel: String(channel || 'direct').slice(0, 24),
    at,
    quote: cleanQuote,
  };
}

export function mergeEvidenceAnchors(existing = [], incoming = [], maxKeep = 4) {
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(incoming) ? incoming : []), ...(Array.isArray(existing) ? existing : [])]) {
    if (!raw || !raw.quote) continue;
    const key = String(raw.id || raw.quote).slice(0, 48);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= maxKeep) break;
  }
  return out;
}
