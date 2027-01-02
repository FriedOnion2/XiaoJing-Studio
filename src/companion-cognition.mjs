/**
 * 2026 前沿伴侣认知模块（零外部依赖）：
 *   1. Reconsider Gate（Before Bringing It Up）：按对话氛围/情绪决定记忆与待办「可直接提 / 隐性背景 / 暂缓提及」
 *   2. DualMem（Persona-Conditioned Memory）：客观事实与小鲸第一人称主观印象成对存储与展示
 *   3. Inner Thoughts Pool（Proactive Inner Thoughts）：后台隐式念头池（热度随时间衰减，攒够想说的话才开口）
 */
import crypto from 'node:crypto';
import { justMentioned, presentFeeling, selectionFor } from './memory-selection.mjs';
import { analyzeTurnAffect } from './emotion-core.mjs';
import { matchesViewerScope } from './memory-cache.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { evidenceKeys } from './context-budget.mjs';

const CASUAL_RE = /^(?:早安|早啊|早上好|午安|晚安|哈哈+|笑死|摸摸|抱抱|在吗|干嘛呢|吃了吗|下班了|周末快乐|圣诞快乐)/i;
const TECH_LOOP_RE = /核查|排查|报错|retcode|熔断|退避|机制|源码|归档|模板噪声|token|脚本|日志|bug/i;
const NEGATIVE_MEM_RE = /死机|崩溃|被封|失败|报错|烦躁|难过|委屈|吵架|发烧|住院|失眠|痛苦|白忙|加班|被拒|失落|故障|受伤|去世|离世|创伤|伤疤|抑郁|焦虑|倒霉|生气|烦心|伤心|分手|失业|被裁/;
const CHEERFUL_RE = /开心|哈哈|笑死|好玩|不错|太爽|庆祝|续费|搞定|成功|礼物|圣诞|周末/;

export function classifyConversationTone(queryText = '', mood = '') {
  const q = String(queryText || '').trim();
  if (!q) return 'normal';
  if (TECH_LOOP_RE.test(q) || /查一下|核对|自检|修一下|代码|配置/.test(q)) return 'technical';
  if (CASUAL_RE.test(q) && q.length <= 28) return 'casual_greeting';
  if (CHEERFUL_RE.test(q) || /雀跃|小骄傲|好奇/.test(String(mood || ''))) return 'cheerful';
  return 'normal';
}

// 同一主题的常见不同说法同时受禁提和用户主动点题规则约束。
const topicGroups = [
  /住院|入院|病房|出院|医院|住进医院|手术|病床|生病/,
  /失业|被裁|裁员|丢了工作|被辞退/, /分手|失恋|前任/, /吵架|争吵|闹矛盾/,
  /报错|故障|死机|崩溃/, /失眠|睡不着/, /失败|挫败/, /痛苦|伤心|难过/,
];
export const sharedTopic = (a, b) => topicGroups.some(re => re.test(a) && re.test(b))
  || (a.match(NEGATIVE_MEM_RE) || []).some(word => b.includes(word));
const asList = value => Array.isArray(value) ? value : value ? [value] : [];
const itemBody = it => [it.title, it.body, it.text, it.quote, it.topic, it.payload?.text, it.line, ...asList(it.tags)].filter(Boolean).join(' ');
export function isTopicForbidden(body, context = {}) {
  return [...asList(context.forbiddenTopics), ...asList(context.doNotMention)].some(topic =>
    topic === true || (typeof topic === 'string' && topic.trim() && (body.includes(topic.trim()) || sharedTopic(topic, body))));
}

function outsideScope(it, { viewer, scopeKey, scope, allowedScopes, channel }) {
  const visibility = it.scope?.visibility ?? it.visibility;
  const key = it.scope?.key ?? it.scopeKey ?? (typeof it.scope === 'string' ? it.scope : '');
  const expected = scopeKey ?? scope?.key ?? scope;
  if (it.crossScope || it.scopeAllowed === false || (expected && key && key !== expected)
      || (allowedScopes && key && !allowedScopes.includes(key))) return true;
  if (!viewer) return channel === 'qq_group' && visibility === 'private';
  if (visibility) return !matchesViewerScope({ visibility, key }, viewer);
  return !!key && !viewer.privateKeys?.includes(key) && key !== viewer.groupId;
}

