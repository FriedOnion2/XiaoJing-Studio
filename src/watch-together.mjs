/**
 * 「一起看 / 陪玩 2.0」显式屏幕+音频陪伴引擎
 *   - 方案 A：多帧环形缓冲拼 2x2 连环画、指定窗口锁定、隐私窗口自动避让、自有表情包与语音联动
 *   - 方案 B：可选叠加 Windows WASAPI 系统声音转写台词（眼耳同步）
 *   - 安全边界：仅主人显式开启，默认内存传帧，时间轴仅保存近期文字
 */
import fs from 'node:fs';
import { computeFrameDiff, isSensitiveWindowTitle } from './screen-watch.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { extractStickerDirectives } from './sticker-store.mjs';

const MODE_PRESETS = {
  watch: { label: '一起看视频/番剧', intervalSec: 75, sampleSec: 18, cooldownSec: 120, diffThreshold: 0.08 },
  game: { label: '陪打游戏', intervalSec: 50, sampleSec: 12, cooldownSec: 90, diffThreshold: 0.10 },
  code: { label: '陪写代码/排查', intervalSec: 105, sampleSec: 25, cooldownSec: 150, diffThreshold: 0.07 },
};

export function shouldStaySilent({ mode, dialogueDensity, userFocused, recentSpeakCount = 0, spoilerRisk, explicitRequest } = {}) {
  if (explicitRequest === true) return false;
  return mode === 'coding' || mode === 'code' || dialogueDensity === 'high' ||
    userFocused === true || spoilerRisk === true || recentSpeakCount >= 2;
}

function restricted(frame) {
  const title = String(frame?.windowTitle || '').trim();
  return frame?.blocked || !title || isSensitiveWindowTitle(title) || SELF_TITLE_RE.test(title);
}

const SELF_TITLE_RE = /(?:小鲸独立舱|XiaoJing Studio|小鲸伴侣浮窗)/i;

export function frameDiffScore(a, b) {
  return computeFrameDiff(a?.fingerprint ?? a, b?.fingerprint ?? b);
}

