/**
 * 可选与可自由导入的角色立绘资源管理（支持静态图与动图/视频，数据目录优先于内置目录）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const MAX_STAGE_ASSET_BYTES = 12 * 1024 * 1024;

export const STAGE_MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const SLOT_CANDIDATES = {
  idle: [
    'idle.mp4', 'idle.webm', 'idle.png', 'idle.webp', 'idle.gif', 'idle.jpg', 'idle.jpeg',
    'idle-loop.mp4', 'idle-loop.webm', 'idle-loop.png', 'idle-loop.webp',
  ],
  speaking: [
    'speaking.png', 'speaking.webp', 'speaking.gif', 'speaking.jpg', 'speaking.jpeg',
    'speaking.mp4', 'speaking.webm',
  ],
};

export function detectStageMedia(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png', kind: 'image' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg', kind: 'image' };
  if (buf.slice(0, 3).toString('ascii') === 'GIF') return { ext: '.gif', mime: 'image/gif', kind: 'image' };
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return { ext: '.webp', mime: 'image/webp', kind: 'image' };
  if (buf.slice(4, 8).toString('ascii') === 'ftyp') return { ext: '.mp4', mime: 'video/mp4', kind: 'video' };
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { ext: '.webm', mime: 'video/webm', kind: 'video' };
  return null;
}

function findSlotFileInDir(dir, candidates) {
  if (!dir || !fs.existsSync(dir)) return null;
  for (const name of candidates) {
    const abs = path.join(dir, name);
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 0) {
        const ext = path.extname(name).toLowerCase();
        return {
          name,
          kind: (ext === '.mp4' || ext === '.webm') ? 'video' : 'image',
          url: `/character/${encodeURIComponent(name)}?v=${Math.floor(st.mtimeMs)}`,
        };
      }
    } catch {}
  }
  return null;
}

export function resolveStageState({ configStore, dataDir, uiDir }) {
  const cfg = configStore?.load?.() || {};
  const enabled = cfg.ui?.stageEnabled !== false;
  const customDir = path.join(dataDir, 'character');
  const builtinDir = path.join(uiDir, 'character');

  const pickSlot = (slot) => {
    const names = SLOT_CANDIDATES[slot] || [];
    const custom = findSlotFileInDir(customDir, names);
    if (custom) return { exists: true, ...custom, source: 'custom' };
    const builtin = findSlotFileInDir(builtinDir, names);
    if (builtin) return { exists: true, ...builtin, source: 'builtin' };
    return { exists: false, name: '', kind: '', url: '', source: '' };
  };

  const idle = pickSlot('idle');
  const speaking = pickSlot('speaking');
  return {
    enabled,
    idle,
    speaking,
    hasAny: Boolean(idle.exists || speaking.exists),
    hasCustom: Boolean(idle.source === 'custom' || speaking.source === 'custom'),
  };
}

export function resolveCharacterStaticFile(pathname, { dataDir, uiDir }) {
  if (!String(pathname || '').startsWith('/character/')) return null;
  let relName = '';
  try {
    relName = decodeURIComponent(pathname.slice('/character/'.length));
  } catch {
    return null;
  }
  if (!relName || relName.includes('/') || relName.includes('\\') || relName.includes('..')) return null;
  if (!/^[a-z0-9._-]+$/i.test(relName)) return null;
  const ext = path.extname(relName).toLowerCase();
  const mimeType = STAGE_MEDIA_MIME[ext];
  if (!mimeType) return null;

  for (const [dir, isCustom] of [[path.join(dataDir, 'character'), true], [path.join(uiDir, 'character'), false]]) {
    const abs = path.join(dir, relName);
    try {
      if (fs.statSync(abs).isFile()) return { filePath: abs, mimeType, isCustom };
    } catch {}
  }
  return null;
}

export function importStageAsset(dataDir, { slot = 'idle', dataUrl = '' } = {}) {
  const normalizedSlot = slot === 'speaking' ? 'speaking' : 'idle';
  const m = /^data:([a-z0-9/+.-]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) throw new Error('立绘文件格式无效，请上传 PNG/JPG/WebP/GIF 或 MP4/WebM');
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > MAX_STAGE_ASSET_BYTES) {
    throw new Error(`立绘文件大小须在 1 字节至 ${Math.round(MAX_STAGE_ASSET_BYTES / 1024 / 1024)} MB 之间`);
  }
  const detected = detectStageMedia(buf);
  if (!detected) throw new Error('未能识别的图片或视频格式（仅支持 PNG/JPG/GIF/WebP/MP4/WebM）');

  const charDir = path.join(dataDir, 'character');
  fs.mkdirSync(charDir, { recursive: true });
  for (const name of SLOT_CANDIDATES[normalizedSlot] || []) {
    try { fs.rmSync(path.join(charDir, name), { force: true }); } catch {}
  }
  const targetName = `${normalizedSlot}${detected.ext}`;
  fs.writeFileSync(path.join(charDir, targetName), buf);
  return { ok: true, slot: normalizedSlot, kind: detected.kind, fileName: targetName, bytes: buf.length };
}

export function clearStageAsset(dataDir, { slot = 'all' } = {}) {
  const charDir = path.join(dataDir, 'character');
  if (!fs.existsSync(charDir)) return { ok: true, removed: 0 };
  const targets = slot === 'all'
    ? [...SLOT_CANDIDATES.idle, ...SLOT_CANDIDATES.speaking]
    : (SLOT_CANDIDATES[slot] || []);
  let removed = 0;
  for (const name of targets) {
    const abs = path.join(charDir, name);
    if (fs.existsSync(abs)) {
      try { fs.rmSync(abs, { force: true }); removed += 1; } catch {}
    }
  }
  return { ok: true, removed };
}
