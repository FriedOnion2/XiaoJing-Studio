import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRhythmMemory, planNaturalBubbles } from '../../src/conversation-turn.mjs';
import { runPostDraftRecall, maybeScheduleConversationalRepair } from '../../src/post-recall.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import { createDirectChatService } from '../../src/direct-chat.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import { createConfigStore } from '../../src/config.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';

const convKey = 'private:10001';
const viewer = { includeGlobal: true, privateKeys: [convKey, 'direct', 'pet'] };
const gateContext = { channel: 'qq_private', isOwnerPrivate: true };
const userText = '在吗在吗';
const draftText = '没记着你在哪个城市';
const sentText = '零点了还没睡呀';
const correction = '啊等等，刚反应过来你那边不是零点哈哈';
const fact = { id: 'new', trustLevel: 'high', body: '老爹出国留学，有时差', scope: { visibility: 'private', key: 'direct' } };
const adaptive = (text, opts) => planNaturalBubbles(text, { mode: 'adaptive', rng: () => .5, ...opts });

export async function gradeAdaptive(kind, dataDir) {
  switch (kind) {
    case 'explicit':
      assert.deepEqual(adaptive('啊？？[[BUBBLE]]真的假的'), [{ text: '啊？？', delayMs: 0 }, { text: '真的假的', delayMs: 472 }]);
      assert.deepEqual(adaptive('嗯。[[BUBBLE]]知道了。[[BUBBLE]]好～[[BUBBLE]]嗯…').map(b => b.text), ['嗯','知道了','好～','嗯…']);
      assert.equal(adaptive('唯一。')[0].text, '唯一。');
      return;
    case 'protected':
      for (const text of ['看这里！\n~~~\n代码\n~~~'.replaceAll('~~~', String.fromCharCode(96).repeat(3)),
        '看这里！https://example.org/a?b=1\n然后看看', '购物清单\n- 苹果\n- 梨子', '步骤\n1. 动手\n2. 收尾']) {
        assert.deepEqual(adaptive(text, { rng: () => 0 }), [{ text, delayMs: 0 }]);
      }
      for (const tone of ['serious','technical'])
        assert.deepEqual(adaptive('先等等。[[BUBBLE]]听我说。', { tone }), [{ text: '先等等。\n听我说。', delayMs: 0 }]);
      return;
    case 'rhythm': {
      let time = 0;
      const rhythmMemory = createRhythmMemory({ now: () => time });
      const line = '真的假的！这也太巧了！对了你也来吗？我在这里等你！';
      const counts = [];
      for (let i = 0; i < 8; i++) {
        const n = adaptive(line, { rhythmMemory, rng: () => .1, mood: '兴奋' }).length;
        counts.push(n);
        rhythmMemory.record(n);
        if (i >= 2) assert.ok(counts.slice(-3).includes(1));
      }
      assert.ok(counts.includes(4));
      assert.deepEqual(rhythmMemory.recent(), counts);
      assert.deepEqual(rhythmMemory.recent('other'), []);
      time += 1800000;
      assert.deepEqual(rhythmMemory.recent(), []);
      assert.equal(adaptive(line, { mood: '平静', rng: () => .35 }).length, 1);
      assert.equal(adaptive(line, { mood: '开心', rng: () => .35 }).length, 2);
      for (let i = 0; i < 8; i++) rhythmMemory.record(1);
      assert.equal(adaptive(line, { rhythmMemory, rng: () => .35 }).length, 2);
      return;
    }
    case 'delay': {
      const line = Array(4).fill('鲸'.repeat(60)).join('[[BUBBLE]]');
      const times = adaptive(line).map(b => b.delayMs);
      assert.equal(times[0], 0);
      assert.ok(times.slice(1).every(ms => ms >= 250 && ms <= 2600));
      assert.equal(times.reduce((a,b) => a+b), 4500);
      assert.ok(adaptive(line, { bubbleDelayMs: 0 }).every(b => !b.delayMs));
      return;
    }
  }

  const queries = [], calls = [], sent = [];
  const options = {
    userText, draftText, sentText, viewer, gateContext, firstRecallIds: ['old'], delayMs: 0,
    memoryEngine: { recall: async opts => { queries.push(opts); return { items: [fact] }; } },
    llmChat: async opts => { calls.push(opts); return { text: correction }; },
    sendFollowup: text => { sent.push(text); },
  };
  const repair = extra => maybeScheduleConversationalRepair({ ...options, convKey, ...extra });
  switch (kind) {
    case 'casual':
      assert.equal(await runPostDraftRecall({ ...options, draftText: '在呀' }), '在呀');
      assert.equal(await repair({ sentText: '在呀' }), false);
      assert.equal(await runPostDraftRecall({ ...options, draftText: '别忘了吃饭呀' }), '别忘了吃饭呀');
      assert.equal(queries.length + calls.length, 0);
      return;
    case 'blocked':
    case 'old':
    case 'empty': {
      const items = kind === 'empty' ? [] : kind === 'old' ? [{ ...fact, id: 'old' }] :
        [{ ...fact, doNotMention: true }, { ...fact, id: 'low', trustLevel: 'low' },
          { ...fact, id: 'foreign', scope: { visibility: 'private', key: 'private:12345' } },
          { ...fact, id: 'bg', backgroundOnly: true }];
      options.memoryEngine.recall = async opts => { queries.push(opts); return { items, text: '禁提原文' }; };
      assert.equal(await runPostDraftRecall(options), draftText);
      assert.equal(await repair(), false);
      assert.equal(queries.length, 2);
      assert.equal(calls.length + sent.length, 0);
      return;
    }
    case 'scope':
      for (const ctx of [{ channel: 'qq_group', isOwnerPrivate: true }, { channel: 'qq_private', isOwnerPrivate: false }, {}]) {
        assert.equal(await runPostDraftRecall({ ...options, gateContext: ctx }), draftText);
        assert.equal(await repair({ gateContext: ctx }), false);
      }
      assert.equal(queries.length + calls.length, 0);
      return;
    case 'cooldown':
      assert.equal(await repair(), true);
      assert.equal(await repair(), false);
      assert.deepEqual(sent, [correction]);
      assert.equal(calls.length, 1);
      assert.equal(queries.length, 1);
      return;
    case 'none':
      assert.equal(await repair({ llmChat: async () => '[[NONE]]' }), false);
      assert.equal(sent.length, 0);
      return;
    case 'timeout':
      options.memoryEngine.recall = () => new Promise(() => {});
      assert.equal(await runPostDraftRecall(options), draftText);
      assert.equal(calls.length, 0);
      return;
    case 'local': {
      const store = createConfigStore({ dataDir });
      const engine = createMemoryEngine(store);
      engine.addMemory({ text: '老爹住在多伦多，海外留学', asyncEmbed: false });
      assert.equal(await runPostDraftRecall({ ...options, memoryEngine: engine, llmChat: async opts => {
        calls.push(opts); return '你住在多伦多呀';
      } }), '你住在多伦多呀');
      assert.equal(calls.length, 1);
      assert.match(JSON.stringify(calls), /多伦多/);
      return;
    }
  }

  const started = Promise.withResolvers(), release = Promise.withResolvers(), delivered = Promise.withResolvers();
  const configStore = { dataDir, getSecret: () => '', load: () => ({
    qq: { ownerQQ: '10001', allowedPrivates: ['20002'], allowedGroups: ['30003'], bubbleMode: 'adaptive' }, explore: { enabled: false }, tts: { enabled: true, mode: 'voxd' },
  }) };
  const memoryEngine = { recall: async opts => {
    queries.push(opts);
    return { items: opts.localOnly ? [fact, { ...fact, id: 'old', body: '重复条目' },
      { ...fact, id: 'secret', body: '隐藏内容', doNotMention: true }] : [{ ...fact, id: 'old', body: '喜欢蓝色' }] };
  } };
  const lifecycle = createMemoryLifecycle({ configStore, memoryEngine });
  const audio = [], ingested = [], traces = [];
  const deps = {
    configStore, memoryEngine, dataDir, debounceMs: 0, bubbleDelayMs: 0, repairDelayMs: kind === 'cancel' ? 30 : 0,
    memoryLifecycle: { ...lifecycle, ingestChatTurn: turn => ingested.push(turn.replyText) },
    personaEngine: { buildSystemPrompt: () => ({ prompt: '小鲸' }) },
    traceHub: { newCorrelationId: () => 'test', record: entry => traces.push(entry) },
    ttsClient: { synthesize: async text => { audio.push(text); return { key: 'a' }; },
      readAudioWithMime: () => ({ bytes: Buffer.alloc(100) }) },
    llmEngine: { chat: async opts => {
      calls.push(opts);
      if (opts.textOnly) {
        started.resolve();
        return { text: kind === 'guard' ? 'Bearer ' + 'a'.repeat(20) : correction };
      }
      if (kind === 'interrupt' && calls.length === 1) { started.resolve(); await release.promise; return { text: '旧回复' }; }
      if (calls.length > 1 && kind !== 'outsiders') return { text: '新回复' };
      if (kind === 'wire' || kind === 'voice') return { text: '啊？？[[BUBBLE]]真的假的。' };
      return { text: ['followup','cancel','guard'].includes(kind) ? sentText : draftText };
    } },
    fetchImpl: async (url, init) => {
      if (/\/send_(private|group)_msg$/.test(url)) sent.push(JSON.parse(init.body).message);
      if (sent.length === 2) delivered.resolve();
      return Response.json({ status: 'ok', retcode: 0, data: {} });
    },
  };
  if (kind === 'direct') {
    const events = [];
    const direct = createDirectChatService({ ...deps, selfSkills: { buildSkillContextForText: () => ({}) },
      memoryVault: { loadSemanticObservations: () => null }, interestLoop: { getInterestSummaryText: () => '' },
      humanVerify: { buildBrowseAndVerifyDigest: () => '' }, budgetLedger: { checkGate: () => ({}) } });
    await direct.send({ userText, body: { remember: false }, images: [], turnHistoryEpoch: 0,
      openStream: () => (name, data) => events.push([name, data]) });
    assert.equal(events.at(-1)[1].text, correction, JSON.stringify(events.at(-1)));
    assert.equal(direct.readDirectHistory().at(-1).content, correction);
    assert.equal(calls.length, 2);
    return;
  }
  const service = createQqOneBotService(deps);
  const send = (id, text) => service.handleOneBotEvent({ post_type: 'message', message_type: 'private',
    message_id: id, user_id: 10001, self_id: 99999, message: [{ type: 'text', data: { text } }] });
  const history = () => lifecycle.getConversationContext('qq:' + convKey).messages.filter(m => m.role === 'assistant').map(m => m.content);
  async function wait(promise) {
    let timer;
    try { await Promise.race([promise, new Promise((_,reject) => { timer = setTimeout(() => reject(Error('missing event')), 1500); })]); }
    finally { clearTimeout(timer); }
  }
  if (kind === 'outsiders') {
    for (const group of [false, true]) {
      await service.handleOneBotEvent({ post_type: 'message', message_type: group ? 'group' : 'private',
        message_id: group ? 2 : 1, user_id: group ? 10001 : 20002, self_id: 99999, group_id: 30003,
        message: [...(group ? [{ type: 'at', data: { qq: '99999' } }] : []), { type: 'text', data: { text: userText } }] });
    }
    assert.equal(sent.length, 2);
    assert.equal(calls.length, 2);
    assert.equal(queries.length, 2);
    assert.ok(queries.every(q => !q.localOnly));
    return;
  }
  const first = send(1, kind === 'voice' ? '发条语音' : userText);
  if (kind === 'interrupt') {
    await wait(started.promise);
    const second = send(2, '等一下');
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(sent, ['新回复']);
    assert.deepEqual(history(), sent);
    return;
  }
  await first;
  switch (kind) {
    case 'voice':
      assert.equal(sent[0][0].type, 'record');
      assert.deepEqual(audio, ['啊？？\n真的假的。']);
      assert.deepEqual(history(), audio);
      assert.deepEqual(ingested, audio);
      return;
    case 'wire':
      assert.deepEqual(sent, ['啊？？','真的假的']);
      assert.deepEqual(history(), [sent.join('\n')]);
      assert.ok((await service.sendOwnerMessage('嘿[[BUBBLE]]来啦')).ok);
      assert.equal(sent.slice(2).join('').replace(/\s/g, ''), '嘿来啦');
      assert.doesNotMatch(JSON.stringify([...sent, ...history()]), /BUBBLE/);
      return;
    case 'rewrite':
      assert.deepEqual(sent, [correction]);
      assert.equal(queries.length, 2);
      assert.match(queries[1].query, /城市/);
      assert.equal(queries[1].localOnly, true);
      assert.equal(calls.length, 2);
      assert.match(JSON.stringify(calls[1]), /出国留学/);
      assert.doesNotMatch(JSON.stringify(calls[1]), /重复条目|隐藏内容/);
      return;
    case 'followup':
      assert.deepEqual(sent, [sentText]);
      await wait(delivered.promise);
      await sleep(0);
      assert.deepEqual(sent, [sentText, correction]);
      assert.deepEqual(history(), sent);
      assert.equal(calls.length, 2);
      return;
    case 'guard':
      await wait(started.promise);
      await sleep(25);
      assert.deepEqual(sent, [sentText]);
      assert.deepEqual(history(), sent);
      assert.equal(traces.filter(t => t.stage === 'guard_blocked').length, 1);
      return;
    case 'cancel':
      await wait(started.promise);
      await sleep(0);
      await send(2, '等等');
      await sleep(50);
      assert.deepEqual(sent, [sentText, '新回复']);
      assert.deepEqual(history(), sent);
      return;
    default: assert.fail(kind);
  }
}
