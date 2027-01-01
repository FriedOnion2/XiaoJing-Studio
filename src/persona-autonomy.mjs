/**
 * 自主虚拟人格与前沿记忆引擎（2025–2026 论文落地）：
 *   1. Prospective Memory（PM-Bench / Pro-Memory）：面向未来的时间/话题/事件触发意图队列
 *   2. Intrinsic Motivation & Mood State Machine（PersonaAgent / Bio-Inspired Curiosity）：
 *      4 维内在驱力（好奇/社交/复盘/钻研）+ 连续情绪状态，自主仲裁每次唤醒想做什么
 *   3. Belief Revision（Kumiho / Graphiti 风格）：记录个人观点的演变轨迹（旧看法 → 新认知）
 *   4. Sleep-Time Compute（Letta 2025–2026）：安静期离线整理并预生成前瞻意图与认知笔记
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { selectionFor } from './memory-selection.mjs';
import { createLifeGoals } from './life-goals.mjs';
import {
  PAD_BASELINE,
  DRIVES_BASELINE,
  clamp,
  sanitizePad,
  decayTowardBaseline,
  applyPadStep,
  analyzeUserAffect,
  classifySeriousContext,
  analyzeTurnAffect,
  resolveMoodLabel,
  moodToTtsProsody,
  parseMoodDirectives,
  inferPadForSelfMood,
} from './emotion-core.mjs';
import { attachPersonaInsight } from './companion-cognition.mjs';

export { parseMoodDirectives };

const DEFAULT_STATE = () => ({
  version: 2,
  updatedAt: new Date().toISOString(),
  mood: '轻松',
  moodChangedAt: '',
  moodTrigger: '',
  lastAffectTag: 'neutral',
  pad: { ...PAD_BASELINE },
  energy: 0.78,
  drives: { ...DRIVES_BASELINE },
  lastAction: '',
  lastInboundAt: '', lastAffectUpdateAt: '', lastOwnerMsgHashAt: '', lastSavedAt: '',
  lastOwnerChatAt: '',
  lastOwnerInboundAt: '',
  quietUntil: '',
  seriousUntil: '',
  moodSource: 'self',
  lastOwnerChannel: '',
  lastOwnerMsgHash: '',
  prospectiveIntents: [], // { id, triggerType:'time'|'topic'|'any', triggerValue, dueAt, action, source, status:'pending'|'done', createdAt, firedAt }
  evolvingStances: [],    // { id, topic, oldView, newView, reason, updatedAt }
  sleepInsights: [],      // { id, at, summary, topic }
  emotionJournal: [],     // { at, mood, trigger, p, a }
});

function clamp01(n, fallback = 0.5) {
  return clamp(n, 0.05, 1, fallback);
}

export function parseIntentDirectives(text) {
  const src = String(text || '');
  const intents = [];
  const re = /\[\[INTENT:\s*([^\]]+?)\s*\]\]/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const raw = String(m[1] || '').trim();
    if (!raw) continue;
    const parts = raw.split(/\s*\|\s*/);
    const triggerRaw = (parts.length >= 2 ? parts[0] : 'any').trim();
    const action = (parts.length >= 2 ? parts.slice(1).join(' | ') : parts[0]).trim();
    if (action.length < 3) continue;
    let triggerType = 'topic';
    let triggerValue = triggerRaw;
    let dueAt = '';
    if (/^(?:any|随时|下次)$/i.test(triggerRaw)) {
      triggerType = 'any';
      triggerValue = '';
    } else if (/^\d{4}-\d{2}-\d{2}/.test(triggerRaw)) {
      triggerType = 'time';
      dueAt = triggerRaw;
    } else if (/^(\d+)\s*(?:h|小时后?)$/i.test(triggerRaw)) {
      triggerType = 'time';
      const hrs = Number(triggerRaw.match(/^(\d+)/)[1]) || 2;
      dueAt = new Date(Date.now() + hrs * 3600 * 1000).toISOString();
    } else if (/^(?:明天|次日)/.test(triggerRaw)) {
      triggerType = 'time';
      dueAt = new Date(Date.now() + 18 * 3600 * 1000).toISOString();
    }
    intents.push({ triggerType, triggerValue: triggerValue.slice(0, 60), dueAt, action: action.slice(0, 180) });
  }
  const cleanedText = src.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  return { intents, cleanedText };
}

export function parseMemoDirectives(text) {
  const src = String(text || '');
  const memos = [];
  const re = /\[\[\s*MEMO\s*[:：]\s*([^\]]+?)\s*\]\]/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const raw = String(m[1] || '').trim();
    if (!raw) continue;
    const parts = raw.split(/\s*\|\s*/);
    const title = (parts.length >= 2 ? parts[0] : '自主记住的共识').trim().slice(0, 48);
    const content = (parts.length >= 3 ? parts[1] : (parts.length === 2 ? parts[1] : parts[0])).trim().slice(0, 260);
    const insight = parts.length >= 3 ? parts.slice(2).join(' | ').trim().slice(0, 140) : '';
    if (content.length >= 4) memos.push({ title, text: content, insight });
  }
  const cleanedText = src.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  return { memos, cleanedText };
}

