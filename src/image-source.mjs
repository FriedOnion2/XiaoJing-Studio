/**
 * 以图搜图（找图片来源）适配层：复用 F:\鱼\tools\找来源.mjs 的 SauceNAO / IQDB / trace.moe / Yandex / Lens 多引擎能力。
 *
 * 与 vision.mjs 的职责分工：
 *   - vision.mjs：看懂“图里有什么”（日常对话读图、B 站多帧）
 *   - image-source.mjs：查找“这张图出自哪里”（仅在对方明确要求找来源/出处/哪部番/画师/搜图时触发）
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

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
  return r?.引擎 === 'Google Lens' || /点开看|要浏览器渲染/.test(String(r?.标题 || '')) || /google\.com(?:\.hk)?\/search\?.*vsrid=/i.test(url);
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
      if (lines.length >= 6) break;
      const sim = r.相似度 ? ` ${r.相似度}` : '';
      const detail = r.详情 ? `（${r.详情}）` : '';
      const url = Array.isArray(r.链接) && r.链接[0] ? cleanResultUrl(r.链接[0]) : '';
      lines.push(`- [${r.引擎}${sim}] ${r.标题 || '未知标题'}${detail}${url ? ` ${url}` : ''}`);
    }
  }
  return lines.join('\n');
}

export function createImageSourceFinder({
  scriptPath = DEFAULT_SCRIPT,
  traceHub = null,
  finderFn = null,
  formatFn = null,
} = {}) {
  let cachedMod = null;

  async function loadModule() {
    if (finderFn) return { 找来源: finderFn, 说人话: formatFn };
    if (cachedMod) return cachedMod;
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`未找到找来源工具：${scriptPath}`);
    }
    cachedMod = await import(pathToFileURL(scriptPath).href);
    return cachedMod;
  }

  async function findSource({
    imageUrl = '',
    dataUrl = '',
    filePath = '',
    only = undefined,
    channel = 'direct',
    correlationId = '',
    timeoutMs = 50000,
  } = {}) {
    const input = dataUrl ? dataUrlToImageInput(dataUrl) : (imageUrl || filePath);
    if (!input) {
      return { ok: false, error: 'missing_image', results: [], contextText: '' };
    }
    const started = Date.now();
    try {
      const mod = await loadModule();
      const opts = { only: Array.isArray(only) && only.length ? only : ['saucenao', 'iqdb', 'trace.moe', 'yandex'] };
      let timer;
      const report = await Promise.race([
        mod.找来源(input, opts),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`以图搜图超时 (${timeoutMs}ms)`)), timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));

      const results = Array.isArray(report?.结果) ? report.结果 : [];
      const enginesOk = Array.isArray(report?.成功) ? report.成功 : [];
      const enginesFail = Array.isArray(report?.失败) ? report.失败 : [];
      const formatted = formatReport(report, formatFn);
      const contextText = [
        '【本轮以图搜图“找来源”实测结果（只依据下方实际命中的条目与网址用人话回复；没查到就直说没找到，不要贴超长搜索跳转链接，也不要啰嗦解释哪个引擎需要浏览器渲染）】',
        formatted,
      ].join('\n').slice(0, 1800);

      traceHub?.record({
        correlationId,
        channel,
        stage: 'recall',
        summary: `以图搜图找来源完成（${Date.now() - started}ms）：命中 ${results.length} 条 · 成功 ${enginesOk.join('/') || '无'}`,
        meta: { hits: results.length, enginesOk, failCount: enginesFail.length },
      });

      return { ok: true, results, enginesOk, enginesFail, summary: formatted, contextText };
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
