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
import { assertSafePublicUrl, createWebExplorer, findExistingDomainProfile } from "../../src/web-explore.mjs";
import { createBiliExplorer } from "../../src/bili-explore.mjs";
import { createExploreCache } from "../../src/explore-cache.mjs";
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
import { detectKnowledgeGapFallback, runChatWithProactiveSearch } from "../../src/proactive-search.mjs";
import { createMcpClient } from "../../src/mcp-client.mjs";
import { bootstrapWorkspace, getOnboardingStatus, probeLocalEmbeddingOnFirstBoot } from "../../src/onboarding.mjs";
import { createConfigStore, createDefaultConfig } from "../../src/config.mjs";
import { createTtsClient } from "../../src/tts.mjs";
import { assertIsolated, createMockAgySpawn, makeTempDir, testConfig, testConfig as makeIsoStore } from "../helpers/isolated-env.mjs";

export async function registerServerCapabilitiesMcpTests(test) {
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
  testConfig(tmp, { llm: { activeProviderId: 'antigravity-hydrogen-low' } });
  const app = createXiaoJingApp({ dataDir: tmp, fetchImpl: mockFetch, spawnImpl });
  // 测试强制使用临时 SQLite，绝不触碰真实共享库
  assertIsolated(tmp, { ...app.configStore.load().paths, dataDir: app.configStore.dataDir });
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

    const stats = app.memoryEngine.stats;
    let statsCalls = 0;
    app.memoryEngine.stats = () => { statsCalls++; return stats(); };
    const ovRes = await fetch(`${url}/api/overview`, { headers: { 'x-xj-token': token } });
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    app.memoryEngine.stats = stats;
    assert.equal(statsCalls, 1);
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
    const image = 'data:image/png;base64,' + Buffer.alloc(4 * 1024 * 1024).toString('base64');
    const payload = JSON.stringify({ text: '小鲸用 Hydrogen Low 回我一下', images: [image, image, image], remember: false, withVoice: false });
    const limit = 3 * 4 * Math.ceil(4 * 1024 * 1024 / 3) + 256 * 1024;
    const exact = payload + ' '.repeat(limit - Buffer.byteLength(payload));
    const over = await fetch(url + '/api/chat/send', { method: 'POST', headers: { 'x-xj-token': token }, body: exact + ' ' });
    assert.match((await over.json()).error, /请求体过大/);
    app.configStore.save({ vision: { enableInDirect: false } });
    const agyChatRes = await fetch(`${url}/api/chat/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xj-token': token },
      body: exact,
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


  await test('capabilities: 四项外部 API 分开导入互不覆盖、脱敏导出与独立重置', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-cap-'));
    try {
      const cfg = makeIsoStore(tmp);
      importCapabilityConfig(cfg, { role: 'vision', rawText: 'BASE_URL=https://vis.example.com/v1\nAPI_KEY=sk-vis-secret-1111\nMODEL=gpt-4o-mini' });
      importCapabilityConfig(cfg, { role: 'thinking', rawText: JSON.stringify({ protocol: 'gemini-native', baseURL: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIza-think-2222', model: 'gemini-2.5-pro' }) });
      importCapabilityConfig(cfg, { role: 'evolution', rawText: JSON.stringify({ baseURL: 'https://evo.example.com/v1', apiKey: 'sk-evo-3333', model: 'deepseek-coder' }) });
      importCapabilityConfig(cfg, { role: 'memory_llm', rawText: JSON.stringify({ baseURL: 'https://mem.example.com/v1', apiKey: 'sk-mem-4444', model: 'qwen-plus' }) });
      importCapabilityConfig(cfg, { role: 'memory_embed', rawText: JSON.stringify({ baseURL: 'https://emb.example.com/v1', apiKey: 'sk-emb-5555', model: 'BAAI/bge-m3' }) });

      const loaded = cfg.load();
      assert.equal(loaded.vision.mode, 'external');
      assert.equal(loaded.vision.model, 'gpt-4o-mini');
      assert.equal(loaded.thinking.protocol, 'gemini-native');
      assert.equal(loaded.evolution.model, 'deepseek-coder');
      assert.equal(loaded.memory.llm.model, 'qwen-plus');
      assert.equal(loaded.memory.embedding.model, 'BAAI/bge-m3');

      const exp = exportCapabilityConfig(cfg, 'thinking');
      assert.equal(exp.apiKey, '');
      assert.equal(exp.hasApiKey, true);
      assert.ok(exp.maskedKey.includes('****'));

      // 仅重置 vision，不影响 thinking / evolution / memory
      resetCapabilityConfig(cfg, 'vision');
      const afterReset = cfg.load();
      assert.equal(afterReset.vision.mode, 'agy-cli');
      assert.equal(afterReset.thinking.model, 'gemini-2.5-pro');
      assert.equal(afterReset.evolution.model, 'deepseek-coder');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('adapters: 多协议(OpenAI/Gemini原生/Anthropic)与思考标签剥离', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-adp-'));
    try {
      const cfg = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const ledger = createBudgetLedger(cfg);
      const calls = [];
      const mockFetch = async (url, init) => {
        const u = String(url);
        calls.push({ url: u, headers: init?.headers || {}, body: init?.body ? JSON.parse(init.body) : null });
        if (u.includes('openai-think.example')) {
          return Response.json({ choices: [{ message: { content: '<think>推理草稿</think>最终结论', reasoning_content: '外层思考' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
        }
        if (u.includes('generativelanguage.googleapis.com')) {
          return Response.json({ candidates: [{ content: { parts: [{ thought: true, text: 'Gemini思考' }, { text: 'Gemini正文' }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 } });
        }
        if (u.includes('api.anthropic.com')) {
          return Response.json({ content: [{ type: 'thinking', thinking: 'Claude思考' }, { type: 'text', text: 'Claude正文' }], usage: { input_tokens: 9, output_tokens: 6 } });
        }
        throw new Error(`unexpected: ${u}`);
      };
      const llm = createLlmEngine(cfg, trace, ledger, { fetchImpl: mockFetch });

      importCapabilityConfig(cfg, { role: 'thinking', payload: { baseURL: 'https://openai-think.example/v1', apiKey: 'sk-1', model: 'r1' } });
      const r1 = await llm.chat({ channel: 'direct', role: 'thinking', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r1.text, '最终结论');
      assert.ok(r1.reasoning.includes('外层思考') && r1.reasoning.includes('推理草稿'));

      importCapabilityConfig(cfg, { role: 'thinking', payload: { protocol: 'gemini-native', apiKey: 'AIza-2', model: 'gemini-2.5-flash', thinkingBudget: 512 } });
      const r2 = await llm.chat({ channel: 'direct', role: 'thinking', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r2.text, 'Gemini正文');
      assert.equal(r2.reasoning, 'Gemini思考');
      assert.equal(calls.at(-1).headers['x-goog-api-key'], 'AIza-2');

      importCapabilityConfig(cfg, { role: 'thinking', payload: { protocol: 'anthropic', apiKey: 'sk-ant-3', model: 'claude-sonnet-4-5', thinkingBudget: 1024 } });
      const r3 = await llm.chat({ channel: 'direct', role: 'thinking', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r3.text, 'Claude正文');
      assert.equal(r3.reasoning, 'Claude思考');
      assert.equal(calls.at(-1).headers['x-api-key'], 'sk-ant-3');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('vision/evolution/memory: 四大能力走独立外部 API + 记忆增量导入 + 维度防护', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-full-'));
    try {
      fs.writeFileSync(path.join(tmp, 'IDENTITY.md'), '# 我是谁\n我是小鲸。\n', 'utf8');
      const cfg = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const ledger = createBudgetLedger(cfg);
      const seenAuth = [];
      const mockFetch = async (url, init) => {
        const u = String(url);
        seenAuth.push({ url: u, auth: init?.headers?.authorization || '' });
        if (u.includes('vis-bad.example')) return new Response('upstream err', { status: 502 });
        if (u.includes('vis-fb.example/v1/chat/completions')) {
          const body = JSON.parse(init.body);
          assert.ok(Array.isArray(body.messages[0].content) && body.messages[0].content.some((c) => c.type === 'image_url'));
          return Response.json({ choices: [{ message: { content: '备用外部视觉识别成功' } }] });
        }
        if (u.includes('evo.example/v1/chat/completions')) {
          return Response.json({ choices: [{ message: { content: '<think>分析日志</think>{"summary":"外部迭代复盘成功","learnings":["已切外部迭代API"]}' } }] });
        }
        if (u.includes('memllm.example/v1/chat/completions')) {
          return Response.json({ choices: [{ message: { content: '老爹偏好深海主题与极简界面。' } }] });
        }
        if (u.includes('emb.example/v1/models')) return new Response('not found', { status: 404 });
        if (u.includes('emb.example/v1/embeddings')) {
          return Response.json({ model: 'text-emb-4d', data: [{ embedding: [0.6, 0.8, 0, 0] }] });
        }
        throw new Error(`unexpected url: ${u}`);
      };

      importCapabilityConfig(cfg, { role: 'vision', payload: { baseURL: 'https://vis-bad.example/v1', apiKey: 'sk-v1', model: 'v-bad' } });
      importCapabilityConfig(cfg, { role: 'vision_fallback', payload: { baseURL: 'https://vis-fb.example/v1', apiKey: 'sk-v2', model: 'v-good' } });
      importCapabilityConfig(cfg, { role: 'evolution', payload: { baseURL: 'https://evo.example/v1', apiKey: 'sk-evo', model: 'evo-model' } });
      importCapabilityConfig(cfg, { role: 'memory_llm', payload: { baseURL: 'https://memllm.example/v1', apiKey: 'sk-ml', model: 'mem-mini' } });
      importCapabilityConfig(cfg, { role: 'memory_embed', payload: { baseURL: 'https://emb.example/v1', apiKey: 'sk-emb', model: 'text-emb-4d' } });

      const llm = createLlmEngine(cfg, trace, ledger, { fetchImpl: mockFetch });
      const vis = createVisionEngine({ configStore: cfg, traceHub: trace, budgetLedger: ledger, fetchImpl: mockFetch });
      const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const vRes = await vis.describeImages({ dataUrls: [tinyPng] });
      assert.equal(vRes.ok, true);
      assert.equal(vRes.model, 'v-good');
      assert.ok(vRes.description.includes('备用外部视觉'));

      const mem = createMemoryEngine(cfg, { fetchImpl: mockFetch });
      const persona = createPersonaEngine(cfg);
      const skills = createSelfSkillsStore({ dataDir: tmp, traceHub: trace });
      const evo = createSelfEvolutionEngine({ appRoot: tmp, dataDir: tmp, configStore: cfg, personaEngine: persona, memoryEngine: mem, llmEngine: llm, selfSkills: skills, traceHub: trace });
      const evoRes = await evo.runCognitiveReflection({ useLlm: true });
      assert.equal(evoRes.ok, true);
      assert.equal(evoRes.summary, '外部迭代复盘成功');

      // 自由选择迭代模型：选定某个通道同时自由覆盖任意 model 名（不被通道默认 model 锁死）
      let seenFreeModel = '';
      const freeFetch = async (_u, init) => {
        seenFreeModel = JSON.parse(init.body).model;
        return Response.json({ choices: [{ message: { content: '{"summary":"自由选模生效","learnings":[]}' } }] });
      };
      const llmFree = createLlmEngine(cfg, trace, ledger, { fetchImpl: freeFetch });
      const evoFree = createSelfEvolutionEngine({ appRoot: tmp, dataDir: tmp, configStore: cfg, personaEngine: persona, memoryEngine: mem, llmEngine: llmFree, selfSkills: skills, traceHub: trace });
      cfg.save({
        llm: { providers: [{ id: 'custom-p', name: 'Custom', transport: 'openai', baseURL: 'https://free.example/v1', model: 'default-small' }], activeProviderId: 'custom-p' },
        evolution: { enabled: true, mode: 'provider', providerId: 'custom-p', model: 'deepseek-reasoner-free' },
      });
      cfg.setSecret('provider:custom-p', 'sk-free');
      const freeRes = await evoFree.runCognitiveReflection({ useLlm: true });
      assert.equal(freeRes.summary, '自由选模生效');
      assert.equal(seenFreeModel, 'deepseek-reasoner-free');

      const lifecycle = createMemoryLifecycle({ configStore: cfg, memoryEngine: mem, llmEngine: llm, traceHub: trace });
      lifecycle.ingestChatTurn({ title: '偏好', userText: '我平时喜欢深海风极简面板和蓝鲸主题的设计', replyText: '好嘞老爹我记着' });
      const conRes = await lifecycle.consolidateStaging({ useLlm: true, forceAll: true });
      assert.equal(conRes.ok, true);
      assert.ok(conRes.promoted >= 1);

      // 增量记忆导入（预览 + 去重 + 禁止误写 group）
      const dry = await importMemoriesIncremental(mem, {
        rawText: '- [2026-11-28] **海沟记录** → 马里亚纳海沟是地球最深处。\n- 老爹喜欢冷泡乌龙茶。',
        visibility: 'group',
        scopeKey: 'pet',
        dryRun: true,
      });
      assert.equal(dry.readyCount, 2);
      assert.equal(dry.preview[0].visibility, 'private');

      const imp1 = await importMemoriesIncremental(mem, { rawText: '- **海沟记录** → 马里亚纳海沟是地球最深处。', visibility: 'private', scopeKey: 'pet' });
      assert.equal(imp1.importedCount, 1);
      assert.equal(imp1.vectorsUpdated, 1);
      const imp2 = await importMemoriesIncremental(mem, { rawText: '- **海沟记录** → 马里亚纳海沟是地球最深处。', visibility: 'private', scopeKey: 'pet' });
      assert.equal(imp2.importedCount, 0);
      assert.equal(imp2.skippedDuplicates, 1);
      assert.ok(seenAuth.some((x) => x.url.includes('emb.example') && x.auth === 'Bearer sk-emb'));

      const testEmb = await testCapabilityConnection({ configStore: cfg, llmEngine: llm, visionEngine: vis, memoryEngine: mem, role: 'memory_embed' });
      assert.equal(testEmb.ok, true);
      assert.equal(testEmb.dimensions, 4);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('server: capabilities 与 memory/import HTTP 接口鉴权及端到端打通', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-srv-cap-'));
    let app;
    try {
      makeIsoStore(tmp);
      app = createXiaoJingApp({ dataDir: tmp, fetchImpl: async () => Response.json({ data: [{ id: 'm1' }] }) });
      const started = await app.listen(0);
      const base = started.url;
      const headers = { 'content-type': 'application/json', 'x-xj-token': started.token };

      const rImp = await fetch(`${base}/api/capabilities/import`, {
        method: 'POST', headers, body: JSON.stringify({ role: 'thinking', rawText: 'BASE_URL=https://t.example/v1\nAPI_KEY=sk-t\nMODEL=deepseek-reasoner' }),
      });
      assert.equal(rImp.status, 200);
      const jOv = await (await fetch(`${base}/api/capabilities/overview`, { headers })).json();
      assert.equal(jOv.slots.thinking.mode, 'external');
      assert.equal(jOv.slots.thinking.model, 'deepseek-reasoner');
      assert.equal(jOv.slots.thinking.hasKey, true);

      const rMem = await fetch(`${base}/api/memory/import`, {
        method: 'POST', headers, body: JSON.stringify({ rawText: JSON.stringify([{ title: '约定', text: '周末去看水族馆。' }]) }),
      });
      const jMem = await rMem.json();
      assert.equal(jMem.ok, true);
      assert.equal(jMem.importedCount, 1);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });


  await test('llm-429-fallback: 主通道触发429时自动跨模型家族切备选并在冷却期内零延迟直连', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-429fb-'));
    try {
      const store = makeIsoStore(tmp, { llm: { activeProviderId: 'antigravity-hydrogen-low' } });
      const trace = createTraceHub({ dataDir: tmp });
      const ledger = createBudgetLedger(store);
      const calls = [];
      const mockSpawn = (_bin, args) => {
        const mIdx = args.indexOf('--model');
        const model = mIdx >= 0 ? args[mIdx + 1] : '';
        calls.push(model);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write: () => {}, end: () => {} };
        child.kill = () => {};
        setImmediate(() => {
          if (/^gemini-4-/i.test(model)) {
            child.stderr.emit('data', Buffer.from('error: Individual quota reached. RESOURCE_EXHAUSTED (code 429)'));
            child.emit('close', 3);
          } else {
            child.stdout.emit('data', Buffer.from('备选通道正常回答'));
            child.emit('close', 0);
          }
        });
        return child;
      };
      const llm = createLlmEngine(store, trace, ledger, { spawnImpl: mockSpawn });
      const r1 = await llm.chat({ channel: 'qq', role: 'chat', system: 'sys', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r1.model, 'claude-sonnet-5-5-low');
      assert.equal(r1.text, '备选通道正常回答');
      assert.deepEqual(calls, ['gemini-4-hydrogen-low', 'claude-sonnet-5-5-low']);

      calls.length = 0;
      const r2 = await llm.chat({ channel: 'qq', role: 'chat', system: 'sys', messages: [{ role: 'user', content: 'hi2' }] });
      assert.equal(r2.model, 'claude-sonnet-5-5-low');
      assert.deepEqual(calls, ['claude-sonnet-5-5-low'], '冷却期内应直接跳过429家族');

      // 不可用模型（invalid model selection）拉黑后后续备选不再重复试探
      const badCalls = [];
      const mockInvalidSpawn = (_bin, args) => {
        const mIdx = args.indexOf('--model');
        const model = mIdx >= 0 ? args[mIdx + 1] : '';
        badCalls.push(model);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write: () => {}, end: () => {} };
        child.kill = () => {};
        setImmediate(() => {
          if (/xhigh|claude-sonnet/i.test(model)) {
            const msg = /claude-sonnet/i.test(model)
              ? `error: invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings`
              : 'Antigravity CLI 响应超时';
            child.stderr.emit('data', Buffer.from(msg));
            child.emit('close', 1);
          } else {
            child.stdout.emit('data', Buffer.from('可用档位回复'));
            child.emit('close', 0);
          }
        });
        return child;
      };
      const store2 = makeIsoStore(tmp, {
        llm: { activeProviderId: 'antigravity-hydrogen-xhigh' },
        evolution: { mode: 'provider', providerId: 'antigravity-hydrogen-xhigh', model: 'gemini-4-hydrogen-xhigh' },
      });
      const llm2 = createLlmEngine(store2, trace, ledger, { spawnImpl: mockInvalidSpawn });
      const b1 = await llm2.chat({ channel: 'autonomous', role: 'evolution', system: 'sys', messages: [{ role: 'user', content: 'evo1' }] });
      assert.equal(b1.text, '可用档位回复');
      assert.ok(badCalls.some((m) => /claude-sonnet/i.test(m)));
      badCalls.length = 0;
      await llm2.chat({ channel: 'autonomous', role: 'evolution', system: 'sys', messages: [{ role: 'user', content: 'evo2' }] });
      assert.ok(!badCalls.some((m) => /claude-sonnet/i.test(m)), '不可用模型应在拉黑期内从备选队列排除');

      // OAuth 登录过期：立刻 kill 并共享熔断，绝不跨同家族重试弹窗
      let authSpawns = 0;
      let killed = false;
      const sharedAgyAuthState = { blockedUntil: 0 };
      const mockAuthSpawn = () => {
        authSpawns += 1;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write: () => {}, end: () => {} };
        child.kill = () => { killed = true; };
        setImmediate(() => {
          child.stderr.emit('data', Buffer.from('https://accounts.google.com/o/oauth2/v2/auth?state=abc\nWaiting for authentication (timeout 60s).'));
        });
        return child;
      };
      const llmAuth = createLlmEngine(store, trace, ledger, { spawnImpl: mockAuthSpawn, sharedAgyAuthState });
      await assert.rejects(() => llmAuth.chat({ channel: 'qq', role: 'chat', system: 'sys', messages: [{ role: 'user', content: 'hi' }] }), /重新登录/);
      assert.equal(killed, true);
      assert.equal(authSpawns, 1, 'OAuth失效不得轮询其他 agy 模型');
      assert.ok(sharedAgyAuthState.blockedUntil > Date.now());
      const visAuth = createVisionEngine({ configStore: store, traceHub: trace, spawnImpl: mockAuthSpawn, sharedAgyAuthState });
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
      const visOut = await visAuth.describeImages({ dataUrls: [`data:image/png;base64,${pngBytes.toString('base64')}`] });
      assert.equal(visOut.ok, false);
      assert.equal(authSpawns, 1, '冷却期内识图也不应再启动 agy 弹窗');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('llm-network-retry: 主通道遇到瞬时 fetch failed 时同通道重试一次', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-netretry-'));
    try {
      const store = makeIsoStore(tmp, {
        llm: {
          activeProviderId: 'net-test',
          providers: [{ id: 'net-test', name: 'network test', transport: 'openai', baseURL: 'https://net-test.example/v1', model: 'test-model', apiKeyEnv: '' }],
          maxTokens: 64,
        },
      });
      store.setSecret('provider:net-test', 'test-key');
      const trace = createTraceHub({ dataDir: tmp });
      const ledger = createBudgetLedger(store);
      let calls = 0;
      const llm = createLlmEngine(store, trace, ledger, {
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) throw new TypeError('fetch failed');
          return Response.json({ choices: [{ message: { content: '恢复成功' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
        },
      });
      const result = await llm.chat({ channel: 'qq', role: 'chat', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(result.text, '恢复成功');
      assert.equal(calls, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });


  await test('stage-assets & autonomous-24h: 立绘静态资源可服务且全天时段日志文案正确', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-stage-'));
    makeIsoStore(tmp);
    const app = createXiaoJingApp({ dataDir: tmp });
    try {
      const store = app.configStore;
      store.save({ autonomous: { enabled: false, activeHoursStart: 0, activeHoursEnd: 0, intervalMinutes: 60 } });
      app.autonomousLoop.start();
      const events = app.traceHub.list({ channel: 'autonomous' });
      assert.ok(events.some((e) => String(e.summary).includes('全天 24 小时')));
      const info = await app.listen(0, '127.0.0.1');
      const htmlRes = await fetch(`${info.url}/`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('btnToggleStage') && htmlText.includes('btnImportIdleStage'));
      assert.ok(htmlText.includes('stageEmptyPlaceholder'));

      const token = app.configStore.consoleToken;
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
      const impRes = await fetch(`${info.url}/api/stage/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xj-token': token },
        body: JSON.stringify({ slot: 'idle', dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}` }),
      });
      assert.equal(impRes.status, 200);
      const impData = await impRes.json();
      assert.equal(impData.stage?.idle?.source, 'custom');
      assert.equal(impData.stage?.idle?.kind, 'image');

      const customRes = await fetch(`${info.url}/character/idle.png`);
      assert.equal(customRes.status, 200);
      assert.equal(customRes.headers.get('content-type'), 'image/png');

      const clrRes = await fetch(`${info.url}/api/stage/clear`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xj-token': token },
        body: JSON.stringify({ slot: 'all' }),
      });
      assert.equal(clrRes.status, 200);

      const cfgOffRes = await fetch(`${info.url}/api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-xj-token': token },
        body: JSON.stringify({ ui: { stageEnabled: false } }),
      });
      assert.equal(cfgOffRes.status, 200);
      const stRes = await fetch(`${info.url}/api/stage`, { headers: { 'x-xj-token': token } });
      assert.equal((await stRes.json()).stage?.enabled, false);

      const travRes = await fetch(`${info.url}/character/..%2fpackage.json`, { headers: { 'x-xj-token': token } });
      assert.equal(travRes.status, 404);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });


  await test('morning-brief: 新版早报按07:40窗读取DAILY-BROWSE发QQ，每日只发一次且不占分享额度', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-brief-'));
    try {
      const store = makeIsoStore(tmp);
      const autoDir = path.join(tmp, 'autonomous');
      fs.mkdirSync(autoDir, { recursive: true });
      store.save({
        paths: { autonomousDir: autoDir },
        qq: { enabled: true, ownerQQ: '2000' },
        autonomous: { morningBriefEnabled: true, morningBriefHour: 7, morningBriefMinute: 40, useLlmOnWake: true },
      });
      const earlyTs = Date.parse('2026-12-03T07:35:00+08:00');
      const briefTs = Date.parse('2026-12-03T07:42:00+08:00');
      fs.writeFileSync(path.join(autoDir, 'DAILY-BROWSE-2026-12-03.md'), [
        '# 今日上网记录（2026-12-03）',
        '',
        '## 看完的内容',
        '1. [科技爱好者周刊第421期](https://www.ruanyifeng.com/blog/2026/11/weekly-issue-421.html)',
        '   06:48 · 摘录：聊了最近AI工具链的一些新变化。',
        '2. [ML-KEM 后量子 TLS 论文](https://arxiv.org/abs/2404.13544v2)',
        '   07:18 · 摘录：实测后量子密钥封装握手开销。',
      ].join('\n'));

      const sentQq = [];
      const trace = createTraceHub({ dataDir: tmp });
      const loop = createAutonomousLoop({
        configStore: store,
        personaEngine: createPersonaEngine(store),
        memoryEngine: createMemoryEngine(store, trace),
        llmEngine: {
          chat: async ({ system }) => {
            assert.ok(system.includes('科技爱好者周刊第421期'));
            return { model: 'mock-brief', text: '早啊老爹，昨晚看了《科技爱好者周刊第421期》和一篇 ML-KEM 后量子论文，挺有意思的，醒了慢点聊。' };
          },
        },
        qqService: {
          sendOwnerMessage: async (text) => { sentQq.push(text); return { ok: true }; },
        },
        traceHub: trace,
      });

      const rEarly = await loop.sendMorningBriefOnce({ now: earlyTs });
      assert.equal(rEarly.ok, false);
      assert.equal(rEarly.reason, 'outside_morning_window');

      const rOk = await loop.sendMorningBriefOnce({ now: briefTs });
      assert.equal(rOk.ok, true);
      assert.equal(sentQq.length, 1);
      assert.ok(sentQq[0].includes('科技爱好者周刊第421期'));

      const rDup = await loop.sendMorningBriefOnce({ now: briefTs + 300_000 });
      assert.equal(rDup.ok, false);
      assert.equal(rDup.reason, 'already_sent_today');
      assert.equal(sentQq.length, 1);

      const seenJson = JSON.parse(fs.readFileSync(path.join(tmp, 'autonomous-bili-seen.json'), 'utf8'));
      assert.equal(seenJson.lastMorningBriefDay, '2026-12-03');
      assert.equal((seenJson.pushes || []).length, 0);

      // 验证端水游戏测评模板检测与“如何评价XX”不误触旧图识图
      const tmplEval = auditRecentStyleSlop(['《无限暖暖》很挑人。优点很多。但解谜偏浅。喜欢拍照的去玩，追求深度的别凑热闹了。']);
      assert.equal(tmplEval.passed, false);
      let accidentalVisCalls = 0;
      const qqNoFalseVis = createQqOneBotService({
        configStore: store, personaEngine: createPersonaEngine(store), memoryEngine: createMemoryEngine(store, trace), traceHub: trace,
        visionEngine: { describeImages: async () => { accidentalVisCalls += 1; return { ok: true, model: 'm', count: 1, description: 'meme' }; } },
        llmEngine: { chat: async () => ({ text: '换装拍照玩着挺好，不想肝就别碰', model: 'mock' }) },
        fetchImpl: async () => Response.json({ status: 'ok', retcode: 0, data: {} }),
      });
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedGroups: ['856688211'], groupRequireMention: true } });
      await qqNoFalseVis.handleOneBotEvent({ post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999, message: [{ type: 'image', data: { url: 'https://img.example.com/meme.png' } }] });
      await qqNoFalseVis.handleOneBotEvent({ post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999, message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 如何评价无限暖暖' } }] });
      assert.equal(accidentalVisCalls, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('onboarding-and-mcp: 新手初始化向导 + 零依赖MCP工具探测/调用 + 群聊权限隔离', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-obmcp-'));
    try {
      const wsDir = path.join(tmp, 'ws', 'core');
      const store = makeIsoStore(tmp);
      store.save({
        paths: {
          coreDir: wsDir,
          identityFile: path.join(wsDir, 'IDENTITY.md'),
          qunFile: path.join(wsDir, 'QUN.md'),
          loopFile: path.join(wsDir, 'LOOP.md'),
          autonomousDir: path.join(tmp, 'ws', 'autonomous'),
        },
      });
      const stBefore = getOnboardingStatus(store);
      assert.equal(stBefore.identityReady, false);
      const boot = bootstrapWorkspace(store, { roleName: '测试鲸', ownerTitle: '舰长' });
      assert.equal(boot.ok, true);
      assert.equal(boot.createdFiles.length, 3);
      assert.ok(fs.readFileSync(path.join(wsDir, 'IDENTITY.md'), 'utf8').includes('舰长'));
      assert.equal(getOnboardingStatus(store).identityReady, true);

      // 不覆盖已存在的自定义 IDENTITY.md
      fs.writeFileSync(path.join(wsDir, 'IDENTITY.md'), '# Custom Kept\n' + '内容'.repeat(20));
      const boot2 = bootstrapWorkspace(store, { roleName: '覆盖失败', ownerTitle: '别人' });
      assert.equal(boot2.createdFiles.length, 0);
      assert.ok(fs.readFileSync(path.join(wsDir, 'IDENTITY.md'), 'utf8').includes('Custom Kept'));

      // 零依赖 MCP HTTP 探测与对话挂接
      const mcpCalls = [];
      const mcp = createMcpClient({
        configStore: store,
        traceHub: createTraceHub({ dataDir: tmp }),
        fetchImpl: async (_u, init) => {
          const req = JSON.parse(init.body);
          mcpCalls.push(req.method);
          if (req.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05' } }), { status: 200, headers: { 'mcp-session-id': 'sess-1' } });
          if (req.method === 'notifications/initialized') return new Response('', { status: 202 });
          if (req.method === 'tools/list') return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'search_notes', description: '检索本地笔记' }] } }), { status: 200 });
          if (req.method === 'tools/call') return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `查到笔记：${req.params.arguments?.q || ''}` }] } }), { status: 200 });
          return new Response('{}', { status: 404 });
        },
      });
      store.save({ mcp: { servers: [{ id: 'notes', name: '本地笔记', transport: 'http', url: 'https://mcp.local/rpc', allowInGroup: false, enabled: true }] } });
      const probed = await mcp.testServer('notes');
      assert.equal(probed.tools[0].name, 'search_notes');

      // 群聊默认禁用 MCP
      await assert.rejects(() => mcp.callTool({ serverId: 'notes', toolName: 'search_notes', isGroup: true }), /未开启群聊放行/);

      let round = 0;
      let sawMcpPrompt = false;
      let sawMcpOutput = false;
      const persona = createPersonaEngine(store);
      const chatRes = await runChatWithProactiveSearch({
        personaEngine: persona,
        mcpClient: mcp,
        channel: 'direct',
        personaChannel: 'direct',
        messages: [{ role: 'user', content: '查下我的笔记' }],
        userText: '查下我的笔记',
        llmEngine: {
          chat: async ({ system }) => {
            round += 1;
            if (round === 1) {
              if (system.includes('[[MCP: serverId.toolName') && system.includes('search_notes')) sawMcpPrompt = true;
              return { text: '[[MCP: notes.search_notes {"q":"Rust"}]]', model: 'mock' };
            }
            if (system.includes('查到笔记：Rust')) sawMcpOutput = true;
            return { text: '笔记里写着 Rust 生命周期要点。', model: 'mock' };
          },
        },
      });
      assert.equal(sawMcpPrompt, true);
      assert.equal(sawMcpOutput, true);
      assert.ok(chatRes.result.text.includes('Rust 生命周期要点'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('github-cloud-onboarding: 无agy/8098离线不报错 + 关键词模式就绪 + 云端开箱引导与核心独立评分', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-gh-ob-'));
    let app;
    try {
      const wsDir = path.join(tmp, 'ws', 'core');
      const db = path.join(tmp, 'continuity.sqlite');
      const defNoAgy = createDefaultConfig(tmp, { hasAgy: false });
      assert.equal(defNoAgy.llm.activeProviderId, 'default-openai');
      assert.equal(defNoAgy.thinking.mode, 'inherit');
      assert.equal(defNoAgy.evolution.mode, 'inherit');
      assert.equal(defNoAgy.vision.mode, 'inherit');
      assert.equal(defNoAgy.tts.mode, 'browser');

      const store = createConfigStore({ dataDir: tmp });
      store.save({
        ...defNoAgy,
        paths: {
          homeDir: tmp, coreDir: wsDir, autonomousDir: path.join(tmp, 'ws', 'autonomous'),
          continuityDb: db, localContinuityDb: db, vaultDb: '', dshSourceContinuityDb: '',
          identityFile: path.join(wsDir, 'IDENTITY.md'), qunFile: path.join(wsDir, 'QUN.md'),
          loopFile: path.join(wsDir, 'LOOP.md'), knowledgeFile: path.join(wsDir, 'KNOWLEDGE.md'),
        },
        qq: { enabled: false },
        autonomous: { enabled: false },
      });

      const bootProbe = await probeLocalEmbeddingOnFirstBoot(store, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, timeoutMs: 200 });
      assert.equal(bootProbe.probed, true);
      assert.equal(bootProbe.bgeOnline, false);
      assert.equal(bootProbe.mode, 'keyword');
      assert.equal(store.load().memory.embedding.mode, 'keyword');

      const mem = createMemoryEngine(store, { fetchImpl: async () => { throw new Error('offline'); } });
      const bgeInfo = await mem.probeBge();
      assert.equal(bgeInfo.keywordOnly, true);
      assert.equal(bgeInfo.mode, 'keyword');
      const capTest = await testCapabilityConnection({ configStore: store, llmEngine: {}, memoryEngine: mem, role: 'memory_embed' });
      assert.equal(capTest.ok, true);
      assert.equal(capTest.keywordOnly, true);

      app = createXiaoJingApp({ dataDir: tmp, fetchImpl: async () => { throw new Error('offline'); } });
      const started = await app.listen(0, '127.0.0.1');
      const headers = { 'content-type': 'application/json', 'x-xj-token': started.token };
      const resOb = await fetch(`${started.url}/api/onboarding/quick-setup`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ roleName: '云端小鲸', ownerTitle: '朋友', provider: { presetId: 'deepseek', apiKey: 'sk-cloud-demo-123456' } }),
      });
      const jOb = await resOb.json();
      assert.equal(jOb.ok, true);
      assert.equal(jOb.onboarding.needsOnboarding, false);
      assert.equal(jOb.onboarding.modelReady, true);

      const ovBeforeMem = await (await fetch(`${started.url}/api/overview`, { headers })).json();
      assert.equal(ovBeforeMem.independence.totalCore, 4);
      assert.equal(ovBeforeMem.independence.detachedScore, 3);
      app.memoryEngine.addMemory({ title: '初遇', text: '云端小鲸首条记忆', asyncEmbed: false });
      const ov = await (await fetch(`${started.url}/api/overview`, { headers })).json();
      assert.equal(ov.independence.totalCore, 4);
      assert.equal(ov.independence.detachedScore, 4);
      assert.equal(ov.independence.items.find((i) => i.key === 'bge')?.optional, true);
      assert.equal(ov.independence.items.find((i) => i.key === 'tts')?.independent, true);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('memory-embed-rebuild-and-tts-modes: 换维度清理重建向量 + Gemini端点拼接 + 浏览器/云端TTS', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-emb-tts-'));
    let app;
    try {
      const store = makeIsoStore(tmp);
      let curDims = 2;
      let curModel = 'old-emb-2d';
      const seenUrls = [];
      const mockFetch = async (url, init) => {
        const u = String(url);
        seenUrls.push({ url: u, auth: init?.headers?.authorization || '' });
        if (u.includes('/models')) return Response.json({ data: [{ id: curModel }] });
        if (u.includes('/embeddings')) {
          const vec = curDims === 2 ? [1, 0] : [0, 1, 0, 0];
          return Response.json({ model: curModel, data: [{ embedding: vec }] });
        }
        if (u.includes('/audio/speech')) {
          const mp3Mock = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 7)]);
          return new Response(mp3Mock, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
        }
        throw new Error(`unexpected: ${u}`);
      };

      store.save({ memory: { bgeEnabled: true, embedding: { mode: 'external', enabled: true, baseURL: 'https://old.example/v1', model: 'old-emb-2d' } } });
      app = createXiaoJingApp({ dataDir: tmp, fetchImpl: mockFetch });
      const started = await app.listen(0, '127.0.0.1');
      const headers = { 'content-type': 'application/json', 'x-xj-token': started.token };

      app.memoryEngine.addMemory({ title: '测试1', text: '旧维度记忆一条', asyncEmbed: false });
      app.memoryEngine.addMemory({ title: '测试2', text: '旧维度记忆二条', asyncEmbed: false });
      await app.memoryEngine.backfillVectors(10);
      assert.equal(app.memoryEngine.stats().vectorModels[0].dimensions, 2);

      // 切换为 Gemini OpenAI 兼容 /v1beta/openai (4维)，不应出现 /v1beta/openai/v1/embeddings
      curDims = 4;
      curModel = 'text-embedding-004';
      importCapabilityConfig(app.configStore, {
        role: 'memory_embed',
        payload: { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIza-emb-test', model: 'text-embedding-004', dimensions: 4 },
      });
      const rReb = await fetch(`${started.url}/api/memory/rebuild-vectors`, {
        method: 'POST', headers, body: JSON.stringify({ forceRebuild: true, purgeMismatch: true, limit: 20 }),
      });
      const jReb = await rReb.json();
      assert.equal(jReb.result.ok, true);
      assert.equal(jReb.result.deleted, 2);
      assert.equal(jReb.result.updated, 2);
      assert.equal(jReb.stats.vectorModels.length, 1);
      assert.equal(jReb.stats.vectorModels[0].dimensions, 4);
      assert.ok(seenUrls.some((x) => x.url === 'https://generativelanguage.googleapis.com/v1beta/openai/embeddings'));

      // 测试 TTS 浏览器模式 & 云端 /v1/audio/speech 模式
      app.configStore.save({ tts: { enabled: true, mode: 'browser' } });
      const ttsClient = createTtsClient(app.configStore, { fetchImpl: mockFetch });
      const bRes = await ttsClient.synthesize('浏览器原生朗读测试。');
      assert.equal(bRes.clientSide, true);
      assert.equal(bRes.mode, 'browser');

      app.configStore.save({ tts: { enabled: true, mode: 'openai-speech', baseUrl: 'https://tts.example/v1', model: 'tts-1', voice: 'alloy' } });
      app.configStore.setSecret('tts:apiKey', 'sk-tts-cloud');
      const spRes = await (await fetch(`${started.url}/api/tts/speak`, {
        method: 'POST', headers, body: JSON.stringify({ text: '云端语音测试。' }),
      })).json();
      assert.equal(spRes.ok, true);
      assert.equal(spRes.mode, 'openai-speech');
      assert.ok(spRes.audioUrl.startsWith('/api/tts/audio/'));
      const audioHttp = await fetch(`${started.url}${spRes.audioUrl}?token=${encodeURIComponent(started.token)}`);
      assert.equal(audioHttp.status, 200);
      assert.equal(audioHttp.headers.get('content-type'), 'audio/mpeg');
      assert.ok(seenUrls.some((x) => x.url === 'https://tts.example/v1/audio/speech' && x.auth === 'Bearer sk-tts-cloud'));
    } finally {
      if (app) await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
