/**
 * 小鲸出站发图与公开配图检索模块（带 SSRF 防护与本地白名单隔离）。
 */
import { createXiaojingDesk } from './xiaojing-desk.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.mjs';
import { readResponseBytesLimited } from './http-utils.mjs';
import { ensureDomesticNoProxy, safeFetchPublic } from './web-explore.mjs';

const SEND_IMAGE_RE = /\[\[\s*SEND_IMAGE\s*[:：]\s*((?:(?!\]\])[\s\S])+?)\s*\]\]/gi;
const MAX_OUTBOUND_IMAGE_BYTES = 6 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const WIKIMEDIA_UA = 'XiaoJingStudio/1.0 (https://github.com/FriedOnion2/XiaoJing-Studio)';

export function sniffImageMagic(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.slice(0, 3).toString('ascii') === 'GIF') return { ext: '.gif', mime: 'image/gif' };
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  return null;
}

export function parseSendImageDirectives(text, maxCount = 3) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(SEND_IMAGE_RE)) {
    const raw = String(m[1] || '').trim().replace(/^["'<>]|["'<>]$/g, '');
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function stripSendImageDirectives(text) {
  return String(text || '').replace(SEND_IMAGE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

function deskRelative(root, raw) {
  if (!root || typeof raw !== 'string' || !raw || raw.split(/[\\/]/).includes('..') ||
      /^(?:[\\/]{2}|https?:|file:)/i.test(raw)) throw Error('非法书桌图片路径');
  const rel = path.isAbsolute(raw) ? path.relative(root, raw) : raw;
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') ||
      /(?:^|[\\/])(?:\.ssh|\.gemini|_private-screen)(?:[\\/]|$)/i.test(rel)) throw Error('图片超出书桌');
  return rel;
}

export async function loadDeskImage(desk, raw, { allowSvg = false } = {}) {
  const rel = deskRelative(desk.deskRoot, raw);
  const file = desk.resolveSafePath(rel);
  deskRelative(fs.realpathSync(desk.deskRoot), fs.realpathSync(file));
  let buffer = desk.readBinaryFile(rel);
  const ext = path.extname(rel).toLowerCase().replace('.jpeg', '.jpg');
  let magic = sniffImageMagic(buffer);
  const svg = allowSvg && ext === '.svg';
  if (!svg && magic?.ext !== ext) throw Error('书桌图片格式错误');
  const { default: sharp } = await import('sharp');
  const image = sharp(buffer, { limitInputPixels: 16777216, failOn: 'warning' });
  if (svg) {
    if ((await image.metadata()).format !== 'svg') throw Error('无效 SVG');
    buffer = await image.resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    magic = sniffImageMagic(buffer);
  } else {
    await image.resize(32, 32, { fit: 'inside' }).raw().toBuffer();
  }
  return { buffer, mime: magic.mime, fileName: path.basename(rel), path: file,
    source: 'local', dataUrl: 'data:' + magic.mime + ';base64,' + buffer.toString('base64') };
}

export function isAllowedOutboundLocalImage(rawPath, { dataDir = path.join(APP_ROOT, 'data'), deskRoot } = {}) {
  const s = String(rawPath || '').trim().replace(/^local:/i, '').replace(/^file:\/\/\//i, '');
  if (!s || !path.isAbsolute(s)) return '';
  try {
    const resolved = fs.realpathSync(s);
    if (!fs.statSync(resolved).isFile()) return '';
    const low = resolved.toLowerCase();
    if (
      low.includes(`${path.sep}.ssh${path.sep}`)
      || low.includes(`${path.sep}.gemini${path.sep}`)
      || low.includes(`${path.sep}_private-screen${path.sep}`)
    ) return '';
    if (deskRoot && /\.(png|jpe?g|gif|webp)$/i.test(s)) {
      try {
        const rel = deskRelative(deskRoot, s);
        deskRelative(fs.realpathSync(deskRoot), resolved);
        const desk = createXiaojingDesk({ dataDir, rootDir: deskRoot });
        desk.resolveSafePath(rel);
        return resolved;
      } catch {}
    }
    const roots = [
      path.join(dataDir, 'explore-cache', 'shots'),
      path.join(dataDir, 'tmp'),
      path.join(APP_ROOT, 'ui', 'character'),
      'F:\\鱼\\qq\\outbox',
    ].map((r) => {
      try { return fs.realpathSync(r).toLowerCase(); } catch { return path.resolve(r).toLowerCase(); }
    });
    if (roots.some((r) => low === r || low.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`))) return resolved;
    const exactFiles = ['f:\\小鲸_qq头像.png', 'f:\\小鲸_b站头像.png'];
    if (exactFiles.includes(low)) return resolved;
  } catch {}
  return '';
}

function extraHeadersForImageUrl(url) {
  const isWikimedia = /(?:wikimedia|wikipedia)\.org/i.test(url);
  const h = { 'user-agent': isWikimedia ? WIKIMEDIA_UA : UA, accept: 'image/*,*/*;q=0.8' };
  if (/yandex\.(?:ru|net)|mds\.yandex/i.test(url)) h.referer = 'https://yandex.ru/';
  else if (/pximg\.net/i.test(url)) h.referer = 'https://www.pixiv.net/';
  else if (/hdslb\.com|bilibili\.com/i.test(url)) h.referer = 'https://www.bilibili.com/';
  else if (/zhimg\.com|zhihu\.com/i.test(url)) h.referer = 'https://www.zhihu.com/';
  else if (/sinaimg\.cn|weibo\.com/i.test(url)) h.referer = 'https://weibo.com/';
  return h;
}

async function probeImageCandidate(url, { fetchImpl = globalThis.fetch, lookupImpl = undefined, maxBytes = MAX_OUTBOUND_IMAGE_BYTES } = {}) {
  try {
    ensureDomesticNoProxy();
    const hdrs = extraHeadersForImageUrl(url);
    let { res } = await safeFetchPublic(url, { fetchImpl, lookupImpl, method: 'HEAD', timeoutMs: 4500, headers: hdrs });
    if (res.status === 405 || res.status === 501) {
      try { await res.body?.cancel?.(); } catch {}
      ({ res } = await safeFetchPublic(url, {
        fetchImpl, lookupImpl, timeoutMs: 4500, headers: { ...hdrs, range: 'bytes=0-63' },
      }));
    }
    const ok = res.ok || res.status === 206;
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const len = Number(res.headers?.get?.('content-length') || 0);
    try { await res.body?.cancel?.(); } catch {}
    if (!ok) return false;
    if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return false;
    if (ct.includes('svg')) return false;
    if (len > maxBytes) return false;
    return true;
  } catch {
    return false;
  }
}

// 群聊仅复用本轮已解析的 QQ 图片，禁止回退到通用本地目录。
export function groupImageAllowed(file, { files, cacheDir, privateDesk, dataDir }) {
  if (!file || !files.includes(file) || !path.isAbsolute(file)) return false;
  try {
    const real = fs.realpathSync(file);
    if (real !== file || !fs.statSync(real).isFile()) return false;
    const inside = root => {
      if (!root || !fs.existsSync(root)) return false;
      const rel = path.relative(fs.realpathSync(root), real);
      return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    if (inside(privateDesk) || inside(path.join(dataDir, 'explore-cache')) || inside(path.join(dataDir, 'tmp'))) return false;
    return Boolean(inside(cacheDir) || /[\\/](?:tencent files|nt_qq|napcat|llonebot|lagrange|onebot)[\\/]/i.test(real));
  } catch { return false; }
}

export async function loadOutboundImage(target, {
  groupImages,
  deskRoot, deskOnly = false,
  dataDir = path.join(APP_ROOT, 'data'),
  fetchImpl = globalThis.fetch,
  lookupImpl = undefined,
  maxBytes = MAX_OUTBOUND_IMAGE_BYTES,
} = {}) {
  const raw = String(target || '').trim();
  if (groupImages && !/^https?:/i.test(raw)) {
    if (!groupImageAllowed(raw, { ...groupImages, dataDir })) throw Error('群聊图片未经授权');
    deskRoot = undefined;
  }
  if (deskOnly || (deskRoot && raw && !/^https?:/i.test(raw) && !path.isAbsolute(raw) && !/^(local:|file:)/i.test(raw))) {
    if (!deskRoot) throw Error('书桌未配置');
    const img = await loadDeskImage(createXiaojingDesk({ dataDir, rootDir: deskRoot }), raw);
    if (img.buffer.length > maxBytes) throw Error('图片超过体积限制');
    return img;
  }
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    ensureDomesticNoProxy();
    const { res } = await safeFetchPublic(raw, {
      fetchImpl,
      lookupImpl,
      timeoutMs: 12000,
      headers: extraHeadersForImageUrl(raw),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = await readResponseBytesLimited(res, maxBytes);
    const magic = sniffImageMagic(buffer);
    if (!magic) throw new Error('返回内容不是有效图片格式');
    const fileName = `img-${Date.now()}${magic.ext}`;
    return { buffer, mime: magic.mime, dataUrl: `data:${magic.mime};base64,${buffer.toString('base64')}`, fileName, source: 'url', url: raw };
  }
  const safePath = groupImages ? raw : isAllowedOutboundLocalImage(raw, { dataDir, deskRoot });
  if (!safePath) throw new Error('本地图片不在允许发送的安全目录内');
  if (deskRoot && fs.existsSync(deskRoot)) {
    const rel = path.relative(fs.realpathSync(deskRoot), safePath);
    if (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
      return loadOutboundImage(safePath, { deskRoot, deskOnly: true, dataDir, maxBytes });
  }
  const buffer = fs.readFileSync(safePath);
  if (!buffer.length || buffer.length > maxBytes) throw new Error('本地图片为空或超过体积限制');
  const magic = sniffImageMagic(buffer);
  if (!magic) throw new Error('本地文件不是有效图片');
  return { buffer, mime: magic.mime, dataUrl: `data:${magic.mime};base64,${buffer.toString('base64')}`, fileName: path.basename(safePath), source: 'local', path: safePath };
}

export async function prepareOutboundImages(replyText, opts = {}) {
  const targets = parseSendImageDirectives(replyText, opts.maxCount ?? 3);
  const cleanText = stripSendImageDirectives(replyText);
  const images = [];
  const errors = [];
  for (const target of targets) {
    try {
      const img = await loadOutboundImage(target, opts);
      if (img) images.push(img);
    } catch (err) {
      errors.push({ target, error: String(err?.message || err).slice(0, 120) });
    }
  }
  return { cleanText, targets, images, errors };
}

export async function searchPublicImages(query, {
  webExplorer = null,
  biliExplorer = null,
  fetchImpl = globalThis.fetch,
  lookupImpl = undefined,
  limit = 4,
} = {}) {
  const q = String(query || '').trim().slice(0, 100);
  if (!q) return { ok: false, query: q, images: [] };
  ensureDomesticNoProxy();
  const images = [];
  const seen = new Set();
  const pushImg = (url, title, source) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u) || seen.has(u)) return;
    if (/(?:avatar|logo|icon|favicon|badge|emoji|1x1|blank|sprite)\b/i.test(u)) return;
    seen.add(u);
    images.push({ url: u, title: String(title || '').slice(0, 60), source });
  };

  try {
    const wikiCap = (webExplorer || biliExplorer) ? Math.min(2, limit) : limit;
    const api = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=6&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1000&format=json`;
    const { res } = await safeFetchPublic(api, { fetchImpl, lookupImpl, timeoutMs: 8000, headers: { 'user-agent': WIKIMEDIA_UA } });
    if (res.ok) {
      const j = await res.json();
      for (const p of Object.values(j?.query?.pages || {})) {
        const info = p?.imageinfo?.[0];
        if (!info || !/^image\/(jpeg|png|webp|gif)$/i.test(info.mime || '')) continue;
        if ((info.width || 0) < 160 || (info.height || 0) < 160) continue;
        const candidates = [info.thumburl, (!info.size || info.size <= MAX_OUTBOUND_IMAGE_BYTES) ? info.url : ''].filter(Boolean);
        for (const cand of candidates) {
          if (await probeImageCandidate(cand, { fetchImpl, lookupImpl })) {
            pushImg(cand, String(p.title || '').replace(/^File:/, ''), 'Wikimedia');
            break;
          }
        }
        if (images.length >= wikiCap) break;
      }
    }
  } catch {}

  if (images.length < limit && webExplorer?.search && webExplorer?.readPage) {
    try {
      const ws = await webExplorer.search({ query: q, limit: 3 });
      for (const hit of (ws?.results || []).slice(0, 2)) {
        if (images.length >= limit) break;
        try {
          const page = await webExplorer.readPage({ url: hit.url, maxChars: 1200 });
          for (const imgUrl of (page?.images || []).slice(0, 3)) {
            if (await probeImageCandidate(imgUrl, { fetchImpl, lookupImpl })) {
              pushImg(imgUrl, page.title || hit.title, '网页配图');
              if (images.length >= limit) break;
            }
          }
        } catch {}
      }
    } catch {}
  }

  if (images.length < limit && biliExplorer?.searchVideos) {
    try {
      const bv = await biliExplorer.searchVideos({ keyword: q, limit: 3 });
      for (const v of (bv?.items || bv?.videos || [])) {
        if (!v?.pic) continue;
        const picUrl = v.pic.startsWith('//') ? `https:${v.pic}` : v.pic;
        if (await probeImageCandidate(picUrl, { fetchImpl, lookupImpl })) {
          pushImg(picUrl, v.title, 'B站封面');
          if (images.length >= limit) break;
        }
      }
    } catch {}
  }

  return { ok: images.length > 0, query: q, images: images.slice(0, limit) };
}