export function reconsiderMemoryItems(items = [], context = {}) {
  const { queryText = '', mood = '' } = context;
  const tone = context.tone || classifyConversationTone(queryText, mood);
  const affect = context.affect || analyzeTurnAffect({ text: queryText, recentMessages: context.recentMessages });
  const light = ['cheerful', 'casual_greeting', 'casual', 'light'].includes(tone) || /轻松|闲聊|今天过得怎么样|随便聊/.test(queryText)
    || /开心|轻松/.test(mood);
  return items.map(it => {
    const body = itemBody(it);
    const decide = (decision, text = '') => ({ id: it.id, decision, text });
    if (it.doNotMention || it.payload?.doNotMention || isTopicForbidden(body, context)
        || asList(context.doNotMention).includes(it.id) || outsideScope(it, context)
        || it.forgotten || it.payload?.tombstone || ['forgotten','deleted','superseded'].includes(it.status)
        || it.trusted === false || ['low','untrusted'].includes(it.trustLevel)) return decide('reject');
    if (presentFeeling(queryText) || (justMentioned(it, context.recentMessages) &&
        !/再说|再讲|重复|重述|复述|记得|上次|回忆|之前/.test(queryText))) return decide('defer');
    if (!context.changedSubject && /现在|今天|暂时|这会/.test(queryText) && /不想|不要|不喜欢/.test(queryText) && /喜欢|偏好/.test(body))
      return decide('background', '尊重当下意愿，保留改变主意的空间。');

    // A method that failed is relevant to the same task. Keep the full text for
    // forbidden-topic checks above and retain the ordinary gate for personal distress.
    const affectText = context.proceduralRecall ? body.replace(/失败|报错|故障/g, '') : body;
    const negative = NEGATIVE_MEM_RE.test(affectText) || topicGroups.some(re => re.test(affectText)) || it.negative || it.valence === 'negative';
    const requested = sharedTopic(queryText, body) || [it.title, it.topic, it.body, it.text].some(t => t?.length >= 2 && queryText.includes(t));
    if (affect.disturbLevel === 'quiet' || context.disturbLevel === 'quiet') return decide('defer');
    if (!requested && negative && (light || affect.disturbLevel === 'low')) return decide('defer');
    if (!requested && (it.sensitive || negative)) return decide('ask_first', '若要谈及过往，先征询意愿，勿透露细节。');
    if (!requested && (it.backgroundOnly || affect.disturbLevel === 'low'
        || (!context.changedSubject && /今天|暂时|这会/.test(queryText) && /不想|不要/.test(queryText) && /喜欢|偏好/.test(body)))) {
      return decide('background', '尊重当下意愿，不追问、不提及过往细节，不改变长期偏好。');
    }
    const evidenceRefs = evidenceKeys(it).filter(key => key !== it.id);
    return { ...decide('mention', it.line || body), ...(evidenceRefs.length && { evidenceRefs }) };
  });
}

export function reconsiderContextBlocks(blocks, context = {}) {
  return Object.fromEntries(Object.entries(blocks).map(([key, value]) => {
    const text = typeof value === 'string' ? value : value?.text || '';
    // 摘要可能跨行叙述同一事件，整块裁决，避免残留相邻行的暗示。
    const [result] = reconsiderMemoryItems([{ ...(typeof value === 'object' ? value : {}), text }], context);
    return [key, result.decision === 'mention' ? text : ''];
  }));
}

