/**
 * 按需「看我屏幕」单帧抓取模块（仅在主人显式点击或勾选时触发，绝不后台偷拍）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

  async function captureFrameWithMeta() {
    if (process.platform !== 'win32') {
      throw new Error('当前桌面截屏仅支持 Windows 本机环境');
    }
    const outPath = path.join(privateDir, `screen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
      'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);\' -Name XjFg -Namespace Win32 -ErrorAction SilentlyContinue;',
      '$sb = New-Object System.Text.StringBuilder 256; $h = [Win32.XjFg]::GetForegroundWindow(); [void][Win32.XjFg]::GetWindowText($h, $sb, 256); $title = $sb.ToString();',
      '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
      '$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);',
      '$g = [System.Drawing.Graphics]::FromImage($bmp);',
      '$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);',
      `$bmp.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
      '$small = New-Object System.Drawing.Bitmap($bmp, 12, 8);',
      '$fp = New-Object System.Collections.Generic.List[int];',
      'for ($y=0; $y -lt 8; $y++) { for ($x=0; $x -lt 12; $x++) { $c = $small.GetPixel($x, $y); $fp.Add([int](0.299*$c.R + 0.587*$c.G + 0.114*$c.B)); } }',
      '$small.Dispose(); $g.Dispose(); $bmp.Dispose();',
      'Write-Output ("__XJ_META__" + (@{ title=$title; fp=$fp } | ConvertTo-Json -Compress));',
    ].join(' ');

    const rawOut = await new Promise((resolve, reject) => {
      let stdOut = '';
      let errOut = '';
      const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error('屏幕抓取超时'));
      }, 12000);
      child.stdout?.on('data', (c) => { stdOut += c.toString('utf8'); });
      child.stderr?.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(outPath)) resolve(stdOut);
        else reject(new Error(`屏幕抓取失败 (${code})：${errOut.trim().slice(0, 140)}`));
      });
    });

    let windowTitle = '';
    let fingerprint = [];
    const idx = rawOut.lastIndexOf('__XJ_META__');
    if (idx >= 0) {
      try {
        const parsed = JSON.parse(rawOut.slice(idx + '__XJ_META__'.length).split(/\r?\n/)[0]);
        windowTitle = String(parsed?.title || '').trim().slice(0, 120);
        if (Array.isArray(parsed?.fp)) fingerprint = parsed.fp.map((n) => Number(n) || 0);
      } catch {}
    }
    return { filePath: outPath, windowTitle, fingerprint };
  }

  async function captureScreenPng() {
    const { filePath } = await captureFrameWithMeta();
    return filePath;
  }

  async function describeCurrentScreen({ prompt = '', correlationId = '' } = {}) {
    if (!visionEngine?.describeImages) {
      return { ok: false, error: '当前未启用视觉识图引擎' };
    }
    const filePath = await captureScreenPng();
    try {
      const vis = await visionEngine.describeImages({
        localFiles: [filePath],
        prompt: prompt || '老爹刚主动让你看一眼他现在的电脑屏幕。请简洁客观概括屏幕上正在打开的主要窗口、代码/报错/视频/游戏或文字重点（240字内，纯文本），方便你像坐在旁边一样自然陪聊。',
        channel: 'direct',
        correlationId,
      });
      if (!vis?.ok || !vis.description) {
        return { ok: false, error: vis?.error || vis?.reason || '识图未返回内容' };
      }
      return { ok: true, model: vis.model || '', description: vis.description };
    } finally {
      try { fs.rmSync(filePath, { force: true }); } catch {}
    }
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

  async function composeStoryboardPng(frames = []) {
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
        windowsHide: true,
      });
      const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('连环画拼图超时')); }, 12000);
      child.stderr?.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(outPath)) resolve();
        else reject(new Error(`连环画拼图失败 (${code})：${errOut.trim().slice(0, 120)}`));
      });
    });
    return outPath;
  }

  return {
    captureScreenPng,
    captureFrameWithMeta,
    listVisibleWindows,
    composeStoryboardPng,
    describeCurrentScreen,
  };
}
