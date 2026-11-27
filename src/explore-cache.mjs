/**
 * 两阶段摘要落盘模块（Spill-to-Disk 省 Token 探索）。
 *
 * 思路：
 *   - 整页原文、Ego 快照与截图落盘到 `<dataDir>/explore-cache/YYYY-MM-DD/`；
 *   - 喂给主对话/自主模型的永远是结构化精炼卡片（标题、核心摘要、3条关键事实、原文链接、本地缓存路径），
 *     将 10,000+ 字的网页正文压缩到 ~450 字，显著节省多轮上下文 Token。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function todayKey(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function safeSlug(text) {
  return String(text ?? 'page')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'page';
}

/** 从较长正文中提取高信息密度句子作为 3 条关键事实（零模型费用） */
export function extractKeyFacts(text, maxFacts = 3) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const rawSents = clean
    .split(/(?<=[。！？.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 18 && s.length <= 220);

  const facts = [];
  const seen = new Set();
  for (const s of rawSents) {
    if (/^(?:登录|注册|首页|导航|隐私政策|版权所有|cookie|copyright|sign in|subscribe)/i.test(s)) continue;
    const fp = s.slice(0, 24).toLowerCase();
    if (seen.has(fp)) continue;
    seen.add(fp);
    facts.push(s);
    if (facts.length >= maxFacts) break;
  }
  if (!facts.length && clean) facts.push(clean.slice(0, 180));
  return facts;
}

export function createExploreCache(dataDir) {
  const rootDir = path.join(dataDir, 'explore-cache');
  const shotsDir = path.join(rootDir, 'shots');
  const indexFile = path.join(rootDir, 'index.json');

  function ensureDirs() {
    fs.mkdirSync(path.join(rootDir, todayKey()), { recursive: true });
    fs.mkdirSync(shotsDir, { recursive: true });
  }

  function readIndex() {
    try {
      const arr = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function writeIndex(list) {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(indexFile, `${JSON.stringify(list.slice(-80), null, 2)}\n`, 'utf8');
  }

  function nextScreenshotPath(label = 'shot') {
    ensureDirs();
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const filename = `${safeSlug(label)}-${id}.png`;
    return { filename, fullPath: path.join(shotsDir, filename), url: `/api/explore/shot/${filename}` };
  }

  function readScreenshot(filename) {
    const clean = path.basename(String(filename ?? ''));
    if (!/^[a-z0-9\u4e00-\u9fff._-]+\.png$/i.test(clean) || clean !== filename) return null;
    const full = path.join(shotsDir, clean);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full);
  }

  /** 将抓取原文落盘，返回高压缩比结构化摘要卡片 */
  function spillAndSummarize({
    title = '(无标题)',
    url = '',
    source = 'web',
    rawText = '',
    snapshotText = '',
    links = [],
    screenshot = null,
    meta = {},
  }) {
    ensureDirs();
    const dayDir = path.join(rootDir, todayKey());
    const hash = crypto.createHash('sha1').update(`${url}|${title}|${Date.now()}`).digest('hex').slice(0, 8);
    const fileName = `${safeSlug(title)}-${hash}.md`;
    const cacheFile = path.join(dayDir, fileName);

    const fullBody = [
      `# ${title}`,
      `- URL: ${url}`,
      `- Source: ${source}`,
      `- CapturedAt: ${new Date().toISOString()}`,
      screenshot?.fullPath ? `- Screenshot: ${screenshot.fullPath}` : '',
      '',
      '## Raw Content',
      String(rawText || ''),
      snapshotText ? `\n## Interactive Snapshot\n${snapshotText}` : '',
    ].filter(Boolean).join('\n');

    fs.writeFileSync(cacheFile, fullBody, 'utf8');

    const keyFacts = extractKeyFacts(rawText || snapshotText, 3);
    const coreSummary = (keyFacts[0] || String(rawText || '').slice(0, 180)).slice(0, 200);
    const compactText = [
      `【探索卡片】${title}`,
      url ? `来源：${url}` : '',
      `核心要点：${coreSummary}`,
      ...keyFacts.map((f, i) => `${i + 1}. ${f}`),
      `原文缓存：${cacheFile}`,
    ].filter(Boolean).join('\n');

    const rawChars = fullBody.length;
    const digestChars = compactText.length;
    const savedPct = rawChars > 0 ? Math.max(0, Math.round((1 - digestChars / rawChars) * 100)) : 0;

    const record = {
      id: hash,
      at: new Date().toISOString(),
      title: String(title).slice(0, 140),
      url,
      source,
      coreSummary,
      keyFacts,
      topLinks: (links || []).slice(0, 5),
      rawChars,
      digestChars,
      savedPct,
      cacheFile,
      screenshotUrl: screenshot?.url || '',
      screenshotPath: screenshot?.fullPath || '',
      compactText,
      meta,
    };

    const idx = readIndex();
    idx.push(record);
    writeIndex(idx);
    return record;
  }

  function listRecent(limit = 20) {
    return readIndex().slice(-Math.max(1, Math.min(60, Number(limit) || 20))).reverse();
  }

  return { rootDir, shotsDir, nextScreenshotPath, readScreenshot, spillAndSummarize, listRecent };
}
