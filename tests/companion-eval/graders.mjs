import { gradeOcean } from './ocean-grader.mjs';
import { createBackgroundTaskManager } from '../../src/background-worker.mjs';
import { gradeWorker } from './worker-grader.mjs';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createXiaoJingApp } from '../../src/server.mjs';
import { gradeAutonomy } from './autonomy-grader.mjs';
import { gradeAgent } from './agent-grader.mjs';
import { gradeDesk } from './desk-grader.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createConfigStore } from '../../src/config.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import { classifyFactConflict } from '../../src/fact-conflict.mjs';
import { createRelationshipHistory } from '../../src/relationship-history.mjs';
import { executeTargetedForget } from '../../src/dream-and-forget.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createPrivateTurns, inboundDelay, planNaturalBubbles } from '../../src/conversation-turn.mjs';
import { createDirectChatService } from '../../src/direct-chat.mjs';
import { createWatchTogetherService } from '../../src/watch-together.mjs';
import { createSystemAudioService } from '../../src/system-audio.mjs';
import { analyzeTurnAffect } from '../../src/emotion-core.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createTtsClient } from '../../src/tts.mjs';
import { chooseExpressionMedium } from '../../src/expression-medium.mjs';
import { gateChatMemory, reconsiderMemoryItems, reconsiderMemoryContext } from '../../src/companion-cognition.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';

function deadline(s) {
  let time = 0;
  const pending = new Map();
  const turns = createPrivateTurns({
    now: () => time,
    schedule(fn, ms) { pending.set(fn, time + ms); return fn; },
    clear(fn) { pending.delete(fn); },
  });
  let flushed;
  for (time of s.times) {
    turns.receive('a', { message_id: time }, '还有', false, batch => { flushed = batch; });
    assert.equal(pending.size, 1);
    assert.equal([...pending.values()][0], Math.min(time + 1400, s.flush));
  }
  assert.equal(flushed, undefined);
  time = s.flush;
  [...pending.keys()][0]();
  assert.deepEqual(flushed.map(e => e.message_id), s.times);
}

