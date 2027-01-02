import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createEvolutionStore } from '../../src/evolution-store.mjs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../../src/config.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { createTraceHub } from '../../src/trace.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import { createMcpClient } from '../../src/mcp-client.mjs';
import { createVisionEngine } from '../../src/vision.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createInterestLoop } from '../../src/interest-loop.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createBiliExplorer } from '../../src/bili-explore.mjs';
import { createWebExplorer, safeFetchPublic } from '../../src/web-explore.mjs';
import { parseProactiveDirectives, resolveProactiveSearchLimits, runChatWithProactiveSearch } from '../../src/proactive-search.mjs';
import { callAnthropicChat, callGeminiChat, callOpenAiChat, readSseFrames } from '../../src/api-adapters.mjs';
import { createTtsClient } from '../../src/tts.mjs';
import { readResponseBytesLimited } from '../../src/http-utils.mjs';
import { createHumanVerifyService } from '../../src/human-verify.mjs';
import { sanitizeGroupHumanReply } from '../../src/guards.mjs';
import { buildEgoInteractiveScript } from '../../src/ego-explorer.mjs';
import { resolveRoleTarget } from '../../src/capability-router.mjs';
import { createGroupAmbientStore } from '../../src/group-ambient.mjs';
import { createStickerStore, extractStickerDirectives } from '../../src/sticker-store.mjs';
import { createReminderService, parseChineseReminder } from '../../src/reminders.mjs';
import { createEgoExplorer } from '../../src/ego-explorer.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

import { assertIsolated, createMockAgySpawn, makeTempDir, testConfig as makeIsoAuditConfig } from '../helpers/isolated-env.mjs';

