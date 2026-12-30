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
    'jingyan.baidu.com', 'baike.baidu.com',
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
  biliExplorer = null,
  traceHub,
  clock = () => new Date(),
}) {
  const graphFile = path.join(configStore.dataDir, 'interest-graph.json');
  const cardsFile = path.join(configStore.dataDir, 'knowledge-cards.md');
  const curiosityInFlight = new Set();
  const historyFile = path.join(configStore.dataDir, 'interest-history.json');
  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });

  function histories() {
    if (!fs.existsSync(historyFile)) return [];
    const items = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    if (!Array.isArray(items)) throw Error('兴趣记录格式异常');
    return items;
  }
  function interestHistory(topic) {
    return describeInterest(histories().find(i => i.topic === topic));
  }
  function describeInterest(item) {
    if (!item) return null;
    return { ...item, activeDays: new Set(item.events.filter(e => e.action !== 'pause')
      .map(e => localDay.format(new Date(e.at)))).size };
  }
  function reflectInterest({ topic, action, detail, related }) {
    const clean = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 120) : '';
    topic = clean(topic);
    detail = clean(detail);
    if (!topic || !detail || !['question', 'like', 'pause', 'revisit', 'connect'].includes(action))
      throw Error('请注明主题、变化和具体原因');
    related = action === 'connect' ? clean(related) : '';
    if (action === 'connect' && (!related || related === topic)) throw Error('请注明关联话题');
    const list = histories();
    const current = list.find(i => i.topic === topic) || { topic, state: 'exploring', events: [] };
    const now = new Date(clock()), prev = current.events.at(-1);
    if (prev && prev.action === action && prev.detail === detail && prev.related === related &&
        localDay.format(now) === localDay.format(new Date(prev.at))) return { topic, state: current.state, duplicate: true };
    if (action === 'pause') current.state = 'paused';
    else if (action === 'like') current.state = 'liked';
    else if (current.state === 'paused') current.state = 'exploring';
    current.events = [...current.events, { at: now.toISOString(), action, detail, related }].slice(-50);
    atomicWriteFile(historyFile, JSON.stringify([current, ...list.filter(i => i.topic !== topic)].slice(0, 200)), { mode: 0o600 });
    return { topic, state: current.state, count: current.events.length };
  }
  function pausedTopics() {
    return new Set(histories().filter(i => i.state === 'paused').map(i => i.topic));
  }

  function readDaemonTopics() {
    const autoDir = configStore.load()?.paths?.autonomousDir || '';
    if (!autoDir) return [];
    const fp = path.join(autoDir, 'interest-state.json');
    try {
      if (!fs.existsSync(fp)) return [];
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(raw?.topics)) return [];
      return raw.topics
        .map((t) => {
          const label = String(t?.label || t?.topic || '').trim().slice(0, 120);
          if (!label) return null;
          const weight = Number(t?.weight ?? 1) || 1;
          return {
            id: `dm-${crypto.createHash('sha1').update(label.toLowerCase()).digest('hex').slice(0, 8)}`,
            topic: label,
            weight: Number(weight.toFixed(2)),
            sourceHint: 'auto',
            priority: Math.max(10, Math.min(100, Math.round(weight * 58))),
            status: 'queued',
            lastExploredAt: null,
            cardSummary: '',
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function syncDaemonTopics(graph) {
    const daemonTopics = readDaemonTopics();
    if (!daemonTopics.length) return graph;
    const SEED_IDS = new Set(['t-ocean', 't-ai-mem', 't-anime']);
    const byName = new Map();
    const nextTopics = [];
    for (const t of graph.topics || []) {
      const untouchedSeed = SEED_IDS.has(t.id) && t.status === 'queued' && !t.lastExploredAt;
      if (untouchedSeed) continue;
      const key = String(t.topic || '').trim().toLowerCase();
      if (key) byName.set(key, t);
      nextTopics.push(t);
    }
    let changed = nextTopics.length !== (graph.topics || []).length;
    for (const dt of daemonTopics) {
      const existing = byName.get(dt.topic.toLowerCase());
      if (existing) {
        if (existing.weight !== dt.weight || existing.priority < dt.priority) {
          existing.weight = dt.weight;
          existing.priority = Math.max(existing.priority || 0, dt.priority);
          changed = true;
        }
      } else {
        nextTopics.push(dt);
        changed = true;
      }
    }
    if (!changed) return graph;
    const synced = { ...graph, topics: nextTopics.sort((a, b) => (b.priority || 0) - (a.priority || 0)) };
    atomicWriteFile(graphFile, `${JSON.stringify(synced, null, 2)}\n`, { mode: 0o600 });
    return synced;
  }

  function loadGraph() {
    let base;
    try {
      const raw = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
      base = {
        qualityAllowlist: Array.isArray(raw.qualityAllowlist) ? raw.qualityAllowlist : DEFAULT_GRAPH.qualityAllowlist,
        lowQualityDenylist: Array.isArray(raw.lowQualityDenylist) ? raw.lowQualityDenylist : DEFAULT_GRAPH.lowQualityDenylist,
        topics: Array.isArray(raw.topics) ? raw.topics : DEFAULT_GRAPH.topics,
      };
    } catch {
      base = structuredClone(DEFAULT_GRAPH);
      atomicWriteFile(graphFile, `${JSON.stringify(base, null, 2)}\n`, { mode: 0o600 });
    }
    return syncDaemonTopics(base);
  }

  function saveGraph(next) {
    const rawTopics = Array.isArray(next?.topics) ? next.topics : [];
    let prunedTopics = rawTopics;
    if (rawTopics.length > 35) {
      const active = rawTopics.filter((t) => t.status !== 'done' || ['t-ocean', 't-ai-mem', 't-anime'].includes(t.id));
      const done = rawTopics
        .filter((t) => t.status === 'done' && !['t-ocean', 't-ai-mem', 't-anime'].includes(t.id))
        .sort((a, b) => Date.parse(b.lastExploredAt || 0) - Date.parse(a.lastExploredAt || 0))
        .slice(0, 24);
      prunedTopics = [...active, ...done];
    }
    const cleanNext = prunedTopics === rawTopics ? next : { ...next, topics: prunedTopics };
    atomicWriteFile(graphFile, `${JSON.stringify(cleanNext, null, 2)}\n`, { mode: 0o600 });
    return cleanNext;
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

  async function replenishCuriosityQueue({ useLlm = false } = {}) {
    const g = loadGraph();
    const existingSet = new Set(g.topics.map((t) => String(t.topic || '').trim().toLowerCase()));
    const added = [];
    const cfg = configStore.load();

    // 1) 若开启模型：结合近期记忆与已探索主题，自己想出 2 个新的好奇方向（去重）
    if (useLlm && llmEngine) {
      try {
        const recentMems = memoryEngine?.listItems?.({ viewer: { includeGlobal: true, privateKeys: ['direct', 'pet'] }, status: 'active', limit: 6 }) || [];
        const memHints = recentMems.map((m) => String(m.payload?.title || m.payload?.text || '').slice(0, 40)).filter(Boolean);
        const doneTopics = g.topics.slice(0, 10).map((t) => t.topic);
        const res = await llmEngine.chat({
          channel: 'autonomous',
          role: cfg.thinking?.applyToInterest !== false ? 'thinking' : 'chat',
          system: '你是小鲸。请输出严格的 JSON 数组，不要多余解释。',
          messages: [{
            role: 'user',
            content: `结合你最近记住的事（${memHints.join('、') || '海洋生物、动画制作、AI记忆'}）以及你已经看过的主题（${doneTopics.join('、') || '无'}），自己挑 3～4 个真正好奇、具体、跨越技术/科学/人文/二次元等不同领域的主题去查百科、论文、GitHub、番组或自由网页。格式：[{"topic":"具体关键词","sourceHint":"wikipedia|arxiv|github|bangumi|auto"}]`,
          }],
          stream: false,
        });
        const m = /\[[\s\S]*\]/.exec(String(res?.text || ''));
        if (m) {
          const parsed = JSON.parse(m[0]);
          if (Array.isArray(parsed)) {
            for (const row of parsed.slice(0, 4)) {
              const title = String(row?.topic || '').trim().slice(0, 100);
              if (!title || existingSet.has(title.toLowerCase())) continue;
              existingSet.add(title.toLowerCase());
              added.push(addTopic({ topic: title, sourceHint: row?.sourceHint || 'auto', priority: 72 }));
            }
          }
        }
      } catch {}
    }

    // 2) 从已配置的 RSS 订阅源抓取未读头条作为好奇主题（零模型费用）
    const feeds = Array.isArray(cfg.explore?.rssFeeds) ? cfg.explore.rssFeeds : [];
    if (webExplorer?.readRss && feeds.length) {
      for (const feed of feeds) {
        if (!feed?.url || added.length >= 8) break;
        try {
          const r = await webExplorer.readRss({ url: feed.url, limit: 8 });
          let feedPicked = 0;
          for (const it of (r.items || [])) {
            if (feedPicked >= 2 || added.length >= 8) break;
            const title = String(it?.title || '').replace(/\s+/g, ' ').trim().slice(0, 90);
            if (!title || existingSet.has(title.toLowerCase())) continue;
            existingSet.add(title.toLowerCase());
            const gNow = loadGraph();
            const item = {
              id: `t-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
              topic: title,
              sourceHint: 'web',
              ...(it.url ? { seedUrl: it.url } : {}),
              priority: 65,
              status: 'queued',
              lastExploredAt: null,
              cardSummary: '',
            };
            gNow.topics.unshift(item);
            saveGraph(gNow);
            added.push(item);
            feedPicked += 1;
          }
        } catch {}
      }
    }

    // 3) 若完全离线无 RSS，则把超过 72 小时未重访的最老主题重新排入队列
    if (!added.length) {
      const gNow = loadGraph();
      const stale = gNow.topics
        .filter((t) => t.status === 'done' && (!t.lastExploredAt || (Date.now() - Date.parse(t.lastExploredAt)) > 72 * 3_600_000))
        .sort((a, b) => Date.parse(a.lastExploredAt || 0) - Date.parse(b.lastExploredAt || 0))[0];
      if (stale) {
        stale.status = 'queued';
        saveGraph(gNow);
        added.push(stale);
      }
    }

    if (added.length) {
      traceHub?.record({
        channel: 'autonomous',
        stage: 'info',
        summary: `自动续添 ${added.length} 个新好奇主题：${added.map((x) => `「${x.topic.slice(0, 20)}」`).join('、')}`,
      });
    }
    return added;
  }

  const isTopicCoolingDown = (t, now = Date.now()) => Boolean(t?.cooldownUntil && Date.parse(t.cooldownUntil) > now);

  async function runCuriosityCycle(options = {}) {
    const requested = String(options.topic || '').trim();
    const graph = loadGraph();
    const selected = requested ? null : graph.topics.filter((t) => t.status === 'queued' && !isTopicCoolingDown(t)).sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
    const key = requested ? `topic:${requested.toLowerCase()}` : selected ? `id:${selected.id}` : 'queue:empty';
    if (curiosityInFlight.has(key)) throw new Error(`正在探索主题：${requested || selected?.topic || '队列'}，请勿重复并发触发`);
    curiosityInFlight.add(key);
    try { return await runCuriosityCycleCore(options); } finally { curiosityInFlight.delete(key); }
  }

  async function runCuriosityCycleCore({
    topic = '',
    sourceHint = '',
    useLlm = false,
    useEgo = false,
    saveToMemory = true,
    autoReplenish = true,
  } = {}) {
    let g = loadGraph();
    let chosen = null;
    if (topic.trim()) {
      chosen = { id: '', topic: topic.trim(), sourceHint: sourceHint || 'auto' };
    } else {
      const paused = pausedTopics();
      const eligible = t => t.status === 'queued' && !paused.has(t.topic) && !isTopicCoolingDown(t);
      let queued = g.topics.filter(eligible).sort((a, b) => (b.priority || 0) - (a.priority || 0));
      chosen = queued[0];
      if (!chosen && autoReplenish) {
        await replenishCuriosityQueue({ useLlm });
        g = loadGraph();
        queued = g.topics.filter(eligible).sort((a, b) => (b.priority || 0) - (a.priority || 0));
        chosen = queued[0];
      }
      if (!chosen) throw new Error('兴趣探索队列已空，且未能自动续添新主题');
    }

    const hint = sourceHint || chosen.sourceHint || 'auto';
    const isAuthSource = ['wikipedia', 'arxiv', 'openalex', 'github', 'bangumi'].includes(hint);

    // 1. 搜 3 条（若自带 RSS seedUrl 则直接进入质量评分，否则权威源或免费搜索 + 质量过滤）
    let rawHits = [];
    let usedChannel = hint;
    if (chosen.seedUrl) {
      rawHits = [{ title: chosen.topic, url: chosen.seedUrl, snippet: chosen.topic }];
      usedChannel = 'rss:feed';
    } else if (isAuthSource) {
      const res = await authorityExplorer.query({ source: hint, query: chosen.topic, limit: 8 });
      rawHits = res.items || [];
      usedChannel = `authority:${hint}`;
      if (!rawHits.length && webExplorer?.search) {
        try {
          const fb = await webExplorer.search({ query: chosen.topic, maxResults: 10 });
          rawHits = fb.results || [];
          usedChannel = `web:${fb.engine}`;
        } catch {}
      }
    } else {
      const res = await webExplorer.search({ query: chosen.topic, maxResults: 10 });
      rawHits = res.results || [];
      usedChannel = `web:${res.engine}`;
    }

    let filtered = scoreAndFilterCandidates(rawHits, {
      allowlist: g.qualityAllowlist,
      denylist: g.lowQualityDenylist,
    }).slice(0, 6);

    if (!filtered.length && webExplorer?.search) {
      const rawTopic = String(chosen.topic || '').trim();
      const slashParts = rawTopic.split(/[\/／]+/).map((s) => s.trim()).filter(Boolean);
      let broadQuery = '';
      if (/[\/／]/.test(rawTopic) && slashParts.length >= 1) {
        broadQuery = slashParts.find((p) => p.length >= 2) || slashParts[0];
      } else {
        const spaceParts = rawTopic.split(/\s+/).filter(Boolean);
        if (spaceParts.length > 1) {
          broadQuery = spaceParts.slice(0, Math.min(2, spaceParts.length - 1)).join(' ');
        }
      }
      if (broadQuery && broadQuery !== rawTopic) {
        try {
          const retryRes = await webExplorer.search({ query: broadQuery, maxResults: 10 });
          const retryFiltered = scoreAndFilterCandidates(retryRes.results || [], {
            allowlist: g.qualityAllowlist,
            denylist: g.lowQualityDenylist,
          }).slice(0, 6);
          if (retryFiltered.length) {
            filtered = retryFiltered;
            usedChannel = `web:${retryRes.engine}`;
            traceHub?.record({
              channel: 'autonomous',
              stage: 'info',
              summary: `主题「${chosen.topic}」初次检索无结果，已放宽为「${broadQuery}」重试命中 ${retryFiltered.length} 条`,
            });
          }
        } catch {}
      }
    }

    if (!filtered.length) {
      if (chosen.id) {
        const latest = loadGraph();
        const target = latest.topics.find((t) => t.id === chosen.id);
        if (target) {
          target.emptyStreak = Math.max(0, Number(target.emptyStreak) || 0) + 1;
          target.lastEmptyAt = new Date().toISOString();
          if (target.emptyStreak >= 2) {
            const cooldownHours = Math.min(72, 6 * (2 ** (target.emptyStreak - 2)));
            target.cooldownUntil = new Date(Date.now() + cooldownHours * 3_600_000).toISOString();
            traceHub?.record({
              channel: 'autonomous',
              stage: 'info',
              summary: `主题「${chosen.topic}」连续 ${target.emptyStreak} 次零结果，已自动冷却 ${cooldownHours} 小时防空转`,
            });
          }
          saveGraph(latest);
        }
      }
      throw new Error(`主题「${chosen.topic}」未找到通过质量筛选的结果`);
    }

    const looksBlockedOrThin = (txt) => {
      const s = String(txt || '').trim();
      if (s.length < 180) return true;
      return s.length < 900 && /正在验证|验证成功，等待响应|verify you are human|just a moment|attention required|cf-chl|请开启\s*javascript|本月赠阅|免费额度已用完|剩余内容[^。\n]{0,16}订阅|开通会员|登录(?:后)?查看(?:全部|全文)|subscribe to (?:read|continue)|subscribers only|paywall|sign in to read/i.test(s);
    };

    const isLowValueFollowLink = (u) => {
      const s = String(u || '');
      if (!/^https?:\/\//i.test(s)) return true;
      return /(?:^https?:\/\/search\.bilibili\.com\/|\/wiki\/(?:Main_Page|Special:|Wikipedia:|Help:|Talk:|Category:|File:|Portal:|Template:|User:|首页)|\/(?:login|signin|register|signup|passport|search|tag|tags|archive|archives)(?:[/?#]|$))/i.test(s);
    };

    // 2. 精读候选（第 1 条若撞安全验证/正文过短则自动顺延第 2/3 条）并走 Spill-to-Disk 落盘
    let top = filtered[0];
    let digest = null;
    for (let ci = 0; ci < filtered.length; ci += 1) {
      const cand = filtered[ci];
      let candDigest = null;
      const biliBvMatch = /bilibili\.com\/video\/(BV[0-9A-Za-z]{8,14})/i.exec(String(cand.url || ''));
      if (biliBvMatch && biliExplorer?.fetchVideoRichContext) {
        try {
          const rich = await biliExplorer.fetchVideoRichContext(biliBvMatch[1], {
            visionEngine,
            channel: 'autonomous',
          });
          if (rich?.ok && rich.summaryText && rich.summaryText.length >= 80) {
            candDigest = exploreCache.spillAndSummarize({
              title: rich.detail?.title || cand.title || chosen.topic,
              url: cand.url || '',
              source: `${usedChannel}:bili_rich`,
              rawText: rich.summaryText,
              links: [],
            });
          }
        } catch {}
      }
      if (!candDigest && useEgo && cand.url) {
        try {
          const egoRes = await egoExplorer.exploreInteractive({ url: cand.url, scrollSteps: 3, followOneLink: true, captureScreenshot: false });
          if (egoRes.ok) candDigest = egoRes.digest;
        } catch {}
      }
      if (!candDigest) {
        let rawText = `${cand.title}\n${cand.snippet || ''}`;
        let links = [];
        let pageImages = [];
        if (!isAuthSource && cand.url) {
          try {
            const page = await webExplorer.readPage({ url: cand.url, renderJs: false, maxChars: 12000 });
            rawText = page.text || rawText;
            links = page.links || [];
            pageImages = Array.isArray(page.images) ? page.images : [];
            const extLink = links.find((l) => l?.url && l.url !== cand.url && !isLowValueFollowLink(l.url) && !g.lowQualityDenylist.some((d) => String(l.url).toLowerCase().includes(d.toLowerCase())));
            if (extLink && rawText.length >= 300) {
              try {
                const subPage = await webExplorer.readPage({ url: extLink.url, renderJs: false, maxChars: 4500, autoEgoFallback: false });
                if (subPage?.text && subPage.text.length >= 200) {
                  rawText = `${rawText}\n\n--- 顺链延伸阅读：${subPage.title || extLink.text} (${extLink.url}) ---\n${subPage.text}`;
                }
              } catch {}
            }
          } catch {}
          if (rawText.length < 300 && egoExplorer?.exploreInteractive) {
            try {
              const egoFallback = await egoExplorer.exploreInteractive({ url: cand.url, scrollSteps: 3, followOneLink: true, captureScreenshot: false });
              if (egoFallback?.ok && egoFallback.digest) candDigest = egoFallback.digest;
            } catch {}
          }
        }
        if (!candDigest) {
          const cfg = configStore.load();
          if (pageImages.length && visionEngine?.describeImages && cfg.vision?.enabled !== false && cfg.vision?.enableInBrowse !== false) {
            try {
              const vis = await visionEngine.describeImages({
                urls: pageImages.slice(0, 2),
                prompt: `这是网页《${cand.title || chosen.topic}》中的关键配图。请简明概括图里展示的核心信息、图表结论或视觉内容（140字内，纯文本）。`,
                channel: 'autonomous',
              });
              if (vis?.ok && vis.description) {
                rawText = `${rawText}\n\n【网页关键配图（${vis.model || '识图'}）】\n${vis.description}`;
              }
            } catch {}
          }
          candDigest = exploreCache.spillAndSummarize({
            title: cand.title || chosen.topic,
            url: cand.url || '',
            source: usedChannel,
            rawText,
            links,
          });
        }
      }
      const preview = `${candDigest?.coreSummary || ''} ${(candDigest?.keyFacts || []).join(' ')}`;
      if (!digest) { top = cand; digest = candDigest; }
      if (!looksBlockedOrThin(preview)) { top = cand; digest = candDigest; break; }
    }

    // 3. 提炼 ≤200 字知识卡片（可选调用模型，默认零费用结构化提炼）
    const confidence = isAuthSource || top.trusted ? 0.85 : 0.7;
    let cardText = `${digest.coreSummary}${digest.keyFacts[1] ? `；${digest.keyFacts[1]}` : ''}`.slice(0, 200);
    if (useLlm && llmEngine) {
      try {
        const cfg = configStore.load();
        const llmInput = digest.excerpt
          ? `${digest.compactText}\n\n【清洗后正文摘录】\n${digest.excerpt}`
          : digest.compactText;
        const llmRes = await llmEngine.chat({
          channel: 'autonomous',
          role: cfg.thinking?.applyToInterest !== false ? 'thinking' : 'chat',
          system: '你是小鲸。请把下面的探索摘要与正文摘录提炼成不超过 180 字的中文知识卡片，优先提炼主题本身的核心事实，忽略导航/皮肤设置/推荐列表等页面壳子，说人话、不编造未出现的内容。',
          messages: [{ role: 'user', content: llmInput }],
          stream: false,
        });
        if (llmRes.text?.trim()) cardText = llmRes.text.trim().slice(0, 200);
      } catch {}
    }

    // 4. 落盘 knowledge-cards.md、DAILY-BROWSE-YYYY-MM-DD.md 与共享记忆库
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const mdLine = `- [${stamp} | ${usedChannel} | 可信度 ${confidence}] **${chosen.topic}** → ${cardText}（来源：${top.url || '无'} · 缓存：${digest.cacheFile}）\n`;
    fs.appendFileSync(cardsFile, mdLine, 'utf8');

    try {
      const autoDir = configStore.load()?.paths?.autonomousDir || '';
      if (autoDir) {
        fs.mkdirSync(autoDir, { recursive: true });
        const todayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
        const hhmm = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' });
        const dailyFile = path.join(autoDir, `DAILY-BROWSE-${todayKey}.md`);
        if (!fs.existsSync(dailyFile)) {
          fs.writeFileSync(dailyFile, `# 今日上网记录（${todayKey}）\n\n## 看完的内容\n\n`, 'utf8');
        }
        let curMd = fs.readFileSync(dailyFile, 'utf8');
        if (!/^##\s+看完的内容/m.test(curMd)) curMd = `${curMd.trimEnd()}\n\n## 看完的内容\n\n`;
        const idx = (curMd.match(/^\d+\.\s+\[/gm) || []).length + 1;
        const safeTitle = String(top.title || chosen.topic).replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 90);
        const safeUrl = /^https?:\/\//i.test(top.url || '') ? top.url : `https://www.bing.com/search?q=${encodeURIComponent(chosen.topic)}`;
        const oneLineCard = cardText.replace(/\s+/g, ' ').trim().slice(0, 180);
        const entry = `${idx}. [${safeTitle}](${safeUrl})\n   ${hhmm} · 主题：${chosen.topic} · 方式：${usedChannel}\n   摘录：${oneLineCard}\n`;
        fs.writeFileSync(dailyFile, `${curMd.replace(/\s*$/, '\n')}${entry}`, 'utf8');
      }
    } catch {}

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
      const latest = loadGraph();
      const target = latest.topics.find((t) => t.id === chosen.id);
      if (target) {
        target.status = 'done';
        target.lastExploredAt = new Date().toISOString();
        target.cardSummary = cardText;
        target.emptyStreak = 0;
        delete target.cooldownUntil;
        saveGraph(latest);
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
      picked: { title: top.title || chosen.topic, url: top.url || '' },
      channel: usedChannel,
      candidates: filtered,
      digest,
      cardText,
      confidence,
      memorySaved,
      cardsFile,
    };
  }

  function getInterestSummaryText({ maxChars = 360 } = {}) {
    const g = loadGraph();
    const records = histories();
    const known = new Set(records.map(t => t.topic));
    const active = records.filter(t => t.state !== 'paused');
    const candidates = g.topics.filter(t => !known.has(t.topic) && !['t-ocean', 't-ai-mem', 't-anime'].includes(t.id));
    const summary = [
      ...active.slice(0, 5).map(t => (t.state === 'liked' ? '曾表示喜欢 ' : '曾主动关注 ') + t.topic),
      ...candidates.slice(0, 8).map(t => (t.lastExploredAt ? '浏览过 ' : '候选 ') + t.topic +
        (Number(t.weight) > 1.05 ? '(权重' + Number(t.weight).toFixed(1) + ')' : '')),
    ];
    if (!summary.length) return '';
    return ('【兴趣线索】候选和浏览记录不代表喜好，可以改变主意。\n' + summary.join('、')).slice(0, maxChars);
  }

  function recentInterests() {
    return histories().slice(0, 5).map(describeInterest).map(({ topic, state, activeDays, events }) =>
      ({ topic, state, activeDays, latest: events.at(-1) }));
  }
  return { recentInterests, reflectInterest, interestHistory, loadGraph, addTopic, removeTopic, updateFilters, replenishCuriosityQueue, runCuriosityCycle, getInterestSummaryText, cardsFile };
}
