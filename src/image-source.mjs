/**
 * 以图搜图（找图片来源）适配层：复用 F:\鱼\tools\找来源.mjs 的 SauceNAO / IQDB / trace.moe / Yandex / Lens 多引擎能力。
 *
 * 与 vision.mjs 的职责分工：
 *   - vision.mjs：看懂“图里有什么”（日常对话读图、B 站多帧）
 *   - image-source.mjs：查找“这张图出自哪里”（仅在对方明确要求找来源/出处/哪部番/画师/搜图时触发）
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cropImageByBox, parseBox2d, searchGoogleLensWithEgo } from './image-crop.mjs';
import { ensureDomesticNoProxy } from './web-explore.mjs';

const DEFAULT_SCRIPT = 'F:\\鱼\\tools\\找来源.mjs';

const SOURCE_INTENT_RE = /(?:找|查|问|求)[^。！？\n]{0,6}(?:来源|出处)|(?:图片?|这张|那张)[^。！？\n]{0,6}(?:来源|出处|哪来的|哪里来的)|出处(?:是|在)|图源|原图|出自哪|哪部番|什么番|哪一集|画师|作者是谁|以图搜图|搜一下图|搜图|reverse\s*image|saucenao|trace\.moe|iqdb|yandex/i;

export function hasImageSourceIntent(text) {
  return SOURCE_INTENT_RE.test(String(text || '').trim());
}

export function dataUrlToImageInput(dataUrl) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  return {
    字节: Buffer.from(m[2].replace(/\s+/g, ''), 'base64'),
    类型: m[1].toLowerCase(),
  };
}

function cleanResultUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) u.searchParams.delete(k);
    const out = u.toString();
    return out.length <= 160 ? out : `${u.origin}${u.pathname}`;
  } catch {
    return s.length <= 160 ? s : '';
  }
}

function isUnscrapedLensHit(r) {
  const url = Array.isArray(r?.链接) ? String(r.链接[0] || '') : '';
  return !url || /点开看|要浏览器渲染/.test(String(r?.标题 || '')) || /google\.com(?:\.hk)?\/search\?.*vsrid=/i.test(url);
}

function formatReport(report, formatFn) {
  if (typeof formatFn === 'function') return String(formatFn(report) || '').trim();
  const hits = (Array.isArray(report?.结果) ? report.结果 : []).filter((r) => !isUnscrapedLensHit(r));
  if (!hits.length) {
    const errs = (report?.失败 || []).map((x) => `${x.引擎}:${x.原因}`).join('；');
    return `没查到明确来源。${errs ? `（失败引擎：${errs}）` : ''}`;
  }
  const byEngine = new Map();
  for (const r of hits) {
    const k = String(r?.引擎 || '未知');
    if (!byEngine.has(k)) byEngine.set(k, []);
    byEngine.get(k).push(r);
  }
  const lines = [];
  for (const [, list] of byEngine) {
    const sorted = list.slice().sort((a, b) => (parseFloat(b?.相似度) || 0) - (parseFloat(a?.相似度) || 0));
    for (const r of sorted.slice(0, 2)) {
      if (lines.length >= 8) break;
      const sim = r.相似度 ? ` ${r.相似度}` : '';
      const detail = r.详情 ? `（${r.详情}）` : '';
      const url = Array.isArray(r.链接) && r.链接[0] ? cleanResultUrl(r.链接[0]) : '';
      const imgUrl = typeof r.图 === 'string' && /^https?:\/\//i.test(r.图) ? r.图 : '';
      lines.push(`- [${r.引擎}${sim}] ${r.标题 || '未知标题'}${detail}${url ? ` ${url}` : ''}${imgUrl ? `（可发图: ${imgUrl}）` : ''}`);
    }
  }
  return lines.join('\n');
}

function hasUsableHits(report) {
  const hits = (Array.isArray(report?.结果) ? report.结果 : []).filter((r) => !isUnscrapedLensHit(r));
  return hits.some((r) => {
    if (r?.引擎 === 'SauceNAO') return (parseFloat(r?.相似度) || 0) >= 55;
    return Boolean(r?.标题 || (Array.isArray(r?.链接) && r.链接.length));
  });
}

function sniffMime(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return 'image/jpeg';
}

export function createImageSourceFinder({
  scriptPath = DEFAULT_SCRIPT,
  traceHub = null,
  webExplorer = null,
  cropImageFn = cropImageByBox,
  lensEgoFn = undefined,
  fetchImpl = globalThis.fetch,
  finderFn = null,
  formatFn = null,
} = {}) {
  let cachedMod = null;
  const effectiveLensFn = typeof lensEgoFn === 'function' ? lensEgoFn : (!finderFn ? searchGoogleLensWithEgo : null);

  async function loadModule() {
    if (finderFn) return { 找来源: finderFn, 说人话: formatFn };
    if (cachedMod) return cachedMod;
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`未找到找来源工具：${scriptPath}`);
    }
    cachedMod = await import(pathToFileURL(scriptPath).href);
    return cachedMod;
  }

  async function resolveBytesForCrop({ dataUrl, imageUrl, filePath }) {
    if (dataUrl) return dataUrlToImageInput(dataUrl);
    if (filePath && fs.existsSync(filePath)) {
      const buf = fs.readFileSync(filePath);
      return buf.length ? { 字节: buf, 类型: sniffMime(buf) } : null;
    }
    if (imageUrl && /^https?:\/\//i.test(imageUrl) && typeof fetchImpl === 'function') {
      try {
        ensureDomesticNoProxy();
        const res = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        return buf.length ? { 字节: buf, 类型: sniffMime(buf) } : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async function findSource({
    imageUrl = '',
    dataUrl = '',
    filePath = '',
    box2d = null,
    watermark = '',
    only = undefined,
    channel = 'direct',
    correlationId = '',
    timeoutMs = 18000,
    useLensEgo = true,
  } = {}) {
    const origInput = dataUrl ? dataUrlToImageInput(dataUrl) : (imageUrl || filePath);
    if (!origInput) {
      return { ok: false, error: 'missing_image', results: [], contextText: '' };
    }
    const cleanBox = parseBox2d(box2d);
    const cleanWatermark = String(watermark || '').trim().slice(0, 80);
    const started = Date.now();
    try {
      const mod = await loadModule();
      const opts = { only: Array.isArray(only) && only.length ? only : ['saucenao', 'iqdb', 'trace.moe', 'yandex'] };
      const runEngine = async (input) => {
        let timer;
        return Promise.race([
          mod.找来源(input, opts),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`以图搜图超时 (${timeoutMs}ms)`)), timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
      };

      const rawBytes = (cleanBox || (useLensEgo && effectiveLensFn))
        ? await resolveBytesForCrop({ dataUrl, imageUrl, filePath })
        : null;

      let croppedInput = null;
      if (cleanBox && typeof cropImageFn === 'function' && rawBytes?.字节) {
        try {
          croppedInput = await cropImageFn({ bytes: rawBytes.字节, mime: rawBytes.类型, box2d: cleanBox });
        } catch {}
      }

      const activeBytes = croppedInput?.字节 ? croppedInput : rawBytes;
      const lensPromise = (useLensEgo && effectiveLensFn && activeBytes?.字节)
        ? Promise.resolve(effectiveLensFn({ bytes: activeBytes.字节, mime: activeBytes.类型, timeoutMs: 20000 })).catch(() => null)
        : Promise.resolve(null);

      let sourceMode = 'original';
      let report;
      if (croppedInput?.字节) {
        sourceMode = 'cropped';
        report = await runEngine({ 字节: croppedInput.字节, 类型: croppedInput.类型 });
        if (!hasUsableHits(report)) {
          sourceMode = 'crop_fallback_original';
          report = await runEngine(origInput);
        }
      } else {
        report = await runEngine(origInput);
      }

      const lensRes = await lensPromise;
      if (lensRes?.ok && Array.isArray(lensRes.results) && lensRes.results.length) {
        report = {
          成功: [...(Array.isArray(report?.成功) ? report.成功 : []), 'Google Lens'],
          失败: Array.isArray(report?.失败) ? report.失败 : [],
          结果: [...lensRes.results, ...(Array.isArray(report?.结果) ? report.结果 : [])],
        };
      } else if (lensRes?.needsHuman || lensRes?.blockedPolicy) {
        report = {
          成功: Array.isArray(report?.成功) ? report.成功 : [],
          失败: [...(Array.isArray(report?.失败) ? report.失败 : []), { 引擎: 'Google Lens', 原因: lensRes.needsHuman ? '触发人机验证门禁' : '受 Google 内容策略限制' }],
          结果: Array.isArray(report?.结果) ? report.结果 : [],
        };
      }

      let watermarkText = '';
      if (cleanWatermark && !hasUsableHits(report) && webExplorer?.search) {
        try {
          const ws = await webExplorer.search({ query: cleanWatermark, limit: 4 });
          if (ws?.ok && Array.isArray(ws.results) && ws.results.length) {
            watermarkText = '\n水印线索补搜：\n' + ws.results.slice(0, 3)
              .map((r) => `- ${r.title || '网页'} ${r.url || ''}${r.snippet ? `（${String(r.snippet).slice(0, 80)}）` : ''}`)
              .join('\n');
          }
        } catch {}
      }

      const results = Array.isArray(report?.结果) ? report.结果 : [];
      const enginesOk = Array.isArray(report?.成功) ? report.成功 : [];
      const enginesFail = Array.isArray(report?.失败) ? report.失败 : [];
      const formatted = formatReport(report, formatFn);
      const modeLabel = sourceMode === 'cropped'
        ? `裁剪主体 [${cleanBox.join(',')}]`
        : sourceMode === 'crop_fallback_original'
          ? `裁剪 [${cleanBox.join(',')}] 未命中，已自动回退原图`
          : '原图';
      const wmLine = cleanWatermark ? ` · 水印线索「${cleanWatermark}」` : '';
      const contextText = [
        `【本轮以图搜图“找来源”实测结果（${modeLabel}${wmLine}；若命中相似度偏低或只是搬运站/帖子，在私域可用 [[BROWSE: 网址]] 或 [[READ_URL: 网址]] 点进去核对画师/原图；确实都没命中再直说没找到，不要贴超长搜索跳转链接）】`,
        formatted,
        watermarkText,
      ].filter(Boolean).join('\n').slice(0, 1800);

      traceHub?.record({
        correlationId,
        channel,
        stage: 'recall',
        summary: `以图搜图找来源完成（${Date.now() - started}ms · ${sourceMode}）：命中 ${results.length} 条 · 成功 ${enginesOk.join('/') || '无'}`,
        meta: { hits: results.length, enginesOk, failCount: enginesFail.length, sourceMode, cropped: Boolean(croppedInput), watermark: cleanWatermark },
      });

      return {
        ok: true, results, enginesOk, enginesFail, sourceMode,
        cropped: Boolean(croppedInput), watermark: cleanWatermark,
        summary: formatted, contextText,
      };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 140);
      traceHub?.record({
        correlationId,
        channel,
        stage: 'info',
        level: 'warn',
        summary: `以图搜图找来源失败：${msg}`,
      });
      return {
        ok: false,
        error: msg,
        results: [],
        contextText: `【以图搜图“找来源”尝试失败：${msg}。请如实告知对方当前没查成，不要凭猜测编造画师或番名。】`,
      };
    }
  }

  return { findSource, hasImageSourceIntent };
}
