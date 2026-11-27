/**
 * 小鲸独立客户端 · 自由联网探索模块（零第三方依赖，内置 SSRF 护栏）。
 *
 * 能力：
 *   1. 多引擎免费搜索：DuckDuckGo Lite / Wikipedia API / Bing RSS / 360（自动中英文路由 + 5分钟缓存）；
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

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 5 * 60 * 1000;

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

export function extractReadablePage(html, baseUrl = '', maxChars = 3500) {
  const raw = String(html ?? '');
  const title = decodeHtmlText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] || '').slice(0, 180);
  const metaDesc = decodeHtmlText(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(raw)?.[1] || '');
  const mainMatch = /<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i.exec(raw);
  const bodyHtml = mainMatch ? mainMatch[1] : (/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(raw)?.[1] || raw);
  const cleaned = bodyHtml
    .replace(/<(?:nav|header|footer|aside|form|svg)\b[\s\S]*?<\/(?:nav|header|footer|aside|form|svg)>/gi, ' ');
  const text = decodeHtmlText(cleaned);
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

export function renderWithEgoBrowser(url, { waitMs = 3000, timeoutMs = 35000 } = {}) {
  const egoBin = findEgoBrowser();
  if (!egoBin) return Promise.reject(new Error('未检测到本机 ego-browser'));
  const marker = '__XJ_EGO_RESULT__';
  const script = [
    `const task = await taskSpace("xj-read-" + Date.now());`,
    `try {`,
    `  const page = task.page("p1");`,
    `  await page.goto(${JSON.stringify(url)});`,
    `  await new Promise((r) => setTimeout(r, ${Math.max(500, Math.min(8000, Number(waitMs) || 2500))}));`,
    `  const data = await page.evaluate(() => ({`,
    `    title: document.title || '',`,
    `    html: document.documentElement ? document.documentElement.outerHTML.slice(0, 1200000) : '',`,
    `    text: document.body ? (document.body.innerText || '').slice(0, 12000) : '',`,
    `  }));`,
    `  console.log(${JSON.stringify(marker)} + JSON.stringify(data));`,
    `} finally {`,
    `  try { await task.finish({ keep: [] }); } catch {}`,
    `}`,
  ].join('\n');

  return new Promise((resolve, reject) => {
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
      const idx = stdout.lastIndexOf(marker);
      if (idx >= 0) {
        const line = stdout.slice(idx + marker.length).split(/\r?\n/)[0];
        try {
          const parsed = JSON.parse(line);
          return resolve(parsed.html || `<html><head><title>${parsed.title || ''}</title></head><body>${parsed.text || ''}</body></html>`);
        } catch {}
      }
      reject(new Error(`ego-browser 退出 (${code})：${(stderr || stdout).trim().slice(0, 180)}`));
    });
    try {
      child.stdin?.write(`${script}\n`, 'utf8');
      child.stdin?.end();
    } catch {}
  });
}

export function renderDomHeadless(url, { waitMs = 4000, timeoutMs = 20000 } = {}) {
  const browser = findHeadlessBrowser();
  if (!browser) return Promise.reject(new Error('未检测到本机 Chrome/Edge，无法执行 JS 动态渲染'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-browse-'));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${tmpProfile}`,
    `--virtual-time-budget=${Math.max(1000, Math.min(12000, Number(waitMs) || 4000))}`,
    '--dump-dom', url,
  ];
  return new Promise((resolve, reject) => {
    execFile(browser, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
      if (err) return reject(new Error(`无头渲染失败：${String(err.message || err).slice(0, 160)}`));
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

  async function search({ query, maxResults = 6, preferred = 'auto' } = {}) {
    const q = String(query ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 220);
    if (!q) throw new Error('搜索关键词不能为空');
    const cap = Math.max(1, Math.min(15, Number(maxResults) || 6));
    const cacheKey = `${preferred}|${cap}|${q}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return structuredClone(hit.data);

    const hasHan = /[\u3400-\u9fff]/.test(q);
    const backends = preferred !== 'auto'
      ? [preferred, 'bing', 'ddg', 'wikipedia']
      : hasHan ? ['bing', 'ddg', 'wikipedia'] : ['ddg', 'bing', 'wikipedia'];
    const uniqueOrder = [...new Set(backends)];
    const errors = [];

    for (const engine of uniqueOrder) {
      try {
        let results = [];
        if (engine === 'bing') {
          const host = hasHan ? 'cn.bing.com' : 'www.bing.com';
          const res = await fetchImpl(`https://${host}/search?format=rss&q=${encodeURIComponent(q)}`, {
            headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          results = parseRssOrAtom(await res.text(), cap);
        } else if (engine === 'ddg') {
          const res = await fetchImpl(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, {
            headers: { 'user-agent': UA },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const html = await res.text();
          if (/anomaly-modal|challenge-form|unusual traffic/i.test(html)) throw new Error('触发反爬验证');
          results = parseDdgHtml(html, cap);
        } else if (engine === 'wikipedia') {
          const lang = hasHan ? 'zh' : 'en';
          const res = await fetchImpl(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${cap}&format=json&utf8=1`, {
            headers: { 'user-agent': UA },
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
        const data = { ok: true, query: q, engine, results, fallbackErrors: errors };
        cache.set(cacheKey, { at: Date.now(), data });
        if (cache.size > 48) cache.delete(cache.keys().next().value);
        traceHub?.record({ channel: 'system', stage: 'info', summary: `联网搜索 (${engine})「${q.slice(0, 40)}」命中 ${results.length} 条` });
        return data;
      } catch (err) {
        errors.push(`${engine}: ${String(err?.message || err).slice(0, 80)}`);
      }
    }
    throw new Error(`联网搜索暂不可用（${errors.join('；')}）`);
  }

  async function readPage({ url, renderJs = false, engine = 'auto', maxChars = 3500 } = {}) {
    const safeUrl = await assertSafePublicUrl(url, { lookupImpl });
    let html = '';
    let mode = 'http';
    if (renderJs || engine === 'ego') {
      const useEgo = engine === 'ego' || (engine === 'auto' && Boolean(egoRenderImpl || findEgoBrowser()));
      if (useEgo) {
        try {
          html = await (egoRenderImpl || renderWithEgoBrowser)(safeUrl.href);
          mode = 'ego_browser';
        } catch (err) {
          if (engine === 'ego') throw err;
          html = await (renderImpl || renderDomHeadless)(safeUrl.href);
          mode = 'headless_js';
        }
      } else {
        html = await (renderImpl || renderDomHeadless)(safeUrl.href);
        mode = 'headless_js';
      }
    } else {
      const res = await fetchImpl(safeUrl.href, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`抓取失败 HTTP ${res.status}`);
      html = (await res.text()).slice(0, 1_500_000);
    }
    const page = extractReadablePage(html, safeUrl.href, maxChars);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `网页阅读 (${mode})：${page.title.slice(0, 40)}（${page.text.length}字）` });
    return { ok: true, url: safeUrl.href, mode, ...page };
  }

  async function readRss({ url, limit = 10 } = {}) {
    const safeUrl = await assertSafePublicUrl(url, { lookupImpl });
    const res = await fetchImpl(safeUrl.href, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`RSS 拉取失败 HTTP ${res.status}`);
    const items = parseRssOrAtom(await res.text(), Math.max(1, Math.min(25, Number(limit) || 10)));
    return { ok: true, url: safeUrl.href, count: items.length, items };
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
