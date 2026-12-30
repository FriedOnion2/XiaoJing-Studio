import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { createPersonalSpace } from '../../src/personal-space.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';

async function withApp(run) {
  const dataDir = makeTempDir();
  testConfig(dataDir, { qq: { enabled: false }, explore: { enabled: false },
    autonomous: { enabled: false, quietHoursStart: 0, quietHoursEnd: 0, maxSteps: 48, scriptAutoApproved: true } });
  const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
  try { await run(app, dataDir); }
  finally { await app.close(); }
}

function callTool(app, name, args, onToolError) {
  const replies = ['[[TOOL:' + JSON.stringify({ name, args }) + ']]', '结束'];
  return app.agentToolbox.runToolLoop({ scope: 'owner', llmChat: async () => replies.shift(), onToolError });
}

export async function registerV301Tests(test) {
  await test('v301 空间刷新保留预览与高亮，跨年随笔上海时间倒序，技能画像独立展示', async () => {
    const element = () => ({ children: [], addEventListener() {}, setAttribute(k, v) { this[k] = v; },
      get textContent() { return this.children.map(c => c.textContent).join(''); },
      set textContent(value) { this.children = value ? [{ textContent: value }] : []; },
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; } });
    const ids = ['tab-space', 'reloadSpace', 'btnRefreshOverview', 'spaceStatus', 'spaceBio',
      'spacePosts', 'spacePreview', 'spaceGallery', 'cognitivePortrait'];
    const elements = Object.fromEntries(ids.map(id => [id, element()]));
    const document = { body: { dataset: {} }, addEventListener() {}, getElementById: id => elements[id],
      createElement: element, createTextNode: textContent => ({ textContent }) };
    const space = { pinnedArtifacts: ['a.md'], blogPosts: [
      { title: '旧', createdAt: '2026-12-31T15:59:00Z' }, { title: '新', createdAt: '2026-12-31T16:01:00Z' },
    ] };
    const selfPortrait = { beliefs: [], skills: Array.from({ length: 26 }, (_, i) => ({ subject: '技能' + i })) };
    const window = { addEventListener() {}, XJCommon: { api: async () => ({ space, selfPortrait, content: '正文' }) } };
    runInNewContext(readFileSync(new URL('../../ui/companion.js', import.meta.url), 'utf8'),
      { window, document, URLSearchParams, setTimeout() {} });
    await window.XJOcean.refresh('space');
    const first = elements.spacePosts.children[0];
    assert.equal(first.children[1].textContent, '新');
    assert.match(first.children[0].textContent, /2027.*00:01/);
    assert.match(JSON.stringify(elements.cognitivePortrait), /技能0.*26 项/);
    await elements.spaceGallery.children[0].onclick();
    const preview = elements.spacePreview.children[0];
    assert.equal(preview.textContent, '正文');
    space.pinnedArtifacts.unshift('b.md');
    await window.XJOcean.refresh('profile');
    assert.equal(elements.spaceGallery.children[1]['aria-pressed'], 'true');
    assert.equal(elements.spacePreview.children[0], preview);
    space.pinnedArtifacts.pop();
    await window.XJOcean.refresh('profile');
    assert.equal(elements.spacePreview.children.length, 0);
  });

  await test('v301 低精力休息后恢复并保存，随笔限八步并记录实际消耗', () => withApp(async (app, dataDir) => {
    const persona = createPersonaAutonomy({ dataDir });
    persona.save({ ...persona.load(), energy: 0.05 });
    const loop = app.autonomousLoop;
    const wake = () => loop.runWakeOnce({ fromTimer: true, withLlm: true });
    assert.equal((await wake()).mode, 'idle_rest_skip');
    const before = persona.load().energy;
    assert.ok(before > 0.22);
    assert.equal(loop.decisions.list().at(-1).energySpent, 0);
    loop.decisions.decide = () => ({ activity: 'write_journal' });
    let limit;
    app.agentToolbox.runToolLoop = async opts => { limit = opts.maxSteps; return { text: '完成' }; };
    await wake();
    assert.equal(limit, 8);
    assert.ok(before > persona.load().energy);
    assert.equal(loop.decisions.list().at(-1).energySpent, before - persona.load().energy);
  }));

  await test('v301 未绑定项目的首轮断点保存真实进度，次轮复用并合并作品', () => withApp(async (app, dataDir) => {
    const loop = app.autonomousLoop;
    loop.decisions.decide = () => ({ activity: 'explore_interest' });
    let id;
    for (const round of [1, 2]) {
      const file = round + '.md';
      app.xiaojingDesk.writeFile(file, '内容');
      const name = round === 1 ? 'desk_write' : 'desk_edit';
      app.agentToolbox.runToolLoop = async () => ({ exhausted: true, results: [
        { name: 'desk_list', ok: true }, { name, ok: true, files: [file, 'missing.md'] },
      ] });
      await loop.runWakeOnce({ withLlm: true, fromTimer: true });
      const tasks = app.taskLedger.listTasks();
      assert.equal(tasks.length, 1);
      const task = tasks[0];
      id ??= task.id;
      assert.equal(task.id, id);
      assert.equal(task.stepsDone, round * 2);
      assert.equal(task.maxSteps, 48 + (round - 1) * 2);
      assert.equal(task.lastTool, name);
      assert.ok(task.nextStep);
      assert.deepEqual(task.artifacts, ['1.md', '2.md'].slice(0, round));
      assert.equal(createLifeGoals({ dataDir }).listGoals().length, 1);
    }
  }));

  await test('v301 技能和脚本仅返回 stderr 时回调与实验室均保留脱敏原因', () => withApp(async app => {
    const fail = async () => ({ ok: false, stderr: 'x'.repeat(300) + ' sk-1234567890 运行异常', exitCode: 7, timedOut: true });
    app.selfSkills.testSkill = app.xiaojingDesk.runScript = fail;
    app.selfSkills.inspectSkill = () => ({ name: '绘画' });
    for (const name of ['skill_test', 'desk_run']) {
      let issue;
      await callTool(app, name, { id: 'skill-1' }, info => { issue = info; });
      assert.equal(issue.tool, name);
      assert.equal(issue.exitCode, 7);
      assert.equal(issue.timedOut, true);
      assert.equal(issue.stderr.length, 240);
      assert.match(issue.error, /运行异常$/);
      if (name === 'skill_test') assert.equal(issue.skillName, '绘画');
      const failure = app.evolutionLab.listFailures().find(f => f.targetScope === name);
      assert.match(failure.summary, /运行异常.*exitCode=7.*timedOut=true/);
      assert.doesNotMatch(JSON.stringify([failure, issue]), /1234567890/);
    }
  }));

  await test('v301 实验室忽略正常断点与预算暂停，捕获真实失败', () => withApp(async app => {
    const ledger = app.taskLedger;
    const { id } = ledger.createTask({ title: '任务' });
    const failures = () => app.evolutionLab.listFailures().filter(f => f.evidence.taskId === id);
    for (const status of ['checkpointed', 'running', 'paused_budget', 'running']) ledger.updateTask(id, { status });
    assert.equal(failures().length, 0);
    ledger.updateTask(id, { status: 'failed' });
    assert.deepEqual(failures().map(f => f.category), ['failed']);
  }));

  await test('v301 空间工具保护历史随笔，允许单篇追加', () => withApp(async (app, dataDir) => {
    const space = createPersonalSpace({ dataDir });
    const old = space.update({ blogPost: { title: '旧', body: '原文' } }).blogPosts[0];
    await callTool(app, 'space_update', { blogPosts: [] });
    assert.deepEqual(space.read().blogPosts, [old]);
    await callTool(app, 'space_update', { blogPosts: [], blogPost: { title: '新', body: '追加' } });
    assert.equal(space.read().blogPosts.length, 2);
    assert.deepEqual(space.read().blogPosts[1], old);
  }));
}
