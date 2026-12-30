/**
 * 全双工语音会话控制器 + VoiceMem 情感双脑记忆引擎（零外部依赖）。
 *
 * 1. Barge-In & Backchannel：用 sessionId + speakingEpoch 严格闭环打断代次（拒绝过期轮次与结束后迟到写入）；
 * 2. VoiceMem Dual-Brain：
 *    - 事实左脑：提取通话关键事实并附 VENOM 证据锚点写回记忆，精确区分识别/持久化状态；
 *    - 情绪右脑：持续追踪情绪曲线，累计计数器与最近环形缓冲分离，防止长通话内存膨胀。
 */
import { playSentences } from '../ui/speech.js';
export { splitSpeechSentences } from '../ui/speech.js';
import crypto from 'node:crypto';
import { analyzeUserAffect } from './emotion-core.mjs';
import { buildEvidenceAnchor } from './memory-v2.mjs';
import { attachPersonaInsight } from './companion-cognition.mjs';

const FACT_SIGNAL_RE = /记住|别忘|明天|后天|下周|约定|打算|准备|买|喜欢|讨厌|决定|计划|去|看|玩|工作|项目|发烧|生病/;
const BACKCHANNELS = {
  positive: ['哈哈真的假的', '不错呀', '听着就挺爽'],
  stressed: ['嗯嗯我在听', '慢慢说，怎么啦', '哎呀这确实烦'],
  neutral: ['嗯嗯', '然后呢？', '哦哦懂了'],
};

