/**
 * 小鲸独立客户端 · 自由联网探索模块（零第三方依赖，内置 SSRF 护栏）。
 *
 * 能力：
 *   1. 多引擎免费搜索：360搜索 / DuckDuckGo Lite / Wikipedia API / Bing（自动中英文路由 + 相关性校验 + 5分钟缓存）；
 *   2. 网页正文阅读器：轻量 HTML 正文提取 + 可选本机 Chrome/Edge `--headless=new --dump-dom` 动态渲染（临时干净 profile，不带日常 Cookie）；
 *   3. RSS / Atom 订阅巡航：零反爬、高信噪比，支持一键拉取最新高质量文章；
 *   4. 严格 SSRF 护栏：拦截非 http/https、内网/回环/链路本地 IP，限制响应体积与输出字数防 token 膨胀。
 */
import { execFile, spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { extractHtmlImageUrls, readResponseBytesLimited, readResponseTextLimited } from './http-utils.mjs';
export { extractHtmlImageUrls, readResponseBytesLimited } from './http-utils.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WIKIMEDIA_UA = 'XiaoJingStudio/1.0 (https://github.com/FriedOnion2/XiaoJing-Studio)';
const CACHE_TTL_MS = 5 * 60 * 1000;
const DOMESTIC_NO_PROXY_HOSTS = [
  'localhost', '127.0.0.1', '::1',
  'multimedia.nt.qq.com.cn', '.qq.com', '.qpic.cn', '.gtimg.cn',
  '.bilibili.com', '.hdslb.com', '.bilivideo.com',
  '.so.com', '.sogou.com', '.baidu.com', '.bing.com',
];

export function ensureDomesticNoProxy() {
  const cur = String(process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(cur.map((s) => s.toLowerCase()));
  let changed = false;
  for (const h of DOMESTIC_NO_PROXY_HOSTS) {
    if (!seen.has(h.toLowerCase())) {
      cur.push(h);
      seen.add(h.toLowerCase());
      changed = true;
    }
  }
  if (changed) {
    const val = cur.join(',');
    process.env.NO_PROXY = val;
    process.env.no_proxy = val;
  }
}

export function decodeHtmlText(input) {
  return String(input ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = parseInt(h, 16);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = Number(d);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isPrivateOrReservedIp(ip) {
  const s = String(ip ?? '').trim().toLowerCase();
  if (!s) return true;
  if (net.isIPv4(s)) {
    const p = s.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return p[0] >= 224;
  }
  if (net.isIPv6(s)) {
    return s === '::' || s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('::ffff:127.');
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl, { lookupImpl = dns.lookup } = {}) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { throw new Error('无效的 URL 格式'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('仅允许 http/https 协议');
  if (u.username || u.password) throw new Error('禁止在 URL 中携带凭据');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('SSRF 防护：禁止访问本机或内网域名');
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error('SSRF 防护：禁止访问私网/回环 IP');
    return u;
  }
  const addrs = await lookupImpl(host, { all: true }).catch(() => []);
  if (!Array.isArray(addrs) || !addrs.length) throw new Error(`域名解析失败：${host}`);
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a.address)) throw new Error(`SSRF 防护：目标解析到内网地址 (${host})`);
  }
  return u;
}

function stripCrossOriginAuthHeaders(hdrs) {
  const clean = {};
  for (const [k, v] of Object.entries(hdrs || {})) {
    const low = k.toLowerCase();
    if (low === 'cookie' || low === 'authorization' || low === 'proxy-authorization' || low === 'x-api-key') continue;
    clean[k] = v;
  }
  return clean;
}

export async function safeFetchPublic(rawUrl, {
  fetchImpl = globalThis.fetch,
  lookupImpl = dns.lookup,
  method = 'GET',
  headers = {},
  timeoutMs = 10000,
  maxRedirects = 4,
  assertTarget,
} = {}) {
  assertTarget?.(rawUrl);
  let currentUrl = (await assertSafePublicUrl(rawUrl, { lookupImpl })).href;
  let activeHeaders = { ...(headers || {}) };
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertTarget?.(currentUrl);
    const res = await fetchImpl(currentUrl, {
      method,
      headers: activeHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    try { assertTarget?.(res.url || currentUrl); }
    catch (err) { try { await res.body?.cancel?.(); } catch {} throw err; }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      try { await res.body?.cancel?.(); } catch {}
      if (!loc) return { res, finalUrl: res.url || currentUrl };
      if (hop >= maxRedirects) throw new Error('重定向次数过多');
      const nextUrl = new URL(loc, currentUrl).href;
      assertTarget?.(nextUrl);
      const safeNext = await assertSafePublicUrl(nextUrl, { lookupImpl });
      if (safeNext.origin !== new URL(currentUrl).origin) {
        activeHeaders = stripCrossOriginAuthHeaders(activeHeaders);
      }
      currentUrl = safeNext.href;
      continue;
    }
    return { res, finalUrl: res.url || currentUrl };
  }
  throw new Error('重定向次数过多');
}


export function parseDdgHtml(html, limit = 8) {
  const rows = [];
  const seen = new Set();
  for (const m of String(html ?? '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/class=["'][^"']*\b(?:result__a|result-link)\b/i.test(m[1])) continue;
    const href = /href=["']([^"']*)["']/i.exec(m[1])?.[1] || '';
    let url = '';
    try {
      let u = new URL(decodeHtmlText(href), 'https://duckduckgo.com');
      if (u.hostname.endsWith('duckduckgo.com') && u.searchParams.has('uddg')) u = new URL(u.searchParams.get('uddg'));
      if (['http:', 'https:'].includes(u.protocol) && !/duckduckgo\.com$/i.test(u.hostname)) url = u.href;
    } catch {}
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const tail = String(html).slice(m.index + m[0].length, m.index + m[0].length + 4000);
    const snip = /class=["'][^"']*(?:result-snippet|result__snippet)[^"']*["'][^>]*>([\s\S]*?)<\/(?:td|a|div|span)>/i.exec(tail)?.[1] || '';
    rows.push({ title: decodeHtmlText(m[2]).slice(0, 180), url, snippet: decodeHtmlText(snip).slice(0, 420) });
    if (rows.length >= limit) break;
  }
  return rows;
}

export function parseSo360Html(html, limit = 8) {
  const rows = [];
  const seen = new Set();
  for (const m of String(html ?? '').matchAll(/<li\b[^>]*class=["'][^"']*\bres-list\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)) {
    const block = m[1];
    const a = /<h3[^>]*class=["'][^"']*res-title[^"']*["'][^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const rawUrl = /data-mdurl=["']([^"']+)["']/i.exec(a[1])?.[1]
      || /data-url=["']([^"']+)["']/i.exec(block)?.[1]
      || /href=["']([^"']+)["']/i.exec(a[1])?.[1]
      || '';
    let url = '';
    try {
      const u = new URL(decodeHtmlText(rawUrl));
      if (['http:', 'https:'].includes(u.protocol) && !/(?:^|\.)so\.com$|e\.so\.com|mediav\.com/i.test(u.hostname)) {
        url = u.href;
      }
    } catch {}
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = decodeHtmlText(a[2]).slice(0, 180);
    const snip = /class=["'][^"']*\b(?:res-desc|res-comm-con|res-rich)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(block)?.[1] || '';
    if (title) rows.push({ title, url, snippet: decodeHtmlText(snip).slice(0, 420) });
    if (rows.length >= limit) break;
  }
  return rows;
}

export function extractSearchQueryTerms(query) {
  const q = String(query ?? '').toLowerCase();
  const terms = [];
  for (const m of q.matchAll(/[a-z0-9]{2,}/g)) {
    if (!['the', 'and', 'for', 'with', 'how', 'what', 'rule', 'edition'].includes(m[0])) terms.push(m[0]);
  }
  if (!terms.length) {
    for (const m of q.matchAll(/[a-z0-9]{2,}/g)) terms.push(m[0]);
  }
  for (const m of q.matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const s = m[0];
    if (s.length <= 3) terms.push(s);
    for (let i = 0; i < s.length - 1; i += 1) terms.push(s.slice(i, i + 2));
  }
  return [...new Set(terms)];
}

export function isSearchBatchRelevant(query, results) {
  if (!Array.isArray(results) || !results.length) return false;
  const terms = extractSearchQueryTerms(query);
  if (!terms.length) return true;
  const haystack = results.map((r) => `${r.title || ''} ${r.snippet || ''} ${r.url || ''}`).join(' ').toLowerCase();
  return terms.some((t) => haystack.includes(t));
}

export function parseRssOrAtom(xml, limit = 12) {
  const raw = String(xml ?? '');
  const items = [];
  const getTag = (block, name) => decodeHtmlText(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block)?.[1] || '');
  for (const m of raw.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const url = getTag(m[1], 'link');
    const title = getTag(m[1], 'title');
    if (title || url) {
      items.push({ title: title.slice(0, 180), url, snippet: getTag(m[1], 'description').slice(0, 420), pubDate: getTag(m[1], 'pubDate') });
    }
    if (items.length >= limit) return items;
  }
  for (const m of raw.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const link = /<link\b[^>]*href=["']([^"']+)["']/i.exec(m[1])?.[1] || getTag(m[1], 'link');
    const title = getTag(m[1], 'title');
    const summary = getTag(m[1], 'summary') || getTag(m[1], 'content');
    if (title || link) {
      items.push({ title: title.slice(0, 180), url: decodeHtmlText(link), snippet: summary.slice(0, 420), pubDate: getTag(m[1], 'updated') || getTag(m[1], 'published') });
    }
    if (items.length >= limit) break;
  }
  return items;
}

function cleanExtractedHtmlToText(htmlFragment) {
  const withBreaks = String(htmlFragment ?? '')
    .replace(/<(?:script|style|noscript|nav|header|footer|aside|form|svg|template)\b[\s\S]*?<\/(?:script|style|noscript|nav|header|footer|aside|form|svg|template)>/gi, '\n')
    .replace(/<div\b[^>]*class=["'][^"']*(?:vector-(?:header|main-menu|page-tools|appearance|pinnable|toc|dropdown)|mw-jump-link|mw-editsection|navbox|catlinks|reflist|ambox|hatnote|shortdescription|toc|sidebar|breadcrumb|cookie|banner|recommend|related-list)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '\n')
    .replace(/<table\b[^>]*class=["'][^"']*(?:ambox|navbox|metadata|mbox-small|vertical-navbox)[^"']*["'][^>]*>[\s\S]*?<\/table>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|dd|dt)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');

  const lines = withBreaks
    .split(/\n+/)
    .map((line) => decodeHtmlText(line))
    .map((line) => line.replace(/\[\s*(?:edit|编辑)\s*\]/gi, '').replace(/\s+/g, ' ').trim())
    .filter((line) => {
      if (!line) return false;
      if (/^(?:Jump to content|Main menu|Personal tools|Appearance|Toggle the table of contents|Donate|Create account|Log in|Edit links|Tools|Move to sidebar|hide|Actions|General|Print\/export|In other projects)$/i.test(line)) return false;
      if (/^(?:This page always uses small font size|Width The content is as wide as possible|Color This page is always in light mode|From Wikipedia, the free encyclopedia|维基百科，自由的百科全书|首页|登录|注册|投稿|客服|顶部)/i.test(line) && line.length < 180) return false;
      if (/^Want to learn how to successfully edit Wikipedia\?/i.test(line)) return false;
      if (/^(?:\d+\s*(?:languages|种语言)\b|此条目(?:需要补充更多|可参照|介绍的是)|致使用者：请搜索一下条目的标题)/i.test(line) && line.length < 280) return false;
      return true;
    });
  return lines.join('\n').trim();
}

export function extractReadablePage(html, baseUrl = '', maxChars = 3500) {
  const raw = String(html ?? '');
  const title = decodeHtmlText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] || '').slice(0, 180);
  const metaDesc = decodeHtmlText(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(raw)?.[1] || '');
  const mwIdx = raw.search(/id=["']mw-content-text["']/i);
  let bodyHtml = '';
  if (mwIdx >= 0) {
    const afterMw = raw.slice(mwIdx);
    const endMarker = afterMw.search(/<div\b[^>]*class=["'][^"']*\b(?:printfooter|catlinks)\b/i);
    bodyHtml = endMarker > 200 ? afterMw.slice(0, endMarker) : afterMw;
  } else {
    const articleMatches = [...raw.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
    const best = articleMatches.sort((a, b) => b[2].length - a[2].length)[0];
    bodyHtml = (best && best[2].length >= 240)
      ? best[2]
      : (/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(raw)?.[1] || raw);
  }
  const text = cleanExtractedHtmlToText(bodyHtml);
  const looksEmptySpa = text.length < 180 && /<div\s+id=["'](?:app|root|__next)["']/i.test(raw);
  const links = [];
  const seen = new Set();
  if (baseUrl) {
    for (const m of bodyHtml.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const label = decodeHtmlText(m[2]).slice(0, 80);
      if (label.length < 4) continue;
      try {
        const u = new URL(m[1], baseUrl);
        if (!['http:', 'https:'].includes(u.protocol) || seen.has(u.href)) continue;
        seen.add(u.href);
        links.push({ text: label, url: u.href });
        if (links.length >= 12) break;
      } catch {}
    }
  }
  return {
    title: title || '(无标题)',
    description: metaDesc.slice(0, 300),
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
    totalChars: text.length,
    looksEmptySpa,
    links,
  };
}

export function findEgoBrowser() {
  const candidates = [
    process.env.EGO_BROWSER_BIN,
    path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser');
    if (fs.existsSync(full)) return full;
  }
  return '';
}

function findHeadlessBrowser() {
  for (const p of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export async function renderWithEgoBrowser(url, { waitMs = 3000, timeoutMs = 35000, lookupImpl = dns.lookup } = {}) {
  const safeInitial = await assertSafePublicUrl(url, { lookupImpl });
  const egoBin = findEgoBrowser();
  if (!egoBin) throw new Error('未检测到本机 ego-browser');
  const marker = '__XJ_EGO_RESULT__';
  const script = [
    `const isBlockedHost = (h) => {`,
    `  const host = String(h || '').toLowerCase().replace(/^\\[|\\]$/g, '');`,
    `  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;`,
    `  if (/^(127\\.|10\\.|0\\.|169\\.254\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.|100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.)/.test(host)) return true;`,
    `  if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;`,
    `  return false;`,
    `};`,
    `const task = await taskSpace("xj-read-" + Date.now());`,
    `try {`,
    `  const page = task.page("p1");`,
    `  if (typeof page.route === 'function') {`,
    `    await page.route('**/*', (route) => {`,
    `      try {`,
    `        const reqUrl = new URL(route.request().url());`,
    `        if (!['http:', 'https:'].includes(reqUrl.protocol) || isBlockedHost(reqUrl.hostname)) return route.abort();`,
    `      } catch { return route.abort(); }`,
    `      return route.continue();`,
    `    });`,
    `  }`,
    `  await page.goto(${JSON.stringify(safeInitial.href)});`,
    `  await new Promise((r) => setTimeout(r, ${Math.max(500, Math.min(8000, Number(waitMs) || 2500))}));`,
    `  const data = await page.evaluate(() => ({`,
    `    finalUrl: String(location.href || ''),`,
    `    title: document.title || '',`,
    `    html: document.documentElement ? document.documentElement.outerHTML.slice(0, 1200000) : '',`,
    `    text: document.body ? (document.body.innerText || '').slice(0, 12000) : '',`,
    `  }));`,
    `  console.log(${JSON.stringify(marker)} + JSON.stringify(data));`,
    `} finally {`,
    `  try { await task.finish({ keep: [] }); } catch {}`,
    `}`,
  ].join('\n');

  const parsed = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(egoBin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('ego-browser 渲染超时'));
    }, Math.max(8000, Number(timeoutMs) || 35000));

    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`ego-browser 启动失败：${err.message}`));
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
          return resolve(JSON.parse(line));
        } catch {}
      }
      reject(new Error(`ego-browser 退出 (${code})：${(stderr || stdout).trim().slice(0, 180)}`));
    });
    try {
      child.stdin?.write(`${script}\n`, 'utf8');
      child.stdin?.end();
    } catch {}
  });
  if (parsed?.finalUrl) {
    await assertSafePublicUrl(parsed.finalUrl, { lookupImpl });
  }
  return parsed?.html || `<html><head><title>${parsed?.title || ''}</title></head><body>${parsed?.text || ''}</body></html>`;
}

export function findExistingDomainProfile(hostname, { autonomousDir = '', dataDir = '' } = {}) {
  const safeHost = String(hostname || '').toLowerCase().replace(/[^a-z0-9.-]/g, '_');
  if (!safeHost) return '';
  const candidates = [
    autonomousDir ? path.join(autonomousDir, 'browser-profiles', safeHost) : '',
    dataDir ? path.join(dataDir, 'browser-profiles', safeHost) : '',
    path.join(os.homedir(), 'AppData', 'LocalLow', 'XiaoJingStudio', 'browser-profiles', safeHost),
    // 若无单域专属档案，则自动复用小鲸本机常驻共享登录档案（仅限本机 data/，绝不上传）
    dataDir ? path.join(dataDir, 'browser-profiles', 'xiaojing-shared') : '',
    path.join(os.homedir(), 'AppData', 'LocalLow', 'XiaoJingStudio', 'browser-profiles', 'xiaojing-shared'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).some((n) => !/^Crashpad/i.test(n))) return dir;
    } catch {}
  }
  return '';
}

function loadBiliReadOnlyHeaders(home = os.homedir()) {
  try {
    const file = path.join(home, '.dsh', 'surfcore', 'bili', 'credentials.json');
    if (!fs.existsSync(file)) return null;
    const cred = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const cookie = [
      cred.sessdata ? `SESSDATA=${cred.sessdata}` : '',
      cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
      cred.buvid3 ? `buvid3=${cred.buvid3}` : '',
    ].filter(Boolean).join('; ');
    if (!cookie) return null;
    return {
      cookie,
      referer: 'https://www.bilibili.com/',
      origin: 'https://www.bilibili.com',
    };
  } catch {
    return null;
  }
}

export async function renderDomHeadless(url, { waitMs = 4000, timeoutMs = 20000, profileDir = '', lookupImpl = dns.lookup } = {}) {
  const safeInitial = await assertSafePublicUrl(url, { lookupImpl });
  const browser = findHeadlessBrowser();
  if (!browser) throw new Error('未检测到本机 Chrome/Edge，无法执行 JS 动态渲染');
  const isPersistent = Boolean(profileDir && fs.existsSync(profileDir));
  const useDir = isPersistent ? profileDir : fs.mkdtempSync(path.join(os.tmpdir(), 'xj-browse-'));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--host-resolver-rules=MAP localhost ~NOTFOUND, MAP *.localhost ~NOTFOUND, MAP *.local ~NOTFOUND, MAP *.internal ~NOTFOUND, MAP metadata.google.internal ~NOTFOUND',
    `--user-data-dir=${useDir}`,
    `--virtual-time-budget=${Math.max(1000, Math.min(12000, Number(waitMs) || 4000))}`,
    '--dump-dom', safeInitial.href,
  ];
  return new Promise((resolve, reject) => {
    execFile(browser, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (!isPersistent) {
        try { fs.rmSync(useDir, { recursive: true, force: true }); } catch {}
      }
      if (err) {
        if (isPersistent) {
          // 若持久档案正好被可见验证窗口占用，降级用临时档案尝试读取
          return renderDomHeadless(safeInitial.href, { waitMs, timeoutMs, profileDir: '', lookupImpl }).then(resolve, reject);
        }
        return reject(new Error(`无头渲染失败：${String(err.message || err).slice(0, 160)}`));
      }
      resolve(String(stdout ?? ''));
    });
  });
}

export function createWebExplorer(configStore, traceHub, {
  fetchImpl = globalThis.fetch,
  lookupImpl = dns.lookup,
  renderImpl = null,
  egoRenderImpl = null,
} = {}) {
  const cache = new Map();

  const request = async (url, options, assertTarget) => assertTarget
    ? (await safeFetchPublic(url, { ...options, fetchImpl, lookupImpl, assertTarget, timeoutMs: 8000 })).res
    : fetchImpl(url, options);
  async function search({ query, maxResults = 8, preferred = 'auto', assertTarget } = {}) {
    ensureDomesticNoProxy();
    const q = String(query ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 220);
    assertTarget?.({ query: q });
    const fetchSearch = (url, options) => request(url, options, assertTarget);
    if (!q) throw new Error('搜索关键词不能为空');
    const cap = Math.max(1, Math.min(25, Number(maxResults) || 8));
    const cacheKey = `${preferred}|${cap}|${q}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return structuredClone(hit.data);

    const hasHan = /[\u3400-\u9fff]/.test(q);
    const defaultOrder = hasHan ? ['so360', 'ddg', 'wikipedia', 'bing'] : ['ddg', 'so360', 'wikipedia', 'bing'];
    const backends = preferred !== 'auto' ? [preferred, ...defaultOrder] : defaultOrder;
    const uniqueOrder = [...new Set(backends)];
    const errors = [];

    for (const engine of uniqueOrder) {
      try {
        let results = [];
        if (engine === 'so360') {
          const res = await fetchSearch(`https://www.so.com/s?q=${encodeURIComponent(q)}`, {
            headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          results = parseSo360Html(await res.text(), cap);
        } else if (engine === 'bing') {
          const host = hasHan ? 'cn.bing.com' : 'www.bing.com';
          const res = await fetchSearch(`https://${host}/search?format=rss&q=${encodeURIComponent(q)}`, {
            headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          results = parseRssOrAtom(await res.text(), cap);
        } else if (engine === 'ddg') {
          const tryDdg = async (u) => {
            const res = await fetchSearch(u, {
              headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
              signal: AbortSignal.timeout(8000),
            });
            if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);
            const html = await res.text();
            if (res.status === 202 || /anomaly-modal|challenge-form|unusual traffic/i.test(html)) throw new Error('触发反爬验证');
            return parseDdgHtml(html, cap);
          };
          try {
            results = await tryDdg(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`);
          } catch (liteErr) {
            if (!/反爬|202/.test(String(liteErr?.message || ''))) throw liteErr;
            results = await tryDdg(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`);
          }
        } else if (engine === 'wikipedia') {
          const lang = hasHan ? 'zh' : 'en';
          const res = await fetchSearch(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${cap}&format=json&utf8=1`, {
            headers: { 'user-agent': WIKIMEDIA_UA },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = await res.json();
          results = (j?.query?.search || []).slice(0, cap).map((it) => ({
            title: String(it.title || ''),
            url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(it.title || '').replaceAll(' ', '_'))}`,
            snippet: decodeHtmlText(it.snippet || '').slice(0, 420),
          }));
        }
        if (!results.length) throw new Error('无解析结果');
        if (engine !== 'wikipedia' && !isSearchBatchRelevant(q, results)) {
          throw new Error('结果与关键词不相关（疑为串台/广告页）');
        }
        assertTarget?.({ query: q });
        const data = { ok: true, query: q, engine, results, fallbackErrors: errors };
        cache.set(cacheKey, { at: Date.now(), data });
        if (cache.size > 48) cache.delete(cache.keys().next().value);
        traceHub?.record({ channel: 'system', stage: 'info', summary: `联网搜索 (${engine})「${q.slice(0, 40)}」命中 ${results.length} 条` });
        return data;
      } catch (err) {
        if (err.code === 'EXPLORATION_STOPPED') throw err;
        errors.push(`${engine}: ${String(err?.message || err).slice(0, 80)}`);
      }
    }
    throw new Error(`联网搜索暂不可用（${errors.join('；')}）`);
  }

  async function readPage({ url, renderJs = false, engine = 'auto', maxChars = 8000, autoEgoFallback = true, allowAuthenticated = true, assertTarget } = {}) {
    assertTarget?.(url);
    ensureDomesticNoProxy();
    const safeUrl = await assertSafePublicUrl(url, { lookupImpl });
    const xStatusMatch = /^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)$/i.test(safeUrl.hostname)
      ? /^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/.exec(safeUrl.pathname)
      : null;
    if (xStatusMatch) {
      try {
        const fxUrl = `https://api.fxtwitter.com/${encodeURIComponent(xStatusMatch[1])}/status/${xStatusMatch[2]}`;
        const fxRes = await request(fxUrl, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(9000) }, assertTarget);
        if (fxRes.ok) {
          const j = await fxRes.json().catch(() => null);
          const tw = j?.tweet;
          if (tw) {
            const imgs = (tw.media?.photos || []).map((p) => p?.url).filter(Boolean).slice(0, 2);
            const author = `${tw.author?.name || xStatusMatch[1]} (@${tw.author?.screen_name || xStatusMatch[1]})`;
            const body = [
              `作者：${author}`,
              tw.created_at ? `时间：${tw.created_at}` : '',
              `正文：${String(tw.text || '').trim()}`,
              `互动：赞 ${tw.likes ?? 0} · 转 ${tw.retweets ?? 0} · 评 ${tw.replies ?? 0}`,
              imgs.length ? `配图：${imgs.join(' ')}` : '',
            ].filter(Boolean).join('\n').slice(0, maxChars);
            traceHub?.record({ channel: 'system', stage: 'info', summary: `网页阅读 (fxtwitter)：${author} 推文（${body.length}字）` });
            return { ok: true, url: safeUrl.href, mode: 'fxtwitter', images: imgs, usedProfile: false, usedEgo: false, title: `${author} 的 X 帖子`, text: body, links: imgs };
          }
        }
      } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
    }
    const wikiMatch = /^([a-z-]{2,12})\.wikipedia\.org$/i.exec(safeUrl.hostname)
      ? /^\/wiki\/([^#?]+)$/i.exec(safeUrl.pathname)
      : null;
    if (wikiMatch) {
      let wikiTitle = wikiMatch[1];
      try { wikiTitle = decodeURIComponent(wikiTitle); } catch {}
      const isSpecialWiki = /^(?:Main_Page|Wikipedia:|Special:|Category:|File:|Help:|Talk:|Portal:|Template:|User:|Module:|Draft:|MediaWiki:|首页|Special%3A)/i.test(wikiTitle);
      if (wikiTitle && !isSpecialWiki) {
        try {
          const lang = safeUrl.hostname.split('.')[0].toLowerCase();
          const apiUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts|pageimages&explaintext=1&exsectionformat=plain&pithumbsize=800&redirects=1&format=json&titles=${encodeURIComponent(wikiTitle)}`;
          const wRes = await request(apiUrl, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(9000) }, assertTarget);
          if (wRes.ok) {
            const wj = await wRes.json().catch(() => null);
            const pages = wj?.query?.pages ? Object.values(wj.query.pages) : [];
            const wp = pages.find((p) => p && !p.missing && String(p.extract || '').trim().length >= 120);
            if (wp) {
              const cleanExtract = String(wp.extract || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
              const thumb = wp.thumbnail?.source ? [wp.thumbnail.source] : [];
              const finalTitle = `${String(wp.title || wikiTitle).replace(/_/g, ' ')} - Wikipedia`;
              const clipped = cleanExtract.slice(0, maxChars);
              traceHub?.record({ channel: 'system', stage: 'info', summary: `网页阅读 (wikipedia_api)：${finalTitle.slice(0, 40)}（${clipped.length}字${thumb.length ? ` · ${thumb.length}图` : ''}）` });
              return {
                ok: true,
                url: safeUrl.href,
                mode: 'wikipedia_api',
                images: thumb,
                usedProfile: false,
                usedEgo: false,
                title: finalTitle,
                description: cleanExtract.slice(0, 260),
                text: clipped,
                truncated: cleanExtract.length > maxChars,
                totalChars: cleanExtract.length,
                looksEmptySpa: false,
                links: [],
              };
            }
          }
        } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
      }
    }
    const cfg = configStore?.load?.() || {};
    const existingProfile = allowAuthenticated
      ? findExistingDomainProfile(safeUrl.hostname, {
        autonomousDir: cfg.paths?.autonomousDir || '',
        dataDir: configStore?.dataDir || '',
      })
      : '';
    const isBiliDomain = safeUrl.hostname === 'bilibili.com' || safeUrl.hostname.endsWith('.bilibili.com');
    const biliHeaders = (allowAuthenticated && isBiliDomain) ? loadBiliReadOnlyHeaders() : null;
    const canUseEgo = allowAuthenticated && Boolean(egoRenderImpl || findEgoBrowser());

    async function tryEgoOrHeadless(preferProfile = false, targetHref = safeUrl.href) {
      let renderHref = targetHref;
      try {
        const pre = await safeFetchPublic(targetHref, {
          fetchImpl,
          lookupImpl,
          assertTarget,
          headers: { 'user-agent': UA },
          timeoutMs: 6000,
          method: 'HEAD',
        });
        if (pre?.finalUrl) renderHref = pre.finalUrl;
      } catch (err) {
        if (err.code === 'EXPLORATION_STOPPED' || /拒绝访问|仅允许|无法解析|重定向次数过多/.test(String(err?.message || ''))) throw err;
      }
      assertTarget?.(renderHref);
      if (preferProfile && existingProfile) {
        try {
          return { html: await (renderImpl || renderDomHeadless)(renderHref, { profileDir: existingProfile, lookupImpl }), mode: 'headless_profile' };
        } catch {}
      }
      if (canUseEgo) {
        assertTarget?.(renderHref);
        try {
          return { html: await (egoRenderImpl || renderWithEgoBrowser)(renderHref, { lookupImpl }), mode: 'ego_browser' };
        } catch (err) {
          if (engine === 'ego') throw err;
        }
      }
      assertTarget?.(renderHref);
      if (existingProfile) {
        return { html: await (renderImpl || renderDomHeadless)(renderHref, { profileDir: existingProfile, lookupImpl }), mode: 'headless_profile' };
      }
      return { html: await (renderImpl || renderDomHeadless)(renderHref, { lookupImpl }), mode: 'headless_js' };
    }

    let html = '';
    let mode = 'http';
    let looksJsShell = false;
    if (allowAuthenticated && (renderJs || engine === 'ego')) {
      const rendered = await tryEgoOrHeadless(engine !== 'ego' && Boolean(existingProfile));
      html = rendered.html;
      mode = rendered.mode;
    } else if (renderJs && renderImpl) {
      html = await renderImpl(safeUrl.href);
      mode = 'headless_js';
    } else {
      const headers = {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        ...(biliHeaders || {}),
      };
      let httpErr = null;
      let resolvedHref = safeUrl.href;
      try {
        const fetched = await safeFetchPublic(safeUrl.href, { fetchImpl, lookupImpl, headers, timeoutMs: 15000, assertTarget });
        resolvedHref = fetched.finalUrl || safeUrl.href;
        const res = fetched.res;
        if (!res.ok) {
          httpErr = new Error(`抓取失败 HTTP ${res.status}`);
          httpErr.status = res.status;
        } else {
          const buf = await readResponseBytesLimited(res, 1_500_000);
          html = buf.toString('utf8');
          if (biliHeaders) mode = 'http_bili_auth';
        }
      } catch (err) {
        httpErr = err;
      }

      if (httpErr) {
        if (httpErr.code === 'EXPLORATION_STOPPED' || /SSRF/i.test(String(httpErr?.message || ''))) throw httpErr;
        if ((httpErr.status === 401 || httpErr.status === 403) && existingProfile) {
          const rendered = await tryEgoOrHeadless(true);
          html = rendered.html;
          mode = rendered.mode;
        } else if (autoEgoFallback && canUseEgo) {
          const rendered = await tryEgoOrHeadless(false);
          html = rendered.html;
          mode = `${rendered.mode}_fallback`;
        } else {
          throw httpErr;
        }
      } else {
        const quickPage = extractReadablePage(html, safeUrl.href, maxChars);
        assertTarget?.(quickPage);
        const looksLoginWall = quickPage.text.length < 600 && /请先登录|登录后|验证码|verify you are human/i.test(html);
        looksJsShell = quickPage.text.length < 220 && /<script\b/i.test(html);
        if (looksLoginWall && existingProfile) {
          try {
            const rendered = await tryEgoOrHeadless(true);
            html = rendered.html;
            mode = rendered.mode;
          } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
        } else if (autoEgoFallback && canUseEgo && (looksJsShell || looksLoginWall)) {
          try {
            const rendered = await tryEgoOrHeadless(false);
            if (rendered.html) {
              html = rendered.html;
              mode = `${rendered.mode}_fallback`;
            }
          } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
        }
      }
    }
    const page = extractReadablePage(html, safeUrl.href, maxChars);
    assertTarget?.(page);
    const images = extractHtmlImageUrls(html, safeUrl.href, 4);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `网页阅读 (${mode})：${page.title.slice(0, 40)}（${page.text.length}字${images.length ? ` · ${images.length}图` : ''}）` });
    return { ok: true, url: safeUrl.href, mode, images, ...(looksJsShell && mode === 'http' ? { looksJsShell: true } : {}), usedProfile: Boolean(mode === 'headless_profile'), usedEgo: mode.startsWith('ego_browser'), ...page };
  }

  async function readRss({ url, limit = 15, assertTarget } = {}) {
    assertTarget?.(url);
    const safeUrl = await assertSafePublicUrl(url, { lookupImpl });
    const { res, finalUrl } = await safeFetchPublic(safeUrl.href, { fetchImpl, lookupImpl, headers: { 'user-agent': UA }, timeoutMs: 12000, assertTarget });
    if (!res.ok) throw new Error(`RSS 拉取失败 HTTP ${res.status}`);
    const xml = (await readResponseBytesLimited(res, 1_500_000)).toString('utf8');
    const items = parseRssOrAtom(xml, Math.max(1, Math.min(40, Number(limit) || 15)));
    return { ok: true, url: finalUrl || safeUrl.href, count: items.length, items };
  }

  return {
    search,
    readPage,
    readRss,
    hasHeadlessBrowser: () => Boolean(findHeadlessBrowser()),
    hasEgoBrowser: () => Boolean(findEgoBrowser()),
    egoBrowserPath: () => findEgoBrowser(),
  };
}
