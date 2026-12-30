/**
 * 按需「看我屏幕」单帧抓取模块（仅在主人显式点击或勾选时触发，绝不后台偷拍）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SENSITIVE_WINDOW_RE = /(?:password|banking|alipay|wechat pay|私钥|助记词|wallet|密钥|1password|bitwarden|keepass|lastpass|keychain|密码|登录|sign\s*in|log\s*in|支付宝|微信支付|网银|银行|收银台|付款|无痕|inprivate|incognito|秘钥|api\s*key)/i;

export function isSensitiveWindowTitle(title = '') {
  return SENSITIVE_WINDOW_RE.test(String(title || '').trim());
}

export function computeFrameDiff(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs((Number(a[i]) || 0) - (Number(b[i]) || 0));
  }
  return sum / (a.length * 255);
}

export function createScreenWatcher({ dataDir, visionEngine = null, spawnImpl = spawn } = {}) {
  const privateDir = path.join(dataDir, '_private-screen');
  fs.mkdirSync(privateDir, { recursive: true });

  const init = [
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference="Stop";',
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
      'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);\' -Name XjFg -Namespace Win32 -ErrorAction SilentlyContinue;',
  ].join(' ');
  const capture = [
      '$sb = New-Object System.Text.StringBuilder 2048; $h = [Win32.XjFg]::GetForegroundWindow(); [void][Win32.XjFg]::GetWindowText($h, $sb, 2048); $title = $sb.ToString();',
      "$blocked = !$title -or $title -match '" + SENSITIVE_WINDOW_RE.source + "';",
      'if (!$blocked) {',
      '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
      '$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);',
      '$g = [System.Drawing.Graphics]::FromImage($bmp);',
      '$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);',
      '[void]$sb.Clear(); [void][Win32.XjFg]::GetWindowText($h, $sb, 2048);',
      '$blocked = $h -ne [Win32.XjFg]::GetForegroundWindow() -or $title -ne $sb.ToString();',
  ].join(' ');
  const fingerprintScript = [
      '$small = New-Object System.Drawing.Bitmap($bmp, 12, 8);',
      '$fp = New-Object System.Collections.Generic.List[int];',
      'for ($y=0; $y -lt 8; $y++) { for ($x=0; $x -lt 12; $x++) { $c = $small.GetPixel($x, $y); $fp.Add([int](0.299*$c.R + 0.587*$c.G + 0.114*$c.B)); } }',
      '$small.Dispose(); $g.Dispose(); $bmp.Dispose();',
      '}; if ($blocked) { $title = ""; $fp = @() };',
      'Write-Output ("__XJ_META__" + (@{ title=$title; fp=$fp; blocked=$blocked; at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress));',
  ].join(' ');

  // No frame files or network requests in the local observer.
  function observeFrames(onFrame, signal) {
    if (process.platform !== 'win32' || signal.aborted) return;
    const script = [init, 'while (Get-Process -Id ' + process.pid + ' -ErrorAction SilentlyContinue) {',
      capture, fingerprintScript, 'Start-Sleep -Milliseconds 600; }'].join(' ');
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, signal, stdio: ['ignore', 'pipe', 'ignore'] });
    let pending = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const rows = (pending + chunk).split(/\r?\n/);
      pending = rows.pop();
      for (const row of rows) {
        if (signal.aborted || !row.startsWith('__XJ_META__')) continue;
        try {
          const { title, fp, blocked, at } = JSON.parse(row.slice('__XJ_META__'.length));
          onFrame({ windowTitle: title, fingerprint: fp, blocked, at });
        } catch { onFrame({ blocked: true }); }
      }
    });
    child.on('error', () => {});
    child.on('close', () => { if (!signal.aborted) onFrame({ blocked: true }); });
  }

  async function captureFrameWithMeta({ signal, memoryOnly = true, fingerprintOnly = false } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('当前桌面截屏仅支持 Windows 本机环境');
    }
    const outPath = path.join(privateDir, `screen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const psScript = [
      init, capture,
      fingerprintOnly ? '' : memoryOnly
        ? 'if (!$blocked) { $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output ("__XJ_PNG__" + [Convert]::ToBase64String($ms.ToArray())); $ms.Dispose(); }'
        : `if (!$blocked) { $bmp.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); }`,
      fingerprintScript,
    ].join(' ');

    const rawOut = await new Promise((resolve, reject) => {
      let stdOut = '';
      const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
        signal, windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error('屏幕抓取超时'));
      }, 12000);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (c) => { stdOut += c.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && stdOut.includes('__XJ_META__')) resolve(stdOut);
        else { try { fs.rmSync(outPath, { force: true }); } catch {} reject(new Error('屏幕抓取失败 ' + code)); }
      });
    });

    let windowTitle = '';
    let fingerprint = [];
    const idx = rawOut.lastIndexOf('__XJ_META__');
    if (idx >= 0) {
      try {
        const parsed = JSON.parse(rawOut.slice(idx + '__XJ_META__'.length).split(/\r?\n/)[0]);
        windowTitle = parsed?.blocked ? '' : String(parsed?.title || '').trim();
        if (Array.isArray(parsed?.fp)) fingerprint = parsed.fp.map((n) => Number(n) || 0);
      } catch {}
    }
    if (!windowTitle || !fingerprint.length || isSensitiveWindowTitle(windowTitle)) {
      try { fs.rmSync(outPath, { force: true }); } catch {}
      return { filePath: '', windowTitle, fingerprint: [], blocked: true, reason: 'privacy_window' };
    }
    if (fingerprintOnly) return { windowTitle, fingerprint, blocked: false };
    if (memoryOnly) {
      const png = rawOut.match(/__XJ_PNG__([A-Za-z0-9+/=]+)/)?.[1];
      if (!png) throw new Error('截屏数据为空');
      return { dataUrl: 'data:image/png;base64,' + png, windowTitle, fingerprint, blocked: false };
    }
    return { filePath: outPath, windowTitle, fingerprint, blocked: false };
  }

  async function captureScreenPng() {
    const res = await captureFrameWithMeta({ memoryOnly: false });
    if (res.blocked) throw new Error(`隐私保护已跳过敏感窗口（${res.windowTitle.slice(0, 32)}）`);
    return res.filePath;
  }

  /** 读取 Windows 系统当前正在播放的媒体（网易云/Spotify/浏览器视频标题与歌手，零常驻进程） */
  async function getNowPlayingMedia() {
    if (process.platform !== 'win32') return null;
    const ps = [
      'Add-Type -AssemblyName System.Runtime.WindowsRuntime;',
      '$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation`1" })[0];',
      'function Await($op, $t) { $m = $asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(2000) | Out-Null; return $task.Result };',
      '$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]);',
      '$s = $mgr.GetCurrentSession(); if (-not $s) { exit 0 };',
      '$p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]);',
      '$pb = $s.GetPlaybackInfo();',
      'Write-Output ("__XJ_NP__" + (@{ title=$p.Title; artist=$p.Artist; status=[string]$pb.PlaybackStatus; app=$s.SourceAppUserModelId } | ConvertTo-Json -Compress));',
    ].join(' ');
    try {
      const out = await new Promise((resolve, reject) => {
        let s = '';
        const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        if (!child || !child.stdout || typeof child.stdout.on !== 'function') {
          return resolve('');
        }
        const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('timeout')); }, 2500);
        child.stdout?.on('data', (c) => { s += c.toString('utf8'); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', () => { clearTimeout(timer); resolve(s); });
      });
      const idx = out.lastIndexOf('__XJ_NP__');
      if (idx < 0) return null;
      const parsed = JSON.parse(out.slice(idx + '__XJ_NP__'.length).split(/\r?\n/)[0]);
      if (!parsed?.title) return null;
      return {
        title: String(parsed.title || '').trim().slice(0, 120),
        artist: String(parsed.artist || '').trim().slice(0, 80),
        status: String(parsed.status || ''),
        app: String(parsed.app || '').slice(0, 80),
      };
    } catch { return null; }
  }

  async function describeCurrentScreen({ signal, prompt = '', correlationId = '' } = {}) {
    if (!visionEngine?.describeImages) {
      return { ok: false, error: '当前未启用视觉识图引擎' };
    }
    const frame = await captureFrameWithMeta({ signal });
    if (frame.blocked) return { ok: false, error: '隐私保护已跳过敏感窗口' };
    const vis = await visionEngine.describeImages({
      signal, memoryOnly: true, dataUrls: [frame.dataUrl],
      prompt: prompt || '老爹刚主动让你看一眼他现在的电脑屏幕。请简洁客观概括屏幕上正在打开的主要窗口、代码/报错/视频/游戏或文字重点（240字内，纯文本），方便你像坐在旁边一样自然陪聊。',
      channel: 'direct',
      correlationId,
    });
    if (!vis?.ok || !vis.description) {
      return { ok: false, error: vis?.error || vis?.reason || '识图未返回内容' };
    }
    return { ok: true, model: vis.model || '', description: vis.description };
  }

  async function listVisibleWindows() {
    if (process.platform !== 'win32') return [];
    const psScript = [
      '$list = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |',
      '  Select-Object -Property ProcessName, MainWindowTitle | Sort-Object MainWindowTitle -Unique;',
      'Write-Output ("__XJ_WINS__" + (@($list) | ConvertTo-Json -Compress));',
    ].join(' ');
    try {
      const rawOut = await new Promise((resolve, reject) => {
        let stdOut = '';
        const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('timeout')); }, 5000);
        child.stdout?.on('data', (c) => { stdOut += c.toString('utf8'); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', () => { clearTimeout(timer); resolve(stdOut); });
      });
      const idx = rawOut.lastIndexOf('__XJ_WINS__');
      if (idx < 0) return [];
      const parsed = JSON.parse(rawOut.slice(idx + '__XJ_WINS__'.length).split(/\r?\n/)[0]);
      const arr = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
      return arr
        .map((x) => ({ processName: String(x.ProcessName || '').trim(), title: String(x.MainWindowTitle || '').trim().slice(0, 120) }))
        .filter((x) => x.title && !/(?:小鲸独立舱|XiaoJing Studio|小鲸伴侣浮窗)/i.test(x.title))
        .slice(0, 30);
    } catch {
      return [];
    }
  }

  async function composeStoryboardPng(frames = [], { signal } = {}) {
    const valid = frames.filter((f) => f?.filePath && fs.existsSync(f.filePath)).slice(-4);
    if (!valid.length) return '';
    if (valid.length === 1 || process.platform !== 'win32') return valid[valid.length - 1].filePath;
    const outPath = path.join(privateDir, `board-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const cols = 2;
    const rows = valid.length > 2 ? 2 : 1;
    const cellW = 640;
    const cellH = 360;
    const lines = [
      'Add-Type -AssemblyName System.Drawing;',
      `$canvas = New-Object System.Drawing.Bitmap(${cols * cellW}, ${rows * cellH});`,
      '$g = [System.Drawing.Graphics]::FromImage($canvas);',
      '$g.Clear([System.Drawing.Color]::FromArgb(15, 23, 42));',
      '$font = New-Object System.Drawing.Font("Microsoft YaHei UI", 13, [System.Drawing.FontStyle]::Bold);',
      '$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(180, 0, 0, 0));',
      '$fgBrush = [System.Drawing.Brushes]::White;',
    ];
    valid.forEach((f, i) => {
      const cx = (i % cols) * cellW;
      const cy = Math.floor(i / cols) * cellH;
      const safePath = String(f.filePath).replace(/'/g, "''");
      const label = String(f.label || `#${i + 1}`).replace(/'/g, "''");
      lines.push(
        `$img = [System.Drawing.Image]::FromFile('${safePath}');`,
        `$g.DrawImage($img, ${cx}, ${cy}, ${cellW}, ${cellH});`,
        '$img.Dispose();',
        `$g.FillRectangle($bgBrush, ${cx + 8}, ${cy + 8}, 150, 28);`,
        `$g.DrawString('${label}', $font, $fgBrush, ${cx + 14}, ${cy + 11});`,
      );
    });
    lines.push(
      `$canvas.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
      '$bgBrush.Dispose(); $font.Dispose(); $g.Dispose(); $canvas.Dispose();',
    );
    await new Promise((resolve, reject) => {
      let errOut = '';
      const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', lines.join(' ')], {
        stdio: ['ignore', 'ignore', 'pipe'],
        signal, windowsHide: true,
      });
      const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('连环画拼图超时')); }, 12000);
      child.stderr?.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (signal?.aborted || code !== 0) { try { fs.rmSync(outPath, { force: true }); } catch {} }
        if (code === 0 && fs.existsSync(outPath)) resolve();
        else reject(new Error(`连环画拼图失败 (${code})：${errOut.trim().slice(0, 120)}`));
      });
    });
    return outPath;
  }

  let npCache = { at: 0, value: null, ttl: 0 };
  let npInFlight = null;

  function sanitizeMediaField(s, maxLen = 80) {
    return String(s || '').replace(/[\r\n\t`\[\]{}<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  /** 带 15s 单飞缓存与提示注入清洗的正在播放媒体感知（并发不重复拉起 PowerShell） */
  async function getNowPlayingMediaCached({ ttlMs = 15000, errorTtlMs = 8000 } = {}) {
    const now = Date.now();
    if (npCache.at && (now - npCache.at) < npCache.ttl) return npCache.value;
    if (npInFlight) return npInFlight;
    npInFlight = (async () => {
      try {
        const raw = await getNowPlayingMedia();
        const cleaned = raw && raw.title ? {
          title: sanitizeMediaField(raw.title, 100),
          artist: sanitizeMediaField(raw.artist, 60),
          status: sanitizeMediaField(raw.status, 24),
          app: sanitizeMediaField(raw.app, 60),
        } : null;
        npCache = { at: Date.now(), value: cleaned, ttl: cleaned ? ttlMs : errorTtlMs };
        return cleaned;
      } catch {
        npCache = { at: Date.now(), value: null, ttl: errorTtlMs };
        return null;
      } finally {
        npInFlight = null;
      }
    })();
    return npInFlight;
  }

  /** 零延迟非阻塞读取：缓存命中立刻返回，过期时后台静默刷新，绝不拖慢聊天首字延迟 */
  function peekNowPlayingMediaCached({ ttlMs = 15000, errorTtlMs = 8000 } = {}) {
    const now = Date.now();
    if (!npCache.at || (now - npCache.at) >= npCache.ttl) {
      void getNowPlayingMediaCached({ ttlMs, errorTtlMs }).catch(() => null);
    }
    return npCache.value;
  }

  return {
    observeFrames,
    captureScreenPng,
    captureFrameWithMeta,
    listVisibleWindows,
    composeStoryboardPng,
    describeCurrentScreen,
    getNowPlayingMedia,
    getNowPlayingMediaCached,
    peekNowPlayingMediaCached,
    isSensitiveWindowTitle,
  };
}