export function createDuplexVoiceManager({
  memoryEngine = null,
  personaAutonomy = null,
  traceHub = null,
  abortGeneration, abortVision, stopTTS, timeline,
} = {}) {
  let active = null;
  let generation = 0;
  const phases = new Set(['idle', 'listening', 'transcribing', 'thinking', 'speaking', 'interrupted', 'recovering']);
  function transition(state, gen = active?.gen) {
    if (!active || gen !== active.gen || !phases.has(state)) return false;
    active.state = state;
    return true;
  }

  function cancel(reason) {
    for (const hook of [abortGeneration, abortVision, stopTTS]) {
      try { Promise.resolve(hook?.(reason)).catch(() => {}); } catch {}
    }
  }

  function takeNextTranscript() {
    if (!active?.pending.length) return '';
    transition('transcribing');
    return active.pending.shift();
  }

  async function speak(text, play, { gen = active?.gen, ...options } = {}) {
    if (active?.state === 'speaking' || !transition('speaking', gen)) return false;
    const session = active;
    const current = () => active === session && active.gen === gen && active.state === 'speaking';
    try {
      const done = await playSentences(text, s => play(s, gen), current, options);
      if (done) transition('listening');
      return done;
    } catch (error) {
      if (!current()) return false;
      transition('recovering');
      throw error;
    }
  }

  function startSession({ mode = 'duplex', voice = '' } = {}) {
    if (active) endSession();
    const nowIso = new Date().toISOString();
    active = {
      id: `vcall-${crypto.randomBytes(4).toString('hex')}`,
      mode: String(mode || 'duplex'),
      voice: String(voice || ''),
      startedAt: nowIso,
      updatedAt: nowIso,
      speakingEpoch: 1,
      state: 'listening', gen: ++generation, pending: [],
      totalTurns: 0,
      totalFactsPersisted: 0,
      turns: [],
      affectTrace: [],
      recentFactIds: [],
      bargeInCount: 0,
    };
    traceHub?.record?.({ channel: 'voice', stage: 'info', summary: `全双工语音会话开启（${active.id}）` });
    return getStatus();
  }

  function interrupt({ nextTranscript = '', sessionId = '', reason = 'user_speech_detected' } = {}) {
    if (!active) return { ok: false, error: '当前没有活跃的全双工通话' };
    if (sessionId && sessionId !== active.id) return { ok: false, stale: true, error: '会话 ID 已过期' };
    active.speakingEpoch += 1;
    active.gen = ++generation;
    transition('interrupted');
    if (typeof nextTranscript === 'string' && nextTranscript.trim()) active.pending.push(nextTranscript);
    cancel(reason);
    active.bargeInCount += 1;
    active.updatedAt = new Date().toISOString();
    traceHub?.record?.({ channel: 'voice', stage: 'info', summary: `语音打断（barge-in #${active.bargeInCount} · epoch=${active.speakingEpoch} · ${reason}）` });
    return { ok: true, gen: active.gen, sessionId: active.id, speakingEpoch: active.speakingEpoch, bargeInCount: active.bargeInCount };
  }

  function pickBackchannel(partialText = '') {
    const clean = String(partialText || '').trim();
    if (clean.length < 4) return { ok: true, backchannel: '' };
    const affect = analyzeUserAffect(clean);
    const bucket = affect.padDelta.p > 0.08
      ? BACKCHANNELS.positive
      : affect.padDelta.p < -0.08
        ? BACKCHANNELS.stressed
        : BACKCHANNELS.neutral;
    const idx = (active?.totalTurns || 0) % bucket.length;
    return { ok: true, backchannel: bucket[idx], affectTag: affect.tag };
  }

  function ingestTurnAsync({ sessionId = '', userText = '', assistantText = '', epoch = 0 } = {}) {
    if (!active) return { ok: false, skipped: true, reason: 'no_active_session' };
    if (sessionId && sessionId !== active.id) {
      return { ok: false, stale: true, reason: 'session_mismatch', activeSessionId: active.id };
    }
    const reqEpoch = Number(epoch);
    if (Number.isFinite(reqEpoch) && reqEpoch > 0 && reqEpoch < active.speakingEpoch) {
      return { ok: false, stale: true, reason: 'stale_epoch', speakingEpoch: active.speakingEpoch };
    }

    const u = String(userText || '').trim();
    const a = String(assistantText || '').trim();
    if (!u && !a) return { ok: false, skipped: true, reason: 'empty_turn' };
    const nowIso = new Date().toISOString();
    active.updatedAt = nowIso;
    timeline?.record('voice', u);
    timeline?.record('assistant', a);
    active.totalTurns += 1;
    active.turns.push({ at: nowIso, user: u.slice(0, 300), assistant: a.slice(0, 300), epoch: reqEpoch || active.speakingEpoch });
    if (active.turns.length > 60) active.turns = active.turns.slice(-60);

    let affectTag = 'neutral';
    if (u) {
      const affect = analyzeUserAffect(u);
      affectTag = affect.tag;
      active.affectTrace.push({ at: nowIso, tag: affect.tag, pDelta: affect.padDelta.p, aDelta: affect.padDelta.a });
      if (active.affectTrace.length > 40) active.affectTrace = active.affectTrace.slice(-40);
      try {
        personaAutonomy?.observeOwnerMessage?.({ text: u, channel: 'voice_duplex', selfDriven: false });
      } catch {}
    }

    let factDetected = false;
    let factPersisted = false;
    let factId = '';
    let persistError = '';
    if (u.length >= 10 && FACT_SIGNAL_RE.test(u)) {
      factDetected = true;
      const anchor = buildEvidenceAnchor({ quote: u, speaker: 'owner', channel: 'voice_duplex', occurredAt: nowIso });
      if (memoryEngine?.addMemory) {
        const mood = personaAutonomy?.getState?.()?.mood || '轻松';
        const dualText = attachPersonaInsight({ title: '语音通话记忆', text: u.slice(0, 220), mood, sourceKind: 'voice_duplex' });
        try {
          const added = memoryEngine.addMemory({
            title: `语音通话要点：${u.slice(0, 24)}`,
            text: dualText,
            visibility: 'private',
            platform: 'direct',
            scopeKey: 'direct',
            importance: 74,
            sourceKind: 'manual',
            sourceChannel: 'voice_duplex',
            tags: ['voice_duplex', 'voicemem', affectTag],
            evidenceAnchors: anchor ? [anchor] : [],
          });
          factPersisted = Boolean(added?.id);
          factId = String(added?.id || '');
          if (factPersisted) {
            active.totalFactsPersisted += 1;
            active.recentFactIds.push(factId);
            if (active.recentFactIds.length > 24) active.recentFactIds = active.recentFactIds.slice(-24);
          }
        } catch (err) {
          persistError = String(err?.message || err).slice(0, 120);
        }
      }
    }

    return {
      ok: true,
      sessionId: active.id,
      speakingEpoch: active.speakingEpoch,
      affectTag,
      factDetected,
      factCaptured: factPersisted,
      factPersisted,
      factId,
      ...(persistError ? { persistError } : {}),
    };
  }

  function endSession() {
    if (!active) return { ok: true, ended: false };
    const ended = active;
    active = null;
    cancel('session_end');
    const summary = {
      sessionId: ended.id,
      turnsCount: ended.totalTurns,
      bargeInCount: ended.bargeInCount,
      factsCapturedCount: ended.totalFactsPersisted,
      dominantAffects: [...new Set(ended.affectTrace.map((x) => x.tag).filter((t) => t && t !== 'neutral'))].slice(0, 4),
    };
    traceHub?.record?.({
      channel: 'voice',
      stage: 'info',
      summary: `全双工通话结束（${summary.turnsCount} 轮 · 打断 ${summary.bargeInCount} 次 · 持久事实 ${summary.factsCapturedCount} 条）`,
    });
    return { ok: true, ended: true, summary };
  }

  function getStatus() {
    if (!active) return { active: false, state: 'idle', gen: 0 };
    return {
      active: true, state: active.state, gen: active.gen,
      id: active.id,
      mode: active.mode,
      startedAt: active.startedAt,
      updatedAt: active.updatedAt,
      speakingEpoch: active.speakingEpoch,
      bargeInCount: active.bargeInCount,
      turnsCount: active.totalTurns,
      factsCapturedCount: active.totalFactsPersisted,
    };
  }

  return { startSession, interrupt, bargeIn: interrupt, transition, speak, takeNextTranscript, pickBackchannel, ingestTurnAsync, endSession, getStatus };
}
