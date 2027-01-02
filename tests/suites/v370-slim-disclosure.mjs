import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createCognitiveWorld } from '../../src/cognitive-world.mjs';
import { gateChatMemory } from '../../src/companion-cognition.mjs';
import { assembleContextBlocks, gatedMemoryBlocks } from '../../src/context-budget.mjs';
import { createInterestLoop } from '../../src/interest-loop.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createTaskLedger } from '../../src/task-ledger.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';

const call = (name, args = {}) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';

function toolbox(deps = {}) {
  const configStore = testConfig(makeTempDir());
  return createAgentToolbox({
    configStore, desk: { deskRoot: configStore.dataDir }, creativeStudio: {}, creativeReview: {},
    egoExplorer: { exploreInteractive() {} }, visionEngine: { describeImages() {} },
    stickerStore: { saveDeskSticker() {} }, mcpClient: { getServers: () => [{ id: 'mcp-fixture', tools: [] }] },
    interestLoop: { reflectInterest() {} }, ...deps,
  });
}

export async function registerV370Tests(test) {
  await test('v370 兴趣图谱读取无副作用，显式同步和重启均保留删除墓碑', () => {
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir);
    const graphFile = path.join(dataDir, 'interest-graph.json');
    const stateFile = path.join(dataDir, 'interest-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ topics: [{ label: '海洋声学', weight: 1.5 }, { label: '水下摄影' }] }));
    const loop = createInterestLoop({ configStore });
    assert.deepEqual(loop.loadGraph().topics, []);
    assert.equal(fs.existsSync(graphFile), false);
    const { topics } = loop.syncExternalState();
    assert.equal(topics[0].topic, '海洋声学');
    loop.removeTopic(topics[0].id);
    const saved = fs.readFileSync(graphFile, 'utf8');
    fs.writeFileSync(stateFile, JSON.stringify({ topics: [{ label: ' 海洋声学 ', weight: 1.8 }, { label: '水声传播' }] }));
    const restarted = createInterestLoop({ configStore });
    assert.deepEqual(restarted.loadGraph().topics.map(t => t.topic), ['水下摄影']);
    assert.equal(fs.readFileSync(graphFile, 'utf8'), saved);
    assert.deepEqual(restarted.syncExternalState().topics.map(t => t.topic), ['水下摄影', '水声传播']);
  });

  await test('v370 旧计划只迁一次，改期、取消与清空后均不创建旧目标', () => {
    const dataDir = makeTempDir(), configStore = testConfig(dataDir);
    const clock = () => new Date('2027-01-02T03:00:00Z');
    const planFile = path.join(dataDir, 'autonomous-plan.json');
    const goalFile = path.join(dataDir, 'life-goals.json');
    const legacy = JSON.stringify({ goal: 'Blender 星图', at: '2027-01-02T03:20:00.000Z' });
    fs.writeFileSync(planFile, legacy);
    const taskLedger = createTaskLedger({ dataDir, clock });
    const goalStore = createLifeGoals({ dataDir, clock, taskLedger });
    const restart = () => createAutonomousLoop({ configStore, clock, taskLedger }).status().nextWakePlan;
    assert.deepEqual(restart(), JSON.parse(legacy));
    const [goal] = goalStore.listGoals();
    const nextRunAt = '2027-01-02T03:40:00.000Z';
    goalStore.updateGoal(goal.id, { schedule: { nextRunAt } });
    assert.deepEqual(restart(), { goal: goal.title, at: nextRunAt });
    assert.equal(taskLedger.getProjectTask(goal.id).nextStep, nextRunAt);
    goalStore.updateGoal(goal.id, { status: 'abandoned' });
    assert.equal(restart(), null);
    assert.equal(taskLedger.getProjectTask(goal.id).status, 'cancelled');
    assert.deepEqual(goalStore.listGoals().map(g => g.id), [goal.id]);
    fs.writeFileSync(goalFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(goalFile)), goals: [] }));
    assert.equal(restart(), null);
    assert.equal(fs.readFileSync(planFile, 'utf8'), legacy);
  });

  await test('v370 目标文件先于按 projectId 写入的执行镜像，重启补偿可重复执行', () => {
    const dataDir = makeTempDir(), ledger = createTaskLedger({ dataDir });
    const goals = createLifeGoals({ dataDir, taskLedger: ledger });
    const goal = goals.createGoal({ title: '星图' });
    const task = ledger.createTask({ id: 'independent-task-id', kind: 'autonomous_project', projectId: goal.id });
    const original = ledger.projectMirror;
    let injected = false;
    ledger.projectMirror = (projectId, patch, syncId, opts) => {
      if (!opts?.checkOnly && patch.status === 'cancelled' && !injected) {
        assert.equal(goals.listGoals()[0].status, 'abandoned');
        assert.equal(ledger.getTask(task.id).status, 'queued');
        injected = true;
        throw Error('镜像暂不可写');
      }
      return original(projectId, patch, syncId, opts);
    };
    assert.throws(() => goals.updateGoal(goal.id, { status: 'abandoned' }), /镜像暂不可写/);
    const restarted = createTaskLedger({ dataDir });
    const restored = createLifeGoals({ dataDir, taskLedger: restarted });
    restored.restoreProjects();
    const synced = restarted.getTask(task.id);
    assert.equal(synced.status, 'cancelled');
    restored.restoreProjects();
    assert.deepEqual(restarted.listTasks(), [synced]);
  });

  await test('v370 首轮工具签名按组注入，展开和直接调用均使用授权表', async () => {
    const box = toolbox();
    const measure = opts => {
      const full = box.buildToolboxPromptSection(opts);
      const first = box.buildToolboxPromptSection({ ...opts, progressive: true });
      assert.ok(first.length <= full.length * 0.65, first.length + '/' + full.length);
      return { full: full.length, first: first.length, savedPct: ((1 - first.length / full.length) * 100).toFixed(2) };
    };
    const wake = box.buildToolboxPromptSection({ scope: 'autonomous', progressive: true });
    assert.match(wake, /desk_write\(/);
    assert.match(wake, /web_fetch\(/);
    assert.doesNotMatch(wake, /desk_run\(|growth_journal\(|space_read\(/);
    await box.runToolLoop({ scope: 'autonomous', llmChat: async ({ system }) => {
      assert.ok(system.includes(wake));
      return { text: '结束' };
    } });
    const resumed = box.buildToolboxPromptSection({ scope: 'autonomous', progressive: true,
      currentGoal: { title: '星图', checkpoint: { nextAction: '用 Blender 渲染' } } });
    assert.match(resumed, /blender_run\(/);
    const seen = [];
    const replies = [call('tool_group', { group: 'learning' }) + call('space_read'), '完成'];
    const { result } = await runChatWithProactiveSearch({
      agentToolbox: box, userText: '修改书桌文件',
      personaEngine: { buildSystemPrompt: () => ({ prompt: '' }) },
      llmEngine: { chat: async ({ system }) => { seen.push(system); return { text: replies.shift() }; } },
    });
    assert.doesNotMatch(seen[0], /growth_journal\(|space_read\(|web_fetch\(/);
    assert.ok(seen[0].includes(box.buildToolboxPromptSection({ scope: 'direct', progressive: true, intentText: '修改书桌文件' })));
    assert.match(seen[1], /growth_journal\(/);
    assert.match(seen[1], /space_read\(/);
    assert.deepEqual(result.results.map(r => [r.name, r.ok]), [['tool_group', true], ['space_read', true]]);
    for (const scope of ['qq_group', 'guest', 'qq_private']) {
      const systems = [];
      const calls = [call('tool_group', { group: 'all' }) + call('tool_group', { group: 'creative' }) + call('space_read'), '结束'];
      const out = await box.runToolLoop({ scope, isGroup: scope === 'qq_group',
        llmChat: async ({ system }) => { systems.push(system); return { text: calls.shift() }; } });
      assert.deepEqual(out.results.map(row => row.ok), [true, false, false]);
      assert.deepEqual(out.results[0].result.expanded, ['explore']);
      for (const system of systems) assert.doesNotMatch(system, /creative|learning|space_read|mcp_call|browser_explore|desk_write/);
    }
    console.log('v370 工具块字符数 ' + JSON.stringify({
      autonomous: measure({ scope: 'autonomous' }),
      ownerWork: measure({ scope: 'direct', intentText: '修改书桌文件' }),
    }));
  });

  await test('v370 超过两轮的只读正文变成短收据，未读完的页、失败和写入摘要仍在', async () => {
    const box = toolbox({
      desk: {
        readFile: file => file === 'unfinished.txt' ? '未读完正文'.repeat(1200) : '旧书桌正文'.repeat(150),
        writeFile: file => ({ path: file, detail: '执行回执'.repeat(150) + '保留产物验收信息' }),
        listFiles: () => [{ path: 'recent.txt', detail: '最近两轮正文'.repeat(60) }],
      },
      webExplorer: { readPage: async ({ url }) => {
        if (url.endsWith('error')) throw Error('保留明确失败信息');
        return { url, title: '来源标题', text: '旧网页正文'.repeat(175) };
      } },
    });
    const replies = [
      call('desk_read', { path: 'old.txt' }) + call('web_fetch', { url: 'https://example.test/old' }) +
        call('web_fetch', { url: 'https://example.test/error' }) + call('desk_write', { path: 'artifact.txt', content: '成品' }),
      call('desk_read', { path: 'unfinished.txt' }), call('desk_list'), call('desk_list', { path: 'recent' }), '结束',
    ];
    const seen = [];
    await box.runToolLoop({ scope: 'direct', maxSteps: 10,
      llmChat: async ({ messages }) => { seen.push(messages); return { text: replies.shift() }; } });
    assert.match(seen[1][1].content, /旧书桌正文.*旧书桌正文/);
    const older = seen.at(-1)[1].content.split('\n').slice(1);
    for (const [index, name, source] of [[0, 'desk_read', 'old.txt'], [1, 'web_fetch', 'https://example.test/old']]) {
      assert.ok(older[index].length <= 160);
      const receipt = JSON.parse(older[index]);
      assert.deepEqual([receipt.tool, receipt.source, receipt.hint], [name, source, '可重读']);
      assert.ok(receipt.summary);
    }
    assert.match(older[2], /保留明确失败信息/);
    assert.match(older[3], /artifact\.txt.*保留产物验收信息/);
    assert.match(seen.at(-1)[3].content, /未读完正文.*未读完正文/);
    assert.match(seen.at(-1)[5].content, /最近两轮正文.*最近两轮正文/);
    assert.match(seen.at(-1)[7].content, /最近两轮正文.*最近两轮正文/);
  });

  await test('v370 认知简报跳过已收入召回的项目、技能和记忆证据', () => {
    const world = createCognitiveWorld({ dataDir: makeTempDir() });
    const records = [
      ['project:project-a:v2', '重复项目'],
      ['skill:skill-a', '重复技能'],
      ['mem-a', '重复记忆'],
      ['project:project-b', '独立证据'],
    ];
    for (const [index, [evidenceRef, statement]] of records.entries()) world.recordNode({
      kind: 'verified_fact', subject: '海洋', statement, evidenceRef, nowMs: 1000 - index,
    });
    const gate = gateChatMemory({ items: [
      { id: 'mem-proj', title: '海洋项目', projectId: 'project-a' },
      { id: 'mem-skill', title: '海洋技能', skillId: 'skill-a' },
      { id: 'mem-a', title: '海洋笔记' },
    ] }, {}, { queryText: '海洋' });
    const blocks = [...gatedMemoryBlocks(gate, 'high'), { id: 'cognition', priority: 'medium',
      text: excludeEvidence => world.buildCognitionBrief({ query: '海洋', context: { channel: 'autonomous' }, excludeEvidence }) }];
    const { text, recallIds } = assembleContextBlocks(blocks);
    assert.deepEqual(recallIds, ['mem-proj', 'mem-skill', 'mem-a']);
    assert.doesNotMatch(text, /重复项目|重复技能|重复记忆/);
    assert.match(text, /独立证据/);
    const tightBudget = assembleContextBlocks([{ ...blocks[0], text: '过长'.repeat(500) }, blocks.at(-1)], { maxChars: 200 });
    assert.deepEqual(tightBudget.recallIds, []);
    assert.match(tightBudget.text, /重复项目/);
  });
}
