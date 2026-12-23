/**
 * 本机 AI 编程 Agent 监工陪跑模块（借鉴 CoPet / agentpet 2026）：
 *   - 零常驻重进程，低频只读扫描本机 Codex / Claude Code / Antigravity / Cursor 活动状态
 *   - 追踪运行时长并在长任务（>= 15s）刚结束时产生 finished 事件，供浮窗/侧边栏气泡与可选提醒使用
 */
import { spawn } from 'node:child_process';

const AGENT_DEFS = [
  { id: 'codex', label: 'Codex', re: /^codex$/i },
  { id: 'claude', label: 'Claude Code', re: /^claude$/i },
  { id: 'agy', label: 'Antigravity CLI', re: /^agy$/i },
  { id: 'cursor', label: 'Cursor', re: /^cursor$/i },
];

export function createAgentWatcher({
  spawnImpl = spawn,
  pollIntervalMs = 15000,
  minFinishDurationMs = 15000,
  onAgentFinished = null,
  traceHub = null,
} = {}) {
  const activeMap = new Map(); // id -> { id, label, startedAt, count, lastSeenAt }
  const recentFinished = [];   // { id, label, startedAt, finishedAt, elapsedSec }
  let timer = null;
  let scanning = false;
  let lastScanAt = 0;

  async function queryWindowsAgentProcs() {
    if (process.platform !== 'win32') return [];
    const ps = 'Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match "^(codex|claude|agy|cursor)$" } | Group-Object ProcessName | ForEach-Object { $_.Name + ":" + $_.Count }';
    try {
      const out = await new Promise((resolve) => {
        let s = '';
        let settled = false;
        let t = null;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          if (t) { clearTimeout(t); t = null; }
          resolve(val);
        };
        const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        if (!child || !child.stdout || typeof child.stdout.on !== 'function') return finish('');
        t = setTimeout(() => { try { child.kill(); } catch {}; finish(s); }, 2500);
        child.stdout.on('data', (c) => { s += c.toString('utf8'); });
        child.on('error', () => finish(''));
        child.on('close', () => finish(s));
      });
      const found = [];
      for (const line of String(out || '').split(/\r?\n/)) {
        const m = /^([A-Za-z0-9_-]+):(\d+)$/.exec(line.trim());
        if (!m) continue;
        const def = AGENT_DEFS.find((d) => d.re.test(m[1]));
        if (def) found.push({ id: def.id, label: def.label, count: Number(m[2]) || 1 });
      }
      return found;
    } catch { return []; }
  }

  function applySnapshot(foundList = [], nowMs = Date.now()) {
    const seenIds = new Set();
    for (const item of foundList) {
      seenIds.add(item.id);
      const prev = activeMap.get(item.id);
      if (prev) {
        prev.count = item.count;
        prev.lastSeenAt = nowMs;
      } else {
        activeMap.set(item.id, { id: item.id, label: item.label, count: item.count, startedAt: nowMs, lastSeenAt: nowMs });
      }
    }
    const newlyFinished = [];
    for (const [id, info] of [...activeMap.entries()]) {
      if (seenIds.has(id)) continue;
      activeMap.delete(id);
      const elapsedMs = Math.max(0, nowMs - info.startedAt);
      if (elapsedMs >= minFinishDurationMs) {
        const ev = {
          id: info.id,
          label: info.label,
          startedAt: new Date(info.startedAt).toISOString(),
          finishedAt: new Date(nowMs).toISOString(),
          elapsedSec: Math.round(elapsedMs / 1000),
        };
        recentFinished.push(ev);
        while (recentFinished.length > 8) recentFinished.shift();
        newlyFinished.push(ev);
        traceHub?.record?.({ channel: 'system', stage: 'info', summary: `监工感知：${ev.label} 刚完成任务（历时 ${ev.elapsedSec}s）` });
        try { onAgentFinished?.(ev); } catch {}
      }
    }
    lastScanAt = nowMs;
    return newlyFinished;
  }

  async function scanOnce() {
    if (scanning) return getStatus();
    scanning = true;
    try {
      const list = await queryWindowsAgentProcs();
      applySnapshot(list, Date.now());
    } finally {
      scanning = false;
    }
    return getStatus();
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { void scanOnce(); }, Math.max(5000, pollIntervalMs));
    timer.unref?.();
    void scanOnce();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function getStatus(nowMs = Date.now()) {
    const active = [...activeMap.values()].map((a) => ({
      id: a.id,
      label: a.label,
      count: a.count,
      startedAt: new Date(a.startedAt).toISOString(),
      elapsedSec: Math.max(0, Math.round((nowMs - a.startedAt) / 1000)),
    }));
    return {
      ok: true,
      active,
      recentFinished: [...recentFinished].reverse().slice(0, 5),
      lastScanAt: lastScanAt ? new Date(lastScanAt).toISOString() : null,
    };
  }

  return { start, stop, scanOnce, applySnapshot, getStatus };
}
