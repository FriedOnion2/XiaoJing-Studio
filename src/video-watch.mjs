/**
 * 真正「看视频」引擎（零第三方 npm 依赖）：
 *   1. 听觉轨：ffmpeg 抽 16kHz 单声道 WAV 分片 → 本机 8096 ASR (whale-asr) 转写带时间戳逐字稿；
 *   2. 视觉轨：ffprobe 测时长 + ffmpeg 抽 9 帧高清关键帧拼成 3x3 分镜联络表 → 视觉模型一次读懂全片画面；
 *   3. B 站 DASH 流直取（支持本地视频文件 + B 站 playurl 低码率流）；
 *   4. MIRIX Resource Memory：将观影笔记与时间戳逐字稿落盘索引，供后续对话按关键词精确回查。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDomesticNoProxy } from './web-explore.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DEFAULT_ASR_URL = 'http://127.0.0.1:8096';

export function findFfmpegBin(tool = 'ffmpeg') {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  const envKey = tool === 'ffprobe' ? 'FFPROBE_BIN' : 'FFMPEG_BIN';
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) return process.env[envKey];
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, exe);
    if (fs.existsSync(p)) return p;
  }
  const wingetBase = path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
  try {
    if (fs.existsSync(wingetBase)) {
      for (const d of fs.readdirSync(wingetBase)) {
        if (!/ffmpeg/i.test(d)) continue;
        const pkgDir = path.join(wingetBase, d);
        for (const sub of fs.readdirSync(pkgDir)) {
          const cand = path.join(pkgDir, sub, 'bin', exe);
          if (fs.existsSync(cand)) return cand;
        }
      }
    }
  } catch {}
  return '';
}

function runBin(bin, args, { timeoutMs = 45000, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      reject(new Error(`${path.basename(bin)} 执行超时`));
    }, timeoutMs);
    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${path.basename(bin)} 退出 (${code}): ${stderr.trim().slice(-240)}`));
      else resolve({ stdout, stderr });
    });
  });
}

export function formatMmSs(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function createVideoWatchService({
  dataDir = '',
  visionEngine = null,
  traceHub = null,
  asrBaseUrl = DEFAULT_ASR_URL,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  ffmpegBin = '',
  ffprobeBin = '',
} = {}) {
  const resourceDir = dataDir ? path.join(dataDir, 'explore-cache', 'videos') : '';
  const indexFile = resourceDir ? path.join(resourceDir, 'index.json') : '';
  const getFfmpeg = () => ffmpegBin || findFfmpegBin('ffmpeg');
  const getFfprobe = () => ffprobeBin || findFfmpegBin('ffprobe');

  function readIndex() {
    try {
      if (!indexFile || !fs.existsSync(indexFile)) return [];
      const arr = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  function saveVideoResource(entry) {
    if (!resourceDir) return null;
    fs.mkdirSync(resourceDir, { recursive: true });
    const id = `vid-${crypto.createHash('sha1').update(`${entry.sourceId || entry.title}|${Date.now()}`).digest('hex').slice(0, 8)}`;
    const record = { id, watchedAt: new Date().toISOString(), ...entry };
    fs.writeFileSync(path.join(resourceDir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    const list = readIndex().filter((x) => !entry.sourceId || x.sourceId !== entry.sourceId);
    list.unshift({
      id,
      watchedAt: record.watchedAt,
      sourceId: entry.sourceId || '',
      title: String(entry.title || '').slice(0, 120),
      author: String(entry.author || '').slice(0, 60),
      durationSec: Number(entry.durationSec || 0),
      visualSummary: String(entry.visualSummary || '').slice(0, 360),
      transcriptExcerpt: String(entry.transcript || '').slice(0, 900),
      file: path.join(resourceDir, `${id}.json`),
    });
    fs.writeFileSync(indexFile, `${JSON.stringify(list.slice(0, 60), null, 2)}\n`, 'utf8');
    return record;
  }

  async function probeDuration(mediaPath) {
    const ffprobe = getFfprobe();
    if (!ffprobe) return 0;
    try {
      const { stdout } = await runBin(ffprobe, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', mediaPath,
      ], { timeoutMs: 10000, spawnImpl });
      return Math.max(0, Math.round(parseFloat(stdout.trim()) || 0));
    } catch { return 0; }
  }

  async function transcribeAudioVia8096(audioPath, { durationSec = 0, maxSegments = 6, segSec = 45 } = {}) {
    const ffmpeg = getFfmpeg();
    if (!ffmpeg || !fs.existsSync(audioPath)) return { ok: false, transcript: '', segments: [] };
    ensureDomesticNoProxy();
    try {
      const h = await fetchImpl(`${asrBaseUrl.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(2000) });
      if (!h.ok) return { ok: false, transcript: '', segments: [] };
    } catch { return { ok: false, transcript: '', segments: [] }; }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-asr-'));
    try {
      const actualDur = await probeDuration(audioPath);
      const effectiveDur = actualDur > 0
        ? (durationSec > 0 ? Math.min(durationSec, actualDur) : actualDur)
        : (durationSec > 0 ? durationSec : 180);
      const total = Math.max(10, effectiveDur);
      const count = Math.max(1, Math.min(maxSegments, Math.ceil(total / segSec)));
      const stride = total > count * segSec ? Math.floor((total - segSec) / Math.max(1, count - 1)) : segSec;
      const segments = [];
      for (let i = 0; i < count; i += 1) {
        const start = i === 0 ? 0 : Math.min(Math.max(0, total - 10), i * stride);
        const wavPath = path.join(tmpDir, `seg-${i}.wav`);
        try {
          await runBin(ffmpeg, [
            '-y', '-ss', String(start), '-t', String(segSec), '-i', audioPath,
            '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
          ], { timeoutMs: 25000, spawnImpl });
          if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 1000) continue;
          const wavBuf = fs.readFileSync(wavPath);
          const res = await fetchImpl(`${asrBaseUrl.replace(/\/+$/, '')}/v1/audio/transcriptions`, {
            method: 'POST',
            headers: { 'content-type': 'audio/wav' },
            body: wavBuf,
            signal: AbortSignal.timeout(35000),
          });
          if (!res.ok) continue;
          const j = await res.json().catch(() => ({}));
          const txt = String(j?.text || '').replace(/\s+/g, ' ').trim();
          if (txt) segments.push({ at: formatMmSs(start), startSec: start, text: txt, engine: j.engine || '8096' });
        } catch {
          // 截断流尾部某段抽帧/转写失败时保留前面已转写成功的段落
          if (segments.length > 0) break;
        }
      }
      const transcript = segments.map((s) => `[${s.at}] ${s.text}`).join('\n');
      return { ok: segments.length > 0, transcript, segments };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  async function buildStoryboardGrid(videoPath, outPngPath, { durationSec = 0 } = {}) {
    const ffmpeg = getFfmpeg();
    if (!ffmpeg || !fs.existsSync(videoPath)) return false;
    const actualDur = await probeDuration(videoPath);
    const effectiveDur = actualDur > 0
      ? (durationSec > 0 ? Math.min(durationSec, actualDur) : actualDur)
      : (durationSec || 60);
    const dur = Math.max(9, effectiveDur);
    const fps = (9 / dur).toFixed(5);
    await runBin(ffmpeg, [
      '-y', '-i', videoPath,
      '-vf', `fps=${fps},scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2,tile=3x3`,
      '-frames:v', '1', outPngPath,
    ], { timeoutMs: 40000, spawnImpl });
    return fs.existsSync(outPngPath) && fs.statSync(outPngPath).size > 2000;
  }

  async function downloadStreamLimited(url, destPath, { headers = {}, maxBytes = 18 * 1024 * 1024 } = {}) {
    ensureDomesticNoProxy();
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(20000) });
    if (!res.ok || !res.body) throw new Error(`拉流失败 HTTP ${res.status}`);
    const out = fs.createWriteStream(destPath);
    let total = 0;
    try {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > maxBytes) break;
        out.write(chunk);
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
    return total > 2048;
  }

  async function watchLocalVideo(videoPath, { title = '', author = '', sourceId = '', channel = 'direct', correlationId = '', skipAsr = false } = {}) {
    const abs = path.resolve(String(videoPath || '').trim());
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('本地视频文件不存在');
    const durationSec = await probeDuration(abs);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-vid-'));
    try {
      const asr = skipAsr ? { ok: false, transcript: '', segments: [] } : await transcribeAudioVia8096(abs, { durationSec });
      const gridPng = path.join(tmpDir, 'grid-3x3.png');
      let visualSummary = '';
      let visionModel = '';
      const hasGrid = await buildStoryboardGrid(abs, gridPng, { durationSec }).catch(() => false);
      if (hasGrid && visionEngine?.describeImages) {
        const vis = await visionEngine.describeImages({
          localFiles: [gridPng],
          prompt: `这是视频《${title || path.basename(abs)}》（时长 ${formatMmSs(durationSec)}）按时间顺序抽取的 3×3 高清分镜图（从左上到右下）。请总结画面主线、关键变化、重要文字/PPT/细节与氛围（220字内，纯文本，不编造）。`,
          channel,
          correlationId,
        });
        if (vis?.ok && vis.description) { visualSummary = vis.description; visionModel = vis.model || ''; }
      }
      const saved = saveVideoResource({
        sourceId: sourceId || abs,
        title: title || path.basename(abs),
        author,
        durationSec,
        visualSummary,
        transcript: asr.transcript,
      });
      traceHub?.record({
        correlationId,
        channel,
        stage: 'recall',
        summary: `深度看视频完成：《${String(title || path.basename(abs)).slice(0, 28)}》（分镜${hasGrid ? '✓' : '×'} · 语音转写${asr.ok ? `${asr.transcript.length}字` : '跳过'}）`,
      });
      return {
        ok: Boolean(hasGrid || asr.ok),
        durationSec,
        transcript: asr.transcript,
        segments: asr.segments,
        visualSummary,
        visionModel,
        resourceId: saved?.id || '',
      };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  async function watchBiliDash({ bvid, cid, title = '', author = '', durationSec = 0, headers = {}, needAudio = true, needVideo = true, channel = 'system', correlationId = '', assertTarget } = {}) {
    assertTarget?.({ title, author });
    if (!bvid || !cid || !getFfmpeg()) return { ok: false, transcript: '', visualSummary: '' };
    ensureDomesticNoProxy();
    const api = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(String(cid))}&qn=32&fnval=16&fourk=0`;
    const res = await fetchImpl(api, { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', ...headers }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ok: false, transcript: '', visualSummary: '' };
    const j = await res.json().catch(() => ({}));
    const dash = j?.data?.dash;
    if (j?.code !== 0 || !dash) return { ok: false, transcript: '', visualSummary: '' };
    const audioUrl = [...(dash.audio || [])].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0]?.baseUrl || dash.audio?.[0]?.base_url || '';
    const videoUrl = [...(dash.video || [])].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0]?.baseUrl || dash.video?.[0]?.base_url || '';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-bili-dash-'));
    try {
      let transcript = '';
      let visualSummary = '';
      let visionModel = '';
      const dlHeaders = { referer: 'https://www.bilibili.com/', ...headers };
      if (needAudio && audioUrl) {
        assertTarget?.({ title, author, url: audioUrl });
        const audioFile = path.join(tmpDir, 'audio.m4s');
        if (await downloadStreamLimited(audioUrl, audioFile, { headers: dlHeaders, maxBytes: 12 * 1024 * 1024 }).catch(() => false)) {
          assertTarget?.({ title, author });
          const asr = await transcribeAudioVia8096(audioFile, { durationSec });
          if (asr.ok) transcript = asr.transcript;
        }
      }
      if (needVideo && videoUrl && visionEngine?.describeImages) {
        assertTarget?.({ title, author, text: transcript, url: videoUrl });
        const videoFile = path.join(tmpDir, 'video.m4s');
        const gridPng = path.join(tmpDir, 'grid-3x3.png');
        if (await downloadStreamLimited(videoUrl, videoFile, { headers: dlHeaders, maxBytes: 18 * 1024 * 1024 }).catch(() => false)) {
          if (await buildStoryboardGrid(videoFile, gridPng, { durationSec }).catch(() => false)) {
            assertTarget?.({ title, author, text: transcript });
            const vis = await visionEngine.describeImages({
              localFiles: [gridPng],
              prompt: `这是 B 站视频《${title}》（UP:${author}，时长 ${formatMmSs(durationSec)}）按时间顺序抽取的 3×3 高清关键帧分镜（左上到右下）。请抓住核心主题、画面重点细节/文字/反差或情绪氛围（220字内，纯文本，看不清绝不编造）。`,
              channel,
              correlationId,
            });
            if (vis?.ok && vis.description) { visualSummary = vis.description; visionModel = vis.model || ''; }
          }
        }
      }
      if (transcript || visualSummary) {
        assertTarget?.({ title, author, text: transcript, visualSummary });
        saveVideoResource({ sourceId: bvid, title, author, durationSec, visualSummary, transcript });
      }
      return { ok: Boolean(transcript || visualSummary), transcript, visualSummary, visionModel };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    hasFfmpeg: () => Boolean(getFfmpeg()),
    watchLocalVideo,
    watchBiliDash,
    transcribeAudioVia8096,
    saveVideoResource,
    listResources: (limit = 20) => readIndex().slice(0, limit),
  };
}
