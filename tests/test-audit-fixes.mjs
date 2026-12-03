import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createMemoryEngine } from '../src/memory.mjs';
import { createMemoryLifecycle } from '../src/memory-lifecycle.mjs';
import { createPersonaEngine } from '../src/persona.mjs';
import { createTraceHub } from '../src/trace.mjs';
import { createQqOneBotService } from '../src/qq-onebot.mjs';
import { createMcpClient } from '../src/mcp-client.mjs';
import { createVisionEngine } from '../src/vision.mjs';
import { createSelfEvolutionEngine } from '../src/self-evolution.mjs';
import { createSelfSkillsStore } from '../src/self-skills.mjs';
import { createInterestLoop } from '../src/interest-loop.mjs';
import { createAutonomousLoop } from '../src/autonomous.mjs';
import { createWebExplorer, safeFetchPublic } from '../src/web-explore.mjs';
import { parseProactiveDirectives, runChatWithProactiveSearch } from '../src/proactive-search.mjs';
import { createHumanVerifyService } from '../src/human-verify.mjs';
import { createEgoExplorer } from '../src/ego-explorer.mjs';
import { createXiaoJingApp } from '../src/server.mjs';

function makeIsoAuditConfig(tmp) {
  const cfg = createConfigStore({ appRoot: tmp, dataDir: tmp });
  cfg.save({
    paths: {
      continuityDb: path.join(tmp, 'continuity.sqlite'),
      localContinuityDb: path.join(tmp, 'continuity.sqlite'),
      dshSourceContinuityDb: path.join(tmp, 'source.sqlite'),
      vaultDb: path.join(tmp, 'vault.db'),
      homeDir: tmp,
      coreDir: tmp,
      autonomousDir: tmp,
      identityFile: path.join(tmp, 'IDENTITY.md'),
      qunFile: path.join(tmp, 'QUN.md'),
      loopFile: path.join(tmp, 'LOOP.md'),
      knowledgeFile: path.join(tmp, 'KNOWLEDGE.md'),
    },
    qq: { enabled: false },
    autonomous: { enabled: false },
  });
  return cfg;
}

export async function registerAuditFixTests(test) {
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
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
          'qq:private:10001': { messages: [{ role: 'user', content: '主人自己说喜欢深海鱼' }] },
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
      const applied = evo.approveProposal(prop.proposal.id, { runSandboxTests: false });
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
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
}
