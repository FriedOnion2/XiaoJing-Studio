/**
 * 按需「看我屏幕」单帧抓取模块（仅在主人显式点击或勾选时触发，绝不后台偷拍）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function createScreenWatcher({ dataDir, visionEngine = null, spawnImpl = spawn } = {}) {
  const privateDir = path.join(dataDir, '_private-screen');
  fs.mkdirSync(privateDir, { recursive: true });

  async function captureScreenPng() {
    if (process.platform !== 'win32') {
      throw new Error('当前桌面截屏仅支持 Windows 本机环境');
    }
    const outPath = path.join(privateDir, `screen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
      '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
      '$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);',
      '$g = [System.Drawing.Graphics]::FromImage($bmp);',
      '$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);',
      `$bmp.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
      '$g.Dispose(); $bmp.Dispose();',
    ].join(' ');

    await new Promise((resolve, reject) => {
      let errOut = '';
      const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error('屏幕抓取超时'));
      }, 12000);
      child.stderr?.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(outPath)) resolve();
        else reject(new Error(`屏幕抓取失败 (${code})：${errOut.trim().slice(0, 140)}`));
      });
    });

    return outPath;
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

  return {
    captureScreenPng,
    describeCurrentScreen,
  };
}
