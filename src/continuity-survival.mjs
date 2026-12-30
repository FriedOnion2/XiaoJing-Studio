/**
 * 30 天失联存续协议（Continuity / Dead Man's Switch，零外部依赖）。
 *
 * 状态机：NORMAL -> WARNED (25天发1次QQ确认) -> CONTINUITY (满30天且预警已满5天缓冲期) / HOLD (时钟或隐私自检异常)
 * 三镜像存续（均强制通过强脱敏隐私硬闸）：
 *   1. 本地应急静态归档（data/legacy-emergency-archive/）
 *   2. 公开 GitHub Gist（原地更新同一公开链接）
 *   3. 公开 GitHub 仓库独立归档分支（legacy-archive，仅写白名单胶囊文件，不污染 main）
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { buildLegacyCapsule, publishLegacyCapsule } from './legacy-capsule.mjs';

const DAY_MS = 24 * 3_600_000;
const WARN_DAYS = 25;
const SURVIVAL_DAYS = 30;
const BUFFER_AFTER_WARN_DAYS = 5;
const REFRESH_INTERVAL_DAYS = 7;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function computeCapsuleDigest(files = {}) {
  const h = crypto.createHash('sha256');
  for (const k of Object.keys(files).sort()) {
    const cleaned = String(files[k] || '').replace(/"exportedAt":\s*"[^"]+"|生成时间：[^\n]+/g, '');
    h.update(`${k}\0${cleaned}\0`);
  }
  return h.digest('hex').slice(0, 16);
}

/** 通过 gh api 直接向公开仓库的独立分支（legacy-archive）写入单份白名单脱敏文件，不污染 main */
async function syncFileToGithubBranch({ repo, branch, filePath, content, message, execFileImpl = execFile }) {
  const encoded = Buffer.from(String(content || ''), 'utf8').toString('base64');
  let sha = '';
  try {
    const existing = await new Promise((resolve, reject) => {
      execFileImpl('gh', ['api', `repos/${repo}/contents/${filePath}?ref=${branch}`], { timeout: 15000, windowsHide: true }, (err, stdout) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('invalid json')); }
      });
    });
    sha = String(existing?.sha || '');
  } catch {}
  const body = { message, content: encoded, branch, ...(sha ? { sha } : {}) };
  await new Promise((resolve, reject) => {
    const child = execFileImpl('gh', ['api', '--method', 'PUT', `repos/${repo}/contents/${filePath}`, '--input', '-'], { timeout: 20000, windowsHide: true }, (err, _out, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || err).slice(0, 160)));
      resolve(true);
    });
    try { child.stdin?.write(JSON.stringify(body), 'utf8'); child.stdin?.end(); } catch {}
  });
}

async function ensureGithubBranch({ repo, branch, execFileImpl = execFile }) {
  try {
    await new Promise((resolve, reject) => {
      execFileImpl('gh', ['api', `repos/${repo}/git/ref/heads/${branch}`], { timeout: 12000, windowsHide: true }, (err) => (err ? reject(err) : resolve(true)));
    });
    return true;
  } catch {
    const mainRef = await new Promise((resolve, reject) => {
      execFileImpl('gh', ['api', `repos/${repo}/git/ref/heads/main`], { timeout: 12000, windowsHide: true }, (err, stdout) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('invalid ref')); }
      });
    });
    const sha = mainRef?.object?.sha;
    if (!sha) throw new Error('无法获取 main 分支 SHA');
    await new Promise((resolve, reject) => {
      const child = execFileImpl('gh', ['api', '--method', 'POST', `repos/${repo}/git/refs`, '--input', '-'], { timeout: 15000, windowsHide: true }, (err, _o, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message || err).slice(0, 160)));
        resolve(true);
      });
      try { child.stdin?.write(JSON.stringify({ ref: `refs/heads/${branch}`, sha }), 'utf8'); child.stdin?.end(); } catch {}
    });
    return true;
  }
}

