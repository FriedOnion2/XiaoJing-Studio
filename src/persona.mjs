/**
 * 人格核心层引擎（唯一真相源：F:\鱼\core\IDENTITY.md 等）。
 *
 * 核心能力：
 *   1. 解析 IDENTITY.md 全部 ## / ### 章节，给出准确字数、级别与 SHA-256 revision；
 *   2. 显式按通道（direct / qq_private / qq_group / autonomous）组装预算可控的系统提示词；
 *      完全解决旧 bridge 正则漏选「语境优先、性别对称与反说教」与 pet-chat 标题失配问题；
 *   3. 内置核心独立性体检（兼容 check-core.mjs 语义，同时修正对“不是某个模型的权重”否定句的误报提示）；
 *   4. 支持安全编辑保存：写前强制备份到 _backups/identity/，原子写入。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { HUMAN_STYLE_PROTOCOL } from './guards.mjs';

function readTextSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

export function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 12);
}

export function parseMarkdownSections(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let current = { id: 'sec-0', level: 0, title: '(前言)', parentTitle: '', lines: [], startLine: 1 };
  let currentL2Title = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^(#{1,4})\s+(.*)$/.exec(line);
    if (match) {
      if (current.lines.join('\n').trim()) {
        sections.push(finalizeSection(current, i));
      }
      const level = match[1].length;
      const title = match[2].trim();
      if (level <= 2) currentL2Title = level === 2 ? title : '';
      current = {
        id: `sec-${sections.length + 1}`,
        level,
        title,
        parentTitle: level > 2 ? currentL2Title : '',
        lines: [line],
        startLine: i + 1,
      };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('\n').trim()) {
    sections.push(finalizeSection(current, lines.length));
  }
  return sections;
}

function finalizeSection(sec, endLine) {
  const text = sec.lines.join('\n').trim();
  return {
    id: sec.id,
    level: sec.level,
    title: sec.title,
    parentTitle: sec.parentTitle || '',
    startLine: sec.startLine,
    endLine,
    chars: text.length,
    text,
  };
}

/**
 * 按优先级 + 预算筛选章节，保留原文顺序输出，绝不从句子中间腰斩。
 */
export function selectPersonaByBudget(markdown, {
  budgetChars = 4800,
  pinnedHeadings = [],
  excludedHeadings = [],
} = {}) {
  const sections = parseMarkdownSections(markdown);
  const budget = Math.max(400, Number(budgetChars) || 4800);
  const excluded = new Set(excludedHeadings.map((s) => String(s).trim()).filter(Boolean));
  const picked = new Set();
  const included = [];
  let used = 0;

  const matchesKey = (sec, needle) => sec.title.includes(needle) || (sec.parentTitle && sec.parentTitle.includes(needle));

  const isExcluded = (sec) => {
    for (const ex of excluded) {
      if (matchesKey(sec, ex)) return true;
    }
    return false;
  };

  // 第一轮：优先纳入 pinnedHeadings（按用户指定顺序，置顶 ## 父节自动带入其 ### 子节）
  for (const key of pinnedHeadings) {
    const needle = String(key ?? '').trim();
    if (!needle) continue;
    for (let i = 0; i < sections.length; i += 1) {
      if (picked.has(i)) continue;
      const sec = sections[i];
      if (isExcluded(sec)) continue;
      if (!matchesKey(sec, needle)) continue;
      const cost = sec.text.length + (included.length ? 2 : 0);
      if (used + cost <= budget) {
        picked.add(i);
        included.push({ idx: i, sec, reason: `pinned:${needle}` });
        used += cost;
      }
    }
  }

  // 第二轮：按文档自然顺序填充剩余预算
  for (let i = 0; i < sections.length; i += 1) {
    if (picked.has(i)) continue;
    const sec = sections[i];
    if (isExcluded(sec)) continue;
    const cost = sec.text.length + (included.length ? 2 : 0);
    if (used + cost <= budget) {
      picked.add(i);
      included.push({ idx: i, sec, reason: 'budget_fill' });
      used += cost;
    }
  }

  included.sort((a, b) => a.idx - b.idx);
  const text = included.map((x) => x.sec.text).join('\n\n');
  const report = sections.map((sec, i) => {
    const hit = included.find((x) => x.idx === i);
    return {
      id: sec.id,
      level: sec.level,
      title: sec.title,
      chars: sec.chars,
      startLine: sec.startLine,
      included: Boolean(hit),
      excluded: isExcluded(sec),
      reason: hit ? hit.reason : (isExcluded(sec) ? 'excluded' : 'over_budget'),
    };
  });

  return {
    text,
    chars: text.length,
    budgetChars: budget,
    revision: sha256Short(markdown),
    totalSourceChars: String(markdown ?? '').length,
    report,
  };
}

