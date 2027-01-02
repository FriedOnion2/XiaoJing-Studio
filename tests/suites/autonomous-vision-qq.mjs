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
import { bootstrapWorkspace, getOnboardingStatus } from "../../src/onboarding.mjs";
import { assertIsolated, createMockAgySpawn, makeTempDir, testConfig, testConfig as makeIsoStore } from "../helpers/isolated-env.mjs";

export async function registerAutonomousVisionQqTests(test) {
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
    let simulatedTime = '2026-04-01T04:00:00Z'; // Shanghai noon, regardless of the CI runner clock.
    const loop = createAutonomousLoop({
      clock: () => new Date(simulatedTime),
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

    // A wake started before quiet hours must check again at actual send time.
    simulatedTime = '2026-04-01T16:59:59Z';
    fakeLlm.chat = async () => {
      simulatedTime = '2026-04-01T17:00:01Z';
      return { text: '刚好看到一段关于水下摄影的记录，灯光的角度很有趣。' };
    };
    const late = await loop.runWakeOnce({ withLlm: true, withBrowse: false, withBili: false });
    assert.equal(late.entry?.pushSkipReason, '夜间静默');
    assert.equal(sentBiliDms.length, 1);
    assert.equal(sentQqMsgs.length, 0);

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
    const cfg = testConfig(tmp, {
      vision: { mode: 'agy-cli', model: 'gemini-4-hydrogen-low', fallbackMode: 'agy-cli', fallbackModel: 'claude-sonnet-5-5-low' },
    });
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
    assert.ok(!loop.loadGraph().topics.some((t) => t.topic === 'ado'));
    const g = loop.syncExternalState();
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

  await test('all7-part1: 超时切源不封杀Gemini + 上网防验证墙降级 + B站私信分享卡解析', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-all7a-'));
    const origFetch = globalThis.fetch;
    try {
      const store = makeIsoStore(tmp, { llm: { activeProviderId: 'antigravity-hydrogen-low' } });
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
          return new Response(JSON.stringify({ code: 0, data: { messages: [{ msg_key: 'm7', sender_uid: 12345, msg_type: 7, timestamp: 1700000000, content: JSON.stringify({ bvid: 'BV1xx411c7mD', title: '测试卡片视频' }) }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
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

      const account = path.join(tmp, '.dsh', 'surfcore');
      fs.mkdirSync(path.join(account, 'bili'), { recursive: true });
      fs.writeFileSync(path.join(account, 'bili.config.json'), JSON.stringify({ self: { mid: '99999' }, owner: { mid: '12345' } }), 'utf8');
      fs.writeFileSync(path.join(account, 'bili', 'credentials.json'), JSON.stringify({ sessdata: 's', bili_jct: 'j', buvid3: 'b' }), 'utf8');
      const bili = createBiliExplorer(trace, { home: tmp });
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
      lifecycle.appendConversationTurn('direct', {
        ownerChannel: 'web',
        userContent: '老爹最近改喝热乌龙茶了',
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
          if (s.includes('get_msg')) return Response.json({ status: 'ok', retcode: 0, data: { group_id: 856688211, message: [{ type: 'image', data: { url: 'https://img.example.com/quoted.png' } }] } });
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
            return Response.json({ status: 'ok', retcode: 0, data: { group_id: 856688211, sender: { card: '张三' }, message: [{ type: 'text', data: { text: '原群友说的一段话' } }] } });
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

}