export async function registerAuditFixTests(test) {
  await test('batch1: 多文件升级与回滚故障补偿、未完成操作启动恢复', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-evo-transaction-'));
    const rename = fs.renameSync;
    try {
      const configStore = makeIsoAuditConfig(tmp);
      const options = { appRoot: tmp, dataDir: tmp, configStore };
      const store = createEvolutionStore(options);
      const files = ['src/a.css', 'src/b.css'];
      const paths = files.map((f) => path.join(tmp, f));
      fs.mkdirSync(path.dirname(paths[0]));
      for (const file of paths) fs.writeFileSync(file, 'before', 'utf8');
      const prop = store.addProposal({ kind: 'code', edits: files.map((file) => ({ file, target: 'before', replacement: 'after' })) });
      const approve = async () => await store.approveProposal(prop.id, { runSandboxTests: false });
      const contents = () => paths.map((f) => fs.readFileSync(f, 'utf8'));
      async function failRename(target, fn) {
        fs.renameSync = (src, dest) => {
          if (dest === target) throw new Error('injected rename');
          return rename(src, dest);
        };
        try { await assert.rejects(async () => await fn(), /injected rename/); } finally { fs.renameSync = rename; }
      }
      const meta = path.join(tmp, 'evolution', 'proposals.json');
      for (const target of [paths[1], meta]) {
        await failRename(target, approve);
        assert.deepEqual(contents(), ['before', 'before']);
        assert.deepEqual(store.listSnapshots(), []);
        assert.equal(store.listProposals()[0].status, 'pending');
      }
      const { snapshot } = await approve();
      const rollback = () => store.rollbackSnapshot(snapshot.id);
      const backup = path.join(tmp, 'evolution', 'snapshots', snapshot.id, snapshot.files[1].backupName);
      fs.unlinkSync(backup);
      assert.throws(rollback, /备份文件缺失/);
      assert.deepEqual(contents(), ['after', 'after']);
      fs.writeFileSync(backup, 'broken', 'utf8');
      assert.throws(rollback, /摘要不匹配/);
      fs.writeFileSync(backup, 'before', 'utf8');
      for (const target of [paths[1], meta]) {
        await failRename(target, rollback);
        assert.deepEqual(contents(), ['after', 'after']);
        assert.equal(store.listSnapshots()[0].rolledBackAt, '');
        assert.equal(store.listProposals()[0].status, 'applied');
      }
      let interrupted = false;
      fs.renameSync = (src, dest) => {
        if (dest === paths[1]) interrupted = true;
        if (interrupted) throw new Error('interrupted');
        return rename(src, dest);
      };
      assert.throws(rollback, /interrupted/);
      fs.renameSync = rename;
      assert.deepEqual(contents(), ['before', 'after']);
      const reopened = createEvolutionStore(options);
      assert.deepEqual(contents(), ['after', 'after']);
      reopened.rollbackSnapshot(snapshot.id);
      assert.deepEqual(contents(), ['before', 'before']);
    } finally {
      fs.renameSync = rename;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('batch1: 三个图片读取槽跨选择保留，读取失败后释放', () => {
    const readers = [];
    const context = {
      window: {}, document: { getElementById: () => null },
      FileReader: class {
        readAsDataURL(file) {
          if (file.fail) throw new Error('reader failed');
          readers.push(this);
        }
      },
    };
    const script = fs.readFileSync(new URL('../../ui/app.js', import.meta.url), 'utf8');
    vm.runInNewContext(script.replace('  boot();', '  window.add = addImageFiles; window.images = state.pendingImages;'), context);
    const file = { type: 'image/png', size: 100 };
    const { add, images } = context.window;
    add([{ ...file, size: 4194305 }, { ...file, type: 'image/svg+xml' }, { ...file, fail: true }]);
    add([file, file]);
    add([file, file]);
    assert.equal(readers.length, 3);
    readers[0].onerror();
    readers[1].onabort();
    readers[2].result = 'data:image/png;base64,AA==';
    readers[2].onload();
    add([file, file, file]);
    assert.equal(images.length, 1);
    assert.equal(readers.length, 5);
  });

  await test('audit-fixes-part1: QQ权限/停桥撤发/非图文件拒绝/网页防登录态', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-audit1-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(cfg, trace);
      const persona = createPersonaEngine(cfg);
      const mcp = createMcpClient({ configStore: cfg, traceHub: trace, fetchImpl: async () => new Response('{}', { status: 200 }) });
      cfg.save({ mcp: { servers: [{ id: 'notes', name: '笔记', transport: 'http', url: 'https://mcp.local/rpc', allowInGroup: false, enabled: true }] } });

      // 1) ownerQQ 和 allowedPrivates 全空时私聊默认拒绝
      let llmCalled = 0;
      const qqFailClosed = createQqOneBotService({
        configStore: cfg, personaEngine: persona, memoryEngine: mem,
        llmEngine: { chat: async () => { llmCalled += 1; return { text: '不应回复' }; } },
        traceHub: trace, mcpClient: mcp,
        fetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }),
      });
      await qqFailClosed.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 999111, self_id: 1, message: [{ type: 'text', data: { text: 'hi' } }] });
      assert.equal(llmCalled, 0, '未配置白名单和ownerQQ时必须拦截私聊');

      // 2) 非主人私聊不得见到或执行默认MCP，也不得走网页登录态
      cfg.save({ qq: { ownerQQ: '10001', allowedPrivates: ['20002'] } });
      let seenMcpPrompt = false;
      let readPageAuthFlag = null;
      const sentMsgs = [];
      const qqNonOwner = createQqOneBotService({
        configStore: cfg, personaEngine: persona, memoryEngine: mem, traceHub: trace, mcpClient: mcp,
        webExplorer: {
          readPage: async (opts) => { readPageAuthFlag = opts.allowAuthenticated; return { title: 't', url: opts.url, text: 'hello', mode: 'http' }; },
          search: async () => ({ engine: 'mock', results: [] }),
        },
        llmEngine: {
          chat: async ({ system }) => {
            if (system.includes('[[MCP:')) seenMcpPrompt = true;
            return { text: '[[MCP: notes.search {}]] 收到' };
          },
        },
        fetchImpl: async (u, init) => {
          sentMsgs.push({ u, body: init?.body });
          return new Response('{"status":"ok"}', { status: 200 });
        },
      });
      await qqNonOwner.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 20002, self_id: 1, message: [{ type: 'text', data: { text: '帮我看 https://example.com/a' } }] });
      assert.equal(seenMcpPrompt, false, '非主人私聊不得注入默认MCP提示词');
      assert.equal(readPageAuthFlag, false, '非主人私聊网页阅读必须传 allowAuthenticated: false');
      assert.equal(sentMsgs.length, 1);

      // 3) stop() 取消正在生成的 QQ 回复发送
      let releaseLlm;
      const sentAfterStop = [];
      const qqStop = createQqOneBotService({
        configStore: cfg, personaEngine: persona, memoryEngine: mem, traceHub: trace,
        llmEngine: { chat: () => new Promise((r) => { releaseLlm = () => r({ text: '迟到回复' }); }) },
        fetchImpl: async (u) => { if (String(u).includes('send_private_msg')) sentAfterStop.push(u); return new Response('{"status":"ok"}', { status: 200 }); },
      });
      const inflight = qqStop.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 10001, self_id: 1, message: [{ type: 'text', data: { text: '在吗' } }] });
      for (let i = 0; i < 40 && !releaseLlm; i += 1) await new Promise((r) => setTimeout(r, 15));
      assert.ok(releaseLlm, '应当进入 QQ LLM 生成等待');
      qqStop.stop();
      releaseLlm();
      await inflight;
      assert.equal(sentAfterStop.length, 0, 'stop() 后在途生成回复绝不能再发出去');

      // 4) 本地非图片文件必须被拒绝伪装为图片
      const secretTxt = path.join(tmp, 'fake.png');
      fs.writeFileSync(secretTxt, 'NOT_AN_IMAGE_SECRET_TOKEN', 'utf8');
      const vis = createVisionEngine({ configStore: cfg, traceHub: trace });
      const visOut = await vis.describeImages({ localFiles: [secretTxt] });
      assert.equal(visOut.ok, false);
      assert.equal(visOut.reason, 'no_valid_images');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });
  await test('audit-fixes-part2: 锚点保活/复盘隔离/暂存并发/同文件多edit/配置保护/重定向SSRF', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-audit2-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      cfg.save({ qq: { ownerQQ: '10001' }, persona: { excludedHeadings: ['私密排错规则'] } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(cfg, trace);
      const idPath = path.join(tmp, 'IDENTITY.md');
      fs.writeFileSync(idPath, '# IDENTITY\n\n## 我是谁\n小鲸\n\n## 私密排错规则\n不应出现报错路径\n\n## 几个话题上我的立场\n我平时喝点酒不聊生物制药。\n', 'utf8');
      cfg.save({ paths: { identityFile: idPath } });
      const persona = createPersonaEngine(cfg);

      // 1) persona 动态注入遵守 excludedHeadings 且 qq_group 脱敏
      const pDyn = persona.buildSystemPrompt({ channel: 'qq_group', queryText: '看看报错和AI立场观点' });
      assert.ok(!pDyn.prompt.includes('不应出现报错路径'), '动态注入必须跳过 excludedHeadings');
      assert.ok(!pDyn.prompt.includes('生物制药'), '群聊动态注入必须走脱敏');

      // 2) supersede 不得误废 pinned / firstMet 记忆 + 复盘忽略非主人私聊 + interest-loop 正确写入
      const anchor = mem.addMemory({ title: '初识约定', text: '以前我总是和老爹约好旧搜索工具A', scopeKey: 'pet', importance: 99, firstMet: true, visibility: 'private' });
      const oldFact = mem.addMemory({ title: '旧工具习惯', text: '以前我总是用旧搜索工具A', scopeKey: 'pet', importance: 60, visibility: 'private' });
      fs.writeFileSync(path.join(tmp, 'short-term-memory.json'), JSON.stringify({
        conversations: {
          'qq:private:10001': { messages: [
            { role: 'user', content: '主人自己说喜欢深海鱼' },
            { role: 'user', content: '现在改用新搜索工具B' },
          ] },
          'qq:private:88888': { messages: [{ role: 'user', content: '陌生人秘密不该进老爹复盘' }] },
        },
        crossChannelDigest: [],
      }));
      const il = createInterestLoop({ configStore: cfg, traceHub: trace });
      const skills = createSelfSkillsStore({ dataDir: tmp, traceHub: trace });
      let sawStranger = false;
      let sawOwner = false;
      const evo = createSelfEvolutionEngine({
        appRoot: tmp, dataDir: tmp, configStore: cfg, personaEngine: persona, memoryEngine: mem, interestLoop: il, selfSkills: skills, traceHub: trace,
        llmEngine: {
          chat: async ({ messages }) => {
            const p = String(messages[0]?.content || '');
            if (p.includes('陌生人秘密')) sawStranger = true;
            if (p.includes('喜欢深海鱼')) sawOwner = true;
            return {
              text: JSON.stringify({
                summary: '更新事实', learnings: ['记住新工具'],
                supersededFacts: [{ oldQuery: '旧搜索工具A', title: '新工具习惯', newFact: '现在改用新搜索工具B' }],
                interestAddTopics: ['深海鲸落生态'], interestAddDenylist: ['spam.example'],
              }),
            };
          },
        },
      });
      await evo.runCognitiveReflection({ useLlm: true });
      assert.equal(sawOwner, true);
      assert.equal(sawStranger, false, '非主人 QQ 私聊绝对不能当成老爹喂给复盘');
      const itemsAfter = mem.listItems({ status: 'all' });
      assert.ok(itemsAfter.some((x) => x.id === anchor.id && x.status === 'active'), '锚点记忆绝不能随旧事实被 supersede');
      assert.ok(!itemsAfter.some((x) => x.id === oldFact.id), '旧事实应当已被替代');
      const gAfter = il.loadGraph();
      assert.ok(gAfter.topics.some((t) => t.topic === '深海鲸落生态' && t.status === 'queued' && t.id));
      assert.ok(gAfter.lowQualityDenylist.includes('spam.example'));

      // 3) 多 edit 同文件累计合入 + 提案创建阶段不跑 tests
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      const targetSrc = path.join(tmp, 'src', 'sample-mod.mjs');
      fs.writeFileSync(targetSrc, 'export const A = 1;\nexport const B = 2;\n', 'utf8');
      const prop = await evo.proposeCodeUpgrade({
        goal: '同时更新 A 和 B',
        runSandboxTests: true,
        manualEdits: [
          { file: 'src/sample-mod.mjs', target: 'export const A = 1;', replacement: 'export const A = 10;' },
          { file: 'src/sample-mod.mjs', target: 'export const B = 2;', replacement: 'export const B = 20;' },
        ],
      });
      assert.equal(prop.proposal.verification.testsExecuted, false, '创建 pending 提案时禁止提前运行动态测试');
      const applied = await evo.approveProposal(prop.proposal.id, { runSandboxTests: false });
      assert.equal(applied.ok, true);
      const mergedSrc = fs.readFileSync(targetSrc, 'utf8');
      assert.ok(mergedSrc.includes('A = 10') && mergedSrc.includes('B = 20'), '同文件多处 edits 合入绝不能互覆');

      // 4) memory-lifecycle 整合等待 LLM 期间新暂存条目不得被覆写丢失
      let resolveLcLlm;
      const lc = createMemoryLifecycle({
        configStore: cfg, memoryEngine: mem, traceHub: trace,
        llmEngine: { chat: () => new Promise((r) => { resolveLcLlm = () => r({ text: '整合摘要事实记录' }); }) },
      });
      lc.ingestChatTurn({ title: '对话1', userText: '我最喜欢喝乌龙茶而且别忘了买票', replyText: '记住了' });
      const st0 = lc.status();
      assert.ok(st0);
      fs.writeFileSync(path.join(tmp, 'memory-staging.json'), JSON.stringify({
        items: [{ id: 'stg-1', at: new Date(Date.now() - 3600000).toISOString(), title: '旧暂存', text: '旧暂存内容', visibility: 'private', platform: 'direct', scopeKey: 'direct', score: 45 }],
        lastConsolidatedAt: null,
      }));
      const consP = lc.consolidateStaging({ useLlm: true, forceAll: true });
      await new Promise((r) => setTimeout(r, 20));
      const curSt = JSON.parse(fs.readFileSync(path.join(tmp, 'memory-staging.json'), 'utf8'));
      curSt.items.push({ id: 'stg-new', at: new Date().toISOString(), title: '中途新条目', text: '新到的重要提醒', visibility: 'private', platform: 'direct', scopeKey: 'direct', score: 50 });
      fs.writeFileSync(path.join(tmp, 'memory-staging.json'), JSON.stringify(curSt));
      resolveLcLlm();
      await consP;
      const finalSt = JSON.parse(fs.readFileSync(path.join(tmp, 'memory-staging.json'), 'utf8'));
      assert.equal(finalSt.items.length, 1);
      assert.equal(finalSt.items[0].id, 'stg-new', '整合期间新写入的暂存条目必须保留');

      // 5) 损坏配置不得被默认配置直接覆写
      const brokenDir = path.join(tmp, 'broken-cfg');
      fs.mkdirSync(brokenDir, { recursive: true });
      fs.writeFileSync(path.join(brokenDir, 'config.json'), '{broken json!!!', 'utf8');
      const brokenCfg = createConfigStore({ appRoot: tmp, dataDir: brokenDir });
      brokenCfg.load();
      assert.equal(fs.readFileSync(path.join(brokenDir, 'config.json'), 'utf8'), '{broken json!!!');
      assert.throws(() => brokenCfg.save({ qq: { enabled: true } }), /解析失败/);

      // 6) MCP isError 拒错、损坏 JSON 参数拒执行、SSRF 重定向拦截
      const mcpErr = createMcpClient({
        configStore: cfg, traceHub: trace,
        fetchImpl: async (_u, init) => {
          const req = JSON.parse(init.body);
          if (req.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }), { status: 200 });
          if (req.method === 'notifications/initialized') return new Response('', { status: 202 });
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { isError: true, content: [{ type: 'text', text: 'tool crashed' }] } }), { status: 200 });
        },
      });
      cfg.save({ mcp: { servers: [{ id: 's1', transport: 'http', url: 'https://mcp.local/rpc', enabled: true }] } });
      await assert.rejects(() => mcpErr.callTool({ serverId: 's1', toolName: 'boom' }), /tool crashed/);
      assert.equal(parseProactiveDirectives('[[MCP: s1.boom {"broken": }]]').length, 0);
      await assert.rejects(() => safeFetchPublic('https://example.com/start', {
        lookupImpl: async () => [{ address: '93.184.216.34' }],
        fetchImpl: async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:3210/secret' } }),
      }), /SSRF/);

      // 跨源重定向不得转发 Cookie / Authorization 请求头
      const seenRedirectHeaders = [];
      await safeFetchPublic('https://bilibili.com/start', {
        lookupImpl: async () => [{ address: '93.184.216.34' }],
        headers: { cookie: 'SESSDATA=secret', authorization: 'Bearer tok', 'user-agent': 'ua' },
        fetchImpl: async (_u, init) => {
          seenRedirectHeaders.push(init.headers);
          if (seenRedirectHeaders.length === 1) return new Response('', { status: 302, headers: { location: 'https://other.example/next' } });
          return new Response('ok', { status: 200 });
        },
      });
      assert.equal(seenRedirectHeaders[1].cookie, undefined, '跨源重定向绝不能带上原站 Cookie');
      assert.equal(seenRedirectHeaders[1].authorization, undefined, '跨源重定向绝不能带上原站 Authorization');

      // WATCH_BILI 跨轮去重不得折叠 BV 号大小写
      const bvSeen = [];
      let bvTurn = 0;
      await runChatWithProactiveSearch({
        personaEngine: persona,
        channel: 'direct',
        personaChannel: 'direct',
        messages: [{ role: 'user', content: '看两个大小写不同的BV' }],
        userText: '看两个大小写不同的BV',
        biliExplorer: {
          fetchVideoDetail: async (bv, opts) => { bvSeen.push({ bv, auth: opts?.allowAuthenticated }); return { video: { title: 'v', author: 'a', play: 1, danmaku: 1, bvid: bv, desc: 'd', url: 'u' } }; },
        },
        llmEngine: {
          chat: async () => {
            bvTurn += 1;
            if (bvTurn === 1) return { text: '[[WATCH_BILI: BV1Aa1Bb2Cc3]]' };
            if (bvTurn === 2) return { text: '[[WATCH_BILI: BV1aa1bb2cc3]]' };
            return { text: '两个视频都看完啦' };
          },
        },
      });
      assert.deepEqual(bvSeen.map((x) => x.bv), ['BV1Aa1Bb2Cc3', 'BV1aa1bb2cc3'], '仅大小写不同的 BV 号不能在跨轮去重时误合并');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('audit-fixes-part3: 鉴权非ASCII防崩/清空不回滚/B站私信失败可重试', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-audit3-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      cfg.save({ qq: { ownerQQ: '10001' } });
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(cfg, trace);
      const persona = createPersonaEngine(cfg);

      // 1) B 站私信发送失败时不写入 seenDmKeys，下次轮询必须能重试
      let sendFail = true;
      let dmSentCount = 0;
      const autoLoop = createAutonomousLoop({
        configStore: cfg, personaEngine: persona, memoryEngine: mem, interestLoop: null, traceHub: trace,
        biliExplorer: {
          fetchOwnerDmHistory: async () => ({
            ok: true,
            messages: [{ msgKey: 'dm-retry-1', fromOwner: true, text: '帮我看一下这个', timestamp: Date.now() }],
          }),
          sendOwnerDm: async () => {
            if (sendFail) throw new Error('network temporary error');
            dmSentCount += 1;
            return { ok: true };
          },
        },
        llmEngine: { chat: async () => ({ text: '好的这就看呀', model: 'mock' }) },
      });
      const daytime = new Date(2026, 0, 1, 14, 0).getTime();
      await autoLoop.runWakeOnce({ force: true, withLlm: true, forcePush: true, withBili: false, now: daytime });
      assert.equal(dmSentCount, 0);
      sendFail = false;
      await autoLoop.runWakeOnce({ force: true, withLlm: true, forcePush: true, withBili: false, now: daytime });
      assert.equal(dmSentCount, 1, 'B站私信上次发送失败后下轮必须仍能重发');

      // 2) server 鉴权非 ASCII token 不崩 + /api/health + 清空历史不回滚 + WATCH_BILI 不同 BV 不误去重
      let releaseStream;
      const app = createXiaoJingApp({
        dataDir: tmp,
        spawnImpl: (_bin, _args) => ({ stdout: null, stderr: null, stdin: null, on: () => {}, kill: () => {} }),
        fetchImpl: async (u) => {
          if (String(u).includes('/chat/completions')) {
            await new Promise((r) => { releaseStream = r; });
            return new Response('data: {"choices":[{"delta":{"content":"迟到回答"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          throw new Error('offline');
        },
      });
      app.configStore.save({
        paths: {
          continuityDb: path.join(tmp, 'c.db'),
          dshSourceContinuityDb: path.join(tmp, 'nonexistent.db'),
          identityFile: path.join(tmp, 'id.md'),
          qunFile: path.join(tmp, 'qun.md'),
          loopFile: path.join(tmp, 'loop.md'),
          vaultDb: path.join(tmp, 'v.db'),
          coreDir: tmp,
          autonomousDir: tmp,
        },
        llm: { activeProviderId: 'default-openai' },
      });
      app.configStore.setSecret('provider:default-openai', 'sk-test-token');
      const { url, token } = await app.listen(0, '127.0.0.1');
      try {
        const health = await (await fetch(`${url}/api/health`)).json();
        assert.equal(health.app, 'xiaojing-studio');
        const badAuthRes = await fetch(`${url}/api/overview?token=${encodeURIComponent('中文密钥测试')}`);
        assert.equal(badAuthRes.status, 401);
        const badNonAsciiQuery = await fetch(`${url}/api/overview?token=${encodeURIComponent('中' + 'x'.repeat(Math.max(1, token.length - 1)))}`);
        assert.equal(badNonAsciiQuery.status, 401, 'UTF-8字节长度不匹配时也应安全返回401而非抛错崩溃');

        const chatP = fetch(`${url}/api/chat/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-xj-token': token },
          body: JSON.stringify({ text: '发送中点清空', remember: false }),
        });
        for (let i = 0; i < 40 && !releaseStream; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.ok(releaseStream, '应当进入流式上游等待');
        await fetch(`${url}/api/chat/clear`, { method: 'POST', headers: { 'x-xj-token': token } });
        releaseStream();
        await (await chatP).text();
        const histAfter = await (await fetch(`${url}/api/chat/history`, { headers: { 'x-xj-token': token } })).json();
        assert.equal(histAfter.messages.length, 0, '发送过程中点清空后，晚到回复不得重新写回旧历史');
      } finally {
        await app.close();
      }
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('ego-verify-stderr: Ego stdout/stderr 合并解析与失败回退桌面浏览器', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-ego-fix-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      const traceHub = createTraceHub({ dataDir: tmp });
      const { EventEmitter } = await import('node:events');
      const mockLookup = async () => [{ address: '93.184.216.34', family: 4 }];
      let mode = 'stderr_ok';
      const calls = [];
      const mockSpawn = (bin, args) => {
        calls.push({ bin, args });
        if (args[0] === 'nodejs') {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = { write() {}, end() {
            queueMicrotask(() => {
              if (mode === 'stderr_ok') {
                child.stderr.emit('data', Buffer.from('__XJ_EGO_VERIFY__{"spaceId":42}\n', 'utf8'));
                child.emit('close', 0);
              } else {
                child.stderr.emit('data', Buffer.from('boom\n', 'utf8'));
                child.emit('close', 1);
              }
            });
          } };
          child.kill = () => {};
          return child;
        }
        return { unref() {} };
      };
      const hv = createHumanVerifyService({
        configStore: cfg, traceHub, spawnImpl: mockSpawn, lookupImpl: mockLookup,
        findEgoBrowserImpl: () => 'mock-ego-browser.exe',
      });
      const resEgo = await hv.openVerifyWindow({ url: 'https://example.org/check' });
      assert.equal(resEgo.ok, true);
      assert.equal(resEgo.engine, 'ego');
      assert.equal(resEgo.spaceId, 42);

      mode = 'ego_fail';
      const resFallback = await hv.openVerifyWindow({ url: 'https://example.org/check2' });
      assert.equal(resFallback.ok, true);
      assert.ok(resFallback.profileDir, 'Ego 失败时应记录 warn 并回退桌面浏览器');
      assert.ok(calls.some((c) => Array.isArray(c.args) && c.args.some((a) => String(a).startsWith('--user-data-dir='))));

      // 验证 ready_to_retry 优先走 Ego 重读并由 retryPendingReads 自动闭环为 completed
      const readEngines = [];
      const hvRetry = createHumanVerifyService({
        configStore: cfg, traceHub, spawnImpl: mockSpawn, lookupImpl: mockLookup,
        findEgoBrowserImpl: () => 'mock-ego-browser.exe',
        webExplorer: {
          readPage: async ({ url, engine }) => {
            readEngines.push(engine);
            if (readEngines.length === 1) return { ok: false, text: '' };
            if (engine === 'ego') return { ok: true, mode: 'ego_browser', title: '验证后重读正文', text: 'x'.repeat(300), links: [] };
            return { ok: false, text: '' };
          },
        },
      });
      const qItem = hvRetry.recordStudioNeedHuman({ url: 'https://example.org/protected', title: '受保护页面', reason: '需要验证' });
      const firstTry = await hvRetry.resolveAndRead({ id: qItem.id, source: 'studio' });
      assert.equal(firstTry.immediateRead.ok, false);
      assert.equal(hvRetry.listRequests({ includeCompleted: false }).items.find((x) => x.id === qItem.id)?.status, 'ready_to_retry');
      const retried = await hvRetry.retryPendingReads({ limit: 3 });
      assert.equal(retried.completedCount, 1);
      assert.equal(readEngines[0], 'ego', '完成验证重读必须优先走 Ego');
      assert.equal(hvRetry.listRequests({ includeCompleted: true }).items.find((x) => x.id === qItem.id)?.status, 'completed');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('batch1: B站字幕去登录头 + WAL克隆回滚 + 总览stats复用与recall零向量解码 + 三图体积上限', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-batch1-all-'));
    const sqliteMod = await import('node:sqlite');
    try {
      // 1) OPT-01: 字幕首跳与跨域跳转均不得携带 B 站 Cookie
      const biliHome = path.join(tmp, 'home');
      const credDir = path.join(biliHome, '.dsh', 'surfcore', 'bili');
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(path.join(credDir, 'credentials.json'), JSON.stringify({ sessdata: 'S_SECRET', bili_jct: 'J_SECRET', buvid3: 'B_SECRET' }), 'utf8');
      const seenReqs = [];
      const bili = createBiliExplorer(createTraceHub({ dataDir: tmp }), {
        home: biliHome,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, init = {}) => {
          seenReqs.push({ url: String(url), headers: init.headers || {} });
          const u = String(url);
          if (u.includes('/x/web-interface/view')) {
            return new Response(JSON.stringify({ code: 0, data: { bvid: 'BV1batch1test', cid: 99, title: '测试视频', owner: { name: 'UP' }, stat: { view: 1, danmaku: 1, like: 1 } } }), { status: 200 });
          }
          if (u.includes('/x/player/wbi/v2')) {
            return new Response(JSON.stringify({ code: 0, data: { subtitle: { subtitles: [{ subtitle_url: 'https://aisubtitle.hdslb.com/sub.json' }] } } }), { status: 200 });
          }
          if (u.includes('aisubtitle.hdslb.com')) {
            return new Response('', { status: 302, headers: { location: 'https://cdn-other.example.com/sub2.json' } });
          }
          if (u.includes('cdn-other.example.com')) {
            return new Response(JSON.stringify({ body: [{ content: '匿名字幕第一句' }] }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      });
      const rich = await bili.fetchVideoRichContext('BV1batch1test');
      assert.ok(rich.video.transcriptSnippet.includes('匿名字幕第一句'));
      const playerReq = seenReqs.find((r) => r.url.includes('/x/player/wbi/v2'));
      const subHop1 = seenReqs.find((r) => r.url.includes('aisubtitle.hdslb.com'));
      const subHop2 = seenReqs.find((r) => r.url.includes('cdn-other.example.com'));
      assert.ok(String(playerReq?.headers?.cookie || '').includes('S_SECRET'));
      assert.equal(subHop1?.headers?.cookie, undefined);
      assert.equal(subHop2?.headers?.cookie, undefined);

      // 2) OPT-02: WAL 未 checkpoint 提交保留 + 配置保存失败回滚旧库与旧配置
      const cfg = makeIsoAuditConfig(tmp);
      const srcDir = path.join(tmp, 'src-wal');
      fs.mkdirSync(srcDir, { recursive: true });
      const srcCfg = makeIsoAuditConfig(srcDir);
      const srcMem = createMemoryEngine(srcCfg);
      srcMem.addMemory({ title: '基线条目', text: '初始化表结构' });
      const srcDbPath = srcMem.dbPath();
      const liveSrc = new sqliteMod.DatabaseSync(srcDbPath);
      let clOk;
      try {
        liveSrc.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
        const cols = liveSrc.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
        if (cols.includes('payload_json')) {
          liveSrc.prepare(`INSERT INTO events (event_id, aggregate_id, aggregate_type, event_type, visibility, platform, scope_key, recorded_at, occurred_at, source_json, confidence, payload_json, supersedes_json) VALUES (?, ?, 'memory', 'memory.recorded', 'private', 'cross', 'pet', ?, ?, '{}', 0.9, ?, '[]')`)
            .run('evt-wal-1', 'm-wal-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', JSON.stringify({ title: 'WAL保留条', text: '未checkpoint事件' }));
        }
        const memClone = createMemoryEngine(cfg, { fetchImpl: async () => new Response('offline', { status: 503 }) });
        memClone.addMemory({ title: '旧目标记忆', text: '回滚后应仍存在' });
        clOk = await memClone.cloneFromDshSource(srcDbPath);
      } finally {
        try { liveSrc.close(); } catch {}
      }
      const memClone = createMemoryEngine(cfg, { fetchImpl: async () => new Response('offline', { status: 503 }) });
      assert.equal(clOk.events, 2);
      assert.ok(memClone.listItems({ status: 'active' }).some((it) => it.payload.title === 'WAL保留条'));

      const origSave = cfg.save.bind(cfg);
      const prevCfgText = fs.readFileSync(cfg.configFile, 'utf8');
      memClone.addMemory({ title: '待保留旧库记忆', text: '失败应完整回滚到这一条' });
      const badDir = path.join(tmp, 'src-wal-2');
      fs.mkdirSync(badDir, { recursive: true });
      const badMem = createMemoryEngine(makeIsoAuditConfig(badDir));
      badMem.addMemory({ title: '新源', text: '不应留下' });
      cfg.save = () => { throw new Error('injected cfg save error'); };
      await assert.rejects(() => memClone.cloneFromDshSource(badMem.dbPath()), /injected cfg save error/);
      cfg.save = origSave;
      assert.equal(fs.readFileSync(cfg.configFile, 'utf8'), prevCfgText);
      assert.ok(memClone.listItems({ status: 'active' }).some((it) => it.payload.title === '待保留旧库记忆'));

      // 3) OPT-05: recall 无查询向量时不读 continuity_vectors；overview 单次只调 1 次 stats()
      const origPrepare = sqliteMod.DatabaseSync.prototype.prepare;
      let vectorSelectCount = 0;
      sqliteMod.DatabaseSync.prototype.prepare = function wrappedPrepare(sql) {
        if (/FROM\s+continuity_vectors/i.test(String(sql))) vectorSelectCount += 1;
        return origPrepare.call(this, sql);
      };
      try {
        const rec = await memClone.recall({ query: '待保留旧库', viewer: { includeGlobal: true, privateKeys: ['pet'] } });
        assert.equal(vectorSelectCount, 0, '无查询向量时不应读取或解码 continuity_vectors');
        assert.ok(rec.items.some((it) => it.title === '待保留旧库记忆'));
      } finally {
        sqliteMod.DatabaseSync.prototype.prepare = origPrepare;
      }

      const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-b1-app-'));
      try {
        makeIsoAuditConfig(appDir);
        const app = createXiaoJingApp({ dataDir: appDir, fetchImpl: async () => new Response('offline', { status: 503 }) });
        let statsCalls = 0;
        const origStats = app.memoryEngine.stats;
        app.memoryEngine.stats = (...a) => { statsCalls += 1; return origStats(...a); };
        const { url, token } = await app.listen(0, '127.0.0.1');
        try {
          const ov = await (await fetch(`${url}/api/overview`, { headers: { 'x-xj-token': token } })).json();
          assert.equal(ov.ok, true);
          assert.equal(statsCalls, 1, '单次 /api/overview 只能调用一次 memoryEngine.stats()');

          // 4) OPT-09: 3x4MiB Base64 合法图载荷不被 14MiB 旧上限误拒（用空 provider 验证请求体已通过解析并到达校验阶段）
          const img4m = `data:image/png;base64,${'A'.repeat(Math.ceil((4 * 1024 * 1024 * 4) / 3))}`;
          const sendRes = await fetch(`${url}/api/chat/send`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-xj-token': token },
            body: JSON.stringify({ text: '三图预算测试', images: [img4m, img4m, img4m], remember: false }),
          });
          assert.notEqual(sendRes.status, 400, '3x4MiB 合法图片 JSON 不应被请求体大小上限误拒');
        } finally { await app.close(); }
      } finally { fs.rmSync(appDir, { recursive: true, force: true }); }
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('batch2a-1: OPT-06 并发图谱合并防覆盖与早报单飞重试 + OPT-12 预算与限额口径统一', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-b2a1-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      const traceHub = createTraceHub({ dataDir: tmp });
      const persona = createPersonaEngine(cfg);

      // 1) OPT-12: persona.inspect 与 buildSystemPrompt 缺省/自定义预算一致，proactive-search 限额口径一致
      cfg.save({
        explore: { maxProactiveRounds: 12, maxDirectivesPerRound: 4, maxTotalLookups: 2 },
        persona: { budgets: {} },
      });
      const idText = ['## 核心锚点', '我是小鲸。', '## 补充细节', '细节。'.repeat(2500)].join('\n');
      fs.writeFileSync(cfg.load().paths.identityFile, idText, 'utf8');
      const ins = persona.inspect('direct');
      const sp = persona.buildSystemPrompt({ channel: 'direct' });
      assert.equal(ins.budgetChars, 5600);
      assert.equal(sp.breakdown.identityChars, ins.injectedChars);
      assert.ok(sp.prompt.includes('最多 12 轮、每轮最多 4 条并行指令、累计最多 12 次检索'));
      assert.deepEqual(resolveProactiveSearchLimits(cfg.load().explore), { maxRounds: 12, maxDirectivesPerRound: 4, maxTotalLookups: 12 });

      // 2) OPT-06a: runCuriosityCycle 跨 await 期间增删图谱主题不丢失、不复活
      let releaseSearch;
      const slowWeb = {
        search: async () => ({ engine: 'mock', results: [{ title: '长文章', url: 'https://example.org/a', snippet: '内容'.repeat(120) }] }),
        readPage: async () => new Promise((resolve) => {
          releaseSearch = () => resolve({ title: '长文章', text: '完整正文内容'.repeat(80), links: [], images: [] });
        }),
      };
      const loop = createInterestLoop({
        configStore: cfg,
        webExplorer: slowWeb,
        exploreCache: { spillAndSummarize: () => ({ cacheFile: 'c.md', coreSummary: '摘要'.repeat(100), keyFacts: ['a', 'b'], compactText: 'cmp' }) },
        memoryEngine: createMemoryEngine(cfg, { fetchImpl: async () => new Response('offline', { status: 503 }) }),
        traceHub,
      });
      const t1 = loop.addTopic({ topic: '并发主题一', sourceHint: 'web', priority: 90 });
      const t2 = loop.addTopic({ topic: '并发将被删除主题', sourceHint: 'web', priority: 10 });
      const runningCycle = loop.runCuriosityCycle({ useLlm: false });
      for (let i = 0; i < 40 && !releaseSearch; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.ok(releaseSearch, '应当进入跨 await 抓取阶段');
      await assert.rejects(() => loop.runCuriosityCycle({ useLlm: false }), /正在探索/);
      loop.removeTopic(t2.id);
      const t3 = loop.addTopic({ topic: '期间新加主题', sourceHint: 'web', priority: 50 });
      releaseSearch();
      await runningCycle;
      const afterIds = loop.loadGraph().topics.map((x) => x.id);
      assert.ok(afterIds.includes(t1.id));
      assert.ok(afterIds.includes(t3.id), '期间新增主题不得被旧图谱覆盖丢失');
      assert.ok(!afterIds.includes(t2.id), '期间已删除主题不得被旧图谱复活');

      // 3) OPT-06b: 早报同一天并发单飞只发 1 次，且发送失败后允许同日再次重试
      const autoDir = cfg.load().paths.autonomousDir;
      const nowMorning = Date.parse('2026-12-04T08:05:00+08:00');
      fs.writeFileSync(path.join(autoDir, 'DAILY-BROWSE-2026-12-04.md'), '# 今日上网记录\n\n## 看完的内容\n\n1. [测试日报](https://example.org/d)\n', 'utf8');
      cfg.save({ qq: { ownerQQ: '10001' }, autonomous: { morningBriefEnabled: true, morningBriefHour: 7, morningBriefMinute: 40 } });
      let failNext = true;
      let sendCount = 0;
      let releaseQq;
      const auto = createAutonomousLoop({
        configStore: cfg, personaEngine: persona,
        memoryEngine: createMemoryEngine(cfg, { fetchImpl: async () => new Response('offline', { status: 503 }) }),
        qqService: {
          sendOwnerMessage: async () => {
            sendCount += 1;
            if (failNext) {
              await new Promise((r) => setTimeout(r, 20));
              return { ok: false, reason: 'mock_down' };
            }
            return new Promise((r) => { releaseQq = () => r({ ok: true }); });
          },
        },
        traceHub,
      });
      const rFail = await auto.sendMorningBriefOnce({ now: nowMorning });
      assert.equal(rFail.ok, false);
      assert.equal(sendCount, 1);

      failNext = false;
      const p1 = auto.sendMorningBriefOnce({ now: nowMorning });
      const p2 = auto.sendMorningBriefOnce({ now: nowMorning });
      for (let i = 0; i < 40 && !releaseQq; i += 1) await new Promise((r) => setTimeout(r, 10));
      releaseQq();
      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res1.ok, true);
      assert.equal(res2.ok, true);
      assert.equal(sendCount, 2, '失败后应可重试，同日并发双调用应单飞只发 1 次');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('batch2a-2: OPT-10 SSE跨块中文/CRLF/EOF收尾与Anthropic流 + OPT-13 无循环依赖/有界读取/TTS单飞', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-b2a2-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      // 1) OPT-13: web-explore 不得再反向导入 vision.mjs
      const webSrc = fs.readFileSync(new URL('../../src/web-explore.mjs', import.meta.url), 'utf8');
      assert.ok(!/from\s+['"]\.\/vision\.mjs['"]/.test(webSrc), 'web-explore.mjs 不得与 vision.mjs 互相导入');

      // 2) OPT-13: 有界响应流在分块超限时及时 cancel
      let cancelled = false;
      const bigStream = new ReadableStream({
        pull(ctrl) { ctrl.enqueue(new Uint8Array(600)); },
        cancel() { cancelled = true; },
      });
      await assert.rejects(() => readResponseBytesLimited({ body: bigStream }, 1000), /超出大小上限/);
      assert.equal(cancelled, true, '超限时应及时调用 reader.cancel()');

      // 3) OPT-13: TTS 同键并发仅发起 1 次上游合成，失败不落盘半成品
      cfg.save({ tts: { mode: 'voxd' } });
      let ttsCalls = 0;
      let releaseTts;
      const wavMock = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60, 1)]);
      const tts = createTtsClient(cfg, {
        fetchImpl: async () => {
          ttsCalls += 1;
          return new Promise((resolve) => {
            releaseTts = () => resolve({ ok: true, status: 200, arrayBuffer: async () => wavMock });
          });
        },
      });
      const tp1 = tts.synthesize('同一句语音测试');
      const tp2 = tts.synthesize('同一句语音测试');
      for (let i = 0; i < 40 && !releaseTts; i += 1) await new Promise((r) => setTimeout(r, 10));
      releaseTts();
      const [tr1, tr2] = await Promise.all([tp1, tp2]);
      assert.equal(ttsCalls, 1, '同缓存键并发合成只应调用 1 次 TTS 上游');
      assert.equal(tr1.key, tr2.key);

      // 4) OPT-10: readSseFrames 跨块 UTF-8 中文、CRLF 与 EOF 无换行末帧 + Anthropic 流解析
      const enc = new TextEncoder();
      const rawBytes = enc.encode(
        'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n'
        + 'data: {"choices":[{"delta":{"content":"小鲸"}}]}',
      );
      const splitAt = rawBytes.indexOf(enc.encode('小')[0]) + 1;
      const streamRes = {
        ok: true,
        headers: new Headers(),
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(rawBytes.slice(0, splitAt));
            ctrl.enqueue(rawBytes.slice(splitAt));
            ctrl.close();
          },
        }),
      };
      const oai = await callOpenAiChat({
        provider: { model: 'm', baseURL: 'http://127.0.0.1:9/v1' },
        apiKey: '', system: '', messages: [{ role: 'user', content: 'hi' }], stream: true,
        fetchImpl: async () => streamRes,
      });
      assert.equal(oai.text, '你好小鲸');

      const anthStream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode('data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}\r\n\r\n'));
          ctrl.enqueue(enc.encode('data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"想一想"}}\n'));
          ctrl.enqueue(enc.encode('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"答复内容"}}\n'));
          ctrl.enqueue(enc.encode('data: {"type":"message_delta","usage":{"output_tokens":7}}'));
          ctrl.close();
        },
      });
      const anth = await callAnthropicChat({
        provider: { model: 'claude', baseURL: 'http://127.0.0.1:9/v1' },
        apiKey: '', system: '', messages: [{ role: 'user', content: 'hi' }], stream: true,
        fetchImpl: async () => ({ ok: true, headers: new Headers(), body: anthStream }),
      });
      assert.equal(anth.reasoning, '想一想');
      assert.equal(anth.text, '答复内容');
      assert.deepEqual(anth.usage, { prompt_tokens: 11, completion_tokens: 7 });
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });

  await test('batch2a-3: OPT-14 异步沙盒复检不阻塞 /api/health + 超时强杀与并发重复批准拦截', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-b2a3-'));
    try {
      const cfg = makeIsoAuditConfig(tmp);
      const traceHub = createTraceHub({ dataDir: tmp });
      const appDir = path.join(tmp, 'app');
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'ui'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'tests'), { recursive: true });
      const modFile = path.join(appDir, 'src', 'demo.mjs');
      fs.writeFileSync(modFile, 'export const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(appDir, 'tests', 'test-all.mjs'), 'setTimeout(() => process.exit(0), 650);\n', 'utf8');

      const appDataDir = path.join(tmp, 'data');
      fs.mkdirSync(appDataDir, { recursive: true });
      const appCfg = makeIsoAuditConfig(appDataDir);
      const app = createXiaoJingApp({ dataDir: appDataDir, fetchImpl: async () => new Response('offline', { status: 503 }) });
      const store = createEvolutionStore({ appRoot: appDir, dataDir: appDataDir, configStore: appCfg, personaEngine: createPersonaEngine(appCfg), traceHub });
      const prop = store.addProposal({
        kind: 'code',
        title: '异步验收提案',
        edits: [{ file: 'src/demo.mjs', target: 'export const v = 1;', replacement: 'export const v = 2;' }],
      });

      const { url, token } = await app.listen(0, '127.0.0.1');
      try {
        let approveDone = false;
        const pApprove = store.approveProposal(prop.id, { runSandboxTests: true }).then((r) => { approveDone = true; return r; });
        await new Promise((r) => setTimeout(r, 120));
        await assert.rejects(() => store.approveProposal(prop.id, { runSandboxTests: true }), /正在后台验收/);

        const t0 = Date.now();
        const health = await (await fetch(`${url}/api/health`)).json();
        const healthMs = Date.now() - t0;
        assert.equal(health.ok, true);
        assert.equal(approveDone, false, '/api/health 应在慢沙盒验收完成前先返回');
        assert.ok(healthMs < 400, `health 不应被沙盒测试阻塞（实际 ${healthMs}ms）`);

        const approved = await pApprove;
        assert.equal(approved.ok, true);
        assert.ok(fs.readFileSync(modFile, 'utf8').includes('export const v = 2;'));
      } finally {
        await app.close();
      }

      // 超时强制终止并保留原文件不污染
      fs.writeFileSync(path.join(appDir, 'tests', 'test-all.mjs'), 'setTimeout(() => process.exit(0), 3000);\n', 'utf8');
      const slowProp = store.addProposal({
        kind: 'code',
        title: '超时提案',
        edits: [{ file: 'src/demo.mjs', target: 'export const v = 2;', replacement: 'export const v = 3;' }],
      });
      await assert.rejects(() => store.approveProposal(slowProp.id, { runSandboxTests: true, sandboxTimeoutMs: 250 }), /未通过/);
      assert.ok(fs.readFileSync(modFile, 'utf8').includes('export const v = 2;'));
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {} }
  });
  await test('batch2b-opt08: JSON API 错误、草稿保护/乱序总览与 common.js 鉴权静态资源', async () => {
    const common = fs.readFileSync(new URL('../../ui/common.js', import.meta.url), 'utf8');
    const commonContext = { window: {}, fetch: async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('html'); } }), FormData, setTimeout, clearTimeout };
    vm.runInNewContext(common, commonContext);
    await assert.rejects(commonContext.window.XJCommon.api('/api/test'), /非 JSON/);

    const elements = new Map();
    const input = { id: 'draft', value: 'initial', checked: false, type: 'text', focus() { document.activeElement = input; } };
    const panel = { querySelectorAll: () => [input] };
    const listeners = {};
    let docQueryAvailable = true;
    const document = { activeElement: null, getElementById: (id) => { if (id === 'tab-persona') return panel; if (!elements.has(id)) elements.set(id, { id, value: '', checked: false, type: 'text', textContent: '', innerHTML: '', style: {}, classList: { toggle() {}, add() {} }, className: '', disabled: false }); return elements.get(id); }, querySelectorAll: () => docQueryAvailable ? [input] : [], addEventListener: (n, fn) => { listeners[n] = fn; } };
    const pending = [];
    let activeResolve = null;
    const window = { XJCommon: { fetchOverview: () => new Promise((resolve) => { activeResolve = resolve; pending.push(resolve); }) } };
    const context = { window, document, console, setTimeout, clearTimeout, URLSearchParams, FormData, fetch: async () => ({ ok: true, json: async () => ({}) }) };
    const appScript = fs.readFileSync(new URL('../../ui/app.js', import.meta.url), 'utf8').replace('  boot();', '  window.testLoadOverview = loadOverview; window.testState = state;');
    vm.runInNewContext(appScript, context);
    const load = (o) => context.window.testLoadOverview(o);
    async function resolveNext(value) { await new Promise((r) => setTimeout(r, 0)); activeResolve(value); await new Promise((r) => setTimeout(r, 0)); }
    docQueryAvailable = false;
    input.value = 'untouched draft'; const p1 = load({ applyForms: false }); await resolveNext({ config: { persona: { budgets: { directChatChars: 1 } } }, memory: {} }); await p1;
    assert.equal(input.value, 'untouched draft');
    listeners.input({ target: input }); input.value = 'dirty draft'; const p2 = load({ applyForms: true }); await resolveNext({ config: { persona: { budgets: { directChatChars: 2 } } }, memory: {} }); await p2; assert.equal(input.value, 'dirty draft');
    listeners.input({ target: { id: 'draft' } }); input.value = 'focused draft'; document.activeElement = input; const p3 = load({ applyForms: true }); await resolveNext({ config: { persona: { budgets: { directChatChars: 3 } } }, memory: {} }); await p3; assert.equal(input.value, 'focused draft');
    const older = load({ applyForms: false, force: true }); const newer = load({ applyForms: false, force: true });
    await new Promise((r) => setTimeout(r, 0)); const resolveNew = activeResolve; resolveNew({ marker: 'new' }); await newer; const resolveOld = pending[pending.length - 2]; resolveOld({ marker: 'old' }); await older; assert.equal(context.window.testState.overview.marker, 'new');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-opt08-'));
    const app = createXiaoJingApp({ dataDir: tmp, fetchImpl: async () => new Response('offline', { status: 503 }) });
    try { const { url, token } = await app.listen(0, '127.0.0.1'); const res = await fetch(url + '/common.js', { headers: { 'x-xj-token': token } }); assert.equal(res.status, 200); assert.match(await res.text(), /XJCommon/); } finally { await app.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); }
  });

  await test('group-natural-style: 群聊去“老爹，”打卡前缀 + 向量孤儿清理', async () => {
    assert.equal(sanitizeGroupHumanReply('老爹，万代现在把重心全挪去 HG 和 RG 了。', { ownerTitle: '老爹', userText: '高达降价了' }), '万代现在把重心全挪去 HG 和 RG 了。');
    assert.equal(sanitizeGroupHumanReply('老爹，早', { ownerTitle: '老爹', userText: '早', recentAssistantReplies: [] }), '老爹，早');
    assert.equal(sanitizeGroupHumanReply('老爹，早', { ownerTitle: '老爹', userText: '早', recentAssistantReplies: ['老爹，昨天那个没说完'] }), '早');
    assert.equal(sanitizeGroupHumanReply('老爹，叫我老爹就行', { ownerTitle: '老爹', userText: '你平時怎么称呼我' }), '老爹，叫我老爹就行');
    const sqlite = await import('node:sqlite');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-vec-orphan-'));
    try {
      const cfg = createConfigStore({ appRoot: tmp, dataDir: tmp });
      const mem = createMemoryEngine(cfg);
      mem.addMemory({ title: '保留记忆', text: '真实存在的记忆内容', asyncEmbed: false });
      const db = new sqlite.DatabaseSync(cfg.load().paths.continuityDb);
      db.prepare("INSERT INTO continuity_vectors(aggregate_id, content_hash, model, dimensions, vector, updated_at) VALUES ('mem-orphan-1', 'h', 'bge-m3', 2, ?, '2026-12-08T00:00:00Z')").run(Buffer.alloc(8));
      db.close();
      const purged = mem.purgeMismatchedVectors({ targetModel: 'bge-m3', targetDimensions: 2 });
      assert.equal(purged.deleted, 1);
      assert.equal(mem.stats().vectors, 0);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('explore-relaxed: 放宽主动检索默认与上限 + Ego多链接追踪脚本生成', async () => {
    assert.deepEqual(resolveProactiveSearchLimits({}), { maxRounds: 18, maxDirectivesPerRound: 6, maxTotalLookups: 48 });
    assert.deepEqual(resolveProactiveSearchLimits({ maxProactiveRounds: 36, maxDirectivesPerRound: 12, maxTotalLookups: 96 }), { maxRounds: 36, maxDirectivesPerRound: 12, maxTotalLookups: 96 });
    const scr = buildEgoInteractiveScript({ url: 'https://example.com', scrollSteps: 10, followLinks: 2 });
    assert.ok(scr.includes('i < 10') && scr.includes('slice(0, 2)') && scr.includes('slice(0, 28000)'));
  });

  await test('skill-slot-and-live-models: 写技能独立模型槽位 + 动态实时模型路由与下拉渲染', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-live-models-'));
    try {
      const cfg = createConfigStore({ appRoot: tmp, dataDir: tmp });
      cfg.save({ evolution: { mode: 'provider', providerId: 'antigravity-neon-high', model: 'gemini-4-neon-high', skillProviderId: 'antigravity-neon-medium', skillModel: 'gemini-4-neon-medium' } });
      assert.equal(resolveRoleTarget(cfg, 'evolution').provider.model, 'gemini-4-neon-high');
      assert.equal(resolveRoleTarget(cfg, 'evolution_skill').provider.model, 'gemini-4-neon-medium');
      const dyn = resolveRoleTarget(cfg, 'chat', { overrideProviderId: 'agy:gemini-4-carbon-high' });
      assert.equal(dyn.provider.model, 'gemini-4-carbon-high');
      assert.equal(dyn.provider.protocol, 'agy-cli');

      const commonSrc = fs.readFileSync(new URL('../../ui/common.js', import.meta.url), 'utf8');
      const ctx = { window: {}, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }), FormData, setTimeout, clearTimeout };
      vm.runInNewContext(commonSrc, ctx);
      const html = ctx.window.XJCommon.buildProviderOptionsHtml(
        [{ id: 'antigravity-neon-medium', name: 'Neon Medium', model: 'gemini-4-neon-medium' }],
        'agy:gemini-4-carbon-high',
        { extraProviders: [{ id: 'agy:gemini-4-carbon-high', name: 'Antigravity 实时 (gemini-4-carbon-high)', model: 'gemini-4-carbon-high' }] },
      );
      assert.ok(html.includes('实时探测可用模型') && html.includes('value="agy:gemini-4-carbon-high" selected'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('companion-4-features: 群静默滑窗/印象卡 + 表情包库 + 高信任定时提醒 + 记忆演化时间线', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-comp4-'));
    try {
      const amb = createGroupAmbientStore({ dataDir: tmp });
      amb.recordAmbientMessage({ groupId: '100', userId: 'u1', nickname: '阿明', text: '听说高达新作定了' });
      amb.recordAmbientMessage({ groupId: '100', userId: 'u2', nickname: '小花', text: '这次机设真帅' });
      const ambCtx = amb.buildAmbientContext('100');
      assert.ok(ambCtx.includes('低信任外源只读') && ambCtx.includes('阿明') && ambCtx.includes('高达新作'));
      amb.touchMemberProfile({ groupId: '100', userId: 'u1', nickname: '阿明', sampleText: '聊聊高达模型' });
      amb.touchMemberProfile({ groupId: '100', userId: 'u1', nickname: '阿明', sampleText: '再聊聊六角机牙' });
      assert.ok(amb.getMemberContext('100', 'u1').includes('互动 2 次'));

      const stk = createStickerStore({ dataDir: tmp });
      const tinyPng = 'data:image/png;base64,' + Buffer.alloc(64, 1).toString('base64');
      const addedStk = await stk.addSticker({ dataUrl: tinyPng, name: '摊手鲸', tags: ['无语', '吐槽'], autoTag: false });
      const parsedStk = extractStickerDirectives('这操作真离谱 [[STICKER: 无语]]');
      assert.equal(parsedStk.cleanText, '这操作真离谱');
      assert.equal(stk.matchSticker(parsedStk.tags[0])?.id, addedStk.id);
      assert.equal(stk.deleteSticker(addedStk.id).deleted, true);

      const now0 = Date.parse('2026-12-09T06:00:00Z');
      assert.ok(parseChineseReminder('30分钟后提醒我喝水', now0)?.text === '喝水');
      assert.ok(parseChineseReminder('明早8点半提醒我开会', now0)?.text === '开会');
      const firedMsgs = [];
      const remSvc = createReminderService({ dataDir: tmp, qqService: { sendOwnerMessage: async (m) => firedMsgs.push(m) } });
      assert.equal(remSvc.tryCreateFromText('10分钟后提醒我买票', { trusted: false }), null, '低信任来源禁止创建提醒');
      assert.throws(() => remSvc.addReminder({ text: '恶意提醒', dueAt: new Date(now0 + 60000).toISOString(), trusted: false }), /安全拦截/);
      const rem = remSvc.addReminder({ text: '喝水', dueAt: new Date(now0 + 60000).toISOString(), trusted: true });
      const fired = await remSvc.tickDue(now0 + 120000);
      assert.equal(fired.length, 1);
      assert.equal(fired[0].id, rem.id);
      assert.ok(firedMsgs[0].includes('喝水'));

      const cfg = createConfigStore({ appRoot: tmp, dataDir: tmp });
      const mem = createMemoryEngine(cfg);
      mem.addMemory({ title: '主人规则', text: '高信任私域规则', sourceKind: 'manual', visibility: 'private', asyncEmbed: false });
      mem.addMemory({ title: '网页摘录', text: '低信任网页知识', sourceKind: 'curiosity_explore', visibility: 'private', asyncEmbed: false });
      const tlHigh = mem.getTimeline({ trust: 'high' });
      const tlLow = mem.getTimeline({ trust: 'low' });
      assert.equal(tlHigh.items.length, 1);
      assert.equal(tlLow.items.length, 1);
      assert.equal(tlHigh.summary.total, 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

}
