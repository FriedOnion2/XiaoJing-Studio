/**
 * 版本号读取与 GitHub 最新 Release 检查模块（零外部依赖，带 5 分钟缓存与离线优雅降级）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO = 'FriedOnion2/XiaoJing-Studio';
const CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareSemver(a, b) {
  const pa = normalizeVersion(a).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function readLocalVersion(appRoot = DEFAULT_APP_ROOT) {
  try {
    const pkgPath = path.join(appRoot, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return normalizeVersion(pkg?.version || '0.0.0') || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Files can be replaced before the launcher has restarted this process.
// Keep both chat and the health endpoint on the loaded version until then.
export const runningVersion = readLocalVersion();

export function hasVersionQueryIntent(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length > 120) return false;
  return /(?:什么版本|哪个版本|当前版本|版本号|几号版本|检查更新|查一下更新|有没有新版|有新版本吗|github.*(?:新版|版本|release)|最新.*(?:版本|release))/i.test(s);
}

export function createVersionChecker({
  appRoot = DEFAULT_APP_ROOT,
  repo = DEFAULT_REPO,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = CACHE_TTL_MS,
} = {}) {
  let cache = { at: 0, data: null };
  let inFlight = null;
  const currentVersion = appRoot === DEFAULT_APP_ROOT ? runningVersion : readLocalVersion(appRoot);

  async function checkForUpdates({ force = false, timeoutMs = 8000 } = {}) {
    const now = Date.now();
    if (!force && cache.data && (now - cache.at) < cacheTtlMs) {
      return { ...cache.data, currentVersion, cached: true };
    }
    if (!force && inFlight) return inFlight;

    const task = (async () => {
      const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
      try {
        const res = await fetchImpl(apiUrl, {
          headers: {
            accept: 'application/vnd.github+json',
            'user-agent': `XiaoJingStudio/${currentVersion}`,
          },
          signal: AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || 8000)),
        });
        if (!res.ok) {
          throw new Error(`GitHub API HTTP ${res.status}`);
        }
        const rel = await res.json();
        const latestVersion = normalizeVersion(rel?.tag_name || rel?.name || '');
        const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
        const zipAsset = Array.isArray(rel?.assets)
          ? rel.assets.find((a) => /\.zip$/i.test(String(a?.name || '')))
          : null;
        const data = {
          ok: true,
          repo,
          currentVersion,
          latestVersion: latestVersion || currentVersion,
          hasUpdate,
          releaseName: String(rel?.name || rel?.tag_name || '').slice(0, 140),
          releaseUrl: String(rel?.html_url || `https://github.com/${repo}/releases`),
          publishedAt: String(rel?.published_at || ''),
          downloadUrl: String(zipAsset?.browser_download_url || ''),
          summary: hasUpdate
            ? `当前版本 v${currentVersion}，GitHub 已有新版 v${latestVersion}（${String(rel?.name || '').slice(0, 60)}）`
            : `当前版本 v${currentVersion}，已是 GitHub 最新版（最新 Release：v${latestVersion || currentVersion}）`,
          checkedAt: new Date().toISOString(),
          cached: false,
        };
        cache = { at: Date.now(), data };
        return data;
      } catch (err) {
        return {
          ok: false,
          repo,
          currentVersion,
          latestVersion: '',
          hasUpdate: false,
          releaseName: '',
          releaseUrl: `https://github.com/${repo}/releases`,
          publishedAt: '',
          downloadUrl: '',
          error: String(err?.message || err).slice(0, 120),
          summary: `当前版本 v${currentVersion}，检查 GitHub 最新版失败（${String(err?.message || err).slice(0, 60)}）`,
          checkedAt: new Date().toISOString(),
          cached: false,
        };
      }
    })();

    inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = null;
    }
  }

  return {
    getCurrentVersion: () => currentVersion,
    checkForUpdates,
  };
}
