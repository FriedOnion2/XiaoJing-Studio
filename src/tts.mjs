import { readResponseBytesLimited } from './http-utils.mjs';
/**
 * 直连本地 voxd TTS 客户端（127.0.0.1:8765，完全不依赖 DSH）。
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
    const base = String(cfg.tts?.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
    try {
      const res = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      return { ok: res.ok, status: res.status, baseUrl: base };
    } catch {
      try {
        const res2 = await fetchImpl(`${base}/v1/characters`, { signal: AbortSignal.timeout(2000) });
        return { ok: res2.ok, status: res2.status, baseUrl: base };
      } catch (err) {
        return { ok: false, baseUrl: base, error: String(err?.message || err).slice(0, 100) };
      }
    }
  }

  const inFlight = new Map();
  async function synthesize(text) {
    const cfg = configStore.load();
    const tts = cfg.tts || {};
    const spoken = cleanTextForSpeech(text, tts.maxChars || 140);
    if (!spoken) throw new Error('没有可合成语音的文字');
    fs.mkdirSync(voiceDir, { recursive: true });

    const base = String(tts.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
    const key = crypto.createHash('sha1').update(`${base}|${tts.character || ''}|${spoken}`).digest('hex');
    const wavFile = path.join(voiceDir, `${key}.wav`);
    if (fs.existsSync(wavFile) && fs.statSync(wavFile).size > 44) {
      return { ok: true, key, audioUrl: `/api/tts/audio/${key}`, cached: true, text: spoken };
    }

    if (inFlight.has(key)) return inFlight.get(key);
    const task = (async () => {
    const body = { text: spoken, format: 'wav', sr: 24000, cache: true };
    if (tts.character) body.character = String(tts.character);

    const res = await fetchImpl(`${base}/v1/speak/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(tts.timeoutMs) || 45000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`本地 TTS 返回 ${res.status}：${detail.slice(0, 160)}`);
    }
    const buf = await readResponseBytesLimited(res, 16 * 1024 * 1024);
    if (buf.length <= 44) throw new Error('本地 TTS 返回了空音频');
    fs.writeFileSync(wavFile, buf);
    return { ok: true, key, audioUrl: `/api/tts/audio/${key}`, cached: false, text: spoken };
    })();
    inFlight.set(key, task);
    try { return await task; } finally { if (inFlight.get(key) === task) inFlight.delete(key); }
  }

  function readAudio(key) {
    const safe = String(key ?? '').replace(/[^a-f0-9]/gi, '');
    if (!safe || safe !== String(key ?? '')) return null;
    const file = path.join(voiceDir, `${safe}.wav`);
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }

  return { probe, synthesize, readAudio };
}
