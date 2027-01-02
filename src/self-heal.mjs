/**
 * 小鲸受控自我修复模块（方案 B：低风险解析白名单限额全自动 + 其余走人工审批）。
 *
 * 硬性安全约束（本文件本身亦在 evolution-guard.mjs 禁止修改红线内）：
 *   1. 仅白名单允许自动合入，核心控制链由硬红线保护；
 *   2. 自动合入必须同时满足文件数、累计改动量、静态扫描与每日配额限制，
 *      且在隔离沙盒中 100% 通过语法与全量离线测试；
 *   3. 每次落地必留 SHA-256 快照，并通过 restart-request.json 通知启动器带看门狗热重启。
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { assertAllowedCodeTarget, buildSimpleDiff, normalizeRelPath, scanCodeSafety } from './evolution-guard.mjs';

export const AUTO_HEAL_ALLOWLIST = new Set([
  'src/web-explore.mjs',
  'src/explore-cache.mjs',
  'src/auto-grounding.mjs',
  'src/interest-loop.mjs',
  'src/bili-explore.mjs',
  'src/bili-style-guard.mjs',
  'src/video-watch.mjs',
  'src/emotion-core.mjs',
  'src/persona-autonomy.mjs',
  'src/companion-cognition.mjs',
  'src/screen-watch.mjs',
  'src/watch-together.mjs',
]);
export const AUTO_HEAL_MAX_CHANGED_LINES = 120;
export const AUTO_HEAL_MAX_FILES = 4;
export const AUTO_HEAL_DAILY_LIMIT = 5;

const DOMAIN_HINTS = [
  { re: /维基|wikipedia|侧边栏|小号字体|浅色模式|壳子|网页正文|抓取|readpage|html|ddg|bing|rss/i, files: ['src/web-explore.mjs', 'src/explore-cache.mjs'] },
  { re: /摘要|要点|keyfacts|卡片|extractkeyfacts|spill|缓存|模板/i, files: ['src/explore-cache.mjs', 'src/interest-loop.mjs'] },
  { re: /括号|url|链接|截断|短链|b23|bili2233|直取|auto-grounding|read_url/i, files: ['src/auto-grounding.mjs', 'src/proactive-search.mjs'] },
  { re: /顺链|探索闭环|兴趣|b站视频|bilibili\.com\/video|自主上网/i, files: ['src/interest-loop.mjs', 'src/web-explore.mjs'] },
  { re: /识图|视觉|vision|冷却熔断|弹窗|降级/i, files: ['src/vision.mjs', 'src/llm.mjs'] },
  { re: /早报|定时|唤醒|自主循环|autonomous/i, files: ['src/autonomous.mjs'] },
  { re: /复盘|重复落库|同源|摘要窗口|去重|collectrecentdiagnostics/i, files: ['src/self-evolution.mjs', 'src/autonomous.mjs'] },
];

export function shanghaiDateKey(now = Date.now()) {
  return new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

export function readSelfHealState(dataDir) {
  const file = path.join(dataDir, 'evolution', 'self-heal-state.json');
  try {
    if (!fs.existsSync(file)) return { date: shanghaiDateKey(), autoAppliedCount: 0, history: [] };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const today = shanghaiDateKey();
    const sameDay = raw?.date === today;
    return {
      date: today,
      autoAppliedCount: sameDay ? Math.max(0, Number(raw?.autoAppliedCount || 0)) : 0,
      history: Array.isArray(raw?.history) ? raw.history.slice(0, 30) : [],
    };
  } catch {
    return { date: shanghaiDateKey(), autoAppliedCount: 0, history: [] };
  }
}

export function recordAutoHealApplied(dataDir, { proposalId = '', snapshotId = '', title = '', files = [] } = {}) {
  const evoDir = path.join(dataDir, 'evolution');
  fs.mkdirSync(evoDir, { recursive: true });
  const state = readSelfHealState(dataDir);
  state.autoAppliedCount += 1;
  state.history.unshift({
    at: new Date().toISOString(),
    proposalId,
    snapshotId,
    title: String(title || '').slice(0, 80),
    files: [...new Set(files)],
  });
  state.history = state.history.slice(0, 30);
  atomicWriteFile(path.join(evoDir, 'self-heal-state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  return state;
}

export function requestBackendRestart(dataDir, { reason = '', snapshotId = '', proposalId = '' } = {}) {
  const evoDir = path.join(dataDir, 'evolution');
  fs.mkdirSync(evoDir, { recursive: true });
  const signalFile = path.join(evoDir, 'restart-request.json');
  const payload = {
    requestedAt: new Date().toISOString(),
    reason: String(reason || 'self_heal').slice(0, 160),
    snapshotId: String(snapshotId || '').trim(),
    proposalId: String(proposalId || '').trim(),
  };
  atomicWriteFile(signalFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
  return { ok: true, signalFile, payload };
}

function extractSearchKeywords(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  for (const m of s.matchAll(/[a-z_][a-z0-9_.-]{2,32}/g)) {
    if (!['the', 'and', 'for', 'with', 'error', 'failed', 'http', 'https', 'true', 'false'].includes(m[0])) out.push(m[0]);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,6}/g)) out.push(m[0]);
  return [...new Set(out)].slice(0, 16);
}

/** 围绕命中行号抽取源码片段，按关键词命中密度排序，避免大文件只取前几行 */
export function locateRelevantSourceSnippets(appRoot, { goal = '', errorLines = [], targetFiles = [], maxFiles = 3, maxCharsPerFile = 9500 } = {}) {
  const combined = `${goal}\n${(errorLines || []).join('\n')}`;
  const picked = [];
  const addSafe = (rel) => {
    try {
      const { norm, abs } = assertAllowedCodeTarget(appRoot, rel);
      if (fs.existsSync(abs) && !picked.some((p) => p.norm === norm)) picked.push({ norm, abs });
    } catch {}
  };

  for (const f of (targetFiles || [])) addSafe(f);
  for (const m of combined.matchAll(/\b((?:src|ui)\/[A-Za-z0-9._/-]+\.(?:mjs|js|css|html))\b/gi)) addSafe(m[1]);
  for (const hint of DOMAIN_HINTS) {
    if (hint.re.test(combined)) hint.files.forEach(addSafe);
  }
  if (!picked.length) ['src/web-explore.mjs', 'src/explore-cache.mjs', 'src/auto-grounding.mjs'].forEach(addSafe);

  const keywords = extractSearchKeywords(combined);
  return picked.slice(0, maxFiles).map(({ norm, abs }) => {
    const content = fs.readFileSync(abs, 'utf8');
    if (content.length <= maxCharsPerFile) return { file: norm, snippet: content };
    const lines = content.split('\n');
    const scored = [];
    for (let i = 0; i < lines.length; i += 1) {
      const low = lines[i].toLowerCase();
      let hits = 0;
      for (const k of keywords) {
        if (low.includes(k)) hits += (k.length >= 6 ? 2 : 1);
      }
      if (hits > 0) scored.push({ idx: i, hits });
    }
    if (!scored.length) return { file: norm, snippet: content.slice(0, maxCharsPerFile) };
    scored.sort((a, b) => b.hits - a.hits || a.idx - b.idx);
    const ranges = [];
    for (const { idx } of scored.slice(0, 10)) {
      const start = Math.max(0, idx - 18);
      const end = Math.min(lines.length, idx + 28);
      const overlap = ranges.find((r) => start <= r[1] + 4 && end >= r[0] - 4);
      if (overlap) { overlap[0] = Math.min(overlap[0], start); overlap[1] = Math.max(overlap[1], end); }
      else ranges.push([start, end]);
    }
    const chosen = [];
    let total = 0;
    for (const [s, e] of ranges) {
      const chunk = `// lines ${s + 1}-${e}\n${lines.slice(s, e).join('\n')}`;
      if (total + chunk.length > maxCharsPerFile && chosen.length) continue;
      chosen.push({ s, text: chunk.slice(0, Math.max(800, maxCharsPerFile - total)) });
      total += chunk.length;
    }
    chosen.sort((a, b) => a.s - b.s);
    return { file: norm, snippet: chosen.map((c) => c.text).join('\n...\n') };
  });
}