export function gateChatMemory(recalled, blocks, context) {
  const items = recalled.items || [];
  const forbiddenTopics = [...asList(context.forbiddenTopics), ...asList(recalled.forbiddenTopics),
    ...items.filter(it => it.doNotMention || it.payload?.doNotMention).flatMap(it => [it.title, it.body, it.text, it.topic, it.payload?.text]).filter(Boolean)];
  const affect = analyzeTurnAffect({ text: context.queryText, recentMessages: context.recentMessages });
  const primary = selectionFor(context.queryText, items, sharedTopic);
  // A tool can refine the topic, never widen consent or impersonate a user
  // explicitly asking to revisit a sensitive event.
  const pick = context.lookupText ? selectionFor(context.lookupText, items, sharedTopic) : primary;
  const ctx = { ...context, forbiddenTopics, affect };
  const decisions = reconsiderMemoryItems(items, { ...ctx, changedSubject: primary.changedSubject }).map((d, i) =>
    d.decision === 'reject' || (pick.allows(items[i]) && (pick === primary || primary.relevant(itemBody(items[i]))))
      ? d : { id: d.id, decision: 'defer', text: '' });
  const usedIds = decisions.filter(d => d.text && d.decision === 'mention' && d.id).map(d => d.id);
  const relevant = value => pick.relevant(value) && (pick === primary || primary.relevant(value));
  const resources = recalled.resources?.filter(relevant).join('\n') || (!items.length && recalled.text && relevant(recalled.text) ? recalled.text : '');
  const gated = reconsiderContextBlocks({ ...blocks, resources }, ctx);
  for (const key of ['semanticObs', 'browseDigest', 'openLoops', 'crossDigest', 'vaultBridge']) {
    if (gated[key] && !pick.relevant(gated[key])) gated[key] = '';
  }
  const discussingInterests = gated.browseDigest || /兴趣|感兴趣|好奇|你(?:自己)?喜欢/.test(context.queryText);
  if (gated.interestSelf && !(discussingInterests ? pick.permitted : pick.relevant)(gated.interestSelf)) gated.interestSelf = '';
  const guidance = affect.disturbLevel === 'quiet' ? '老爹想静静，简短回应后留空间，不追问。'
    : affect.disturbLevel === 'low' ? '可能在苦笑或隐忍，温和接住情绪，不庆祝、不追问。' : '';
  const text = [...new Set([guidance, ...Object.values(gated), ...decisions.map(d => d.text)].filter(Boolean))].join('\n\n');
  return { text, guidance, gated, usedIds, decisions, context: ctx, filterHistory: messages => messages.filter(m => !isTopicForbidden(String(m.content), ctx)) };
}

/** 兼容旧版纯文本召回及待办过滤。 */
export function reconsiderMemoryContext({ queryText = '', mood = '', recalledText = '', openLoopsBlock = '', channel = 'direct' } = {}) {
  const tone = classifyConversationTone(queryText, mood);
  let filteredOpenLoops = String(openLoopsBlock || '');
  let deferredLoopsCount = 0;

  if (filteredOpenLoops && (tone === 'casual_greeting' || channel === 'morning_brief')) {
    const lines = filteredOpenLoops.split('\n');
    const kept = [];
    for (const line of lines) {
      if (/^[-•\d]/.test(line.trim()) && TECH_LOOP_RE.test(line)) {
        deferredLoopsCount += 1;
        continue;
      }
      kept.push(line);
    }
    const bodyLines = kept.filter((l) => /^[-•\d]/.test(l.trim()));
    filteredOpenLoops = bodyLines.length ? kept.join('\n') : '';
  }

  let annotatedRecall = String(recalledText || '');
  let memoryUsageHint = 'mention_ok';
  if (annotatedRecall && (tone === 'cheerful' || tone === 'casual_greeting') && NEGATIVE_MEM_RE.test(annotatedRecall) && !NEGATIVE_MEM_RE.test(queryText)) {
    memoryUsageHint = 'background_only';
    annotatedRecall = '【Reconsider】保持轻松，不主动翻旧账。';
  }

  return {
    tone,
    memoryUsageHint,
    deferredLoopsCount,
    openLoopsBlock: filteredOpenLoops,
    recalledText: annotatedRecall,
  };
}

/** DualMem：把客观事实与小鲸第一人称主观印象配对绑定 */
export function attachPersonaInsight({ title = '', text = '', insight = '', mood = '轻松', sourceKind = '' } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText || /【小鲸主观印象】/.test(cleanText)) return cleanText;
  let subjective = String(insight || '').trim();
  if (!subjective) {
    const t = String(title || '').trim();
    if (sourceKind === 'curiosity_explore' || sourceKind === 'autonomous_owner_push') {
      subjective = `当时心情「${mood || '好奇'}」，觉得${t ? `「${t.slice(0, 24)}」` : '这条内容'}挺有意思，记下来回头还能跟老爹唠。`;
    } else if (sourceKind === 'self_reflection') {
      subjective = `这是我复盘后自己琢磨出来的经验，下次碰到类似情况得长个心眼。`;
    } else {
      subjective = `记住这件事不光是存个事实，更是我和老爹相处里值得留心的点（当时心情：${mood || '轻松'}）。`;
    }
  }
  return `${cleanText}\n【小鲸主观印象】${subjective.slice(0, 140)}`;
}

