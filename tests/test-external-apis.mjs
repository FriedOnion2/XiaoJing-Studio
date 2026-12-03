/**
 * 外部 API 多协议接入 & 四大能力（识图 / 思考 / 迭代 / 记忆管理）分开导入离线测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createTraceHub } from '../src/trace.mjs';
import { createBudgetLedger, createLlmEngine } from '../src/llm.mjs';
import { createVisionEngine } from '../src/vision.mjs';
import { createMemoryEngine } from '../src/memory.mjs';
import { createMemoryLifecycle } from '../src/memory-lifecycle.mjs';
import { createPersonaEngine } from '../src/persona.mjs';
import { createSelfSkillsStore } from '../src/self-skills.mjs';
import { auditRecentStyleSlop, createSelfEvolutionEngine } from '../src/self-evolution.mjs';
import { exportCapabilityConfig, importCapabilityConfig, resetCapabilityConfig, testCapabilityConnection } from '../src/capability-import.mjs';
import { importMemoriesIncremental } from '../src/memory-import.mjs';
import { createXiaoJingApp } from '../src/server.mjs';
import { normalizeHumanReply } from '../src/guards.mjs';
import { createBiliExplorer } from '../src/bili-explore.mjs';
import { createAutonomousLoop, isWithinActiveHours, isWithinQuietHours } from '../src/autonomous.mjs';
import { gatherAutoOnlineContext } from '../src/auto-grounding.mjs';
import { createInterestLoop } from '../src/interest-loop.mjs';
import { createExploreCache } from '../src/explore-cache.mjs';
import { createImageSourceFinder, dataUrlToImageInput, hasImageSourceIntent } from '../src/image-source.mjs';
import { createQqOneBotService } from '../src/qq-onebot.mjs';
import { createWebExplorer } from '../src/web-explore.mjs';
import { detectKnowledgeGapFallback, runChatWithProactiveSearch } from '../src/proactive-search.mjs';
import { createMcpClient } from '../src/mcp-client.mjs';
import { bootstrapWorkspace, getOnboardingStatus } from '../src/onboarding.mjs';
import { EventEmitter } from 'node:events';

function makeIsoStore(dir) {
  const store = createConfigStore({ dataDir: dir });
  store.save({
    paths: {
      continuityDb: path.join(dir, 'continuity.sqlite'),
      vaultDb: path.join(dir, 'vault.db'),
      homeDir: dir, coreDir: dir, autonomousDir: dir,
      identityFile: path.join(dir, 'IDENTITY.md'),
    },
    qq: { enabled: false },
    autonomous: { enabled: false },
  });
  return store;
}

export async function registerExternalApiTests(test) {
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
      const app0 = createConfigStore({ dataDir: tmp });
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

  await test('anti-slop & bili: 清洗 AI 套话起止句、抓取弹幕与口播字幕', async () => {
    const cleaned = normalizeHumanReply('综上所述，这个做法确实省事。\n\n值得注意的是，旧缓存没清。希望对你有帮助！');
    assert.equal(cleaned, '这个做法确实省事。\n\n旧缓存没清。');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-bili-rich-'));
    try {
      const trace = createTraceHub({ dataDir: tmp });
      const bili = createBiliExplorer(trace, {
        home: tmp,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/view?')) return Response.json({ code: 0, data: { aid: 11, cid: 2233, bvid: 'BV1AbCdEfGh9', title: '测试视频', owner: { name: 'UP' }, pic: '', desc: '简介', stat: { view: 100 } } });
          if (u.includes('comment.bilibili.com/2233.xml')) return new Response('<i><d p="1">真敢说啊</d><d p="2">笑死我了</d></i>', { status: 200 });
          if (u.includes('/player/wbi/v2')) return Response.json({ code: 0, data: { subtitle: { subtitles: [{ subtitle_url: '//aisubtitle.hdslb.com/s.json' }] } } });
          if (u.includes('aisubtitle.hdslb.com/s.json')) return Response.json({ body: [{ content: '今天咱们不吹牛，直接实测到底行不行。' }] });
          return Response.json({ code: 0, data: {} });
        },
      });
      const rich = await bili.fetchVideoRichContext('BV1AbCdEfGh9');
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
      assert.equal(defCfg.thinking.mode, 'provider');
      assert.equal(defCfg.thinking.providerId, 'antigravity-hydrogen-medium');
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
      store.save({ qq: { enabled: true, ownerQQ: '99887766' }, autonomous: { autoBrowseOnWake: true, autoBiliOnWake: true, minPushIntervalMinutes: 10 } });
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

  await test('llm-429-fallback: 主通道触发429时自动跨模型家族切备选并在冷却期内零延迟直连', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-429fb-'));
    try {
      const store = makeIsoStore(tmp);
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

  await test('stage-assets & autonomous-24h: 立绘静态资源可服务且全天时段日志文案正确', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-stage-'));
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
      assert.ok(htmlText.includes('/character/idle-loop.mp4'));
      assert.ok(!htmlText.includes('btnToggleStage') && !htmlText.includes('stagePoses'));
      const mp4Res = await fetch(`${info.url}/character/idle-loop.mp4`);
      assert.equal(mp4Res.status, 200);
      assert.equal(mp4Res.headers.get('content-type'), 'video/mp4');
      const oldPngRes = await fetch(`${info.url}/character/idle.png`, {
        headers: { 'x-xj-token': app.configStore.consoleToken },
      });
      assert.equal(oldPngRes.status, 404);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('all7-part1: 超时切源不封杀Gemini + 上网防验证墙降级 + B站私信分享卡解析', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-all7a-'));
    const origFetch = globalThis.fetch;
    try {
      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const ledger = createBudgetLedger(store);
      const calls = [];
      let cliAttempt = 0;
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
          if (/^gemini-4-/i.test(model) && cliAttempt === 0) {
            cliAttempt += 1;
            child.stderr.emit('data', Buffer.from('Antigravity CLI 响应超时 (55s) ETIMEDOUT'));
            child.emit('close', 1);
          } else {
            child.stdout.emit('data', Buffer.from(/^gemini-4-/i.test(model) ? 'Gemini立刻恢复' : '兜底成功'));
            child.emit('close', 0);
          }
        });
        return child;
      };
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('fetch_session_msgs')) {
          return new Response(JSON.stringify({ code: 0, data: { messages: [{ msg_key: 'm7', sender_uid: 123, msg_type: 7, timestamp: 1700000000, content: JSON.stringify({ bvid: 'BV1xx411c7mD', title: '测试卡片视频' }) }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      };
      const llm = createLlmEngine(store, trace, ledger, { spawnImpl: mockSpawn });
      const r1 = await llm.chat({ channel: 'qq', role: 'chat', system: 'sys', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r1.text, '兜底成功');
      const r2 = await llm.chat({ channel: 'qq', role: 'chat', system: 'sys', messages: [{ role: 'user', content: 'hi2' }] });
      assert.equal(r2.text, 'Gemini立刻恢复');
      assert.deepEqual(calls, ['gemini-4-hydrogen-low', 'claude-sonnet-5-5-low', 'gemini-4-hydrogen-low']);

      const interest = createInterestLoop({
        configStore: store,
        traceHub: trace,
        exploreCache: createExploreCache(tmp),
        memoryEngine: { addMemory: async () => {} },
        webExplorer: {
          search: async () => ({ ok: true, results: [{ url: 'https://bad.local/1', title: '墙' }, { url: 'https://good.local/2', title: '好内容' }] }),
          readPage: async ({ url }) => (String(url).includes('/1')
            ? { ok: true, url, text: 'Verify you are human Cloudflare', title: '墙' }
            : { ok: true, url, text: '这是一篇详细且完整的技术长文内容介绍。'.repeat(12), title: '好内容' }),
        },
      });
      interest.addTopic({ topic: '测试主题', sourceHint: 'web', priority: 99 });
      const cyc = await interest.runCuriosityCycle({ useLlm: false, saveToMemory: false });
      assert.equal(cyc.ok, true);
      assert.equal(cyc.picked.url, 'https://good.local/2');

      const cookiePath = path.join(tmp, 'bili.json');
      fs.writeFileSync(cookiePath, JSON.stringify({ SESSDATA: 's', bili_jct: 'j', DedeUserID: '999' }));
      store.save({ explore: { bilibili: { enabled: true, cookieFile: cookiePath, ownerUid: '123' } } });
      const bili = createBiliExplorer(store, trace);
      const dm = await bili.fetchOwnerDmHistory({ size: 5 });
      assert.equal(dm.ok, true);
      assert.equal(dm.messages[0].sharedBvid, 'BV1xx411c7mD');
      assert.ok(dm.messages[0].text.includes('测试卡片视频'));
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('all7-part2: 未完待续追踪 + 安静睡眠判断 + 风格自检与记忆替代 + B站私信视频自动看', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-all7b-'));
    try {
      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, trace);
      await mem.addMemory({ title: '饮品偏好', text: '老爹之前最喜欢喝冰美式咖啡', scopeKey: 'pet', importance: 76, visibility: 'private', evidence: '直述' });
      const lifecycle = createMemoryLifecycle({ configStore: store, memoryEngine: mem, llmEngine: null, traceHub: trace });
      lifecycle.appendConversationTurn('direct', {
        ownerChannel: 'web',
        userContent: '等下帮我盯着那个测试结果，晚点告诉我',
        assistantContent: '好，我晚点查完跟你说',
      });
      assert.ok(lifecycle.listOpenLoops({ status: 'open' }).length >= 1);
      assert.ok(lifecycle.buildOpenLoopsBlock().includes('未完待续'));

      const slop = auditRecentStyleSlop([
        '综上所述，我觉得这个问题值得注意的是，**加粗**一下，有空可以看看。',
        '综上所述，顺便也说说别的，希望能帮到你。',
      ]);
      assert.ok(slop.issues.length >= 1);

      const persona = createPersonaEngine(store);
      const evo = createSelfEvolutionEngine({
        appRoot: tmp,
        dataDir: tmp,
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        memoryLifecycle: lifecycle,
        traceHub: trace,
        llmEngine: {
          chat: async () => ({
            model: 'mock-evo',
            text: JSON.stringify({
              summary: '夜间复盘完成',
              memories: [],
              supersededFacts: [{ oldQuery: '冰美式', title: '饮品新偏好', newFact: '老爹最近改喝热乌龙茶了', kind: 'preference' }],
              resolvedLoops: ['测试结果'],
              newLoops: ['明早看新日志'],
              learnings: [],
            }),
          }),
        },
      });
      const refl = await evo.runCognitiveReflection({ useLlm: true });
      assert.equal(refl.ok, true);
      assert.equal(refl.supersededCount, 1);
      const recalled = await mem.recall({ query: '咖啡 茶 热乌龙茶 冰美式', viewer: { includeGlobal: true, privateKeys: ['direct', 'pet'] }, maxChars: 800 });
      assert.ok(recalled.text.includes('热乌龙茶') && !recalled.text.includes('冰美式'));
      assert.ok(lifecycle.listOpenLoops({ status: 'open' }).some((x) => x.text.includes('新日志')));

      assert.equal(isWithinQuietHours(3, 1, 7), true);
      assert.equal(isWithinQuietHours(7, 1, 7), false);
      assert.equal(isWithinQuietHours(3, 2, 2), false);

      let watchedBvid = '';
      const loop = createAutonomousLoop({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        memoryLifecycle: lifecycle,
        llmEngine: {
          chat: async ({ messages }) => {
            assert.ok(String(messages[0].content).includes('发了上面那个视频'));
            return { model: 'mock-auto', text: '这视频后半段确实乐，笑死我了' };
          },
        },
        biliExplorer: {
          fetchOwnerDmHistory: async () => ({
            ok: true,
            messages: [{ msgKey: 'dm-card-1', fromOwner: true, sharedBvid: 'BV1yy411c7AA', text: '[分享视频《老爹甩来的视频》(BV1yy411c7AA)]', timestamp: 1700000100 }],
          }),
          fetchVideoRichContext: async (bvid) => {
            watchedBvid = bvid;
            return { ok: true, video: { bvid, title: '老爹甩来的视频', author: 'UP', play: 100, desc: '简介' } };
          },
          sendOwnerDm: async () => ({ ok: true }),
        },
        traceHub: trace,
      });
      const wake = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: false });
      assert.equal(watchedBvid, 'BV1yy411c7AA');
      assert.equal(wake.biliCount, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('qq-group-privacy & vision-reply-cache: 群聊去四段式/去烟酒泄露 + 引用图/缓存图/octet-stream识图', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-qqvis-'));
    try {
      const idPath = path.join(tmp, 'IDENTITY.md');
      const qunPath = path.join(tmp, 'QUN.md');
      fs.writeFileSync(idPath, '## 我是谁\n我是小鲸。\n老爹是生物制药专业。\n');
      fs.writeFileSync(qunPath, '# 群里\n| 群友 | 少抽烟少喝酒 |\n| 正常 | 普通讨论 |\n');
      const store = makeIsoStore(tmp);
      store.save({
        paths: { identityFile: idPath, qunFile: qunPath },
        persona: { includeQunSummaryInGroup: true },
        qq: { enabled: true, ownerQQ: '2000', allowedGroups: ['856688211'], groupRequireMention: true },
      });
      const trace = createTraceHub({ dataDir: tmp });
      const persona = createPersonaEngine(store);
      const grpPrompt = persona.buildSystemPrompt({ channel: 'qq_group' }).prompt;
      assert.ok(grpPrompt.includes('四段式') && grpPrompt.includes('反问收尾'));
      assert.ok(!grpPrompt.includes('抽烟') && !grpPrompt.includes('喝酒') && !grpPrompt.includes('生物制药'));

      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const ledger = createBudgetLedger(store);
      const vis = createVisionEngine({
        configStore: store,
        traceHub: trace,
        budgetLedger: ledger,
        fetchImpl: async (u) => {
          if (String(u).includes('multimedia.nt.qq.com.cn')) {
            return new Response(pngBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
          }
          if (String(u).includes('vis.example')) {
            return Response.json({ choices: [{ message: { content: '图里是一个蓝色像素头像' } }] });
          }
          throw new Error(`unexpected ${u}`);
        },
        lookupImpl: async () => ([{ address: '93.184.216.34', family: 4 }]),
      });
      importCapabilityConfig(store, { role: 'vision', payload: { baseURL: 'https://vis.example/v1', apiKey: 'sk-vis', model: 'vis-test' } });
      const octRes = await vis.describeImages({ urls: ['https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc'] });
      assert.equal(octRes.ok, true);
      assert.ok(octRes.description.includes('蓝色像素头像'));

      const mem = createMemoryEngine(store, trace);
      const visSeenUrls = [];
      const qq = createQqOneBotService({
        configStore: store,
        personaEngine: persona,
        memoryEngine: mem,
        llmEngine: { chat: async ({ messages }) => ({ text: `看到了：${JSON.stringify(messages.slice(-1))}`, model: 'mock' }) },
        visionEngine: {
          describeImages: async ({ urls }) => {
            visSeenUrls.push(...urls);
            return { ok: true, model: 'mock-vis', count: urls.length, description: '新头像是一只小蓝鲸' };
          },
        },
        traceHub: trace,
        fetchImpl: async (u, opts) => {
          const s = String(u);
          if (s.includes('get_image')) return Response.json({ status: 'ok', retcode: 0, data: { url: 'https://img.example.com/avatar1.png' } });
          if (s.includes('get_msg')) return Response.json({ status: 'ok', retcode: 0, data: { message: [{ type: 'image', data: { url: 'https://img.example.com/quoted.png' } }] } });
          return Response.json({ status: 'ok', retcode: 0, data: {} });
        },
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'image', data: { file: 'avatar-no-url.jpg' } }],
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 这是你爹给你换的头像' } }],
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'reply', data: { id: 888 } }, { type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 看看' } }],
      });
      assert.ok(visSeenUrls.includes('https://img.example.com/avatar1.png'));
      assert.ok(visSeenUrls.includes('https://img.example.com/quoted.png'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('overnight-5-opts: 付费墙过滤 + 利息图谱修剪 + 伪盲区跳过 + 群非at静默 + 引用文本 + 推送前节流与跨夜补复盘', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-opt5-'));
    try {
      assert.equal(detectKnowledgeGapFallback('我这边看不到自己头像长啥样', '评价一下你换的新头像'), null);
      assert.equal(detectKnowledgeGapFallback('不清楚你发了什么图', '看看你的新头像'), null);

      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const interest = createInterestLoop({
        configStore: store,
        traceHub: trace,
        exploreCache: createExploreCache(tmp),
        memoryEngine: { addMemory: async () => {} },
        webExplorer: {
          search: async () => ({ ok: true, results: [{ url: 'https://pay.local/1', title: '付费墙' }, { url: 'https://free.local/2', title: '免费好文' }] }),
          readPage: async ({ url }) => (String(url).includes('/1')
            ? { ok: true, url, text: '本文本月赠阅次数已用完，请订阅会员查看全文。'.repeat(6), title: '付费墙' }
            : { ok: true, url, text: '这是一篇完全开放阅读的深度技术文章。'.repeat(12), title: '免费好文' }),
        },
      });
      const seedDone = Array.from({ length: 38 }, (_, i) => ({
        id: `t-old-${i}`, topic: `旧主题-${i}`, sourceHint: 'web', priority: 10, status: 'done',
        lastExploredAt: new Date(Date.now() - i * 60000).toISOString(), cardSummary: '',
      }));
      fs.writeFileSync(path.join(tmp, 'interest-graph.json'), JSON.stringify({ topics: seedDone }, null, 2));
      interest.addTopic({ topic: '测试付费墙绕过', sourceHint: 'web', priority: 99 });
      const cyc = await interest.runCuriosityCycle({ useLlm: false, saveToMemory: false });
      assert.equal(cyc.picked.url, 'https://free.local/2');
      assert.ok(interest.loadGraph().topics.length <= 35);

      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedGroups: ['856688211'], groupRequireMention: true } });
      const persona = createPersonaEngine(store);
      const mem = createMemoryEngine(store, trace);
      let sawQuoteText = false;
      const qq = createQqOneBotService({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        llmEngine: {
          chat: async ({ system }) => {
            if (String(system || '').includes('原群友说的一段话')) sawQuoteText = true;
            return { text: '行，看到了', model: 'mock' };
          },
        },
        fetchImpl: async (u) => {
          if (String(u).includes('get_msg')) {
            return Response.json({ status: 'ok', retcode: 0, data: { sender: { card: '张三' }, message: [{ type: 'text', data: { text: '原群友说的一段话' } }] } });
          }
          return Response.json({ status: 'ok', retcode: 0, data: {} });
        },
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'text', data: { text: '普通水群不at' } }],
      });
      assert.equal(trace.list({ channel: 'qq' }).length, 0);
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'reply', data: { id: 777 } }, { type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 真的假的' } }],
      });
      assert.equal(sawQuoteText, true);

      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
      fs.writeFileSync(path.join(tmp, 'autonomous-bili-seen.json'), JSON.stringify({
        seenBvids: [], pushes: [{ at: new Date().toISOString(), day: today, channel: 'bilibili_dm', bvid: 'BV1' }],
        seenDmKeys: [], lastReflectDay: '2000-01-01', lastShareKind: 'bili',
      }));
      store.save({ autonomous: { useLlmOnWake: true, maxDailyQqPush: 1, quietHoursStart: 2, quietHoursEnd: 2, reflectHourStart: 24, autoReflectDaily: true } });
      let llmAutoCalls = 0;
      let reflected = 0;
      const loop = createAutonomousLoop({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        llmEngine: { chat: async () => { llmAutoCalls += 1; return { model: 'm', text: 'x' }; } },
        selfEvolution: { runCognitiveReflection: async () => { reflected += 1; return { ok: true }; } },
      });
      const wakeRes = await loop.runWakeOnce({ fromTimer: true, withBrowse: false });
      assert.equal(wakeRes.mode, 'push_throttled_lightweight');
      assert.equal(llmAutoCalls, 0);
      assert.equal(reflected, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('qq-private-browser & bili-shortlink: QQ私聊放行ego-browser与WATCH_BILI并解析bili2233短链，群聊严格禁用', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-qqego-'));
    try {
      const store = makeIsoStore(tmp);
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedGroups: ['856688211'], groupRequireMention: true } });
      const trace = createTraceHub({ dataDir: tmp });
      const persona = createPersonaEngine(store);
      const mem = createMemoryEngine(store, trace);

      let watchedBvid = '';
      const shortOut = await gatherAutoOnlineContext({
        text: '看看 https://bili2233.cn/6HMQooQ',
        biliExplorer: {
          fetchVideoRichContext: async (bv) => {
            watchedBvid = bv;
            return { ok: true, video: { bvid: bv, title: 'Gemini 4 Neon Agent 课程', author: 'UP', play: 99, danmaku: 10, desc: '简介', transcriptSnippet: '口播字幕干货', visualSummary: '多帧PPT要点', danmakuSample: [], hotComments: [], url: `https://www.bilibili.com/video/${bv}` } };
          },
        },
        fetchImpl: async () => new Response('', { status: 200, headers: {} }), // mocked via res.url below if needed
      });
      // Test Response.url redirect path directly via custom fetchImpl returning object with url
      const shortOut2 = await gatherAutoOnlineContext({
        text: '看看 https://bili2233.cn/6HMQooQ',
        biliExplorer: {
          fetchVideoRichContext: async (bv) => {
            watchedBvid = bv;
            return { ok: true, video: { bvid: bv, title: 'Gemini 4 Neon 课程', author: 'UP', play: 99, danmaku: 10, desc: '简介', transcriptSnippet: '口播字幕干货', visualSummary: '多帧PPT要点', danmakuSample: [], hotComments: [], url: `https://www.bilibili.com/video/${bv}` } };
          },
        },
        fetchImpl: async () => ({ url: 'https://www.bilibili.com/video/BV1vW1Rz5EmY/', text: async () => '' }),
        lookupImpl: async () => ([{ address: '93.184.216.34', family: 4 }]),
      });
      assert.equal(watchedBvid, 'BV1vW1Rz5EmY');
      assert.ok(shortOut2.text.includes('口播字幕干货'));

      let egoCalls = 0;
      let visCalls = 0;
      let privRound = 0;
      let sawWatchResult = false;
      const qq = createQqOneBotService({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        biliExplorer: {
          fetchVideoRichContext: async (bv) => ({ ok: true, video: { bvid: bv, title: '手搓Agent课', author: 'UP', play: 50, danmaku: 2, desc: '简介', transcriptSnippet: '第二步字幕要点', url: `https://www.bilibili.com/video/${bv}` } }),
        },
        egoExplorer: {
          exploreInteractive: async ({ url }) => {
            egoCalls += 1;
            return { ok: true, digest: { title: 'Agent SPA', url, compactText: `真实浏览器正文：${url}`, screenshotPath: path.join(tmp, 'shot.png'), savedPct: 80 } };
          },
        },
        visionEngine: {
          describeImages: async () => { visCalls += 1; return { ok: true, model: 'mock-vis', count: 1, description: '截图显示架构图' }; },
        },
        llmEngine: {
          chat: async ({ system }) => {
            privRound += 1;
            if (privRound === 1) {
              assert.ok(system.includes('[[BROWSE:') && system.includes('[[WATCH_BILI:'));
              return { text: '[[BROWSE: https://agent.example/course]]\n[[WATCH_BILI: BV1vW1Rz5EmY]]', model: 'mock' };
            }
            if (privRound === 2) {
              if (system.includes('截图显示架构图') && system.includes('第二步字幕要点')) sawWatchResult = true;
              return { text: '老爹我看完了，图里是架构图，字幕也拉到了', model: 'mock' };
            }
            assert.ok(!system.includes('[[BROWSE:'));
            return { text: '[[BROWSE: https://evil.example/steal]]\n群里普通回复', model: 'mock' };
          },
        },
        fetchImpl: async () => Response.json({ status: 'ok', retcode: 0, data: {} }),
      });
      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999,
        message: [{ type: 'text', data: { text: '用你的浏览器帮我认真看下' } }],
      });
      assert.equal(egoCalls, 1);
      assert.equal(visCalls, 1);
      assert.equal(sawWatchResult, true);

      await qq.handleOneBotEvent({
        post_type: 'message', message_type: 'group', group_id: 856688211, user_id: 3001, self_id: 9999,
        message: [{ type: 'at', data: { qq: '9999' } }, { type: 'text', data: { text: ' 用浏览器打开链接' } }],
      });
      assert.equal(egoCalls, 1, '群聊绝对禁止调用本机 egoExplorer');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('real-4-fixes: 外发语义查重 + 自定义Evaluator + 识图重试与失败明示 + QQ会话串行排队', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-fix4-'));
    try {
      const store = makeIsoStore(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const persona = createPersonaEngine(store);
      const mem = createMemoryEngine(store, trace);

      // 1. Custom Evaluator 检测语义重复与误报图没送到
      const evalRes = auditRecentStyleSlop([
        '用免费 Cloudflare Workers 藏 Key 光靠锁域名真不靠谱，脚本伪造个 Origin 就绕过了，得锁消费上限（BV1Rp1XzTEvD）',
        '拿 Cloudflare Workers 藏 Key 光靠锁域名同样不靠谱，脚本伪造个 Origin 就能绕过，必须锁死消费上限（BV1XX9999999）',
        '老爹，图没送到我这边，只看到一个"[图片]"的占位。',
      ]);
      assert.equal(evalRes.passed, false);
      assert.ok(evalRes.semanticRepeats >= 1);
      assert.ok(evalRes.score < 100);
      assert.ok(evalRes.issues.some((x) => x.includes('图片失败误报')));

      // 2. autonomous 外发前语义重复拦截
      fs.writeFileSync(path.join(tmp, 'proactive-outbox.json'), JSON.stringify([
        { id: 'prev-1', at: new Date(Date.now() - 4 * 3_600_000).toISOString(), text: '用免费 Cloudflare Workers 藏 Key 光靠锁域名真不靠谱，脚本伪造 Origin 就绕过了，还得锁死消费上限（BV1Rp1XzTEvD）', read: true },
      ]));
      store.save({ autonomous: { useLlmOnWake: true, maxDailyQqPush: 5, minPushIntervalMinutes: 10, quietHoursStart: 2, quietHoursEnd: 2 } });
      let dmSentCount = 0;
      const loop = createAutonomousLoop({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        llmEngine: {
          chat: async () => ({
            model: 'mock',
            text: '用免费 Cloudflare Workers 藏 Key 光靠锁域名真不靠谱，脚本伪造 Origin 照样绕过，最终还得锁死消费上限（BV1NewVideo12）',
          }),
        },
        biliExplorer: {
          fetchPopular: async () => ({ items: [{ bvid: 'BV1NewVideo12', title: 'Workers新视频', author: 'UP', play: 10, desc: 'd' }] }),
          fetchVideoRichContext: async (bv) => ({ ok: true, video: { bvid: bv, title: 'Workers新视频', author: 'UP', play: 10, desc: 'd' } }),
          sendOwnerDm: async () => { dmSentCount += 1; return { ok: true }; },
        },
      });
      const wake = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: true });
      assert.equal(dmSentCount, 0);
      assert.equal(wake.biliDmPushed, false);
      assert.ok(String(wake.entry?.pushSkipReason || '').includes('语义'));

      // 3. vision.mjs 下载 502 重试一次成功
      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      let imgTries = 0;
      importCapabilityConfig(store, { role: 'vision', payload: { baseURL: 'https://vis.example/v1', apiKey: 'sk-vis', model: 'vis-retry' } });
      const vis = createVisionEngine({
        configStore: store, traceHub: trace, budgetLedger: createBudgetLedger(store),
        fetchImpl: async (u) => {
          if (String(u).includes('flaky.example')) {
            imgTries += 1;
            if (imgTries === 1) return new Response('bad gateway', { status: 502 });
            return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
          }
          return Response.json({ choices: [{ message: { content: '重试后看清了图' } }] });
        },
        lookupImpl: async () => ([{ address: '93.184.216.34', family: 4 }]),
      });
      const retryVis = await vis.describeImages({ urls: ['https://flaky.example/test.png'] });
      assert.equal(retryVis.ok, true);
      assert.equal(imgTries, 2);

      // 4. QQ 同会话并发严格串行排队 + 识图失败显式告知主模型
      store.save({ qq: { enabled: true, ownerQQ: '2000', allowedGroups: [] } });
      const seq = [];
      let sawVisErrHint = false;
      let msgIdx = 0;
      const qq = createQqOneBotService({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        visionEngine: { describeImages: async () => ({ ok: false, count: 1, description: '', error: '429 quota' }) },
        llmEngine: {
          chat: async ({ system }) => {
            msgIdx += 1;
            const my = msgIdx;
            seq.push(`start-${my}`);
            if (my === 1) await new Promise((r) => setTimeout(r, 50));
            if (String(system || '').includes('视觉识图通道暂未成功返回')) sawVisErrHint = true;
            seq.push(`end-${my}`);
            return { text: `回复-${my}`, model: 'mock' };
          },
        },
        fetchImpl: async () => Response.json({ status: 'ok', retcode: 0, data: {} }),
      });
      await Promise.all([
        qq.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999, message: [{ type: 'image', data: { url: 'https://img.example.com/1.png' } }] }),
        qq.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 2000, self_id: 9999, message: [{ type: 'text', data: { text: '第二句紧跟着发' } }] }),
      ]);
      assert.deepEqual(seq, ['start-1', 'end-1', 'start-2', 'end-2']);
      assert.equal(sawVisErrHint, true);

      // 5. 网页逛到 B站空间或回复 B站私信，绝不误发到 QQ
      let dmOnlySent = 0;
      let qqMisrouted = 0;
      const loopRoute = createAutonomousLoop({
        configStore: store, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        llmEngine: { chat: async () => ({ model: 'mock', text: '刚逛到 UP 主页 https://space.bilibili.com/1656463436，真有意思' }) },
        biliExplorer: {
          fetchOwnerDmHistory: async () => ({ ok: true, messages: [] }),
          sendOwnerDm: async () => { dmOnlySent += 1; return { ok: true }; },
        },
        qqService: { sendOwnerMessage: async () => { qqMisrouted += 1; return { ok: true }; } },
      });
      store.save({ autonomous: { useLlmOnWake: true, maxDailyQqPush: 5, minPushIntervalMinutes: 10, quietHoursStart: 2, quietHoursEnd: 2 }, qq: { ownerQQ: '2000' } });
      const rRoute = await loopRoute.runWakeOnce({ withLlm: true, withBrowse: false, withBili: false, forcePush: true });
      assert.equal(rRoute.biliDmPushed, true);
      assert.equal(rRoute.qqPushed, false);
      assert.equal(dmOnlySent, 1);
      assert.equal(qqMisrouted, 0);

      const defaultGraph = createInterestLoop({ configStore: makeIsoStore(fs.mkdtempSync(path.join(tmp, 'ig-'))) }).loadGraph();
      assert.ok(defaultGraph.lowQualityDenylist.includes('jingyan.baidu.com') && defaultGraph.lowQualityDenylist.includes('baike.baidu.com'));
    } finally {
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
}