/** 在启动沙盒动态测试前检查自动合入的文件、改动量和当日配额。 */
export function evaluateAutoHealPreflight({ appRoot, edits = [], autoHealCountToday = 0 } = {}) {
  const reasons = [];
  if (!Array.isArray(edits) || !edits.length) return { eligible: false, changedLines: 0, files: [], reasons: ['无有效改动'] };
  if (autoHealCountToday >= AUTO_HEAL_DAILY_LIMIT) {
    reasons.push(`今日自动合入已达上限（${AUTO_HEAL_DAILY_LIMIT} 次），已转人工审批`);
  }
  const files = [];
  let changedLines = 0;
  for (const e of edits) {
    let norm = '';
    try { norm = assertAllowedCodeTarget(appRoot, e?.file).norm; } catch (err) {
      reasons.push(String(err?.message || err));
      continue;
    }
    if (!files.includes(norm)) files.push(norm);
    if (!AUTO_HEAL_ALLOWLIST.has(norm)) reasons.push(`${norm} 不在自动修复白名单内，需老爹人工审批`);
    const safety = scanCodeSafety(e.replacement);
    if (!safety.ok) reasons.push(`安全扫描拦截：${safety.issues.join('；')}`);
    const diff = buildSimpleDiff(String(e.target || ''), String(e.replacement || ''));
    changedLines += diff.changedLines;
  }
  if (files.length > AUTO_HEAL_MAX_FILES) reasons.push(`单次改动文件数(${files.length})超出自动合入上限(${AUTO_HEAL_MAX_FILES})`);
  if (changedLines > AUTO_HEAL_MAX_CHANGED_LINES) reasons.push(`累计改动行数(${changedLines})超出自动合入上限(${AUTO_HEAL_MAX_CHANGED_LINES})`);
  return { eligible: reasons.length === 0, changedLines, files, reasons: [...new Set(reasons)] };
}

export function evaluateAutoHealEligibility({ verification, ...options } = {}) {
  const result = evaluateAutoHealPreflight(options);
  if (!verification?.ok || verification.testsExecuted !== true || verification.testsOk !== true) {
    return { ...result, eligible: false, reasons: [...result.reasons, '尚未通过隔离沙盒全量离线测试'] };
  }
  return result;
}
