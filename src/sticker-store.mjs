/**
 * 自有表情包仓库与情绪配图匹配。
 *
 * 目录：<dataDir>/stickers/index.json + 图片文件
 * 指令：模型可在回复末尾附带 [[STICKER: 情绪或关键词]]，由本模块匹配最贴合的本地表情包并剥离指令。
 */
import { loadDeskImage } from './outbound-image.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

const STICKER_RE = /\[\[\s*STICKER\s*[:：]\s*([^\]\n]{1,40})\s*\]\]/gi;
const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function extractStickerDirectives(text) {
  const raw = String(text ?? '');
  const tags = [];
  for (const m of raw.matchAll(STICKER_RE)) {
    const t = String(m[1] || '').trim();
    if (t && !tags.includes(t)) tags.push(t);
    if (tags.length >= 2) break;
  }
  const cleanText = raw.replace(STICKER_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, tags };
}

export function createStickerStore({ dataDir, visionEngine = null } = {}) {
  const dir = path.join(dataDir, 'stickers');
  const indexFile = path.join(dir, 'index.json');
  fs.mkdirSync(dir, { recursive: true });

  function loadIndex() {
    const raw = readJsonSafe(indexFile, { version: 1, items: [] });
    return Array.isArray(raw?.items) ? raw.items : [];
  }

  function saveIndex(items) {
    atomicWriteFile(indexFile, JSON.stringify({ version: 1, items }, null, 2));
  }

  function listStickers({ publicOnly = false } = {}) {
    return loadIndex().filter((it) => it?.file && (!publicOnly || it.public === true) && fs.existsSync(path.join(dir, it.file)));
  }

  async function addSticker({ dataUrl = '', name = '', tags = [], keywords = [], public: isPublic = false, autoTag = true } = {}) {
    const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
    if (!m) throw new Error('仅支持 png / jpg / webp / gif 格式的 dataUrl 表情包');
    const mime = m[1].toLowerCase();
    const ext = MIME_EXT[mime] || '.png';
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (buf.length < 32 || buf.length > 5 * 1024 * 1024) {
      throw new Error('表情包文件大小需在 32B ~ 5MB 之间');
    }
    const id = `stk-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const file = `${id}${ext}`;
    const fullPath = path.join(dir, file);
    fs.writeFileSync(fullPath, buf);

    let cleanTags = (Array.isArray(tags) ? tags : String(tags || '').split(/[，,、/\s]+/))
      .map((s) => String(s || '').trim().slice(0, 16))
      .filter(Boolean)
      .slice(0, 8);

    if (!cleanTags.length && autoTag && visionEngine?.describeImages) {
      try {
        const vis = await visionEngine.describeImages({
          localFiles: [fullPath],
          prompt: '这是一张聊天表情包。请只输出 3~5 个最贴合的中文情绪或场景标签（用逗号分隔，如：无语,摊手,吐槽,震惊），不要解释。',
          channel: 'system',
        });
        if (vis?.ok && vis.description) {
          cleanTags = String(vis.description)
            .split(/[，,、/\n\s]+/)
            .map((s) => s.replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '').trim().slice(0, 12))
            .filter((s) => s.length >= 1)
            .slice(0, 6);
        }
      } catch {}
    }
    if (!cleanTags.length) cleanTags = [String(name || '日常').trim().slice(0, 12) || '日常'];

    const item = {
      id,
      file,
      mime,
      name: String(name || cleanTags[0] || id).trim().slice(0, 40),
      tags: cleanTags,
      keywords: Array.isArray(keywords) ? keywords.map(String).slice(0, 16) : [],
      public: isPublic === true,
      bytes: buf.length,
      createdAt: new Date().toISOString(),
    };
    const all = [item, ...listStickers()];
    const items = all.slice(0, 120);
    const evicted = all.slice(120);
    saveIndex(items);
    for (const old of evicted) {
      if (old?.file) {
        try { fs.rmSync(path.join(dir, old.file), { force: true }); } catch {}
      }
    }
    return item;
  }

  async function saveDeskSticker(desk, { path, name, tags = [], emotions = [], emotion = '', keywords = [] }) {
    const image = await loadDeskImage(desk, path);
    if (!['image/png', 'image/gif', 'image/webp'].includes(image.mime)) throw Error('自制表情支持 PNG/GIF/WebP');
    const labels = value => (Array.isArray(value) ? value : String(value).split(/[，,、/\s]+/))
      .map(v => String(v).trim().slice(0, 16)).filter(Boolean);
    return addSticker({ name, dataUrl: image.dataUrl, tags: [...new Set([...labels(emotion), ...labels(emotions), ...labels(tags)])],
      keywords: [...new Set(labels(keywords))].slice(0, 16), autoTag: false });
  }

  function deleteSticker(id) {
    const cleanId = String(id || '').trim();
    const cur = loadIndex();
    const hit = cur.find((it) => it.id === cleanId);
    const next = cur.filter((it) => it.id !== cleanId);
    saveIndex(next);
    if (hit?.file) {
      try { fs.rmSync(path.join(dir, hit.file), { force: true }); } catch {}
    }
    return { ok: true, deleted: Boolean(hit), id: cleanId };
  }

  function resolveStickerFile(fileName) {
    const base = path.basename(String(fileName || ''));
    if (!base || base !== fileName || !/\.(png|jpg|jpeg|webp|gif)$/i.test(base)) return null;
    const full = path.join(dir, base);
    if (!fs.existsSync(full)) return null;
    return full;
  }

  function matchSticker(query, { publicOnly = false } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const items = listStickers({ publicOnly });
    if (!q || !items.length) return null;
    let best = null;
    let bestScore = 0;
    for (const it of items) {
      const hay = [it.name, ...(it.tags || []), ...(it.keywords || [])].map((s) => String(s || '').toLowerCase());
      let score = 0;
      for (const h of hay) {
        if (!h) continue;
        if (h === q) score += 10;
        else if (h.includes(q) || q.includes(h)) score += 5;
      }
      if (score > bestScore) {
        bestScore = score;
        best = it;
      }
    }
    if (!best) return null;
    const fullPath = resolveStickerFile(best.file);
    if (!fullPath || path.dirname(fs.realpathSync(fullPath)) !== fs.realpathSync(dir)) return null;
    return { ...best, fullPath, buffer: fs.readFileSync(fullPath), url: `/api/stickers/file/${encodeURIComponent(best.file)}` };
  }

  function buildStickerPromptHint({ publicOnly = false } = {}) {
    const items = listStickers({ publicOnly });
    if (!items.length) return '';
    const tagSet = [...new Set(items.flatMap((it) => it.tags || []).filter(Boolean))].slice(0, 20);
    return `【自有表情包库（${items.length}张 · 可选情绪标签：${tagSet.join('、')}）】聊天语气很贴合时，可在回复末尾附带 1 个 [[STICKER: 情绪标签]] 发一张对应表情包（自然克制，不必每条都发）。`;
  }

  return {
    listStickers,
    addSticker,
    saveDeskSticker,
    deleteSticker,
    resolveStickerFile,
    matchSticker,
    buildStickerPromptHint,
  };
}
