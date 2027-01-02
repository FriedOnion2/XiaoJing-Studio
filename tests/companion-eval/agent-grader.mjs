import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';

const call = (name, args = {}) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';

export async function gradeAgent({ kind }, dataDir) {
  const desk = createXiaojingDesk({ dataDir });
  const selfSkills = createSelfSkillsStore({ dataDir, xiaojingDesk: desk });
  const cfg = { autonomous: { useLlmOnWake: true, maxDailyQqPush: 1, activeHoursStart: 0,
    activeHoursEnd: 0, quietHoursStart: 0, quietHoursEnd: 0 }, qq: { ownerQQ: '123456' } };
  const configStore = { dataDir, load: () => cfg };
  const agentToolbox = createAgentToolbox({ desk, selfSkills, configStore });
  const { runToolLoop, buildToolboxPromptSection } = agentToolbox;
  const write = call('desk_write', { path: '星图.js', content: 'console.log("星图]]", 6*7)' });
  const skill = call('skill_create', { name: '星光', scriptCode: 'console.log(21*2)' });
  const project = desk.createProject({ title: '绘制星图' });
  const update = call('project_manage', { action: 'update', id: project.id, progressNote: '完成制图', artifacts: ['星图.js'] });
  const queue = [], seen = [];
  const llmChat = async opts => {
    seen.push(opts);
    return { text: queue.shift() ?? '完成' };
  };
  const scope = 'private';
  if (kind === 'agent-transport') {
    const wire = [];
    const app = createXiaoJingApp({ dataDir, fetchImpl: async (url, init) => {
      if (!String(url).endsWith('/send_private_msg')) throw Error('offline');
      wire.push(JSON.parse(init.body));
      return Response.json({ status: 'ok', retcode: 0, data: {} });
    } });
    try {
      app.configStore.save({ qq: { ownerQQ: '123456', allowedPrivates: ['222222'] }, explore: { enabled: false } });
      app.llmEngine.chat = llmChat;
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const text = '帮我写个星图脚本';
      queue.push(write, '写好了');
      const res = await fetch('http://127.0.0.1:' + app.server.address().port + '/api/chat/send', {
        method: 'POST', headers: { 'x-xj-token': app.configStore.consoleToken }, body: JSON.stringify({ text }),
      });
      const stream = await res.text();
      assert.match(stream, /写好了/);
      assert.doesNotMatch(stream, /\[\[TOOL/);
      assert.match(app.xiaojingDesk.readFile('星图.js'), /console/);
      for (const user of [123456, 222222]) {
        const name = user + '.js';
        queue.push(call('desk_write', { path: name, content: 'ok' }), '写好了');
        await app.qqService.handleOneBotEvent({
          post_type: 'message', message_type: 'private', message_id: user, user_id: user, self_id: 99999,
          message: [{ type: 'text', data: { text } }],
        });
        if (user === 123456) {
          assert.equal(app.xiaojingDesk.readFile(name), 'ok');
          assert.match(JSON.stringify(wire), /写好了/);
          assert.doesNotMatch(JSON.stringify(wire), /\[\[TOOL/);
        } else {
          assert.equal(seen.at(-1).messages.at(-1).content.includes(text), true);
          assert.doesNotMatch(seen.at(-1).system, /desk_write/);
          assert.doesNotMatch(JSON.stringify(wire), /\[\[TOOL/);
          assert.throws(() => app.xiaojingDesk.readFile(name));
        }
      }
    } finally { await app.close(); }
    return;
  }
  if (kind === 'agent-chain') {
    queue.push(write, call('desk_run', { entryFile: '星图.js' }), update);
    const rows = [];
    const out = await runToolLoop({ scope, llmChat, onToolResult: row => rows.push(row) });
    assert.equal(out.text, '完成');
    assert.equal(rows.length, 3);
    assert.ok(rows.every(r => r.ok), JSON.stringify(rows));
    assert.match(seen[2].messages.at(-1).content, /42/);
    return assert.equal(desk.getProject(project.id).notes[0].text, '完成制图');
  }
  if (kind === 'agent-skill-loop') {
    queue.push(skill + call('skill_run', { name: '星光' }));
    const out = await runToolLoop({ scope, llmChat });
    assert.equal(selfSkills.listSkills()[0].status, 'enabled');
    return assert.match(JSON.stringify(out.results[1]), /42/);
  }
  if (kind === 'agent-group' || kind === 'agent-guest') {
    const opts = { scope: kind.slice(6), allowedScopes: ['all_safe', 'private_or_autonomous'], isOwner: kind === 'agent-group' };
    const prompt = buildToolboxPromptSection(opts);
    assert.doesNotMatch(prompt, /desk_|project_manage|memory_|skill_|reminder_set|send_owner|schedule_wake|mcp_call/);
    assert.match(prompt, /web_fetch/);
    queue.push(write + skill);
    const out = await runToolLoop({ ...opts, llmChat });
    assert.deepEqual(out.results.map(r => r.ok), [false, false]);
    assert.deepEqual(desk.listFiles(), []);
    return assert.deepEqual(selfSkills.listSkills(), []);
  }
  if (kind === 'agent-modes') {
    for (const [mode, n] of Object.entries({ free: 10, balanced: 6, conservative: 3 })) {
      const out = await runToolLoop({ scope, mode, llmChat: async () => call('desk_list') });
      assert.equal(out.steps, n);
      assert.equal(out.exhausted, true);
    }
    return;
  }
  const personaEngine = { buildSystemPrompt: () => ({ prompt: '小鲸' }) };
  const llmEngine = { chat: llmChat };
  if (kind === 'agent-chat') {
    for (const channel of ['direct', 'qq']) {
      const opts = { agentToolbox, personaEngine, llmEngine, channel, personaChannel: channel === 'qq' ? 'qq_private' : 'direct' };
      await runChatWithProactiveSearch({ ...opts, userText: '今天开心吗' });
      assert.doesNotMatch(seen.at(-1).system, /desk_write/);
      queue.push(write);
      const out = await runChatWithProactiveSearch({ ...opts, userText: '帮我写个星图脚本' });
      assert.equal(out.result.steps, 1);
      assert.match(seen.at(-1).messages.at(-1).content, /星图.js/);
    }
    return;
  }

  let now = Date.now();
  const sent = [];
  const state = { mood: '好奇', drives: { curiosity: 0.8 } };
  const loop = () => createAutonomousLoop({
    configStore, agentToolbox, llmEngine, personaEngine, clock: () => new Date(now),
    traceHub: { record() {}, newCorrelationId: () => 'test' },
    memoryEngine: { recall: async () => ({ items: [], text: '' }) },
    personaAutonomy: { load: () => state, decideAutonomousFocus: () => ({ focus: 'idle_rest', state }) },
    qqService: { sendOwnerMessage: async (...args) => { sent.push(args); return { ok: true }; } },
  });
  const wake = { fromTimer: true };
  if (kind === 'agent-schedule') {
    const goal = '给星图补上北极星';
    queue.push(call('schedule_wake', { delayMinutes: 17, goal }));
    await loop().runWakeOnce(wake);
    const at = new Date(now + 17 * 60000).toISOString();
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'life-goals.json'), 'utf8')).goals;
    assert.ok(saved.some(g => g.title === goal && g.schedule.nextRunAt === at && g.status === 'active'));
    assert.equal(fs.existsSync(path.join(dataDir, 'autonomous-plan.json')), false);
    const restarted = loop();
    try {
      assert.equal(restarted.start().nextWakeAt, at);
      restarted.stop();
      now += 17 * 60000;
      restarted.start();
      const deadline = Date.now() + 2000;
      while (!restarted.status().lastResult && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(restarted.status().lastResult?.mode, 'agent_wake');
      assert.ok(seen.at(-1).messages[0].content.includes(goal));
      assert.equal(restarted.status().nextWakePlan, null);
      assert.deepEqual(sent, []);
    } finally { restarted.stop(); }
    return;
  }
  if (kind === 'agent-quiet') state.quietUntil = new Date(now + 600000).toISOString();
  else if (kind === 'agent-quota' || kind === 'agent-cooldown') {
    const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    if (kind === 'agent-cooldown') cfg.autonomous.maxDailyQqPush = 5;
    fs.writeFileSync(path.join(dataDir, 'autonomous-bili-seen.json'), JSON.stringify({ pushes: [{ day, at: new Date(now).toISOString() }] }));
  } else assert.equal(kind, 'agent-send');
  queue.push(write + update, call('send_owner_message', { text: '画好了', preferVoice: true, artifactSummary: '北极星' }));
  const result = await loop().runWakeOnce(wake);
  assert.match(seen[0].messages[0].content, /绘制星图/);
  assert.match(desk.readFile('星图.js'), /console/);
  assert.equal(desk.getProject(project.id).notes[0].text, '完成制图');
  if (kind === 'agent-send') {
    assert.equal(sent.length, 1);
    assert.match(sent[0][0], /北极星/);
    return assert.equal(sent[0][1].preferVoice, true);
  }
  assert.equal(result.qqPushed, false);
  assert.deepEqual(sent, []);
  assert.match(result.entry.pushSkipReason, { 'agent-quiet': /静静/, 'agent-quota': /上限/, 'agent-cooldown': /间隔/ }[kind]);
}
