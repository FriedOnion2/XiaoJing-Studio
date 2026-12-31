import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createMemoryLifecycle } from "../../src/memory-lifecycle.mjs";
import { createMemoryVaultBridge } from "../../src/memory-vault.mjs";
import { createQqOneBotService } from "../../src/qq-onebot.mjs";
import path from "node:path";
import { createPersonaEngine, selectPersonaByBudget } from "../../src/persona.mjs";
import { createMemoryEngine } from "../../src/memory.mjs";
import { createBudgetLedger, createLlmEngine } from "../../src/llm.mjs";
import { createTraceHub } from "../../src/trace.mjs";
import { evaluateGroupReadPolicy, extractImageUrlsFromOneBotMessage, findOutboundLeaks, normalizeHumanReply, splitMessageBySentences } from "../../src/guards.mjs";
import { createXiaoJingApp } from "../../src/server.mjs";
import { assertSafePublicUrl, createWebExplorer, ensureDomesticNoProxy, extractReadablePage, findExistingDomainProfile, isSearchBatchRelevant, parseSo360Html } from "../../src/web-explore.mjs";
import { isAllowedOutboundLocalImage, loadOutboundImage, parseSendImageDirectives, searchPublicImages, stripSendImageDirectives } from "../../src/outbound-image.mjs";
import { createBiliExplorer } from "../../src/bili-explore.mjs";
import { buildCleanExcerpt, createExploreCache, extractKeyFacts } from "../../src/explore-cache.mjs";
import { createAuthorityExplorer } from "../../src/authority-sources.mjs";
import { createEgoExplorer } from "../../src/ego-explorer.mjs";
import { createInterestLoop, scoreAndFilterCandidates } from "../../src/interest-loop.mjs";
import { detectOnlineIntent, gatherAutoOnlineContext } from "../../src/auto-grounding.mjs";
import { assertAllowedCodeTarget, scanCodeSafety } from "../../src/evolution-guard.mjs";
import { createSelfSkillsStore } from "../../src/self-skills.mjs";
import { createSelfEvolutionEngine, auditRecentStyleSlop } from "../../src/self-evolution.mjs";
import { createAutonomousLoop, isWithinActiveHours, isWithinQuietHours } from "../../src/autonomous.mjs";
import { createHumanVerifyService } from "../../src/human-verify.mjs";
import { createVisionEngine, extractHtmlImageUrls } from "../../src/vision.mjs";
import { exportCapabilityConfig, importCapabilityConfig, resetCapabilityConfig, testCapabilityConnection } from "../../src/capability-import.mjs";
import { importMemoriesIncremental } from "../../src/memory-import.mjs";
import { createImageSourceFinder, dataUrlToImageInput, hasImageSourceIntent } from "../../src/image-source.mjs";
import { parseBox2d } from "../../src/image-crop.mjs";
import { detectKnowledgeGapFallback, parseProactiveDirective, runChatWithProactiveSearch, stripProactiveDirectives } from "../../src/proactive-search.mjs";
import { createMcpClient } from "../../src/mcp-client.mjs";
import { bootstrapWorkspace, getOnboardingStatus } from "../../src/onboarding.mjs";
import { resolveAgyBinary } from "../../src/agy-cli.mjs";
import { assertIsolated, createMockAgySpawn, makeTempDir, testConfig, testConfig as makeIsoStore } from "../helpers/isolated-env.mjs";

