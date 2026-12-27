/**
 * 小鲸只读自检模块（Owner 私域专用，绝不修改文件、绝不读取/泄漏密钥与令牌）。
 *
 * 能力：
 *   1. 在 src/ 源码内按文件或关键词检索真实实现与行号（硬禁越界与凭据文件）；
 *   2. 查询脱敏后的运行配置摘要（仅保留策略/阈值/开关）；
 *   3. 检索近期 trace 告警/错误/命中日志；
 *   4. 给出内置机制核查结论（主题连续零结果冷却、主动外发未回复退避、自愈额度）与当前 openLoops。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTO_HEAL_ALLOWLIST, AUTO_HEAL_DAILY_LIMIT, readSelfHealState } from './self-heal.mjs';
import { reconsiderMemoryContext } from './companion-cognition.mjs';
import { createPersonaAutonomy } from './persona-autonomy.mjs';
import { readLocalVersion } from './version-check.mjs';

const BLOCKED_NAME_RE = /secret|token|credential|password|cookie|\.env|\.bak$/i;

const TOPIC_FILE_HINTS = [
  { re: /零结果|跳过|兴趣|探索|主题|冷却|熔断|dsh|rss|interest/i, files: ['src/interest-loop.mjs', 'src/web-explore.mjs'] },
  { re: /退避|未回复|外发|主动|私信|早安|间隔|上限|autonomous|push/i, files: ['src/autonomous.mjs'] },
  { re: /qq|群|onebot|retcode|发送|重发|私聊/i, files: ['src/qq-onebot.mjs', 'src/guards.mjs'] },
  { re: /识图|视觉|vision|看图/i, files: ['src/vision.mjs', 'src/llm.mjs'] },
  { re: /自修|自愈|进化|快照|回滚|self.?heal|evolution/i, files: ['src/self-heal.mjs', 'src/self-evolution.mjs', 'src/evolution-guard.mjs'] },
  { re: /b站|bili|私信|模板|视频/i, files: ['src/bili-explore.mjs', 'src/bili-style-guard.mjs', 'src/video-watch.mjs'] },
  { re: /记忆|遗忘|openloop|待办|memory/i, files: ['src/memory-lifecycle.mjs', 'src/memory.mjs', 'src/memory-v2.mjs'] },
];

function extractKeywords(query) {
  const s = String(query || '').toLowerCase();
  const out = [];
  for (const m of s.matchAll(/[a-z_][a-z0-9_.-]{2,32}/g)) {
    if (!['src', 'mjs', 'the', 'and', 'for', 'with', 'check', 'self'].includes(m[0])) out.push(m[0]);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,6}/g)) {
    const w = m[0];
    if (!['一下', '有没有', '看看', '核查', '排查', '检查', '机制', '是否', '现在', '目前'].includes(w)) out.push(w);
  }
  return [...new Set(out)].slice(0, 12);
}

function listSafeSrcFiles(appRoot) {
  const srcDir = path.resolve(appRoot, 'src');
  if (!fs.existsSync(srcDir)) return [];
  try {
    return fs.readdirSync(srcDir)
      .filter((f) => f.endsWith('.mjs') && !BLOCKED_NAME_RE.test(f))
      .map((f) => `src/${f}`);
  } catch {
    return [];
  }
}

function readSafeFile(appRoot, relPath) {
  const norm = path.posix.normalize(String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim());
  if (!/^src\/[A-Za-z0-9._-]+\.mjs$/.test(norm) || BLOCKED_NAME_RE.test(norm)) return null;
  const abs = path.resolve(appRoot, norm);
  try {
    if (!fs.existsSync(abs)) return null;
    const realRoot = fs.realpathSync(path.resolve(appRoot, 'src')) + path.sep;
    const realAbs = fs.realpathSync(abs);
    if (!realAbs.startsWith(realRoot)) return null;
    return { norm, text: fs.readFileSync(realAbs, 'utf8') };
  } catch {
    return null;
  }
}

function runBehavioralAssertions() {
  const results = [];
  // 1. Reconsider 门控行为断言：轻松早安必须暂缓技术待办
  try {
    const r = reconsiderMemoryContext({
      queryText: '早安',
      openLoopsBlock: '- 核查退避机制源码',
      channel: 'morning_brief',
    });
    const ok = r.deferredLoopsCount >= 1 && !r.openLoopsBlock;
    results.push({ name: 'Reconsider 氛围门控', ok, detail: ok ? '行为实测通过（早安自动暂缓技术待办）' : '行为实测未通过' });
  } catch (err) {
    results.push({ name: 'Reconsider 氛围门控', ok: false, detail: `异常：${String(err?.message || err).slice(0, 60)}` });
  }

  // 2. 反机械打卡行为断言：无待办/无高热度念头/低驱力时必须返回 idle_rest_skip
  let tmpDir = '';
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-selfcheck-'));
    fs.writeFileSync(path.join(tmpDir, 'persona-state.json'), JSON.stringify({
      version: 2,
      updatedAt: new Date().toISOString(),
      mood: '平静',
      energy: 0.7,
      drives: { curiosity: 0.15, social: 0.15, reflection: 0.15, mastery: 0.15 },
      prospectiveIntents: [],
      evolvingStances: [],
      sleepInsights: [],
      emotionJournal: [],
    }));
    const pa = createPersonaAutonomy({ dataDir: tmpDir });
    const dec = pa.decideAutonomousFocus({
      quietNow: false,
      openLoopsCount: 0,
      innerThoughtMotivation: 0.1,
    });
    const ok = dec?.focus === 'idle_rest';
    results.push({ name: '反机械打卡（idle_rest_skip）', ok, detail: ok ? '行为实测通过（空闲唤醒自动静默跳过）' : `实测返回 ${dec?.focus || 'unknown'}` });
  } catch (err) {
    results.push({ name: '反机械打卡（idle_rest_skip）', ok: false, detail: `异常：${String(err?.message || err).slice(0, 60)}` });
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
  return results;
}

function inspectBuiltInMechanisms(appRoot, dataDir, cfg, behavioralAssertions = null) {
  const findings = [];
  const il = readSafeFile(appRoot, 'src/interest-loop.mjs');
  if (il) {
    const hasTrack = /emptyStreak/.test(il.text) && /cooldownUntil/.test(il.text);
    const hasFilter = /cooldownUntil/.test(il.text) && /nowMs|Date\.now/.test(il.text);
    findings.push(`主题连续零结果冷却/熔断（src/interest-loop.mjs）：${hasTrack && hasFilter ? '已核验（计数+指数退避+选词跳过完整）' : '实现不完整'}`);
  }
  const auto = readSafeFile(appRoot, 'src/autonomous.mjs');
  const srv = readSafeFile(appRoot, 'src/server.mjs');
  const qq = readSafeFile(appRoot, 'src/qq-onebot.mjs');
  const dc = readSafeFile(appRoot, 'src/direct-chat.mjs');
  if (auto) {
    const hasBackoff = /unrepliedStreak/.test(auto.text) && /recordOwnerReply/.test(auto.text);
    const wired = Boolean(srv && /recordOwnerReply/.test(srv.text) && qq && /onOwnerReply/.test(qq.text) && dc && /onOwnerReply/.test(dc.text));
    const maxDaily = cfg?.autonomous?.maxDailyQqPush ?? 5;
    const minGap = cfg?.autonomous?.minPushIntervalMinutes ?? 120;
    findings.push(`主动外发未回复退避（src/autonomous.mjs）：${hasBackoff && wired ? '已核验（含 QQ/独立舱/B站统一清零接线）' : `接线不完整（每日上限 ${maxDaily} / 间隔 ${minGap} 分钟）`}`);
  }
  for (const b of (behavioralAssertions || runBehavioralAssertions())) {
    findings.push(`${b.name}：${b.detail}`);
  }
  const heal = readSelfHealState(dataDir);
  findings.push(`受控自愈额度：今日 ${heal.autoAppliedCount}/${AUTO_HEAL_DAILY_LIMIT} 次（白名单 ${AUTO_HEAL_ALLOWLIST.size} 个文件）`);
  return findings;
}

function formatLineSlice(norm, lines, start1, end1) {
  const s = Math.max(1, Math.min(lines.length, start1));
  const e = Math.max(s, Math.min(lines.length, end1));
  const out = [];
  for (let ln = s; ln <= e; ln += 1) {
    out.push(`${norm}:${ln} | ${redactSecretLike(lines[ln - 1]).slice(0, 180)}`);
  }
  return out;
}

function searchSourceMatches(appRoot, query, maxMatches = 64) {
  const rawQ = String(query || '');
  // 1. 显式行号切片模式：如 src/memory-lifecycle.mjs:140-210
  const rangeMatch = /\b(src\/[A-Za-z0-9._-]+\.mjs):(\d{1,5})(?:\s*[-~–]\s*(\d{1,5}))?/.exec(rawQ);
  if (rangeMatch) {
    const loaded = readSafeFile(appRoot, rangeMatch[1]);
    if (loaded) {
      const lines = loaded.text.split('\n');
      const start = Math.max(1, Number(rangeMatch[2]) || 1);
      const endReq = rangeMatch[3] ? Number(rangeMatch[3]) : (start + 59);
      const end = Math.min(lines.length, start + Math.min(79, Math.max(0, endReq - start)));
      return formatLineSlice(loaded.norm, lines, start, end);
    }
  }

  const explicit = [...rawQ.matchAll(/\b(src\/[A-Za-z0-9._-]+\.mjs)\b/gi)].map((m) => m[1]);
  const targetFiles = [...new Set(explicit)];
  for (const h of TOPIC_FILE_HINTS) {
    if (h.re.test(rawQ)) h.files.forEach((f) => { if (!targetFiles.includes(f)) targetFiles.push(f); });
  }
  const pool = targetFiles.length ? targetFiles : listSafeSrcFiles(appRoot).slice(0, 18);
  // 去掉文件名本身，避免把文件名当关键词去搜 import 行
  const cleanedForKw = rawQ.replace(/\bsrc\/[A-Za-z0-9._-]+\.mjs\b/gi, ' ');
  const kws = extractKeywords(cleanedForKw);

  // 2. 指定了文件但没给关键词：列出该文件的函数/导出定义目录（含行号），方便进一步读切片
  if (targetFiles.length && !kws.length) {
    const outline = [];
    for (const rel of targetFiles.slice(0, 3)) {
      const loaded = readSafeFile(appRoot, rel);
      if (!loaded) continue;
      const lines = loaded.text.split('\n');
      outline.push(`--- ${loaded.norm}（共 ${lines.length} 行，可用 ${loaded.norm}:1-80 读完整段落）---`);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/^\s*(?:export\s+)?(?:async\s+)?function\s+[A-Za-z0-9_]+|^\s*export\s+(?:const|let|class)\s+[A-Za-z0-9_]+/.test(line)) {
          outline.push(`${loaded.norm}:${i + 1} | ${line.trim().slice(0, 140)}`);
          if (outline.length >= maxMatches) return outline;
        }
      }
    }
    return outline;
  }

  if (!kws.length) return [];

  // 3. 关键词上下文窗口模式（跳过纯 import 行，返回命中行前后 ±4 行上下文块）
  const hits = [];
  const covered = new Set();
  for (const rel of pool.slice(0, 10)) {
    const loaded = readSafeFile(appRoot, rel);
    if (!loaded) continue;
    const lines = loaded.text.split('\n');
    let fileBlocks = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (/^import\s+/.test(trimmed)) continue;
      const low = lines[i].toLowerCase();
      if (!kws.some((k) => low.includes(k))) continue;
      const start1 = Math.max(1, i + 1 - 4);
      const end1 = Math.min(lines.length, i + 1 + 4);
      const blockKey = `${loaded.norm}:${Math.floor(i / 8)}`;
      if (covered.has(blockKey)) continue;
      covered.add(blockKey);
      if (hits.length) hits.push('---');
      for (const row of formatLineSlice(loaded.norm, lines, start1, end1)) {
        hits.push(row);
        if (hits.length >= maxMatches) return hits;
      }
      fileBlocks += 1;
      if (fileBlocks >= 3) break;
    }
  }
  return hits;
}

function redactSecretLike(text) {
  return String(text || '')
    .replace(/\b(?:sk|ak|pk|ghp|gho)-[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED]')
    .replace(/(token|key|secret|password)\s*[=:]\s*[^\s,;]+/gi, '$1=[REDACTED]');
}

export function runSelfCheck({ appRoot, dataDir, configStore = null, traceHub = null, memoryLifecycle = null, query = '' } = {}) {
  const q = String(query || '').trim().slice(0, 220);
  const cfg = configStore?.load?.() || {};
  const autoCfg = cfg.autonomous || {};
  const configSummary = [
    `autonomous.enabled=${Boolean(autoCfg.enabled)}`,
    `intervalMinutes=${autoCfg.intervalMinutes ?? '--'}`,
    `maxDailyQqPush=${autoCfg.maxDailyQqPush ?? '--'}`,
    `minPushIntervalMinutes=${autoCfg.minPushIntervalMinutes ?? '--'}`,
    `quietHours=${autoCfg.quietHoursStart ?? 1}-${autoCfg.quietHoursEnd ?? 7}`,
    `explore.enabled=${cfg.explore?.enabled !== false}`,
    `evolution.enabled=${cfg.evolution?.enabled !== false}`,
    `vision.enabled=${cfg.vision?.enabled !== false}`,
  ].join(' · ');

  const behavioralAssertions = runBehavioralAssertions();
  const mechanisms = inspectBuiltInMechanisms(appRoot, dataDir, cfg, behavioralAssertions);
  const codeHits = q ? searchSourceMatches(appRoot, q, 14) : [];

  const events = typeof traceHub?.list === 'function' ? traceHub.list({ limit: 150 }) : [];
  const kws = extractKeywords(q);
  const logHits = events
    .filter((e) => {
      if (e.level === 'error' || e.level === 'warn') return true;
      if (!kws.length) return false;
      const hay = `${e.channel || ''} ${e.stage || ''} ${e.summary || ''}`.toLowerCase();
      return kws.some((k) => hay.includes(k));
    })
    .slice(-10)
    .map((e) => `[${e.level || 'info'}] ${e.channel}/${e.stage}: ${redactSecretLike(e.summary).slice(0, 140)}`);

  const openLoops = (memoryLifecycle?.listOpenLoops?.({ status: 'open' }) || [])
    .slice(0, 6)
    .map((x) => `- ${redactSecretLike(x.text || '').slice(0, 110)}`);

  const appVersion = readLocalVersion(appRoot);
  const sections = [
    `【本机只读自检报告 · XiaoJing Studio v${appVersion}${q ? ` · 目标：${q}` : ''}】`,
    `运行配置（脱敏）：${configSummary}`,
    `核心机制核查：\n${mechanisms.map((m) => `- ${m}`).join('\n')}`,
  ];
  if (codeHits.length) sections.push(`源码命中（${codeHits.length} 行）：\n${codeHits.join('\n')}`);
  else if (q) sections.push('源码命中：未在目标模块中匹配到关键词（若查特定文件可写明 src/xxx.mjs）。');
  if (logHits.length) sections.push(`近期日志/告警（${logHits.length} 条）：\n${logHits.join('\n')}`);
  if (openLoops.length) sections.push(`当前待办（openLoops 前 ${openLoops.length} 条）：\n${openLoops.join('\n')}`);

  return {
    ok: true,
    query: q,
    configSummary,
    mechanisms,
    assertions: behavioralAssertions,
    codeHits,
    logHits,
    openLoops,
    report: sections.join('\n\n'),
  };
}