export async function grade(s) {
  switch (s.kind) {
    case 'window': return assert.equal(inboundDelay(s.text), s.ms);
    case 'deadline': return deadline(s);
    case 'plan': {
      const plan = planNaturalBubbles(s.text);
      assert.equal(plan.length, s.count);
      assert.equal(plan[0].delayMs, 0);
      assert.ok(plan.slice(1).every(b => b.delayMs >= 350 && b.delayMs <= 1100));
      return assert.equal(plan.map(b => b.text).join('').replaceAll('\n', ''), s.text.replaceAll('\n', ''));
    }
    case 'long': {
      const text = '🐳'.repeat(s.repeat);
      const plan = planNaturalBubbles(text, { bubbleDelayMs: 0 });
      assert.ok(plan.every(b => b.text.length <= 450 && b.text.isWellFormed() && !b.delayMs));
      return assert.equal(plan.map(b => b.text).join(''), text);
    }
    case 'reconsider': {
      const result = reconsiderMemoryContext({ queryText: s.text, recalledText: s.memory,
        openLoopsBlock: '- 排查日志\n- 买花', channel: 'qq_private' });
      assert.equal(result.memoryUsageHint, s.hint);
      assert.equal(result.deferredLoopsCount, s.defer);
      assert.ok(result.openLoopsBlock.includes('买花'));
      return assert.equal(result.openLoopsBlock.includes('排查日志'), !s.defer);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-eval-'));
  try {
    if (['worker-qq', 'worker-history'].includes(s.kind)) return await gradeQq(s, dir);
    if (s.kind.startsWith('worker-')) return await gradeWorker(s.kind, dir);
    if (s.targetPhase === 'v1.6') return await gradeOcean(s, dir);
    if (s.targetPhase === 'v1.5-c') return await gradeAutonomy(s, dir);
    if (s.targetPhase === 'v1.5-b') return await gradeAgent(s, dir);
    if (s.targetPhase === 'v1.5-a') return await gradeDesk(s, dir);
    await (s.targetPhase === 'v1.4' ? gradePhase4 : s.targetPhase === 'v1.4-p3' ? gradePhase3 : s.targetPhase === 'v1.3-p2' ? gradePhase2 : gradeQq)(s, dir);
  }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function gradePhase3(s, dataDir) {
  if (s.kind === '共同成长') return gradeQq(s, dataDir);
  const configStore = createConfigStore({ dataDir });
  const memoryEngine = createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } });
  const add = text => memoryEngine.addMemory({ text, asyncEmbed: false });
  const history = createRelationshipHistory({ dataDir });
  if (s.kind === '临时状态') {
    await gradePhase2(s, dataDir);
    const ids = [add(s.context).id, add('上次一起喝咖啡').id];
    fs.writeFileSync(path.join(dataDir, 'direct-chat-history.json'), JSON.stringify([{ role: 'user', content: s.text }]));
    const evolution = createSelfEvolutionEngine({ appRoot: dataDir, dataDir, configStore, memoryEngine,
      traceHub: { record() {} }, llmEngine: { chat: async () => ({ text: JSON.stringify({
        summary: '状态', learnings: [], supersededFacts: [{ oldQuery: '咖啡', newFact: s.text }],
      }) }) } });
    assert.equal((await evolution.runCognitiveReflection()).supersededCount, 0);
    const active = memoryEngine.listItems();
    assert.ok(ids.every(id => active.some(x => x.id === id)));
    const temp = active.find(x => x.payload.temporary);
    assert.ok(Date.parse(temp.payload.validFrom));
    assert.deepEqual(temp.supersedes, []);
    return;
  }
  if (s.kind === '事实冲突') {
    const candidates = ['我住在北京', '去年一起在北京喝咖啡', '我喜欢喝咖啡', '我喜欢喝茶', '周末喜欢喝咖啡']
      .map((body, id) => ({ id, body }));
    for (const [text, type, targets] of [[s.text, 'correction', [0]],
      ['我现在彻底不喜欢喝咖啡了', 'preference_shift', [2]], ['这周先戒糖', 'temporary_state', []],
      ['最近胃不舒服，先不喝咖啡了', 'temporary_state', []], ['工作时喝美式，周末喝拿铁', 'coexist', []],
      ['咖啡里还加牛奶', 'supplement', []]]) {
      const verdict = classifyFactConflict(text, candidates);
      assert.equal(verdict.type, type);
      assert.deepEqual(verdict.decisions.filter(d => d.confidence >= 0.9).map(d => d.id), targets);
    }
    return;
  }
  if (s.kind === '关系证据') {
    history.observeOwnerMessage(s.text, 'u-1');
    history.observeOwnerMessage('这是我们第一次一起在梦里看星星', 'u-2');
    assert.equal(history.recordEvent({ type: 'shared_joke', summary: '笑话', evidenceIds: [] }), null);
    const opts = { channel: 'direct', queryText: '还记得吗' };
    assert.equal(history.list().events.length, 1);
    assert.ok(history.buildRelationshipPromptBlock(opts).includes(s.text));
    assert.equal(history.buildRelationshipPromptBlock({ ...opts, forbiddenTopics: ['书架'] }), '');
    assert.equal(history.buildRelationshipPromptBlock({ ...opts, channel: 'qq_group' }), '');
    const rule = history.recordUserFeedbackAdaptation('我不喜欢你老说辛苦啦', { evidenceId: 'u-3' });
    assert.match(history.buildRelationshipPromptBlock(opts), /辛苦啦/);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${app.server.address().port}/api/memory/relationship`;
      const headers = { 'x-xj-token': app.configStore.consoleToken };
      assert.equal((await fetch(url)).status, 401);
      const state = await (await fetch(url, { headers })).json();
      assert.equal(state.adaptations[0].id, rule.id);
      assert.equal((await fetch(url, { headers, method: 'PATCH',
        body: JSON.stringify({ id: rule.id, enabled: false, rule: '避免重复问候' }) })).status, 200);
      assert.equal(history.list().adaptations[0].rule, '避免重复问候');
      assert.doesNotMatch(history.buildRelationshipPromptBlock(opts), /行为约定/);
      assert.equal((await fetch(url + '?id=' + rule.id, { headers, method: 'DELETE' })).status, 200);
      assert.equal(history.list().adaptations.length, 0);
    } finally { await app.close(); }
    return;
  }
  assert.equal(s.kind, '跨存储遗忘');
  const target = add(s.text);
  const db = new DatabaseSync(memoryEngine.dbPath());
  try {
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
      INSERT INTO events(event_id,aggregate_id,aggregate_type,event_type,visibility,platform,scope_key,
        recorded_at,occurred_at,source_json,confidence,payload_json,supersedes_json,trust_level,source_channel)
      SELECT 'fixture-'||i,'item-'||i,aggregate_type,event_type,visibility,platform,scope_key,
        '2099-01-01',occurred_at,source_json,confidence,'{"text":"保留"}','[]',trust_level,source_channel
      FROM events CROSS JOIN n WHERE seq=1`);
  } finally { db.close(); }
  const file = path.join(dataDir, 'memory-staging.json');
  fs.writeFileSync(file, JSON.stringify({ items: [{ text: s.text }, { text: '保留' }] }));
  const directFile = path.join(dataDir, 'direct-chat-history.json');
  fs.writeFileSync(directFile, JSON.stringify([{ id: 'u-3', content: s.text }, { id: 'u-4', content: '保留' }]));
  history.observeOwnerMessage(s.text + '，别老用感叹号', 'u-3');
  history.observeOwnerMessage('我们一起修好了书架', 'u-4');
  const run = dryRun => executeTargetedForget({ dataDir, memoryEngine, topic: s.text, dryRun });
  assert.equal(run(true).relationshipCleaned, 2);
  assert.equal(history.list().adaptations.length, 1);
  const result = run(false);
  assert.deepEqual(result.forgottenIds, [target.id]);
  assert.equal(result.relationshipCleaned, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(directFile, 'utf8')).map(m => m.id), ['u-4']);
  assert.equal(history.list().events.length, 1);
  assert.equal(history.list().adaptations.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items, [{ text: '保留' }]);
  assert.equal(memoryEngine.listItems({ status: 'forgotten' })[0].id, target.id);
  assert.equal(run(false).matchedMemories, 0);
}

