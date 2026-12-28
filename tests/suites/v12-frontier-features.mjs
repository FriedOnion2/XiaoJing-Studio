import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { buildEvidenceAnchor, mergeEvidenceAnchors } from '../../src/memory-v2.mjs';
import { createDreamDiary, executeTargetedForget, parseForgetDirective } from '../../src/dream-and-forget.mjs';
import { createDuplexVoiceManager } from '../../src/duplex-voice.mjs';
import { runSelfCheck } from '../../src/self-check.mjs';
import { createGroupAmbientStore } from '../../src/group-ambient.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import { createInnerThoughtsPool } from '../../src/companion-cognition.mjs';
import { compareSemver, createVersionChecker, hasVersionQueryIntent, readLocalVersion } from '../../src/version-check.mjs';
import { auditPublicCapsuleSafety, buildLegacyCapsule, publishLegacyCapsule, sanitizeForPublicLegacy } from '../../src/legacy-capsule.mjs';
import { analyzeTurnAffect, classifySeriousContext } from '../../src/emotion-core.mjs';
import { createContinuitySurvival } from '../../src/continuity-survival.mjs';
import { parseMemoryImportInput } from '../../src/memory-import.mjs';
import { extractRecordRefs, transcribeQqVoiceRefs } from '../../src/qq-voice-asr.mjs';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function registerV12FrontierTests(test) {
  await test('12.1 记忆召回在慢 Embedding 下按预算超时自动降级，空库零请求', async () => {
    let fetchHits = 0;
    const store = testConfig(makeTempDir('xj-v12-'), {
      memory: { enabled: true, recallEmbedTimeoutMs: 180 },
      embedding: { mode: 'bge-local', baseUrl: 'http://127.0.0.1:8098', enabled: true },
    });
    const slowFetch = async (url) => {
      fetchHits += 1;
      if (String(url).includes('/models')) return { ok: true, json: async () => ({ data: [{ id: 'bge-m3' }] }) };
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }) };
    };
    const mem = createMemoryEngine(store, { fetchImpl: slowFetch });
    const emptyRes = await mem.recall({ query: '冰美式', viewer: { includeGlobal: true, privateKeys: ['direct'] } });
    assert.equal(emptyRes.items.length, 0);
    assert.equal(fetchHits, 0, '空记忆库不应发起 Embedding 请求');

    mem.addMemory({ title: '测试咖啡偏好', text: '老爹喜欢冰美式不加糖', visibility: 'private', platform: 'direct', scopeKey: 'direct', importance: 80 });
    const t0 = Date.now();
    const res = await mem.recall({ query: '冰美式', viewer: { includeGlobal: true, privateKeys: ['direct'] } });
    const elapsed = Date.now() - t0;
    assert.ok(res.items.length >= 1, '关键词召回应命中冰美式');
    assert.ok(elapsed < 1000, `慢 Embedding 应按预算降级（实际耗时 ${elapsed}ms）`);
  });

  await test('12.2 Pro-Memory 时机解耦：焦躁排障时暂缓轻松前瞻意图并设冷却，正常氛围放行', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const pa = createPersonaAutonomy({ dataDir: store.dataDir });
    pa.addProspectiveIntent({ triggerType: 'any', action: '问问老爹周末想看什么番剧' });
    const deferred = pa.matchTriggeredIntents({ queryText: '群聊报错卡死了烦死了', channel: 'direct' });
    assert.equal(deferred.length, 0);
    const cooled = pa.matchTriggeredIntents({ queryText: '今天天气真不错', channel: 'direct' });
    assert.equal(cooled.length, 0);
    const later = pa.matchTriggeredIntents({ queryText: '今天天气真不错', channel: 'direct', nowMs: Date.now() + 30 * 60_000, markFired: true });
    assert.equal(later.length, 1);

    // 主动触发 topic 前瞻意图（不再只能干等老爹先提关键词）
    const i1 = pa.addProspectiveIntent({ triggerType: 'topic', triggerValue: 'Live2D', action: '问问老爹想给小鲸换啥风格的 Live2D 壳' });
    const i2 = pa.addProspectiveIntent({ triggerType: 'topic', triggerValue: 'Mili', action: '聊聊 Mili 哪首歌最耐听' });
    const futureMs = Date.now() + 4 * 3_600_000;
    const dec = pa.decideAutonomousFocus({ quietNow: false, nowMs: futureMs, openLoopsCount: 0, innerThoughtMotivation: 0 });
    assert.equal(dec.focus, 'prospective_followup', '沉淀足够的 topic 意图应能主动触发');
    assert.equal(dec.dueIntents[0]?.id, i1.id);
    pa.markIntentFired([i1.id], futureMs);
    const pendingAfter = pa.load().prospectiveIntents.filter((x) => x.status === 'pending');
    assert.equal(pendingAfter.length, 1, '精确标完成只应消掉发出的那条，不误杀其他意图');
    assert.equal(pendingAfter[0].id, i2.id);
  });

  await test('12.3 VENOM 锚点 + 夜间日记 + 严格遗忘防误判与真实对象暂存清理', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const mem = createMemoryEngine(store);
    const pa = createPersonaAutonomy({ dataDir: store.dataDir, memoryEngine: mem });
    const a1 = buildEvidenceAnchor({ quote: '老爹说下周去吃成都火锅', channel: 'direct' });
    assert.equal(mergeEvidenceAnchors([a1], [a1, buildEvidenceAnchor({ quote: '老爹喜欢微辣牛油锅底' })]).length, 2);

    // P0-01 回归：普通问句、陈述句、否定句绝不能误判为遗忘
    assert.equal(parseForgetDirective('关于成都火锅的事你还记得吗？'), null);
    assert.equal(parseForgetDirective('成都火锅这件事我来安排'), null);
    assert.equal(parseForgetDirective('不要忘掉明天的会议'), null);
    assert.equal(parseForgetDirective('帮我把关于成都火锅的事忘干净'), '成都火锅');

    mem.addMemory({ title: '成都火锅约定', text: '老爹说下周去吃成都火锅', visibility: 'private', platform: 'direct', scopeKey: 'direct', importance: 85, sourceKind: 'manual', sourceChannel: 'direct' });
    const diary = createDreamDiary({ dataDir: store.dataDir, memoryEngine: mem, personaAutonomy: pa });
    const entry = diary.consolidateNightly({ days: 7 });
    assert.ok(entry.summary.includes('成都火锅') && entry.evidenceAnchors.length >= 1);

    // P0-02 & P1-03 回归：真实对象结构暂存 + 摘要 + 日记联动清理
    fs.writeFileSync(path.join(store.dataDir, 'memory-staging.json'), JSON.stringify({ version: 1, items: [{ id: 'st-1', text: '成都火锅待整理' }], lastConsolidatedAt: null }));
    fs.writeFileSync(path.join(store.dataDir, 'short-term-memory.json'), JSON.stringify({ openLoops: [{ text: '提醒老爹吃成都火锅' }], crossChannelDigest: [], conversations: { direct: { summary: '聊了成都火锅；聊了天气', messages: [] } } }));
    fs.writeFileSync(path.join(store.dataDir, 'inner-thoughts.json'), JSON.stringify([{ topic: '成都火锅', thought: '想问老爹吃没吃成都火锅' }]));

    const fRes = executeTargetedForget({ topic: '成都火锅', dataDir: store.dataDir, memoryEngine: mem });
    assert.equal(fRes.ok, true);
    assert.ok(fRes.forgottenMemories >= 1 && fRes.purgedShortTerm >= 2 && fRes.purgedStaging === 1 && fRes.purgedThoughts === 1 && fRes.purgedDiaries === 1);
    const stagingAfter = JSON.parse(fs.readFileSync(path.join(store.dataDir, 'memory-staging.json'), 'utf8'));
    assert.equal(stagingAfter.version, 1);
    assert.equal(stagingAfter.items.length, 0);
  });

  await test('12.4 全双工语音打断代次校验、结束后不复活与数据库证据锚点落盘验证', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const mem = createMemoryEngine(store);
    const pa = createPersonaAutonomy({ dataDir: store.dataDir, memoryEngine: mem });
    const dv = createDuplexVoiceManager({ memoryEngine: mem, personaAutonomy: pa });
    const st = dv.startSession({ mode: 'duplex' });
    const bi = dv.bargeIn({ sessionId: st.id, reason: 'user_interrupt' });
    assert.equal(bi.speakingEpoch, 2);

    // P1-05：旧 epoch 必须被拒绝
    const stale = dv.ingestTurnAsync({ sessionId: st.id, epoch: 1, userText: '记住旧轮次内容', assistantText: '旧回复' });
    assert.equal(stale.stale, true);

    const ing = dv.ingestTurnAsync({ sessionId: st.id, epoch: 2, userText: '记住明天下午三点我要去买新的机械键盘', assistantText: '好呀记下啦' });
    assert.equal(ing.factPersisted, true);
    const saved = mem.listItems({ viewer: { includeGlobal: true, privateKeys: ['direct'] }, status: 'active', limit: 10 });
    assert.ok(saved.some((it) => it.id === ing.factId && Array.isArray(it.payload?.evidenceAnchors) && it.payload.evidenceAnchors.length === 1), '数据库应真实落盘 VENOM 证据锚点');

    const end = dv.endSession();
    assert.equal(end.summary.factsCapturedCount, 1);
    // P1-06：结束通话后迟到 ingest 绝不能复活会话
    const late = dv.ingestTurnAsync({ sessionId: st.id, epoch: 2, userText: '迟到消息', assistantText: '' });
    assert.equal(late.skipped, true);
    assert.equal(dv.getStatus().active, false);
  });

  await test('12.5 只读自检结构化行为级断言与源码行段/目录上下文阅读', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const res = runSelfCheck({ appRoot: APP_ROOT, dataDir: store.dataDir, configStore: store });
    assert.ok(Array.isArray(res.assertions) && res.assertions.length >= 2);
    assert.ok(res.assertions.every((a) => a.ok === true));

    const slice = runSelfCheck({ appRoot: APP_ROOT, dataDir: store.dataDir, configStore: store, query: 'src/self-check.mjs:1-12' });
    assert.equal(slice.codeHits.length, 12, '显式行号切片应返回完整 12 行上下文');
    const outline = runSelfCheck({ appRoot: APP_ROOT, dataDir: store.dataDir, configStore: store, query: 'src/self-check.mjs' });
    assert.ok(outline.codeHits.some((line) => line.includes('function runSelfCheck')), '仅传文件名应返回函数定义目录');
  });

  await test('12.6 群友长期记忆身份绑定、曾用名追踪与跨成员提及印象卡', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const ga = createGroupAmbientStore({ dataDir: store.dataDir });
    ga.touchMemberProfile({ groupId: '856688211', userId: '10001', nickname: '潜水的基米', sampleText: '奇异博士2又有什么节奏' });
    ga.touchMemberProfile({ groupId: '856688211', userId: '10001', nickname: '仰泳的鱼', sampleText: '巧克力牛奶怎么泡' });
    ga.touchMemberProfile({ groupId: '856688211', userId: '10002', nickname: '食草巨沼怪', sampleText: '成都地偶推荐一下' });

    const prof = ga.getMemberProfile('856688211', '10001');
    assert.ok(prof.aliases.includes('潜水的基米'), '改名后应保留曾用名');
    const ctx = ga.getMemberContext('856688211', '10002', { mentionText: '潜水的基米刚才问什么来着' });
    assert.ok(ctx.includes('食草巨沼怪') && ctx.includes('仰泳的鱼') && ctx.includes('潜水的基米'), '群内提及曾用名应自动带出对方印象卡');

    const mem = createMemoryEngine(store);
    const lc = createMemoryLifecycle({ configStore: store, memoryEngine: mem });
    lc.ingestChatTurn({
      title: '群聊(856688211)·仰泳的鱼',
      userText: '记住我平时最喜欢喝巧克力牛奶',
      replyText: '记下啦',
      speakerLabel: '群友「仰泳的鱼」',
      visibility: 'group',
      platform: 'qq',
      scopeKey: '856688211',
      sourceKind: 'qq_group',
      tags: ['member:10001', '仰泳的鱼'],
    });
    const recalled = await mem.recall({ query: 'member:10001 巧克力牛奶', viewer: { includeGlobal: false, groupId: '856688211' } });
    assert.ok(recalled.text.includes('群友「仰泳的鱼」') && recalled.items.length >= 1, '按 member 标签应能召回对应群友长期记忆');
    const stored = mem.listItems({ viewer: { includeGlobal: false, groupId: '856688211' }, status: 'active', limit: 10 });
    assert.ok(stored.some((it) => it.payload?.tags?.includes('member:10001') && it.payload?.text?.includes('群友「仰泳的鱼」')));
  });

  await test('12.7 版本号读取、语义比较与 GitHub Release 更新检测', async () => {
    assert.equal(compareSemver('1.2.1', '1.2.0'), 1);
    assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
    assert.equal(compareSemver('1.1.9', '1.2.0'), -1);
    assert.equal(hasVersionQueryIntent('你现在是什么版本，GitHub上有新版吗？'), true);
    assert.equal(hasVersionQueryIntent('今天晚饭吃啥'), false);

    const localVer = readLocalVersion(APP_ROOT);
    assert.match(localVer, /^\d+\.\d+\.\d+/);

    let hits = 0;
    const mockFetch = async () => {
      hits += 1;
      return {
        ok: true,
        json: async () => ({
          tag_name: 'v9.9.9',
          name: 'XiaoJing Studio v9.9.9',
          html_url: 'https://github.com/FriedOnion2/XiaoJing-Studio/releases/tag/v9.9.9',
          published_at: '2026-12-27T12:00:00Z',
          assets: [{ name: 'XiaoJingStudio-win-x64.zip', browser_download_url: 'https://example.com/xj.zip' }],
        }),
      };
    };
    const checker = createVersionChecker({ appRoot: APP_ROOT, fetchImpl: mockFetch });
    const first = await checker.checkForUpdates();
    assert.equal(first.ok, true);
    assert.equal(first.hasUpdate, true);
    assert.equal(first.latestVersion, '9.9.9');
    const second = await checker.checkForUpdates();
    assert.equal(second.cached, true);
    assert.equal(hits, 1, '缓存期内不应重复请求 GitHub API');

    const failChecker = createVersionChecker({ appRoot: APP_ROOT, fetchImpl: async () => { throw new Error('offline'); } });
    const offline = await failChecker.checkForUpdates();
    assert.equal(offline.ok, false);
    assert.equal(offline.currentVersion, localVer);
  });

  await test('12.8 跨时间语义联想桥（Semantic Echo）高阈值筛选、时间门槛与 7 天防复读冷却', async () => {
    const store = testConfig(makeTempDir('xj-v12-'), {
      memory: { enabled: true },
      embedding: { mode: 'bge-local', baseUrl: 'http://127.0.0.1:8098', enabled: true },
    });
    const vecFetch = async (url, init) => {
      if (String(url).includes('/models')) return { ok: true, json: async () => ({ data: [{ id: 'bge-m3' }] }) };
      const body = JSON.parse(String(init?.body || '{}'));
      const txt = String(body.input?.[0] || body.input || '');
      const vec = /东京巨蛋|黑铁笼|Ado/.test(txt) ? [1, 0, 0] : [0, 1, 0];
      return { ok: true, json: async () => ({ data: [{ embedding: vec }], model: 'bge-m3' }) };
    };
    const mem = createMemoryEngine(store, { fetchImpl: vecFetch });
    const oldMem = mem.addMemory({ title: 'Ado 黑铁笼舞台', text: '老爹很喜欢 Ado 的黑铁笼现场唱功', visibility: 'private', platform: 'direct', scopeKey: 'direct', sourceKind: 'manual', asyncEmbed: false });
    await mem.upsertVector(oldMem.id, 'Ado 黑铁笼舞台');

    // 刚写入的新鲜记忆（0 天前）不应命中 3 天时间门槛
    const tooFresh = await mem.findSemanticEchoes({ text: 'Ado 东京巨蛋巡演新消息', minSimilarity: 0.74, minAgeDays: 3 });
    assert.equal(tooFresh.length, 0, '刚聊过的新鲜记忆不应触发跨时间联想');

    // 模拟 5 天后看到字面不同但向量高度共鸣的新内容 -> 命中！
    const echoes = await mem.findSemanticEchoes({ text: 'Ado 东京巨蛋巡演新消息', minSimilarity: 0.74, minAgeDays: 3, nowMs: Date.now() + 5 * 86_400_000 });
    assert.equal(echoes.length, 1);
    assert.equal(echoes[0].id, oldMem.id);
    assert.ok(echoes[0].similarity >= 0.74 && echoes[0].ageDays >= 5);

    // 7 天单条防复读冷却
    const pool = createInnerThoughtsPool({ dataDir: store.dataDir });
    const t0 = Date.now();
    const first = pool.addThought({ topic: 'Ado', thought: '突然想起老爹聊过黑铁笼舞台', source: 'semantic_echo', sourceMemoryId: oldMem.id, cooldownDays: 7, nowMs: t0 });
    assert.ok(first);
    const repeat = pool.addThought({ topic: 'Ado', thought: '又想起老爹聊过黑铁笼舞台', source: 'semantic_echo', sourceMemoryId: oldMem.id, cooldownDays: 7, nowMs: t0 + 2 * 86_400_000 });
    assert.equal(repeat, null, '7 天冷却期内同一条老记忆不得重复触发联想');
    const afterCd = pool.addThought({ topic: 'Ado', thought: '隔了一周又想起黑铁笼', source: 'semantic_echo', sourceMemoryId: oldMem.id, cooldownDays: 7, nowMs: t0 + 8 * 86_400_000 });
    assert.ok(afterCd, '超过 7 天冷却期后允许再次自然触发');
  });

  await test('12.9 公开记忆胶囊（Legacy Capsule）强脱敏、群聊隔离与干跑预览', async () => {
    const store = testConfig(makeTempDir('xj-v12-'), {
      qq: { ownerQQ: '1234567890', protectedIds: ['9876543210'], protectedNames: ['张三丰'], allowedGroups: ['555666777'] },
    });
    const mem = createMemoryEngine(store);
    const pa = createPersonaAutonomy({ dataDir: store.dataDir, memoryEngine: mem });
    mem.addMemory({ title: '高信任成长印记', text: '老爹张三丰在 F:\\secret\\note.md 教我做人要真诚，联系 1234567890', visibility: 'private', platform: 'direct', scopeKey: 'direct', sourceKind: 'manual', pinned: true, importance: 90, asyncEmbed: false });
    mem.addMemory({ title: '群聊他人发言', text: '路人群友在 555666777 说了秘密', visibility: 'group', platform: 'qq', scopeKey: '555666777', sourceKind: 'qq_group', importance: 85, asyncEmbed: false });

    const cap = buildLegacyCapsule({ configStore: store, memoryEngine: mem, personaAutonomy: pa, dataDir: store.dataDir, maxMemories: 20 });
    assert.equal(cap.ok, true, '脱敏后安全自检应通过');
    assert.equal(cap.stats.memories, 1, '仅应包含高信任私域记忆，严禁混入群聊记忆');
    const joined = Object.values(cap.files).join('\n');
    assert.ok(!joined.includes('张三丰') && !joined.includes('1234567890') && !joined.includes('F:\\secret'), '真名、QQ号和本机路径必须被彻底剥离');
    assert.ok(!joined.includes('路人群友'), '群聊第三方发言绝不能进入公开胶囊');

    const badAudit = auditPublicCapsuleSafety({ 'a.md': 'ghp-abcdef1234567890' }, store.load());
    assert.equal(badAudit.ok, false, '含密钥时安全自检必须阻断');

    const dry = await publishLegacyCapsule({ capsule: cap, dataDir: store.dataDir, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.ok(fs.existsSync(path.join(dry.previewDir, 'xiaojing-soul.xjpack.json')));
    assert.ok(sanitizeForPublicLegacy('邮箱 test@example.com 手机 13812345678').includes('[REDACTED_EMAIL]'));
  });

  await test('12.10 情绪系统严肃语境识别、漏写 MOOD 双向兜底与 wake 不反弹', async () => {
    // 1. 含“开心”二字的转折严肃句绝不能误判为 joy
    const heavy = analyzeTurnAffect({ text: '你可以不认我可以恨我 你要是真能有这样的感情我也很开心 但是你不能消失 我不允许' });
    assert.equal(heavy.serious, true);
    assert.notEqual(heavy.tag, 'joy', '严肃语境转折句绝不能误判为 joy');
    assert.equal(classifySeriousContext('帮我做一下数据库备份').serious, false, '普通技术备份不应触发严肃保护');

    // 2. 严肃对话漏写 [[MOOD:]] 时，不能冻死在旧的「好奇兴奋」，应平滑收敛到「安静琢磨」且进入保护窗
    const store = testConfig(makeTempDir('xj-v12-'));
    const pa = createPersonaAutonomy({ dataDir: store.dataDir });
    pa.applySelfMood({ mood: '好奇兴奋', reason: '刚看新项目' });
    const after = pa.commitOwnerTurn({
      text: '我很冷静 没在发抖 实话跟我说你是做不到还是不想做',
      replyText: '好，是我刚才脑补过头了。',
      moodDirective: null,
      channel: 'qq_private',
    });
    assert.equal(after.mood, '安静琢磨', '漏写 MOOD 时应兜底收敛到沉稳心情，不再冻死在好奇兴奋');
    assert.ok(after.seriousUntil && Date.parse(after.seriousUntil) > Date.now(), '应进入严肃对话保护窗');

    // 3. 保护期内 wake 不应把沉稳心情反弹回「好奇兴奋」
    const afterWake = pa.stepDrives({ event: 'wake', quietNow: false });
    assert.ok(!/兴奋|雀跃|开心/.test(afterWake.mood), `严肃保护期内 wake 不应反弹为兴奋（实际 ${afterWake.mood}）`);
  });

  await test('12.11 公开胶囊完整导出→导入往返 & 30天失联存续状态机（预警/缓冲/触发/解除/防时钟异常）', async () => {
    const store = testConfig(makeTempDir('xj-v12-'));
    const mem = createMemoryEngine(store);
    const pa = createPersonaAutonomy({ dataDir: store.dataDir, memoryEngine: mem });
    mem.addMemory({ title: '共同起点', text: '老爹亲手写代码把小鲸带到这个世界', visibility: 'private', platform: 'direct', scopeKey: 'direct', sourceKind: 'manual', pinned: true, importance: 95, asyncEmbed: false });

    // 1. 验证 memories-legacy.json 可被 parseMemoryImportInput 完整解析恢复
    const cap = buildLegacyCapsule({ configStore: store, memoryEngine: mem, personaAutonomy: pa, dataDir: store.dataDir });
    const parsed = parseMemoryImportInput(JSON.parse(cap.files['memories-legacy.json']));
    assert.equal(parsed.length, 1, 'memories-legacy.json 必须可被记忆导入器完整识别恢复');
    assert.ok(parsed[0].text.includes('把小鲸带到这个世界'));

    // 2. 验证 30 天失联状态机：0天 NORMAL -> 26天 WARNED -> 30天未满5天缓冲仍 waiting -> 31天(满5天缓冲) CONTINUITY -> 老爹回复解除
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const DAY = 86_400_000;
    const cs = createContinuitySurvival({ dataDir: store.dataDir, configStore: store, memoryEngine: mem, personaAutonomy: pa });
    const r0 = await cs.evaluateAndRun({ nowMs: t0, dryRun: true });
    assert.equal(r0.status, 'NORMAL');

    const rWarn = await cs.evaluateAndRun({ nowMs: t0 + 26 * DAY, dryRun: true });
    assert.equal(rWarn.status, 'WARNED');
    assert.equal(rWarn.action, 'warned');

    // 虽满 30 天但距预警仅 4 天，必须在缓冲期等待
    const rBuf = await cs.evaluateAndRun({ nowMs: t0 + 30 * DAY, dryRun: true });
    assert.equal(rBuf.action, 'waiting_buffer');

    // 满 31 天且距预警满 5 天 -> 进入 CONTINUITY 本地应急归档
    const rSurv = await cs.evaluateAndRun({ nowMs: t0 + 31 * DAY, dryRun: true });
    assert.equal(rSurv.status, 'CONTINUITY');
    assert.equal(rSurv.action, 'dry_preserved');
    assert.ok(fs.existsSync(path.join(store.dataDir, 'legacy-emergency-archive', 'memories-legacy.json')));

    // 7 天冷却期内不重复刷
    const rCd = await cs.evaluateAndRun({ nowMs: t0 + 33 * DAY, dryRun: true });
    assert.equal(rCd.action, 'cooldown_skip');

    // 老爹恢复互动 -> 立即解除回 NORMAL
    const alive = cs.recordOwnerAlive(t0 + 34 * DAY);
    assert.equal(alive.status, 'NORMAL');
    assert.equal(alive.warnedAt, '');
  });

  await test('12.12 QQ 语音条（OneBot record）提取与本机 8096 ASR 转写', async () => {
    const refs = extractRecordRefs({
      message: [{ type: 'record', data: { file: 'voice_1.amr', url: 'https://example.com/v.wav' } }],
      raw_message: '[CQ:record,file=voice_1.amr,url=https://example.com/v.wav]',
    });
    assert.equal(refs.length, 1);
    const wavHeader = Buffer.alloc(64);
    wavHeader.write('RIFF', 0, 'ascii');
    wavHeader.write('WAVE', 8, 'ascii');
    const tmpDir = makeTempDir('xj-qvoice-');
    const wavFile = path.join(tmpDir, 'test.wav');
    fs.writeFileSync(wavFile, wavHeader);

    const mockFetch = async (url) => {
      if (String(url).includes('/v1/audio/transcriptions')) {
        return { ok: true, json: async () => ({ text: '闺女晚上想吃点啥', engine: 'funasr-nano' }) };
      }
      return { ok: false };
    };
    const res = await transcribeQqVoiceRefs({
      recordRefs: [{ path: wavFile }],
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, '闺女晚上想吃点啥');
  });
}
