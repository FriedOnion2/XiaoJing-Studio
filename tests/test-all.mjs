/**
 * 小鲸独立客户端自动化测试（全隔离临时目录 + Mock Fetch，零网络、零外部副作用、零模型费用）。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryLifecycle } from '../src/memory-lifecycle.mjs';
import { createMemoryVaultBridge } from '../src/memory-vault.mjs';
import { createQqOneBotService } from '../src/qq-onebot.mjs';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createPersonaEngine, selectPersonaByBudget } from '../src/persona.mjs';
import { createMemoryEngine } from '../src/memory.mjs';
import { createBudgetLedger, createLlmEngine } from '../src/llm.mjs';
import { createTraceHub } from '../src/trace.mjs';
import {
  evaluateGroupReadPolicy,
  extractImageUrlsFromOneBotMessage,
  findOutboundLeaks,
  normalizeHumanReply,
  splitMessageBySentences,
} from '../src/guards.mjs';
import { createXiaoJingApp } from '../src/server.mjs';
import { assertSafePublicUrl, createWebExplorer, findExistingDomainProfile } from '../src/web-explore.mjs';
import { createBiliExplorer } from '../src/bili-explore.mjs';
import { createExploreCache } from '../src/explore-cache.mjs';
import { createAuthorityExplorer } from '../src/authority-sources.mjs';
import { createEgoExplorer } from '../src/ego-explorer.mjs';
import { createInterestLoop, scoreAndFilterCandidates } from '../src/interest-loop.mjs';
import { detectOnlineIntent } from '../src/auto-grounding.mjs';
import {
  detectKnowledgeGapFallback,
  parseProactiveDirective,
  runChatWithProactiveSearch,
  stripProactiveDirectives,
} from '../src/proactive-search.mjs';
import { assertAllowedCodeTarget, scanCodeSafety } from '../src/evolution-guard.mjs';
import { createSelfSkillsStore } from '../src/self-skills.mjs';
import { createSelfEvolutionEngine } from '../src/self-evolution.mjs';
import { createAutonomousLoop, isWithinActiveHours } from '../src/autonomous.mjs';
import { createHumanVerifyService } from '../src/human-verify.mjs';
import { createVisionEngine, extractHtmlImageUrls } from '../src/vision.mjs';
import { registerExternalApiTests } from './test-external-apis.mjs';
import { registerAuditFixTests } from './test-audit-fixes.mjs';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.error(`  ✗ ${name}\n    ${err?.stack || err}`);
  }
}

function isolateStore(store, dir) {
  store.save({ paths: {
    continuityDb: path.join(dir, 'continuity.sqlite'), vaultDb: path.join(dir, 'vault.db'),
    dshSourceContinuityDb: path.join(dir, 'source.sqlite'), homeDir: dir, coreDir: dir,
    autonomousDir: dir, identityFile: path.join(dir, 'IDENTITY.md'), qunFile: path.join(dir, 'QUN.md'),
    loopFile: path.join(dir, 'LOOP.md'), knowledgeFile: path.join(dir, 'KNOWLEDGE.md'),
  }, qq: { enabled: false }, autonomous: { enabled: false } });
  return store;
}

function testConfig(dir) {
  return isolateStore(createConfigStore({ dataDir: dir }), dir);
}

function makeTempDir(prefix = 'xj-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

console.log('\n[小鲸独立舱] 开始执行全链路自动化测试...\n');

await test('guards: QQ 群聊仅放行真实 OneBot at 段，拦截纯文本假 @', () => {
  const fakeAt = { self_id: 123456, message: [{ type: 'text', data: { text: '@小鲸 你好' } }] };
  const r1 = evaluateGroupReadPolicy(fakeAt, { requireMention: true });
  assert.equal(r1.allow, false);
  assert.equal(r1.reason, 'group_plain_text_at_without_segment');

  const realAt = { self_id: 123456, message: [{ type: 'at', data: { qq: '123456' } }, { type: 'text', data: { text: ' 你好' } }] };
  const r2 = evaluateGroupReadPolicy(realAt, { requireMention: true });
  assert.equal(r2.allow, true);
});

await test('guards: 出站隐私闸拦截真名/盘符路径/API密钥，清洗固定回执', () => {
  const sample = '我去找秘密名字，路径在 F:\\鱼\\core\\IDENTITY.md，key 是 sk-1234567890abcdef';
  const privLeaks = findOutboundLeaks(sample, { isPublicOrGroup: false, protectedNames: ['秘密名字'] });
  assert.equal(privLeaks.length, 1, '私聊仅拦截明显密钥');
  const groupLeaks = findOutboundLeaks(sample, { isPublicOrGroup: true, protectedNames: ['秘密名字'] });
  assert.ok(groupLeaks.length >= 3, `群聊预期至少命中 3 类泄漏，实际 ${groupLeaks.length}`);
  assert.equal(normalizeHumanReply('这句话我已经接住了，我会记着。你好呀'), '你好呀');
  assert.equal(normalizeHumanReply('我已经接住了。'), '');
  assert.equal(normalizeHumanReply('### 核心推荐\n**咆哮虎**配**振翼发**\n* 道具带突击背心\n---'), '核心推荐\n咆哮虎配振翼发\n道具带突击背心');
  const parts = splitMessageBySentences('第一句很短。'.repeat(120), 200);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= 200));
});

await test('persona: 预算筛选保留置顶章节且支持排除，核心独立性体检可执行', () => {
  const md = '# 我是谁\n\n## 一、我是谁\n我叫小鲸。\n\n## 二、语境优先、性别对称与反说教\n重要规则。\n\n## 三、很长的附录\n' + '字'.repeat(3000);
  const sel = selectPersonaByBudget(md, {
    budgetChars: 500,
    pinnedHeadings: ['我是谁', '语境优先、性别对称与反说教'],
    excludedHeadings: ['很长的附录'],
  });
  assert.ok(sel.text.includes('我叫小鲸'));
  assert.ok(sel.text.includes('重要规则'));
  assert.ok(!sel.text.includes('很长的附录'));

  const tmp = makeTempDir();
  try {
    const cfgStore = testConfig(tmp);
    const persona = createPersonaEngine(cfgStore);
    const info = persona.inspect('direct');
    assert.ok(info.revision && info.revision.length === 12);
    assert.ok(info.audit && info.audit.total >= 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('memory: SQLite WAL 写入、私域/群聊严格隔离、墓碑不可复活与只读克隆', async () => {
  const tmp = makeTempDir();
  const tmp2 = makeTempDir('xj-clone-');
  try {
    const cfgStore = testConfig(tmp);
    // 测试强制隔离到临时库，绝不写入真实共享记忆库
    cfgStore.save({ paths: { continuityDb: path.join(tmp, 'continuity.sqlite') } });
    const mem = createMemoryEngine(cfgStore, { fetchImpl: async () => { throw new Error('offline'); } });
    const priv = mem.addMemory({ title: '秘密约定', text: '这是仅老爹私聊可见的秘密暗号alpha99', visibility: 'private', scopeKey: 'pet', pinned: true });
    mem.addMemory({ title: '群公告', text: '群里大家都在讨论猫猫alpha99', visibility: 'group', scopeKey: '88888' });

    const listed = mem.listItems({ viewer: { includeGlobal: false, privateKeys: ['pet'] }, status: 'active' });
    assert.equal(listed[0].scope.platform, 'cross', '写入 platform 必须兼容 SurfCore schema');
    assert.equal(listed[0].scope.key, 'pet', '写入 scopeKey 应与原通路主人私域别名互通');

    const groupRecall = await mem.recall({ query: 'alpha99', viewer: { includeGlobal: false, groupId: '88888' } });
    assert.ok(groupRecall.text.includes('猫猫alpha99'));
    assert.ok(!groupRecall.text.includes('秘密暗号'), '群聊绝不能召回私域记忆');

    mem.updateMemoryAction(priv.id, 'forget');
    const privAfterForget = await mem.recall({ query: '秘密暗号', viewer: { includeGlobal: true, privateKeys: ['pet'] } });
    assert.ok(!privAfterForget.text.includes('秘密暗号'), '墓碑删除后不可被召回');

    // 测试只读克隆副本
    const cfgStore2 = testConfig(tmp2);
    cfgStore2.save({ paths: { continuityDb: path.join(tmp2, 'continuity.sqlite') } });
    const mem2 = createMemoryEngine(cfgStore2);
    const cloned = await mem2.cloneFromDshSource(mem.dbPath());
    assert.equal(cloned.ok, true);
    assert.ok(cloned.events >= 2 && cloned.sha256.length === 64);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

await test('config & llm: 密钥脱敏、单一真相源每日额度闸、上游 400 完整诊断', async () => {
  const tmp = makeTempDir();
  try {
    const cfgStore = testConfig(tmp);
    cfgStore.setSecret('provider:default-openai', 'sk-supersecret1234567890');
    const summary = cfgStore.getMaskedSecretsSummary();
    assert.equal(summary.providers['default-openai'].configured, true);
    assert.ok(!summary.providers['default-openai'].masked.includes('supersecret'));

    const traceHub = createTraceHub({ dataDir: tmp });
    const ledger = createBudgetLedger(cfgStore);
    cfgStore.save({ budget: { dailyMaxCNY: 1.0 } });
    ledger.record({ channel: 'direct', promptTokens: 1000, completionTokens: 500, costCNY: 1.2 });
    const gate = ledger.checkGate('direct');
    assert.equal(gate.blocked, true);

    cfgStore.save({ budget: { dailyMaxCNY: 20 } });
    const mockErrFetch = async () => new Response(JSON.stringify({
      error: { type: 'invalid_request_error', code: 'bad_param', message: 'bad key sk-abcdef1234567890' },
    }), { status: 400, headers: { 'x-request-id': 'req-diag-400' } });

    const llm = createLlmEngine(cfgStore, traceHub, ledger, { fetchImpl: mockErrFetch });
    let caught = null;
    try {
      await llm.chat({ channel: 'direct', providerId: 'default-openai', system: 'test', messages: [{ role: 'user', content: 'hi' }], stream: false });
    } catch (e) { caught = e; }
    assert.ok(caught && caught.diagnostics?.httpStatus === 400);
    assert.equal(caught.diagnostics.requestId, 'req-diag-400');
    assert.ok(!caught.diagnostics.errorMessage.includes('abcdef1234567890'), '错误诊断必须脱敏密钥');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createMockAgySpawn() {
  const calls = [];
  const spawnImpl = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let written = '';
    child.stdin = {
      write: (chunk) => { written += String(chunk); },
      end: () => {},
    };
    child.kill = () => {};
    calls.push({ bin, args, getStdin: () => written });

    setImmediate(() => {
      if (args[0] === 'models') {
        child.stdout.emit('data', Buffer.from('gemini-4-hydrogen-low\ngemini-4-neon-low\ngemini-4-neon-high\n'));
        child.emit('close', 0);
      } else {
        child.stdout.emit('data', Buffer.from('老爹，'));
        child.stdout.emit('data', Buffer.from('我现在走 Hydrogen Low 思考啦！'));
        child.emit('close', 0);
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

await test('agy-cli: 默认通道为 gemini-4-hydrogen-low，支持流式输出与 agy models 探测', async () => {
  const tmp = makeTempDir();
  try {
    const cfgStore = testConfig(tmp);
    const cfg = cfgStore.load();
    assert.equal(cfg.llm.activeProviderId, 'antigravity-hydrogen-low');
    assert.equal(cfg.llm.providers[0].model, 'gemini-4-hydrogen-low');

    const traceHub = createTraceHub({ dataDir: tmp });
    const ledger = createBudgetLedger(cfgStore);
    const { spawnImpl, calls } = createMockAgySpawn();
    const llm = createLlmEngine(cfgStore, traceHub, ledger, { spawnImpl });

    const probe = await llm.testProviderConnection('antigravity-hydrogen-low');
    assert.equal(probe.ok, true);
    assert.equal(probe.configuredModelFound, true);

    const deltas = [];
    const res = await llm.chat({
      channel: 'direct',
      system: '你是小鲸',
      messages: [{ role: 'user', content: '测试一下' }],
      stream: true,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(res.model, 'gemini-4-hydrogen-low');
    assert.equal(res.text, '老爹，我现在走 Hydrogen Low 思考啦！');
    assert.equal(deltas.join(''), '老爹，我现在走 Hydrogen Low 思考啦！');
    const chatCall = calls.find((c) => c.args.includes('-p'));
    assert.ok(chatCall && chatCall.args.includes('gemini-4-hydrogen-low'));
    assert.ok(chatCall.args.includes('--disable-slash-commands'));
    const pIdx = chatCall.args.indexOf('-p');
    assert.ok(pIdx >= 0 && String(chatCall.args[pIdx + 1] || '').includes('你是小鲸'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('server: 静态资源注入令牌、API 鉴权、SSE 流式对话与免费自主快照', async () => {
  const tmp = makeTempDir();
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      const sseBody = [
        'data: {"choices":[{"delta":{"content":"老爹好呀，"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"我已经独立运行啦！"}}],"usage":{"prompt_tokens":120,"completion_tokens":30}}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-mock-sse' } });
    }
    throw new Error('offline mock');
  };

  const { spawnImpl } = createMockAgySpawn();
  const app = createXiaoJingApp({ dataDir: tmp, fetchImpl: mockFetch, spawnImpl });
  // 测试强制使用临时 SQLite，绝不触碰真实共享库
  isolateStore(app.configStore, tmp);
  app.configStore.setSecret('provider:default-openai', 'sk-test-token-999999');
  const { url, token } = await app.listen(0, '127.0.0.1');

  try {
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(`window.__XJ_TOKEN__ = "${token}"`), '首页应精确把本机回环令牌注入到 window.__XJ_TOKEN__');

    const jsRes = await fetch(`${url}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.ok((await jsRes.text()).includes('connectTraceSse'));

    const unauth = await fetch(`${url}/api/overview`);
    assert.equal(unauth.status, 401, '无令牌访问 /api/* 必须拒绝');

    const ovRes = await fetch(`${url}/api/overview`, { headers: { 'x-xj-token': token } });
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.ok, true);
    assert.ok(ov.independence && ov.persona && ov.memory);

    assert.deepEqual(ov.memoryLifecycle, app.memoryLifecycle.status());
    assert.equal(ov.memoryVault.path, path.join(tmp, 'vault.db'));
    for (const [route, method] of [['lifecycle', 'GET'], ['consolidate', 'POST'], ['archive-search', 'POST']]) {
      const endpoint = url + '/api/memory/' + route;
      assert.equal((await fetch(endpoint, { method })).status, 401);
      const response = await fetch(endpoint, { method, headers: { 'x-xj-token': token },
        ...(method === 'POST' ? { body: JSON.stringify({ query: '测试' }) } : {}) });
      assert.equal((await response.json()).ok, true);
    }

    // 1) 默认通道走 agy-cli (gemini-4-hydrogen-low)
    const agyChatRes = await fetch(`${url}/api/chat/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xj-token': token },
      body: JSON.stringify({ text: '小鲸用 Hydrogen Low 回我一下', remember: false, withVoice: false }),
    });
    assert.equal(agyChatRes.status, 200);
    const agySse = await agyChatRes.text();
    assert.ok(agySse.includes('Hydrogen Low 思考啦'));
    assert.ok(agySse.includes('gemini-4-hydrogen-low'));

    // 2) 切换回 OpenAI 兼容通道（方案1待定）依然正常
    const chatRes = await fetch(`${url}/api/chat/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xj-token': token },
      body: JSON.stringify({ text: '记住以后周六固定见面，这是我们的重要约定。', providerId: 'default-openai', remember: true, withVoice: false }),
    });
    assert.equal(chatRes.status, 200);
    const sseText = await chatRes.text();
    assert.ok(sseText.includes('event: meta'));
    assert.ok(sseText.includes('event: delta'));
    assert.ok(sseText.includes('我已经独立运行啦！'));
    assert.ok(sseText.includes('event: done'));

    assert.equal(app.memoryLifecycle.getConversationContext('direct').messages.length, 4);
    assert.equal(app.memoryLifecycle.status().stagingCount, 0, '短寒暄经门控不写长期记忆');
    const wakeRes = await fetch(`${url}/api/autonomous/wake-once`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xj-token': token },
      body: JSON.stringify({ withLlm: false, consolidate: true }),
    });
    const wakeJson = await wakeRes.json();
    assert.equal(wakeJson.ok, true);
    assert.equal(wakeJson.result.mode, 'local_snapshot_only');
    assert.equal(wakeJson.result.consolidation.ok, true);
    const cleared = await fetch(url + '/api/chat/clear', { method: 'POST', headers: { 'x-xj-token': token } });
    assert.equal(cleared.status, 200);
    assert.deepEqual(app.memoryLifecycle.getConversationContext('direct').messages, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'direct-chat-history.json'))), []);
  } finally {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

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

await test('self-evolution: 三层自我迭代（自动复盘、技能安全审批、代码沙盒+红线+回滚）', async () => {
  const tmp = makeTempDir();
  try {
    // 1) 硬安全红线：严禁修改 guards.mjs / 密钥 / 越界路径
    assert.throws(() => assertAllowedCodeTarget(tmp, 'src/guards.mjs'), /硬安全红线/);
    assert.throws(() => assertAllowedCodeTarget(tmp, '../outside.mjs'), /非法路径/);
    assert.equal(scanCodeSafety('readFile("secrets.local.json")').ok, false);
    assert.equal(scanCodeSafety('exec("powershell rm -rf")', { isSkill: true }).ok, false);

    // 2) 第二层：自建技能提案 -> 默认 pending -> 批准启用 -> 关键词命中注入
    const traceHub = createTraceHub({ dataDir: tmp });
    const skills = createSelfSkillsStore({ dataDir: tmp, traceHub });
    const sk = skills.proposeSkill({
      name: '双打配队查证流程',
      description: '帮老爹查宝可梦双打队伍时的核对规范',
      triggerKeywords: ['双打', '配队'],
      instructions: '先查最新规则环境与冠军上位队伍，再核对努力值、性格、道具与太晶属性。',
      searchTemplate: 'Pokemon VGC doubles team',
    });
    assert.equal(sk.status, 'pending');
    assert.equal(skills.buildSkillContextForText('帮我查双打配队').text, '', '未批准技能不可注入');
    skills.setSkillStatus(sk.id, 'enabled');
    const hit = skills.buildSkillContextForText('帮我查双打配队');
    assert.ok(hit.text.includes('双打配队查证流程') && hit.matched.length === 1);

    // 3) 第一层 & 第三层：隔离临时项目目录验证自动复盘、代码沙盒、合入与一键回滚
    const fakeApp = path.join(tmp, 'app');
    fs.mkdirSync(path.join(fakeApp, 'src'), { recursive: true });
    const targetFile = path.join(fakeApp, 'src', 'demo-helper.mjs');
    fs.writeFileSync(targetFile, 'export const VER = 1;\n', 'utf8');

    const cfgStore = testConfig(tmp);
    cfgStore.save({ paths: { continuityDb: path.join(tmp, 'continuity.sqlite') } });
    const mem = createMemoryEngine(cfgStore, { fetchImpl: async () => { throw new Error('offline'); } });
    const persona = createPersonaEngine(cfgStore);
    const evo = createSelfEvolutionEngine({
      appRoot: fakeApp,
      dataDir: tmp,
      configStore: cfgStore,
      personaEngine: persona,
      memoryEngine: mem,
      llmEngine: { chat: async () => ({ text: '{}' }) },
      selfSkills: skills,
      traceHub,
    });

    const ref = await evo.runCognitiveReflection({ useLlm: false });
    assert.equal(ref.ok, true);
    assert.ok(mem.stats().active >= 1);
    const reflection = mem.listItems({}).find((it) => it.source.kind === 'self_reflection');
    assert.equal(reflection.payload.evidence, '提炼');
    assert.equal(reflection.payload.importance, 72);
    assert.ok(ref.learningsAdded >= 1 && evo.readRecentLearnings().includes('自我复盘沉淀'));

    const prop = await evo.proposeCodeUpgrade({
      goal: '升级版本号到 2',
      runSandboxTests: false,
      manualEdits: [{ file: 'src/demo-helper.mjs', target: 'export const VER = 1;', replacement: 'export const VER = 2;' }],
    });
    assert.equal(prop.ok, true);
    assert.equal(prop.proposal.status, 'pending');
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('VER = 1'), '批准前绝不修改真实源码');

    const applied = evo.approveProposal(prop.proposal.id, { runSandboxTests: false });
    assert.equal(applied.ok, true);
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('VER = 2'));

    const rolled = evo.rollbackSnapshot(applied.snapshot.id);
    assert.equal(rolled.ok, true);
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('VER = 1'), '一键回滚必须精准恢复原代码');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('persona: 跨分钟静态前缀逐字节稳定，排错章节仅在命中时唤醒', () => {
  const tmp = makeTempDir();
  try {
    const cfg = testConfig(tmp);
    cfg.save({ persona: { budgets: { directChatChars: 400 }, pinnedHeadings: ['常驻'] } });
    fs.writeFileSync(cfg.load().paths.identityFile, '## 常驻\n' + '常'.repeat(350) + '\n## 踩过的坑\n' + '调试'.repeat(80));
    const persona = createPersonaEngine(cfg);
    const now = Date.UTC(2025, 0, 1);
    const a = persona.buildSystemPrompt({ now, queryText: '聊天' });
    const b = persona.buildSystemPrompt({ now: now + 60000, queryText: '排错遇到踩坑' });
    const prefix = (pack) => Buffer.from(pack.prompt.split('【当前本地时间】')[0]);
    assert.deepEqual(prefix(a), prefix(b));
    assert.ok(prefix(a).length > 0 && !a.prompt.includes('踩过的坑'));
    assert.notEqual(a.prompt.match(/【当前本地时间】[^\n]+/)[0], b.prompt.match(/【当前本地时间】[^\n]+/)[0]);
    assert.match(b.prompt, /【情境按需唤醒规则 · 踩过的坑】/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('memory: ACT-R 四因子、向量异步写入/补算、封存阈值和双时间线替代', async () => {
  const tmp = makeTempDir();
  try {
    const cfg = testConfig(tmp);
    const bge = async (url, options) => {
      if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'BGE-M3' }] });
      assert.ok(url.endsWith('/v1/embeddings'));
      const [input] = JSON.parse(options.body).input;
      const embedding = input === 'weak' ? [0.6, 0.8] : [1, 0];
      return Response.json({ data: [{ embedding }] });
    };
    const mem = createMemoryEngine(cfg, { fetchImpl: bge });
    const add = (fields) => mem.addMemory({ text: 'alpha', importance: 40, asyncEmbed: false, ...fields });
    const recall = (query, reconsolidate = false) => mem.recall({ query, viewer: { privateKeys: ['pet'] }, reconsolidate });
    const base = add({ asyncEmbed: true });
    for (let i = 0; !mem.stats().vectors && i < 50; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(mem.stats().vectors, 1, 'addMemory 应在后台生成向量');
    const older = add({}), important = add({ importance: 90 }), emo = add({ emotional: true });
    const db = new DatabaseSync(mem.dbPath());
    try { db.prepare('UPDATE events SET recorded_at=?, occurred_at=? WHERE aggregate_id=?').run('2020-01-01', '2020-01-01', older.id); }
    finally { db.close(); }
    assert.equal((await mem.backfillVectors()).updated, 3);
    assert.equal((await mem.backfillVectors()).updated, 0);
    const first = await recall('alpha', true);
    const score = (r, id) => r.items.find((item) => item.id === id).score;
    assert.equal(first.mode, 'hybrid_bge_actr');
    assert.ok(score(first, important.id) > score(first, base.id));
    assert.ok(score(first, emo.id) > score(first, base.id));
    assert.ok(score(first, older.id) < score(first, base.id));
    assert.ok(score(await recall('alpha'), base.id) > score(first, base.id));
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'recall-heat.json')))[base.id].count, 1);
    mem.updateMemoryAction(base.id, 'archive');
    assert.equal((await recall('weak')).recoveredArchived, 0);
    assert.equal((await recall('alpha')).recoveredArchived, 1);
    const old = add({ text: '旧班次 alpha' });
    const replacement = add({ text: '新班次 alpha', quote: '明早八点', evidence: '一手', supersedes: [old.eventId] });
    const current = await recall('alpha');
    assert.ok(current.items.some((x) => x.id === replacement.id) && !current.text.includes('旧班次'));
    assert.match(current.text, /原话：明早八点/);
    assert.equal(mem.stats().superseded, 1);
    assert.ok(mem.listItems({ status: 'superseded' }).some((x) => x.id === old.id));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('lifecycle: 48h 暂存淘汰、按域整合、摘要与主人便签跨重启', async () => {
  const tmp = makeTempDir();
  try {
    const configStore = testConfig(tmp);
    configStore.save({ memory: { bgeEnabled: false } });
    const memoryEngine = createMemoryEngine(configStore);
    const restart = () => createMemoryLifecycle({ configStore, memoryEngine });
    const life = restart();
    const ingest = (userText, extra = {}) => life.ingestChatTurn({ userText, replyText: '收到信息', ...extra });
    assert.equal(ingest('你好').action, 'dropped');
    assert.equal(ingest('记住以后周六见面').action, 'immediate');
    assert.equal(ingest('今天路过书店').action, 'staged');
    const staging = path.join(tmp, 'memory-staging.json');
    const staged = JSON.parse(fs.readFileSync(staging));
    staged.items[0].at = new Date(Date.now() - 49 * 3600000).toISOString();
    fs.writeFileSync(staging, JSON.stringify(staged));
    assert.equal(ingest('路过私域花园').action, 'staged');
    assert.equal(ingest('组队去参观', { visibility: 'group', scopeKey: '777', platform: 'qq' }).action, 'staged');
    const counts = await restart().consolidateStaging();
    assert.deepEqual([counts.expired, counts.promoted, counts.remaining], [1, 2, 0]);
    const group = await memoryEngine.recall({ query: '组队', viewer: { groupId: '777', includeGlobal: false } });
    assert.match(group.text, /组队去参观/);
    assert.doesNotMatch(group.text, /私域花园|书店/);
    for (let i = 0; i < 5; i++) life.appendConversationTurn('direct', {
      userContent: '主人计划' + i, assistantContent: '确认计划' + i, keepRecent: 6, ownerChannel: 'direct',
    });
    const persisted = restart().getConversationContext('direct');
    assert.match(persisted.messages[0].content, /滚动摘要.*主人计划0/);
    assert.equal(persisted.recent.length, 6);
    assert.match(restart().buildCrossChannelDigest({ excludeChannel: 'qq_private' }), /主人计划4/);
    assert.equal(restart().buildCrossChannelDigest({ excludeChannel: 'direct' }), '');
    const shortFile = path.join(tmp, 'short-term-memory.json');
    const state = JSON.parse(fs.readFileSync(shortFile));
    for (const item of state.crossChannelDigest) item.at = new Date(Date.now() - 25 * 3600000).toISOString();
    fs.writeFileSync(shortFile, JSON.stringify(state));
    assert.equal(restart().buildCrossChannelDigest(), '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('vault: 临时 SQLite 只读画像、FTS/LIKE、逐字流式指令与群聊硬禁', async () => {
  const tmp = makeTempDir();
  try {
    const cfg = testConfig(tmp);
    const file = cfg.load().paths.vaultDb;
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE docs(id INTEGER PRIMARY KEY, kind, ref, ts, title, body);
        CREATE VIRTUAL TABLE docs_fts USING fts5(content);
        INSERT INTO docs VALUES(1,'diary','x','2025','花园','紫色花盆');
        INSERT INTO docs_fts(rowid,content) VALUES(1,'garden');
        CREATE TABLE observations(id,kind,subject,claim,confidence,updated_at,status);
        INSERT INTO observations VALUES(1,'profile','老爹','主人画像标记',1,'2025','active');`);
    } finally { db.close(); }
    const before = fs.readFileSync(file);
    const vault = createMemoryVaultBridge(cfg);
    assert.equal(vault.stats().activeObservations, 1);
    assert.match(vault.loadSemanticObservations({}).text, /主人画像标记/);
    assert.equal(vault.searchArchive({ query: 'garden' }).count, 1);
    assert.equal(vault.searchArchive({ query: '花盆' }).count, 1);
    assert.equal(vault.searchArchive({ query: '花盆', kind: 'other' }).count, 0);
    let hits = 0;
    const memoryVault = { searchArchive: (args) => { hits++; return vault.searchArchive(args); } };
    const directive = '[[   RECALL_ARCHIVE： garden]]';
    assert.deepEqual(parseProactiveDirective(directive), { kind: 'archive_search', query: 'garden' });
    for (const [personaChannel, allowArchive, allowProactive, permitted] of [
      ['direct', true, true, true], ['qq_group', true, true, false], ['qq_private', false, true, false], ['direct', false, false, false],
    ]) {
      let streamed = '', rounds = 0, notified = 0;
      const startHits = hits;
      const out = await runChatWithProactiveSearch({
        memoryVault, allowArchive, personaChannel, allowProactive, maxRounds: 1,
        stream: true, userText: '找花盆', onDelta: (s) => { streamed += s; }, onProactiveSearch: () => { notified++; },
        personaEngine: { buildSystemPrompt: (args) => {
          assert.equal(args.queryText, '找花盆');
          assert.equal(args.allowArchiveDirective, permitted);
          return { prompt: args.extraContext };
        } },
        llmEngine: { chat: async ({ onDelta, system }) => {
          if (++rounds === 2) assert.match(system, /紫色花盆/);
          const text = rounds === 2 ? '紫色花盆' + directive : directive;
          for (const c of text) onDelta(c);
          return { text };
        } },
      });
      assert.equal(hits - startHits, Number(permitted));
      assert.equal(notified, Number(permitted));
      assert.equal(streamed, permitted ? '紫色花盆' : '');
      assert.equal(out.result.text, streamed);
    }
    assert.deepEqual(fs.readFileSync(file), before);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('autonomous: 自主逛 B 站看视频详情并在 B 站私信老爹（含去重、防刷屏与专属对象锁）', async () => {
  const tmp = makeTempDir();
  try {
    const cfg = testConfig(tmp);
    cfg.save({
      qq: { ownerQQ: '1000012345' },
      autonomous: { enabled: true, useLlmOnWake: true, autoBiliOnWake: true, pushBiliToBiliDm: true, pushToOwnerQQ: true, maxDailyQqPush: 5, minPushIntervalMinutes: 90 },
    });
    const traceHub = createTraceHub({ dataDir: tmp });
    const mem = createMemoryEngine(cfg, { fetchImpl: async () => { throw new Error('offline'); } });
    const persona = createPersonaEngine(cfg);
    const sentBiliDms = [];
    const sentQqMsgs = [];
    const fakeBili = {
      fetchPopular: async () => ({
        items: [{ bvid: 'BV1AbCdEfGh1', title: '深海蓝鲸实拍纪录片', author: '海洋探索局', play: 88000, url: 'https://www.bilibili.com/video/BV1AbCdEfGh1' }],
      }),
      searchVideos: async () => ({ items: [] }),
      fetchVideoDetail: async (bvid) => ({
        video: { bvid, title: '深海蓝鲸实拍纪录片', author: '海洋探索局', play: 88000, desc: '拍到蓝鲸群迁徙震撼画面', url: `https://www.bilibili.com/video/${bvid}` },
      }),
      sendOwnerDm: async (text) => { sentBiliDms.push(text); return { ok: true, msgKey: 'mk-1', chars: text.length }; },
    };
    const fakeQq = {
      sendOwnerMessage: async (text) => { sentQqMsgs.push(text); return { ok: true, segments: 1, chars: text.length }; },
    };
    let llmCalls = 0;
    const fakeLlm = {
      chat: async ({ system }) => {
        llmCalls += 1;
        if (llmCalls === 1) {
          assert.ok(system.includes('BV1AbCdEfGh1') && system.includes('深海蓝鲸实拍纪录片'));
        } else {
          assert.ok(!system.includes('BV1AbCdEfGh1'), '已看过的视频不应重复塞入下一轮');
        }
        return { text: '老爹，刚在B站刷到一个蓝鲸迁徙实拍视频（BV1AbCdEfGh1），画面超级震撼，你有空可以看看呀！', model: 'gemini-4-hydrogen-low' };
      },
    };
    const loop = createAutonomousLoop({
      configStore: cfg, personaEngine: persona, memoryEngine: mem, llmEngine: fakeLlm, biliExplorer: fakeBili, qqService: fakeQq, traceHub,
    });
    const r1 = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: true });
    assert.equal(r1.biliDmPushed, true);
    assert.equal(r1.qqPushed, false, '逛 B 站视频应走 B 站私信而不是 QQ');
    assert.equal(r1.biliCount, 1);
    assert.equal(sentBiliDms.length, 1);
    assert.equal(sentQqMsgs.length, 0);
    assert.ok(sentBiliDms[0].includes('BV1AbCdEfGh1'));

    // 第二轮再唤醒：已看过的 BV1AbCdEfGh1 不应重复推荐，且 90 分钟冷却期内不会刷屏
    const r2 = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: true });
    assert.equal(r2.biliCount, 0);
    assert.equal(r2.biliDmPushed, false);
    assert.equal(r2.qqPushed, false);
    assert.equal(sentBiliDms.length, 1);

    // 跨夜活跃时段边界测试（如 23 点到次日 7 点、白天 9-23 点、全天相等）
    assert.equal(isWithinActiveHours(23, 23, 7), true);
    assert.equal(isWithinActiveHours(2, 23, 7), true);
    assert.equal(isWithinActiveHours(7, 23, 7), true);
    assert.equal(isWithinActiveHours(12, 23, 7), false);
    assert.equal(isWithinActiveHours(22, 9, 23), true);
    assert.equal(isWithinActiveHours(15, 0, 0), true);

    // 兴趣探索队列空时自动续好奇心（RSS/LLM 续添 + 直接探索完成，不报错跳过）
    const emptyLoop = createInterestLoop({
      configStore: cfg,
      webExplorer: {
        readRss: async () => ({ items: [{ title: '深海热液生命最新进展', url: 'https://example.org/hydrothermal' }] }),
        readPage: async ({ url }) => ({ title: '深海热液生命', url, text: '热液喷口周围存在不依赖光合作用的化能自养生态系统。'.repeat(10), links: [], images: [] }),
        search: async () => ({ engine: 'mock', results: [] }),
      },
      authorityExplorer: {
        query: async () => ({
          items: [{ source: 'arxiv', title: '自主演化AI记忆架构论文', url: 'https://arxiv.org/abs/2606.99999', snippet: '探讨 AI 长期记忆自主演化与睡眠期整合框架。'.repeat(2) }],
        }),
      },
      egoExplorer: { exploreInteractive: async () => ({ ok: false }) },
      exploreCache: createExploreCache(tmp),
      memoryEngine: mem,
      llmEngine: { chat: async () => ({ text: '[{"topic":"自主演化AI记忆架构","sourceHint":"arxiv"}]' }) },
      traceHub,
    });
    const initG = emptyLoop.loadGraph();
    initG.topics.forEach((t) => { t.status = 'done'; });
    fs.writeFileSync(path.join(tmp, 'interest-graph.json'), JSON.stringify(initG, null, 2));
    const rep = await emptyLoop.runCuriosityCycle({ useLlm: true, saveToMemory: true });
    assert.equal(rep.ok, true);
    assert.ok(rep.topic.length >= 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('human-verify: 汇总待验证清单、弹出专属档案浏览器、标记重读与跳过（零绕过）', async () => {
  const tmp = makeTempDir();
  try {
    const autoDir = path.join(tmp, 'autonomous');
    fs.mkdirSync(autoDir, { recursive: true });
    const stateFile = path.join(autoDir, 'interest-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      candidates: [{ id: 'c1', status: 'failed' }, { id: 'c2', status: 'failed' }],
      verificationRequests: [
        { id: 'v1', candidateId: 'c1', status: 'pending', reasonCode: 'captcha', domain: 'www.bilibili.com', title: '渡边忠昭访谈', url: 'https://www.bilibili.com/opus/907912990687232003' },
        { id: 'v2', candidateId: 'c2', status: 'pending', reasonCode: 'login_required', domain: 'example.org', title: '测试登录页', url: 'https://example.org/login' },
      ],
      events: [],
      guardrails: { maxEvents: 100 },
    }, null, 2));

    const cfg = testConfig(tmp);
    cfg.save({ paths: { autonomousDir: autoDir } });
    const traceHub = createTraceHub({ dataDir: tmp });
    const spawned = [];
    const mockSpawn = (bin, args) => { spawned.push({ bin, args }); return { unref() {} }; };
    const mockLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const hv = createHumanVerifyService({ configStore: cfg, traceHub, spawnImpl: mockSpawn, lookupImpl: mockLookup });

    hv.recordStudioNeedHuman({ url: 'https://example.org/gate', title: '独立舱门禁测试', reason: '遇到验证码' });
    const listed = hv.listRequests();
    assert.equal(listed.pendingCount, 3);

    const opened = await hv.openVerifyWindow({ id: 'v1', source: 'daemon' });
    assert.equal(opened.ok, true);
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.some((a) => a.includes('browser-profiles') && a.includes('www.bilibili.com')));
    await assert.rejects(() => hv.openVerifyWindow({ url: 'http://127.0.0.1:3210/' }), /私网|回环|禁止/);

    hv.updateRequestStatus({ id: 'v1', source: 'daemon', action: 'resolve', userAction: 'verification' });
    hv.updateRequestStatus({ id: 'v2', source: 'daemon', action: 'dismiss' });
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(after.verificationRequests.find((x) => x.id === 'v1').status, 'ready_to_retry');
    assert.equal(after.candidates.find((x) => x.id === 'c1').authRetryGranted, true);
    assert.equal(after.verificationRequests.find((x) => x.id === 'v2').status, 'dismissed');
    assert.equal(after.candidates.find((x) => x.id === 'c2').status, 'ignored');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('vision: 默认氢识图（失败自动降级备选）、QQ提图、B站多帧雪碧图+热评与网页主图提取', async () => {
  const tmp = makeTempDir();
  try {
    // 1) QQ 图片提取与网页主图提取（过滤 icon/svg）
    const qqImgs = extractImageUrlsFromOneBotMessage([
      { type: 'text', data: { text: '看这张' } },
      { type: 'image', data: { url: 'https://gchat.qpic.cn/a.png' } },
      { type: 'image', data: { file: 'local-only.jpg' } },
    ]);
    assert.deepEqual(qqImgs, ['https://gchat.qpic.cn/a.png']);
    const htmlImgs = extractHtmlImageUrls(
      '<meta property="og:image" content="https://img.example.org/cover.jpg"><img src="/favicon.ico"><img src="/photo.png">',
      'https://example.org/post/1',
      2,
    );
    assert.deepEqual(htmlImgs, ['https://img.example.org/cover.jpg', 'https://example.org/photo.png']);

    // 2) Vision 引擎优先调用 gemini-4-hydrogen-low，失败自动降级 claude-sonnet-5-5-low
    const cfg = testConfig(tmp);
    const traceHub = createTraceHub({ dataDir: tmp });
    const triedModels = [];
    let failFirst = true;
    const mockVisionSpawn = (_bin, args) => {
      const mIdx = args.indexOf('--model');
      const model = mIdx >= 0 ? args[mIdx + 1] : '';
      triedModels.push(model);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        if (failFirst && model === 'gemini-4-hydrogen-low') {
          failFirst = false;
          child.stderr.emit('data', Buffer.from('empty conversation id'));
          child.emit('close', 1);
        } else {
          child.stdout.emit('data', Buffer.from('画面里是一只发光的小鲸鱼和蓝海。'));
          child.emit('close', 0);
        }
      });
      return child;
    };
    const vis = createVisionEngine({ configStore: cfg, traceHub, spawnImpl: mockVisionSpawn });
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const rFallback = await vis.describeImages({ dataUrls: [tinyPng] });
    assert.equal(rFallback.ok, true);
    assert.deepEqual(triedModels, ['gemini-4-hydrogen-low', 'claude-sonnet-5-5-low']);
    assert.ok(rFallback.description.includes('发光的小鲸鱼'));

    const rHyd = await vis.describeImages({ dataUrls: [tinyPng] });
    assert.equal(rHyd.ok, true);
    assert.equal(rHyd.model, 'gemini-4-hydrogen-low');

    // 3) B 站深度看视频：拉取封面 + videoshot 雪碧图 + 热评，并交由氢视觉理解
    const seenUrls = [];
    const biliFetch = async (url) => {
      const u = String(url);
      if (u.includes('/view?')) return Response.json({ code: 0, data: { aid: 123, bvid: 'BV1AbCdEfGh1', title: '深海蓝鲸实拍', owner: { name: '海洋局' }, pic: 'https://i0.hdslb.com/cover.jpg', desc: '蓝鲸纪录片', stat: { view: 999, danmaku: 12 } } });
      if (u.includes('/videoshot?')) return Response.json({ code: 0, data: { image: ['//i0.hdslb.com/bfs/videoshot/s1.jpg', '//i0.hdslb.com/bfs/videoshot/s2.jpg'] } });
      if (u.includes('/reply?')) return Response.json({ code: 0, data: { replies: [{ content: { message: '这段蓝鲸跃出水面太震撼了' } }] } });
      throw new Error('unexpected url: ' + u);
    };
    const bili = createBiliExplorer(traceHub, { fetchImpl: biliFetch, home: tmp });
    const rich = await bili.fetchVideoRichContext('BV1AbCdEfGh1', {
      visionEngine: {
        describeImages: async ({ urls }) => {
          seenUrls.push(...urls);
          return { ok: true, model: 'gemini-4-hydrogen-low', count: urls.length, description: '开头展示航拍蓝海，中段蓝鲸跃出水面，结尾出现深海字幕。' };
        },
      },
    });
    assert.equal(rich.video.storyboardCount, 2);
    assert.equal(seenUrls.length, 3, '应传入封面 + 2 张多帧雪碧图');
    assert.ok(rich.video.visualSummary.includes('蓝鲸跃出水面'));
    assert.ok(rich.video.hotComments[0].includes('震撼'));

    // 4) 已协助验证的专属域名档案自动复用（HTTP 403 时自动带上 profileDir 渲染，绝不碰主浏览器）
    const profDir = path.join(tmp, 'browser-profiles', 'zhuanlan.zhihu.com');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(path.join(profDir, 'Preferences'), '{}', 'utf8');
    assert.equal(findExistingDomainProfile('zhuanlan.zhihu.com', { dataDir: tmp }), profDir);
    let capturedProfile = '';
    const webAuth = createWebExplorer(cfg, traceHub, {
      fetchImpl: async () => new Response('forbidden', { status: 403 }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      renderImpl: async (_u, opts) => {
        capturedProfile = opts?.profileDir || '';
        return '<html><head><title>知乎专栏</title></head><body><main>已带专属登录态读到完整正文内容。</main></body></html>';
      },
    });
    const pRes = await webAuth.readPage({ url: 'https://zhuanlan.zhihu.com/p/12345' });
    assert.equal(pRes.mode, 'headless_profile');
    assert.equal(pRes.usedProfile, true);
    assert.equal(capturedProfile, profDir);
    assert.ok(pRes.text.includes('完整正文内容'));

    // 5) 动态 SPA 空壳页自动触发 Ego 浏览器兜底渲染
    const webEgoFb = createWebExplorer(cfg, traceHub, {
      fetchImpl: async () => new Response('<html><head><title>SPA</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>', { status: 200 }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      egoRenderImpl: async () => '<html><head><title>SPA 已渲染</title></head><body><main>这是由 Ego 浏览器自动兜底渲染出来的完整正文内容。</main></body></html>',
    });
    const egoRes = await webEgoFb.readPage({ url: 'https://spa.example.org/post' });
    assert.equal(egoRes.mode, 'ego_browser_fallback');
    assert.equal(egoRes.usedEgo, true);
    assert.ok(egoRes.text.includes('自动兜底渲染'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await test('interest-verify-self-awareness: 同步真实兴趣权重、验证完成即读入记忆且不泄入群聊', async () => {
  const tmp = makeTempDir();
  const autoDir = path.join(tmp, 'autonomous');
  fs.mkdirSync(autoDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(autoDir, 'interest-state.json'), JSON.stringify({
      topics: [
        { label: 'ado', weight: 1.7 },
        { label: '大肥鱼', weight: 1.35 },
        { label: '特摄', weight: 1.0 },
      ],
      candidates: [
        { id: 'c1', url: 'https://www.bilibili.com/opus/907912990687232003', title: '特殊效果——渡边忠昭访谈', status: 'pending', retryAfterAt: '2026-12-05T00:00:00Z' },
      ],
      verificationRequests: [
        { id: 'v1', candidateId: 'c1', url: 'https://www.bilibili.com/opus/907912990687232003', domain: 'www.bilibili.com', title: '特殊效果——渡边忠昭访谈', reasonCode: 'login_required', status: 'pending' },
      ],
    }, null, 2));
    fs.writeFileSync(path.join(autoDir, 'DAILY-BROWSE-2026-11-29.md'), '# 今日上网记录\n\n## 看完的内容\n\n1. [Mili专访](https://example.org/mili)\n\n## 需要你帮忙验证\n\n- [特殊效果——渡边忠昭访谈](https://www.bilibili.com/opus/907912990687232003)\n', 'utf8');

    const cfg = testConfig(tmp);
    cfg.save({ paths: { autonomousDir: autoDir }, qq: { ownerQQ: '10001', allowedGroups: ['20002'], groupRequireMention: true } });
    const traceHub = createTraceHub({ dataDir: tmp });
    const mem = createMemoryEngine(cfg, { fetchImpl: async () => { throw new Error('offline'); } });
    const cache = createExploreCache(tmp);
    const loop = createInterestLoop({ configStore: cfg, webExplorer: null, authorityExplorer: null, egoExplorer: null, exploreCache: cache, memoryEngine: mem, llmEngine: null, traceHub });
    const g = loop.loadGraph();
    assert.ok(g.topics.some((t) => t.topic === 'ado'));
    assert.ok(!g.topics.some((t) => t.id === 't-ocean'));
    const summary = loop.getInterestSummaryText();
    assert.ok(summary.includes('ado(权重1.7)') && summary.includes('特摄'));

    const mockWeb = {
      readPage: async ({ url }) => ({
        ok: true,
        url,
        mode: 'http_bili_auth',
        title: '特殊效果——渡边忠昭访谈',
        text: '渡边忠昭在访谈中详细回顾了奥特曼系列与特摄光学合成、云台爆破与实拍烟火特效的制作细节，讲了很多现场经验。'.repeat(3),
        links: [],
      }),
    };
    const hv = createHumanVerifyService({ configStore: cfg, traceHub, webExplorer: mockWeb, memoryEngine: mem, exploreCache: cache });
    const res = await hv.resolveAndRead({ id: 'v1', source: 'daemon', userAction: 'login' });
    assert.equal(res.immediateRead.ok, true);
    assert.equal(res.immediateRead.status, 'completed');
    const stAfter = JSON.parse(fs.readFileSync(path.join(autoDir, 'interest-state.json'), 'utf8'));
    assert.equal(stAfter.verificationRequests[0].status, 'completed');
    assert.equal(stAfter.candidates[0].status, 'read');
    assert.equal(stAfter.candidates[0].retryAfterAt, null);

    const recalled = await mem.recall({ query: '渡边忠昭 验证', viewer: { includeGlobal: true, privateKeys: ['direct', 'pet'] } });
    assert.ok(recalled.items.length >= 1 && recalled.text.includes('渡边忠昭') && recalled.text.includes('奥特曼'));
    const digest = hv.buildBrowseAndVerifyDigest();
    assert.ok(digest.includes('Mili专访') && digest.includes('老爹帮我验证且我已读完'));

    const capturedSystems = [];
    const persona = createPersonaEngine(cfg);
    const mockLlm = {
      chat: async ({ system }) => {
        capturedSystems.push(system);
        return { text: '记得呀', tokensUsed: 10 };
      },
    };
    const qqSvc = createQqOneBotService({
      configStore: cfg, personaEngine: persona, memoryEngine: mem, llmEngine: mockLlm,
      traceHub, interestLoop: loop, humanVerify: hv, fetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }),
    });
    await qqSvc.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 10001, self_id: 999, message: [{ type: 'text', data: { text: '渡边那条你记得吗' } }] });
    await qqSvc.handleOneBotEvent({ post_type: 'message', message_type: 'group', group_id: 20002, user_id: 88888, self_id: 999, message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' 你喜欢什么' } }] });
    assert.ok(capturedSystems[0].includes('ado(权重1.7)') && capturedSystems[0].includes('老爹帮我验证且我已读完'));
    assert.ok(!capturedSystems[1].includes('ado(权重1.7)') && !capturedSystems[1].includes('最近夜班上网日报'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

await registerExternalApiTests(test);
await registerAuditFixTests(test);

const failed = results.filter((r) => !r.ok);
console.log(`\n[小鲸独立舱] 测试完成：${results.length - failed.length}/${results.length} 通过\n`);
process.exit(failed.length ? 1 : 0);