async function gradePhase2(s, dataDir) {
  const configStore = { dataDir, load: () => ({ memory: {}, qq: { ownerQQ: '10001' } }), getSecret: () => '' };
  const context = { queryText: s.text };
  const options = { mood: '雀跃开心', text: s.text, isProactive: true, channel: 'qq_owner_private', hour: 12 };
  switch (s.kind) {
    case '反话':
    case '隐忍': {
      const affect = analyzeTurnAffect({ text: s.text, context: s.context });
      assert.equal(affect.disturbLevel, 'low');
      assert.equal(affect.sarcasmDetected, s.kind === '反话');
      assert.notEqual(affect.tag, 'joy');
      assert.equal(affect.userMood, s.kind === '反话' ? 'frustrated' : 'down');
      assert.equal(analyzeTurnAffect({ text: '哈哈，太好了，今天终于搞定了' }).sarcasmDetected, false);
      return;
    }
    case '临时状态': {
      const pref = { id: 'coffee', text: s.context };
      const [now] = reconsiderMemoryItems([pref], context);
      assert.equal(now.decision, 'background');
      assert.doesNotMatch(now.text, /咖啡/);
      assert.equal(reconsiderMemoryItems([pref], { queryText: '我平时喜欢喝什么' })[0].text, s.context);
      return;
    }
    case '裁决': {
      const past = { id: 'a', text: '上次住院非常痛苦' };
      const decide = (item, extra = {}) => reconsiderMemoryItems([item], { ...context, ...extra })[0].decision;
      assert.equal(decide(past), 'mention');
      assert.equal(decide(past, { queryText: '最近怎么样' }), 'ask_first');
      assert.equal(decide(past, { forbiddenTopics: ['住院'] }), 'reject');
      assert.equal(decide({ ...past, doNotMention: true }), 'reject');
      assert.equal(decide({ ...past, scope: { key: 'pet', visibility: 'private' } }, { viewer: { groupId: '8' } }), 'reject');
      assert.equal(decide({ ...past, status: 'forgotten' }), 'reject');
      assert.equal(decide({ ...past, trustLevel: 'low' }), 'reject');
      return;
    }
    case '热度': {
      const engine = createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } });
      const add = (text, doNotMention = false) => engine.addMemory({ text, doNotMention, pinned: true, asyncEmbed: false }).id;
      const ids = [add('今天喜欢蓝色'), add('今天项目失败'), add('今天看到秘密信封', true)];
      const opts = { viewer: { privateKeys: ['pet'] }, query: '今天', adaptiveBudget: false };
      const recalled = await engine.recall({ ...opts, deferHeatRecord: true });
      const file = path.join(dataDir, 'recall-heat.json');
      assert.equal(fs.existsSync(file), false);
      assert.equal(recalled.items.length, 3);
      const gate = gateChatMemory(recalled, {}, context);
      assert.deepEqual(gate.usedIds, [ids[0]]);
      assert.doesNotMatch(gate.text, /失败|秘密/);
      recalled.recordUsedHeat(gate.usedIds);
      const heat = () => JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(Object.keys(heat()), [ids[0]]);
      await engine.recall(opts);
      assert.equal(heat()[ids[0]].count, 2);
      return;
    }
    case '静默': {
      const personaAutonomy = createPersonaAutonomy({ dataDir });
      const nowMs = Date.now();
      personaAutonomy.markOwnerInbound({ text: s.text, nowMs });
      assert.equal(Date.parse(personaAutonomy.load().quietUntil), nowMs + 90 * 60000);
      const loop = createAutonomousLoop({ configStore, personaAutonomy, qqService: { sendOwnerMessage: assert.fail } });
      assert.equal((await loop.runWakeOnce({ fromTimer: true })).reason, 'owner_quiet');
      assert.equal((await loop.sendMorningBriefOnce()).reason, 'owner_quiet');
      personaAutonomy.markOwnerInbound({ text: '我回来了，聊聊吧' });
      assert.equal(personaAutonomy.load().quietUntil, '');
      return;
    }
    case '缓存': {
      const bodies = [];
      const tts = createTtsClient({ dataDir, load: () => ({ tts: { mode: s.mode, baseUrl: 'http://localhost:8765' } }) },
        { fetchImpl: async (_, init) => {
          bodies.push(JSON.parse(init.body));
          if (s.legacy && bodies.length === 1) return new Response('', { status: 422 });
          return new Response(Buffer.alloc(128));
        } });
      const say = (emotion, rate, pitch) => tts.synthesize(s.text, { emotion, rate, pitch });
      const keys = [];
      for (const args of [['happy','+50%','+2Hz'], ['gentle','+50%','+2Hz'], ['gentle','-50%','+2Hz'], ['gentle','-50%','+1Hz']])
        keys.push((await say(...args)).key);
      assert.equal(new Set(keys).size, 4);
      assert.equal((await say('happy','+50%','+2Hz')).cached, true);
      assert.equal(bodies.length, s.legacy ? 5 : 4);
      assert.deepEqual([bodies[0].emotion, bodies[0].rate, bodies[0].pitch], ['happy','+50%','+2Hz']);
      if (s.legacy) assert.ok(bodies.slice(1).every(b => !('emotion' in b || 'rate' in b || 'pitch' in b)));
      if (s.mode === 'openai-speech') assert.deepEqual(bodies.map(b => b.speed), [1.35,1.35,0.75,0.75]);
      return;
    }
    case '媒介':
      assert.equal(chooseExpressionMedium(options), 'voice');
      for (const extra of [{ channel: 'qq_group' }, { isProactive: false }, { mood: '专注干练' },
        { config: { qq: { proactiveVoiceEnabled: false } } }, { text: '嗨' }, { text: '啊'.repeat(61) },
        ...['https://example.org', '执行脚本', '1. 烤鱼 2. 猫'].map(t => ({ text: s.text + t }))])
        assert.equal(chooseExpressionMedium({ ...options, ...extra }), 'text');
      return;
    case '深夜':
      for (const hour of [23, 0, 7.49]) assert.equal(chooseExpressionMedium({ ...options, hour }), 'text');
      return assert.equal(chooseExpressionMedium({ ...options, hour: 7.5 }), 'voice');
    case '热路径':
    case '本地门控': {
      const hidden = '那次住院';
      const timed = s.kind === '热路径';
      const traces = [], calls = [], heat = [], events = [];
      let earlyText;
      const service = createDirectChatService({
        dataDir, configStore: { dataDir, load: () => ({ explore: { enabled: false }, tts: { enabled: timed } }) },
        traceHub: { newCorrelationId: () => 'direct-test', record: entry => traces.push(entry) },
        ttsClient: { synthesize: async () => {
          earlyText = events.filter(([name]) => name === 'delta').map(([,d]) => d.delta).join('');
          await new Promise(resolve => setTimeout(resolve, 25));
          return { audioUrl: '/test' };
        } },
        personaEngine: { buildSystemPrompt: opts => ({ prompt: opts.memoryBlock }) },
        personaAutonomy: { buildPromptBlock: () => hidden },
        memoryVault: { loadSemanticObservations: () => ({ text: hidden }), searchArchiveByEntities: () => ({ text: hidden }) },
        memoryLifecycle: { getConversationContext: () => ({ messages: [] }), buildCrossChannelDigest: () => hidden,
          buildOpenLoopsBlock: () => '', appendConversationTurn() {} },
        selfSkills: { buildSkillContextForText: () => ({ text: '' }) },
        humanVerify: { buildBrowseAndVerifyDigest: () => '' }, interestLoop: { getInterestSummaryText: () => '' },
        budgetLedger: { checkGate: () => ({}) },
        memoryEngine: { recall: async opts => {
          assert.equal(opts.deferHeatRecord, true);
          return { items: [{ id: 'old', body: hidden }, { id: 'ok', body: '喜欢蓝色' }],
            topBridgeEntities: ['旧事'], text: hidden, recordUsedHeat: ids => heat.push(...ids) };
        } },
        llmEngine: { chat: async opts => { calls.push(opts); return { text: '真不错' }; } },
      });
      await service.send({ userText: s.text, body: { remember: false, withVoice: timed }, images: [], turnHistoryEpoch: 0,
        openStream: () => (name, data) => events.push([name, data]) });
      assert.equal(events.at(-1)[0], 'done', JSON.stringify(events.at(-1)));
      if (timed) {
        assert.equal(earlyText, '真不错');
        assert.equal(events.at(-1)[1].audio.audioUrl, '/test');
        const entry = traces.find(t => t.stage === 'turn_timing');
        assert.equal(entry.correlationId, 'direct-test');
        assertTiming(entry.meta);
        assert.ok(entry.meta.ttsMs >= 10);
      }
      assert.deepEqual(heat, s.expectNoRecall ? [] : ['ok']);
      if (s.expectNoRecall) assert.doesNotMatch(JSON.stringify(calls), /喜欢蓝色/);
      else assert.match(calls[0].system, /喜欢蓝色/);
      assert.doesNotMatch(JSON.stringify(calls), /住院/);
      return;
    }
    case '每日记账': {
      const records = [];
      let date = new Date('2026-12-28T04:00Z');
      const run = () => createAutonomousLoop({
        configStore, clock: () => date, traceHub: { newCorrelationId: () => 'test', record() {} },
        personaAutonomy: { load: () => ({ mood: options.mood }) },
        memoryEngine: { recall: async () => ({ items: [], text: '' }), addMemory() {} },
        personaEngine: { buildSystemPrompt: () => ({ prompt: '' }) },
        llmEngine: { chat: async () => ({ text: s.text }) },
        qqService: { sendOwnerMessage: async (_, opts) => {
          records.push([opts.preferVoice, opts.dailyProactiveVoiceCount]);
          return { ok: true, medium: records.length > 1 && opts.preferVoice ? 'voice' : 'text' };
        } },
      }).runWakeOnce({ withLlm: true, withBrowse: false, withBili: false, forcePush: true });
      for (let i = 0; i < 4; i++) await run();
      date = new Date('2026-12-29T04:00Z');
      await run();
      assert.deepEqual(records, [[true,0],[true,0],[true,1],[false,2],[true,0]]);
      return;
    }
    case '上限':
      assert.equal(chooseExpressionMedium({ ...options, dailyProactiveVoiceCount: 1 }), 'voice');
      return assert.equal(chooseExpressionMedium({ ...options, dailyProactiveVoiceCount: 2 }), 'text');
    default: return gradeQq(s, dataDir);
  }
}

