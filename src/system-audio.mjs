/**
 * 方案 B 2.0：Windows 按进程收听 (Process Loopback) + Silero VAD + 三档本地语音识别引擎桥接
 * - 对接 F:\whale-asr\server.py (127.0.0.1:8096)，按需自动拉起
 * - 引擎：funasr-nano (CPU 0显存主力) / whisper-turbo (4070 GPU 高精 + 空闲自动释放显存) / sensevoice (CPU 极速)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ASR_DIR = 'F:\\whale-asr';
const DEFAULT_ASR_URL = 'http://127.0.0.1:8096';

export function createSystemAudioService({
  configStore = null,
  traceHub = null,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  asrDir = DEFAULT_ASR_DIR,
} = {}) {
  let running = false;
  let pollTimer = null;
  let managedProc = null;
  let lastSeqId = 0;
  const transcriptRing = [];

  const state = {
    active: false,
    ready: false,
    engine: 'funasr-nano',
    targetProcess: '',
    gpuLoaded: false,
    available: {},
    baseUrl: DEFAULT_ASR_URL,
    lastLine: '',
    lastAt: null,
    totalSpoken: 0,
    lastError: '',
  };

  function resolveBaseUrl() {
    const cfg = configStore?.load?.() || {};
    return String(cfg.asr?.baseURL || DEFAULT_ASR_URL).replace(/\/+$/, '');
  }

  async function probeHealth() {
    const baseUrl = resolveBaseUrl();
    state.baseUrl = baseUrl;
    try {
      const res = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return { ok: false, ready: false, status: res.status };
      const j = await res.json();
      state.ready = Boolean(j?.ok && j?.ready);
      state.available = j?.available || {};
      state.gpuLoaded = Boolean(j?.status?.gpuLoaded);
      return { ok: true, ready: state.ready, model: j?.model || state.engine, available: state.available, processLoopback: Boolean(j?.processLoopback), baseUrl };
    } catch (err) {
      state.ready = false;
      return { ok: false, ready: false, error: String(err?.message || err).slice(0, 120), baseUrl };
    }
  }

  async function ensureLocalAsrRunning() {
    const h0 = await probeHealth();
    if (h0.ok && h0.ready) return h0;
    const pyBin = path.join(asrDir, '.venv', 'Scripts', 'python.exe');
    const srvPy = path.join(asrDir, 'server.py');
    if (!fs.existsSync(pyBin) || !fs.existsSync(srvPy)) {
      state.lastError = `未检测到本地语音模型目录：${asrDir}`;
      return { ok: false, ready: false, error: state.lastError };
    }
    if (!managedProc || managedProc.exitCode !== null) {
      managedProc = spawnImpl(pyBin, [srvPy], { cwd: asrDir, stdio: 'ignore', windowsHide: true, detached: false });
      managedProc.unref?.();
    }
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      const h = await probeHealth();
      if (h.ok && h.ready) {
        state.lastError = '';
        traceHub?.record({ channel: 'system', stage: 'info', summary: `本地语音服务已就绪 (${h.baseUrl})` });
        return h;
      }
    }
    state.lastError = '本地语音识别服务启动超时';
    return { ok: false, ready: false, error: state.lastError };
  }

  async function listAudioProcesses() {
    const h = await ensureLocalAsrRunning();
    if (!h.ok) return [];
    try {
      const res = await fetchImpl(`${resolveBaseUrl()}/v1/audio/processes`, { signal: AbortSignal.timeout(4000) });
      const j = await res.json().catch(() => ({}));
      return Array.isArray(j?.processes) ? j.processes : [];
    } catch {
      return [];
    }
  }

  function pushUtterance(text, meta = {}) {
    const clean = String(text || '').trim().slice(0, 180);
    if (clean.length < 2) return;
    const now = Date.now();
    state.totalSpoken += 1;
    state.lastLine = clean;
    state.lastAt = new Date(now).toISOString();
    transcriptRing.push({ text: clean, at: now });
    while (transcriptRing.length > 30 || (transcriptRing.length && (now - transcriptRing[0].at) > 120_000)) {
      transcriptRing.shift();
    }
    traceHub?.record({ channel: 'direct', stage: 'watch_audio', summary: `听到台词：${clean}`, meta });
  }

  async function pollOnce() {
    try {
      const res = await fetchImpl(`${resolveBaseUrl()}/v1/listen/poll?sinceId=${lastSeqId}`, { signal: AbortSignal.timeout(4000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j?.ok) return;
      if (j.status) {
        state.gpuLoaded = Boolean(j.status.gpuLoaded);
        state.lastError = String(j.status.lastError || '');
      }
      const items = Array.isArray(j.items) ? j.items : [];
      for (const it of items) {
        if (Number(it.id) > lastSeqId) lastSeqId = Number(it.id);
        pushUtterance(it.text, { engine: it.engine, elapsedMs: it.elapsedMs });
      }
      if (Number(j.lastId) > lastSeqId) lastSeqId = Number(j.lastId);
    } catch {}
  }

  function schedulePoll() {
    if (!running) return;
    pollTimer = setTimeout(async () => {
      if (!running) return;
      await pollOnce();
      schedulePoll();
    }, 1200);
    pollTimer.unref?.();
  }

  async function start({ engine = 'funasr-nano', targetProcess = '', hotwords = [], gpuIdleSec = 120 } = {}) {
    const h = await ensureLocalAsrRunning();
    if (!h.ok || !h.ready) {
      state.active = false;
      return getStatus();
    }
    state.engine = ['funasr-nano', 'whisper-turbo', 'sensevoice'].includes(engine) ? engine : 'funasr-nano';
    state.targetProcess = String(targetProcess || '').trim();
    const res = await fetchImpl(`${resolveBaseUrl()}/v1/listen/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: state.engine, targetProcess: state.targetProcess, hotwords, gpuIdleSec }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j?.ok) {
      state.lastError = String(j?.error || `HTTP ${res.status}`);
      state.active = false;
      return getStatus();
    }
    lastSeqId = Number(j?.status?.utteranceCount || lastSeqId);
    state.active = true;
    state.lastError = '';
    if (!running) {
      running = true;
      schedulePoll();
    }
    return getStatus();
  }

  function stop() {
    running = false;
    state.active = false;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    void fetchImpl(`${resolveBaseUrl()}/v1/listen/stop`, { method: 'POST', body: '{}' }).catch(() => {});
    return getStatus();
  }

  function shutdown() {
    stop();
    if (managedProc && managedProc.exitCode === null) {
      try { managedProc.kill(); } catch {}
      managedProc = null;
    }
  }

  // 兼容单次采集测试接口
  async function captureAndTranscribeOnce(seconds = 6) {
    try {
      const res = await fetchImpl(`${resolveBaseUrl()}/v1/system-audio/capture-transcribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seconds }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j?.ok && !j.silent && j.text) pushUtterance(j.text, { elapsedMs: j.elapsedMs || 0 });
      return j;
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function getRecentTranscript(windowMs = 45_000, nowMs = Date.now()) {
    const cutoff = nowMs - Math.max(5000, Number(windowMs) || 45_000);
    return transcriptRing.filter((x) => x.at >= cutoff).map((x) => `- ${x.text}`).join('\n');
  }

  function getStatus() {
    return { ...state, recentCount: transcriptRing.length, installed: fs.existsSync(path.join(asrDir, 'server.py')) };
  }

  return {
    probeHealth,
    ensureLocalAsrRunning,
    listAudioProcesses,
    captureAndTranscribeOnce,
    start,
    stop,
    shutdown,
    getRecentTranscript,
    getStatus,
  };
}
