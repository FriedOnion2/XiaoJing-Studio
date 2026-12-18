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

const BOILERPLATE_SENT_RE = new RegExp([
  '^(?:登录|注册|首页|导航|隐私政策|版权所有|cookie|copyright|sign in|subscribe|log in|create account|donate)',
  'Jump to content',
  'This page always uses small font size',
  'The content is as wide as possible for your browser window',
  'This page is always in light mode',
  'Personal tools\\s+Donate',
  'Want to learn how to successfully edit Wikipedia',
  'A request that this article be renamed',
  'Please do not move this article until',
  '\\b\\d+\\s*(?:languages|种语言)\\b[\\s\\S]{0,180}(?:Edit links|编辑链接)',
  '此条目(?:需要补充更多|可参照|含有|可能包含)',
  '请协助补充多方面|无法查证的内容可能会|致使用者：请搜索一下条目的标题|请勿直接提交机械翻译',
  '提示\\s*[:：]\\s*此条目的主题不是|关于其他含有.{0,24}请见',
  '综合排序\\s+最多播放|分区筛选维护升级|商务合作\\s*[:：]|关注我，看懂别人',
  '这里记录每周值得分享的科技内容|本周刊开源.*欢迎投稿|《谁在招人》|封面图.*(?:建筑|文化馆|艺术馆)',
].join('|'), 'i');

export function isBoilerplateSentence(sentence) {
  const s = String(sentence ?? '').trim();
  if (!s) return true;
  if (BOILERPLATE_SENT_RE.test(s)) return true;
  // 连续 3 个以上视频时长码（如 02:09 ... 01:45 ... 02:02）属于侧边栏/推荐视频列表
  const timecodes = s.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g);
  if (timecodes && timecodes.length >= 3) return true;
  // 纯标题合集/语言名罗列（空格占比或短词极多，几乎没有谓语/标点）
  if (s.length >= 90 && !/[，。！？；：,.!?;:]/.test(s) && s.split(/\s+/).length >= 14) return true;
  return false;
}

function extractTitleTokens(title = '') {
  const clean = String(title ?? '')
    .replace(/\s*[-–—|｜_]\s*(?:Wikipedia|维基百科.*|哔哩哔哩.*|bilibili.*|GitHub.*)$/i, '')
    .toLowerCase();
  const out = [];
  for (const m of clean.matchAll(/[a-z0-9]{2,}/g)) {
    if (!['the', 'and', 'for', 'with', 'from', 'singer', 'page', 'wiki'].includes(m[0])) out.push(m[0]);
  }
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const w = m[0];
    if (w.length <= 4) out.push(w);
    else {
      for (let i = 0; i <= w.length - 2 && out.length < 16; i += 2) out.push(w.slice(i, i + 2));
    }
  }
  return [...new Set(out)].slice(0, 12);
}

/** 从较长正文中过滤页面壳子并提取高信息密度句子作为关键事实（零模型费用） */
export function extractKeyFacts(text, maxFacts = 3, { title = '' } = {}) {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  if (!raw) return [];
  // 切掉明显串台的顺链尾注，避免顺链搜索页反客为主
  const mainBody = raw.split(/\n+---\s*顺链延伸阅读：/)[0] || raw;
  const rawChunks = mainBody
    .split(/\n+/)
    .flatMap((para) => para.trim().split(/(?<=[。！？.!?])\s+/))
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const candidates = [];
  const seen = new Set();
  const titleTokens = extractTitleTokens(title);
  for (let i = 0; i < rawChunks.length; i += 1) {
    let s = rawChunks[i];
    if (s.length > 260) {
      // 超长段落截到首个合理句末或 220 字，不再整段丢弃
      const cut = s.slice(0, 220);
      const punc = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf('；'), cut.lastIndexOf('，'));
      s = (punc >= 50 ? cut.slice(0, punc + 1) : cut).trim();
    }
    if (s.length < 18 || s.length > 240) continue;
    if (isBoilerplateSentence(s)) continue;
    const fp = s.slice(0, 24).toLowerCase();
    if (seen.has(fp)) continue;
    seen.add(fp);

    const low = s.toLowerCase();
    let score = 1;
    // 命中标题关键词加分
    const hits = titleTokens.filter((t) => low.includes(t)).length;
    score += Math.min(3, hits) * 1.4;
    // 含具体事实信号（年份/数字/专名/定义句式）加分
    if (/\b(?:19|20)\d{2}\b|\d+(?:\.\d+)?[%万亿个次项年岁]/.test(s)) score += 0.8;
    if (/是指|是一种|主要|因为|通过|发布|推出|出道|发现|提出|is a |was |released |debut|founded /i.test(s)) score += 0.7;
    // 靠前正文轻微加分（避免丢掉开篇定义句）
    if (candidates.length < 8) score += 0.45 - candidates.length * 0.04;
    candidates.push({ idx: i, text: s, score });
  }

  if (!candidates.length) {
    const fallback = rawChunks.find((s) => s.length >= 18 && !isBoilerplateSentence(s)) || mainBody.replace(/\s+/g, ' ').slice(0, 180);
    return fallback ? [fallback.slice(0, 220)] : [];
  }

  const picked = [...candidates]
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, maxFacts)
    .sort((a, b) => a.idx - b.idx)
    .map((c) => c.text);
  return picked;
}

export function buildCleanExcerpt(text, maxChars = 1500, { title = '' } = {}) {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  if (!raw) return '';
  const mainBody = raw.split(/\n+---\s*顺链延伸阅读：/)[0] || raw;
  const imgMatch = raw.match(/【网页关键配图（[^】]+）】[\s\S]*$/);
  const imgNote = imgMatch ? imgMatch[0].trim().slice(0, 320) : '';
  const kept = [];
  let len = 0;
  for (const para of mainBody.split(/\n+/)) {
    for (const seg of para.trim().split(/(?<=[。！？.!?])\s+/)) {
      const s = seg.replace(/\s+/g, ' ').trim();
      if (s.length < 14 || isBoilerplateSentence(s)) continue;
      if (len + s.length + 1 > maxChars) {
        if (!kept.length) kept.push(s.slice(0, maxChars));
        return [...kept, imgNote].filter(Boolean).join('\n').slice(0, maxChars + 340);
      }
      kept.push(s);
      len += s.length + 1;
    }
  }
  const joined = kept.join('\n');
  if (!joined) return extractKeyFacts(raw, 4, { title }).join('\n');
  return [joined, imgNote].filter(Boolean).join('\n');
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

    const keyFacts = extractKeyFacts(rawText || snapshotText, 3, { title });
    const cleanExcerpt = buildCleanExcerpt(rawText || snapshotText, 1500, { title });
    const coreSummary = (keyFacts[0] || cleanExcerpt.slice(0, 180) || String(rawText || '').slice(0, 180)).slice(0, 200);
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
      excerpt: cleanExcerpt,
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