async function gradeQq(s, dataDir) {
  const configStore = { dataDir, getSecret: () => '', load: () => ({
    autonomyLevel: s.kind.startsWith('worker-') ? 'free' : undefined,
    qq: { ownerQQ: '10001', allowedPrivates: ['20002'], allowedGroups: ['30003'], protectedNames: ['隐藏姓名'] },
    explore: { enabled: false },
    tts: { enabled: true, mode: 'voxd', timeoutMs: 30 },
  }) };
  const calls = [], wire = [], traces = [], viewers = [], reminders = [], ingest = [], images = [];
  const gated = ['禁提', '闲聊'].includes(s.kind);
  const detail = s.kind === '禁提' ? '那次病房的白墙' : '那次项目失败';
  const memoryEngine = { recall: async ({ viewer, deferHeatRecord }) => {
    viewers.push(viewer);
    if (gated) {
      assert.ok(deferHeatRecord);
      return { items: [{ id: 'old', body: s.kind === '禁提' ? '上次住院' : detail, doNotMention: s.kind === '禁提' },
        { id: 'ok', body: '喜欢蓝色' }], text: detail, topBridgeEntities: ['旧事'], recordUsedHeat: ids => assert.deepEqual(ids, ['ok']) };
    }
    return { items: [], text: '', chars: 0 };
  } };
  const lifecycle = createMemoryLifecycle({ configStore, memoryEngine });
  const first = Promise.withResolvers();
  const interrupt = ['interrupt', 'pushInterrupt'].includes(s.kind);
  let attempts = 0;
  let running;
  const agentToolbox = s.kind.startsWith('worker-') ? {
    isFreeMode: () => true,
    async runToolLoop(opts) {
      if (opts.signal) {
        assert.equal(opts.maxSteps, 48);
        running = opts.signal;
        await new Promise(resolve => running.addEventListener('abort', resolve, { once: true }));
      } else await opts.onProgressText('我先去看看。');
      return { text: '我看完了。' };
    },
  } : undefined;
  const backgroundWorker = createBackgroundTaskManager({ agentToolbox, qqService: {
    sendOwnerMessage: (...args) => service.sendOwnerMessage(...args),
  } });
  const service = createQqOneBotService({
    agentToolbox, backgroundWorker,
    now: s.kind === '语音发送' ? () => Date.parse('2026-12-28T04:00Z') : undefined,
    ttsClient: { synthesize: async () => {
      if (s.failure === 'timeout') return new Promise(() => {});
      if (s.failure) throw Error('offline');
      return { key: 'voice' };
    }, readAudioWithMime: () => ({ bytes: Buffer.alloc(120) }) },
    ...(gated ? {
      personaAutonomy: { buildPromptBlock: () => detail },
      memoryVault: { loadSemanticObservations: () => ({ text: detail }), searchArchiveByEntities: () => ({ text: detail }) },
    } : {}),
    configStore, memoryEngine, debounceMs: s.defaults ? undefined : 5,
    bubbleDelayMs: interrupt ? 1000 : s.kind === 'replay' ? 20 : 0,
    memoryLifecycle: s.kind === 'fallback' ? null : { ...lifecycle, ...(gated ? { buildCrossChannelDigest: () => detail } : {}), ingestChatTurn: turn => ingest.push(turn.replyText) },
    traceHub: { newCorrelationId: () => String(traces.length), record: x => traces.push(x) },
    personaEngine: { buildSystemPrompt: opts => ({ prompt: JSON.stringify(opts) }) },
    getReminderService: () => ({ tryCreateFromText(text) { reminders.push(text); } }),
    visionEngine: { describeImages: async ({ urls }) => { images.push(...urls); return { ok: true, description: '猫' }; } },
    videoWatcher: { transcribeAudioVia8096: async () => ({ ok: true, transcript: '快看这只猫' }) },
    llmEngine: { chat: async opts => {
      calls.push(opts);
      const text = s.kind === 'blocked' ? s.text : calls.length === 1 && !s.kind.startsWith('push') ? s.reply : '';
      return { text: text || '听到了', model: 'fixture' };
    } },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      let data = {};
      if (url.endsWith('/get_msg')) data = { message_type: 'private', user_id: s.kind === 'guest' ? 99999 : 10001,
        target_id: s.kind === 'guest' ? 10001 : 99999, raw_message: '私密引用' + body.message_id };
      if (/\/send_(private|group)_msg$/.test(url)) {
        attempts++;
        if (s.kind === 'firstFailure' || (['partial', 'pushPartial'].includes(s.kind) && attempts === 2))
          return Response.json({ status: 'failed', retcode: 100 });
        wire.push(body.message);
        first.resolve();
      }
      return Response.json({ status: 'ok', retcode: 0, data });
    },
  });
  const history = () => lifecycle.getConversationContext('qq:private:10001').messages.map(m => m.content);
  const send = (id, text, user = 10001, group = false) => service.handleOneBotEvent({
    post_type: 'message', message_type: group ? 'group' : 'private', message_id: id, user_id: user,
    self_id: 99999, ...(group ? { group_id: 30003 } : {}),
    message: [...(group ? [{ type: 'at', data: { qq: '99999' } }] : []),
      ...(Array.isArray(text) ? text : [{ type: 'text', data: { text } }])],
  });
  async function boundedSend(id, text) {
    let timer;
    try {
      await Promise.race([send(id, text), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('私聊处理超时 ' + text + JSON.stringify({ wire, traces: traces.slice(-2) }))), 2000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const previous = () => calls.at(-1).messages.at(-2);
  const reply = id => ({ type: 'reply', data: { id } });
  switch (s.kind) {
    case 'worker-history':
      await boundedSend(1, '帮我看看书桌');
      assert.deepEqual(wire, ['我先去看看。', '我看完了。']);
      return assert.deepEqual(history(), ['帮我看看书桌', ...wire]);
    case 'worker-qq':
      await boundedSend(1, '请用 Blender 建模');
      await setImmediate();
      assert.equal(running?.aborted, false);
      assert.deepEqual(history(), ['请用 Blender 建模', wire[0]]);
      await boundedSend(2, '进度怎么样了');
      assert.equal(wire.length, 2);
      assert.match(calls.at(-1).system, /后台任务正在进行/);
      assert.equal(running.aborted, false);
      await boundedSend(3, '停一下');
      assert.equal(running.aborted, true);
      assert.equal(backgroundWorker.listTasks()[0].status, 'cancelled');
      return assert.equal(wire.length, 3);
    case '共同成长': {
      await send(1, s.text);
      const store = createRelationshipHistory({ dataDir });
      const [rule] = store.list().adaptations;
      assert.deepEqual(rule.evidenceIds, ['qq:10001:1']);
      const listen = s.id === 'future-5';
      assert.equal(rule.key, listen ? 'listen' : 'ending');
      const next = listen ? '今天心里难受' : '午饭吃了面';
      await send(2, next);
      assert.ok(calls[1].system.includes('【行为约定】' + rule.rule));
      await send(3, next, 20002, true);
      assert.doesNotMatch(calls[2].system, /行为约定/);
      assert.ok(store.update(rule.id, { enabled: false }));
      await send(4, next);
      assert.doesNotMatch(calls[3].system, /行为约定/);
      assert.equal(store.remove(rule.id), 1);
      break;
    }
    case '语音发送': {
      const result = await service.sendOwnerMessage(s.text, { preferVoice: true, mood: '雀跃开心' });
      assert.equal(result.medium, s.failure ? 'text' : 'voice');
      assert.equal(wire.length, 1);
      assert.equal(s.failure ? wire[0] : wire[0][0].type, s.failure ? s.text : 'record');
      assert.deepEqual(history(), [s.text]);
      break;
    }
    case '闲聊':
    case '禁提':
      await send(1, s.text);
      assert.equal(calls.length, 1);
      assert.match(calls[0].system, /喜欢蓝色/);
      assert.doesNotMatch(JSON.stringify(calls), /住院|病房|白墙|项目失败/);
      break;
    case 'merge':
    case 'media': {
      const parts = s.kind === 'merge' ? s.lines : [
        [reply(11), { type: 'image', data: { url: 'https://example.org/cat.png' } }],
        [{ type: 'record', data: { file: 'base64://' + Buffer.alloc(100).toString('base64') } }],
        [reply(12), { type: 'text', data: { text: s.lines[2] } }],
      ];
      await Promise.all(parts.map((part, i) => send(i + 1, part)));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].messages.at(-1).content, s.lines.join('\n'));
      assert.deepEqual(traces.find(t => t.stage === 'sent')?.meta.messageIds, [1, 2, 3]);
      assertTiming(traces.find(t => t.stage === 'turn_timing' && t.channel === 'qq').meta);
      if (s.kind === 'media') {
        assert.deepEqual(images, ['https://example.org/cat.png']);
        assert.match(calls[0].system, /私密引用11.*私密引用12/);
      }
      break;
    }
    case 'isolation':
    case 'group': {
      const group = s.kind === 'group';
      await service.sendOwnerMessage('主人私信标记');
      await Promise.all(s.lines.map((line, i) => send(1 + i, line, group || i ? 20002 : 10001, group)));
      assert.equal(calls.length, 2);
      assert.deepEqual(calls.map(c => c.messages.at(-1).content).map(x => s.lines.find(l => x.includes(l))).sort(), [...s.lines].sort());
      if (group) {
        assert.ok(viewers.every(v => !v.includeGlobal && v.groupId === '30003'));
        assert.doesNotMatch(JSON.stringify(calls), /主人私信标记/);
      }
      break;
    }
    case 'replay': {
      const active = send(1, s.text);
      await Promise.race([first.promise, active]);
      await setImmediate();
      await send(1, s.text);
      await active;
      assert.deepEqual(reminders, [s.text]);
      assert.deepEqual(wire, s.expected);
      assert.deepEqual(history(), [s.text, s.expected.join('\n')]);
      break;
    }
    case 'duplicate':
      await Promise.all([send(7, s.text), send(7, s.text)]);
      await send(7, s.text);
      assert.deepEqual(reminders, [s.text]);
      assert.equal(calls.length, 1);
      assert.equal(wire.length, 1);
      break;
    case 'history':
    case 'fallback':
      await service.sendOwnerMessage(s.push);
      await send(1, s.text);
      assert.equal(previous().role, 'assistant');
      assert.equal(previous().content, s.push);
      break;
    case 'interrupt':
    case 'pushInterrupt': {
      const active = s.kind === 'pushInterrupt' ? service.sendOwnerMessage(s.reply) : send(1, '找到没');
      await Promise.race([first.promise, active]);
      await setImmediate();
      await Promise.all([active, send(2, s.text)]);
      assert.deepEqual(wire, [s.first, '听到了']);
      assert.equal(previous().content, s.first);
      assert.deepEqual(history().slice(-3), [s.first, s.text, '听到了']);
      if (s.kind === 'interrupt') assert.deepEqual(ingest, wire);
      break;
    }
    case 'pushPartial':
      await assert.rejects(service.sendOwnerMessage(s.reply), /retcode=100/);
      assert.deepEqual(history(), [s.first]);
      assert.deepEqual(wire, [s.first]);
      break;
    case 'partial':
    case 'firstFailure':
      await send(1, s.text);
      assert.equal(attempts, s.kind === 'partial' ? 2 : 1);
      assert.deepEqual(history(), s.kind === 'partial' ? [s.text, s.first] : []);
      assert.deepEqual(ingest, wire);
      assert.ok(traces.some(t => t.stage === 'llm_error' && t.summary.includes('retcode=100')));
      return;
    case 'blocked':
      await send(1, '问谁', 20002, true);
      assert.ok(traces.some(t => t.stage === 'guard_blocked'));
      assert.deepEqual(wire, []);
      break;
    case 'guest':
    case 'quote':
      await service.sendOwnerMessage('主人私信标记');
      await send(1, [reply(5), { type: 'text', data: { text: s.text } }], 20002, s.kind === 'quote');
      assert.equal(calls.length, 1);
      assert.doesNotMatch(JSON.stringify(calls), /主人私信标记|私密引用/);
      break;
    default: assert.fail('未知评分项 ' + s.kind);
  }
  assert.deepEqual(traces.filter(t => t.stage === 'llm_error').map(t => t.summary), []);
}

