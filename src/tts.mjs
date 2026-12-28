import { readResponseBytesLimited } from './http-utils.mjs';
import { callSpeechAdapter } from './api-adapters.mjs';
/**
 * 多模式语音合成客户端：支持浏览器原生 speechSynthesis / 云端 OpenAI /v1/audio/speech / 本地 voxd。
 * 音频按内容哈希缓存在 data/voice-cache/ 中。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createTtsClient(configStore, { fetchImpl = globalThis.fetch } = {}) {
  const voiceDir = path.join(configStore.dataDir, 'voice-cache');

  function cleanTextForSpeech(text, maxChars = 140) {
    let s = String(text ?? '')
      .replace(/[（(][ \t]*(?:笑|轻笑|点头|摇头|叹气|歪头)[ \t]*[）)]/gu, '')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length > maxChars) {
      const cut = Math.max(s.lastIndexOf('。', maxChars), s.lastIndexOf('！', maxChars), s.lastIndexOf('？', maxChars));
      s = cut >= Math.floor(maxChars * 0.4) ? s.slice(0, cut + 1) : `${s.slice(0, maxChars - 1)}…`;
    }
    return s;
  }

  async function probe() {
    const cfg = configStore.load();
    const tts = cfg.tts || {};
    const mode = String(tts.mode || 'voxd').trim();
    if (mode === 'browser') {
      return { ok: true, mode: 'browser', clientSide: true, detail: '浏览器原生 speechSynthesis（已就绪）' };
    }
    const base = String(tts.baseUrl || (mode === 'openai-speech' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8765')).replace(/\/+$/, '');
    if (mode === 'openai-speech') {
      const apiKey = configStore.getSecret?.('tts:apiKey', tts.apiKeyEnv || '') || '';
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base);
      return { ok: Boolean(base && (apiKey || isLocal)), mode: 'openai-speech', baseUrl: base, model: tts.model || 'tts-1', voice: tts.voice || 'alloy', hasKey: Boolean(apiKey) };
    }
    try {
      const res = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      return { ok: res.ok, mode: 'voxd', status: res.status, baseUrl: base };
    } catch {
      try {
        const res2 = await fetchImpl(`${base}/v1/characters`, { signal: AbortSignal.timeout(2000) });
        return { ok: res2.ok, mode: 'voxd', status: res2.status, baseUrl: base };
      } catch (err) {
        return { ok: false, mode: 'voxd', baseUrl: base, error: String(err?.message || err).slice(0, 100) };
      }
    }
  }

  const inFlight = new Map();
  const legacyVoxd = new Set();
  async function synthesize(text, { signal: parentSignal, emotion = '', rate = '', pitch = '' } = {}) {
    const cfg = configStore.load();
    const tts = cfg.tts || {};
    const mode = String(tts.mode || 'voxd').trim();
    const spoken = cleanTextForSpeech(text, tts.maxChars || 140);
    if (!spoken) throw new Error('没有可合成语音的文字');
    if (mode === 'browser') {
      return { ok: true, mode: 'browser', clientSide: true, audioUrl: '', text: spoken };
    }
    fs.mkdirSync(voiceDir, { recursive: true });
    const emo = String(emotion || '').trim().slice(0, 24);
    const r = String(rate || '').trim().slice(0, 12);
    const p = String(pitch || '').trim().slice(0, 12);

    if (mode === 'openai-speech') {
      const base = String(tts.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const model = String(tts.model || 'tts-1').trim();
      const voice = String(tts.voice || 'alloy').trim();
      const apiKey = configStore.getSecret?.('tts:apiKey', tts.apiKeyEnv || '') || '';
      const key = crypto.createHash('sha1').update(`openai-speech-v2|${base}|${model}|${voice}|${emo}|${r}|${p}|${spoken}`).digest('hex');
      for (const ext of ['.mp3', '.wav']) {
        const f = path.join(voiceDir, `${key}${ext}`);
        if (fs.existsSync(f) && fs.statSync(f).size > 44) {
          return { ok: true, mode, key, audioUrl: `/api/tts/audio/${key}`, cached: true, text: spoken, mimeType: ext === '.wav' ? 'audio/wav' : 'audio/mpeg' };
        }
      }
      if (!parentSignal && inFlight.has(key)) return inFlight.get(key);
      const task = (async () => {
        const out = await callSpeechAdapter({
          baseURL: base,
          apiKey,
          model,
          voice,
          input: spoken,
          format: 'mp3',
          emotion: emo,
          rate: r,
          pitch: p,
          timeoutMs: Number(tts.timeoutMs) || 45000,
          signal: parentSignal, fetchImpl,
        });
        if (!out.buf?.length || out.buf.length <= 44) throw new Error('云端 TTS 返回了空音频');
        fs.writeFileSync(path.join(voiceDir, `${key}${out.ext}`), out.buf);
        return { ok: true, mode, key, audioUrl: `/api/tts/audio/${key}`, cached: false, text: spoken, mimeType: out.contentType };
      })();
      if (!parentSignal) inFlight.set(key, task);
      try { return await task; } finally { if (inFlight.get(key) === task) inFlight.delete(key); }
    }

    const base = String(tts.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
    const key = crypto.createHash('sha1').update(JSON.stringify(['voxd', base, tts.character, tts.prosodyEnabled !== false, emo, r, p, spoken])).digest('hex');
    const wavFile = path.join(voiceDir, `${key}.wav`);
    if (fs.existsSync(wavFile) && fs.statSync(wavFile).size > 44) {
      return { ok: true, mode: 'voxd', key, audioUrl: `/api/tts/audio/${key}`, cached: true, text: spoken };
    }

    if (!parentSignal && inFlight.has(key)) return inFlight.get(key);
    const task = (async () => {
      const body = { text: spoken, format: 'wav', sr: 24000, cache: true };
      if (tts.character) body.character = String(tts.character);

      const timeout = AbortSignal.timeout(Number(tts.timeoutMs) || 45000);
      const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
      const request = payload => fetchImpl(`${base}/v1/speak/file`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal,
      });
      const prosody = { ...(emo && { emotion: emo }), ...(r && { rate: r }), ...(p && { pitch: p }) };
      const probe = (emo || r || p) && tts.prosodyEnabled !== false && !legacyVoxd.has(base);
      let res = await request(probe ? { ...body, ...prosody } : body);
      if (probe && [400, 422].includes(res.status)) {
        await res.body?.cancel?.();
        res = await request(body);
        if (res.ok) legacyVoxd.add(base);
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`本地 TTS 返回 ${res.status}：${detail.slice(0, 160)}`);
      }
      const buf = await readResponseBytesLimited(res, 16 * 1024 * 1024);
      if (buf.length <= 44) throw new Error('本地 TTS 返回了空音频');
      fs.writeFileSync(wavFile, buf);
      return { ok: true, mode: 'voxd', key, audioUrl: `/api/tts/audio/${key}`, cached: false, text: spoken };
    })();
    if (!parentSignal) inFlight.set(key, task);
    try { return await task; } finally { if (inFlight.get(key) === task) inFlight.delete(key); }
  }

  function readAudioWithMime(key) {
    const safe = String(key ?? '').replace(/[^a-f0-9]/gi, '');
    if (!safe || safe !== String(key ?? '')) return null;
    for (const [ext, mimeType] of [['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav']]) {
      const file = path.join(voiceDir, `${safe}${ext}`);
      if (fs.existsSync(file)) return { bytes: fs.readFileSync(file), mimeType };
    }
    return null;
  }

  function readAudio(key) {
    return readAudioWithMime(key)?.bytes || null;
  }

  return { probe, synthesize, readAudio, readAudioWithMime };
}
