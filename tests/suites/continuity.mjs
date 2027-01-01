import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { buildAgyPrompt } from '../../src/agy-cli.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { readLifeJournal, appendLifeJournal } from '../../src/life-journal.mjs';

const tool = (args, name = 'desk_read') => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
function fixture() {
  const dataDir = makeTempDir();
  const desk = createXiaojingDesk({ dataDir });
  const box = createAgentToolbox({ configStore: testConfig(dataDir), desk });
  const run = llmChat => box.runToolLoop({ scope: 'autonomous', maxSteps: 48, llmChat });
  return { dataDir, desk, box, run };
}

export async function registerContinuityTests(test) {
  await test('依次复核不同片段后可以暂停、翻到新页或在同批保存，不丢最后的正文', async () => {
    for (const mode of ['pause', 'continue', 'save']) {
      const { dataDir, box, desk } = fixture();
      const goals = createLifeGoals({ dataDir });
      const currentGoal = goals.createGoal({ title: '水声', checkpoint: { nextAction: '复核标记' } });
      const path = '分镜.md';
      desk.writeFile(path, '潮\n风\n雨\n浪\n舟');
      const line = (n, reread = false) => tool({ path, startLine: n, endLine: n, reread });
      const first = [1, 2, 3, 4].map(n => line(n));
      const second = [1, 2, 3, 4].map(n => line(n, mode === 'continue'));
      if (mode === 'save') second.push(tool({ action: 'checkpoint', id: currentGoal.id, nextAction: '留意小舟' }, 'goal_manage'));
      const replies = [first.join('\n'), second.join('\n'), ...(mode === 'continue' ? [line(5)] : []), '[[PENDING]]'];
      let delivered = '';
      const out = await box.runToolLoop({ scope: 'autonomous', maxSteps: 48, currentGoal, lifeGoals: goals,
        llmChat({ messages, system }) {
          if (messages.length) {
            const last = messages.at(-1).content;
            assert.ok(buildAgyPrompt({ messages, system }).includes(last));
            for (const row of last.split('\n').filter(x => x.startsWith('{"name":"desk_read"')))
              delivered += JSON.parse(row).result.trim();
          }
          return replies.shift();
        } });
      assert.equal(out.toolUsage.stopReason, 'returned', mode);
      assert.equal(out.text, '[[PENDING]]');
      assert.equal(out.toolUsage.undeliveredReads, 0);
      assert.equal(out.toolUsage.repeatedPages, 4);
      assert.equal(out.toolUsage.explicitRereads, mode === 'continue' ? 4 : 0);
      assert.equal(out.toolUsage.repeatedInReview, 0);
      assert.equal(out.reading[0].startLine, mode === 'continue' ? 5 : 4);
      assert.equal(delivered, '潮风雨浪潮风雨浪' + (mode === 'continue' ? '舟' : ''));
      if (mode === 'save') assert.equal(goals.listGoals()[0].checkpoint.nextAction, '留意小舟');
    }
  });

  await test('单页、双页和多页持续循环仍会暂停，显式重读也不放宽工具额度', async () => {
    for (const period of [1, 2, 3, 4, 8]) {
      const { desk, run } = fixture();
      desk.writeFile('读本', '同一内容\n'.repeat(9));
      let i = 0;
      const out = await run(() => {
        const n = i++ % period + 1;
        return tool({ path: '读本', startLine: n, endLine: n, reread: true });
      });
      assert.equal(out.toolUsage.stopReason, 'repeated_read');
      assert.equal(out.steps, period + Math.max(4, period + 1));
      assert.equal(out.reading[0].startLine, (out.steps - 2) % period + 1);
      assert.equal(out.toolUsage.undeliveredReads, 1);
      assert.equal(out.toolUsage.explicitRereads, out.toolUsage.repeatedPages);
      assert.ok(out.toolUsage.repeatedInReview > 0);
    }
  });

  await test('新片段、成功修改与新版本都能结束前一段复核，历史重读次数保留', async () => {
    const { run, desk } = fixture();
    const path = '核对.txt';
    desk.writeFile(path, '一\n二\n三\n四\n五\n六');
    const read = n => tool({ path, startLine: n, endLine: n });
    const write = tool({ path: '进度.md', content: '留个标记' }, 'desk_write');
    const replies = [1, 2, 3, 4, 1, 2, 3, 5, 1, 2, 3, write, 1, 2, 3, 4, 1, '[[REST]]'];
    const out = await run(() => {
      if (replies.length === 2) desk.writeFile(path, '新稿\n二\n三\n四\n五\n六');
      const arg = replies.shift();
      return typeof arg === 'number' ? read(arg) : arg;
    });
    assert.equal(out.text, '[[REST]]');
    assert.equal(out.toolUsage.repeatedPages, 10);
    assert.equal(out.toolUsage.repeatedInReview, 0);
    assert.equal(out.toolUsage.changedFiles, 1);
  });

  await test('复核不同片段仍受原额度约束，最后未送达的片段不会推进书签', async () => {
    const { desk, box } = fixture();
    desk.writeFile('笔记.md', '一\n二\n三\n四\n五\n六');
    const lines = [1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 11, llmChat: () => {
      const n = lines.shift();
      return tool({ path: '笔记.md', startLine: n, endLine: n });
    } });
    assert.equal(result.toolUsage.stopReason, 'budget');
    assert.equal(result.steps, 11);
    assert.equal(result.toolUsage.repeatedPages, 5);
    assert.equal(result.toolUsage.undeliveredReads, 1);
    assert.equal(result.reading[0].startLine, 4);
  });

  await test('虚构多批复核可读到下一条再存断点，正常计数不清零', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { explore: { enabled: false }, autonomous: { enabled: false, maxSteps: 48,
      autoBiliOnWake: false, pushToOwnerQQ: false, autoReflectDaily: false } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const goals = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
      const goal = goals.createGoal({ title: '复查资料', checkpoint: { nextAction: '慢慢读' } });
      const path = '资料.md';
      app.xiaojingDesk.writeFile(path, Array.from({ length: 16 }, (_, i) => '虚构段落' + i).join('\n'));
      const batch = (...lines) => lines.map(n => tool({ path, startLine: n, endLine: n })).join('\n');
      const inspect = tool({ action: 'inspect', id: goal.id }, 'goal_manage');
      const replies = [inspect, batch(1,2,3), batch(1,2), batch(4,5), batch(4,5), inspect, batch(6,7,8),
        batch(6,7,8), batch(9,10,11), inspect, batch(12,13,14), batch(1,2), batch(3,4), batch(15),
        tool({ action: 'checkpoint', id: goal.id, nextAction: '看看末段' }, 'goal_manage'), '[[PENDING]]'];
      app.autonomousLoop.decisions.decide = () => ({ activity: 'continue_project', targetTaskId: goal.id });
      app.llmEngine.chat = async () => ({ ok: true, text: replies.shift() });
      const out = await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
      const state = goals.listGoals().find(x => x.id === goal.id);
      assert.equal(state.checkpoint.nextAction, '看看末段');
      assert.equal(state.checkpoint.reading[0].startLine, 15);
      assert.equal(out.taskCompleted, false);
      assert.equal(out.checkpointSaved, true);
      assert.equal(out.wantsToShare, false);
      assert.equal(out.toolUsage.used, 30);
      assert.equal(out.toolUsage.deskReads, 26);
      assert.equal(out.toolUsage.repeatedPages, 11);
      assert.equal(out.toolUsage.undeliveredReads, 0);
      assert.equal(out.toolUsage.stopReason, 'returned');
    } finally { await app.close(); }
  });

  await test('时间线能分清明确休息、保存断点、只送达分享和真正完成', () => {
    const dataDir = makeTempDir();
    const status = data => {
      appendLifeJournal(dataDir, data, 'test', '2026-12-01');
      return readLifeJournal(dataDir, 1)[0].status;
    };
    assert.equal(status({ mode: 'idle_rest_skip' }), '这次选择休息');
    assert.equal(status({ checkpointSaved: true }), '进度已保存');
    assert.equal(status({ shareSucceeded: true, taskCompleted: false }), '已分享，未结项');
    assert.equal(status({ taskCompleted: true }), '已完成');
    assert.equal(status({ budgetExhausted: true }), '工具额度用尽');
    assert.equal(status({ budgetExhausted: true, checkpointSaved: true }), '工具额度用尽，已保存断点');
  });

  await test('明确写出下一页坐标时也能识别续读，与自动续读、换稿和重读分开统计', async () => {
    const { desk, box, run } = fixture();
    const path = '幕.txt';
    desk.writeFile(path, '一\n二\n三\n四');
    const first = await run(({ messages }) => messages.length ? '结束' : tool({ path, endLine: 1 }));
    const currentGoal = { status: 'active', id: '项目', checkpoint: { reading: first.reading } };
    const replies = [tool({ path, startLine: 2, endLine: 2 }), tool({ path, startLine: 3, endLine: 3 }),
      tool({ path, startLine: 3, endLine: 3, reread: true }), '已看'];
    const out = await box.runToolLoop({ scope: 'autonomous', currentGoal, llmChat: () => replies.shift() });
    assert.equal(out.toolUsage.manualContinued, 2);
    assert.equal(out.toolUsage.manualResumed, 1);
    assert.equal(out.toolUsage.repeatedPages, 1);
    assert.equal(out.toolUsage.autoContinued, 0);
    desk.writeFile(path, '新\n稿\n三\n四');
    const changed = await box.runToolLoop({ scope: 'autonomous', currentGoal,
      llmChat: ({ messages }) => messages.length ? '结束' : tool({ path, startLine: 2 }) });
    assert.equal(changed.toolUsage.manualContinued, 0);
    assert.equal(changed.toolUsage.manualResumed, 0);
  });

  await test('本轮最后一批结果尚未交给模型时，进度里区分读取请求和已到达的正文', async () => {
    const { desk, box } = fixture();
    desk.writeFile('结尾.txt', '第一行\n第二行\n第三行');
    const replies = [tool({ path: '结尾.txt', endLine: 1 }), tool({ path: '结尾.txt', startLine: 2, endLine: 2 })];
    const out = await box.runToolLoop({ scope: 'autonomous', maxSteps: 2, llmChat: () => replies.shift() });
    assert.equal(out.toolUsage.deskReads, 2);
    assert.equal(out.toolUsage.undeliveredReads, 1);
    assert.equal(out.reading[0].next.startLine, 2);
    assert.doesNotMatch(out.progressSummary, /读过 结尾.txt ×2/);
    assert.match(out.progressSummary, /尚未送达/);
  });

  await test('同一项目重启后指定相同行列，读完被拆分的范围后再重读才回到原处', async () => {
    const { desk, box, dataDir } = fixture();
    const path = '连载.txt';
    const lines = ['略过', '题记：' + '云🐋\t'.repeat(4700), '原来如此', '不属于本段'];
    desk.writeFile(path, lines.join('\r\n'));
    const goals = createLifeGoals({ dataDir });
    const { id } = goals.createGoal({ title: '观察', kind: 'ongoing' });
    const args = { path, startLine: 2, startColumn: 4, endLine: 3, ignored: '不保存其他参数' };
    const read = async (extra = {}) => {
      const currentGoal = createLifeGoals({ dataDir }).listGoals()[0];
      const replies = [tool({ ...args, ...extra }), '[[PENDING]]'];
      const out = await box.runToolLoop({ scope: 'autonomous', currentGoal, llmChat: () => replies.shift() });
      goals.saveCheckpoint(id, { reading: out.reading });
      assert.doesNotMatch(JSON.stringify(out.reading), /不保存其他参数|原来如此|ignored|request/);
      return out;
    };
    const expected = lines[1].slice(3) + '\r\n原来如此\r\n';
    const first = await read();
    let joined = first.results[0].result;
    assert.ok(joined.length > 0 && joined.length < expected.length);
    for (let i = 0; i < 12 && joined.length < expected.length; i++) {
      const next = await read();
      assert.equal(next.toolUsage.resumedReads, 1);
      joined += next.results[0].result;
      assert.ok(expected.startsWith(joined));
    }
    assert.equal(joined.length, expected.length);
    const revisit = await read();
    assert.equal(revisit.toolUsage.resumedReads, 0);
    assert.equal(revisit.results[0].result, first.results[0].result);
    assert.equal((await read({ reread: true })).results[0].result, first.results[0].result);
    desk.writeFile(path, '变更\n开头：新稿\n尾\n另一行');
    const changed = await read();
    assert.equal(changed.results[0].result, '新稿\n尾\n');
    assert.equal(changed.toolUsage.changedFiles, 1);
  });

  await test('续页位置被改成另一个合法行号也不能跳读，旧版同文件书签仍可继续', async () => {
    const { desk, run, box } = fixture();
    const path = '读行.txt';
    desk.writeFile(path, Array.from({ length: 4000 }, (_, i) => '台词第' + i + '行').join('\n'));
    const first = await run(({ messages }) => messages.length ? '结束' : tool({ path }));
    const [mark] = first.reading;
    const damaged = structuredClone(mark);
    damaged.next.startLine++;
    const next = async b => box.runToolLoop({ scope: 'autonomous',
      currentGoal: { id: '旧项目', status: 'active', checkpoint: { reading: [b] } },
      llmChat: ({ messages }) => messages.length ? '结束' : tool({ path }) });
    const invalid = await next(damaged);
    assert.equal(invalid.results[0].page.startLine, 1);
    assert.equal(invalid.toolUsage.resumedReads, 0);
    const legacy = { path, version: mark.version, startLine: 1, startColumn: 1, next: mark.next };
    assert.equal((await next(legacy)).results[0].page.startLine, mark.next.startLine);
  });

  await test('按明确范围分批阅读，同一次唤醒不误续另一个范围，指定新起点仍然有效', async () => {
    const { box, desk } = fixture();
    const path = '异步稿.txt';
    desk.writeFile(path, '开头\n' + '正文'.repeat(12000) + '\n最后一行');
    const call = tool({ path, startLine: 2, endLine: 2 });
    const replies = [call, call, tool({ path, startLine: 2, startColumn: 3, endLine: 2 }), '结束'];
    const result = await box.runToolLoop({ scope: 'autonomous', llmChat: () => replies.shift() });
    assert.equal(result.results[1].page.startColumn, result.results[0].page.next.startColumn);
    assert.equal(result.results[2].page.startColumn, 3);
    assert.equal(result.toolUsage.autoContinued, 1);
  });

  await test('不可用请求之间已有正常操作，不当成原地报错，连续三次仍会停下', async () => {
    const { run } = fixture();
    const bad = tool({}, 'not_enabled');
    const good = tool({ action: 'list' }, 'goal_manage');
    const replies = [bad, good, good, bad, good, bad, '本次结束'];
    const recovered = await run(() => replies.shift());
    assert.equal(recovered.stalled, false);
    assert.equal(recovered.toolUsage.stopReason, 'returned');
    assert.equal(recovered.toolUsage.toolFailures, 3);
    const same = await run(() => bad);
    assert.equal(same.toolUsage.stopReason, 'tool_error');
    assert.equal(same.steps, 3);
  });

  await test('不同文件发生同一种参数错误，修正参数后仍能继续阅读', async () => {
    const { desk, run } = fixture();
    const paths = ['甲.txt', '乙.txt', '丙.txt'];
    for (const path of paths) desk.writeFile(path, '一行');
    const replies = [...paths.map(path => tool({ path, startLine: 4 })), tool({ path: paths[2] }), '已核对'];
    const result = await run(() => replies.shift());
    assert.equal(result.stalled, false);
    assert.equal(result.results.at(-1).result, '一行');
    assert.equal(result.toolUsage.toolFailures, 3);
  });

  await test('工具请求格式、未知名称、未开放操作和执行失败可区分，诊断不泄露请求', async () => {
    const { dataDir, box } = fixture();
    const replies = ['[[TOOL:{"name":"desk_read","args":{"path":"私密文件",}}]]',
      tool({}, 'private_mistake'), tool({}, 'desk_run'), tool([], 'desk_list'),
      tool({ path: 'missing.txt' }), '结束'];
    const trace = [], prompts = [];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 10,
      cfg: { autonomous: { scriptAutoApproved: false } },
      onToolError: e => trace.push(e), llmChat: ({ messages }) => {
        prompts.push(messages.at(-1)?.content || '');
        return replies.shift();
      } });
    assert.match(prompts[1], /JSON/);
    assert.match(prompts[2], /工具清单/);
    assert.equal(trace.length, 5);
    assert.equal(result.toolUsage.toolFailures, 5);
    appendLifeJournal(dataDir, result, 'test', '2026-12-01');
    const [row] = readLifeJournal(dataDir, 1);
    const u = row.toolUsage;
    assert.deepEqual([u.toolFailures, u.malformedCalls, u.unknownTools, u.restrictedTools, u.invalidArguments], [5, 1, 1, 1, 1]);
    assert.doesNotMatch(JSON.stringify(row), /private_mistake|私密文件|desk_run|missing\.txt/);
    assert.doesNotMatch(JSON.stringify(trace), /private_mistake|私密文件|desk_run/);
  });

  await test('群聊与访客无法区分私有工具和拼错的工具', async () => {
    const { box } = fixture();
    for (const opts of [{ scope: 'qq_group', isGroup: true }, { scope: 'direct', isOwner: false }]) {
      const tryName = async name => {
        const replies = [tool({}, name), '结束'];
        const out = await box.runToolLoop({ ...opts, llmChat: () => replies.shift() });
        return { row: out.results[0], usage: out.toolUsage };
      };
      const grouped = await tryName('growth_journal');
      assert.deepEqual(grouped, await tryName('private_mistake'));
      assert.equal(grouped.row.ok, false);
      assert.doesNotMatch(JSON.stringify(grouped), /growth_journal/);
    }
  });

  await test('新任务到点时，自动选择和长期目标提示都排除刚休息的旧任务', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { explore: { enabled: false }, autonomous: {
      enabled: false, intervalMinutes: 35, useLlmOnWake: true, pushToOwnerQQ: false,
      autoBiliOnWake: false, autoBrowseOnWake: false } });
    let now = Date.parse('2026-04-01T03:00:00Z');
    const clock = () => new Date(now);
    const goals = createLifeGoals({ dataDir, clock });
    const old = goals.createGoal({ title: '等潮汐', priority: 5, checkpoint: { nextAction: '继续等潮汐' } });
    const fresh = goals.createGoal({ title: '看云影', schedule: { nextRunAt: new Date(now + 120000).toISOString() } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    let context;
    const loop = createAutonomousLoop({ configStore: app.configStore, agentToolbox: app.agentToolbox, clock,
      personaEngine: app.personaEngine, memoryEngine: app.memoryEngine, taskLedger: app.taskLedger, traceHub: app.traceHub,
      llmEngine: { chat: async ({ messages }) => { context = messages[0].content; return { text: '[[REST]]' }; } } });
    try {
      loop.decisions.recordOutcome({ targetTaskId: old.id, activity: 'rest_quietly', outcome: 'skipped', nowMs: now });
      loop.start();
      now += 120000;
      const result = await loop.runWakeOnce({ fromTimer: true, withLlm: true });
      assert.equal(result.chosenGoal, fresh.title);
      assert.ok(context.includes(fresh.title));
      assert.ok(!context.includes(old.title), '提示不应再次列出等待中的旧项目');
      const manual = await loop.runWakeOnce({ projectId: old.id, withLlm: true });
      assert.equal(manual.chosenGoal, old.title);
    } finally { loop.stop(); await app.close(); }
  });

  await test('重启沿用刚中断项目的剩余间隔，不挤掉另一个项目或延后新的明确日程', () => {
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir, { autonomous: { intervalMinutes: 35, useLlmOnWake: true } });
    const ended = Date.parse('2026-04-01T03:00:00Z');
    let now = ended + 5 * 60000;
    const clock = () => new Date(now);
    const goals = createLifeGoals({ dataDir, clock });
    const project = goals.createGoal({ title: '上次的图', checkpoint: { nextAction: '检查图例' },
      schedule: { nextRunAt: new Date(ended - 3600000).toISOString() } });
    const restart = () => createAutonomousLoop({ configStore, clock, agentToolbox: {}, traceHub: { record() {} } });
    restart().decisions.recordOutcome({ targetTaskId: project.id, activity: 'continue_project', outcome: 'failed', nowMs: ended });
    function scheduled(expected) {
      const loop = restart();
      try { assert.equal(Date.parse(loop.start().nextWakeAt), expected); }
      finally { loop.stop(); }
    }
    scheduled(ended + 35 * 60000);
    restart().decisions.recordOutcome({ targetTaskId: project.id, activity: 'share_with_owner',
      outcome: 'completed', projectPending: true, nowMs: ended });
    now += 10 * 60000;
    scheduled(ended + 35 * 60000);
    const sooner = now + 120000;
    const other = goals.createGoal({ title: '观察光线', schedule: { nextRunAt: new Date(sooner).toISOString() } });
    scheduled(sooner);
    goals.updateGoal(other.id, { status: 'paused' });
    goals.updateGoal(project.id, { schedule: { nextRunAt: new Date(now).toISOString() } });
    scheduled(now);
  });

  await test('临时阅读位置在写回后消失，再次阅读时按新文件显示', async () => {
    const { desk, run } = fixture();
    const path = '改动.md';
    desk.writeFile(path, '前一页\n后一页');
    let turn = 0;
    await run(({ messages }) => {
      const text = messages.at(-1)?.content || '';
      switch (turn++) {
        case 0: return tool({ path, endLine: 1 });
        case 1:
          assert.match(text, /本轮最近返回的片段/);
          return tool({ path, content: '新稿' }, 'desk_write');
        case 2:
          assert.doesNotMatch(text, /本轮最近返回的片段/);
          return tool({ path });
        default:
          assert.ok(text.includes('["改动.md",1,1,null,null]'));
          return '完成';
      }
    });
    assert.equal(turn, 4);
  });

  await test('长轮次持续保留当前目标和尝试，更新断点或暂停后不再提示旧计划', async () => {
    const { dataDir, desk, box } = fixture();
    const goals = createLifeGoals({ dataDir });
    const currentGoal = goals.createGoal({ title: '校对第二镜头', checkpoint: {
      nextAction: '拆开两段旁白', obstacle: '画面右侧拥挤', tried: '减小字号无效' } });
    const work = Array.from({ length: 10 }, (_, i) => {
      const path = 'part-' + i + '.txt';
      desk.writeFile(path, String(i) + '页面正文'.repeat(3000));
      return tool({ path });
    });
    const messages = [{ role: 'user', content: '工作区'.repeat(500) + '校对第二镜头' + '其他背景'.repeat(600) }];
    const original = structuredClone(messages);
    let turn = 0;
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 48, currentGoal, messages,
      creativeTitle: currentGoal.title, lifeGoals: goals, systemPrompt: '长系统'.repeat(5000),
      llmChat({ system, messages }) {
        const prompt = buildAgyPrompt({ system, messages });
        const last = messages.at(-1).content;
        assert.ok(prompt.length <= 28000);
        if (turn > 0 && turn <= 2) {
          assert.ok(prompt.includes(last), '本轮工具结果不应被截断');
          assert.equal(last.split('\n').filter(s => s.startsWith('{"name":"desk_read"')).map(JSON.parse).length, 5);
          assert.ok(prompt.includes('校对第二镜头'), '原始项目目标丢失');
          assert.ok(last.includes('画面右侧拥挤') && last.includes('减小字号无效'));
          assert.ok(last.includes('拆开两段旁白'));
        }
        if (turn === 3) {
          assert.ok(last.includes('改成两行字幕'));
          assert.ok(!last.includes('拆开两段旁白'));
        }
        if (turn === 4) {
          assert.match(last, /原项目已暂停或结束/);
          assert.doesNotMatch(last, /【当前自主项目/);
        }
        switch (turn++) {
          case 0: return work.slice(0, 5).join('\n');
          case 1: return work.slice(5).join('\n');
          case 2: return tool({ action: 'checkpoint', id: currentGoal.id,
            checkpoint: { nextAction: '改成两行字幕', tried: '分镜使节奏过快' } }, 'goal_manage');
          case 3: return tool({ action: 'update', id: currentGoal.id, status: 'paused' }, 'goal_manage');
          default: return '下次继续';
        }
      } });
    assert.equal(result.toolUsage.deskReads, 10);
    assert.deepEqual(messages, original);
  });

  await test('长阅读后断点汇总同一文件并保留已完成的操作，不把读取原文塞回进度', async () => {
    const { run, desk } = fixture();
    desk.writeFile('章节.txt', '这里是内部原文\n'.repeat(42));
    let step = 0;
    const result = await run(() => {
      if (step++ === 0) return tool({ path: '初稿.md', content: '新草稿' }, 'desk_write');
      if (step <= 41) return tool({ path: '章节.txt', startLine: step - 1, endLine: step - 1 });
      return '[[PENDING]]';
    });
    assert.equal(result.toolUsage.repeatedPages, 0);
    assert.match(result.progressSummary, /初稿.md/);
    assert.doesNotMatch(result.progressSummary, /内部原文|新草稿/);
    assert.equal(result.progressSummary.split('章节.txt').length - 1, 1);
    assert.ok(result.progressSummary.length <= 180);
  });

  await test('文件丢失时不建议使用旧坐标，书签只保留最近四个文件', async () => {
    const { run, desk, box } = fixture();
    for (let n = 0; n < 6; n++) desk.writeFile(n + '.txt', '一\n二');
    let i = 0;
    const result = await run(() => i < 6 ? tool({ path: i++ + '.txt', endLine: 1 }) : '结束');
    assert.deepEqual(result.reading.map(b => b.path), ['2.txt', '3.txt', '4.txt', '5.txt']);
    desk.deleteFile('5.txt');
    const brief = box.readingBrief(result.reading);
    assert.match(brief, /5.txt.*无法核验/);
    assert.equal(brief.split('"startLine":2').length - 1, 3);
  });
  await test('旧断点能恢复，选择暂缓不结项，也不改写原来进度', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { explore: { enabled: false }, autonomous: { enabled: false, pushToOwnerQQ: false } });
    const goals = createLifeGoals({ dataDir });
    const old = { id: 'old-task', title: '观察海面', kind: 'one_shot', status: 'active', priority: 3,
      schedule: { nextRunAt: '2025-01-01T00:00:00Z' }, description: '', progressNotes: [],
      checkpoint: { stepSummary: '看完日出', nextAction: '等落日', artifacts: [], updatedAt: '2025-01-01T00:00:00Z' } };
    fs.writeFileSync(path.join(dataDir, 'life-goals.json'), JSON.stringify({ goals: [old] }));
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      let context;
      app.llmEngine.chat = async ({ messages }) => {
        context = messages[0].content;
        return { ok: true, text: '[[REST]]' };
      };
      const result = await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: old.id });
      assert.match(context, /看完日出/);
      assert.equal(result.taskCompleted, false);
      assert.equal(result.wantsToShare, false);
      assert.equal(goals.listGoals()[0].status, 'active');
      assert.deepEqual(goals.listGoals()[0].checkpoint, old.checkpoint);
      assert.equal(app.autonomousLoop.decisions.list().at(-1).activity, 'rest_quietly');
    } finally { await app.close(); }
  });
  await test('批量阅读只记入实际能完整送进 CLI 的页，其余请求明示未执行', async () => {
    const { desk, run } = fixture();
    const calls = Array.from({ length: 16 }, (_, i) => {
      const path = 'part-' + i + '.txt';
      desk.writeFile(path, String(i) + '正文'.repeat(5500));
      return tool({ path });
    });
    let delivered;
    const result = await run(({ messages, system }) => {
      if (!messages.length) return calls.join('\n');
      const prompt = buildAgyPrompt({ system, messages });
      delivered = messages.at(-1).content;
      assert.ok(prompt.includes(delivered));
      return '结束';
    });
    assert.ok(result.steps > 0 && result.steps < 16);
    assert.equal(result.toolUsage.deskReads, result.steps);
    assert.ok(delivered.includes('未执行'));
    assert.equal(delivered.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s)).length, result.steps);
  });
  await test('连续批量阅读时，在最后一个批次前仍看到退出选项和真实余量', async () => {
    const { desk, box } = fixture();
    const path = '长篇.md';
    desk.writeFile(path, '🌊\\\n'.repeat(16000));
    const block = Array.from({ length: 5 }, () => tool({ path })).join('\n');
    let turn = 0;
    const out = await box.runToolLoop({ scope: 'autonomous', maxSteps: 14, currentGoal: {
      id: 'a', title: '读书', status: 'active' }, llmChat({ messages, system }) {
      if (turn++) {
        const last = messages.at(-1).content;
        assert.ok(buildAgyPrompt({ system, messages }).includes(last));
        const pages = last.split('\n').filter(line => line.startsWith('{"name"')).map(JSON.parse);
        assert.equal(pages.length, 5);
        assert.ok(pages.at(-1).continuedFromBookmark);
        if (turn === 3) {
          assert.match(last, /剩余 4 次/);
          assert.match(last, /\[\[PENDING\]\]/);
          return '[[PENDING]]';
        }
      }
      return block;
    } });
    assert.equal(out.toolUsage.autoContinued, 9);
    assert.equal(out.toolUsage.repeatedPages, 0);
    assert.equal(out.budgetExhausted, false);
  });

  await test('用完最后一批工具时，只保存已送进模型的页，不跳过尚未送达的正文', async () => {
    const { desk, box } = fixture();
    const path = '未送达.md';
    desk.writeFile(path, '章节\n'.repeat(5200));
    for (const maxSteps of [1, 2]) {
      const out = await box.runToolLoop({ scope: 'autonomous', maxSteps, llmChat: () => tool({ path }) });
      assert.ok(out.budgetExhausted);
      if (maxSteps === 1) {
        assert.deepEqual(out.reading, []);
        continue;
      }
      assert.deepEqual(out.reading[0].next, out.results[0].page.next);
      const next = await box.runToolLoop({ scope: 'autonomous',
        currentGoal: { id: 'a', status: 'active', checkpoint: { reading: out.reading } },
        llmChat: ({ messages }) => messages.length ? '结束' : tool({ path }) });
      assert.equal(next.results[0].page.startLine, out.results[1].page.startLine);
    }
  });

  await test('跨轮断点优先展示刚完成的步骤', () => {
    const goals = createLifeGoals({ dataDir: makeTempDir() });
    goals.createGoal({ title: '校对', checkpoint: { stepSummary: '上周尝试，'.repeat(80) + '已完成第二轮校对' } });
    assert.match(goals.buildGoalsPromptBlock(), /已完成第二轮校对/);
  });

  await test('使用模型看到的下一页参数可逐字还原有转义字符和超长行的原文', async () => {
    const { desk, run } = fixture();
    const text = '开头\r\n' + '鲸🐋"\\\t'.repeat(4200) + '\n最后一行';
    desk.writeFile('notes.md', text);
    let collected = '';
    const result = await run(({ messages }) => {
      if (!messages.length) return tool({ path: 'notes.md' });
      const line = messages.at(-1).content.split('\n')[1];
      assert.ok(line.length <= 6000);
      const row = JSON.parse(line);
      assert.equal(row.result.isWellFormed(), true);
      collected += row.result;
      return row.page.next ? tool(row.page.next) : '结束';
    });
    assert.equal(collected, text);
    assert.equal(result.toolUsage.repeatedPages, 0);
    assert.equal(result.stalled, false);
  });

  await test('相同内容的不同页、外部改写与真正重读分别统计', async () => {
    const { desk, run } = fixture();
    desk.writeFile('n.txt', '相同\n相同\n尾行');
    let i = 0;
    const result = await run(() => {
      if (i === 3) desk.writeFile('n.txt', '相同\n相同\n改尾');
      const line = [1, 2, 1, 1, 1][i++];
      return line ? tool({ path: 'n.txt', startLine: line, endLine: line }) : '完成';
    });
    assert.equal(result.toolUsage.deskReads, 5);
    assert.equal(result.toolUsage.repeatedPages, 2);
    assert.equal(result.toolUsage.changedFiles, 1);
    assert.equal(result.stalled, false);
  });

  await test('相同参数连续读新内容不触发停滞，原地重读保留断点并区分工具错误', async () => {
    const { desk, run } = fixture();
    let i = 0;
    const advancing = await run(() => {
      desk.writeFile('n.txt', '进度' + (++i));
      return i <= 14 ? tool({ path: 'n.txt' }) : '结束';
    });
    assert.equal(advancing.steps, 14);
    const stuck = await run(() => tool({ path: 'n.txt' }));
    assert.ok(stuck.steps < 10 && stuck.stalled && !stuck.budgetExhausted);
    assert.equal(stuck.toolUsage.stopReason, 'repeated_read');
    assert.doesNotMatch(stuck.text, /报错|失败/);
    const error = await run(() => tool({ path: 'missing.md' }));
    assert.equal(error.toolUsage.stopReason, 'tool_error');
    assert.equal(error.toolUsage.deskReads, 0);
  });

  await test('自主模式收到旧文件名时，未变更文件自动续读有效书签', async () => {
    const { desk, box } = fixture();
    desk.writeFile('长稿.md', Array.from({ length: 2400 }, (_, i) => `第${i + 1}行：这是一段用于验证自主续读的正文。`).join('\n'));
    const replies = [tool({ path: '长稿.md' }), tool({ path: '长稿.md' }), '完成'];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 3, llmChat: () => replies.shift() });
    assert.equal(result.results[1].page.startLine, result.results[0].page.next.startLine);
    assert.equal(result.toolUsage.autoContinued, 1);
    assert.equal(result.toolUsage.repeatedPages, 0);
    assert.equal(result.stalled, false);
    assert.equal(result.reading.length, 1);
    assert.ok(result.reading[0].next);
  });

  await test('自主模式重复同一页坐标时，未变更文件自动续读而不计重复页', async () => {
    const { desk, box } = fixture();
    desk.writeFile('坐标稿.md', Array.from({ length: 2400 }, (_, i) => `第${i + 1}行：这是一段用于验证重复坐标续读的正文。`).join('\n'));
    const replies = [tool({ path: '坐标稿.md', startLine: 1, startColumn: 1 }), tool({ path: '坐标稿.md', startLine: 1, startColumn: 1 }), '完成'];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 3, llmChat: async () => replies.shift() });
    assert.equal(result.toolUsage.repeatedPages, 0);
    assert.equal(result.stalled, false);
  });

  await test('指定范围已读完时即使首行很长也只复核原行，强制重读和主人私聊都保持原意', async () => {
    const { desk, box } = fixture();
    const path = '逐行.md';
    desk.writeFile(path, '首行'.repeat(480) + '\n后面'.repeat(5500));
    for (const [scope, args] of [['autonomous', { startLine: 1, endLine: 1 }],
      ['autonomous', { reread: true }], ['owner', {}]]) {
      const call = tool({ path, ...args });
      const replies = [call, call, '结束'];
      const out = await box.runToolLoop({ scope, llmChat: () => replies.shift() });
      assert.equal(out.results[1].page.startLine, 1);
      assert.equal(out.results[1].result, out.results[0].result);
      assert.equal(out.toolUsage.repeatedPages, 1);
    }
  });

  await test('续读只采用本项目已核验的书签，不重放原始请求或越过损坏的位置', async () => {
    const { desk, box, run } = fixture();
    const path = '跨轮.md';
    desk.writeFile(path, '起点\n' + '鲸🐋'.repeat(5500));
    const first = await run(({ messages }) => messages.length ? '结束' : tool({ path }));
    const mark = first.reading[0];
    assert.ok(!('request' in mark) && !('span' in mark));
    const again = async (reading, args = {}) => box.runToolLoop({ scope: 'autonomous',
      currentGoal: { id: 'a', status: 'active', checkpoint: { reading } },
      llmChat: ({ messages }) => messages.length ? '结束' : tool({ path, ...args }) });
    const resumed = await again([mark]);
    assert.equal(resumed.toolUsage.resumedReads, 1);
    assert.equal(resumed.results[0].page.startColumn, mark.next.startColumn);
    for (const out of [await again([]), await again([mark], { reread: true }),
      await again([mark], { startLine: 1 }), await again([{ ...mark, next: { startLine: 99, startColumn: 1 } }])]) {
      assert.equal(out.results[0].page.startLine, 1);
      assert.equal(out.toolUsage.resumedReads, 0);
    }
    desk.writeFile(path, '已经换稿');
    const changed = await again([mark]);
    assert.equal(changed.results[0].result, '已经换稿');
    assert.equal(changed.toolUsage.changedFiles, 1);
  });

  await test('真实唤醒保存最近问题和尝试，重启后验证书签，改稿后撤销旧位置', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { qq: { enabled: false }, explore: { enabled: false },
      autonomous: { enabled: false, maxSteps: 8, autoBiliOnWake: false, pushToOwnerQQ: false } });
    const goals = createLifeGoals({ dataDir });
    const { id } = goals.createGoal({ title: '校对字幕', kind: 'ongoing' });
    for (const step of [0, 1, 2]) {
      const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
      try {
        if (step === 0) app.xiaojingDesk.writeFile('shots.txt', '未公开的一行\n下一幕');
        if (step === 2) app.xiaojingDesk.writeFile('shots.txt', '整份换稿啦\n新片段');
        const prompts = [];
        const replies = step === 0 ? [tool({ path: 'shots.txt', endLine: 1 }),
          tool({ action: 'checkpoint', id, checkpoint: { stepSummary: '字幕初审', obstacle: '文字太长',
            tried: '缩小字号', nextAction: '尝试拆镜' } }, 'goal_manage'), '[[PENDING]]'] : ['[[PENDING]]'];
        app.llmEngine.chat = async ({ messages }) => {
          prompts.push(messages[0].content);
          return { ok: true, text: replies.shift() || '[[PENDING]]' };
        };
        await app.autonomousLoop.runWakeOnce({ projectId: id, withLlm: true });
        const checkpoint = goals.listGoals()[0].checkpoint;
        assert.ok(checkpoint);
        assert.doesNotMatch(JSON.stringify(checkpoint), /未公开的一行/);
        if (!step) {
          assert.equal(checkpoint.reading?.[0]?.next.startLine, 2);
          assert.equal(readLifeJournal(dataDir, 1)[0].toolUsage?.deskReads, 1);
        } else {
          assert.match(prompts[0], /文字太长/);
          assert.match(prompts[0], /缩小字号/);
          assert.match(prompts[0], /尝试拆镜/);
          assert.doesNotMatch(prompts[0], /未公开的一行/);
          if (step === 1) assert.match(prompts[0], /"startLine":2/);
          else {
            assert.match(prompts[0], /已变更/);
            assert.doesNotMatch(prompts[0], /"startLine":2/);
          }
        }
      } finally { await app.close(); }
    }
  });

  await test('生活日志只保存计数和已知停止原因，过滤原文和路径', () => {
    const dataDir = makeTempDir();
    appendLifeJournal(dataDir, { toolUsage: { deskReads: 5, used: 5, limit: 48, repeatedPages: 4,
      changedFiles: 0, autoContinued: 1, resumedReads: 1, stopReason: 'repeated_read', payload: '私人正文',
      explicitRereads: 3, repeatedInReview: 2, reviewedPages: ['隐私.txt'] }, reading: [{ path: '隐私.txt' }] }, 'test', '2026-12-01');
    const row = readLifeJournal(dataDir, 1)[0];
    assert.equal(row.toolUsage?.repeatedPages, 4);
    assert.equal(row.toolUsage.explicitRereads, 3);
    assert.equal(row.toolUsage.repeatedInReview, 2);
    assert.equal(row.toolUsage.autoContinued, 1);
    assert.equal(row.toolUsage.resumedReads, 1);
    assert.match(row.summary, /重复阅读/);
    assert.doesNotMatch(JSON.stringify(row), /私人正文|隐私.txt/);
  });

  await test('自主提示每次给出实际余量和本段进展，切换后不带旧计数，退出可选且不污染聊天', async () => {
    const { dataDir, box, desk } = fixture();
    const goals = createLifeGoals({ dataDir });
    const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '再看' } });
    const b = goals.createGoal({ title: '乙', checkpoint: { nextAction: '听雨' } });
    desk.writeFile('a.txt', '风');
    const replies = [
      [tool({ path: 'a.txt' }), tool({ path: 'new.txt', content: '雨' }, 'desk_write'), tool({ path: 'missing' }),
        tool({ id: a.id, action: 'checkpoint', nextAction: '再想一想' }, 'goal_manage')].join('\n'),
      [tool({ id: a.id, action: 'update', status: 'paused' }, 'goal_manage'),
        tool({ id: b.id, action: 'update', status: 'active' }, 'goal_manage')].join('\n'),
      '[[PENDING]]',
    ];
    const prompts = [];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 48, lifeGoals: goals, currentGoal: a,
      messages: [{ role: 'user', content: '自己决定' }], llmChat({ system, messages }) {
        prompts.push({ system, latest: messages.at(-1).content, before: messages.slice(0, -1).map(m => m.content).join('\n') });
        return replies.shift();
      } });
    assert.equal(result.steps, 6);
    assert.equal(result.toolUsage.undeliveredResults, 0);
    assert.equal(prompts.length, 3);
    for (const [i, n] of [0, 4, 6].entries()) {
      const { system, latest, before } = prompts[i];
      assert.doesNotMatch(system, /无需刻意早停/);
      assert.match(system, /无需用尽/);
      assert.ok(latest.includes('已用 ' + n + ' 次，剩余 ' + (48 - n) + ' 次'));
      assert.match(latest, /直接结束/);
      assert.match(latest, /继续核实/);
      assert.match(latest, /\[\[PENDING\]\]/);
      assert.doesNotMatch(before, /已用 \d+ 次，剩余/);
    }
    assert.match(prompts[1].latest, /本段.*读取 1.*写入 1.*失败 1.*已存断点/);
    assert.doesNotMatch(prompts[2].latest, /本段.*(?:读取 1|写入 1|失败 1|已存断点)/);
    for (const options of [{ scope: 'qq_private', isOwner: true }, { scope: 'group', isGroup: true },
      { scope: 'autonomous', isOwner: false }]) {
      await box.runToolLoop({ ...options, messages: [{ role: 'user', content: '聊天' }],
        llmChat({ messages, system }) {
          assert.equal(messages.at(-1).content, '聊天');
          assert.doesNotMatch(system, /无需用尽|\[\[PENDING\]\]/);
          return '好了';
        } });
    }
  });

  await test('连续长查询的最新消息可完整放进 CLI，未执行的操作明确提示', async () => {
    const { desk, box } = fixture();
    const executed = [];
    desk.listFiles = path => {
      executed.push(path);
      return [{ file: path, note: '正文'.repeat(2400) }];
    };
    const names = Array.from({ length: 16 }, (_, i) => 'item-' + i + '.md');
    let n = 0;
    const out = await box.runToolLoop({ scope: 'autonomous', maxSteps: 48, llmChat({ system, messages }) {
      if (!n++) return names.map(path => tool({ path }, 'desk_list')).join('\n');
      const prompt = buildAgyPrompt({ system, messages });
      const latest = messages.at(-1).content;
      assert.ok(prompt.includes(latest), '实际窗口 ' + latest.length);
      for (const path of executed) assert.ok(latest.includes(path));
      if (executed.length < names.length) assert.match(latest, /未执行/);
      return '好了';
    } });
    assert.equal(out.steps, executed.length);
    assert.deepEqual(executed, names.slice(0, out.steps));
    assert.ok(out.steps > 0);
    assert.equal(out.toolUsage.undeliveredResults, 0);
  });
}
