/**
 * 「一起看 / 陪玩 2.0」显式屏幕+音频陪伴引擎
 *   - 方案 A：多帧环形缓冲拼 2x2 连环画、指定窗口锁定、隐私窗口自动避让、自有表情包与语音联动
 *   - 方案 B：可选叠加 Windows WASAPI 系统声音转写台词（眼耳同步）
 *   - 安全边界：仅主人显式开启，所有临时截屏/拼图均在 _private-screen 中阅后即焚
 */
import fs from 'node:fs';
import { computeFrameDiff } from './screen-watch.mjs';
import { normalizeHumanReply } from './guards.mjs';
import { extractStickerDirectives } from './sticker-store.mjs';

const MODE_PRESETS = {
  watch: { label: '一起看视频/番剧', intervalSec: 75, sampleSec: 18, cooldownSec: 120, diffThreshold: 0.08 },
  game: { label: '陪打游戏', intervalSec: 50, sampleSec: 12, cooldownSec: 90, diffThreshold: 0.10 },
  code: { label: '陪写代码/排查', intervalSec: 105, sampleSec: 25, cooldownSec: 150, diffThreshold: 0.07 },
};

const SENSITIVE_TITLE_RE = /(?:密码|password|1password|bitwarden|keepass|银行|网银|支付宝|微信支付|alipay|wechat pay|付款|收银台|inprivate|无痕|incognito|私钥|助记词|wallet)/i;
const SELF_TITLE_RE = /(?:小鲸独立舱|XiaoJing Studio|小鲸伴侣浮窗)/i;