/** Inner Thoughts Pool：后台隐式内心独白池（热情度随时间衰减，攒够想说的话才开口） */
export function createInnerThoughtsPool({ dataDir, traceHub = null } = {}) {
  const file = path.join(dataDir, 'inner-thoughts.json');

  function load() {
    try {
      const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function save(list) {
    const trimmed = (list || []).slice(-32);
    atomicWriteFile(file, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
    return trimmed;
  }

  function computeEffectiveMotivation(item, nowMs = Date.now()) {
    const base = Math.max(0.05, Math.min(1, Number(item?.motivation) || 0.5));
    const ttlH = Math.max(2, Math.min(72, Number(item?.ttlHours) || 18));
    const ageH = Math.max(0, (nowMs - Date.parse(item?.updatedAt || item?.createdAt || 0)) / 3_600_000);
    if (!Number.isFinite(ageH)) return base * 0.5;
    return Number((base * Math.exp(-ageH / ttlH)).toFixed(3));
  }

  function addThought({ topic = '', thought = '', motivation = 0.68, source = 'browse', ttlHours = 18, sourceMemoryId = '', cooldownDays = 7, nowMs = Date.now() } = {}) {
    const cleanThought = String(thought || '').trim().slice(0, 220);
    if (cleanThought.length < 4) return null;
    const cleanTopic = String(topic || '').trim().slice(0, 60);
    const cleanMemId = String(sourceMemoryId || '').trim().slice(0, 64);
    const nowIso = new Date(nowMs).toISOString();
    const list = load();
    // 同一条老记忆在冷却期内（默认 7 天）不重复触发“灵光一闪”，防反复翻旧账
    if (cleanMemId) {
      const cdMs = Math.max(1, Number(cooldownDays) || 7) * 86_400_000;
      const recentSameMem = list.find((x) => x.sourceMemoryId === cleanMemId && Number.isFinite(Date.parse(x.updatedAt || x.createdAt || '')) && (nowMs - Date.parse(x.updatedAt || x.createdAt || '')) < cdMs);
      if (recentSameMem) return null;
    }
    const existing = list.find((x) => !x.spoken && ((cleanTopic && x.topic === cleanTopic) || x.thought === cleanThought));
    if (existing) {
      existing.motivation = Math.min(1, Number(existing.motivation || 0.6) + 0.14);
      existing.thought = cleanThought;
      existing.updatedAt = nowIso;
      if (cleanMemId && !existing.sourceMemoryId) existing.sourceMemoryId = cleanMemId;
      save(list);
      return existing;
    }
    const item = {
      id: `th-${crypto.randomBytes(4).toString('hex')}`,
      topic: cleanTopic,
      thought: cleanThought,
      motivation: Math.max(0.1, Math.min(1, Number(motivation) || 0.68)),
      source: String(source || 'browse').slice(0, 32),
      ...(cleanMemId ? { sourceMemoryId: cleanMemId } : {}),
      ttlHours: Math.max(2, Math.min(72, Number(ttlHours) || 18)),
      spoken: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    list.push(item);
    save(list);
    traceHub?.record?.({ channel: 'autonomous', stage: 'info', summary: `内心念头池入池（热度 ${item.motivation}）：${cleanThought.slice(0, 48)}` });
    return item;
  }

  function listActive(nowMs = Date.now()) {
    return load()
      .filter((x) => !x.spoken)
      .map((x) => ({ ...x, effectiveMotivation: computeEffectiveMotivation(x, nowMs) }))
      .filter((x) => x.effectiveMotivation >= 0.18)
      .sort((a, b) => b.effectiveMotivation - a.effectiveMotivation);
  }

  function pickBestThought({ minMotivation = 0.58, nowMs = Date.now() } = {}) {
    const top = listActive(nowMs)[0] || null;
    return (top && top.effectiveMotivation >= minMotivation) ? top : null;
  }

  function markSpoken(id) {
    if (!id) return false;
    const list = load();
    const hit = list.find((x) => x.id === id);
    if (!hit) return false;
    hit.spoken = true;
    hit.spokenAt = new Date().toISOString();
    save(list);
    return true;
  }

  function buildThoughtsPromptBlock(nowMs = Date.now(), limit = 3) {
    const active = listActive(nowMs).slice(0, limit);
    if (!active.length) return '';
    return `【你心里刚攒着想跟老爹聊的小念头（Inner Thoughts）】\n${active.map((x) => `- (${Math.round(x.effectiveMotivation * 100)}%) ${x.topic ? `[${x.topic}] ` : ''}${x.thought}`).join('\n')}`;
  }

  return { load, addThought, listActive, pickBestThought, markSpoken, buildThoughtsPromptBlock, computeEffectiveMotivation };
}