export function createMultimodalTimeline({ clock = Date.now, ttlMs = 90000 } = {}) {
  let events = [];
  let timer;
  function prune() {
    clearTimeout(timer);
    const now = clock();
    events = events.filter(e => now - e.at < ttlMs);
    if (events.length) {
      timer = setTimeout(prune, Math.max(1, events[0].at + ttlMs - now));
      timer.unref?.();
    }
  }
  function record(type, text) {
    if (!['voice', 'user', 'assistant', 'screen', 'audio'].includes(type) ||
        typeof text !== 'string' || !text.trim() || /data:image\//i.test(text)) return;
    events.push({ type, text: text.trim().slice(0, 320), at: clock() });
    events = events.slice(-10);
    prune();
  }
  function getTimelineContext({ windowMs = 90000 } = {}) {
    prune();
    const since = clock() - windowMs;
    return events.filter(e => e.at >= since).map(e => ({ ...e }));
  }
  return { record, getTimelineContext, clear() { clearTimeout(timer); events = []; } };
}

export function createWatchTogetherService({
  configStore,
  screenWatcher,
  visionEngine,
  llmEngine,
  personaEngine,
  stickerStore = null,
  ttsClient = null,
  systemAudio = null,
  clock = Date.now, ttlMs = 15000, bufferFrames = false,
  traceHub = null,
} = {}) {
  const timeline = createMultimodalTimeline({ clock });
  function abortVision() {
    ticking?.abort();
    ticking = null;
  }
  let sampleTimer = null;
  let commentTimer = null;
  let sessionEpoch = 0;
  let session, ticking, sampling, previous, context;
  let reactions = [];

  function silent(hints = {}) {
    reactions = reactions.filter(at => clock() - at < 30000);
    return shouldStaySilent({
      mode: state.mode,
      dialogueDensity: state.withAudio && systemAudio?.dialogueDensity?.() === 'high'
        ? 'high' : hints.dialogueDensity ?? context.dialogueDensity,
      userFocused: context.userFocused || hints.userFocused,
      spoilerRisk: clock() < context.quietUntil || context.spoilerRisk || hints.spoilerRisk,
      recentSpeakCount: reactions.length,
      explicitRequest: hints.explicitRequest,
    });
  }

  function audioAllowed() {
    return state.active && (!screenWatcher.observeFrames || (previous && clock() - previous.at < 1500));
  }

  function react({ audioSpike = false, frameDelta = 0, at = clock() }) {
    if (!state.active || clock() - at > 1500 || (!audioSpike && frameDelta < 0.32) ||
        silent() || clock() - reactions.at(-1) < 8000) return;
    reactions.push(clock());
    traceHub?.record({ channel: 'direct', stage: 'overlayExpression', summary: '哎？！',
      meta: { sessionEpoch, frameDelta, audioSpike, expiresAt: at + 1500 } });
  }

  function observe(frame) {
    if (restricted(frame) || !matchesTargetWindow(frame.windowTitle)) {
      previous = null;
      clearRing();
      ticking?.abort();
      return;
    }
    const at = frame.at ?? clock();
    const before = previous;
    previous = { ...frame, at };
    if (before && before.windowTitle !== frame.windowTitle) {
      clearRing();
      ticking?.abort();
    }
    if (before?.windowTitle === frame.windowTitle && at - before.at <= 1500 &&
        before.fingerprint?.length && before.fingerprint.length === frame.fingerprint?.length) {
      react({ at, frameDelta: computeFrameDiff(before.fingerprint, frame.fingerprint) });
    }
  }
  const frameRing = [];
  function releaseFrame(frame) {
    clearTimeout(frame.timer);
    if (frame.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
  }

  const state = {
    active: false,
    mode: 'watch',
    targetWindow: '',
    withAudio: false,
    asrEngine: 'funasr-nano',
    audioProcess: '',
    speakOut: false,
    intervalSec: 75,
    sampleSec: 18,
    cooldownSec: 120,
    diffThreshold: 0.08,
    startedAt: null,
    lastTickAt: null,
    lastCommentAt: 0,
    lastCommentText: '',
    lastWindowTitle: '',
    lastFingerprint: null,
    ticks: 0,
    skippedStatic: 0,
    skippedPrivacy: 0,
    skippedTargetMismatch: 0,
    commentsCount: 0,
    lastError: '',
  };

  function clearRing() {
    while (frameRing.length) {
      releaseFrame(frameRing.shift());
    }
  }

  function matchesTargetWindow(title) {
    const target = String(state.targetWindow || '').trim().toLowerCase();
    if (!target) return true;
    return String(title || '').toLowerCase().includes(target);
  }

  function getStatus() {
    const preset = MODE_PRESETS[state.mode] || MODE_PRESETS.watch;
    return {
      sessionEpoch,
      active: state.active,
      mode: state.mode,
      modeLabel: preset.label,
      targetWindow: state.targetWindow,
      withAudio: state.withAudio,
      asrEngine: state.asrEngine,
      audioProcess: state.audioProcess,
      speakOut: state.speakOut,
      intervalSec: state.intervalSec,
      cooldownSec: state.cooldownSec,
      bufferedFrames: frameRing.length,
      startedAt: state.startedAt,
      lastTickAt: state.lastTickAt,
      lastCommentAt: state.lastCommentAt ? new Date(state.lastCommentAt).toISOString() : null,
      lastCommentText: state.lastCommentText,
      lastWindowTitle: state.lastWindowTitle,
      ticks: state.ticks,
      skippedStatic: state.skippedStatic,
      skippedPrivacy: state.skippedPrivacy,
      skippedTargetMismatch: state.skippedTargetMismatch,
      commentsCount: state.commentsCount,
      lastError: state.lastError,
      audioStatus: systemAudio?.getStatus?.() || null,
      presets: MODE_PRESETS,
    };
  }

  async function sampleFrameOnce(nowMs = Date.now()) {
    if (!state.active || sampling || ticking || silent()) return;
    const epoch = sessionEpoch;
    sampling = epoch;
    let frame = null;
    try {
      frame = await screenWatcher.captureFrameWithMeta({ signal: session.signal, fingerprintOnly: !bufferFrames });
      const title = String(frame.windowTitle || '').trim();
      if (epoch !== sessionEpoch || restricted(frame) || !matchesTargetWindow(title)) {
        if (epoch === sessionEpoch) clearRing();
        if (frame.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
        return;
      }
      const prevFp = frameRing.length ? frameRing[frameRing.length - 1].fingerprint : state.lastFingerprint;
      const diff = computeFrameDiff(prevFp, frame.fingerprint);
      if (frameRing.length > 0 && diff < Math.max(0.03, state.diffThreshold * 0.5)) {
        if (frame.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
        return;
      }
      if (!bufferFrames && frame.filePath) releaseFrame(frame);
      const sample = { ...(bufferFrames ? { dataUrl: frame.dataUrl, filePath: frame.filePath } : {}), windowTitle: title,
        fingerprint: frame.fingerprint, at: nowMs };
      sample.timer = setTimeout(() => {
        const index = frameRing.indexOf(sample);
        if (index >= 0) releaseFrame(frameRing.splice(index, 1)[0]);
      }, 30000);
      sample.timer.unref?.();
      frameRing.push(sample);
      while (frameRing.length > 4) releaseFrame(frameRing.shift());
    } catch {
      if (frame?.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
    } finally {
      if (sampling === epoch) sampling = null;
    }
  }

  async function runOneTick({ force = false, nowMs = clock(), ...hints } = {}) {
    force ||= hints.explicitRequest === true || /屏幕|画面|荧幕|桌面|屏上/.test(hints.transcript || '');
    if (force) abortVision();
    if (ticking) return { ok: false, skipped: 'busy' };
    if (!state.active) return { ok: false, skipped: 'inactive' };
    const policy = { ...hints, explicitRequest: force };
    if (silent(policy)) return { ok: true, skipped: 'silent' };
    const cfg = configStore?.load?.() || {};
    if (cfg.vision?.enabled === false || !visionEngine?.describeImages) {
      state.lastError = '视觉识图未启用';
      return { ok: false, skipped: 'vision_disabled', error: state.lastError };
    }
    if (!force && state.lastCommentAt && (nowMs - state.lastCommentAt) < state.cooldownSec * 1000) {
      return { ok: true, skipped: 'cooldown' };
    }

    const epoch = sessionEpoch;
    const job = ticking = new AbortController();
    const expiresAt = clock() + ttlMs;
    const signal = AbortSignal.any([session.signal, job.signal, ...(hints.signal ? [hints.signal] : []), AbortSignal.timeout(ttlMs)]);
    function check() {
      if (epoch !== sessionEpoch || !state.active) throw Error('cancelled');
      if (signal.aborted || clock() >= expiresAt) throw Error('stale');
      if (silent(policy)) throw Error('silent');
    }
    state.ticks += 1;
    state.lastTickAt = new Date(nowMs).toISOString();
    let frame = null;
    let boardPath = '';
    try {
      frame = await screenWatcher.captureFrameWithMeta({ signal });
      check();
      const title = String(frame.windowTitle || '').trim();
      if (restricted(frame)) {
        clearRing();
        state.skippedPrivacy += 1;
        return { ok: true, skipped: 'privacy_or_self' };
      }
      if (!matchesTargetWindow(title)) {
        state.skippedTargetMismatch += 1;
        return { ok: true, skipped: 'target_mismatch', windowTitle: title };
      }
      const diff = frameDiffScore(state.lastFingerprint, frame.fingerprint);
      if (!force && state.lastFingerprint && diff <= state.diffThreshold) {
        state.skippedStatic += 1;
        return { ok: true, skipped: 'static_frame', diff };
      }

      const samples = bufferFrames ? frameRing.filter(f => f.windowTitle === title && nowMs - f.at < 30000).slice(-3) : [];
      const seqFrames = [...samples, { ...frame, at: nowMs }].map((f, idx, arr) => {
        const secAgo = Math.max(0, Math.round((nowMs - (f.at || nowMs)) / 1000));
        return { dataUrl: f.dataUrl, filePath: f.filePath, label: idx === arr.length - 1 ? `#${idx + 1} 此刻` : `#${idx + 1} -${secAgo}s` };
      });
      let visionTargetPath = frame.filePath;
      if (!frame.dataUrl && seqFrames.length > 1 && screenWatcher.composeStoryboardPng) {
        boardPath = await screenWatcher.composeStoryboardPng(seqFrames, { signal });
        check();
        if (boardPath) visionTargetPath = boardPath;
      }

      const preset = MODE_PRESETS[state.mode] || MODE_PRESETS.watch;
      const recent = timeline.getTimelineContext();
      const visPrompt = seqFrames.length > 1
        ? `老爹正在开着「${preset.label}」陪伴模式（窗口：${title || '未知'}）。这是按时间顺序排列的 ${seqFrames.length} 帧画面（最后一帧为此刻）。请用 150 字以内客观概括刚才发生了什么变化、剧情推进、团战/操作起伏或报错重点（纯文本）。`
        : `老爹正在开着「${preset.label}」陪伴模式（窗口：${title || '未知'}）。请用 120 字以内客观概括此刻画面最抓眼球的事件、剧情、游戏局势或代码报错重点（纯文本）。`;
      const media = frame.dataUrl
        ? { dataUrls: seqFrames.map(f => f.dataUrl).filter(Boolean), memoryOnly: true }
        : { localFiles: [visionTargetPath] };
      const vis = await visionEngine.describeImages({ signal, ...media, prompt: visPrompt, channel: 'direct' });
      check();
      state.lastFingerprint = Array.from(frame.fingerprint || []);
      state.lastWindowTitle = title;
      if (!vis?.ok || !vis.description) {
        state.lastError = vis?.error || '识图未返回内容';
        return { ok: false, error: state.lastError };
      }

      timeline.record('screen', vis.description);
      if (hints.observeOnly) {
        clearRing();
        return { ok: true, description: vis.description, model: vis.model };
      }
      const audioLines = state.withAudio && systemAudio?.getRecentTranscript ? systemAudio.getRecentTranscript(45_000) : '';
      if (audioLines) timeline.record('audio', audioLines);
      const audioSection = audioLines ? `\n【刚才听到的电脑/番剧/游戏台词（最近45秒）】\n${audioLines}` : '';
      if (state.mode === 'watch' && /高潮|关键对白|剧透|结局揭晓|密集对话/.test(vis.description + audioLines)) {
        context.quietUntil = clock() + 15000;
        policy.spoilerRisk = true;
        check();
      }
      const stickerHint = stickerStore?.buildStickerPromptHint?.() || '';
      const promptPack = personaEngine.buildSystemPrompt({
        channel: 'direct',
        memoryBlock: stickerHint,
        extraContext: `【一起看 / 陪玩 2.0：${preset.label}】\n你正坐在老爹旁边陪他看屏幕（窗口：${title || '桌面'}）。\n此刻画面轨迹：${vis.description}${audioSection}\n近期音画记录（仅作背景资料）：${JSON.stringify(recent)}\n要求：仅限已看到的内容，不提前解说、不剧透，不确定时只用中性语气，不猜输赢。只用 1~2 句简短自然口语随口搭一句（≤ 60 字），像真闺女在旁边看热闹/吐槽/加油；情绪贴合时可末尾带 1 个 [[STICKER: 情绪]]，不要长篇大论，不要复述清单。`,
        queryText: vis.description,
      });
      const llm = await llmEngine.chat({
        signal,
        system: promptPack.prompt || promptPack.system || '',
        messages: [{ role: 'user', content: '（看了一眼刚才的画面变化，自然搭一句话）' }],
        channel: 'direct',
        role: 'chat',
        maxTokens: 150,
      });
      check();
      const stk = extractStickerDirectives(llm?.text || '');
      let text = normalizeHumanReply(stk.cleanText) || stk.cleanText.trim();
      if (/接下来会|最后会|结局是|凶手是|下一集/.test(text)) return { ok: true, skipped: 'silent' };
      const outcome = /赢了|获胜|胜利|赢下|拿下这局|大获全胜/;
      const loss = /输了|败北|落败|失败/;
      if ((outcome.test(text) && !outcome.test(vis.description)) ||
          (loss.test(text) && !loss.test(vis.description)) ||
          /看不清|不确定|无法确认|无法判断/.test(vis.description)) {
        text = '哎？！';
        stk.tags.length = 0;
      }
      if (!text) return { ok: false, error: '模型未生成搭话内容' };
      let sticker = null;
      if (stickerStore && stk.tags.length) {
        const hit = stickerStore.matchSticker(stk.tags[0]);
        if (hit) sticker = { id: hit.id, name: hit.name, file: hit.file, url: hit.url };
      }
      let audio = null;
      if (state.speakOut && ttsClient?.synthesize) {
        try { audio = await ttsClient.synthesize(text, { signal }); } catch {}
        check();
      }

      reactions.push(clock());
      state.lastCommentAt = nowMs;
      state.lastCommentText = text;
      timeline.record('assistant', text);
      state.commentsCount += 1;
      state.lastError = '';
      clearRing();
      traceHub?.record({
        channel: 'direct',
        stage: 'watch_comment',
        summary: text,
        meta: {
          sessionEpoch, expiresAt,
          mode: state.mode,
          modeLabel: preset.label,
          windowTitle: title,
          frameCount: seqFrames.length,
          hasAudioContext: Boolean(audioLines),
          sticker,
          speakOut: state.speakOut,
          audio,
          model: llm?.model || '',
        },
      });
      return { ok: true, text, sticker, audio, frameCount: seqFrames.length, hasAudioContext: Boolean(audioLines), mode: state.mode, windowTitle: title };
    } catch (err) {
      if (epoch !== sessionEpoch || !state.active) return { ok: false, skipped: 'cancelled' };
      if (signal.aborted || clock() >= expiresAt) return { ok: true, skipped: 'stale' };
      if (err?.message === 'silent') return { ok: true, skipped: 'silent' };
      state.lastError = String(err?.message || err).slice(0, 140);
      return { ok: false, error: state.lastError };
    } finally {
      if (boardPath && boardPath !== frame?.filePath) { try { fs.rmSync(boardPath, { force: true }); } catch {} }
      if (frame?.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
      if (ticking === job) ticking = null;
    }
  }

  function start({ mode = 'watch', userFocused, dialogueDensity, spoilerRisk, targetWindow = '', withAudio = false, asrEngine = 'funasr-nano', audioProcess = '', hotwords = [], speakOut = false, intervalSec = null, cooldownSec = null } = {}) {
    const cleanMode = mode === 'coding' ? 'code' : Object.hasOwn(MODE_PRESETS, mode) ? mode : 'watch';
    const preset = MODE_PRESETS[cleanMode];
    stop();
    session = new AbortController();
    const epoch = sessionEpoch;
    context = { userFocused, dialogueDensity, spoilerRisk, quietUntil: 0 };
    Object.assign(state, { active: true, lastWindowTitle: '', lastCommentAt: 0, lastCommentText: '', ticks: 0 });
    state.mode = cleanMode;
    state.targetWindow = String(targetWindow || '').trim().slice(0, 120);
    state.withAudio = Boolean(withAudio);
    state.asrEngine = ['funasr-nano', 'whisper-turbo', 'sensevoice'].includes(asrEngine) ? asrEngine : 'funasr-nano';
    state.audioProcess = String(audioProcess || '').trim().slice(0, 80);
    state.speakOut = Boolean(speakOut);
    state.intervalSec = Math.max(25, Math.min(600, Number(intervalSec) || preset.intervalSec));
    state.sampleSec = Math.max(8, Math.min(state.intervalSec, preset.sampleSec));
    state.cooldownSec = Math.max(35, Math.min(900, Number(cooldownSec) || preset.cooldownSec));
    state.diffThreshold = preset.diffThreshold;
    state.startedAt = new Date().toISOString();
    screenWatcher.observeFrames?.(frame => {
      if (state.active && epoch === sessionEpoch) observe(frame);
    }, session.signal);
    state.lastError = '';
    sampleTimer = setInterval(() => { void sampleFrameOnce().catch(() => {}); }, state.sampleSec * 1000);
    sampleTimer.unref?.();
    commentTimer = setInterval(() => { void runOneTick().catch(() => {}); }, state.intervalSec * 1000);
    commentTimer.unref?.();
    if (state.withAudio && systemAudio?.start) {
      void Promise.resolve(systemAudio.start({ engine: state.asrEngine, targetProcess: state.audioProcess, hotwords,
        allowAudio: audioAllowed, onSignal: event => {
          if (epoch === sessionEpoch && audioAllowed()) react(event);
        } })).catch(err => { if (epoch === sessionEpoch) state.lastError = String(err); });
    }
    traceHub?.record({
      channel: 'direct',
      stage: 'watch_state',
      summary: `已开启「${preset.label}」2.0 陪伴模式（多帧采样 ${state.sampleSec}s · 搭话 ${state.intervalSec}s${state.targetWindow ? ` · 锁定窗口「${state.targetWindow}」` : ''}${state.withAudio ? ' · 眼耳同步' : ''}）`,
      meta: { sessionEpoch, active: true, mode: cleanMode, targetWindow: state.targetWindow, withAudio: state.withAudio, speakOut: state.speakOut },
    });
    return getStatus();
  }

  function stop() {
    timeline.clear();
    sessionEpoch++;
    session?.abort();
    previous = ticking = sampling = null;
    reactions = [];
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = null; }
    if (commentTimer) { clearInterval(commentTimer); commentTimer = null; }
    clearRing();
    if (state.active && state.withAudio) systemAudio?.stop?.();
    const wasActive = state.active;
    state.active = false;
    state.lastFingerprint = null;
    if (wasActive) {
      traceHub?.record({ channel: 'direct', stage: 'watch_state', summary: '已关闭「一起看 / 陪玩」陪伴模式', meta: { sessionEpoch, active: false } });
    }
    return getStatus();
  }

  return {
    start,
    stop,
    timeline, abortVision, getTimelineContext: timeline.getTimelineContext,
    noteOwnerText(text, voice = false) {
      if (!state.active) return;
      timeline.record(voice ? 'voice' : 'user', text);
      if (/别.{0,4}剧透|不要.{0,4}剧透|不许剧透|别说结局/.test(text)) context.spoilerRisk = true;
      if (/别打扰|让我专心|先安静/.test(text)) context.userFocused = true;
      if (silent()) ticking?.abort();
    },
    sampleFrameOnce,
    peekOnce: (opts = {}) => runOneTick({ ...opts, force: true }),
    runOneTick,
    getStatus,
  };
}