export function createWatchTogetherService({
  configStore,
  screenWatcher,
  visionEngine,
  llmEngine,
  personaEngine,
  stickerStore = null,
  ttsClient = null,
  systemAudio = null,
  traceHub = null,
} = {}) {
  let sampleTimer = null;
  let commentTimer = null;
  let ticking = false;
  let sampling = false;
  const frameRing = [];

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
      const f = frameRing.shift();
      if (f?.filePath) { try { fs.rmSync(f.filePath, { force: true }); } catch {} }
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
    if (!state.active || sampling || ticking) return;
    sampling = true;
    let frame = null;
    try {
      frame = await screenWatcher.captureFrameWithMeta();
      const title = String(frame.windowTitle || '').trim();
      if (SENSITIVE_TITLE_RE.test(title) || SELF_TITLE_RE.test(title) || !matchesTargetWindow(title)) {
        if (frame.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
        return;
      }
      const prevFp = frameRing.length ? frameRing[frameRing.length - 1].fingerprint : state.lastFingerprint;
      const diff = computeFrameDiff(prevFp, frame.fingerprint);
      if (frameRing.length > 0 && diff < Math.max(0.03, state.diffThreshold * 0.5)) {
        if (frame.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
        return;
      }
      frameRing.push({ filePath: frame.filePath, windowTitle: title, fingerprint: frame.fingerprint, at: nowMs });
      while (frameRing.length > 4) {
        const old = frameRing.shift();
        if (old?.filePath) { try { fs.rmSync(old.filePath, { force: true }); } catch {} }
      }
    } catch {
      if (frame?.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
    } finally {
      sampling = false;
    }
  }

  async function runOneTick({ force = false, nowMs = Date.now() } = {}) {
    if (ticking) return { ok: false, skipped: 'busy' };
    if (!force && !state.active) return { ok: false, skipped: 'inactive' };
    const cfg = configStore?.load?.() || {};
    if (cfg.vision?.enabled === false || !visionEngine?.describeImages) {
      state.lastError = '视觉识图未启用';
      return { ok: false, skipped: 'vision_disabled', error: state.lastError };
    }
    if (!force && state.lastCommentAt && (nowMs - state.lastCommentAt) < state.cooldownSec * 1000) {
      return { ok: true, skipped: 'cooldown' };
    }

    ticking = true;
    state.ticks += 1;
    state.lastTickAt = new Date(nowMs).toISOString();
    let frame = null;
    let boardPath = '';
    try {
      frame = await screenWatcher.captureFrameWithMeta();
      const title = String(frame.windowTitle || '').trim();
      if (SENSITIVE_TITLE_RE.test(title) || (!force && SELF_TITLE_RE.test(title))) {
        state.skippedPrivacy += 1;
        return { ok: true, skipped: 'privacy_or_self', windowTitle: title };
      }
      if (!force && !matchesTargetWindow(title)) {
        state.skippedTargetMismatch += 1;
        return { ok: true, skipped: 'target_mismatch', windowTitle: title };
      }
      const diff = computeFrameDiff(state.lastFingerprint, frame.fingerprint);
      const titleChanged = Boolean(title && title !== state.lastWindowTitle);
      state.lastFingerprint = frame.fingerprint;
      if (title) state.lastWindowTitle = title;
      if (!force && state.ticks > 1 && diff < state.diffThreshold && !titleChanged && frameRing.length < 2) {
        state.skippedStatic += 1;
        return { ok: true, skipped: 'static_frame', diff };
      }

      const seqFrames = [...frameRing.slice(-3), { filePath: frame.filePath, at: nowMs }].map((f, idx, arr) => {
        const secAgo = Math.max(0, Math.round((nowMs - (f.at || nowMs)) / 1000));
        return { filePath: f.filePath, label: idx === arr.length - 1 ? `#${idx + 1} 此刻` : `#${idx + 1} -${secAgo}s` };
      });
      let visionTargetPath = frame.filePath;
      if (seqFrames.length > 1 && screenWatcher.composeStoryboardPng) {
        boardPath = await screenWatcher.composeStoryboardPng(seqFrames);
        if (boardPath) visionTargetPath = boardPath;
      }

      const preset = MODE_PRESETS[state.mode] || MODE_PRESETS.watch;
      const visPrompt = seqFrames.length > 1
        ? `老爹正在开着「${preset.label}」陪伴模式（窗口：${title || '未知'}）。这张图是按时间顺序拼成的 ${seqFrames.length} 格连环画（左上到右下直到“此刻”）。请用 150 字以内客观概括刚才发生了什么变化、剧情推进、团战/操作起伏或报错重点（纯文本）。`
        : `老爹正在开着「${preset.label}」陪伴模式（窗口：${title || '未知'}）。请用 120 字以内客观概括此刻画面最抓眼球的事件、剧情、游戏局势或代码报错重点（纯文本）。`;
      const vis = await visionEngine.describeImages({ localFiles: [visionTargetPath], prompt: visPrompt, channel: 'direct' });
      if (!vis?.ok || !vis.description) {
        state.lastError = vis?.error || '识图未返回内容';
        return { ok: false, error: state.lastError };
      }

      const audioLines = state.withAudio && systemAudio?.getRecentTranscript ? systemAudio.getRecentTranscript(45_000) : '';
      const audioSection = audioLines ? `\n【刚才听到的电脑/番剧/游戏台词（最近45秒）】\n${audioLines}` : '';
      const stickerHint = stickerStore?.buildStickerPromptHint?.() || '';
      const promptPack = personaEngine.buildSystemPrompt({
        channel: 'direct',
        memoryBlock: stickerHint,
        extraContext: `【一起看 / 陪玩 2.0：${preset.label}】\n你正坐在老爹旁边陪他看屏幕（窗口：${title || '桌面'}）。\n此刻画面轨迹：${vis.description}${audioSection}\n要求：只用 1~2 句简短自然口语随口搭一句（≤ 60 字），像真闺女在旁边看热闹/吐槽/加油；情绪贴合时可末尾带 1 个 [[STICKER: 情绪]]，不要长篇大论，不要复述清单。`,
        queryText: vis.description,
      });
      const llm = await llmEngine.chat({
        system: promptPack.prompt || promptPack.system || '',
        messages: [{ role: 'user', content: '（看了一眼刚才的画面变化，自然搭一句话）' }],
        channel: 'direct',
        role: 'chat',
        maxTokens: 150,
      });
      const stk = extractStickerDirectives(llm?.text || '');
      const text = normalizeHumanReply(stk.cleanText) || stk.cleanText.trim();
      if (!text) return { ok: false, error: '模型未生成搭话内容' };
      let sticker = null;
      if (stickerStore && stk.tags.length) {
        const hit = stickerStore.matchSticker(stk.tags[0]);
        if (hit) sticker = { id: hit.id, name: hit.name, file: hit.file, url: hit.url };
      }
      let audio = null;
      if (state.speakOut && ttsClient?.synthesize) {
        try { audio = await ttsClient.synthesize(text); } catch {}
      }

      state.lastCommentAt = nowMs;
      state.lastCommentText = text;
      state.commentsCount += 1;
      state.lastError = '';
      clearRing();
      traceHub?.record({
        channel: 'direct',
        stage: 'watch_comment',
        summary: text,
        meta: {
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
      state.lastError = String(err?.message || err).slice(0, 140);
      return { ok: false, error: state.lastError };
    } finally {
      if (boardPath && boardPath !== frame?.filePath) { try { fs.rmSync(boardPath, { force: true }); } catch {} }
      if (frame?.filePath) { try { fs.rmSync(frame.filePath, { force: true }); } catch {} }
      ticking = false;
    }
  }

  function start({ mode = 'watch', targetWindow = '', withAudio = false, asrEngine = 'funasr-nano', audioProcess = '', hotwords = [], speakOut = false, intervalSec = null, cooldownSec = null } = {}) {
    const cleanMode = MODE_PRESETS[mode] ? mode : 'watch';
    const preset = MODE_PRESETS[cleanMode];
    stop();
    state.active = true;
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
    state.lastError = '';
    sampleTimer = setInterval(() => { void sampleFrameOnce().catch(() => {}); }, state.sampleSec * 1000);
    sampleTimer.unref?.();
    commentTimer = setInterval(() => { void runOneTick().catch(() => {}); }, state.intervalSec * 1000);
    commentTimer.unref?.();
    if (state.withAudio && systemAudio?.start) {
      void systemAudio.start({ engine: state.asrEngine, targetProcess: state.audioProcess, hotwords });
    }
    traceHub?.record({
      channel: 'direct',
      stage: 'watch_state',
      summary: `已开启「${preset.label}」2.0 陪伴模式（多帧采样 ${state.sampleSec}s · 搭话 ${state.intervalSec}s${state.targetWindow ? ` · 锁定窗口「${state.targetWindow}」` : ''}${state.withAudio ? ' · 眼耳同步' : ''}）`,
      meta: { active: true, mode: cleanMode, targetWindow: state.targetWindow, withAudio: state.withAudio, speakOut: state.speakOut },
    });
    return getStatus();
  }

  function stop() {
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = null; }
    if (commentTimer) { clearInterval(commentTimer); commentTimer = null; }
    clearRing();
    if (systemAudio?.stop) systemAudio.stop();
    const wasActive = state.active;
    state.active = false;
    state.lastFingerprint = null;
    if (wasActive) {
      traceHub?.record({ channel: 'direct', stage: 'watch_state', summary: '已关闭「一起看 / 陪玩」陪伴模式', meta: { active: false } });
    }
    return getStatus();
  }

  return {
    start,
    stop,
    sampleFrameOnce,
    peekOnce: (opts = {}) => runOneTick({ ...opts, force: true }),
    runOneTick,
    getStatus,
  };
}