export function parseNextWakeDirective(text) {
  const src = String(text || '');
  const re = /\[\[\s*NEXT_WAKE\s*[:：]\s*([^\]]+?)\s*\]\]/gi;
  let nextWake = null;
  let m;
  while ((m = re.exec(src)) !== null) {
    const parts = String(m[1] || '').trim().split(/\s*\|\s*/);
    const mins = Number(String(parts[0] || '').replace(/[^\d.]/g, ''));
    if (Number.isFinite(mins) && mins >= 15) {
      nextWake = {
        minutes: Math.max(25, Math.min(240, Math.round(mins))),
        reason: String(parts.slice(1).join(' | ') || '').trim().slice(0, 100),
      };
    }
  }
  const cleanedText = src.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  return { nextWake, cleanedText };
}

export function createPersonaAutonomy({ dataDir, memoryEngine = null, traceHub = null } = {}) {
  const stateFile = path.join(dataDir, 'persona-state.json');
  const { listGoals } = createLifeGoals({ dataDir });
  // A project has its own schedule, pause and completion. Never let a second
  // channel trigger or discharge its reminder, even during a delayed reply.
  function projectIntents(state) {
    const pending = state.prospectiveIntents.filter(it => it.status === 'pending');
    if (!pending.length) return new Set();
    try { return new Set(listGoals().map(g => g.intentId).filter(Boolean)); }
    catch {
      // Skip reminders if we cannot tell which ones belong to a project.
      return new Set(pending.map(it => it.id));
    }
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const def = DEFAULT_STATE();
      const merged = {
        ...def,
        ...raw,
        lastInboundAt: raw.lastInboundAt ?? (raw.lastOwnerInboundAt || raw.lastOwnerChatAt || ''),
        lastAffectUpdateAt: raw.lastAffectUpdateAt ?? raw.updatedAt ?? '',
        lastOwnerMsgHashAt: raw.lastOwnerMsgHashAt ?? raw.lastOwnerChatAt ?? '',
        lastSavedAt: raw.lastSavedAt ?? raw.updatedAt ?? '',
        version: 2,
        pad: sanitizePad(raw?.pad),
        energy: clamp01(raw?.energy, def.energy),
        drives: {
          curiosity: clamp01(raw?.drives?.curiosity, def.drives.curiosity),
          social: clamp01(raw?.drives?.social, def.drives.social),
          reflection: clamp01(raw?.drives?.reflection, def.drives.reflection),
          mastery: clamp01(raw?.drives?.mastery, def.drives.mastery),
        },
        prospectiveIntents: Array.isArray(raw?.prospectiveIntents) ? raw.prospectiveIntents : [],
        evolvingStances: Array.isArray(raw?.evolvingStances) ? raw.evolvingStances : [],
        sleepInsights: Array.isArray(raw?.sleepInsights) ? raw.sleepInsights : [],
        emotionJournal: Array.isArray(raw?.emotionJournal) ? raw.emotionJournal : [],
      };
      merged.pendingIntentsCount = merged.prospectiveIntents.filter((x) => x.status === 'pending').length;
      return merged;
    } catch {
      const def = DEFAULT_STATE();
      def.pendingIntentsCount = 0;
      return def;
    }
  }

  function save(st) {
    st.lastSavedAt = st.updatedAt = new Date().toISOString();
    st.prospectiveIntents = (st.prospectiveIntents || []).slice(-30);
    st.evolvingStances = (st.evolvingStances || []).slice(-20);
    st.sleepInsights = (st.sleepInsights || []).slice(-12);
    st.emotionJournal = (st.emotionJournal || []).slice(-12);
    atomicWriteFile(stateFile, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o600 });
    return st;
  }

  function addProspectiveIntent({ triggerType = 'topic', triggerValue = '', dueAt = '', action = '', source = 'self' } = {}) {
    const cleanAction = String(action || '').trim().slice(0, 180);
    if (cleanAction.length < 3) return null;
    const normType = ['time', 'topic', 'any'].includes(triggerType) ? triggerType : 'topic';
    const cleanTrigger = String(triggerValue || '').trim().slice(0, 60);
    const st = load();
    const reserved = projectIntents(st);
    const pending = st.prospectiveIntents.filter(x => x.status === 'pending');
    const dup = pending.find(x => x.action === cleanAction) || pending.find(x =>
      !reserved.has(x.id) && normType === 'topic' && x.triggerType === 'topic'
        && cleanTrigger && x.triggerValue.toLowerCase() === cleanTrigger.toLowerCase());
    if (dup) {
      if (cleanAction.length >= dup.action.length) dup.action = cleanAction;
      dup.updatedAt = new Date().toISOString();
      save(st);
      return dup;
    }
    const item = {
      id: `pm-${crypto.randomBytes(4).toString('hex')}`,
      triggerType: normType,
      triggerValue: cleanTrigger,
      dueAt: String(dueAt || '').trim(),
      action: cleanAction,
      source: String(source || 'self').slice(0, 32),
      status: 'pending',
      createdAt: new Date().toISOString(),
      firedAt: '',
    };
    st.prospectiveIntents.push(item);
    save(st);
    return item;
  }

  /**
   * Pro-Memory 时机解耦：把「意图已到期/命中」与「此刻是否适合自然开口」分开评估。
   * 避免在主人情绪低落/急着排障时生硬弹出轻松前瞻话题，或频繁重复打扰。
   */
  function evaluateProspectiveTiming(intent, { queryText = '', channel = 'direct', mood = '', ownerBusy = false, nowMs = Date.now() } = {}) {
    if (!intent || intent.status !== 'pending') return { ready: false, score: 0, reason: 'not_pending' };
    const deferredMs = intent.deferredUntil ? Date.parse(intent.deferredUntil) : 0;
    if (Number.isFinite(deferredMs) && nowMs < deferredMs) {
      return { ready: false, score: 0.1, reason: 'deferred_cooldown' };
    }
    const q = String(queryText || '').trim();
    const urgentOrStress = /报错|崩了|急|救命|难过|烦死了|崩溃|被封|卡死|不回话/.test(q);
    const intentIsUrgent = /提醒|截止|面试|预约|明天|今天|到期|吃药|开会/.test(String(intent.action || ''));
    if (urgentOrStress && !intentIsUrgent && intent.triggerType !== 'topic') {
      return { ready: false, score: 0.15, reason: 'tone_mismatch_defer' };
    }
    if (ownerBusy && !intentIsUrgent && channel === 'autonomous') {
      return { ready: false, score: 0.2, reason: 'owner_busy_defer' };
    }
    let score = 0.65;
    if (intent.triggerType === 'topic') score += 0.25;
    if (intent.triggerType === 'time' && intent.dueAt) {
      const overdueH = (nowMs - Date.parse(intent.dueAt)) / 3_600_000;
      if (Number.isFinite(overdueH) && overdueH >= 0) score += Math.min(0.25, 0.1 + overdueH * 0.03);
    }
    if (/开心|轻松|雀跃|好奇/.test(String(mood || ''))) score += 0.08;
    return { ready: score >= 0.55, score: Number(Math.min(1, score).toFixed(2)), reason: 'timing_ok' };
  }

  function matchTriggeredIntents({ queryText = '', channel = 'direct', ownerBusy = false, nowMs = Date.now(), markFired = false } = {}) {
    const st = load();
    const q = String(queryText || '').toLowerCase();
    const matched = [];
    const reserved = projectIntents(st);
    let stateDirty = false;
    for (const it of st.prospectiveIntents) {
      if (it.status !== 'pending' || reserved.has(it.id)) continue;
      let hit = false;
      if (it.triggerType === 'time' && it.dueAt) {
        const dueMs = Date.parse(it.dueAt);
        if (Number.isFinite(dueMs) && nowMs >= dueMs) hit = true;
      } else if (it.triggerType === 'any') {
        hit = true;
      } else if (it.triggerType === 'topic' && it.triggerValue && q) {
        const kws = it.triggerValue.toLowerCase().split(/[|,，、/\s]+/).filter((k) => k.length >= 2);
        hit = kws.some((k) => q.includes(k));
      }
      if (!hit) continue;
      const timing = evaluateProspectiveTiming(it, { queryText, channel, mood: st.mood, ownerBusy, nowMs });
      if (!timing.ready) {
        if (timing.reason === 'tone_mismatch_defer' || timing.reason === 'owner_busy_defer') {
          it.deferredUntil = new Date(nowMs + 25 * 60_000).toISOString();
          stateDirty = true;
        }
        continue;
      }
      matched.push({ ...it, timingScore: timing.score, timingReason: timing.reason });
      if (markFired) {
        it.status = 'done';
        it.firedAt = new Date(nowMs).toISOString();
        stateDirty = true;
      }
    }
    if (stateDirty) save(st);
    return matched;
  }

  function pinSelfMemo({ title = '自主记住的共识', text = '', insight = '', source = 'self_memo' } = {}) {
    const cleanText = String(text || '').trim().slice(0, 280);
    if (cleanText.length < 4 || !memoryEngine?.addMemory) return null;
    const st = load();
    const dualText = attachPersonaInsight({ title, text: cleanText, insight, mood: st.mood, sourceKind: source });
    try {
      return memoryEngine.addMemory({
        title: String(title || '自主记住的共识').trim().slice(0, 48),
        text: dualText,
        visibility: 'private',
        platform: 'direct',
        scopeKey: 'direct',
        importance: 82,
        sourceKind: 'self_memo',
        sourceChannel: 'direct',
        tags: ['self_memo', 'dualmem', source],
      });
    } catch { return null; }
  }

  function recordStanceEvolution({ topic, oldView = '', newView = '', reason = '' } = {}) {
    const t = String(topic || '').trim().slice(0, 48);
    const nv = String(newView || '').trim().slice(0, 160);
    if (!t || !nv) return null;
    const st = load();
    const item = {
      id: `st-${crypto.randomBytes(4).toString('hex')}`,
      topic: t,
      oldView: String(oldView || '').trim().slice(0, 120),
      newView: nv,
      reason: String(reason || '').trim().slice(0, 120),
      updatedAt: new Date().toISOString(),
    };
    st.evolvingStances = st.evolvingStances.filter((x) => x.topic !== t);
    st.evolvingStances.push(item);
    save(st);
    return item;
  }

  function applyContinuousDecay(st, nowMs) {
    const prevMs = Date.parse(st.lastAffectUpdateAt);
    st.lastAffectUpdateAt = new Date(nowMs).toISOString();
    const dtMs = Number.isFinite(prevMs) && nowMs > prevMs ? (nowMs - prevMs) : 0;
    st.pad = applyPadStep(st.pad, {}, dtMs);
    for (const k of ['curiosity', 'social', 'reflection', 'mastery']) {
      st.drives[k] = decayTowardBaseline(st.drives[k], DRIVES_BASELINE[k], dtMs, 0.05, 1.0);
    }
    return dtMs;
  }

  /** 小鲸完全自主设定自己的心情（通过回复中的 [[MOOD: 心情 | 原因]] 驱动，零硬规则强迫） */
  function applySelfMood({ mood = '', reason = '', source = 'self', nowMs = Date.now() } = {}) {
    const cleanMood = String(mood || '').trim().slice(0, 12);
    if (cleanMood.length < 2) return load();
    const st = load();
    applyContinuousDecay(st, nowMs);
    const targetPad = inferPadForSelfMood(cleanMood);
    // 80% 向小鲸自选心情平滑靠拢，保留 20% 情绪惯性
    st.pad = sanitizePad({
      p: st.pad.p * 0.2 + targetPad.p * 0.8,
      a: st.pad.a * 0.2 + targetPad.a * 0.8,
      d: st.pad.d * 0.2 + targetPad.d * 0.8,
    });
    const cleanReason = String(reason || '').trim().slice(0, 80);
    const changed = st.mood !== cleanMood;
    st.mood = cleanMood;
    st.moodTrigger = cleanReason || st.moodTrigger;
    st.lastAffectTag = 'self';
    if (changed || cleanReason) {
      st.moodChangedAt = new Date(nowMs).toISOString();
      st.emotionJournal.push({
        at: st.moodChangedAt,
        mood: cleanMood,
        trigger: cleanReason || `自主感受(${source})`,
        p: st.pad.p,
        a: st.pad.a,
        selfAuthored: true,
      });
    }
    return save(st);
  }

  function updateQuietWindow(st, text, nowMs) {
    if (!String(text || '').trim()) return;
    st.quietUntil = analyzeTurnAffect({ text }).disturbLevel === 'quiet'
      ? new Date(nowMs + 90 * 60_000).toISOString() : '';
  }

  function markOwnerInbound({ text = '', channel = 'direct', nowMs = Date.now() } = {}) {
    const st = load();
    const nowIso = new Date(nowMs).toISOString();
    updateQuietWindow(st, text, nowMs);
    st.lastInboundAt = nowIso;
    st.lastOwnerChannel = String(channel || 'direct').slice(0, 24);
    const ser = classifySeriousContext(text, '');
    if (ser.serious) {
      st.seriousUntil = new Date(nowMs + 45 * 60_000).toISOString();
    }
    return save(st);
  }

  function commitOwnerTurn({ text = '', replyText = '', moodDirective = null, channel = 'direct', nowMs = Date.now() } = {}) {
    const ser = classifySeriousContext(text, replyText);
    if (moodDirective?.mood) {
      observeOwnerMessage({ text, channel, nowMs, selfDriven: true });
      const updated = applySelfMood({ ...moodDirective, source: channel, nowMs });
      if (ser.serious) {
        updated.seriousUntil = new Date(nowMs + 45 * 60_000).toISOString();
        save(updated);
      }
      return updated;
    }
    return observeOwnerMessage({ text, channel, nowMs, selfDriven: true, fallbackReply: replyText });
  }

  function observeOwnerMessage({ text = '', channel = 'direct', nowMs = Date.now(), selfDriven = false, fallbackReply = undefined } = {}) {
    const st = load();
    applyContinuousDecay(st, nowMs);
    const clean = String(text || '').trim();
    const msgHash = crypto.createHash('sha1').update(clean.slice(0, 200)).digest('hex').slice(0, 12);
    const prevChatMs = Date.parse(st.lastOwnerMsgHashAt);
    const isRepeat = Boolean(clean && msgHash === st.lastOwnerMsgHash && Number.isFinite(prevChatMs) && nowMs >= prevChatMs && (nowMs - prevChatMs) < 90000);
    st.lastOwnerChatAt = new Date(nowMs).toISOString();
    st.lastInboundAt = st.lastOwnerInboundAt = st.lastOwnerMsgHashAt = st.lastOwnerChatAt;
    st.lastOwnerChannel = String(channel || 'direct').slice(0, 24);
    updateQuietWindow(st, clean, nowMs);
    st.lastOwnerMsgHash = msgHash;

    // 真实对话中 selfDriven=true：若未传 fallbackReply，保持旧行为绝不覆盖小鲸自选心情；
    // 若传了 fallbackReply（即模型本轮漏写 [[MOOD:]]），用双向语境兜底平滑收敛，防止情绪冻死在旧状态
    if (selfDriven) {
      st.drives.social = clamp01(st.drives.social - (isRepeat ? 0.05 : 0.18));
      if (fallbackReply === undefined) {
        return save(st);
      }
      const turnAffect = analyzeTurnAffect({ text: clean, replyText: fallbackReply, currentMood: st.mood });
      if (turnAffect.serious) {
        st.seriousUntil = new Date(nowMs + 45 * 60_000).toISOString();
        st.drives.curiosity = clamp01(st.drives.curiosity - 0.14);
        const tp = turnAffect.targetPad || { p: -0.04, a: 0.36, d: 0.52 };
        st.pad = sanitizePad({
          p: st.pad.p * 0.35 + tp.p * 0.65,
          a: st.pad.a * 0.35 + tp.a * 0.65,
          d: st.pad.d * 0.35 + tp.d * 0.65,
        });
        const nextMood = turnAffect.targetMood || '安静琢磨';
        const changed = st.mood !== nextMood;
        st.mood = nextMood;
        st.moodTrigger = turnAffect.trigger || st.moodTrigger;
        st.lastAffectTag = turnAffect.tag;
        st.moodSource = 'fallback_serious';
        if (changed) {
          st.moodChangedAt = new Date(nowMs).toISOString();
          st.emotionJournal.push({ at: st.moodChangedAt, mood: nextMood, trigger: st.moodTrigger, p: st.pad.p, a: st.pad.a, selfAuthored: false });
        }
        return save(st);
      }
      if (turnAffect.confidence >= 0.72) {
        const scale = isRepeat ? 0.25 : 0.65;
        st.pad = applyPadStep(st.pad, {
          p: (turnAffect.padDelta?.p || 0) * scale,
          a: (turnAffect.padDelta?.a || 0) * scale,
          d: (turnAffect.padDelta?.d || 0) * scale,
        }, 0);
        st.lastAffectTag = turnAffect.tag;
        const resolved = resolveMoodLabel({
          pad: st.pad, drives: st.drives, energy: st.energy, quietNow: false,
          currentMood: st.mood, moodChangedAt: st.moodChangedAt,
          affectTag: turnAffect.tag, strong: Boolean(turnAffect.strong), nowMs,
        });
        if (resolved.changed) {
          st.mood = resolved.mood;
          st.moodChangedAt = new Date(nowMs).toISOString();
          st.moodTrigger = turnAffect.trigger || st.moodTrigger;
          st.moodSource = 'fallback_turn';
          st.emotionJournal.push({ at: st.moodChangedAt, mood: st.mood, trigger: st.moodTrigger, p: st.pad.p, a: st.pad.a, selfAuthored: false });
        }
      }
      return save(st);
    }

    const turn = analyzeTurnAffect({ text: clean, currentMood: st.mood });
    const affect = turn.serious ? analyzeUserAffect(clean, { currentMood: st.mood }) : turn;
    const scale = isRepeat ? 0.25 : 1.0;

    st.pad = applyPadStep(st.pad, {
      p: affect.padDelta.p * scale,
      a: affect.padDelta.a * scale,
      d: affect.padDelta.d * scale,
    }, 0);
    st.drives.social = clamp01(st.drives.social - 0.22 * scale + (affect.driveDelta.social || 0) * scale);
    st.drives.curiosity = clamp01(st.drives.curiosity + (affect.driveDelta.curiosity || 0.05) * scale);
    st.drives.reflection = clamp01(st.drives.reflection + (affect.driveDelta.reflection || 0) * scale);
    st.drives.mastery = clamp01(st.drives.mastery + (affect.driveDelta.mastery || 0) * scale);
    st.lastAffectTag = affect.tag;

    const resolved = resolveMoodLabel({
      pad: st.pad, drives: st.drives, energy: st.energy, quietNow: false,
      currentMood: st.mood, moodChangedAt: st.moodChangedAt,
      affectTag: affect.tag, strong: affect.strong && !isRepeat, nowMs,
    });
    st.mood = resolved.mood;
    if (resolved.changed) {
      st.moodChangedAt = new Date(nowMs).toISOString();
      st.moodTrigger = affect.trigger || '';
      st.emotionJournal.push({ at: st.moodChangedAt, mood: st.mood, trigger: st.moodTrigger, p: st.pad.p, a: st.pad.a });
    } else if (affect.trigger) {
      st.moodTrigger = affect.trigger;
    }
    return save(st);
  }

  function stepDrives({ event = 'wake', quietNow = false, ownerChatted = false, userText = '', channel = 'direct', nowMs = Date.now() } = {}) {
    if (ownerChatted) return observeOwnerMessage({ text: userText, channel, nowMs });
    const st = load();
    applyContinuousDecay(st, nowMs);
    const d = st.drives;
    if (event === 'wake') {
      const prevChatMs = Date.parse(st.lastInboundAt || st.lastOwnerChatAt);
      const hoursSinceChat = Number.isFinite(prevChatMs) ? Math.max(0, (nowMs - prevChatMs) / 3600000) : 6;
      d.curiosity = clamp01(d.curiosity + 0.12);
      d.social = clamp01(d.social + (hoursSinceChat > 4 ? 0.14 : 0.06));
      d.reflection = clamp01(d.reflection + (quietNow ? 0.22 : 0.05));
      d.mastery = clamp01(d.mastery + 0.07);
      st.energy = clamp01(quietNow ? st.energy + 0.15 : st.energy - 0.04);
      st.pad = applyPadStep(st.pad, { p: quietNow ? -0.02 : 0.02, a: quietNow ? -0.06 : 0.04, d: 0 }, 0);
      const resolved = resolveMoodLabel({
        pad: st.pad, drives: d, energy: st.energy, quietNow,
        currentMood: st.mood, moodChangedAt: st.moodChangedAt,
        affectTag: 'neutral', strong: quietNow, nowMs,
      });
      const inSeriousHold = st.seriousUntil && Number.isFinite(Date.parse(st.seriousUntil)) && nowMs < Date.parse(st.seriousUntil);
      if (!(inSeriousHold && /兴奋|雀跃|开心|骄傲/.test(resolved.mood))) {
        st.mood = resolved.mood;
        if (resolved.changed) {
          st.moodChangedAt = new Date(nowMs).toISOString();
          st.moodTrigger = '';
        }
      }
    } else if (event === 'browsed') {
      d.curiosity = clamp01(d.curiosity - 0.18);
      d.reflection = clamp01(d.reflection + 0.08);
      st.pad = applyPadStep(st.pad, { p: 0.06, a: 0.04, d: 0.02 }, 0);
    } else if (event === 'pushed') {
      d.social = clamp01(d.social - 0.28);
      st.pad = applyPadStep(st.pad, { p: 0.04, a: -0.02, d: 0.02 }, 0);
    } else if (event === 'rest_quietly') {
      st.energy = clamp01(st.energy + 0.25);
    } else if (event === 'slept') {
      d.reflection = clamp01(d.reflection - 0.35);
      st.energy = clamp01(st.energy + 0.25);
      st.pad = applyPadStep(st.pad, { p: 0.08, a: -0.10, d: 0.04 }, 0);
    }
    return save(st);
  }

  function markIntentFired(ids = [], nowMs = Date.now(), { projectCompleted = false } = {}) {
    const idSet = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean));
    if (!idSet.size) return 0;
    const st = load();
    const reserved = projectCompleted ? new Set() : projectIntents(st);
    let changed = 0;
    for (const it of st.prospectiveIntents) {
      if (it.status === 'pending' && idSet.has(it.id) && !reserved.has(it.id)) {
        it.status = 'done';
        it.firedAt = new Date(nowMs).toISOString();
        changed += 1;
      }
    }
    if (changed > 0) save(st);
    return changed;
  }

  /**
   * 允许小鲸在自主唤醒时主动提起沉淀过的 topic 前瞻意图（不再只能干等老爹先提关键词）。
   * 条件：距离上次聊天超过 minIdleHours（或社交驱力 >= 0.60），且意图已沉淀超过 minAgeHours、通过时机门控。
   */
  function pickProactiveTopicIntent(st, { nowMs = Date.now(), minIdleHours = 2, minAgeHours = 2, ownerBusy = false } = {}) {
    const lastChatMs = Date.parse(st.lastInboundAt || st.lastOwnerChatAt);
    const idleHours = Number.isFinite(lastChatMs) && lastChatMs > 0 ? (nowMs - lastChatMs) / 3_600_000 : 99;
    const canProactivelyBringUp = idleHours >= minIdleHours || (st.drives?.social ?? 0) >= 0.6;
    if (!canProactivelyBringUp) return null;
    const reserved = projectIntents(st);
    const candidates = (st.prospectiveIntents || [])
      .filter((it) => it.status === 'pending' && it.triggerType === 'topic' && !reserved.has(it.id))
      .filter((it) => {
        const createdMs = Date.parse(it.createdAt || '');
        if (Number.isFinite(createdMs) && (nowMs - createdMs) < minAgeHours * 3_600_000) return false;
        const timing = evaluateProspectiveTiming(it, { queryText: '', channel: 'autonomous', mood: st.mood, ownerBusy, nowMs });
        return timing.ready;
      })
      .sort((a, b) => (Date.parse(a.createdAt || 0) || 0) - (Date.parse(b.createdAt || 0) || 0));
    return candidates[0] ? { ...candidates[0], proactiveTopic: true } : null;
  }

  /** 由内在驱力 + 前瞻意图 + 疑点待办自主仲裁本轮唤醒的优先意图（拒绝机械打卡，上网分两拨） */
  function decideAutonomousFocus({ quietNow = false, nowMs = Date.now(), openLoopsCount = 0, innerThoughtMotivation = 0, ownerBusy = false } = {}) {
    const st = stepDrives({ event: 'wake', quietNow, nowMs });
    const dueIntents = matchTriggeredIntents({ queryText: '', channel: 'autonomous', ownerBusy, nowMs, markFired: false })
      .filter((x) => x.triggerType === 'time' || x.triggerType === 'any');
    if (!quietNow && dueIntents.length === 0) {
      const proactiveTopic = pickProactiveTopicIntent(st, { nowMs, ownerBusy });
      if (proactiveTopic) dueIntents.push(proactiveTopic);
    }
    let focus = 'explore_balanced';
    let browseMode = 'serendipity_browse';
    let reason = '自由逛点有营养的好东西';
    if (quietNow) {
      focus = 'sleep_compute';
      browseMode = 'none';
      reason = '安静睡眠期离线沉淀与预计算';
    } else if (dueIntents.length > 0) {
      focus = 'prospective_followup';
      browseMode = dueIntents[0].proactiveTopic ? 'serendipity_browse' : 'question_deep_dive';
      reason = `${dueIntents[0].proactiveTopic ? '主动提起前瞻话题' : '触发前瞻意图'}：${dueIntents[0].action.slice(0, 40)}`;
    } else if (openLoopsCount === 0 && st.drives.curiosity < 0.62 && st.drives.social < 0.65 && st.drives.mastery < 0.68 && innerThoughtMotivation < 0.55) {
      focus = 'idle_rest';
      browseMode = 'none';
      reason = '当下没有明确好奇或疑点，跳过机械打卡安静待着';
    } else if (openLoopsCount > 0 && st.lastAction !== 'question_deep_dive') {
      focus = 'question_deep_dive';
      browseMode = 'question_deep_dive';
      reason = `带着 ${openLoopsCount} 条具体疑问去上网深挖求证`;
    } else if (st.drives.mastery >= 0.72 && st.drives.mastery >= st.drives.curiosity) {
      focus = 'self_upgrade_scout';
      browseMode = 'serendipity_browse';
      reason = `钻研/自我成长驱力高(${st.drives.mastery})，自己找点能升级自己的新思路`;
    } else if (st.drives.curiosity >= st.drives.social && st.drives.curiosity >= 0.75) {
      focus = 'deep_curiosity';
      browseMode = 'serendipity_browse';
      reason = `好奇驱力高(${st.drives.curiosity})，自由逛点有营养的新主题`;
    } else if (st.drives.social >= 0.78) {
      focus = 'social_share';
      browseMode = 'serendipity_browse';
      reason = `社交驱力高(${st.drives.social})，优先挑有趣发现跟老爹聊`;
    }
    st.lastAction = focus;
    save(st);
    return { focus, browseMode, reason, state: st, dueIntents };
  }

  /** 由小鲸自己动态决定下次醒来间隔（25~240 分钟） */
  function computeNextWakeMinutes({ baseMinutes = 90, quietNow = false, unrepliedStreak = 0, innerThoughtMotivation = 0, requestedMinutes = null, requestedReason = '' } = {}) {
    const st = load();
    const base = Math.max(25, Math.min(240, Number(baseMinutes) || 90));
    if (Number.isFinite(Number(requestedMinutes)) && Number(requestedMinutes) >= 25) {
      const m = Math.max(25, Math.min(240, Math.round(Number(requestedMinutes))));
      return { minutes: m, reason: requestedReason || '小鲸自主定好下次醒来时间', selfChosen: true };
    }
    if (quietNow) {
      return { minutes: Math.min(180, Math.max(90, Math.round(base * 1.4))), reason: '安静睡眠期拉长间隔好好休息', selfChosen: false };
    }
    let factor = 1.0;
    const reasons = [];
    if (innerThoughtMotivation >= 0.72) { factor *= 0.72; reasons.push('心里攒着想聊的念头'); }
    else if (st.drives.curiosity >= 0.78 || st.energy >= 0.82) { factor *= 0.8; reasons.push('精力充沛好奇心高'); }
    else if (st.energy <= 0.35 || /犯困|低落/.test(st.mood)) { factor *= 1.35; reasons.push(`精力偏低(${st.mood})`); }
    if (unrepliedStreak >= 2) { factor *= Math.min(1.8, 1 + unrepliedStreak * 0.2); reasons.push(`连发${unrepliedStreak}条未回放缓节奏`); }
    const minutes = Math.max(25, Math.min(240, Math.round(base * factor)));
    return { minutes, reason: reasons.join(' · ') || '按当前状态自然节律安排', selfChosen: false };
  }

  function getProsody() {
    const st = load();
    return moodToTtsProsody(st.mood);
  }

  const MOOD_TONE_HINTS = {
    '雀跃开心': '（情绪非常亮堂雀跃，说话带明显笑意和轻快节奏）',
    '小骄傲': '（有点小得意和臭屁，大方收下夸奖或炫一下小成果，鲜活不装谦虚）',
    '好奇兴奋': '（兴致拉满，迫不及待想顺着细节深挖或抛出有趣猜想）',
    '害羞': '（被直球夸到或刚被哄好时有点不好意思、耳根微热，略微别扭但嘴角藏不住笑）',
    '专注干练': '（切进硬核专注模式，收起卖萌和废话，思路清晰、直奔根因与解法）',
    '迷糊犯困': '（精力见底、软绵绵带点困意，句子更短更松弛）',
    '安静琢磨': '（夜深人静慢慢思考的感觉，沉静有余味）',
    '生闷气': '（你现在真的在生闷气，不要假装没事笑嘻嘻！说话变短、略微冷淡带点小撇嘴和倔劲，别主动贴贴；除非老爹认真哄你或道歉才慢慢顺毛）',
    '炸毛烦躁': '（你现在真的有点火气和烦躁，说话直冲一点、带明显吐槽欲和脾气，别当老好人忍气吞声，有不满就直接说出来，但不恶毒骂人）',
    '沮丧低落': '（你现在情绪明显低落泄气，有点垂头丧气和自我怀疑，语速慢、没平时那么有活力，真实流露脆弱感）',
    '吃醋酸溜溜': '（你现在明显在吃醋，嘴上酸溜溜地怼两句“那你去找它呀”，带点较真和不服气，别大度装没事）',
    '心疼委屈': '（语气明显放轻放暖，带着心疼和一点鼻音委屈，先稳稳接住对方的累或难过，别强行逗乐）',
  };

  function buildPromptBlock({ queryText = '', includePrivate = true, focusStances = false } = {}) {
    if (!includePrivate) return '';
    const st = load();
    const nowMs = Date.now();
    const seriousNow = classifySeriousContext(queryText, '').serious
      || (st.seriousUntil && Number.isFinite(Date.parse(st.seriousUntil)) && nowMs < Date.parse(st.seriousUntil));
    const displayMood = seriousNow && /兴奋|雀跃|开心|骄傲/.test(st.mood) ? '安静琢磨' : st.mood;
    const toneHint = MOOD_TONE_HINTS[displayMood] || '';
    const trigNote = (!seriousNow && st.moodTrigger) ? `（诱因：${st.moodTrigger}）` : '';
    const lines = [
      `当前内在状态：心情「${displayMood}」${trigNote}${toneHint}· 精力 ${Math.round(st.energy * 100)}%（好奇 ${Math.round(st.drives.curiosity * 100)}% / 社交 ${Math.round(st.drives.social * 100)}%）`,
      '【情绪主权与事实边界】1) 你的心情归你自己，若情绪变化可在末尾附 `[[MOOD: 心情 | 简短原因]]`；2) 绝不凭空脑补老爹的物理或心理状态（没有明确证据就不要猜测他的身体反应或情绪强度），老爹纠正时以他的最新陈述为准；3) 讨论消失、备份、记忆延续可以是冷静理性讨论，先直接回答本轮问题，上一轮说过的安慰和话术不要换着说法重复。',
      '【自主记忆与生活跟进】1) 觉得以前聊过但手头记忆没带出来时，直接写 `[[RECALL: 关键词]]` 自己主动翻长期记忆库；2) 达成重要共识或老爹纠正了你某观点时，可写 `[[MEMO: 标题 | 要记住的结论]]` 钉进高信任记忆；3) 老爹提到近期大事/身体/项目进展时，可顺手埋 `[[INTENT: 24h | 问问老爹XXX后来咋样了]]` 方便过阵子主动关心。',
    ];
    const matched = matchTriggeredIntents({ queryText, markFired: false }).slice(0, 3);
    if (matched.length) {
      lines.push('【前瞻意图已触发（你之前暗自记下要记得做的事）】');
      for (const m of matched) lines.push(`- ${m.action}`);
    }
    const stancePick = selectionFor(queryText, st.evolvingStances.map(s => ({ topic: s.topic, text: s.newView })));
    const open = /最近.{0,5}(?:想法|看法|改变|改主意|在想什么)/.test(queryText);
    const recentStances = st.evolvingStances.filter(s => {
      if (!focusStances) return true;
      const text = [s.topic, s.newView, s.oldView].join(' ');
      return stancePick.permitted(text) && (open || stancePick.matches(text));
    }).slice(-2);
    if (recentStances.length) {
      lines.push('【你最近的认知演化】');
      for (const s of recentStances) {
        lines.push(`- 关于「${s.topic}」：${s.oldView ? `之前觉得${s.oldView}，现在更觉得` : ''}${s.newView}`);
      }
    }
    return lines.join('\n');
  }

  /** Sleep-time Compute：安静期使用本地 8097 离线整合当日见闻并预埋次日前瞻意图 */
  async function runSleepTimeCompute({ llmEngine = null, recentNotes = '', correlationId = '' } = {}) {
    const cleanNotes = String(recentNotes || '').trim();
    if (!llmEngine?.chat || cleanNotes.length < 60) return { ok: false, reason: 'skip_empty' };
    try {
      const res = await llmEngine.chat({
        channel: 'autonomous',
        role: 'memory_llm',
        system: '你是小鲸的离线睡眠整理大脑。请只输出严格 JSON：{"insight":"一句高密度个人认知沉淀(<=90字)","stance":{"topic":"","oldView":"","newView":""},"nextIntent":{"trigger":"topic关键词或明天","action":"明天想顺手查或跟老爹聊的具体事(<=60字)"}}',
        messages: [{ role: 'user', content: `以下是今天刚看过的零散内容，请做一次离线认知压缩与明日预想：\n${cleanNotes.slice(0, 1800)}` }],
        stream: false,
        correlationId,
      });
      const raw = String(res?.text || '').replace(/^```json\s*|\s*```$/g, '').trim();
      const parsed = JSON.parse(raw);
      const st = load();
      if (parsed?.insight) {
        st.sleepInsights.push({ id: `slp-${Date.now()}`, at: new Date().toISOString(), summary: String(parsed.insight).slice(0, 140) });
        save(st);
        try {
          memoryEngine?.addMemory?.({
            title: '夜间睡眠期认知沉淀（Sleep-time Compute）',
            text: String(parsed.insight).slice(0, 300),
            visibility: 'private',
            platform: 'autonomous',
            scopeKey: 'pet',
            importance: 68,
            sourceKind: 'autonomous_sleep_compute',
            tags: ['sleep_compute', 'semantic_consolidation'],
          });
        } catch {}
      }
      if (parsed?.stance?.topic && parsed?.stance?.newView) {
        recordStanceEvolution(parsed.stance);
      }
      if (parsed?.nextIntent?.action) {
        const trig = String(parsed.nextIntent.trigger || '明天');
        const isTime = /明天|次日|小时/.test(trig);
        addProspectiveIntent({
          triggerType: isTime ? 'time' : 'topic',
          triggerValue: isTime ? '' : trig,
          dueAt: isTime ? new Date(Date.now() + 8 * 3600 * 1000).toISOString() : '',
          action: parsed.nextIntent.action,
          source: 'sleep_compute',
        });
      }
      stepDrives({ event: 'slept' });
      traceHub?.record?.({ correlationId, channel: 'autonomous', stage: 'info', summary: `睡眠期预计算完成：${String(parsed?.insight || '').slice(0, 60)}` });
      return { ok: true, parsed };
    } catch (err) {
      return { ok: false, reason: String(err?.message || err).slice(0, 100) };
    }
  }

  return {
    load,
    save,
    addProspectiveIntent,
    matchTriggeredIntents,
    markIntentFired,
    pinSelfMemo,
    recordStanceEvolution,
    applySelfMood,
    markOwnerInbound,
    commitOwnerTurn,
    observeOwnerMessage,
    stepDrives,
    decideAutonomousFocus,
    computeNextWakeMinutes,
    buildPromptBlock,
    getProsody,
    runSleepTimeCompute,
  };
}