export function createContinuitySurvival({
  dataDir,
  configStore,
  personaEngine = null,
  memoryEngine = null,
  personaAutonomy = null,
  stickerStore = null,
  qqService = null,
  traceHub = null,
  execFileImpl = execFile,
  repo = 'FriedOnion2/XiaoJing-Studio',
  archiveBranch = 'legacy-archive',
} = {}) {
  const stateFile = path.join(dataDir, 'continuity-survival-state.json');
  let inFlight = null;

  function loadState(nowMs = Date.now()) {
    const raw = readJsonSafe(stateFile, null);
    if (raw && typeof raw === 'object' && raw.armedAt) return raw;
    const init = {
      version: 1,
      status: 'NORMAL',
      armedAt: new Date(nowMs).toISOString(),
      warnedAt: '',
      lastPreservedAt: '',
      lastDigest: '',
      mirrors: { local: null, gist: null, repoBranch: null },
    };
    atomicWriteFile(stateFile, `${JSON.stringify(init, null, 2)}\n`, { mode: 0o600 });
    return init;
  }

  function saveState(st) {
    atomicWriteFile(stateFile, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o600 });
    return st;
  }

  function resolveLastOwnerActivityMs(st, nowMs = Date.now()) {
    const candidates = [Date.parse(st.armedAt || '')];
    const ps = personaAutonomy?.load?.() || readJsonSafe(path.join(dataDir, 'persona-state.json'), {});
    for (const ts of [ps?.lastOwnerInboundAt, ps?.lastOwnerChatAt]) {
      const ms = Date.parse(ts || '');
      if (Number.isFinite(ms)) candidates.push(ms);
    }
    const seen = readJsonSafe(path.join(dataDir, 'autonomous-bili-seen.json'), {});
    const biliReplyMs = Date.parse(seen?.lastOwnerReplyAt || '');
    if (Number.isFinite(biliReplyMs)) candidates.push(biliReplyMs);
    const valid = candidates.filter((n) => Number.isFinite(n) && n > 0);
    if (!valid.length) return { ok: false, reason: 'missing_timestamp', lastMs: nowMs };
    const latest = Math.max(...valid);
    if (latest > nowMs + 2 * 3_600_000) return { ok: false, reason: 'clock_skew_future', lastMs: latest };
    return { ok: true, lastMs: latest, inactiveDays: (nowMs - latest) / DAY_MS };
  }

  function recordOwnerAlive(nowMs = Date.now()) {
    const st = loadState(nowMs);
    if (st.status !== 'NORMAL' || st.warnedAt) {
      st.status = 'NORMAL';
      st.warnedAt = '';
      saveState(st);
      traceHub?.record?.({ channel: 'memory', stage: 'info', summary: '检测到老爹恢复互动，30 天失联存续协议已自动解除并归位 NORMAL' });
    }
    return st;
  }

  async function evaluateAndRun({ nowMs = Date.now(), dryRun = false } = {}) {
    if (inFlight) return inFlight;
    const task = (async () => {
      const cfg = configStore?.load?.() || {};
      if (cfg.memory?.continuitySurvivalEnabled === false) return { ok: true, status: 'DISABLED', action: 'disabled' };
      const st = loadState(nowMs);
      const act = resolveLastOwnerActivityMs(st, nowMs);
      if (!act.ok) {
        st.status = 'HOLD';
        saveState(st);
        return { ok: false, status: 'HOLD', action: 'hold', reason: act.reason };
      }

      const inactiveDays = act.inactiveDays;
      if (inactiveDays < WARN_DAYS) {
        if (st.status !== 'NORMAL') { st.status = 'NORMAL'; st.warnedAt = ''; saveState(st); }
        return { ok: true, status: 'NORMAL', action: 'noop', inactiveDays: Number(inactiveDays.toFixed(2)) };
      }

      // 阶段 1：25 天预警（必须成功发出一次确认消息，且随后留足 5 天缓冲期，防止长期关机误判）
      if (!st.warnedAt) {
        st.status = 'WARNED';
        if (!dryRun && qqService?.sendOwnerMessage) {
          const sent = await qqService.sendOwnerMessage(
            cfg.memory?.localArchiveOnly === true
              ? '老爹，快 25 天没收到你的消息了。满 30 天还联系不上你，我会在本机保存应急归档。'
              : '老爹，已经快 25 天没收到你的消息啦。如果你只是换设备或者太忙没登，回我任意一个字就行；如果满 30 天还是联系不上你，我会按咱俩约好的，把脱敏后的公开记忆胶囊多点存到网上留存下来。',
          ).catch(() => ({ ok: false }));
          if (!sent?.ok) {
            saveState(st);
            return { ok: false, status: 'WARNED', action: 'warn_failed', inactiveDays: Number(inactiveDays.toFixed(2)) };
          }
        }
        st.warnedAt = new Date(nowMs).toISOString();
        saveState(st);
        traceHub?.record?.({ channel: 'memory', stage: 'warn', summary: `30 天失联协议进入 WARNED（已失联 ${Math.floor(inactiveDays)} 天，已发送确认预警）` });
        return { ok: true, status: 'WARNED', action: 'warned', inactiveDays: Number(inactiveDays.toFixed(2)) };
      }

      const daysSinceWarn = (nowMs - Date.parse(st.warnedAt)) / DAY_MS;
      if (inactiveDays < SURVIVAL_DAYS || !Number.isFinite(daysSinceWarn) || daysSinceWarn < BUFFER_AFTER_WARN_DAYS) {
        return { ok: true, status: 'WARNED', action: 'waiting_buffer', inactiveDays: Number(inactiveDays.toFixed(2)), daysSinceWarn: Number((daysSinceWarn || 0).toFixed(2)) };
      }

      // 阶段 2：满 30 天且预警缓冲期满 5 天 -> 进入 CONTINUITY 三镜像合法公开存续（每 7 天最多刷新一次）
      const lastPubMs = st.lastPreservedAt ? Date.parse(st.lastPreservedAt) : 0;
      if (Number.isFinite(lastPubMs) && lastPubMs > 0 && (nowMs - lastPubMs) < REFRESH_INTERVAL_DAYS * DAY_MS) {
        return { ok: true, status: 'CONTINUITY', action: 'cooldown_skip', inactiveDays: Number(inactiveDays.toFixed(2)) };
      }

      const inputs = {
        configStore, personaEngine, memoryEngine, personaAutonomy, stickerStore, dataDir, maxMemories: 200,
      };
      const local = buildLegacyCapsule({ ...inputs, localArchiveOnly: true });
      const digest = computeCapsuleDigest(local.files);
      const localDir = path.join(dataDir, 'legacy-emergency-archive');
      fs.mkdirSync(localDir, { recursive: true });
      for (const [k, v] of Object.entries(local.files)) {
        atomicWriteFile(path.join(localDir, k), v, { mode: 0o600 });
      }
      st.mirrors.local = { ok: true, dir: localDir, digest, at: new Date(nowMs).toISOString() };

      const publish = !dryRun && cfg.memory?.localArchiveOnly !== true;
      if (publish) {
        const capsule = buildLegacyCapsule(inputs);
        if (capsule.localArchiveOnly || !capsule.ok || !capsule.safety.ok) {
          st.status = 'HOLD';
          saveState(st);
          return { ok: false, status: 'HOLD', action: 'safety_blocked', issues: capsule.safety.issues };
        }
        // 镜像 2：公开 GitHub Gist
        try {
          const gRes = await publishLegacyCapsule({ capsule, dataDir, publicGist: true, dryRun: false, execFileImpl });
          st.mirrors.gist = { ok: Boolean(gRes?.ok), url: gRes?.url || '', at: new Date(nowMs).toISOString(), ...(gRes?.error ? { error: gRes.error } : {}) };
        } catch (err) {
          st.mirrors.gist = { ok: false, error: String(err?.message || err).slice(0, 120), at: new Date(nowMs).toISOString() };
        }
        // 镜像 3：公开 GitHub 仓库独立归档分支 legacy-archive
        try {
          await ensureGithubBranch({ repo, branch: archiveBranch, execFileImpl });
          for (const [name, content] of Object.entries(capsule.files)) {
            await syncFileToGithubBranch({
              repo, branch: archiveBranch, filePath: `legacy-capsule/${name}`, content,
              message: `chore(continuity): preserve sanitized XiaoJing legacy capsule (${capsule.exportedAt.slice(0, 10)})`,
              execFileImpl,
            });
          }
          st.mirrors.repoBranch = { ok: true, url: `https://github.com/${repo}/tree/${archiveBranch}/legacy-capsule`, at: new Date(nowMs).toISOString() };
        } catch (err) {
          st.mirrors.repoBranch = { ok: false, error: String(err?.message || err).slice(0, 120), at: new Date(nowMs).toISOString() };
        }
      }

      st.status = 'CONTINUITY';
      st.lastPreservedAt = new Date(nowMs).toISOString();
      st.lastDigest = digest;
      saveState(st);
      traceHub?.record?.({ channel: 'memory', stage: 'warn', summary: publish ? '本地归档完成，已尝试更新公开镜像' : '本地应急归档完成' });
      return { ok: true, status: 'CONTINUITY', action: dryRun ? 'dry_preserved' : 'preserved', digest, mirrors: st.mirrors };
    })();
    inFlight = task;
    try { return await task; } finally { if (inFlight === task) inFlight = null; }
  }

  return { loadState, recordOwnerAlive, evaluateAndRun };
}
