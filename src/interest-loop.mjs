/**
 * 「吃点好的」高信噪比兴趣图谱与自主探索闭环（方向 2）。
 *
 * 闭环流程：
 *   挑 1 个好奇主题 → 搜 3 条（优先权威源 / 过滤低质营销号域名）→ 精读 1 篇（走 Spill-to-Disk 落盘）
 *   → 提炼 ≤200 字知识卡片（附出处 URL、可信度与本地原文缓存）→ 写入共享记忆库与 knowledge-cards.md。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

const DEFAULT_GRAPH = {
  qualityAllowlist: [
    'wikipedia.org', 'arxiv.org', 'openalex.org', 'github.com',
    'ruanyifeng.com', 'sspai.com', 'bgm.tv', 'bilibili.com', 'developer.mozilla.org',
  ],
  lowQualityDenylist: [
    'baijiahao.baidu.com', 'm.sohu.com/a/', '163.com/dy/article', '360doc.com',
  ],
  topics: [
    { id: 't-ocean', topic: '深海鲸落生态系统的最新研究', sourceHint: 'wikipedia', priority: 90, status: 'queued', lastExploredAt: null, cardSummary: '' },
    { id: 't-ai-mem', topic: 'LLM agent long-term episodic memory', sourceHint: 'arxiv', priority: 85, status: 'queued', lastExploredAt: null, cardSummary: '' },
    { id: 't-anime', topic: '京都动画 近年作品与制作风格', sourceHint: 'bangumi', priority: 75, status: 'queued', lastExploredAt: null, cardSummary: '' },
  ],
};

export function scoreAndFilterCandidates(items, { allowlist = [], denylist = [] } = {}) {
  const deny = denylist.map((d) => String(d).toLowerCase()).filter(Boolean);
  const allow = allowlist.map((a) => String(a).toLowerCase()).filter(Boolean);
  return (items || [])
    .filter((it) => {
      const u = String(it?.url || '').toLowerCase();
      return !deny.some((d) => u.includes(d));
    })
    .map((it) => {
      const u = String(it?.url || '').toLowerCase();
      const trusted = allow.some((a) => u.includes(a));
      return { ...it, trusted, rankScore: (trusted ? 2 : 1) + (it.snippet?.length > 40 ? 0.5 : 0) };
    })
    .sort((a, b) => b.rankScore - a.rankScore);
}

export function createInterestLoop({
  configStore,
  webExplorer,
  authorityExplorer,
  egoExplorer,
  exploreCache,
  memoryEngine,
  llmEngine,
  visionEngine = null,
  traceHub,
}) {
  const graphFile = path.join(configStore.dataDir, 'interest-graph.json');
  const cardsFile = path.join(configStore.dataDir, 'knowledge-cards.md');

  function loadGraph() {
    try {
      const raw = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
      return {
        qualityAllowlist: Array.isArray(raw.qualityAllowlist) ? raw.qualityAllowlist : DEFAULT_GRAPH.qualityAllowlist,
        lowQualityDenylist: Array.isArray(raw.lowQualityDenylist) ? raw.lowQualityDenylist : DEFAULT_GRAPH.lowQualityDenylist,
        topics: Array.isArray(raw.topics) ? raw.topics : DEFAULT_GRAPH.topics,
      };
    } catch {
      atomicWriteFile(graphFile, `${JSON.stringify(DEFAULT_GRAPH, null, 2)}\n`, { mode: 0o600 });
      return structuredClone(DEFAULT_GRAPH);
    }
  }

  function saveGraph(next) {
    atomicWriteFile(graphFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    return next;
  }

  function addTopic({ topic, sourceHint = 'auto', priority = 70 }) {
    const clean = String(topic ?? '').trim().slice(0, 120);
    if (!clean) throw new Error('探索主题不能为空');
    const g = loadGraph();
    const item = {
      id: `t-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      topic: clean,
      sourceHint: ['auto', 'wikipedia', 'arxiv', 'openalex', 'github', 'bangumi', 'web'].includes(sourceHint) ? sourceHint : 'auto',
      priority: Math.max(1, Math.min(100, Number(priority) || 70)),
      status: 'queued',
      lastExploredAt: null,
      cardSummary: '',
    };
    g.topics.unshift(item);
    saveGraph(g);
    return item;
  }

  function removeTopic(id) {
    const g = loadGraph();
    g.topics = g.topics.filter((t) => t.id !== id);
    return saveGraph(g);
  }

  function updateFilters({ qualityAllowlist, lowQualityDenylist }) {
    const g = loadGraph();
    if (Array.isArray(qualityAllowlist)) g.qualityAllowlist = qualityAllowlist.map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(lowQualityDenylist)) g.lowQualityDenylist = lowQualityDenylist.map((s) => String(s).trim()).filter(Boolean);
    return saveGraph(g);
  }

  async function runCuriosityCycle({
    topic = '',
    sourceHint = '',
    useLlm = false,
    useEgo = false,
    saveToMemory = true,
  } = {}) {
    const g = loadGraph();
    let chosen = null;
    if (topic.trim()) {
      chosen = { id: '', topic: topic.trim(), sourceHint: sourceHint || 'auto' };
    } else {
      const queued = g.topics.filter((t) => t.status === 'queued').sort((a, b) => (b.priority || 0) - (a.priority || 0));
      chosen = queued[0];
      if (!chosen) throw new Error('兴趣探索队列已空，请先添加新的好奇主题');
    }

    const hint = sourceHint || chosen.sourceHint || 'auto';
    const isAuthSource = ['wikipedia', 'arxiv', 'openalex', 'github', 'bangumi'].includes(hint);

    // 1. 搜 3 条（权威源优先，或通用免费搜索 + 质量过滤）
    let rawHits = [];
    let usedChannel = hint;
    if (isAuthSource) {
      const res = await authorityExplorer.query({ source: hint, query: chosen.topic, limit: 5 });
      rawHits = res.items || [];
      usedChannel = `authority:${hint}`;
    } else {
      const res = await webExplorer.search({ query: chosen.topic, maxResults: 6 });
      rawHits = res.results || [];
      usedChannel = `web:${res.engine}`;
    }

    const filtered = scoreAndFilterCandidates(rawHits, {
      allowlist: g.qualityAllowlist,
      denylist: g.lowQualityDenylist,
    }).slice(0, 3);

    if (!filtered.length) throw new Error(`主题「${chosen.topic}」未找到通过质量筛选的结果`);
    const top = filtered[0];

    // 2. 精读第 1 条并走 Spill-to-Disk 落盘
    let digest;
    if (useEgo && top.url) {
      const egoRes = await egoExplorer.exploreInteractive({ url: top.url, scrollSteps: 1, captureScreenshot: false });
      if (egoRes.ok) digest = egoRes.digest;
    }
    if (!digest) {
      let rawText = `${top.title}\n${top.snippet || ''}`;
      let links = [];
      let pageImages = [];
      if (!isAuthSource && top.url) {
        try {
          const page = await webExplorer.readPage({ url: top.url, renderJs: false, maxChars: 6000 });
          rawText = page.text || rawText;
          links = page.links || [];
          pageImages = Array.isArray(page.images) ? page.images : [];
        } catch {}
        // 若常规抓取拿到的正文过短（SPA/动态渲染页），自动降级用 Ego 多步滚动展开深挖（遇验证墙自动记入协助验证）
        if (rawText.length < 300 && egoExplorer?.exploreInteractive) {
          try {
            const egoFallback = await egoExplorer.exploreInteractive({ url: top.url, scrollSteps: 2, captureScreenshot: false });
            if (egoFallback?.ok && egoFallback.digest) digest = egoFallback.digest;
          } catch {}
        }
      }
      if (!digest) {
        const cfg = configStore.load();
        if (pageImages.length && visionEngine?.describeImages && cfg.vision?.enabled !== false && cfg.vision?.enableInBrowse !== false) {
          try {
            const vis = await visionEngine.describeImages({
              urls: pageImages.slice(0, 2),
              prompt: `这是网页《${top.title || chosen.topic}》中的关键配图。请简明概括图里展示的核心信息、图表结论或视觉内容（140字内，纯文本）。`,
              channel: 'autonomous',
            });
            if (vis?.ok && vis.description) {
              rawText = `${rawText}\n\n【网页关键配图（${vis.model || '识图'}）】\n${vis.description}`;
            }
          } catch {}
        }
        digest = exploreCache.spillAndSummarize({
          title: top.title || chosen.topic,
          url: top.url || '',
          source: usedChannel,
          rawText,
          links,
        });
      }
    }

    // 3. 提炼 ≤200 字知识卡片（可选调用模型，默认零费用结构化提炼）
    const confidence = isAuthSource || top.trusted ? 0.85 : 0.7;
    let cardText = `${digest.coreSummary}${digest.keyFacts[1] ? `；${digest.keyFacts[1]}` : ''}`.slice(0, 200);
    if (useLlm && llmEngine) {
      try {
        const cfg = configStore.load();
        const llmRes = await llmEngine.chat({
          channel: 'autonomous',
          role: cfg.thinking?.applyToInterest !== false ? 'thinking' : 'chat',
          system: '你是小鲸。请把下面的探索摘要提炼成不超过 180 字的中文知识卡片，说人话、讲清事实、不编造未出现的内容。',
          messages: [{ role: 'user', content: digest.compactText }],
          stream: false,
        });
        if (llmRes.text?.trim()) cardText = llmRes.text.trim().slice(0, 200);
      } catch {}
    }

    // 4. 落盘 knowledge-cards.md 与共享记忆库
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const mdLine = `- [${stamp} | ${usedChannel} | 可信度 ${confidence}] **${chosen.topic}** → ${cardText}（来源：${top.url || '无'} · 缓存：${digest.cacheFile}）\n`;
    fs.appendFileSync(cardsFile, mdLine, 'utf8');

    let memorySaved = null;
    if (saveToMemory && memoryEngine) {
      memorySaved = memoryEngine.addMemory({
        title: `自由探索：${chosen.topic.slice(0, 50)}`,
        text: `${cardText}\n来源：${top.url || usedChannel}`,
        visibility: 'private',
        platform: 'cross',
        scopeKey: 'pet',
        sourceKind: 'curiosity_explore',
        confidence,
        importance: 55,
      });
    }

    if (chosen.id) {
      const target = g.topics.find((t) => t.id === chosen.id);
      if (target) {
        target.status = 'done';
        target.lastExploredAt = new Date().toISOString();
        target.cardSummary = cardText;
        saveGraph(g);
      }
    }

    traceHub?.record({
      channel: 'autonomous',
      stage: 'wake',
      summary: `自主探索闭环完成「${chosen.topic.slice(0, 24)}」(${usedChannel} · 省 ${digest.savedPct}% token)`,
    });

    return {
      ok: true,
      topic: chosen.topic,
      channel: usedChannel,
      candidates: filtered,
      digest,
      cardText,
      confidence,
      memorySaved,
      cardsFile,
    };
  }

  return { loadGraph, addTopic, removeTopic, updateFilters, runCuriosityCycle, cardsFile };
}
