/**
 * 记忆生命周期管理层：
 *   1. 持久化短期工作记忆 + 滚动摘要（Rolling Summary），解决长对话断片与 QQ 重启失忆；
 *   2. 跨通道主人近况便签（仅 direct / owner QQ 私聊互通，绝不泄露给群聊）；
 *   3. 写入重要性门控 + 48 小时暂存区（Staging），杜绝寒暄废话污染长期库；
 *   4. 睡眠期整合（Sleep-time Compute）：清理过期暂存、合并提炼、检测事实替代并补算向量。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { formatProvenanceStamp, normalizeTemporalAnchors } from './memory-v2.mjs';
import { resolveRoleTarget } from './capability-router.mjs';
import { resolveMemoryTrust } from './memory.mjs';

const LOW_SIGNAL_RE = /^(?:早安|早上好|午安|晚安|你好|哈喽|hello|hi|在吗|在不在|哈哈+|呵+|嗯+|哦+|好呀|好的|行|ok|收到|谢谢|拜拜|摸摸|抱抱|晚安呀|辛苦了|加油)[！!。.~～?？\s]*$/i;
const HIGH_SIGNAL_RE = /记住|别忘|不要忘|记得|以后|约定|答应|答应你|答应我|提醒我|我喜欢|我讨厌|我不喜欢|我不吃|我爱吃|习惯|生日|目标|计划|决定|重要|一定|改成|换成|已经结束|不再/;
const EMOTIONAL_RE = /开心|难过|委屈|生气|担心|焦虑|崩溃|感动|想你|抱歉|对不起|吓死了|太好了|好累|失眠|烦死了/;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function evaluateChatImportance(userText, replyText = '') {
  const u = String(userText ?? '').trim();
  const r = String(replyText ?? '').trim();
  if (!u) return { score: 0, tier: 'drop', emotional: false, quote: '', reason: 'empty' };
  const stripped = u.replace(/@\S+/g, '').replace(/\s+/g, ' ').trim();
  if (stripped.length <= 2 || LOW_SIGNAL_RE.test(stripped)) {
    return { score: 15, tier: 'drop', emotional: false, quote: '', reason: 'low_signal_greeting' };
  }
  let score = 38;
  const reasons = [];
  if (stripped.length >= 25) { score += 10; reasons.push('substantial'); }
  if (stripped.length >= 80) { score += 10; reasons.push('detailed'); }
  if (HIGH_SIGNAL_RE.test(stripped)) { score += 28; reasons.push('explicit_fact_or_commitment'); }
  const emotional = EMOTIONAL_RE.test(stripped);
  if (emotional) { score += 16; reasons.push('emotional'); }
  if (/[？?]/.test(stripped) && stripped.length < 18 && !HIGH_SIGNAL_RE.test(stripped) && !emotional) {
    score -= 10;
    reasons.push('short_question');
  }
  score = Math.max(0, Math.min(100, score));
  const tier = score >= 65 ? 'immediate' : score >= 35 ? 'staging' : 'drop';
  const quote = (tier !== 'drop' && stripped.length >= 6) ? stripped.slice(0, 120) : '';
  return { score, tier, emotional, quote, reason: reasons.join(',') || 'normal' };
}

function compactToSummary(prevSummary, evictedMessages, maxChars = 520) {
  const snippets = [];
  if (prevSummary) snippets.push(String(prevSummary).trim());
  for (const m of evictedMessages) {
    const who = m.role === 'assistant' ? '小鲸' : '对方';
    const text = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!text || LOW_SIGNAL_RE.test(text)) continue;
    snippets.push(`${who}:${text}`);
  }
  const merged = snippets.join('；');
  if (merged.length <= maxChars) return merged;
  return `…${merged.slice(-(maxChars - 1))}`;
}

export function createMemoryLifecycle({
  configStore,
  memoryEngine,
  llmEngine = null,
  traceHub = null,
  localModelScript = 'F:\\whale-embed\\start-local-memory-model.ps1',
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
}) {
  const dataDir = configStore.dataDir;
  const shortTermFile = path.join(dataDir, 'short-term-memory.json');
  const stagingFile = path.join(dataDir, 'memory-staging.json');
  let consolidateChain = Promise.resolve();

  const OPEN_LOOP_USER_RE = /提醒我|别忘了?|晚点(?:再|去|换)|改天再|明天(?:要|有|去)|后天(?:要|有|去)|下周(?:要|有|去)|面试|预约|帮我盯着/;
  const OPEN_LOOP_AI_RE = /晚点(?:换|再|接着|去)|回头再(?:查|看)|这条线[^。！？\n]{0,16}(?:接着查|再查)/;

  function loadShortTerm() {
    const raw = readJsonSafe(shortTermFile, { version: 1, conversations: {}, crossChannelDigest: [], openLoops: [] });
    if (!raw.conversations || typeof raw.conversations !== 'object') raw.conversations = {};
    if (!Array.isArray(raw.crossChannelDigest)) raw.crossChannelDigest = [];
    if (!Array.isArray(raw.openLoops)) raw.openLoops = [];
    return raw;
  }

  function appendOpenLoopToState(state, { text, source = 'chat', ref = '' }) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (clean.length < 4) return null;
    const nowMs = Date.now();
    state.openLoops = (state.openLoops || []).filter((it) => {
      if (it.status === 'done') return (nowMs - Date.parse(it.updatedAt || it.createdAt || 0)) <= 48 * 3_600_000;
      return (nowMs - Date.parse(it.createdAt || 0)) <= 7 * 24 * 3_600_000;
    });
    const norm = clean.slice(0, 24).toLowerCase();
    const dup = state.openLoops.find((it) => it.status === 'open' && it.text.slice(0, 24).toLowerCase() === norm);
    if (dup) { dup.updatedAt = new Date(nowMs).toISOString(); if (ref) dup.ref = String(ref).slice(0, 160); return dup; }
    const item = {
      id: `lp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      text: clean,
      source: String(source || 'chat'),
      ref: String(ref || '').slice(0, 160),
      status: 'open',
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    state.openLoops.unshift(item);
    state.openLoops = state.openLoops.slice(0, 16);
    return item;
  }

  function saveShortTerm(state) {
    atomicWriteFile(shortTermFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function loadStaging() {
    const raw = readJsonSafe(stagingFile, { version: 1, items: [], lastConsolidatedAt: null });
    if (!Array.isArray(raw.items)) raw.items = [];
    return raw;
  }

  function saveStaging(state) {
    atomicWriteFile(stagingFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function getConversationContext(convKey, { keepRecent = 16 } = {}) {
    const state = loadShortTerm();
    const conv = state.conversations[convKey] || { summary: '', messages: [], updatedAt: null };
    const recent = (Array.isArray(conv.messages) ? conv.messages : []).slice(-keepRecent);
    const messages = [];
    if (conv.summary && conv.summary.trim()) {
      messages.push({ role: 'assistant', content: `【更早对话滚动摘要】${conv.summary.trim()}` });
    }
    for (const m of recent) {
      messages.push({ role: m.role, content: m.content });
    }
    return { summary: conv.summary || '', recent, messages, totalStored: (conv.messages || []).length };
  }

  function appendConversationTurn(convKey, { userContent, assistantContent, keepRecent = 16, ownerChannel = '' } = {}) {
    const state = loadShortTerm();
    const conv = state.conversations[convKey] || { summary: '', messages: [], updatedAt: null };
    if (!Array.isArray(conv.messages)) conv.messages = [];
    const nowIso = new Date().toISOString();
    if (userContent) conv.messages.push({ role: 'user', content: String(userContent), at: nowIso });
    if (assistantContent) conv.messages.push({ role: 'assistant', content: String(assistantContent), at: nowIso });

    const limit = Math.max(6, Math.min(40, Number(keepRecent) || 16));
    if (conv.messages.length > limit) {
      const overflow = conv.messages.splice(0, conv.messages.length - limit);
      conv.summary = compactToSummary(conv.summary, overflow, 520);
    }
    conv.updatedAt = nowIso;
    state.conversations[convKey] = conv;

    // 仅主人私域通道（direct / qq_owner_private）更新跨通道近况便签与未完待续悬念，严禁群聊混入
    if (ownerChannel && userContent && !LOW_SIGNAL_RE.test(String(userContent).trim())) {
      state.crossChannelDigest.push({
        channel: ownerChannel,
        at: nowIso,
        note: `老爹(${ownerChannel}): ${String(userContent).replace(/\s+/g, ' ').slice(0, 70)}`,
      });
      if (state.crossChannelDigest.length > 6) {
        state.crossChannelDigest = state.crossChannelDigest.slice(-6);
      }
      if (OPEN_LOOP_USER_RE.test(String(userContent))) {
        appendOpenLoopToState(state, { text: `老爹待办/交代：${String(userContent)}`, source: ownerChannel });
      }
    }
    if ((ownerChannel || convKey === 'direct') && assistantContent && OPEN_LOOP_AI_RE.test(String(assistantContent))) {
      appendOpenLoopToState(state, { text: `我承诺跟进：${String(assistantContent)}`, source: ownerChannel || convKey });
    }
    saveShortTerm(state);
    return { summary: conv.summary, count: conv.messages.length };
  }

  function listOpenLoops({ status = 'open' } = {}) {
    const nowMs = Date.now();
    return (loadShortTerm().openLoops || []).filter((it) => {
      if (status && it.status !== status) return false;
      return it.status !== 'open' || (nowMs - Date.parse(it.createdAt || 0)) <= 7 * 24 * 3_600_000;
    });
  }

  function addOpenLoop({ text, source = 'manual', ref = '' }) {
    const state = loadShortTerm();
    const item = appendOpenLoopToState(state, { text, source, ref });
    if (item) saveShortTerm(state);
    return item;
  }

  function resolveOpenLoop(idOrKeyword) {
    const q = String(idOrKeyword || '').trim().toLowerCase();
    if (!q) return null;
    const state = loadShortTerm();
    const hit = (state.openLoops || []).find((it) => it.status === 'open' && (it.id === idOrKeyword || it.text.toLowerCase().includes(q)));
    if (!hit) return null;
    hit.status = 'done';
    hit.updatedAt = new Date().toISOString();
    saveShortTerm(state);
    return hit;
  }

  function buildOpenLoopsBlock({ maxChars = 320 } = {}) {
    const open = listOpenLoops({ status: 'open' }).slice(0, 5);
    if (!open.length) return '';
    const nowMs = Date.now();
    const lines = ['【未完待续 / 悬念备忘（已标注真实发生日期，切勿把数天前遗留说成“昨晚”；完成后别再重复提）】'];
    let used = lines[0].length;
    for (const it of open) {
      const stamp = formatProvenanceStamp(it.createdAt || it.updatedAt, nowMs);
      const tag = stamp ? `[${stamp}] ` : '';
      const line = `- ${tag}${it.text}${it.ref ? ` (${it.ref})` : ''}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  function clearConversation(convKey) {
    const state = loadShortTerm();
    delete state.conversations[convKey];
    saveShortTerm(state);
  }

  function recordCrossChannelNote(channel, note) {
    const clean = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!channel || !clean) return;
    const state = loadShortTerm();
    state.crossChannelDigest.push({
      channel: String(channel),
      at: new Date().toISOString(),
      note: clean,
    });
    if (state.crossChannelDigest.length > 6) {
      state.crossChannelDigest = state.crossChannelDigest.slice(-6);
    }
    saveShortTerm(state);
  }

  function buildCrossChannelDigest({ excludeChannel = '', maxChars = 280 } = {}) {
    const state = loadShortTerm();
    const nowMs = Date.now();
    const items = (state.crossChannelDigest || []).filter((it) => {
      if (excludeChannel && it.channel === excludeChannel) return false;
      const ageHrs = (nowMs - Date.parse(it.at || 0)) / 3_600_000;
      return Number.isFinite(ageHrs) && ageHrs <= 24;
    });
    if (!items.length) return '';
    const lines = ['【跨通道近况便签（仅主人私域24h内）】'];
    let used = lines[0].length;
    for (const it of items.slice(-3)) {
      const line = `- ${it.note}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  function ingestChatTurn({
    title = '对话记录',
    userText = '',
    replyText = '',
    speakerLabel = '老爹',
    visibility = 'private',
    platform = 'cross',
    scopeKey = 'pet',
    sourceKind = 'direct_studio',
    importanceBoost = 0,
    forceImmediate = false,
    tags = [],
  }) {
    const cfg = configStore.load();
    if (cfg.memory?.autoWriteChat === false) {
      return { action: 'disabled', score: 0 };
    }
    const evalRes = evaluateChatImportance(userText, replyText);
    const finalScore = Math.max(0, Math.min(100, evalRes.score + Number(importanceBoost || 0)));
    const useGate = cfg.memory?.useStagingGate !== false;

    if (useGate && !forceImmediate && evalRes.tier === 'drop') {
      return { action: 'dropped', score: finalScore, reason: evalRes.reason };
    }

    const safeTags = Array.isArray(tags) ? tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 8) : [];
    const trust = resolveMemoryTrust({ sourceKind, visibility, scopeKey });
    const summaryText = `${speakerLabel}说：${String(userText).slice(0, 220)} | 我回：${String(replyText).slice(0, 260)}`;
    const owner = trust.trustLevel === 'high' && visibility !== 'group';
    const utterances = [
      { speaker: owner ? 'owner' : 'user', evidenceType: owner ? 'owner_utterance' : 'user_utterance', text: String(userText).slice(0, 220) },
      { speaker: 'assistant', evidenceType: 'assistant_reply', text: String(replyText).slice(0, 260) },
    ].filter(part => part.text.trim());
    const provenance = { speaker: utterances[0]?.speaker, evidenceType: utterances[0]?.evidenceType, utterances };
    if (!useGate || forceImmediate || finalScore >= 65) {
      const saved = memoryEngine.addMemory({
        title,
        ...provenance,
        text: summaryText,
        quote: evalRes.quote,
        evidence: trust.trustLevel === 'high' ? '一手' : '外源',
        visibility,
        platform,
        scopeKey,
        emotional: evalRes.emotional,
        importance: finalScore,
        sourceKind,
        sourceChannel: trust.sourceChannel,
        tags: safeTags,
      });
      return { action: 'immediate', score: finalScore, trustLevel: trust.trustLevel, reason: evalRes.reason, memory: saved };
    }

    // 中等信号：进入 48 小时暂存区（Staging），等待空闲/睡眠期批量去重提炼
    const st = loadStaging();
    const item = {
      id: `stg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      at: new Date().toISOString(),
      title,
      ...provenance,
      text: summaryText,
      quote: evalRes.quote,
      visibility,
      platform,
      scopeKey,
      sourceKind,
      sourceChannel: trust.sourceChannel,
      trustLevel: trust.trustLevel,
      emotional: evalRes.emotional,
      score: finalScore,
      reason: evalRes.reason,
      tags: safeTags,
    };
    st.items.push(item);
    if (st.items.length > 200) st.items = st.items.slice(-200);
    saveStaging(st);
    return { action: 'staged', score: finalScore, reason: evalRes.reason, stagingId: item.id };
  }

  function consolidateStaging({ useLlm = false, forceAll = false, backfillLimit = 12 } = {}) {
    const run = async () => {
      const cfg = configStore.load();
      const ttlHours = Math.max(1, Number(cfg.memory?.stagingTtlHours ?? 48));
      const startForgetEpoch = memoryEngine.getForgetEpoch?.();
      const st = loadStaging();
      const nowMs = Date.now();
      let expired = 0;
      let promoted = 0;
      const consumedIds = new Set();
      const ready = [];

      for (const it of st.items) {
        const ageHours = (nowMs - Date.parse(it.at || 0)) / 3_600_000;
        if (!forceAll && Number.isFinite(ageHours) && ageHours > ttlHours && Number(it.score || 0) < 48) {
          expired += 1;
          if (it.id) consumedIds.add(it.id);
          continue;
        }
        // 超过 15 分钟空闲、或达到 3 条批量、或强制整合时转正
        if (forceAll || (Number.isFinite(ageHours) && ageHours >= 0.25) || st.items.length >= 3) {
          ready.push(it);
        }
      }

      // 按 scope 与信任等级分组去重合并（严守群聊与私域、高/低信任隔离，绝不跨级提升！）
      const byScope = new Map();
      for (const it of ready) {
        const itemTrust = it.trustLevel === 'high' || it.trustLevel === 'low'
          ? it.trustLevel
          : resolveMemoryTrust({ sourceKind: it.sourceKind, visibility: it.visibility, scopeKey: it.scopeKey, sourceChannel: it.sourceChannel }).trustLevel;
        const memberTag = (Array.isArray(it.tags) ? it.tags : []).find((t) => String(t).startsWith('member:')) || '';
        const key = `${it.visibility}|${it.platform}|${it.scopeKey}|${itemTrust}|${it.visibility === 'group' ? memberTag : ''}`;
        if (!byScope.has(key)) byScope.set(key, []);
        byScope.get(key).push({ ...it, trustLevel: itemTrust });
      }

      const runPowerShell = (args, timeoutMs = 65000) => new Promise((resolve) => {
        let settled = false;
        let child;
        try {
          child = spawnImpl('powershell.exe', args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
        } catch {
          return resolve(false);
        }
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill(); } catch {}
          resolve(false);
        }, timeoutMs);
        child.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(false); } });
        child.on('close', (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code === 0); } });
      });

      const ensureOnDemandLocal8097 = async () => {
        if (!useLlm || !llmEngine || !byScope.size) return async () => {};
        let target;
        try { target = resolveRoleTarget(configStore, 'memory_llm'); } catch { return async () => {}; }
        const baseURL = String(target?.provider?.baseURL || '').trim();
        if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):8097(?:\/|$)/i.test(baseURL)) return async () => {};
        if (!localModelScript || !fs.existsSync(localModelScript)) return async () => {};
        try {
          const h = await fetchImpl('http://127.0.0.1:8097/health', { signal: AbortSignal.timeout(2000) });
          if (h?.ok) return async () => {};
        } catch {}
        const startedOk = await runPowerShell(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', localModelScript], 65000);
        if (!startedOk) return async () => {};
        traceHub?.record({ channel: 'system', stage: 'info', summary: '已按需拉起本机 8097 记忆整理模型' });
        return async () => {
          const stopCmd = "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '--port\\s+8097\\b' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
          await runPowerShell(['-NoProfile', '-Command', stopCmd], 10000);
          traceHub?.record({ channel: 'system', stage: 'info', summary: '记忆整理完成，已关闭按需拉起的 8097 释放显存' });
        };
      };

      let graphLlmIndexed = 0;
      const releaseLocal8097 = await ensureOnDemandLocal8097();
      try {
        for (const group of byScope.values()) {
          const sample = group[0];
          let consolidatedText = group.map((g) => g.text).join('\n').slice(0, 1200);
          let consolidatedQuote = group.find((g) => g.quote)?.quote || '';
          let maxScore = Math.max(...group.map((g) => Number(g.score || 45)));
          const anyEmotional = group.some((g) => g.emotional);
          let usedLlmSuccess = false;

          if (useLlm && llmEngine && group.length >= 1) {
            try {
              const prompt = [
                '把下面同一聊天作用域的暂存对话压缩为 1~3 句简洁准确的长期记忆摘要（保留具体事实、偏好、约定，去掉寒暄，不编造）。',
                '主语规则：对话中「老爹说」代表老爹，「我回」代表小鲸本人；摘要里必须明确写「老爹」和「小鲸」，严禁用「用户」指代小鲸：',
                group.map((g, idx) => `${idx + 1}. ${g.text}`).join('\n'),
              ].join('\n');
              const res = await llmEngine.chat({
                channel: 'autonomous',
                role: 'memory_llm',
                system: '你是严谨的记忆整合器，只输出精炼中文事实摘要，不加标题和多余说明。必须严格区分「老爹」与「小鲸」主语，禁止把小鲸写成「用户」。',
                messages: [{ role: 'user', content: prompt }],
                stream: false,
              });
              if (res?.text && res.text.trim().length >= 8) {
                consolidatedText = res.text.trim().slice(0, 800);
                usedLlmSuccess = true;
              }
            } catch {}
          }

          // Never promote a summary computed from a stale set of sources.
          if (memoryEngine.getForgetEpoch?.() !== startForgetEpoch) break;
          const liveIds = new Set(loadStaging().items.map(item => item.id));
          if (!group.every(item => item.id && liveIds.has(item.id))) continue;
          const utterances = group.flatMap(item => item.utterances || []).slice(0, 12);
          const { temporalAnchors, eventSpan } = normalizeTemporalAnchors(
            group.map((g) => ({
              at: g.at || g.createdAt,
              cue: g.quote || g.title || g.text,
            })),
          );
          const groupTrust = sample.trustLevel === 'high' && sample.visibility !== 'group' ? 'high' : 'low';
          const mergedGroupTags = [...new Set(group.flatMap((g) => (Array.isArray(g.tags) ? g.tags : [])))].slice(0, 8);
          memoryEngine.addMemory({
            title: group.length > 1 ? `${sample.title}（整合${group.length}轮）` : sample.title,
            text: consolidatedText,
            speaker: 'summary', evidenceType: 'chat_summary', utterances,
            quote: consolidatedQuote,
            evidence: groupTrust === 'high' ? (usedLlmSuccess ? '提炼' : '一手') : '外源',
            visibility: sample.visibility,
            platform: sample.platform,
            scopeKey: sample.scopeKey,
            emotional: anyEmotional,
            importance: Math.min(85, maxScore + (group.length > 1 ? 8 : 0)),
            sourceKind: groupTrust === 'high' ? 'consolidation_trusted' : 'consolidation_untrusted',
            sourceChannel: sample.sourceChannel || sample.sourceKind || 'consolidation',
            tags: mergedGroupTags,
            ...(temporalAnchors.length ? { temporalAnchors, eventSpan, occurredAt: eventSpan?.startAt } : {}),
          });
          for (const g of group) {
            if (g.id) consumedIds.add(g.id);
          }
          promoted += group.length;
        }
        // 若配置显式开启 graphLlmUpgrade 且本轮已拉起 8097 记忆整理模型，顺手做小批量 OpenIE 图谱关系升级
        const allowLlmGraph = Boolean(cfg.memory?.graphLlmUpgrade);
        if (useLlm && allowLlmGraph && llmEngine && byScope.size > 0 && typeof memoryEngine.backfillGraph === 'function') {
          try {
            const llmGraphRes = await memoryEngine.backfillGraph({
              limit: 6,
              useLlm: true,
              llmEngine,
              rebuildSynonyms: false,
            });
            graphLlmIndexed = llmGraphRes?.indexed || 0;
          } catch {}
        }
      } finally {
        await releaseLocal8097();
        const latest = loadStaging();
        latest.items = consumedIds.size
          ? latest.items.filter((it) => !it.id || !consumedIds.has(it.id))
          : latest.items;
        latest.lastConsolidatedAt = new Date().toISOString();
        saveStaging(latest);
      }

      const finalSnapshot = loadStaging();
      const vecRes = await memoryEngine.backfillVectors(backfillLimit).catch(() => ({ ok: false, updated: 0 }));
      const metaRes = typeof memoryEngine.runMetabolism === 'function'
        ? (() => { try { return memoryEngine.runMetabolism({ dedupLimit: 20, archiveLimit: 20 }); } catch { return null; } })()
        : null;
      const graphRes = typeof memoryEngine.backfillGraph === 'function'
        ? await memoryEngine.backfillGraph({ limit: 16, useLlm: false, rebuildSynonyms: true, embedLimit: 24 }).catch(() => ({ ok: false, indexed: 0, synonymEdges: 0 }))
        : { ok: false, indexed: 0, synonymEdges: 0 };
      const dedupCnt = metaRes?.dedup?.supersededCount || 0;
      const archCnt = metaRes?.archive?.archivedCount || 0;
      traceHub?.record({
        channel: 'system',
        stage: 'info',
        summary: `睡眠期记忆整合完成：转正 ${promoted} 条、过期淘汰 ${expired} 条、补算向量 ${vecRes.updated || 0} 条、图谱补建 ${(graphRes.indexed || 0) + graphLlmIndexed} 条（同义边 ${graphRes.synonymEdges || 0}）、去重 ${dedupCnt} / 冷归档 ${archCnt}`,
      });
      return {
        ok: true,
        promoted,
        expired,
        remaining: finalSnapshot.items.length,
        vectorsUpdated: vecRes.updated || 0,
        graphIndexed: (graphRes.indexed || 0) + graphLlmIndexed,
        graphSynonymEdges: graphRes.synonymEdges || 0,
        dedupSuperseded: dedupCnt,
        autoArchived: archCnt,
        at: finalSnapshot.lastConsolidatedAt,
      };
    };
    const next = consolidateChain.catch(() => {}).then(run);
    consolidateChain = next;
    return next;
  }

  function status() {
    const st = loadStaging();
    const stm = loadShortTerm();
    return {
      stagingCount: st.items.length,
      lastConsolidatedAt: st.lastConsolidatedAt,
      conversationsTracked: Object.keys(stm.conversations || {}).length,
      crossChannelDigestCount: (stm.crossChannelDigest || []).length,
    };
  }

  return {
    getConversationContext,
    appendConversationTurn,
    clearConversation,
    recordCrossChannelNote,
    buildCrossChannelDigest,
    listOpenLoops,
    addOpenLoop,
    resolveOpenLoop,
    buildOpenLoopsBlock,
    ingestChatTurn,
    consolidateStaging,
    status,
  };
}