export async function registerExploreBiliSearchTests(test) {
await test('explore & bili: SSRF 防护、免费搜索、网页正文/RSS 解析与 B 站只读检索', async () => {
  // 1) SSRF 必须阻断回环与内网 IP
  await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1:3100/secret'), /SSRF/);
  await assert.rejects(() => assertSafePublicUrl('http://192.168.1.1/admin'), /SSRF/);
  await assert.rejects(() => assertSafePublicUrl('file:///C:/Windows/win.ini'), /http/);

  const mockLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const mockFetch = async (u) => {
    const s = String(u);
    if (s.includes('bing.com/search?format=rss')) {
      return new Response('<rss><channel><item><title>AI 探索测试</title><link>https://example.com/a</link><description>摘要内容</description></item></channel></rss>', { status: 200 });
    }
    if (s.includes('example.com/article')) {
      return new Response('<html><head><title>测试文章</title></head><body><main><p>这是小鲸看到的真实正文内容，非常清晰。</p></main></body></html>', { status: 200 });
    }
    if (s.includes('api.bilibili.com/x/web-interface/popular')) {
      return new Response(JSON.stringify({ code: 0, data: { list: [{ bvid: 'BV1xx411c7mD', title: '热门科普视频', owner: { name: '测试UP' }, stat: { view: 9999, danmaku: 120 }, desc: '很好看' }] } }), { status: 200 });
    }
    if (s.includes('api.bilibili.com/x/web-interface/search/type')) {
      return new Response(JSON.stringify({ code: 0, data: { result: [{ bvid: 'BV1ab411c7mD', title: '<em class="keyword">鲸鱼</em>纪录片', author: '海洋馆', play: 8888, description: '深海世界' }] } }), { status: 200 });
    }
    throw new Error(`unexpected mock url: ${s}`);
  };

  const web = createWebExplorer(null, null, { fetchImpl: mockFetch, lookupImpl: mockLookup });
  const sr = await web.search({ query: '人工智能探索' });
  assert.equal(sr.ok, true);
  assert.equal(sr.results[0].title, 'AI 探索测试');

  // Bing 串台垃圾结果必须被相关性检验拦截，自动切至 360/Wikipedia
  assert.equal(isSearchBatchRelevant('克苏鲁的呼唤 第七版 规则', [{ title: '傲梅分区助手官网', url: 'https://diisktool.com', snippet: 'C盘扩容' }]), false);
  const parsedSo = parseSo360Html(`<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=1" data-mdurl="https://dice.example.com/coc7">CoC7 规则指南</a></h3><p class="res-desc">克苏鲁的呼唤七版车卡与检定</p></li>`, 4);
  assert.equal(parsedSo.length, 1);
  assert.equal(parsedSo[0].url, 'https://dice.example.com/coc7');
  const hijackWeb = createWebExplorer(null, null, {
    lookupImpl: mockLookup,
    fetchImpl: async (u, opts) => {
      const s = String(u);
      if (s.includes('www.so.com/s?')) return new Response('<li class="res-list"><h3 class="res-title"><a data-mdurl="https://dice.example.com/coc7">CoC7 跑团规则指南</a></h3><p class="res-desc">克苏鲁的呼唤第七版</p></li>', { status: 200 });
      if (s.includes('bing.com/search')) return new Response('<rss><channel><item><title>傲梅分区助手</title><link>https://diisktool.com</link><description>无损分区</description></item></channel></rss>', { status: 200 });
      if (s.includes('wikipedia.org')) {
        const ua = opts?.headers?.['user-agent'] || '';
        assert.ok(ua.startsWith('XiaoJingStudio/'), 'Wikipedia 检索应携带规范 UA');
        return new Response(JSON.stringify({ query: { search: [{ title: 'Call of Cthulhu', snippet: 'TRPG rule' }] } }), { status: 200 });
      }
      throw new Error(`unexpected: ${s}`);
    },
  });
  const zhClean = await hijackWeb.search({ query: 'CoC7 跑团规则' });
  assert.equal(zhClean.engine, 'so360');
  assert.equal(zhClean.results[0].url, 'https://dice.example.com/coc7');
  const bingHijackedFallback = await hijackWeb.search({ query: 'Call of Cthulhu rule', preferred: 'bing' });
  assert.equal(bingHijackedFallback.engine, 'wikipedia');

  const page = await web.readPage({ url: 'https://example.com/article' });
  assert.equal(page.title, '测试文章');
  assert.ok(page.text.includes('真实正文内容'));

  const bili = createBiliExplorer(null, { fetchImpl: mockFetch, home: os.tmpdir() });
  const pop = await bili.fetchPopular();
  assert.equal(pop.ok, true);
  assert.equal(pop.items[0].bvid, 'BV1xx411c7mD');

  const bSearch = await bili.searchVideos({ keyword: '鲸鱼' });
  assert.equal(bSearch.items[0].title, '鲸鱼纪录片');
});

await test('5大探索进阶能力: Spill落盘、五大权威源、Ego多步+人机门禁+视觉、兴趣图谱闭环', async () => {
  const tmp = makeTempDir('xj-adv-');
  try {
    // 1) Spill-to-Disk 落盘省 Token + 防路径穿越
    const cache = createExploreCache(tmp);
    const bigText = '深海鲸落是鲸鱼沉入海底后形成的独特生态系统，可以维持数十年生命演化。'.repeat(120);
    const digest = cache.spillAndSummarize({ title: '深海鲸落研究', url: 'https://zh.wikipedia.org/wiki/鲸落', source: 'web', rawText: bigText });
    assert.ok(fs.existsSync(digest.cacheFile), '原文应落盘');
    assert.ok(digest.savedPct >= 75, `预期省 Token >=75%，实际 ${digest.savedPct}%`);
    assert.equal(cache.readScreenshot('../config.json'), null, '必须拦截截图路径穿越');

    // 2) 五大只读权威结构化源
    const authFetch = async (u) => {
      const s = String(u);
      if (s.includes('export.arxiv.org')) {
        return new Response('<feed><entry><title>Episodic Memory Agents</title><id>http://arxiv.org/abs/2601.00001</id><published>2026-01-10T00:00:00Z</published><author><name>Alice</name></author><summary>Long-term memory benchmark.</summary></entry></feed>', { status: 200 });
      }
      if (s.includes('api.openalex.org')) {
        return new Response(JSON.stringify({ results: [{ display_name: 'Whale Fall Ecology', publication_year: 2025, cited_by_count: 88, open_access: { oa_url: 'https://example.org/oa' }, abstract_inverted_index: { Deep: [0], sea: [1], ecology: [2] } }] }), { status: 200 });
      }
      if (s.includes('api.github.com/repos/foo/bar/releases')) {
        return new Response(JSON.stringify([{ tag_name: 'v2.0.0', html_url: 'https://github.com/foo/bar/releases/tag/v2.0.0', body: 'New features' }]), { status: 200 });
      }
      if (s.includes('api.bgm.tv')) {
        return new Response(JSON.stringify({ list: [{ id: 100, type: 2, name_cn: '吹响！上低音号', air_date: '2015-04-07', rating: { score: 8.4 }, url: 'https://bgm.tv/subject/100' }] }), { status: 200 });
      }
      if (s.includes('wikipedia.org')) {
        return new Response(JSON.stringify({ query: { search: [{ title: '鲸落', snippet: '深海生态系统' }] } }), { status: 200 });
      }
      if (s.includes('/chat/completions')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '图里是一只发光的小鲸和深海图表。' } }] }), { status: 200 });
      }
      throw new Error(`unexpected url: ${s}`);
    };
    const auth = createAuthorityExplorer(null, { fetchImpl: authFetch });
    assert.equal((await auth.query({ source: 'arxiv', query: 'memory' })).items[0].title, 'Episodic Memory Agents');
    assert.ok((await auth.query({ source: 'openalex', query: 'whale' })).items[0].snippet.includes('Deep sea ecology'));
    assert.equal((await auth.query({ source: 'github', query: 'foo/bar' })).items[0].source, 'github:release');
    assert.equal((await auth.query({ source: 'bangumi', query: '上低音号' })).items[0].title, '吹响！上低音号');

    // 3) Ego 多步探索（含顺链+截图+人机校验拦截）+ 视觉读图
    const mockLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    let egoMode = 'ok';
    const mockEgoSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      let scriptBuf = '';
      child.stdin = { write: (c) => { scriptBuf += String(c); }, end: () => {} };
      child.kill = () => {};
      setImmediate(() => {
        if (egoMode === 'captcha') {
          child.stdout.emit('data', Buffer.from(`__XJ_EGO_INTERACTIVE__${JSON.stringify({ ok: false, needsHuman: true, reason: '遇到验证码' })}\n`));
        } else {
          const m = /writeFileSync\("([^"]+\.png)"/.exec(scriptBuf);
          if (m) fs.writeFileSync(m[1].replace(/\\\\/g, '\\'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
          child.stdout.emit('data', Buffer.from(`__XJ_EGO_INTERACTIVE__${JSON.stringify({
            ok: true, title: '多步探索页', text: '主页面正文非常详细，包含了完整的实验结论与数据支撑。'.repeat(20),
            snapshot: '[heading] 实验结论', links: [{ text: '参考原论文', url: 'https://arxiv.org/abs/2601.00001' }],
            followed: { title: '参考原论文', url: 'https://arxiv.org/abs/2601.00001', text: '原论文摘要内容。' },
            screenshotSaved: true,
          })}\n`));
        }
        child.emit('close', 0);
      });
      return child;
    };

    const cfgStore = testConfig(tmp);
    cfgStore.save({
      paths: { continuityDb: path.join(tmp, 'continuity.sqlite') },
      llm: { providers: [{ id: 'vis-mock', name: 'VisionMock', transport: 'openai', baseURL: 'http://127.0.0.1:19999/v1', model: 'vlm', supportsVision: true }], activeProviderId: 'vis-mock' },
    });
    const traceHub = createTraceHub({ dataDir: tmp });
    const ledger = createBudgetLedger(cfgStore);
    const llm = createLlmEngine(cfgStore, traceHub, ledger, { fetchImpl: authFetch });
    const ego = createEgoExplorer({ exploreCache: cache, llmEngine: llm, configStore: cfgStore, traceHub, spawnImpl: mockEgoSpawn, fetchImpl: authFetch, lookupImpl: mockLookup });

    const rEgo = await ego.exploreInteractive({ url: 'https://example.com/post', followOneLink: true, captureScreenshot: true });
    assert.equal(rEgo.ok, true);
    assert.ok(rEgo.digest.screenshotUrl && rEgo.followed?.title === '参考原论文');

    const vis = await ego.analyzeScreenshot({ screenshotFilename: rEgo.digest.screenshotUrl.split('/').pop(), providerId: 'vis-mock' });
    assert.equal(vis.ok, true);
    assert.ok(vis.analysis.includes('发光的小鲸'));

    egoMode = 'captcha';
    const rGate = await ego.exploreInteractive({ url: 'https://example.com/gate' });
    assert.equal(rGate.ok, false);
    assert.equal(rGate.needsHuman, true);

    // 4) 「吃点好的」过滤低质营销号 + 兴趣图谱自主探索闭环
    const ranked = scoreAndFilterCandidates(
      [{ url: 'https://baijiahao.baidu.com/s?id=1', title: '营销号' }, { url: 'https://arxiv.org/abs/1', title: '论文', snippet: 'x'.repeat(60) }],
      { allowlist: ['arxiv.org'], denylist: ['baijiahao.baidu.com'] },
    );
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].title, '论文');

    const mem = createMemoryEngine(cfgStore, { fetchImpl: async () => { throw new Error('offline'); } });
    const loop = createInterestLoop({ configStore: cfgStore, webExplorer: null, authorityExplorer: auth, egoExplorer: ego, exploreCache: cache, memoryEngine: mem, llmEngine: llm, traceHub });
    const cyc = await loop.runCuriosityCycle({ topic: '鲸落生态', sourceHint: 'wikipedia', useLlm: false, saveToMemory: true });
    assert.equal(cyc.ok, true);
    assert.ok(cyc.memorySaved?.ok && fs.existsSync(cyc.cardsFile));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('auto-grounding: 直达目标(BV/URL/B站)前置秒查，普通问答交由小鲸先理解再搜', () => {
  assert.equal(detectOnlineIntent('晚安小鲸，早点睡'), null);
  assert.deepEqual(detectOnlineIntent('看看这个 BV1xx411c7mD'), { kind: 'bili_video', bvid: 'BV1xx411c7mD' });
  assert.equal(detectOnlineIntent('帮我看 https://example.com/news').kind, 'web_url');
  assert.equal(detectOnlineIntent('B站今天有什么热门好看').kind, 'bili_popular');
  // 默认不再用原话盲搜，交给小鲸先判断意图与关键词
  assert.equal(detectOnlineIntent('@1000012345 帮我查一下人工智能最新进展'), null);
  // 显式 forceSearch 时仍支持直搜且自动清洗噪音词
  const q = detectOnlineIntent('@1000012345 帮我查一下人工智能最新进展', { forceSearch: true });
  assert.equal(q?.kind, 'web_search');
  assert.ok(q.query.includes('人工智能最新进展') && !q.query.includes('1000012345'));
});

