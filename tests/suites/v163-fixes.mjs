import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { runAgyChat } from '../../src/agy-cli.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createBackgroundTaskManager } from '../../src/background-worker.mjs';
import { createPrivateTurns } from '../../src/conversation-turn.mjs';
import { createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { applyPadStep } from '../../src/emotion-core.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { runPostDraftRecall } from '../../src/post-recall.mjs';
import { createTraceHub } from '../../src/trace.mjs';

function fixture() {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, {
    qq: { ownerQQ: '100001', allowedGroups: ['88888'], groupReplyMode: 'at_only' },
    autonomous: { useLlmOnWake: true, pushToOwnerQQ: true, autoBrowseOnWake: false, autoBiliOnWake: false },
  });
  return { configStore, traceHub: createTraceHub({ dataDir }), personaEngine: createPersonaEngine(configStore),
    memoryEngine: createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } }) };
}

const manual = { withLlm: true, withBrowse: false, withBili: false, forcePush: true };

export async function registerV163FixTests(test) {
  await test('v163 AGY 中文跨字节流、退出码和输出上限', async () => {
    const deltas = [];
    const chat = (code, huge = false) => runAgyChat({ provider: {}, onDelta: t => deltas.push(t), spawnImpl() {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
      queueMicrotask(() => {
        for (const byte of Buffer.from('小鲸🐋')) child.stdout.emit('data', Buffer.of(byte));
        for (const byte of Buffer.from('诊断')) child.stderr.emit('data', Buffer.of(byte));
        if (huge) child.stdout.emit('data', Buffer.alloc(2 ** 21));
        child.emit('close', code);
        child.stdout.emit('data', Buffer.from('迟到'));
      });
      return child;
    } });
    const reply = await chat(0);
    assert.equal(reply.text, '小鲸🐋');
    assert.equal(deltas.join(''), reply.text);
    assert.equal(reply.stderr, '诊断');
    await assert.rejects(chat(3), err => err.partialText === reply.text && /诊断/.test(err.message));
    await assert.rejects(chat(0, true), /2 MiB/);
  });

  await test('v163 工具成功输出保留首尾', async () => {
    const toolbox = createAgentToolbox({ configStore: testConfig(makeTempDir()),
      desk: { readFile: () => '开头' + '鲸'.repeat(9000) + '尾部标志' } });
    let output = '';
    await toolbox.runToolLoop({ scope: 'direct', messages: [{ role: 'user', content: '读文件' }],
      llmChat: async ({ messages }) => {
        if (messages.length === 1) return { text: '[[TOOL:{"name":"desk_read","args":{"path":"a"}}]]' };
        output = messages.at(-1).content;
        return { text: '读完了' };
      } });
    assert.match(output, /开头.*中段已省略.*尾部标志/s);
  });

  await test('v163 后台任务区分暂停、失败和正常完成', async () => {
    for (const [flags, status] of [[{ exhausted: true }, 'paused_budget'], [{ budgetExhausted: true }, 'paused_budget'],
      [{ stalled: true, exhausted: true }, 'failed'], [{}, 'completed']]) {
      const worker = createBackgroundTaskManager({ agentToolbox: { runToolLoop: async () => ({ text: '进展', ...flags }) },
        qqService: { sendOwnerMessage: async () => ({ ok: true }) } });
      const task = await new Promise(onDone => worker.submitTask({ convKey: 'a', systemPrompt: '', onDone }));
      assert.equal(task.status, status);
    }
  });

  await test('v163 入站保存不重置六小时衰减或重复窗口', () => {
    const auto = createPersonaAutonomy({ dataDir: makeTempDir() });
    const t = Date.parse('2026-01-01T00:00:00Z');
    const dt = 6 * 3600000;
    const first = auto.observeOwnerMessage({ text: '好累', nowMs: t });
    const marked = auto.markOwnerInbound({ text: '好累', nowMs: t + dt });
    assert.equal(marked.lastAffectUpdateAt, first.lastAffectUpdateAt);
    assert.equal(marked.lastOwnerMsgHashAt, first.lastOwnerMsgHashAt);
    const next = auto.observeOwnerMessage({ text: '好累', nowMs: t + dt });
    assert.equal(next.pad.p, applyPadStep(applyPadStep(first.pad, {}, dt), { p: -.32 }, 0).p);
    assert.notEqual(next.pad.p, first.pad.p - .32);
  });

  await test('v163 私聊取消与到期批次独立分发', async () => {
    let now = 0;
    const turns = createPrivateTurns({ now: () => now, debounceMs: 5000 });
    const batches = [];
    const send = text => turns.receive('p', { text }, text, false, (events, turn) => {
      assert.equal(turn.controller.signal.aborted, false);
      batches.push(events.map(e => e.text));
    });
    const a = send('一'), b = send('二');
    now = 3100;
    const c = send('三');
    await Promise.all([a, b, c, send('取消任务')]);
    assert.deepEqual(batches, [['一', '二'], ['三'], ['取消任务']]);
  });

  await test('v163 群聊重复事件只处理一次，缺群号的引用只留占位', async () => {
    const systems = [];
    let now = Date.now();
    const qq = createQqOneBotService({ ...fixture(), now: () => now,
      llmEngine: { chat: async ({ system }) => { systems.push(system); return { text: '收到' }; } },
      fetchImpl: async () => Response.json({ status: 'ok', retcode: 0,
        data: systems.length ? { group_id: 88888, raw_message: '同群引用正文' } : { raw_message: '不可读正文' } }) });
    const event = { post_type: 'message', message_type: 'group', group_id: 88888, message_id: 33, user_id: 22222, self_id: 33333,
      message: [{ type: 'reply', data: { id: 888 } }, { type: 'at', data: { qq: '33333' } }, { type: 'text', data: { text: '看看' } }] };
    await Promise.all([qq.handleOneBotEvent(event), qq.handleOneBotEvent(event)]);
    assert.equal(systems.length, 1);
    assert.doesNotMatch(systems[0], /不可读正文/);
    assert.match(systems[0], /引用了一条消息/);
    now += 600000;
    await qq.handleOneBotEvent(event);
    assert.equal(systems.length, 2);
    assert.match(systems[1], /同群引用正文/);
  });

  await test('v163 遗忘后的时间线隐藏标题和原文', () => {
    const { memoryEngine: mem } = fixture();
    const { id } = mem.addMemory({ title: '原始标题', text: '原始正文', asyncEmbed: false });
    mem.updateMemoryAction(id, 'forget');
    assert.equal(mem.getForgetEpoch(), 1);
    const item = mem.getTimeline().items.find(i => i.id === id);
    assert.equal(item.text, '（已遗忘）');
    assert.doesNotMatch(JSON.stringify(item), /原始/);
  });

  await test('v163 睡眠整理等待模型时遗忘或移除来源均中止转正', async () => {
    for (const forget of [true, false]) {
      const { memoryEngine: mem, configStore } = fixture();
      const { id } = mem.addMemory({ text: '测试原始记忆', asyncEmbed: false });
      const lifecycle = createMemoryLifecycle({ configStore, localModelScript: '',
        memoryEngine: { getForgetEpoch: mem.getForgetEpoch, addMemory: mem.addMemory, backfillVectors: async () => ({}) },
        llmEngine: { chat: async () => {
          if (forget) mem.updateMemoryAction(id, 'forget');
          else fs.writeFileSync(path.join(configStore.dataDir, 'memory-staging.json'), '{"items":[]}', 'utf8');
          return { text: '这个旧摘要不应该重新出现' };
        } } });
      assert.equal(lifecycle.ingestChatTurn({ userText: '窗边放了一只蓝杯子' }).action, 'staged');
      const res = await lifecycle.consolidateStaging({ forceAll: true, useLlm: true });
      assert.equal(res.promoted, 0);
      assert.doesNotMatch(JSON.stringify(mem.getTimeline()), /旧摘要/);
    }
  });

  await test('v163 新对话区分发言来源，补充召回只使用主人原话', async () => {
    const deps = fixture();
    const lifecycle = createMemoryLifecycle(deps);
    lifecycle.ingestChatTurn({ userText: '我住在杭州', replyText: '我猜是南京', forceImmediate: true });
    const { payload } = deps.memoryEngine.listItems()[0];
    assert.deepEqual(payload.utterances.map(p => [p.speaker, p.evidenceType]),
      [['owner', 'owner_utterance'], ['assistant', 'assistant_reply']]);
    let prompt = '';
    await runPostDraftRecall({ userText: '我住在哪个城市', draftText: '我记不清了', messages: [],
      gateContext: { channel: 'direct' }, viewer: { privateKeys: ['direct', 'pet'], includeGlobal: true },
      memoryEngine: deps.memoryEngine,
      llmChat: async ({ messages }) => { prompt = messages.at(-1).content; return { text: '杭州' }; } });
    assert.match(prompt, /杭州/);
    assert.doesNotMatch(prompt, /南京/);
  });

  await test('v163 私聊模型收到打断信号，机器人私聊引用缺目标时隐藏正文', async () => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let count = 0;
    let secondSystem;
    const qq = createQqOneBotService({ ...fixture(), debounceMs: 0,
      llmEngine: { chat: async opts => {
        if (++count === 1) { entered.resolve(opts); await release.promise; }
        else secondSystem = opts.system;
        return { text: '好的' };
      } },
      fetchImpl: async () => Response.json({ status: 'ok', retcode: 0,
        data: count ? { user_id: 33333, target_id: 100001, raw_message: '同私聊引用正文' } : { user_id: 33333, raw_message: '其他私聊正文' } }) });
    const send = id => qq.handleOneBotEvent({ post_type: 'message', message_type: 'private', user_id: 100001,
      message_id: id, self_id: 33333, message: [{ type: 'reply', data: { id: 22 } }, { type: 'text', data: { text: '你好呀' } }] });
    const first = send(1);
    const opts = await entered.promise;
    const second = send(2);
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(opts.signal.aborted, true);
    assert.doesNotMatch(opts.system, /其他私聊正文/);
    assert.equal(count, 2);
    assert.match(secondSystem, /同私聊引用正文/);
  });

  await test('v163 QQ 实际分段发送中断返回首段回执', async () => {
    const controller = new AbortController();
    const wire = [];
    const deps = fixture();
    deps.configStore.save({ qq: { bubbleMode: 'natural', maxSingleMessageChars: 10 } });
    const qq = createQqOneBotService({ ...deps, bubbleDelayMs: 0,
      fetchImpl: async (_, init) => {
        wire.push(JSON.parse(init.body).message);
        controller.abort();
        return Response.json({ status: 'ok', retcode: 0, data: {} });
      } });
    const receipt = await qq.sendOwnerMessage('这是第一段消息。\n\n这是第二段消息。', { signal: controller.signal });
    assert.equal(wire.length, 1);
    assert.equal(receipt.interrupted, true);
    assert.equal(receipt.deliveredText, wire[0]);
    assert.doesNotMatch(receipt.deliveredText, /第二段/);
  });

  await test('v163 QQ 打断只入账实际送达部分，保留并发回复清零', async () => {
    const deps = fixture();
    const loop = createAutonomousLoop({ ...deps,
      llmEngine: { chat: async () => ({ text: '已送达。没有发出的尾段。' }) },
      qqService: { sendOwnerMessage: async () => {
        loop.recordOwnerReply();
        return { ok: true, interrupted: true, deliveredText: '已送达。' };
      } } });
    const result = await loop.runWakeOnce(manual);
    assert.equal(result.entry.text, '已送达。');
    assert.equal(deps.memoryEngine.getTimeline().items[0].text, '已送达。');
    const state = JSON.parse(fs.readFileSync(path.join(deps.configStore.dataDir, 'autonomous-bili-seen.json'), 'utf8'));
    assert.equal(state.unrepliedStreak, 0);
    assert.equal(state.pushes.length, 1);
    assert.ok(state.lastOwnerReplyAt);
  });

  await test('v163 stop 中止在途唤醒，迟到结果不外发不落盘', async () => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    let calls = 0;
    const loop = createAutonomousLoop({ ...fixture(),
      llmEngine: { chat: ({ signal }) => { entered.resolve(signal); return reply.promise; } },
      qqService: { sendOwnerMessage: async () => { calls++; } } });
    const pending = loop.runWakeOnce(manual);
    const signal = await entered.promise;
    loop.stop();
    reply.resolve({ text: '迟到消息' });
    assert.ok(signal.aborted);
    assert.equal((await pending).reason, 'stopped');
    assert.equal(calls, 0);
    assert.deepEqual(loop.status().outbox, []);
  });

  await test('v163 创作目标零工具调用不能完成，显式唤醒保留', async () => {
    let now = Date.now();
    const loop = createAutonomousLoop({ ...fixture(), clock: () => new Date(now),
      agentToolbox: { runToolLoop: async () => ({ results: [], text: '做完了' }) },
      llmEngine: { chat: async () => ({ text: '无须打扰 [[NEXT_WAKE: 35 | 复查]]' }) } });
    loop.start();
    try {
      await loop.runWakeOnce(manual);
      assert.equal(loop.status().nextWakeReason, '复查');
      loop.scheduleWake({ delayMinutes: 2, goal: '用 Blender 制作作品' });
      now += 121000;
      const result = await loop.runWakeOnce({ withLlm: true });
      assert.match(result.chosenGoal, /Blender/);
      assert.equal(result.taskCompleted, false);
    } finally { loop.stop(); }
  });
}