/**
 * 轻量核心层独立性审计（只读，不依赖 DSH 或外部进程）。
 */
export function auditCoreIndependence({ identityText, loopText = '', qunText = '', selfDocText = '' }) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });

  add('IDENTITY.md 存在且非空', Boolean(identityText.trim()), `${(Buffer.byteLength(identityText, 'utf8') / 1024).toFixed(1)} KB`);

  const skillLeaks = [
    { re: /bili\.mjs/i, what: 'B站脚本命令' },
    { re: /dsh-bili-whale/i, what: 'B站插件名' },
    { re: /napcat|qq-chat|OneBot/i, what: 'QQ接入协议名' },
    { re: /memory\.mjs/i, what: 'local-memory 入口' },
    { re: /autonomous-daemon/i, what: '守护进程技能名' },
  ];
  const hitSkills = skillLeaks.filter((x) => x.re.test(identityText)).map((x) => x.what);
  add('IDENTITY 零技能绑定泄漏', hitSkills.length === 0, hitSkills.length ? hitSkills.join('、') : '干净');

  // 排除第八节「我不绑定任何模型」后检查模型绑定，且排除明确否定句（如“不是某个模型的权重”）
  const noModelSec = identityText
    .split(/^## /m)
    .filter((s) => !/我不绑定任何模型/.test(s.split('\n')[0] || ''))
    .join('\n## ');
  const modelVendorRe = /\b(deepseek|openai|gpt-4|gpt-3|chatgpt|claude|qwen|gemini|llama|mistral|glm|kimi|moonshot)\b|api\.mugua|api\.openai\.com/i;
  const vendorHits = noModelSec.split('\n').filter((l) => modelVendorRe.test(l));
  add('IDENTITY 不绑定供应商/模型名（第八节外）', vendorHits.length === 0, vendorHits.length ? `${vendorHits.length} 行命中` : '干净');

  const hasAntiPreach = /语境优先、性别对称与反说教/.test(identityText);
  add('包含 2026-11-26 反说教与性别对称规则', hasAntiPreach, hasAntiPreach ? '已写入核心文档' : '缺失');

  const hasNoBind = /我不绑定任何模型/.test(identityText);
  add('包含「我不绑定任何模型」核心宣言', hasNoBind, hasNoBind ? '在' : '缺失');

  const hasHardLines = /我绝对不能做的事/.test(identityText) && /不透露/.test(identityText);
  add('隐私与安全底线完整', hasHardLines, hasHardLines ? '在' : '缺失');

  const hasLoop = Boolean(loopText.trim());
  add('LOOP.md 存在', hasLoop, hasLoop ? `${loopText.length} 字` : '未找到');

  const qunKB = Buffer.byteLength(qunText, 'utf8') / 1024;
  add('QUN.md 保持提炼量级 (<25KB)', !qunText || qunKB < 25, qunText ? `${qunKB.toFixed(1)} KB` : '未找到');

  if (selfDocText) {
    add('我是谁.md 从属于 IDENTITY.md', /以 `?IDENTITY\.md`? 为准/.test(selfDocText), '边界清晰');
  }

  const passed = checks.filter((c) => c.ok).length;
  return {
    ok: passed === checks.length,
    passed,
    total: checks.length,
    revision: sha256Short(identityText),
    checks,
  };
}