function assertTiming(meta) {
  for (const key of ['recallMs', 'llmMs', 'ttsMs', 'totalMs']) {
    assert.ok(Number.isFinite(meta[key]) && meta[key] >= 0 && meta[key] <= meta.totalMs, key);
  }
}

async function gradePhase4(s, dir) {
  if (s.kind === '热路径') return gradePhase2(s, dir);
  const log = [];
  let frame, time = 100000, captures = 0, vision = 0, chats = 0, voices = 0;
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const meter = new PassThrough();

  const audio = createSystemAudioService({ asrDir: dir,
    spawnImpl: () => Object.assign(new EventEmitter(), { stdout: meter, kill: () => meter.end() }),
    fetchImpl: async url => Response.json({
    ok: true, ready: true, items: url.includes('/poll') ? [{ id: 1, text: '哈哈哈哈' }] : [],
  }) });
  const picture = (value, windowTitle = '电影') => ({ windowTitle, fingerprint: Array(96).fill(value) });
  const service = createWatchTogetherService({
    clock: () => time, systemAudio: audio,
    traceHub: { record: e => log.push(e) },
    screenWatcher: {
      observeFrames: cb => { frame = cb; },
      captureFrameWithMeta: async () => {
        captures++;
        return s.id === 'privacy' ? picture(10, '登录 - Password') : picture(10);
      },
    },
    visionEngine: { describeImages: async ({ signal }) => {
      vision++;
      if (s.id === 'vision-stop') { waiting.resolve(signal); await release.promise; }
      return { ok: true, description: s.text };
    } },
    personaEngine: { buildSystemPrompt: () => ({ prompt: 'test' }) },
    llmEngine: { chat: async ({ signal }) => {
      chats++;
      if (s.id === 'cancel') { waiting.resolve(signal); await release.promise; }
      if (s.id === 'stale') time += 16000;
      return { text: s.id === 'unknown-outcome' ? '你赢了！' : '好紧张呀' };
    } },
    ttsClient: { synthesize: async (_, { signal }) => {
      voices++;
      if (s.id === 'voice-stop') { waiting.resolve(signal); await release.promise; }
      return { audioUrl: '/test' };
    } },
  });
  const reactions = () => log.filter(e => ['watch_comment', 'overlayExpression'].includes(e.stage));
  assert.equal((await service.peekOnce()).skipped, 'inactive');
  assert.equal(captures, 0);
  service.start({ withAudio: s.id === 'audio', speakOut: true });
  try {
    frame(picture(0));
    switch (s.id) {
      case 'future-6':
        assert.equal((await service.runOneTick()).skipped, 'silent');
        assert.equal(chats, 0);
        frame(picture(255));
        break;
      case 'future-7':
        service.noteOwnerText(s.text);
        frame(picture(255));
        assert.equal((await service.runOneTick()).skipped, 'silent');
        assert.equal(vision, 0);
        break;
      case 'quiet':
        for (const hints of [{ dialogueDensity: 'high' }, { userFocused: true }, { mode: 'coding' }]) {
          service.start(hints);
          frame(picture(0)); frame(picture(255));
          assert.equal((await service.runOneTick()).skipped, 'silent');
        }
        assert.equal(vision, 0);
        assert.equal(reactions().length, 0);
        assert.equal((await service.peekOnce()).text, '好紧张呀');
        return;
      case 'privacy':
        frame(picture(255, '密码'));
        frame({ ...picture(250), blocked: true });
        assert.equal((await service.peekOnce()).skipped, 'privacy_or_self');
        assert.equal(vision, 0);
        break;
      case 'unknown-outcome':
        assert.equal((await service.runOneTick()).text, '哎？！');
        assert.equal(reactions()[0].summary, '哎？！');
        return;
      case 'fast':
        frame(picture(2));
        assert.equal(reactions().length, 0);
        time += 600;
        frame(picture(230)); frame(picture(0));
        assert.equal(reactions().length, 1);
        assert.equal(reactions()[0].summary, '哎？！');
        assert.equal(reactions()[0].stage, 'overlayExpression');
        assert.ok(reactions()[0].meta.frameDelta > 0.8);
        assert.equal(vision, 0);
        return;
      case 'audio':
        meter.write('0.01\n0.7\n');
        for (let i = 0; i < 25 && !reactions().length; i++) await new Promise(r => setTimeout(r, 50));
        assert.equal(reactions()[0]?.meta.audioSpike, true);
        assert.equal(audio.getStatus().recentCount, 0);
        assert.equal(vision, 0);
        return;
      case 'stale':
        assert.equal((await service.runOneTick()).skipped, 'stale');
        assert.equal(voices, 0);
        break;
      case 'vision-stop':
      case 'voice-stop':
      case 'cancel': {
        const task = service.runOneTick();
        const signal = await Promise.race([waiting.promise, task.then(() => { throw Error('未进入等待阶段'); })]);
        assert.equal(signal.aborted, false);
        const oldFrame = frame;
        service.stop();
        assert.ok(signal.aborted);
        service.start();
        oldFrame(picture(255));
        release.resolve();
        assert.equal((await task).skipped, 'cancelled');
        assert.equal(voices, s.id === 'voice-stop' ? 1 : 0);
        assert.equal(chats, s.id === 'vision-stop' ? 0 : 1);
        break;
      }
      default: throw Error('未知陪看场景 ' + s.id);
    }
    assert.equal(reactions().length, 0);
  } finally { release.resolve(); service.stop(); }
}
