/**
 * QQ 语音消息（OneBot record 段）提取、获取音频与本机 8096 ASR 转写模块（零外部依赖）。
 *
 * 流程：
 *   1. extractRecordRefs：从 OneBot message 数组与 CQ:record 码提取语音 file / url / path；
 *   2. 按需拉起本机 F:\whale-asr (127.0.0.1:8096)，通过 OneBot get_record 或 URL 获取音频；
 *   3. WAV 直传 8096 /v1/audio/transcriptions，其他格式（mp3/amr/ogg 等）经 videoWatcher.transcribeAudioVia8096 用 ffmpeg 转 16kHz WAV 转写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDomesticNoProxy, readResponseBytesLimited } from './web-explore.mjs';

const MAX_VOICE_BYTES = 12 * 1024 * 1024;
const DEFAULT_ASR_URL = 'http://127.0.0.1:8096';

export function extractRecordRefs(event = {}) {
  const out = [];
  const seen = new Set();
  const pushRef = ({ file = '', url = '', filePath = '' } = {}) => {
    const f = String(file || '').trim();
    const u = String(url || '').replace(/&amp;/gi, '&').trim();
    const p = String(filePath || '').trim();
    const key = f || p || u;
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ file: f, url: u, path: p });
  };
  if (Array.isArray(event?.message)) {
    for (const seg of event.message) {
      if (seg?.type !== 'record' || !seg.data) continue;
      pushRef({ file: seg.data.file, url: seg.data.url, filePath: seg.data.path });
    }
  }
  const raw = String(event?.raw_message || '');
  for (const m of raw.matchAll(/\[CQ:record,([^\]]+)\]/gi)) {
    const params = {};
    for (const kv of m[1].split(',')) {
      const idx = kv.indexOf('=');
      if (idx > 0) params[kv.slice(0, idx).trim()] = kv.slice(idx + 1).trim();
    }
    pushRef({ file: params.file, url: params.url, filePath: params.path });
  }
  return out;
}

function isWavBuffer(buf) {
  return Boolean(buf && buf.length > 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE');
}

async function resolveAudioToFile(ref, tmpDir, { callOneBotHttp = null, fetchImpl = globalThis.fetch } = {}) {
  // 1. 本地路径直接可用
  for (const cand of [ref.path, ref.file]) {
    if (cand && !/^https?:\/\//i.test(cand) && !/^base64:\/\//i.test(cand) && fs.existsSync(cand)) {
      return cand;
    }
  }
  // 2. 通过 OneBot get_record 获取转码后的 wav / mp3
  let remoteUrl = ref.url && /^https?:\/\//i.test(ref.url) ? ref.url : '';
  if (callOneBotHttp && ref.file) {
    for (const fmt of ['wav', 'mp3']) {
      try {
        const res = await callOneBotHttp('get_record', { file: ref.file, out_format: fmt });
        const d = (res && typeof res === 'object' && res.data && typeof res.data === 'object') ? res.data : (res || {});
        if (d.file && fs.existsSync(d.file)) return d.file;
        if (d.base64) {
          const buf = Buffer.from(String(d.base64), 'base64');
          if (buf.length > 44 && buf.length <= MAX_VOICE_BYTES) {
            const p = path.join(tmpDir, `qq-voice.${fmt}`);
            fs.writeFileSync(p, buf);
            return p;
          }
        }
        if (d.url && /^https?:\/\//i.test(d.url)) {
          remoteUrl = d.url;
          break;
        }
      } catch {}
    }
  }
  // 3. base64:// 或 HTTP URL 下载
  if (ref.file && ref.file.startsWith('base64://')) {
    const buf = Buffer.from(ref.file.slice('base64://'.length), 'base64');
    if (buf.length > 44 && buf.length <= MAX_VOICE_BYTES) {
      const p = path.join(tmpDir, isWavBuffer(buf) ? 'qq-voice.wav' : 'qq-voice.bin');
      fs.writeFileSync(p, buf);
      return p;
    }
  }
  if (remoteUrl) {
    ensureDomesticNoProxy();
    const r = await fetchImpl(remoteUrl, { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const buf = await readResponseBytesLimited(r, MAX_VOICE_BYTES);
      if (buf.length > 44) {
        const ext = isWavBuffer(buf) ? 'wav' : (/mp3/i.test(remoteUrl) ? 'mp3' : 'amr');
        const p = path.join(tmpDir, `qq-voice.${ext}`);
        fs.writeFileSync(p, buf);
        return p;
      }
    }
  }
  return '';
}

export async function transcribeQqVoiceRefs({
  recordRefs = [],
  callOneBotHttp = null,
  systemAudio = null,
  videoWatcher = null,
  configStore = null,
  fetchImpl = globalThis.fetch,
  traceHub = null,
  correlationId = '',
} = {}) {
  if (!Array.isArray(recordRefs) || !recordRefs.length) return { ok: false, text: '', error: '无语音段' };
  const cfg = configStore?.load?.() || {};
  const asrBase = String(cfg.asr?.baseURL || DEFAULT_ASR_URL).replace(/\/+$/, '');
  if (systemAudio?.ensureLocalAsrRunning) {
    await systemAudio.ensureLocalAsrRunning().catch(() => {});
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-qq-voice-'));
  try {
    const texts = [];
    let emotion = '';
    let emotionLabel = '';
    let event = '';
    let eventLabel = '';
    for (const ref of recordRefs.slice(0, 2)) {
      const audioFile = await resolveAudioToFile(ref, tmpDir, { callOneBotHttp, fetchImpl });
      if (!audioFile || !fs.existsSync(audioFile)) continue;
      let transcribed = '';
      // 若本身已是 WAV，先直接 POST 8096 省一次 ffmpeg 转码
      const rawBuf = fs.readFileSync(audioFile);
      if (isWavBuffer(rawBuf)) {
        try {
          ensureDomesticNoProxy();
          const res = await fetchImpl(`${asrBase}/v1/audio/transcriptions`, {
            method: 'POST',
            headers: { 'content-type': 'audio/wav' },
            body: rawBuf,
            signal: AbortSignal.timeout(45000),
          });
          if (res.ok) {
            const j = await res.json().catch(() => ({}));
            transcribed = String(j?.text || '').replace(/\s+/g, ' ').trim();
            if (!emotion && j?.emotion) emotion = String(j.emotion);
            if (!emotionLabel && j?.emotionLabel) emotionLabel = String(j.emotionLabel);
            if (!event && j?.event) event = String(j.event);
            if (!eventLabel && j?.eventLabel) eventLabel = String(j.eventLabel);
          }
        } catch {}
      }
      // 非 WAV 或直传失败时走 videoWatcher 的 ffmpeg -> 16kHz WAV -> 8096 链路
      if (!transcribed && videoWatcher?.transcribeAudioVia8096) {
        const asr = await videoWatcher.transcribeAudioVia8096(audioFile, { maxSegments: 2, segSec: 60 }).catch(() => null);
        if (asr?.ok && asr.transcript) {
          transcribed = asr.transcript.replace(/\[\d{2}:\d{2}\]\s*/g, '').replace(/\s+/g, ' ').trim();
        }
      }
      if (transcribed) texts.push(transcribed);
    }
    const merged = texts.join(' ').trim();
    if (merged) {
      const toneTag = [emotionLabel && emotion !== 'NEUTRAL' ? `情绪:${emotionLabel}` : '', eventLabel ? `事件:${eventLabel}` : ''].filter(Boolean).join(' · ');
      traceHub?.record?.({ correlationId, channel: 'qq', stage: 'info', summary: `QQ 语音识别成功（${merged.length}字${toneTag ? ` · ${toneTag}` : ''}）：${merged.slice(0, 48)}` });
      return { ok: true, text: merged, emotion, emotionLabel, event, eventLabel };
    }
    return { ok: false, text: '', error: '本机语音模型未能转写出有效文字（请确认 8096 ASR 服务或 ffmpeg 可用）' };
  } catch (err) {
    return { ok: false, text: '', error: String(err?.message || err).slice(0, 120) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