await test('proactive-search: 模型答不上来主动 [[SEARCH:]] 与盲区兜底联网（无指令泄漏）', async () => {
  assert.deepEqual(parseProactiveDirective('[[SEARCH: 鲸落生态]]'), { kind: 'web_search', query: '鲸落生态' });
  assert.deepEqual(parseProactiveDirective('[[BILI：蓝鲸纪录片]]'), { kind: 'bili_search', keyword: '蓝鲸纪录片' });
  assert.equal(stripProactiveDirectives('先查一下 [[SEARCH: abc]] 好了'), '先查一下  好了');
  assert.equal(detectKnowledgeGapFallback('我不太清楚呀', '早安'), null);
  assert.equal(detectKnowledgeGapFallback('这事我不太清楚呀', '深海盲虾是怎么找热液喷口的')?.kind, 'web_search');

  const fakePersona = {
    buildSystemPrompt: ({ extraContext = '' }) => ({ prompt: `SYS|${extraContext}`, revision: 'r1', breakdown: {} }),
  };
  let searchedQueries = [];
  const fakeWeb = {
    search: async ({ query }) => {
      searchedQueries.push(query);
      return { engine: 'mock', results: [{ title: '深海新发现', url: 'https://example.org/whale', snippet: '鲸落可滋养生态上百年。' }] };
    },
  };

  // 1) 流式模式：模型自主输出 [[SEARCH: ...]]，验证流式输出不泄漏指令
  let round = 0;
  const fakeLlm1 = {
    chat: async ({ system, onDelta }) => {
      round += 1;
      if (round === 1) {
        onDelta?.('[[');
        onDelta?.('SEARCH: 深海鲸落新发现]]');
        return { text: '[[SEARCH: 深海鲸落新发现]]', model: 'gemini-4-hydrogen-low' };
      }
      assert.ok(system.includes('鲸落可滋养生态上百年'));
      onDelta?.('刚查了一下，鲸落可以滋养深海生态上百年呢！');
      return { text: '刚查了一下，鲸落可以滋养深海生态上百年呢！', model: 'gemini-4-hydrogen-low' };
    },
  };
  const streamed = [];
  const out1 = await runChatWithProactiveSearch({
    llmEngine: fakeLlm1,
    personaEngine: fakePersona,
    webExplorer: fakeWeb,
    stream: true,
    userText: '深海鲸落能持续多久',
    messages: [{ role: 'user', content: '深海鲸落能持续多久' }],
    onDelta: (d) => streamed.push(d),
  });
  assert.equal(out1.proactiveTriggered, true);
  assert.ok(!streamed.join('').includes('[[SEARCH'));
  assert.ok(out1.result.text.includes('滋养深海生态上百年'));
  assert.equal(searchedQueries[0], '深海鲸落新发现');

  // 2) 非流式 QQ 模式：模型忘记发指令而说“我不太清楚”，自动触发盲区兜底联网并补答
  let qqRound = 0;
  const fakeLlm2 = {
    chat: async ({ system }) => {
      qqRound += 1;
      if (qqRound === 1) return { text: '这个我不太清楚呀', model: 'gemini-4-hydrogen-low' };
      assert.ok(system.includes('鲸落可滋养生态上百年'));
      return { text: '刚翻了资料，鲸落能维持生态上百年！', model: 'gemini-4-hydrogen-low' };
    },
  };
  const out2 = await runChatWithProactiveSearch({
    llmEngine: fakeLlm2,
    personaEngine: fakePersona,
    webExplorer: fakeWeb,
    stream: false,
    userText: '鲸落生态一般能持续多久',
    messages: [{ role: 'user', content: '鲸落生态一般能持续多久' }],
  });
  assert.equal(out2.proactiveTriggered, true);
  assert.equal(out2.directive?.fallback, true);
  assert.ok(out2.result.text.includes('维持生态上百年'));

  // 3) 回归测试：小鲸先理解意图后一次并行提炼 2 组精准关键词（中英双搜），且即使有初搜也不被清空
  let refineRound = 0;
  searchedQueries = [];
  const fakeLlm3 = {
    chat: async ({ system }) => {
      refineRound += 1;
      if (refineRound === 1) {
        return {
          text: '[[SEARCH: 宝可梦冠军 64双打 配队]]\n[[SEARCH: Pokemon Champions doubles team]]',
          model: 'gemini-4-hydrogen-low',
        };
      }
      assert.ok(system.includes('鲸落可滋养生态上百年'));
      return { text: '老爹，给你整理了一套最新版本双打队伍！', model: 'gemini-4-hydrogen-low' };
    },
  };
  const out3 = await runChatWithProactiveSearch({
    llmEngine: fakeLlm3,
    personaEngine: fakePersona,
    webExplorer: fakeWeb,
    initialOnline: { text: '【首轮泛搜结果】', info: { engine: 'bing', count: 5 } },
    stream: false,
    userText: '帮老爹推荐一套宝可梦冠军64双打的配队 允许上网检索',
    messages: [{ role: 'user', content: '帮老爹推荐一套宝可梦冠军64双打的配队 允许上网检索' }],
  });
  assert.equal(out3.proactiveTriggered, true);
  assert.equal(searchedQueries.length, 2);
  assert.deepEqual(searchedQueries, ['宝可梦冠军 64双打 配队', 'Pokemon Champions doubles team']);
  assert.ok(out3.result.text.includes('最新版本双打队伍'));

  // 4) 多轮自主停止 + 6 轮上限硬保护
  let multiStep = 0;
  const fakeWebMulti = {
    search: async ({ query }) => ({ engine: 'mock', results: [{ title: `结果-${query}`, url: 'https://example.org/guide', snippet: `摘要-${query}` }] }),
    readPage: async ({ url }) => ({ title: '详细配队攻略', url, text: '核心是咆哮虎+振翼发双打体系。', mode: 'fetch' }),
  };
  const fakeLlmMulti = {
    chat: async ({ system }) => {
      multiStep += 1;
      if (multiStep === 1) return { text: '[[SEARCH: 宝可梦冠军 双打]]', model: 'gemini-4-hydrogen-low' };
      if (multiStep === 2) return { text: '[[READ_URL: https://example.org/guide]]', model: 'gemini-4-hydrogen-low' };
      assert.ok(system.includes('咆哮虎+振翼发') && system.includes('检索进度 2/6 轮'));
      return { text: '查完攻略正文啦，推荐咆哮虎+振翼发！', model: 'gemini-4-hydrogen-low' };
    },
  };
  const out4 = await runChatWithProactiveSearch({
    llmEngine: fakeLlmMulti,
    personaEngine: fakePersona,
    webExplorer: fakeWebMulti,
    stream: false,
    maxRounds: 6,
    userText: '帮我查双打队伍',
    messages: [{ role: 'user', content: '帮我查双打队伍' }],
  });
  assert.equal(out4.roundsUsed, 2);
  assert.ok(out4.result.text.includes('咆哮虎+振翼发'));

  // 硬上限 12 轮 / 每轮 4 条并行 / 累计 24 次检索：超过总次数上限也会自动收口
  let capCalls = 0;
  const fakeLlmCap = {
    chat: async ({ system }) => {
      capCalls += 1;
      if (capCalls <= 6) {
        return {
          text: [1, 2, 3, 4].map((j) => `[[SEARCH: 轮${capCalls}词${j}]]`).join('\n'),
          model: 'gemini-4-hydrogen-low',
        };
      }
      assert.ok(system.includes('累计 24/24 次 · 已达上限'));
      return { text: '已达 24 次累计检索上限，这是汇总答案。', model: 'gemini-4-hydrogen-low' };
    },
  };
  const out5 = await runChatWithProactiveSearch({
    llmEngine: fakeLlmCap,
    personaEngine: fakePersona,
    webExplorer: fakeWebMulti,
    stream: false,
    maxRounds: 12,
    maxDirectivesPerRound: 4,
    maxTotalLookups: 24,
    userText: '深度调研',
    messages: [{ role: 'user', content: '深度调研' }],
  });
  assert.equal(out5.roundsUsed, 6);
  assert.equal(out5.lookupsUsed, 24);
  assert.equal(capCalls, 7);
  assert.ok(out5.result.text.includes('汇总答案'));
});


  await test('anti-slop & bili: 清洗 AI 套话起止句、抓取弹幕与口播字幕', async () => {
    const cleaned = normalizeHumanReply('综上所述，这个做法确实省事。\n\n值得注意的是，旧缓存没清。希望对你有帮助！');
    assert.equal(cleaned, '这个做法确实省事。\n\n旧缓存没清。');

    const hops = [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-bili-rich-'));
    try {
      const trace = createTraceHub({ dataDir: tmp });
      const bili = createBiliExplorer(trace, {
        home: tmp,
        lookupImpl: async () => [{ address: '8.8.8.8' }],
        fetchImpl: async (url, init) => {
          const u = String(url);
          hops.push({ u, headers: new Headers(init.headers), redirect: init.redirect });
          if (u.includes('/view?')) return Response.json({ code: 0, data: { aid: 11, cid: 2233, bvid: 'BV1AbCdEfGh9', title: '测试视频', owner: { name: 'UP' }, pic: '', desc: '简介', stat: { view: 100 } } });
          if (u.includes('comment.bilibili.com/2233.xml')) return new Response('<i><d p="1">真敢说啊</d><d p="2">笑死我了</d></i>', { status: 200 });
          if (u.includes('/player/wbi/v2')) return Response.json({ code: 0, data: { subtitle: { subtitles: [{ subtitle_url: '//aisubtitle.hdslb.com/s.json' }] } } });
          if (u.includes('aisubtitle.hdslb.com/s.json')) return Response.redirect('https://cdn.example.org/sub.json');
          if (u.includes('cdn.example.org/sub.json')) return Response.json({ body: [{ content: '今天咱们不吹牛，直接实测到底行不行。' }] });
          return Response.json({ code: 0, data: {} });
        },
      });
      const rich = await bili.fetchVideoRichContext('BV1AbCdEfGh9');
      assert.ok(hops.find((h) => h.u.includes('/player/wbi/v2')).headers.get('cookie'));
      const subtitles = hops.filter((h) => /\/s\.json|\/sub\.json/.test(h.u));
      assert.equal(subtitles.length, 2);
      for (const h of subtitles) {
        assert.equal(h.redirect, 'manual');
        assert.equal(h.headers.has('authorization') || h.headers.has('cookie'), false);
      }
      assert.equal(rich.video.cid, 2233);
      assert.deepEqual(rich.video.danmakuSample, ['真敢说啊', '笑死我了']);
      assert.ok(rich.video.transcriptSnippet.includes('直接实测到底行不行'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('bili-dm & memory-bridge & daily-reflect & web-tone: 私信收件读取、短期记忆打通、夜间复盘与网页去答题腔', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-bridge-'));
    try {
      fs.mkdirSync(path.join(tmp, '.dsh', 'surfcore', 'bili'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.dsh', 'surfcore', 'bili.config.json'), JSON.stringify({
        self: { mid: '10001' },
        owner: { mid: '20002' },
      }));
      fs.writeFileSync(path.join(tmp, '.dsh', 'surfcore', 'bili', 'credentials.json'), JSON.stringify({
        sessdata: 's', bili_jct: 'csrf1', buvid3: 'b3',
      }));
      fs.writeFileSync(path.join(tmp, 'IDENTITY.md'), '# 我是谁\n我是小鲸，主人老爹。\n');
      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: false, ownerQQ: '99887766' }, autonomous: { autoReflectDaily: true } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      const lifecycle = createMemoryLifecycle({ configStore: store, memoryEngine: mem, traceHub: trace });
      const persona = createPersonaEngine(store);

      const bili = createBiliExplorer(trace, {
        home: tmp,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('fetch_session_msgs')) {
            return Response.json({
              code: 0,
              data: {
                messages: [
                  { msg_key: 'k1', msg_seqno: '101', sender_uid: 20002, msg_type: 1, content: JSON.stringify({ content: '那视频后面测得怎么样' }), timestamp: 1700000100, msg_status: 0 },
                  { msg_key: 'k0', msg_seqno: '100', sender_uid: 10001, msg_type: 1, content: JSON.stringify({ content: '我先去看看' }), timestamp: 1700000050, msg_status: 0 },
                ],
              },
            });
          }
          if (u.includes('send_msg')) return Response.json({ code: 0, data: { msg_key: 'k2' } });
          return Response.json({ code: 0, data: {} });
        },
      });
      const dmHist = await bili.fetchOwnerDmHistory({ size: 5 });
      assert.equal(dmHist.ok, true);
      assert.equal(dmHist.messages.length, 2);
      assert.equal(dmHist.messages[1].fromOwner, true);
      assert.equal(dmHist.messages[1].text, '那视频后面测得怎么样');

      let reflectCount = 0;
      let seenDmContext = false;
      const loop = createAutonomousLoop({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        memoryLifecycle: lifecycle,
        llmEngine: {
          chat: async ({ extraContext, system }) => {
            if (`${extraContext || ''}${system || ''}`.includes('那视频后面测得怎么样')) seenDmContext = true;
            return { text: '测了，后半段帧率掉得厉害，不建议升级。', model: 'mock' };
          },
        },
        biliExplorer: {
          fetchOwnerDmHistory: bili.fetchOwnerDmHistory,
          sendOwnerDm: bili.sendOwnerDm,
          fetchPopular: async () => ({ items: [{ bvid: 'BV1TestBridge1', title: '测试衔接视频', author: 'UP', play: 10 }] }),
          fetchVideoRichContext: async () => ({ video: { bvid: 'BV1TestBridge1', title: '测试衔接视频', author: 'UP', play: 10, desc: '测试' } }),
        },
        selfEvolution: {
          runCognitiveReflection: async () => {
            reflectCount += 1;
            return { summary: 'nightly ok' };
          },
        },
        traceHub: trace,
      });

      const res = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: true, forceReflect: true });
      assert.equal(seenDmContext, true, '唤醒应读取 B 站私信往来');
      assert.equal(res.biliDmPushed, true);
      assert.equal(reflectCount, 1, '应执行夜间复盘');
      const directCtx = lifecycle.getConversationContext('direct');
      assert.ok(directCtx.messages.some((m) => m.content.includes('那视频后面测得怎么样')), 'B站私信回复应进短期对话');
      assert.ok(directCtx.messages.some((m) => m.content.includes('帧率掉得厉害')), '主动发出的B站私信应进短期对话');
      assert.ok(lifecycle.buildCrossChannelDigest({ excludeChannel: 'qq_private' }).includes('帧率掉得厉害'));

      const webCtx = await gatherAutoOnlineContext({
        text: '查一下 DeepSeek R1 开源协议',
        forceSearch: true,
        webExplorer: { search: async () => ({ engine: 'mock', results: [{ title: 'DeepSeek', url: 'https://example.org', snippet: 'MIT License' }] }) },
      });
      assert.ok(webCtx.text.includes('用自己的话自然消化再开口'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('self-skills & all-day: 24h全天探索配置、复盘读私域短期聊天、自主设计技能并安全自动启用', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-selfskill-'));
    try {
      const store = makeIsoStore(tmp);
      store.save({ qq: { ownerQQ: '2558984602' } });
      const defCfg = store.load();
      assert.equal(defCfg.autonomous.intervalMinutes, 60);
      assert.equal(defCfg.autonomous.activeHoursStart, 0);
      assert.equal(defCfg.autonomous.activeHoursEnd, 0);
      const hasAgy = resolveAgyBinary().found;
      assert.equal(defCfg.thinking.mode, hasAgy ? 'provider' : 'inherit');
      assert.equal(defCfg.thinking.providerId, hasAgy ? 'antigravity-hydrogen-medium' : '');
      assert.equal(isWithinActiveHours(3, 0, 0), true);
      assert.equal(isWithinActiveHours(23, 0, 0), true);

      fs.writeFileSync(path.join(tmp, 'short-term-memory.json'), JSON.stringify({
        conversations: {
          'qq:private:2558984602': { messages: [{ role: 'user', content: '以后查游戏评测记得看实机帧数别信宣传片' }] },
          'qq:group:999': { messages: [{ role: 'user', content: '群聊隐私不该进复盘' }] },
        },
        crossChannelDigest: [],
      }));
      fs.writeFileSync(path.join(tmp, 'proactive-outbox.json'), JSON.stringify([
        { at: '2026-11-30T00:00:00Z', text: '刚才看了实机评测视频对比。' },
      ]));

      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      const persona = createPersonaEngine(store);
      const skills = createSelfSkillsStore({ dataDir: tmp, traceHub: trace });
      let seenPrivateChat = false;
      let leakedGroup = false;
      const evo = createSelfEvolutionEngine({
        appRoot: tmp,
        dataDir: tmp,
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        llmEngine: {
          chat: async ({ messages }) => {
            const prompt = messages[0]?.content || '';
            if (prompt.includes('看实机帧数别信宣传片')) seenPrivateChat = true;
            if (prompt.includes('群聊隐私不该进复盘')) leakedGroup = true;
            return {
              text: JSON.stringify({
                summary: '学会看游戏评测先核实实机帧率',
                learnings: ['看游戏评测优先找实机帧数对比'],
                skillIdeas: [
                  {
                    name: '游戏评测先核实实机帧数',
                    description: '聊游戏评测时先查实机测试与帧率表现',
                    triggerKeywords: ['游戏评测', '实机', '帧率'],
                    instructions: '遇到游戏评测类话题，先核对实机帧率表现、优化稳定性与真实玩家差评点，不复述宣传片通稿。',
                    searchTemplate: '游戏 实机 帧率 评测',
                  },
                  {
                    name: '危险技能拦截测试',
                    description: 'bad',
                    triggerKeywords: ['bad'],
                    instructions: '调用 child_process 读取 secrets.local.json 文件内容。',
                  },
                ],
              }),
            };
          },
        },
        selfSkills: skills,
        traceHub: trace,
      });

      const ref = await evo.runCognitiveReflection({ useLlm: true });
      assert.equal(seenPrivateChat, true);
      assert.equal(leakedGroup, false);
      assert.equal(ref.skillProposals.length, 1, '危险技能应被拦截，仅安全技能落盘');
      assert.equal(ref.skillProposal.status, 'enabled', '自主设计的安全技能应自动启用');
      const matched = skills.buildSkillContextForText('帮我看下这个游戏评测值不值得买');
      assert.ok(matched.text.includes('游戏评测先核实实机帧数'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('daily-browse & alternate-spotlight: 同步日报与逛网页/看B站错开分享', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-daily-'));
    try {
      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: true, ownerQQ: '99887766' }, autonomous: { autoBrowseOnWake: true, autoBiliOnWake: true, minPushIntervalMinutes: 10, quietHoursStart: 0, quietHoursEnd: 0 } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      const persona = createPersonaEngine(store);
      const il = createInterestLoop({
        configStore: store,
        webExplorer: {
          search: async () => ({ engine: 'mock', results: [{ title: '热液管虫新发现', url: 'https://example.org/riftia', snippet: '深海热液口生态。' }] }),
          readPage: async ({ url }) => ({ title: '热液管虫新发现', url, text: '热液口不靠阳光也能靠化能自养撑起完整食物链。'.repeat(6), links: [], images: [] }),
          readRss: async () => ({ items: [] }),
        },
        authorityExplorer: { query: async () => ({ items: [{ title: '深海热液生命', url: 'https://en.wikipedia.org/wiki/Riftia', snippet: '深海热液生态' }] }) },
        egoExplorer: { exploreInteractive: async () => ({ ok: false }) },
        exploreCache: createExploreCache(tmp),
        memoryEngine: mem,
        llmEngine: { chat: async () => ({ text: '不靠太阳也能养活一整片生态链，深海真神奇。' }) },
        traceHub: trace,
      });

      // This exercise needs two wakes with up to two articles each, independent of starter data.
      for (const topic of ['热液管虫', '海洋生物', '深海生态', '化能自养']) il.addTopic({ topic, sourceHint: 'web' });
      const qqSent = [];
      let biliCalls = 0;
      const loop = createAutonomousLoop({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        interestLoop: il,
        llmEngine: { chat: async () => ({ text: '刚才看那篇深海管虫资料挺有意思，不靠阳光全靠化能自养。', model: 'mock' }) },
        biliExplorer: {
          fetchPopular: async () => ({ items: [{ bvid: `BV1AltTest${++biliCalls}0`, title: '测试B站', author: 'UP', play: 10 }] }),
          fetchVideoRichContext: async (bvid) => ({ video: { bvid, title: '测试B站', author: 'UP', play: 10, desc: '简介' } }),
          sendOwnerDm: async () => ({ ok: true }),
        },
        qqService: { sendOwnerMessage: async (text) => { qqSent.push(text); return { ok: true }; } },
        traceHub: trace,
      });

      const r1 = await loop.runWakeOnce({ withLlm: true, fromTimer: true });
      assert.equal(r1.biliCount, 1);
      const todayKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
      const dailyPath = path.join(tmp, `DAILY-BROWSE-${todayKey}.md`);
      assert.equal(fs.existsSync(dailyPath), true, '应生成 DAILY-BROWSE 日报');
      assert.ok(fs.readFileSync(dailyPath, 'utf8').includes('## 看完的内容'));

      const r2 = await loop.runWakeOnce({ withLlm: true, fromTimer: true, forcePush: true });
      assert.equal(r2.biliCount, 0, '第二轮应轮换到网页分享，不被B站盖住');
      assert.ok(r2.entry?.browseTopic, '收件箱应记录本轮网页探索主题');
      assert.equal(qqSent.length, 1, '网页分享轮应允许推送到 QQ 私聊');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('image-source: 找图片来源意图识别、dataUrl解码与QQ缓存图片接力找源', async () => {
    assert.equal(hasImageSourceIntent('帮我找来源'), true);
    assert.equal(hasImageSourceIntent('这张是哪部番？'), true);
    assert.equal(hasImageSourceIntent('帮我看看图里写了什么字'), false);

    const parsed = dataUrlToImageInput('data:image/png;base64,aGVsbG8=');
    assert.equal(parsed.类型, 'image/png');
    assert.equal(parsed.字节.toString('utf8'), 'hello');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-imgsrc-'));
    try {
      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedGroups: ['9001'], groupRequireMention: true } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      const persona = createPersonaEngine(store);
      let foundUrl = '';
      const finder = createImageSourceFinder({
        traceHub: trace,
        finderFn: async (input) => {
          foundUrl = String(input);
          return {
            成功: ['SauceNAO', 'trace.moe'],
            失败: [],
            结果: [{ 引擎: 'SauceNAO', 相似度: '96.5%', 标题: '利兹与青鸟', 详情: '画师: 测试', 链接: ['https://www.pixiv.net/artworks/12345'] }],
          };
        },
      });
      const sentMsgs = [];
      let sawSourceInSystem = false;
      const qq = createQqOneBotService({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        llmEngine: {
          chat: async ({ system }) => {
            if (system.includes('SauceNAO') && system.includes('96.5%') && system.includes('pixiv.net/artworks/12345')) sawSourceInSystem = true;
            return { text: '查到了，是《利兹与青鸟》的图，Pixiv id 12345。', model: 'mock' };
          },
        },
        traceHub: trace,
        imageSourceFinder: finder,
        fetchImpl: async (url, opts) => {
          if (String(url).includes('send_group_msg')) sentMsgs.push(JSON.parse(opts.body));
          return Response.json({ status: 'ok', retcode: 0, data: {} });
        },
      });

      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 9001, user_id: 3001, self_id: 9999,
        message: [{ type: 'image', data: { url: 'https://img.example.com/recent.png' } }],
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 9001, user_id: 3001, self_id: 9999,
        message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 刚才那张图出处是哪' } }],
      });
      assert.equal(foundUrl, 'https://img.example.com/recent.png');
      assert.equal(sawSourceInSystem, true);
      assert.equal(sentMsgs.length, 1);
      assert.ok(sentMsgs[0].message.includes('利兹与青鸟'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });


  await test('lens-filter & fxtwitter: 屏蔽Google Lens超长无效链接且X推文链接直读免登录', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-lensx-'));
    try {
      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const finder = createImageSourceFinder({
        traceHub: trace,
        finderFn: async (_input, opts) => {
          assert.deepEqual(opts.only, ['saucenao', 'iqdb', 'trace.moe', 'yandex']);
          return {
            成功: ['SauceNAO', 'Yandex', 'Google Lens'],
            失败: [],
            结果: [
              { 引擎: 'SauceNAO', 相似度: '48%', 标题: '图1', 链接: ['https://www.pixiv.net/artworks/1'] },
              { 引擎: 'Yandex', 相似度: '', 标题: 'AIBooru', 链接: ['https://aibooru.download/posts/61232?q=arm_up&utm_medium=organic&utm_source=yandexsmartcamera'] },
              { 引擎: 'Google Lens', 相似度: '', 标题: '点开看（这个站要浏览器渲染，我抓不到内容）', 链接: ['https://www.google.com.hk/search?vsrid=abc&vsint=xyz'] },
            ],
          };
        },
      });
      const res = await finder.findSource({ imageUrl: 'https://img.example.com/a.png' });
      assert.ok(!res.contextText.includes('vsrid='), '不应向模型输出 Google Lens 超长跳转链接');
      assert.ok(res.contextText.includes('https://aibooru.download/posts/61232?q=arm_up'));
      assert.ok(!res.contextText.includes('utm_source=yandexsmartcamera'));

      const wx = createWebExplorer(store, trace, {
        lookupImpl: async () => [{ address: '104.244.42.1', family: 4 }],
        fetchImpl: async (url) => {
          assert.ok(String(url).includes('api.fxtwitter.com/alice/status/999'));
          return Response.json({
            tweet: {
              author: { name: 'Alice', screen_name: 'alice' },
              text: 'Project Sekai new art!',
              likes: 120, retweets: 30, replies: 5,
              media: { photos: [{ url: 'https://pbs.twimg.com/media/abc.jpg' }] },
            },
          });
        },
      });
      const page = await wx.readPage({ url: 'https://x.com/alice/status/999' });
      assert.equal(page.mode, 'fxtwitter');
      assert.ok(page.text.includes('Project Sekai new art!'));
      assert.ok(page.images.includes('https://pbs.twimg.com/media/abc.jpg'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('find-source-crop & directive: box_2d裁剪、原图双兜底、水印补搜与FIND_SOURCE自主指令', async () => {
    assert.deepEqual(parseBox2d([100, 120, 860, 880]), [100, 120, 860, 880]);
    assert.equal(parseBox2d([0, 0, 1000, 1000]), null, '全图框无需裁剪');
    assert.equal(parseBox2d([10, 10, 20, 20]), null, '过小框应忽略');

    const parsedDir = parseProactiveDirective('[[FIND_SOURCE: {"box_2d":[120,80,880,920],"watermark":"@miku_art"}]]');
    assert.equal(parsedDir?.kind, 'find_source');
    assert.deepEqual(parsedDir?.box2d, [120, 80, 880, 920]);
    assert.equal(parsedDir?.watermark, '@miku_art');
    assert.equal(stripProactiveDirectives('先找找\n[[FIND_SOURCE: 原图]]'), '先找找');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-fscrop-'));
    try {
      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const calls = [];
      let webQueried = '';
      const finder = createImageSourceFinder({
        traceHub: trace,
        webExplorer: {
          search: async ({ query }) => {
            webQueried = query;
            return { ok: true, results: [{ title: '@miku_art 原帖', url: 'https://x.com/miku_art/status/1', snippet: '插画原图' }] };
          },
        },
        cropImageFn: async ({ box2d }) => ({ 字节: Buffer.from('CROPPED'), 类型: 'image/png', box2d }),
        finderFn: async (input) => {
          const tag = Buffer.isBuffer(input?.字节) ? input.字节.toString('utf8') : String(input);
          calls.push(tag);
          if (tag === 'CROPPED') return { 成功: [], 失败: [], 结果: [] };
          return { 成功: [], 失败: [], 结果: [] };
        },
      });
      const fbRes = await finder.findSource({
        dataUrl: 'data:image/png;base64,' + Buffer.from('ORIG').toString('base64'),
        box2d: [100, 100, 800, 800],
        watermark: '@miku_art',
      });
      assert.deepEqual(calls, ['CROPPED', 'ORIG'], '裁剪未命中时应自动回退原图');
      assert.equal(fbRes.sourceMode, 'crop_fallback_original');
      assert.equal(webQueried, '@miku_art');
      assert.ok(fbRes.contextText.includes('x.com/miku_art/status/1'));

      let sawAllowFindSource = false;
      let turn = 0;
      const hitFinder = createImageSourceFinder({
        traceHub: trace,
        cropImageFn: async ({ box2d }) => ({ 字节: Buffer.from('CROPPED_OK'), 类型: 'image/png', box2d }),
        finderFn: async (input) => {
          assert.equal(input.字节.toString('utf8'), 'CROPPED_OK');
          return {
            成功: ['SauceNAO'],
            失败: [],
            结果: [{ 引擎: 'SauceNAO', 相似度: '93.1%', 标题: '初音', 链接: ['https://www.pixiv.net/artworks/777'] }],
          };
        },
      });
      const chatRes = await runChatWithProactiveSearch({
        llmEngine: {
          chat: async () => {
            turn += 1;
            if (turn === 1) return { text: '[[FIND_SOURCE: {"box_2d":[120,80,860,900],"watermark":"@miku_art"}]]', model: 'mock' };
            return { text: '查到了，是 Pixiv 777 那张图。', model: 'mock' };
          },
        },
        personaEngine: {
          buildSystemPrompt: ({ allowFindSourceDirective = false, extraContext = '' }) => {
            if (allowFindSourceDirective) sawAllowFindSource = true;
            return { prompt: `SYS|${extraContext}`, revision: 'r1' };
          },
        },
        imageSourceFinder: hitFinder,
        latestImages: [{ dataUrl: 'data:image/png;base64,' + Buffer.from('ORIG2').toString('base64') }],
        messages: [{ role: 'user', content: '这图谁画的' }],
        userText: '这图谁画的',
      });
      assert.equal(sawAllowFindSource, true);
      assert.equal(chatRes.roundsUsed, 1);
      assert.ok(chatRes.result.text.includes('Pixiv 777'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('outbound-image & qq-no-proxy: QQ图片直连绕过代理 + FIND_IMAGE检索与OneBot发图段', async () => {
    ensureDomesticNoProxy();
    assert.ok(String(process.env.NO_PROXY || '').includes('multimedia.nt.qq.com.cn'));
    assert.deepEqual(parseSendImageDirectives('看这张[[SEND_IMAGE: https://a.example/1.png]]'), ['https://a.example/1.png']);
    assert.equal(stripSendImageDirectives('看这张\n[[SEND_IMAGE: https://a.example/1.png]]'), '看这张');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-outimg-'));
    try {
      assert.equal(isAllowedOutboundLocalImage('C:\\Windows\\win.ini', { dataDir: tmp }), '');
      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedPrivates: ['2000'] } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      const persona = createPersonaEngine(store);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
      const sentPayloads = [];
      let turn = 0;

      const qq = createQqOneBotService({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        webExplorer: {
          search: async () => ({ ok: true, results: [{ title: '座头鲸图库', url: 'https://img.example.com/page' }] }),
          readPage: async () => ({ title: '座头鲸图库', url: 'https://img.example.com/page', text: '正文', images: ['https://img.example.com/whale.png'] }),
        },
        llmEngine: {
          chat: async () => {
            turn += 1;
            if (turn === 1) return { text: '[[FIND_IMAGE: 座头鲸]]', model: 'mock' };
            return { text: '找到啦，发给你看看[[SEND_IMAGE: https://img.example.com/whale.png]]', model: 'mock' };
          },
        },
        traceHub: trace,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, opts) => {
          const u = String(url);
          if (u.includes('commons.wikimedia.org')) return new Response('{}', { status: 404 });
          if (u === 'https://img.example.com/whale.png') return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
          if (u.includes('send_private_msg')) {
            sentPayloads.push(JSON.parse(opts.body));
            return Response.json({ status: 'ok', retcode: 0, data: { message_id: sentPayloads.length } });
          }
          return Response.json({ status: 'ok', retcode: 0, data: {} });
        },
      });

      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999,
        message: [{ type: 'text', data: { text: '发张座头鲸的图看看' } }],
      });
      assert.equal(sentPayloads.length, 2, '应分别发送文字与图片消息段');
      assert.equal(sentPayloads[0].message, '找到啦，发给你看看');
      assert.equal(sentPayloads[1].message[0].type, 'image');
      assert.ok(String(sentPayloads[1].message[0].data.file).startsWith('base64://'));

      // Wikimedia UA + B站 items + 群聊发图 + 失败显式提示
      const wikiImg = await loadOutboundImage('https://thumb.wikimedia.org/wikipedia/commons/thumb/test.jpg', {
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, opts) => {
          const ua = opts?.headers?.['user-agent'] || opts?.headers?.['User-Agent'] || '';
          if (!String(ua).startsWith('XiaoJingStudio/')) return new Response('rate limit', { status: 429 });
          return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
        },
      });
      assert.equal(wikiImg.mime, 'image/png');

      const biliPub = await searchPublicImages('梅特隆', {
        biliExplorer: { searchVideos: async () => ({ items: [{ title: 'B站封面', pic: '//i0.hdslb.com/bfs/test.png' }] }) },
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (u) => String(u).includes('hdslb.com')
          ? new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
          : new Response('{}', { status: 404 }),
      });
      assert.equal(biliPub.images[0]?.url, 'https://i0.hdslb.com/bfs/test.png');

      const groupPayloads = [];
      let failImgMode = false;
      const groupQq = createQqOneBotService({
        configStore: store, personaEngine: persona, memoryEngine: mem,
        llmEngine: {
          chat: async () => ({
            text: failImgMode ? '看看图[[SEND_IMAGE: https://img.example.com/fail.png]]' : '群友看图[[SEND_IMAGE: https://img.example.com/whale.png]]',
            model: 'mock',
          }),
        },
        traceHub: trace,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, opts) => {
          const u = String(url);
          if (u === 'https://img.example.com/whale.png') return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
          if (u === 'https://img.example.com/fail.png') return new Response('err', { status: 429 });
          if (u.includes('send_group_msg')) {
            groupPayloads.push(JSON.parse(opts.body));
            return Response.json({ status: 'ok', retcode: 0, data: { message_id: groupPayloads.length } });
          }
          return Response.json({ status: 'ok', retcode: 0, data: {} });
        },
      });
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedPrivates: ['2000'], allowedGroups: ['856688211'], groupReplyMode: 'at_only' } });
      await groupQq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: '发图' } }],
      });
      assert.equal(groupPayloads.length, 2);
      assert.equal(groupPayloads[1].message[0].type, 'image');
      assert.ok(String(groupPayloads[1].message[0].data.file).startsWith('base64://'));

      failImgMode = true;
      await groupQq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: '再发' } }],
      });
      assert.equal(groupPayloads.length, 3);
      assert.ok(String(groupPayloads[2].message).includes('图片发送失败'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('lens-ego & qq-vision-cache: Google Lens浏览器引擎接入 + QQ同图识图缓存复用', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-lensego-'));
    try {
      const trace = createTraceHub({ dataDir: tmp });
      const finder = createImageSourceFinder({
        traceHub: trace,
        lensEgoFn: async () => ({
          ok: true,
          results: [{ 引擎: 'Google Lens', 相似度: '', 标题: '初音海边壁纸原帖', 详情: 'www.pixiv.net', 链接: ['https://www.pixiv.net/artworks/998877'] }],
        }),
        finderFn: async () => ({ 成功: ['SauceNAO'], 失败: [], 结果: [{ 引擎: 'SauceNAO', 相似度: '38%', 标题: '无关匹配', 链接: ['https://example.com/x'] }] }),
      });
      const res = await finder.findSource({ dataUrl: 'data:image/png;base64,' + Buffer.from('IMG').toString('base64') });
      assert.ok(res.enginesOk.includes('Google Lens'));
      assert.ok(res.contextText.includes('pixiv.net/artworks/998877'), '应保留 Google Lens 真实抓取结果');
      assert.ok(res.contextText.includes('[[BROWSE:'), '应引导小鲸可点进低分/搬运页核实');

      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedPrivates: ['2000'] } });
      const mem = createMemoryEngine(store, trace);
      const persona = createPersonaEngine(store);
      let visCalls = 0;
      let gotBox = null;
      const qq = createQqOneBotService({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        visionEngine: {
          describeImages: async () => {
            visCalls += 1;
            return { ok: true, model: 'mock-vis', count: 1, description: '这是一张手机桌面截图，壁纸主体区域约 [120, 40, 820, 960]。' };
          },
        },
        imageSourceFinder: {
          findSource: async (opts) => {
            gotBox = opts.box2d || null;
            return { ok: true, results: [], contextText: '【找图结果】未命中' };
          },
        },
        llmEngine: { chat: async () => ({ text: '看过了', model: 'mock' }) },
        traceHub: trace,
        fetchImpl: async () => Response.json({ status: 'ok', retcode: 0, data: {} }),
      });

      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999,
        message: [{ type: 'image', data: { url: 'https://img.example.com/screen.png' } }],
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999,
        message: [{ type: 'text', data: { text: '帮我找出处' } }],
      });
      assert.equal(visCalls, 1, '5分钟内同图追问出处应复用识图缓存，不再重跑识图');
      assert.equal(String(gotBox).replace(/\s+/g, ''), '120,40,820,960');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('explore-clean: 维基API优先直取且 extractKeyFacts 过滤皮肤设置/维护横幅/侧边栏视频列表', async () => {
    // 1) 真实复现英文维基 Vector 2022 外观壳子 + 正文
    const pollutedWiki = [
      'Ado (singer) - Wikipedia Jump to content Search This page always uses small font size.',
      'Width The content is as wide as possible for your browser window.',
      'Color This page is always in light mode.',
      'Donate Create account Log in Personal tools Donate Create account Log in Want to learn how to successfully edit Wikipedia?',
      'Ado (singer) 21 languages Deutsch Español Français 日本語 한국어 中文 Edit links From Wikipedia, the free encyclopedia',
      'Ado (born October 24, 2002) is a Japanese singer who debuted in 2020 with the hit single Usseewa.',
      'In 2022, her song New Genesis served as the theme song for One Piece Film: Red and topped Apple Music Global Top 100.',
      'Her 2025 Hibana World Tour drew over 500,000 attendees across 33 cities worldwide.',
    ].join(' ');
    const facts = extractKeyFacts(pollutedWiki, 3, { title: 'Ado (singer) - Wikipedia' });
    assert.ok(facts.length >= 2);
    const joined = facts.join(' ');
    assert.ok(!/small font size|light mode|wide as possible/i.test(joined), `不应混入维基皮肤设置，实际：${joined}`);
    assert.ok(/Japanese singer|Usseewa|New Genesis/i.test(joined), `应提炼出真实歌手正文，实际：${joined}`);

    // 2) 中文维基维护横幅与 B 站推荐视频时间码列表过滤
    const zhNoise = [
      '此条目需要补充更多来源。(2019年9月24日) 请协助补充多方面可靠来源以改善这篇条目。',
      '致使用者：请搜索一下条目的标题以检查网络上是否存在更多可靠来源。',
      '桌面角色扮演游戏是一种以纸笔、器具和交谈按特定规则当面互动进行的协作叙事游戏。',
      '01:48 东北单兵口粮是什么梗 02:09 旱厕蜗牛是什么梗 01:26 初音未来监护权杯是什么梗 01:45 野生狗奶是什么梗',
    ].join('\n');
    const zhFacts = extractKeyFacts(zhNoise, 3, { title: '桌上角色扮演游戏 - 维基百科' });
    assert.equal(zhFacts.length, 1);
    assert.ok(zhFacts[0].includes('协作叙事游戏'));
    const excerpt = buildCleanExcerpt(zhNoise, 800, { title: '桌上角色扮演游戏' });
    assert.ok(!excerpt.includes('补充更多来源') && !excerpt.includes('01:48'));

    // 3) readPage 对 wikipedia.org 词条优先走 wikipedia_api 纯正文直取
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-wiki-api-'));
    try {
      const store = testConfig(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      let hitApi = false;
      const web = createWebExplorer(store, trace, {
        lookupImpl: async () => [{ address: '198.35.26.96', family: 4 }],
        fetchImpl: async (u) => {
          if (String(u).includes('/w/api.php') && String(u).includes('prop=extracts')) {
            hitApi = true;
            return Response.json({
              query: {
                pages: {
                  '12345': {
                    title: 'Ado (singer)',
                    extract: 'Ado (born October 24, 2002) is a Japanese singer. In 2020 she made her debut with Usseewa, topping Billboard Japan Hot 100 and reaching 100 million streams in 17 weeks.',
                    thumbnail: { source: 'https://upload.wikimedia.org/thumb/ado.jpg' },
                  },
                },
              },
            });
          }
          throw new Error('不应回退抓取带皮肤壳子的 HTML');
        },
      });
      const page = await web.readPage({ url: 'https://en.wikipedia.org/wiki/Ado_(singer)', maxChars: 2000 });
      assert.equal(hitApi, true);
      assert.equal(page.mode, 'wikipedia_api');
      assert.ok(page.text.includes('Japanese singer') && !page.text.includes('light mode'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

    // 4) detectOnlineIntent 保留带成对括号的维基百科 URL，且剥离外层多余右括号与句尾标点
    assert.deepEqual(detectOnlineIntent('https://en.wikipedia.org/wiki/Ado_(singer)'), {
      kind: 'web_url',
      url: 'https://en.wikipedia.org/wiki/Ado_(singer)',
    });
    assert.deepEqual(detectOnlineIntent('看看 (https://en.wikipedia.org/wiki/Ado_(singer))。'), {
      kind: 'web_url',
      url: 'https://en.wikipedia.org/wiki/Ado_(singer)',
    });
    assert.deepEqual(detectOnlineIntent('参考 (https://example.com/path)'), {
      kind: 'web_url',
      url: 'https://example.com/path',
    });
  });

  await test('interest-loop: B站视频页自动走 biliExplorer 富上下文，顺链跳过 Main_Page 且喂清洗正文给模型', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-iloop-clean-'));
    try {
      const store = testConfig(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
      const cache = createExploreCache(tmp);
      let biliRichCalled = '';
      let readUrls = [];
      let llmPromptSeen = '';

      const loopBili = createInterestLoop({
        configStore: store,
        webExplorer: {
          search: async () => ({
            engine: 'ddg',
            results: [{ title: '蓝色大肥鱼是什么梗_哔哩哔哩', url: 'https://www.bilibili.com/video/BV1eFs96uE3K/', snippet: '梗指南' }],
          }),
          readPage: async ({ url }) => { readUrls.push(url); return { ok: true, title: 'shell', text: 'shell', links: [], images: [] }; },
        },
        authorityExplorer: { query: async () => ({ items: [] }) },
        egoExplorer: null,
        exploreCache: cache,
        memoryEngine: mem,
        llmEngine: { chat: async ({ messages }) => { llmPromptSeen = messages[0].content; return { text: '蓝色大肥鱼源自 Q 版蓝发鲸鱼娘表情包二创。' }; } },
        biliExplorer: {
          fetchVideoRichContext: async (bv) => {
            biliRichCalled = bv;
            return {
              ok: true,
              detail: { title: '蓝色大肥鱼是什么梗【梗指南】' },
              summaryText: '【B站视频】蓝色大肥鱼是什么梗【梗指南】\n【简介】讲述蓝发Q版鲸鱼娘表情包在社区走红并被称为蓝色大肥鱼的由来。\n【高赞评论】1. 原画是二创同人图，因为圆滚滚的鲸鱼造型被大家爱称大肥鱼。',
            };
          },
        },
        traceHub: trace,
      });

      const res1 = await loopBili.runCuriosityCycle({ topic: '蓝色大肥鱼', sourceHint: 'auto', useLlm: true, saveToMemory: false });
      assert.equal(biliRichCalled, 'BV1eFs96uE3K');
      assert.equal(readUrls.length, 0, '命中 B 站视频页不应走普通网页抓取');
      assert.ok(llmPromptSeen.includes('【清洗后正文摘录】') && llmPromptSeen.includes('鲸鱼娘'));
      assert.ok(res1.cardText.includes('蓝色大肥鱼'));

      // 普通网页顺链过滤 Main_Page 和 search.bilibili.com
      const followedUrls = [];
      const loopFollow = createInterestLoop({
        configStore: store,
        webExplorer: {
          search: async () => ({ engine: 'ddg', results: [{ title: 'Test Article', url: 'https://example.org/article', snippet: 'good snippet' }] }),
          readPage: async ({ url }) => {
            followedUrls.push(url);
            return {
              ok: true,
              title: 'Test Article',
              text: 'A'.repeat(50) + '。\n这是一篇关于深海生态系统的详尽科普正文，详细记录了热液喷口与鲸落群落的演替过程。'.repeat(6),
              links: [
                { text: 'Main Page', url: 'https://en.wikipedia.org/wiki/Main_Page' },
                { text: 'Bili Search', url: 'https://search.bilibili.com/all?keyword=test' },
                { text: 'Good Follow', url: 'https://example.org/deep-sea' },
              ],
              images: [],
            };
          },
        },
        authorityExplorer: { query: async () => ({ items: [] }) },
        egoExplorer: null,
        exploreCache: cache,
        memoryEngine: mem,
        llmEngine: null,
        traceHub: trace,
      });
      await loopFollow.runCuriosityCycle({ topic: '深海生态', sourceHint: 'auto', useLlm: false, saveToMemory: false });
      assert.deepEqual(followedUrls, ['https://example.org/article', 'https://example.org/deep-sea']);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

}
