/**
 * 小鲸独立舱 · 人工协助验证中心（Human Verification Center，零外部依赖）。
 *
 * 严格边界：
 *   1. 绝不自动解题、点击或绕过任何验证码 / 登录墙；
 *   2. 仅负责汇总待人工处理的页面（兼容 F:\鱼\autonomous\interest-state.json 与独立舱 Ego 门禁记录），
 *      一键弹出加载小鲸专属域名 profile（browser-profiles/<host>）的可见浏览器窗口，由老爹亲自操作；
 *   3. 老爹确认完成后写入 `ready_to_retry` 允许重读，或一键跳过不再提醒。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { assertSafePublicUrl, findEgoBrowser } from './web-explore.mjs';

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const ACTIONABLE_CODES = new Set(['captcha', 'login_required']);
const ACTIVE_STATUSES = new Set(['pending', 'reported', 'retry_failed']);

function readJsonSafe(file, fallback) {
  try {
    if (!file || !fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function detectDesktopBrowser() {
  return BROWSER_CANDIDATES.find((p) => fs.existsSync(p)) || '';
}

export function resolveProfileDirForUrl(autonomousDir, rawUrl) {
  const u = new URL(String(rawUrl));
  const safeHost = u.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '_');
  const base = autonomousDir || path.resolve('data');
  return { host: u.hostname.toLowerCase(), profileDir: path.join(base, 'browser-profiles', safeHost) };
}

function looksStillBlocked(page) {
  const txt = String(page?.text || '').trim();
  if (!page?.ok || txt.length < 120) return true;
  if (txt.length < 500 && /(安全验证|人机验证|请完成验证|登录后查看更多|captcha|verify you are human)/i.test(txt)) return true;
  return false;
}

export function createHumanVerifyService({
  configStore,
  traceHub = null,
  webExplorer = null,
  memoryEngine = null,
  exploreCache = null,
  spawnImpl = spawn,
  lookupImpl = undefined,
  findEgoBrowserImpl = null,
}) {
  const studioQueueFile = path.join(configStore.dataDir, 'human-verify-queue.json');
  const overridesFile = path.join(configStore.dataDir, 'human-verify-overrides.json');

  function readOverrides() {
    const obj = readJsonSafe(overridesFile, {});
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  }

  function writeOverride(id, patch) {
    const all = readOverrides();
    all[String(id)] = { ...(all[String(id)] || {}), ...patch };
    atomicWriteFile(overridesFile, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  }

  function getDaemonStatePath() {
    const cfg = configStore.load();
    const autoDir = cfg.paths?.autonomousDir || '';
    return autoDir ? path.join(autoDir, 'interest-state.json') : '';
  }

  function getAutonomousDir() {
    const cfg = configStore.load();
    return cfg.paths?.autonomousDir || configStore.dataDir;
  }

  function readStudioQueue() {
    const arr = readJsonSafe(studioQueueFile, []);
    return Array.isArray(arr) ? arr : [];
  }

  function writeStudioQueue(list) {
    atomicWriteFile(studioQueueFile, `${JSON.stringify(list.slice(0, 80), null, 2)}\n`, { mode: 0o600 });
  }

  function recordStudioNeedHuman({ url, title = '', reason = '', reasonCode = 'captcha' } = {}) {
    const cleanUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) return null;
    let host = '';
    try { host = new URL(cleanUrl).hostname.toLowerCase(); } catch { return null; }
    const queue = readStudioQueue();
    const now = new Date().toISOString();
    const existing = queue.find((x) => x.url === cleanUrl && ACTIVE_STATUSES.has(x.status));
    if (existing) {
      existing.lastSeenAt = now;
      existing.reason = reason || existing.reason;
      writeStudioQueue(queue);
      return existing;
    }
    const item = {
      id: `st-${crypto.createHash('sha1').update(`${cleanUrl}:${now}`).digest('hex').slice(0, 10)}`,
      source: 'studio',
      url: cleanUrl,
      domain: host,
      title: String(title || host).slice(0, 120),
      reasonCode: ACTIONABLE_CODES.has(reasonCode) ? reasonCode : 'captcha',
      reason: String(reason || '页面要求人工完成验证码或登录').slice(0, 200),
      status: 'pending',
      createdAt: now,
      lastSeenAt: now,
    };
    queue.unshift(item);
    writeStudioQueue(queue);
    traceHub?.record({ channel: 'system', stage: 'info', level: 'warn', summary: `新增待老爹协助验证：${item.title} (${host})` });
    return item;
  }

  function listRequests({ includeBlocked = false, includeCompleted = false } = {}) {
    const out = [];
    const autoDir = getAutonomousDir();

    // 1) 独立舱自身队列
    for (const item of readStudioQueue()) {
      const active = ACTIVE_STATUSES.has(item.status);
      if (!includeCompleted && !active && item.status !== 'ready_to_retry') continue;
      out.push({
        ...item,
        source: 'studio',
        profileDir: resolveProfileDirForUrl(autoDir, item.url).profileDir,
      });
    }

    // 2) 兼容旧版守护进程 interest-state.json 的待验证记录（叠加本地状态覆盖，防止低权限写旧目录失败）
    const overrides = readOverrides();
    const statePath = getDaemonStatePath();
    const st = readJsonSafe(statePath, null);
    if (st && Array.isArray(st.verificationRequests)) {
      for (const r of st.verificationRequests) {
        const actionable = ACTIONABLE_CODES.has(r.reasonCode);
        if (!includeBlocked && !actionable) continue;
        const effStatus = String(overrides[String(r.id)]?.status || r.status || 'pending');
        const active = ACTIVE_STATUSES.has(effStatus);
        if (!includeCompleted && !active && effStatus !== 'ready_to_retry') continue;
        let profileDir = '';
        try { profileDir = resolveProfileDirForUrl(autoDir, r.url).profileDir; } catch {}
        out.push({
          id: String(r.id),
          candidateId: String(r.candidateId || ''),
          source: 'daemon',
          url: String(r.url || ''),
          domain: String(r.domain || ''),
          title: String(r.title || r.domain || r.url),
          reasonCode: String(r.reasonCode || 'captcha'),
          reason: String(r.reason || ''),
          status: effStatus,
          lastSeenAt: overrides[String(r.id)]?.updatedAt || r.lastSeenAt || r.createdAt || '',
          profileDir,
        });
      }
    }

    const pendingCount = out.filter((x) => ACTIVE_STATUSES.has(x.status) && ACTIONABLE_CODES.has(x.reasonCode)).length;
    const egoBin = findEgoBrowser();
    return {
      ok: true,
      browserPath: egoBin || detectDesktopBrowser(),
      browserMode: egoBin ? 'ego' : 'desktop',
      pendingCount,
      items: out,
    };
  }

  function findEgoApp() {
    if (process.platform !== 'win32') return '';
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Citro Labs', 'ego lite', 'Application', 'ego.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Citro Labs', 'ego lite', 'Application', 'ego.exe'),
    ];
    return candidates.find((p) => fs.existsSync(p)) || '';
  }

  function psQuote(s) {
    return `'${String(s || '').replace(/'/g, "''")}'`;
  }

  function runHiddenPowerShell(psScript, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { p.kill(); } catch {}
        reject(new Error('唤起桌面浏览器超时'));
      }, timeoutMs);
      p.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
      p.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
      p.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      p.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) return resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        reject(new Error((stderr || stdout || `exit ${code}`).trim().slice(0, 180)));
      });
    });
  }

  function launchViaShellExecute(exePath, args = [], raiseProcessName = '', { requireVisibleWindow = false } = {}) {
    const argExpr = args.length ? `-ArgumentList @(${args.map(psQuote).join(',')})` : '';
    const procName = String(raiseProcessName || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const ps = [
      `$ErrorActionPreference='Stop'`,
      `Start-Process -FilePath ${psQuote(exePath)} ${argExpr}`,
      procName ? `
$h = [IntPtr]::Zero
for ($i = 0; $i -lt 8; $i++) {
  Start-Sleep -Milliseconds 180
  $p = Get-Process -Name ${psQuote(procName)} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { $h = $p.MainWindowHandle; break }
}
if ($h -ne [IntPtr]::Zero) {
  Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);' -Name XjWin -Namespace Win32 -ErrorAction SilentlyContinue
  [void][Win32.XjWin]::ShowWindow($h, 9)
  [void][Win32.XjWin]::SetForegroundWindow($h)
} elseif (${requireVisibleWindow ? '$true' : '$false'}) {
  throw '未检测到可见浏览器主窗口（进程可能仅在后台驻留）'
}` : '',
    ].filter(Boolean).join('\n');
    return runHiddenPowerShell(ps, 9000);
  }

  function bringEgoWindowToFront(fallbackUrl = '') {
    if (process.platform !== 'win32') return;
    const egoApp = findEgoApp();
    const ps = [
      `$ErrorActionPreference='SilentlyContinue'`,
      `$ok=$false; try { $ok=(New-Object -ComObject WScript.Shell).AppActivate('Ego') } catch {}`,
      egoApp ? `if(-not $ok){ Start-Process -FilePath ${psQuote(egoApp)} ${fallbackUrl ? `-ArgumentList ${psQuote(fallbackUrl)}` : ''} }` : '',
    ].filter(Boolean).join(';');
    void runHiddenPowerShell(ps, 6000).catch(() => {});
  }

  function openViaEgoBrowser(egoBin, targetUrl, safeHost, timeoutMs = 12000) {
    const marker = '__XJ_EGO_VERIFY__';
    const spaceName = `verify-${safeHost}-${Date.now().toString(36)}`;
    const script = [
      `const task = await taskSpace(${JSON.stringify(spaceName)});`,
      `const page = task.page("p1");`,
      `await Promise.race([page.goto(${JSON.stringify(targetUrl)}).catch(() => {}), new Promise((r) => setTimeout(r, 2200))]);`,
      `try { await page.cdp("Page.bringToFront"); } catch {}`,
      `await task.handOff();`,
      `console.log(${JSON.stringify(marker)} + JSON.stringify({ spaceId: task.spaceId }));`,
    ].join('\n');
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawnImpl(egoBin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        const diag = `${stderr}\n${stdout}`.trim().slice(0, 220);
        reject(new Error(`ego-browser 打开验证窗口超时${diag ? `：${diag}` : ''}`));
      }, timeoutMs);
      child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`启动 ego-browser 失败：${err.message}`));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const combined = `${stdout}\n${stderr}`;
        const idx = combined.lastIndexOf(marker);
        if (idx >= 0) {
          const line = combined.slice(idx + marker.length).split(/\r?\n/)[0];
          try {
            const parsed = JSON.parse(line);
            return resolve({ spaceId: parsed.spaceId, spaceName });
          } catch {}
        }
        reject(new Error(`ego-browser 打开失败 (${code})：${(stderr || stdout).trim().slice(0, 180)}`));
      });
      try {
        child.stdin?.write(`${script}\n`, 'utf8');
        child.stdin?.end();
      } catch {}
    });
  }

  async function openVerifyWindow({ id = '', source = '', url = '', shared = false } = {}) {
    let targetUrl = String(url || '').trim();
    let itemTitle = '';
    if (!targetUrl && id) {
      const found = listRequests({ includeBlocked: true, includeCompleted: true }).items
        .find((x) => x.id === String(id) && (!source || x.source === source));
      if (!found) throw new Error(`未找到待验证条目：${id}`);
      targetUrl = found.url;
      itemTitle = found.title;
    }
    if (!targetUrl && shared) targetUrl = 'https://accounts.google.com/';
    if (!targetUrl) throw new Error('缺少需要打开的验证网址');
    await assertSafePublicUrl(targetUrl, { lookupImpl });

    const { host, profileDir: preferredProfile } = resolveProfileDirForUrl(getAutonomousDir(), targetUrl);
    const safeHost = host.replace(/[^a-z0-9.-]/g, '_');

    const egoBin = typeof findEgoBrowserImpl === 'function'
      ? findEgoBrowserImpl()
      : (spawnImpl === spawn ? findEgoBrowser() : '');
    if (egoBin) {
      let egoInfo;
      try {
        egoInfo = await openViaEgoBrowser(egoBin, targetUrl, shared ? 'xiaojing-shared' : safeHost, 6000);
      } catch (err) {
        traceHub?.record({ channel: 'system', stage: 'warn', level: 'warn', summary: `Ego 打开失败，回退桌面浏览器：${err.message}`, meta: { url: targetUrl, browser: egoBin } });
      }
      if (!egoInfo && spawnImpl === spawn && process.platform === 'win32') {
        const egoApp = findEgoApp();
        if (egoApp) {
          try { await launchViaShellExecute(egoApp, ['--new-window', targetUrl], 'ego', { requireVisibleWindow: true }); egoInfo = { spaceId: 'desktop-shell' }; }
          catch (err) { traceHub?.record({ channel: 'system', stage: 'warn', level: 'warn', summary: `Ego 桌面端未弹出可见窗口，自动回退 Chrome/Edge：${err.message}`, meta: { url: targetUrl, browser: egoApp } }); }
        }
      }
      if (egoInfo) {
        if (egoInfo.spaceId !== 'desktop-shell' && spawnImpl === spawn) bringEgoWindowToFront(targetUrl);
        traceHub?.record({
          channel: 'system',
          stage: 'info',
          summary: `已通过 Ego 专属浏览器弹出可见标签页：${itemTitle || host}（spaceId=${egoInfo.spaceId}）`,
          meta: { url: targetUrl, browser: egoBin, engine: 'ego', spaceId: egoInfo.spaceId, shared: Boolean(shared) },
        });
        return { ok: true, url: targetUrl, host, browser: egoBin, engine: 'ego', spaceId: egoInfo.spaceId, shared: Boolean(shared) };
      }
    }

    const browser = detectDesktopBrowser();
    if (!browser) throw new Error('本机未检测到 ego-browser、Chrome 或 Edge 浏览器');
    const candidates = shared
      ? [
        path.join(configStore.dataDir, 'browser-profiles', 'xiaojing-shared'),
        path.join(os.homedir(), 'AppData', 'LocalLow', 'XiaoJingStudio', 'browser-profiles', 'xiaojing-shared'),
      ]
      : [
        preferredProfile,
        path.join(configStore.dataDir, 'browser-profiles', safeHost),
        path.join(os.homedir(), 'AppData', 'LocalLow', 'XiaoJingStudio', 'browser-profiles', safeHost),
      ];
    let profileDir = '';
    let lastMkErr = null;
    for (const dir of candidates) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        profileDir = dir;
        break;
      } catch (err) {
        lastMkErr = err;
      }
    }
    if (!profileDir) throw new Error(`无法创建浏览器档案目录：${lastMkErr?.message || '权限不足'}`);

    const args = [
      `--user-data-dir=${profileDir}`,
      '--new-window',
      '--no-first-run',
      '--no-default-browser-check',
      targetUrl,
    ];
    if (spawnImpl === spawn && process.platform === 'win32') {
      await launchViaShellExecute(browser, args, path.basename(browser, path.extname(browser)));
    } else {
      const child = spawnImpl(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child?.unref?.();
    }

    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: `已为老爹弹出${shared ? '小鲸常驻共享' : '可见验证'}浏览器窗口：${itemTitle || host}（profile: ${shared ? 'xiaojing-shared' : host}）`,
      meta: { url: targetUrl, profileDir, shared: Boolean(shared) },
    });
    return { ok: true, url: targetUrl, host, profileDir, browser, shared: Boolean(shared) };
  }

  function updateRequestStatus({ id, source = '', action = 'resolve', userAction = 'verification' } = {}) {
    if (!id) throw new Error('缺少验证条目 id');
    const now = new Date().toISOString();

    if (source === 'studio' || String(id).startsWith('st-')) {
      const queue = readStudioQueue();
      const item = queue.find((x) => x.id === String(id));
      if (!item) throw new Error(`未找到独立舱验证条目：${id}`);
      item.status = action === 'dismiss' ? 'dismissed' : 'ready_to_retry';
      item.userAction = userAction;
      item.lastSeenAt = now;
      writeStudioQueue(queue);
      traceHub?.record({ channel: 'system', stage: 'info', summary: `验证条目「${item.title}」已标记为 ${item.status}` });
      return { ok: true, item };
    }

    const statePath = getDaemonStatePath();
    const st = readJsonSafe(statePath, null);
    if (!st || !Array.isArray(st.verificationRequests)) throw new Error('未找到守护进程 interest-state.json');
    const req = st.verificationRequests.find((x) => String(x.id) === String(id));
    if (!req) throw new Error(`未找到验证条目：${id}`);
    const cand = Array.isArray(st.candidates) ? st.candidates.find((c) => String(c.id) === String(req.candidateId)) : null;

    if (action === 'dismiss') {
      req.status = 'dismissed';
      req.resolvedAt = now;
      req.lastSeenAt = now;
      if (cand) cand.status = 'ignored';
    } else {
      req.status = 'ready_to_retry';
      req.reportedAt = req.reportedAt || now;
      req.userAction = String(userAction || 'verification').slice(0, 80);
      req.resolvedAt = null;
      req.lastSeenAt = now;
      if (cand) {
        cand.status = 'discovered';
        cand.retryAfterAt = null;
        cand.manualRetryAvailable = true;
        cand.authRetryGranted = true;
        cand.verificationRequired = true;
        cand.verificationRequestId = req.id;
      }
      if (Array.isArray(st.events)) {
        st.events.push({ at: now, kind: 'verification_resolved_by_user', candidateId: cand?.id || req.candidateId, requestId: req.id, userAction: req.userAction });
        st.events = st.events.slice(-Number(st.guardrails?.maxEvents || 500));
      }
    }
    st.updatedAt = now;
    let syncedToDaemon = true;
    try {
      atomicWriteFile(statePath, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o644 });
    } catch {
      syncedToDaemon = false;
    }
    writeOverride(req.id, { status: req.status, userAction: req.userAction || '', updatedAt: now });
    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: `已更新验证条目「${req.title || req.domain}」为 ${req.status}${syncedToDaemon ? '' : '（已记入独立舱本地状态）'}`,
    });
    return { ok: true, request: req, syncedToDaemon };
  }

  function markCompletedAfterRead(id, source, { userAction = 'verification', pageTitle = '', mode = '' } = {}) {
    const now = new Date().toISOString();
    if (source === 'studio' || String(id).startsWith('st-')) {
      const queue = readStudioQueue();
      const item = queue.find((x) => x.id === String(id));
      if (item) {
        item.status = 'completed';
        item.completedAt = now;
        item.lastSeenAt = now;
        writeStudioQueue(queue);
      }
      return;
    }
    writeOverride(id, { status: 'completed', userAction, updatedAt: now, completedAt: now, pageTitle });
    const statePath = getDaemonStatePath();
    const st = readJsonSafe(statePath, null);
    if (st && Array.isArray(st.verificationRequests)) {
      const req = st.verificationRequests.find((x) => String(x.id) === String(id));
      if (req) {
        req.status = 'completed';
        req.resolvedAt = now;
        req.lastSeenAt = now;
        const cand = Array.isArray(st.candidates) ? st.candidates.find((c) => String(c.id) === String(req.candidateId)) : null;
        if (cand) {
          cand.status = 'read';
          cand.readAt = now;
          cand.retryAfterAt = null;
          if (mode) cand.lastMode = mode;
        }
        st.updatedAt = now;
        try { atomicWriteFile(statePath, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o644 }); } catch {}
      }
    }
  }

  async function resolveAndRead({ id, source = '', userAction = 'verification', retryItem, guard } = {}) {
    const base = retryItem ? { ok: true, item: retryItem } : updateRequestStatus({ id, source, action: 'resolve', userAction });
    const target = base.item || base.request;
    const effSource = source || (target?.source === 'studio' || String(id).startsWith('st-') ? 'studio' : 'daemon');
    if (!target?.url || !webExplorer?.readPage) {
      return { ...base, immediateRead: { ok: false, reason: '未配置实时网页阅读器，已排队重读' } };
    }
    let page = null;
    async function read(options) {
      guard?.assertTarget(target);
      try {
        const response = await webExplorer.readPage({ url: target.url, maxChars: 6000, ...options,
          ...(guard && { assertTarget: guard.assertTarget }) });
        guard?.assertTarget(target);
        return guard ? guard.filterResult(response) : response;
      } catch (err) {
        if (err.code === 'EXPLORATION_STOPPED') throw err;
        return null;
      }
    }
    const hasEgo = Boolean(typeof findEgoBrowserImpl === 'function' ? findEgoBrowserImpl() : findEgoBrowser());
    if (hasEgo) page = await read({ engine: 'ego', renderJs: true, allowAuthenticated: true });
    if (looksStillBlocked(page)) {
      const autoPage = await read({ engine: 'auto', renderJs: true, allowAuthenticated: true });
      if (!looksStillBlocked(autoPage)) page = autoPage;
    }
    if (looksStillBlocked(page)) {
      const directPage = await read({ renderJs: false });
      if (!looksStillBlocked(directPage)) page = directPage;
    }
    guard?.assertTarget(target);
    guard?.assertTarget(page);
    const title = String(page?.title || target.title || target.domain || '').trim();
    if (!looksStillBlocked(page)) {
      exploreCache?.spillAndSummarize?.({
        title, url: target.url, source: `verified:${page.mode || 'web'}`, rawText: page.text, links: page.links || [],
      });
      memoryEngine?.addMemory?.({
        title: `老爹帮我验证并读完：${title.slice(0, 60)}`,
        text: `老爹帮我完成了验证/登录，我立刻读完了《${title}》(${target.url})。\n正文要点：${page.text.slice(0, 650)}`,
        quote: page.text.slice(0, 180),
        evidence: target.url,
        visibility: 'private',
        platform: 'cross',
        scopeKey: 'pet',
        sourceKind: 'human_verify',
        importance: 82,
        tags: ['human_verify', '老爹验证', target.domain].filter(Boolean),
      });
      markCompletedAfterRead(id, effSource, { userAction, pageTitle: title, mode: page.mode });
      traceHub?.record({ channel: 'system', stage: 'info', summary: `验证后已立刻读完并写入记忆：《${title.slice(0, 36)}》(${page.mode})` });
      return { ...base, immediateRead: { ok: true, mode: page.mode, title, chars: page.text.length, status: 'completed' } };
    }
    memoryEngine?.addMemory?.({
      title: `老爹帮我点过验证：${(target.title || target.domain).slice(0, 60)}`,
      text: `老爹反馈已完成《${target.title || target.url}》的验证(${target.url})，但刚才重抓仍被挡，已标为 ready_to_retry 等专属窗口登录态生效再读。`,
      evidence: target.url,
      visibility: 'private',
      platform: 'cross',
      scopeKey: 'pet',
      sourceKind: 'human_verify',
      importance: 68,
      tags: ['human_verify', target.domain].filter(Boolean),
    });
    return { ...base, immediateRead: { ok: false, reason: page?.error || '页面仍提示需要登录或验证码，已记入共享记忆并标为待重读', chars: page?.text?.length || 0 } };
  }

  function buildBrowseAndVerifyDigest({ maxChars = 480 } = {}) {
    const autoDir = getAutonomousDir();
    const lines = [];
    try {
      const files = fs.readdirSync(autoDir).filter((f) => /^DAILY-BROWSE-\d{4}-\d{2}-\d{2}\.md$/i.test(f)).sort().reverse();
      if (files[0]) {
        const date = files[0].slice('DAILY-BROWSE-'.length, -3);
        const md = fs.readFileSync(path.join(autoDir, files[0]), 'utf8');
        const readSec = md.split(/^##\s+看完的内容/m)[1]?.split(/^##\s+/m)[0] || '';
        const readTitles = [...readSec.matchAll(/^\d+\.\s+\[(.+?)\]\(https?:\/\/(?:[^\s()]|\([^()\s]*\))+\)/gm)].map((m) => m[1].trim()).slice(0, 4);
        if (readTitles.length) lines.push(`- ${date} 夜班已读完：${readTitles.join('；')}`);
      }
    } catch {}
    const { items } = listRequests({ includeBlocked: false, includeCompleted: true });
    const done = items.filter((x) => x.status === 'completed').slice(0, 3).map((x) => `《${x.title}》`);
    const retry = items.filter((x) => x.status === 'ready_to_retry').slice(0, 3).map((x) => `《${x.title}》`);
    const pending = items.filter((x) => ACTIVE_STATUSES.has(x.status)).slice(0, 3).map((x) => `《${x.title}》`);
    if (done.length) lines.push(`- 老爹帮我验证且我已读完：${done.join('、')}`);
    if (retry.length) lines.push(`- 老爹已点完成、待重读：${retry.join('、')}`);
    if (pending.length) lines.push(`- 仍卡验证/登录墙待老爹处理：${pending.join('、')}`);
    if (!lines.length) return '';
    return `【最近夜班上网日报与协助验证记录】\n${lines.join('\n')}`.slice(0, maxChars);
  }

  async function retryPendingReads({ limit = 3, guard } = {}) {
    const cap = Math.max(1, Math.min(10, Number(limit) || 3));
    const retryItems = listRequests({ includeBlocked: true, includeCompleted: false }).items
      .filter((x) => x.status === 'ready_to_retry' && (!guard || guard.snapshot()(x)))
      .slice(0, cap);
    const results = [];
    for (const it of retryItems) {
      try {
        const r = await resolveAndRead({ id: it.id, source: it.source, userAction: it.userAction || 'auto_retry',
          ...(guard && { retryItem: it, guard }) });
        results.push({ id: it.id, title: it.title, url: it.url, ok: Boolean(r?.immediateRead?.ok), mode: r?.immediateRead?.mode || '', reason: r?.immediateRead?.reason || '' });
      } catch (err) {
        if (err.code !== 'EXPLORATION_STOPPED') results.push({ id: it.id, title: it.title, url: it.url, ok: false, reason: err.message });
      }
    }
    const completedCount = results.filter((x) => x.ok).length;
    const remainingCount = listRequests({ includeBlocked: true, includeCompleted: false }).items.filter((x) => x.status === 'ready_to_retry').length;
    if (retryItems.length) {
      traceHub?.record({
        channel: 'system',
        stage: 'info',
        summary: `待重读队列执行完毕：尝试 ${retryItems.length} 条，成功读完 ${completedCount} 条，仍待重读 ${remainingCount} 条`,
        meta: { attempted: retryItems.length, completedCount, remainingCount },
      });
    }
    return { ok: true, attempted: retryItems.length, completedCount, remainingCount, results };
  }

  return {
    listRequests,
    recordStudioNeedHuman,
    openVerifyWindow,
    updateRequestStatus,
    resolveAndRead,
    retryPendingReads,
    buildBrowseAndVerifyDigest,
  };
}
