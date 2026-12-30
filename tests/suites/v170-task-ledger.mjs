import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createTaskLedger } from '../../src/task-ledger.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createBackgroundTaskManager } from '../../src/background-worker.mjs';
import { verifyArtifact } from '../../src/creative-studio.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { appendLifeJournal } from '../../src/life-journal.mjs';
import { createPersonalSpace } from '../../src/personal-space.mjs';
import { createDreamDiary } from '../../src/dream-and-forget.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
function fixture() {
  const dataDir = makeTempDir();
  const desk = createXiaojingDesk({ dataDir });
  return { dataDir, desk, taskLedger: createTaskLedger({ dataDir, desk }) };
}
export async function registerV170Tests(test) {
  await test('v170 账本步进、重启恢复与失效产物', async () => {
    const { dataDir, desk, taskLedger } = fixture();
    const { id } = taskLedger.createTask({ title: '星光' });
    taskLedger.updateTask(id, { status: 'running' });
    taskLedger.recordStep(id, { name: 'blender_run' });
    desk.writeBinaryFile('星光.png', png);
    taskLedger.recordArtifact(id, '星光.png');
    const next = createTaskLedger({ dataDir, desk });
    const [task] = next.recoverInterruptedTasks();
    assert.equal(task.status, 'checkpointed');
    assert.equal(task.lastError, '服务重启已保留断点，可一键继续');
    assert.equal(task.stepsDone, 1);
    assert.deepEqual(task.artifacts, ['星光.png']);
    assert.ok(task.artifactChecks[0].ok);
    desk.deleteFile('星光.png');
    next.recoverInterruptedTasks();
    assert.equal(next.getTask(id).artifactChecks[0].ok, false);
    assert.ok(next.deleteTask(id));
    assert.equal(createTaskLedger({ dataDir, desk }).getTask(id), null);
  });

  await test('v170 步数耗尽跨进程续做，传递真实断点', async () => {
    const { dataDir, desk, taskLedger } = fixture();
    const qqService = { sendOwnerMessage: async () => ({ ok: true }) };
    const first = createBackgroundTaskManager({ taskLedger, desk, qqService,
      agentToolbox: { async runToolLoop({ onToolResult }) {
        desk.writeFile('story.md', '初稿');
        await onToolResult({ name: 'desk_write', files: ['story.md'], ok: true });
        return { budgetExhausted: true, nextStep: '润色' };
      } } });
    const { id } = await new Promise(onDone => first.submitTask({ userText: '写故事', convKey: 'a', onDone }));
    const next = createTaskLedger({ dataDir, desk });
    assert.equal(next.getTask(id).status, 'paused_budget');
    let context;
    const second = createBackgroundTaskManager({ taskLedger: next, desk, qqService,
      agentToolbox: { async runToolLoop({ messages }) { context = messages[0].content; return { text: '完成' }; } } });
    await new Promise(onDone => assert.ok(second.resumeTask(id, { onDone }).ok));
    assert.match(context, /写故事[\s\S]*story.md[\s\S]*润色/);
    assert.equal(next.getTask(id).status, 'completed');
    assert.equal(next.getTask(id).resumedCount, 1);
    assert.equal(second.resumeTask(id).ok, false);
  });

  await test('v170 QQ 交付失败保留已验收作品', async () => {
    const { desk, taskLedger } = fixture();
    const worker = createBackgroundTaskManager({ desk, taskLedger,
      qqService: { sendOwnerMessage: async () => ({ ok: false, reason: '离线' }) },
      agentToolbox: { async runToolLoop({ onToolResult }) {
        desk.writeBinaryFile('鱼.png', png);
        await onToolResult({ name: 'blender_run', ok: true, files: ['鱼.png'] });
        return { text: '画好了' };
      } } });
    const { id } = await new Promise(onDone => worker.submitTask({ convKey: 'a', userText: '画图', onDone }));
    const task = taskLedger.getTask(id);
    assert.equal(task.status, 'completed');
    assert.equal(task.deliveryStatus, 'failed');
    assert.ok(task.artifactChecks[0].ok);
    assert.deepEqual(task.artifacts, ['鱼.png']);
  });

  await test('v170 书桌验收图片、Godot 工程和文献', async () => {
    const { desk } = fixture();
    desk.writeBinaryFile('ok.png', png);
    desk.writeFile('fake.png', '假图');
    desk.writeFile('empty.jpg', '');
    desk.writeFile('game/main.gd', 'extends Node');
    desk.writeFile('bad.json', '[]');
    desk.writeFile('paper.bib', '@article{a,title={鲸}}');
    for (const file of ['fake.png', 'empty.jpg', 'game', 'bad.json', '../ok.png'])
      assert.equal(verifyArtifact(desk, file).ok, false, file);
    desk.writeFile('game/project.godot', '[application]');
    for (const file of ['ok.png', 'game', 'paper.bib']) assert.ok(verifyArtifact(desk, file).ok, file);
  });

  await test('v170 三个活跃项目上限与创作验收', async () => {
    const env = fixture();
    const goals = createLifeGoals(env);
    const input = { title: 'Blender 渲染', kind: 'ongoing' };
    const a = goals.createGoal(input);
    goals.createGoal(input);
    goals.createGoal(input);
    assert.throws(() => goals.createGoal(input), /3/);
    assert.throws(() => goals.updateGoal(a.id, { status: 'completed' }), /验收/);
    env.desk.writeBinaryFile('sea.png', png);
    goals.saveCheckpoint(a.id, { artifacts: ['sea.png'], nextAction: '检查' });
    goals.updateGoal(a.id, { status: 'completed' });
    assert.equal(env.taskLedger.getTask(a.id).status, 'completed');
    assert.ok(goals.createGoal(input));
  });

  await test('v170 自主循环拒绝空口完成，跨天恢复同一项目并核验真实作品', async () => {
    const { dataDir, desk, taskLedger } = fixture();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    let now = Date.parse('2026-12-29T06:00:00Z');
    const clock = () => new Date(now);
    const goals = createLifeGoals({ dataDir, taskLedger, clock });
    const goal = goals.createGoal({ title: 'Blender 渲染海面' });
    let produce = false;
    const deps = { configStore: app.configStore, personaEngine: app.personaEngine,
      memoryEngine: app.memoryEngine, traceHub: app.traceHub, clock,
      agentToolbox: { async runToolLoop({ onToolResult }) {
        const row = produce ? { name: 'blender_run', files: ['sea.png'], ok: true } : { name: 'desk_read', ok: true };
        if (produce) desk.writeBinaryFile('sea.png', png);
        await onToolResult(row);
        return { text: '完成了', results: [row] };
      } } };
    const loop = createAutonomousLoop({ ...deps, taskLedger });
    try {
      assert.equal((await loop.runWakeOnce({ withLlm: true })).taskCompleted, false);
      assert.equal(taskLedger.getTask(goal.id).status, 'checkpointed');
      now += 86400000;
      produce = true;
      const next = createTaskLedger({ dataDir, desk });
      const tomorrow = createAutonomousLoop({ ...deps, taskLedger: next });
      try {
        assert.equal((await tomorrow.runWakeOnce({ withLlm: true })).taskCompleted, true);
        assert.equal(next.getTask(goal.id).status, 'completed');
        assert.equal(next.getTask(goal.id).stepsDone, 2);
        assert.equal(next.getTask(goal.id).resumedCount, 1);
        assert.equal(goals.listGoals()[0].status, 'completed');
      } finally { tomorrow.stop(); }
    } finally { loop.stop(); await app.close(); }
  });

  await test('v170 HTTP 账本、续做、暂停和今日轨迹均需鉴权', async () => {
    const { dataDir, taskLedger } = fixture();
    testConfig(dataDir);
    const { id } = taskLedger.createTask({ title: '续写', status: 'running', convKey: 'test' });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    const desk = app.xiaojingDesk;
    desk.writeFile('today.md', '潮汐');
    createPersonalSpace({ dataDir, desk }).update({ pinnedArtifacts: ['today.md'], blogPost: { title: '鲸歌', body: '今日小记' } });
    appendLifeJournal(dataDir, { chosenGoal: '看海' }, 'manual', new Date().toISOString());
    appendLifeJournal(dataDir, { chosenGoal: '昨日' }, 'manual', new Date(Date.now() - 86400000).toISOString());
    createDreamDiary({ dataDir }).consolidateNightly();
    app.agentToolbox.runToolLoop = ({ signal }) => new Promise(resolve =>
      signal.addEventListener('abort', () => resolve({}), { once: true }));
    const { url, token } = await app.listen(0);
    try {
      const request = (route, method, auth) => fetch(url + '/api/' + route, { method, headers: auth ? { 'x-xj-token': token } : {} });
      for (const [route, method] of [['tasks/ledger', 'GET'], ['tasks/' + id + '/resume', 'POST'],
        ['tasks/' + id + '/pause', 'POST'], ['life/today', 'GET']]) {
        assert.equal((await request(route, method)).status, 401);
        const response = await request(route, method, true);
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.ok(body.ok);
        if (route === 'tasks/ledger') {
          assert.equal(body.tasks[0].status, 'checkpointed');
          for (const name of ['blender', 'godot', 'zotero']) assert.equal(typeof body.studioHealth[name].available, 'boolean');
        } else if (route === 'life/today') {
          assert.ok(body.entries.some(e => e.evidenceAnchors[0].endsWith(id)));
          assert.ok(body.entries.every(e => e.evidenceAnchors.length && !e.summary.includes('昨日')));
          assert.deepEqual(body.entries.map(e => e.source).sort(), ['artifact', 'dream', 'journal', 'post', 'task']);
        } else assert.equal(body.taskId, id);
      }
      assert.equal(app.taskLedger.getTask(id).status, 'checkpointed');
    } finally { await app.close(); }
  });
}