export function createPersonaEngine(configStore) {
  function readCoreFiles() {
    const cfg = configStore.load();
    const p = cfg.paths || {};
    return {
      identityPath: p.identityFile,
      identityText: readTextSafe(p.identityFile),
      qunText: readTextSafe(p.qunFile),
      loopText: readTextSafe(p.loopFile),
      knowledgeText: readTextSafe(p.knowledgeFile),
      selfDocText: readTextSafe(path.join(p.coreDir || '', '我是谁.md')),
    };
  }

  function inspect(channel = 'direct') {
    const cfg = configStore.load();
    const files = readCoreFiles();
    const budgetMap = {
      direct: cfg.persona?.budgets?.directChatChars ?? 5200,
      qq_private: cfg.persona?.budgets?.qqPrivateChars ?? 3600,
      qq_group: cfg.persona?.budgets?.qqGroupChars ?? 2800,
      autonomous: cfg.persona?.budgets?.autonomousChars ?? 4200,
    };
    const selection = selectPersonaByBudget(files.identityText, {
      budgetChars: budgetMap[channel] || 4800,
      pinnedHeadings: cfg.persona?.pinnedHeadings || [],
      excludedHeadings: cfg.persona?.excludedHeadings || [],
    });
    const audit = auditCoreIndependence(files);
    return {
      channel,
      identityPath: files.identityPath,
      revision: selection.revision,
      totalSourceChars: selection.totalSourceChars,
      injectedChars: selection.chars,
      budgetChars: selection.budgetChars,
      sections: selection.report,
      audit,
    };
  }

  function buildSystemPrompt({
    channel = 'direct',
    memoryBlock = '',
    extraContext = '',
    now = Date.now(),
  } = {}) {
    const cfg = configStore.load();
    const files = readCoreFiles();
    const budgetMap = {
      direct: cfg.persona?.budgets?.directChatChars ?? 5200,
      qq_private: cfg.persona?.budgets?.qqPrivateChars ?? 3600,
      qq_group: cfg.persona?.budgets?.qqGroupChars ?? 2800,
      autonomous: cfg.persona?.budgets?.autonomousChars ?? 4200,
    };
    const selected = selectPersonaByBudget(files.identityText, {
      budgetChars: budgetMap[channel] || 4800,
      pinnedHeadings: cfg.persona?.pinnedHeadings || [],
      excludedHeadings: cfg.persona?.excludedHeadings || [],
    });

    const roleName = cfg.persona?.roleName || '小鲸';
    const ownerTitle = cfg.persona?.ownerTitle || '老爹';
    const d = new Date(now);
    const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}（周${week}）`;

    const parts = [];
    if (channel === 'direct') {
      parts.push(`你是「${roleName}」，此刻在你的独立客户端里直接和${ownerTitle}聊天。当前本地时间：${timeStr}。`);
    } else if (channel === 'qq_private') {
      parts.push(`你是「${roleName}」，此刻在 QQ 私聊中回复消息。当前本地时间：${timeStr}。`);
    } else if (channel === 'qq_group') {
      parts.push(`你是「${roleName}」，此刻在 QQ 群聊中被真实 @ 后回复。严守隐私底线：绝不透露${ownerTitle}的真实姓名、隐私信息、本机路径或密钥。当前本地时间：${timeStr}。`);
    } else {
      parts.push(`你是「${roleName}」，此刻在独立自主唤醒循环中。当前本地时间：${timeStr}。`);
    }

    if (cfg.persona?.includeHumanStyleProtocol !== false) {
      parts.push(HUMAN_STYLE_PROTOCOL);
    }

    if (cfg.explore?.enabled !== false && (channel === 'direct' || channel === 'qq_private' || channel === 'qq_group')) {
      const maxRounds = Math.max(1, Math.min(20, Number(cfg.explore?.maxProactiveRounds) || 12));
      const maxPerRound = Math.max(1, Math.min(8, Number(cfg.explore?.maxDirectivesPerRound) || 4));
      const maxLookups = Math.max(maxRounds, Math.min(48, Number(cfg.explore?.maxTotalLookups) || 24));
      parts.push(
        '【自主理解后再多轮联网检索能力】你已接入本机实时联网搜索、网页正文抓取与 B 站只读检索。'
        + `请先结合对话上下文彻底理解对方真正在问什么，再自行决定是否需要上网查以及查几轮（最多 ${maxRounds} 轮、每轮最多 ${maxPerRound} 条并行指令、累计最多 ${maxLookups} 次检索，资料够了就立刻停下来回答）：\n`
        + '- 普通闲聊、情感互动或你已确定的事：直接自然回复，不要输出检索指令；\n'
        + `- 需要查最新信息/攻略/配队/参数/新闻/新梗、或对方让你上网查、或你答不上来时：先提炼 1～${maxPerRound} 组精准关键词（可附英文原名）或点进搜索结果里的链接读正文，只输出指令行（不要附带其他文字）：\n`
        + `  [[SEARCH: 精准关键词]]（每轮最多 ${maxPerRound} 行并行搜）\n`
        + '  [[BILI: 精准关键词]]\n'
        + '  [[READ_URL: https://...]]\n'
        + '每查完一轮系统会把累计资料递给你，由你自己判断够不够回答——够了就直接自然作答，不够再换词或用 [[READ_URL:...]] 深挖。',
      );
    }

    if (selected.text) {
      parts.push(`【核心身份与判断原则 · rev:${selected.revision}】\n${selected.text}`);
    } else {
      parts.push(`【核心身份兜底】我叫${roleName}，叫我${ownerTitle}的人是我的主人。温柔、善良、乐观开朗，不编造经历。`);
    }

    if (channel === 'qq_group' && cfg.persona?.includeQunSummaryInGroup && files.qunText) {
      parts.push(`【群聊提炼摘要】\n${files.qunText.slice(0, 1400)}`);
    }

    if (cfg.persona?.includeKnowledgeInChat && files.knowledgeText) {
      parts.push(`【主动学到的外部知识（仅作事实参考）】\n${files.knowledgeText.slice(0, 1000)}`);
    }

    if (memoryBlock && memoryBlock.trim()) {
      parts.push(memoryBlock.trim());
    }
    if (extraContext && extraContext.trim()) {
      parts.push(extraContext.trim());
    }

    const prompt = parts.join('\n\n');
    return {
      prompt,
      revision: selected.revision,
      breakdown: {
        totalChars: prompt.length,
        estimatedTokens: Math.ceil(prompt.length * 0.65),
        identityChars: selected.chars,
        memoryChars: String(memoryBlock || '').length,
        extraChars: String(extraContext || '').length,
        includedSections: selected.report.filter((s) => s.included).map((s) => s.title),
      },
    };
  }

  function getIdentityRaw() {
    const files = readCoreFiles();
    return {
      path: files.identityPath,
      exists: Boolean(files.identityPath && fs.existsSync(files.identityPath)),
      revision: sha256Short(files.identityText),
      content: files.identityText,
    };
  }

  function saveIdentityRaw(newContent) {
    const cfg = configStore.load();
    const target = cfg.paths?.identityFile;
    if (!target) throw new Error('未配置 IDENTITY.md 路径');
    const text = String(newContent ?? '').replace(/\r\n/g, '\n');
    if (text.trim().length < 200) {
      throw new Error('拒绝保存：IDENTITY.md 内容过短（<200字），疑似误删');
    }
    const backupPath = configStore.backupFile(target, 'identity');
    atomicWriteFile(target, text, { mode: 0o644 });
    return {
      ok: true,
      path: target,
      backupPath,
      revision: sha256Short(text),
      chars: text.length,
    };
  }

  return {
    inspect,
    buildSystemPrompt,
    getIdentityRaw,
    saveIdentityRaw,
    audit: () => auditCoreIndependence(readCoreFiles()),
  };
}
