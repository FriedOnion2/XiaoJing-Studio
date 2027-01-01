import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { readLifeJournal } from '../../src/life-journal.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const autoTitle = '继续上次自主活动';
const autoDesc = '根据上次工具结果继续，避免重复执行。';
const autoNext = '核对上次成果，继续完成剩余步骤';
const basic = checkpoint => ({ title: autoTitle, description: autoDesc, checkpoint: { nextAction: autoNext, ...checkpoint } });
const tool = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';

async function isolated(run, maxSteps = 12) {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, { explore: { enabled: false },
    autonomous: { enabled: false, pushToOwnerQQ: false, autoBiliOnWake: false, autoReflectDaily: false,
      maxSteps, quietHoursStart: 0, quietHoursEnd: 0 } });
  const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
  const goals = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
  const requests = [];
  const wake = async (replies, id) => {
    app.autonomousLoop.decisions.decide = () => ({ activity: id ? 'continue_project' : 'explore_interest', targetTaskId: id, reason: '选择了本轮方向' });
    requests.length = 0;
    app.llmEngine.chat = async req => {
      requests.push(req.messages.map(m => m.content).join('\n'));
      const value = replies.shift();
      return { ok: true, text: typeof value === 'function' ? value() : value || '[[PENDING]]' };
    };
    return app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
  };
  try { await run({ app, configStore, dataDir, goals, wake, requests, desk: app.xiaojingDesk }); }
  finally { await app.close(); }
}

export async function registerHandoffTests(test) {
  await test('先登记创作版本再给项目命名，后续复评和已经提交的图稿沿用原作品编号', async () => {
    for (const switchGoal of [true, false]) await isolated(async ({ goals, app, wake }) => {
      const a = switchGoal && goals.createGoal({ title: '甲稿', checkpoint: { nextAction: '再看' } });
      const result = await wake([
        ...(a ? [tool('goal_manage', { id: a.id, action: 'update', status: 'paused' })] : []),
        tool('desk_write', { path: 'poem.md', content: '一只船' }),
        tool('creative_review', { action: 'record_version', projectId: 'boat', kind: 'paper', artifactPath: 'poem.md' }),
        tool('send_owner_message', { text: '给你看', artifactPath: 'poem.md' }),
        tool('goal_manage', { action: 'create', title: '纸船' }),
        tool('creative_review', { action: 'record_review', version: 'v1', score: 7, visualCritique: '字太小' }),
        '[[PENDING]]',
      ], a?.id);
      const goal = goals.listGoals().at(-1);
      assert.equal(result.chosenGoal, '纸船');
      assert.equal(app.taskLedger.getTask(goal.id).creativeProjectId, 'boat');
      assert.equal(app.creativeReview.getProject('boat').versions[0].score, 7);
      assert.equal(app.outboxDrafts.listDrafts()[0].projectId, 'boat');
      assert.equal(app.outboxDrafts.listDrafts()[0].taskId, goal.id);
    });
  });

  await test('带断点的未来日程既不接管本轮的匿名作品和分享，也不会提前结项', async () => {
    for (const change of [true, false]) for (const order of [true, false])
      await isolated(async ({ goals, app, wake }) => {
        const a = change && goals.createGoal({ title: '甲稿', checkpoint: { nextAction: '核对' } });
        const future = new Date(Date.now() + 2 * 3600000).toISOString();
        const book = tool('goal_manage', { action: 'create', title: '明天看星星', schedule: { nextRunAt: future },
          checkpoint: { nextAction: '看星图' } });
        const work = [tool('desk_write', { path: 'poem.md', content: '纸船' }),
          tool('send_owner_message', { text: '小小的船', artifactPath: 'poem.md' })];
        await wake([...(a ? [tool('goal_manage', { id: a.id, action: 'update', status: 'paused' })] : []),
          ...(order ? [book, ...work] : [...work, book]), '[[PENDING]]'], a?.id);
        const list = goals.listGoals(), plan = list.find(g => g.title === '明天看星星');
        assert.equal(plan.status, 'active');
        assert.equal(plan.schedule.nextRunAt, future);
        assert.deepEqual(plan.checkpoint.artifacts, []);
        assert.deepEqual(app.taskLedger.getTask(plan.id).artifacts, []);
        const real = list.find(g => g.checkpoint?.artifacts?.includes('poem.md'));
        assert.ok(real);
        assert.equal(app.outboxDrafts.listDrafts()[0].taskId, real.id);
      });
  });

  await test('先留进度再明确结项，两种结案入口都清除断点，日志不再提示待续', async () => {
    for (const action of ['complete', 'update']) await isolated(async ({ goals, wake }) => {
      const a = goals.createGoal({ title: '听潮', checkpoint: { nextAction: '再听一次' } });
      const result = await wake([tool('goal_manage', { action: 'checkpoint', id: a.id, nextAction: '再看一次' }),
        tool('goal_manage', { id: a.id, action, status: 'completed' }), '已经结束了。'], a.id);
      assert.equal(result.taskCompleted, true);
      assert.equal(goals.listGoals()[0].checkpoint, null);
      assert.equal(result.checkpointSaved, false);
    });
  });

  await test('没有预先写断点的新目标，当前完成、主动结项和留待下次都能查到成果和草稿', async () => {
    for (const change of [false, true]) for (const state of ['pending', 'done', 'explicit']) {
      await isolated(async ({ goals, app, wake }) => {
        const a = change && goals.createGoal({ title: '第一份', checkpoint: { nextAction: '改天再看' } });
        const calls = [
          ...(a ? [tool('goal_manage', { action: 'update', id: a.id, status: 'paused' })] : []),
          tool('goal_manage', { action: 'create', title: '乙稿' }),
          tool('desk_write', { path: 'b.md', content: '暂留一稿' }),
          tool('send_owner_message', { text: '第一小节', artifactPath: 'b.md' }),
        ];
        if (state === 'explicit') calls.push(() => tool('goal_manage', { action: 'complete', id: goals.listGoals().at(-1).id }));
        calls.push(state === 'pending' ? '[[PENDING]]' : '写好了');
        const result = await wake(calls, a?.id);
        const list = goals.listGoals(), last = list.at(-1);
        assert.equal(list.length, change ? 2 : 1, state);
        assert.equal(result.chosenGoal, '乙稿', change + ' ' + state);
        assert.equal(result.taskCompleted, state !== 'pending');
        assert.equal(last.status, state === 'pending' ? 'active' : 'completed');
        const task = app.taskLedger.getTask(last.id);
        assert.ok(task, state);
        assert.equal(task.stepsDone, state === 'explicit' ? 4 : 3, state);
        assert.deepEqual(task.artifacts, ['b.md']);
        assert.equal(task.deliveryStatus, 'pending');
        const [draft] = app.outboxDrafts.listDrafts();
        assert.equal(draft.topic, last.title);
        assert.equal(draft.taskId, last.id);
        assert.equal(draft.projectId, last.id);
      });
    }
  });

  await test('只登记一项未来日程，不会被当作这一轮已完成的工作', async () =>
    isolated(async ({ goals, wake }) => {
      const future = new Date(Date.now() + 2 * 3600000).toISOString();
      await wake([tool('goal_manage', { action: 'create', title: '傍晚看云', schedule: { nextRunAt: future } }), '记住了']);
      assert.equal(goals.listGoals()[0].status, 'active');
      assert.equal(goals.listGoals()[0].schedule.nextRunAt, future);
    }));

  await test('切换项目前已交出的分享，附件、文字、送达和失败都属于提交时的目标', async () => {
    for (const mode of ['draft', 'text', 'sent', 'failed']) await isolated(async ({ goals, app, configStore, wake }) => {
      const a = goals.createGoal({ title: '旧稿', checkpoint: { nextAction: '核对' } });
      const hour = (new Date().getUTCHours() + 8) % 24;
      const quiet = ['text', 'draft'].includes(mode);
      configStore.save({ qq: { enabled: false, ownerQQ: '12345' }, autonomous: { pushToOwnerQQ: true,
        quietHoursStart: hour, quietHoursEnd: quiet ? (hour + 2) % 24 : hour } });
      let attempts = 0;
      app.qqService.sendOwnerMessage = async text => {
        attempts++;
        return mode === 'sent' ? { ok: true, deliveredText: text } : { ok: false, reason: '离线' };
      };
      await wake([
        tool('desk_write', { path: 'a.md', content: '甲' }),
        tool('send_owner_message', { text: '分享第一稿', ...(mode !== 'text' && { artifactPath: 'a.md' }) }),
        tool('goal_manage', { action: 'update', id: a.id, status: 'paused' }),
        tool('goal_manage', { action: 'create', title: '新稿', checkpoint: { nextAction: '再写一点' } }),
        tool('desk_write', { path: 'b.md', content: '乙' }), '[[PENDING]]',
      ], a.id);
      const [, b] = goals.listGoals();
      const [draft] = app.outboxDrafts.listDrafts();
      assert.equal(attempts, Number(!quiet));
      if (mode === 'sent') assert.equal(draft, undefined);
      else {
        assert.equal(draft.topic, a.title, mode);
        assert.equal(draft.taskId, a.id, mode);
        assert.equal(draft.projectId, a.id, mode);
        assert.equal(draft.artifactPath, mode === 'text' ? null : 'a.md');
      }
      assert.equal(app.taskLedger.getTask(b.id).deliveryStatus, 'not_required');
      if (mode !== 'text') assert.equal(app.taskLedger.getTask(a.id).deliveryStatus,
        quiet ? 'pending' : mode === 'sent' ? 'delivered' : 'failed');
      if (mode === 'draft') {
        configStore.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0 } });
        app.qqService.sendOwnerMessage = async text => ({ ok: true, deliveredText: text });
        assert.equal((await wake([], b.id)).mode, 'artifact_retry');
        assert.equal(app.taskLedger.getTask(a.id).deliveryStatus, 'delivered');
        assert.equal(app.taskLedger.getTask(b.id).deliveryStatus, 'not_required');
      }
    });
  });

  await test('旧项目暂停后临时留的作品只跟随本段新生成的断点', async () =>
    isolated(async ({ goals, app, wake }) => {
      const a = goals.createGoal({ title: '旧稿', checkpoint: { nextAction: '核对' } });
      await wake([tool('goal_manage', { action: 'update', id: a.id, status: 'paused' }),
        tool('desk_write', { path: 'b.md', content: '下一稿' }),
        tool('send_owner_message', { text: '小小的片段', artifactPath: 'b.md' }), '[[PENDING]]'], a.id);
      const [, b] = goals.listGoals();
      const [draft] = app.outboxDrafts.listDrafts();
      assert.equal(draft.taskId, b.id);
      assert.equal(draft.projectId, b.id);
      assert.equal(app.taskLedger.getTask(a.id).deliveryStatus, 'not_required');
      assert.equal(app.taskLedger.getTask(b.id).deliveryStatus, 'pending');
    }));

  await test('先暂停再恢复已有目标或新建空白目标，后面的稿子留在选中的项目里', async () => {
    for (const mode of ['resume', 'new', 'same']) await isolated(async ({ app, goals, wake, requests }) => {
      const a = goals.createGoal({ title: '旧稿', checkpoint: { nextAction: '先放一放' } });
      const b = mode === 'resume' ? goals.createGoal({ title: '新稿', status: 'paused', checkpoint: { nextAction: '再想想' } }) : null;
      const chosen = mode === 'same' ? a : b;
      const result = await wake([
        tool('desk_write', { path: 'a.md', content: '第一稿' }),
        tool('goal_manage', { action: 'update', id: a.id, status: 'paused' }),
        tool('goal_manage', chosen ? { action: 'update', id: chosen.id, status: 'active' } : { action: 'create', title: '新稿' }),
        tool('desk_write', { path: 'b.md', content: '第二稿' }),
        '[[PENDING]]',
      ], a.id);
      const all = goals.listGoals(), dest = all.at(-1);
      assert.equal(all.length, mode === 'same' ? 1 : 2, mode);
      assert.equal(result.chosenGoal, dest.title, mode);
      assert.ok(requests.at(-1).includes(dest.id));
      const files = mode === 'same' ? ['a.md', 'b.md'] : ['b.md'];
      assert.deepEqual(dest.checkpoint.artifacts, files);
      assert.deepEqual(app.taskLedger.getTask(dest.id).artifacts, files);
      assert.equal(app.taskLedger.getTask(dest.id).stepsDone, mode === 'same' ? 4 : 2);
    });
  });

  await test('同一轮换项目时分别核销已经完成的待办，保留暂停、放弃和仍在继续的待办', async () => {
    for (const [status, finish] of [['paused', true], ['completed', false], ['completed', true], ['abandoned', false]]) {
      await isolated(async ({ goals, wake, dataDir }) => {
        const persona = createPersonaAutonomy({ dataDir });
        const add = title => goals.createGoal({ title, checkpoint: { nextAction: '再看一遍' },
          intentId: persona.addProspectiveIntent({ action: '校对' + title, triggerValue: title }).id });
        const a = add('甲稿'), b = add('乙稿');
        await wake([
          tool('goal_manage', { action: 'update', id: a.id, status }),
          tool('goal_manage', { action: 'checkpoint', id: b.id, nextAction: '再看一下' }),
          ...(finish ? [tool('goal_manage', { action: 'complete', id: b.id }), '读好了'] : ['[[PENDING]]']),
        ], a.id);
        const intents = persona.load().prospectiveIntents;
        assert.equal(intents.find(t => t.id === a.intentId).status, status === 'completed' ? 'done' : 'pending', status);
        assert.equal(intents.find(t => t.id === b.intentId).status, finish ? 'done' : 'pending', status);
      });
    }
  });

  await test('暂停项目后临时开始的新稿不会接走旧待办', async () =>
    isolated(async ({ goals, wake, dataDir }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const pending = persona.addProspectiveIntent({ action: '回看原稿', triggerValue: '原稿' });
      const a = goals.createGoal({ title: '甲稿', intentId: pending.id, checkpoint: { nextAction: '核对' } });
      await wake([tool('goal_manage', { action: 'update', id: a.id, status: 'paused' }),
        tool('desk_write', { path: 'b.md', content: '无关的内容' }), '[[PENDING]]'], a.id);
      const [old, next] = goals.listGoals();
      assert.equal(old.intentId, pending.id);
      assert.equal(next.intentId, undefined);
      assert.equal(persona.load().prospectiveIntents.find(t => t.id === pending.id).status, 'pending');
    }));

  await test('短列表可辨认各个目标，很多旧稿也不截断编号。按页取回题名和目标自己的下一步', async () =>
    isolated(async ({ goals, app }) => {
      const list = [];
      for (const name of ['画册', '灯罩', '书签']) {
        const files = Array.from({ length: 50 }, (_, i) => name + '/旧试验稿第' + i + '页'.repeat(29) + '.txt');
        list.push(goals.createGoal({ title: name, checkpoint: { stepSummary: '旧记录'.repeat(300),
          artifacts: files, nextAction: '继续看' + name } }));
      }
      let n = 0, sent;
      await app.agentToolbox.runToolLoop({ scope: 'autonomous', maxSteps: 2, llmChat: ({ messages }) => {
        if (!n++) return tool('goal_manage', { action: 'list' });
        sent = messages.at(-1).content;
        return '结束';
      } });
      for (const g of list) assert.ok(sent.includes(g.id) && sent.includes(g.checkpoint.nextAction));
      assert.doesNotMatch(sent, /中段已省略|旧记录/);
      assert.ok(sent.length < 1600);
    }));

  await test('区分完全相同的只读查询、不同参数、写入和复查，统计不携带正文', async () =>
    isolated(async ({ app, desk }) => {
      desk.writeFile('a.txt', '不要透露的内容');
      const list = tool('desk_list', {});
      const space = tool('space_read', {});
      const replies = [list, space, list, tool('desk_list', { path: '.' }), space,
        tool('desk_write', { path: 'b.txt', content: '第二份资料' }), list, space, '结束'];
      const prompts = [];
      const out = await app.agentToolbox.runToolLoop({ scope: 'autonomous', maxSteps: 12, llmChat: ({ messages }) => {
        prompts.push(messages.at(-1)?.content || '');
        return replies.shift();
      } });
      assert.equal(out.toolUsage.unchangedViews, 2);
      assert.equal(out.toolUsage.repeatedPages, 0);
      assert.match(prompts[3], /结果未变/);
      assert.doesNotMatch(prompts[4] + prompts[7] + prompts[8], /结果未变/);
      assert.doesNotMatch(JSON.stringify(out.toolUsage), /a.txt|不要透露|第二份/);
      assert.equal(out.stalled, false);
    }));

  await test('区分截断调用和完整但错误的 JSON，不修补执行写入，也不回显工具正文', async () =>
    isolated(async ({ app, desk }) => {
      const bad = '{"name":"desk_write","args":{"path":"secret.txt","content":"不应写入"}';
      const replies = ['[[TOOL:' + bad, '[[TOOL:' + bad + ',}]]', '结束'];
      const prompts = [];
      const out = await app.agentToolbox.runToolLoop({ scope: 'autonomous', maxSteps: 5, llmChat: ({ messages }) => {
        prompts.push(messages.at(-1)?.content || '');
        return replies.shift();
      } });
      assert.equal(out.toolUsage.malformedCalls, 2);
      assert.equal(out.toolUsage.incompleteCalls, 1);
      assert.match(prompts[1], /未闭合|不完整/);
      assert.match(prompts[2], /JSON/);
      assert.doesNotMatch(prompts[1] + prompts[2], /secret|不应写入/);
      assert.throws(() => desk.readFile('secret.txt'));
    }));
  await test('查看长期项目用编号翻页，文件保持完整路径，列表和原始数据兼容', async () =>
    isolated(async ({ goals, desk, app }) => {
      const paths = Array.from({ length: 37 }, (_, i) => 'chapter/' + i + '.md');
      for (const name of paths) desk.writeFile(name, '只保留文件名，不带私稿正文');
      const g = goals.createGoal(basic({ artifacts: paths, stepSummary: '读过 chapter/0.md，desk_write 完成 chapter/36.md' }));
      const collected = [];
      let next = 0;
      do {
        const request = tool('goal_manage', { action: 'inspect', id: g.id, offset: next });
        let n = 0;
        const out = await app.agentToolbox.runToolLoop({ scope: 'autonomous', maxSteps: 2, llmChat: () => n++ ? '结束' : request });
        assert.ok(out.results[0].ok);
        const result = out.results[0].result;
        assert.equal(result.id, g.id);
        assert.doesNotMatch(JSON.stringify(result), /私稿正文/);
        collected.push(...result.artifacts.map(x => x.path));
        next = result.next;
      } while (next != null && collected.length < 39);
      assert.deepEqual(collected, paths.toReversed());
      const { url, token } = await app.listen(0);
      const get = async route => (await fetch(url + '/api/' + route, { headers: { 'x-xj-token': token } })).json();
      const page = await get('life-goals');
      assert.deepEqual(page.goals, [g]);
      assert.match(page.views[g.id].title, /36\.md/);
      assert.equal(page.views[g.id].recent.length, 3);
      assert.doesNotMatch(page.views[g.id].step, /desk_write 完成/);
      assert.match((await get('tasks/ledger')).tasks[0].displayTitle, /36\.md/);
    }));

  await test('共用参考资料的不同作品，或同时对上两个目标时，不把后来工作写进第一个目标', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('guide.md', '共同资料');
      const use = file => [tool('desk_read', { path: 'guide.md' }), tool('desk_write', { path: file, content: '草稿' }), '[[PENDING]]'];
      await wake(use('one.md'));
      await wake(use('two.md'));
      const [a, b] = goals.listGoals();
      assert.ok(a && b);
      goals.saveCheckpoint(b.id, { artifacts: ['two.md', 'one.md'] });
      await wake(use('one.md'));
      assert.equal(goals.listGoals().length, 3);
      assert.deepEqual(goals.listGoals()[0], a);
    }));
  await test('保留亲自写的断点，自动统计只描述过程；正文不进入摘要，修改过的同名成果必须重新核对', async () =>
    isolated(async ({ desk, app, goals, wake, requests, dataDir }) => {
      const g = goals.createGoal({ title: '校对草稿', checkpoint: {
        stepSummary: '还缺两处标点', nextAction: '先读第二段', obstacle: '第二句太长', tried: '断成两段' } });
      const w = await wake([tool('desk_write', { path: 'proof.txt', content: '不可出现在交接里的内容' }),
        tool('desk_list', {}), '[[PENDING]]'], g.id);
      assert.ok(w.checkpointSaved);
      const cp = goals.listGoals()[0].checkpoint;
      assert.equal(cp.stepSummary, '还缺两处标点');
      assert.equal(cp.nextAction, '先读第二段');
      assert.doesNotMatch(JSON.stringify(cp), /不可出现在交接/);
      assert.match(goals.buildGoalsPromptBlock(), /proof.txt.*一致/);
      const file = desk.resolveArtifactPath('proof.txt');
      const orig = fs.statSync(file);
      fs.writeFileSync(file, '不可出现在交接里的替代');
      fs.utimesSync(file, orig.atime, orig.mtime);
      const restarted = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
      assert.match(restarted.buildGoalsPromptBlock(), /proof.txt.*变更/);
      await wake(['[[REST]]'], g.id);
      assert.match(requests[0], /proof.txt.*变更/);
      assert.doesNotMatch(requests[0], /不可出现在交接/);
      desk.deleteFile('proof.txt');
      assert.match(restarted.buildGoalsPromptBlock(), /proof.txt.*无法核验/);
    }));

  await test('页面翻到末尾和读工具成功不能代替项目验收，明确完成仍需可核对的进度', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('story.txt', '上半句\n下半句');
      const g = goals.createGoal(basic({ nextAction: '给故事补一个结尾', artifacts: ['story.txt'] }));
      const result = await wake([tool('desk_read', { path: 'story.txt' }), '看了一遍。'], g.id);
      assert.equal(result.taskCompleted, false);
      assert.equal(goals.listGoals()[0].status, 'active');
      assert.equal(goals.listGoals()[0].checkpoint.nextAction, '给故事补一个结尾');
      const done = await wake([tool('desk_edit', { path: 'story.txt', target: '下半句', replacement: '结尾' }), '已经补好结尾。'], g.id);
      assert.equal(done.taskCompleted, true);
    }));

  await test('阅读范围不同的两次匿名探索不合并，只有共同路径不足以合并进已有明确项目', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('r1.md', '草稿\n一');
      desk.writeFile('r2.md', '新稿\n二');
      for (const file of ['r1.md', 'r2.md']) await wake([tool('desk_read', { path: file, endLine: 1 }), '[[PENDING]]']);
      const list = goals.listGoals();
      assert.equal(list.length, 2);
      assert.deepEqual(list.map(g => g.checkpoint.reading.map(i => i.path)), [['r1.md'], ['r2.md']]);
    }));

  await test('有三项同名活动时，简短提示给每一项留下完整编号和最近依据', () => {
    const goals = createLifeGoals({ dataDir: makeTempDir() });
    const list = ['灯影', '水彩', '纸艺'].map(name => goals.createGoal(basic({
      artifacts: [...Array.from({ length: 24 }, (_, i) => '长长的旧稿目录/上个版本/脚本' + i + '.js'), name + '.svg'],
      stepSummary: '上次翻过旧稿。'.repeat(140) + '最后已完成' + name, obstacle: '之前的尝试'.repeat(35),
    })));
    const compact = goals.buildGoalsPromptBlock({ goals: list, maxChars: 400 });
    assert.ok(compact.length <= 400);
    for (const g of list) {
      assert.equal(compact.split(g.id).length, 2);
      assert.ok(compact.includes(g.checkpoint.artifacts.at(-1)));
    }
    const long = goals.buildGoalsPromptBlock({ goals: [list[0]] });
    assert.match(long, /最后已完成灯影/);
    assert.match(long, /灯影\.svg/);
    assert.deepEqual(goals.listGoals(), list);
  });

  await test('续做提示聚焦选中的项目，保留自己的下一步和问题，不重复塞满早期文件', async () =>
    isolated(async ({ goals, desk, wake, requests, app }) => {
      const files = Array.from({ length: 23 }, (_, i) => 'old/previous-stage-' + i + '.txt');
      for (const file of files) desk.writeFile(file, '作品内容不可直接当作提示');
      desk.writeFile('final/last.txt', '要验收的版本');
      desk.writeFile('other/snow.txt', '另一段文字');
      const other = goals.createGoal(basic({ artifacts: ['other/snow.txt'], obstacle: '其他项目的问题' }));
      const current = goals.createGoal(basic({ artifacts: [...files, 'final/last.txt'], obstacle: '主画面被遮住',
        nextAction: '试一试把窗框下移', tried: '调过边距', stepSummary: '自己留下的进展' }));
      const before = JSON.stringify(goals.listGoals());
      const result = await wake(['[[REST]]'], current.id);
      assert.equal(result.mode, 'idle_rest_skip');
      assert.equal(requests[0].split(current.id).length, 2);
      assert.match(requests[0], /final\/last.txt/);
      assert.doesNotMatch(requests[0], /previous-stage-0\.txt|其他项目的问题|作品内容不可直接当作提示/);
      assert.match(requests[0], /主画面被遮住/);
      assert.match(requests[0], /试一试把窗框下移/);
      assert.match(requests[0], /调过边距/);
      assert.equal(JSON.stringify(goals.listGoals()), before);
      assert.equal(app.taskLedger.getTask(other.id).artifacts.length, 1);
    }));

  await test('不同的无标题探索不会因为默认名称相同而混合阅读位置和作品，同文件仍可接续', async () =>
    isolated(async ({ goals, wake }) => {
      const write = file => [tool('desk_write', { path: file, content: '草稿' }), '[[PENDING]]'];
      await wake(write('one/a.txt'));
      await wake(write('two/b.txt'));
      let list = goals.listGoals();
      assert.equal(list.length, 2);
      assert.deepEqual(list.map(g => g.checkpoint.artifacts), [['one/a.txt'], ['two/b.txt']]);
      await wake(write('two/b.txt'));
      list = goals.listGoals();
      assert.equal(list.length, 2);
      assert.deepEqual(list.map(g => g.checkpoint.artifacts), [['one/a.txt'], ['two/b.txt']]);
    }));

  await test('旧工具记录从半截路径开始时也不混入个人结论，独立写下的步骤保留', () => {
    const store = createLifeGoals({ dataDir: makeTempDir() });
    const log = '三页.txt ×2，desk_list 完成，读过 旧稿.md，space_read 完成 ×2';
    const last = '已经看完三页，最后一句要再想想';
    const g = store.createGoal(basic({ stepSummary: log + '；' + last }));
    assert.equal(store.displayGoal(g).step, last);
    assert.equal(store.listGoals()[0].checkpoint.stepSummary, log + '；' + last);
  });

  await test('写作任务只做查询和整理也不能自动结项，阅读任务可以正常结束', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('r.txt', '现有原文');
      const g = goals.createGoal(basic({ nextAction: '修改最后两行', artifacts: ['r.txt'] }));
      const inspect = [tool('desk_read', { path: 'r.txt' }), tool('space_read', {}), tool('skill_list', {}), '看完了。'];
      const out = await wake([...inspect], g.id);
      assert.ok(out.checkpointSaved);
      assert.equal(out.taskCompleted, false);
      const reading = goals.createGoal({ title: '读一遍', checkpoint: { nextAction: '通读全文' } });
      assert.equal((await wake([...inspect], reading.id)).taskCompleted, true);
    }));

  await test('超过五十个文件后重写早期草稿，近期列表和版本核验保留该文件', async () =>
    isolated(async ({ goals, wake, desk }) => {
      const paths = Array.from({ length: 50 }, (_, i) => 'series/' + i + '.md');
      desk.writeFile(paths[0], '草稿');
      const g = goals.createGoal(basic({ artifacts: paths }));
      await wake([tool('desk_write', { path: paths[0], content: '改稿' }),
        tool('desk_write', { path: 'series/50.md', content: '新稿' }), '[[PENDING]]'], g.id);
      const updated = goals.listGoals()[0];
      assert.equal(updated.checkpoint.artifacts.length, 50);
      const { recent } = goals.displayGoal(updated);
      assert.deepEqual(recent.slice(0, 2).map(r => r.path), ['series/50.md', paths[0]]);
      assert.equal(recent[1].status, '版本一致');
    }));

  await test('重启时较早到期的另一份旧稿不会挤掉刚排好的休息间隔，新日程仍优先', async () => {
    const { createAutonomousLoop } = await import('../../src/autonomous.mjs');
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir, { autonomous: { intervalMinutes: 35, useLlmOnWake: true } });
    const min = 60000, ended = Date.parse('2026-04-01T03:00:00Z');
    let now = ended - 100 * min;
    const clock = () => new Date(now);
    const goals = createLifeGoals({ dataDir, clock });
    const record = (name, when) => goals.createGoal({ title: name, checkpoint: { nextAction: '接着看' },
      schedule: { nextRunAt: new Date(when).toISOString() } });
    const older = record('旧稿', ended - 100 * min);
    const recent = record('新稿', ended - 90 * min);
    now = ended + 5 * min;
    const restart = () => createAutonomousLoop({ configStore, clock, agentToolbox: {},
      traceHub: { record() {}, newCorrelationId: () => 'test' } });
    const history = restart().decisions;
    history.recordOutcome({ targetTaskId: older.id, activity: 'continue_project', outcome: 'interrupted', nowMs: ended - 60 * min });
    history.recordOutcome({ targetTaskId: recent.id, activity: 'share_with_owner', outcome: 'completed', projectPending: true, nowMs: ended });
    function scheduled(expected) {
      const loop = restart();
      try { assert.equal(Date.parse(loop.start().nextWakeAt), expected); }
      finally { loop.stop(); }
    }
    scheduled(ended + 35 * min);
    const next = record('稍后核对', now + 2 * min);
    scheduled(now + 2 * min);
    now += 3 * min;
    scheduled(now);
    goals.updateGoal(next.id, { status: 'paused' });
    scheduled(ended + 35 * min);
    now = ended + 36 * min;
    scheduled(now);
  });

  await test('重启后按新日程唤醒时，真正交给决策的也只有新日程', async () => {
    const { createAutonomousLoop } = await import('../../src/autonomous.mjs');
    const dataDir = makeTempDir(), min = 60000, ended = Date.parse('2026-04-01T03:00:00Z');
    const configStore = testConfig(dataDir, { autonomous: { intervalMinutes: 35, useLlmOnWake: true } });
    let now = ended - 100 * min;
    const clock = () => new Date(now);
    const goals = createLifeGoals({ dataDir, clock });
    const record = (name, when) => goals.createGoal({ title: name, checkpoint: { nextAction: '接着看' },
      schedule: { nextRunAt: new Date(when).toISOString() } });
    const older = record('旧稿', now), recent = record('近稿', now + min);
    now = ended + 5 * min;
    const restart = () => createAutonomousLoop({ configStore, clock, agentToolbox: {},
      traceHub: { record() {}, newCorrelationId: () => 'test' } });
    const history = restart().decisions;
    history.recordOutcome({ targetTaskId: older.id, activity: 'continue_project', outcome: 'interrupted', nowMs: ended - 60 * min });
    history.recordOutcome({ targetTaskId: recent.id, activity: 'continue_project', outcome: 'interrupted', nowMs: ended });
    const next = record('稍后核对', now + 2 * min);
    const live = restart();
    try {
      now = Date.parse(live.start().nextWakeAt);
      assert.equal(now, ended + 7 * min);
      let received;
      live.decisions.decide = input => {
        received = input.activeTasks.map(g => g.id);
        return { activity: 'rest_quietly', reason: '保留原稿' };
      };
      await live.runWakeOnce({ withLlm: true, fromTimer: true });
      assert.deepEqual(received, [next.id]);
    } finally { live.stop(); }
  });

  await test('格式错误的参数不会进入下一轮完整提示，包含右括号的源码也不会混进对话开场', async () =>
    isolated(async ({ app, desk }) => {
      const { buildAgyPrompt } = await import('../../src/agy-cli.mjs');
      const bad = '{"name":"desk_write","args":{"path":"secret.txt","content":"不应写入"}';
      for (const input of ['[[TOOL:' + bad, '[[ TOOL: ' + bad + ',}]]', '[[TOOL:' + bad + ',}]]',
        tool('desk_list', {}) + '[[TOOL:' + bad]) {
        const prompts = [], prefaces = [];
        await app.agentToolbox.runToolLoop({ scope: 'owner', maxSteps: 4, llmChat: request => {
          prompts.push(buildAgyPrompt(request));
          return prompts.length === 1 ? input : '结束';
        }, onProgressText: t => prefaces.push(t) });
        assert.ok(prompts[1]);
        assert.doesNotMatch(prompts[1], /secret\.txt|不应写入/);
        assert.deepEqual(prefaces, []);
      }
      const content = 'const matrix = [[1,2]]; // 私密草稿';
      const replies = ['我试试看。' + tool('desk_write', { path: 'board.js', content }), '结束'];
      const prefaces = [];
      await app.agentToolbox.runToolLoop({ scope: 'owner', maxSteps: 4, llmChat: () => replies.shift(),
        onProgressText: t => prefaces.push(t) });
      assert.deepEqual(prefaces, ['我试试看。']);
      assert.ok(JSON.stringify(desk.readFile('board.js')).includes('私密草稿'));
    }));

  await test('达到步数上限后的收尾也只保留工具标记前面的文字', async () =>
    isolated(async ({ app }) => {
      const replies = [tool('desk_list', {}), '这次先到这里。' + tool('desk_write', { path: 'a.txt', content: ']] 旧稿信息' })];
      const result = await app.agentToolbox.runToolLoop({ scope: 'owner', maxSteps: 1, llmChat: () => replies.shift() });
      assert.equal(result.text, '这次先到这里。');
    }));

  await test('下一步要求渲染时，直接完成、更新状态和按日程结算都要核验图片', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('draft.py', 'print("scene")');
      const goal = goals.createGoal({ title: '林间小路', checkpoint: {
        nextAction: '用 Blender 渲染最终图', artifacts: ['draft.py'] } });
      const get = () => goals.listGoals().find(g => g.id === goal.id);
      for (const args of [{ action: 'complete' }, { action: 'update', status: 'completed', checkpoint: null }]) {
        const result = await wake([tool('goal_manage', { ...args, id: goal.id }), '结束'], goal.id);
        assert.equal(result.taskCompleted, false);
        assert.equal(get().status, 'active');
        assert.equal(get().checkpoint.nextAction, goal.checkpoint.nextAction);
      }
      assert.equal(goals.completeRun(goal.id).status, 'active');
      assert.throws(() => goals.createGoal({ title: '林间小路', status: 'completed', checkpoint: goal.checkpoint }), /验收/);
    }));

  await test('改指定脚本不能拿旧稿和无关便签或同类型的新文件自动结案，实际改稿才算', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('scene/draw.py', 'print(1)');
      const goal = goals.createGoal({ title: '修复代码', checkpoint: {
        nextAction: '修改 scene/draw.py 的背景', artifacts: ['scene/draw.py'] } });
      for (const path of ['memo.txt', 'sky.py', 'other/draw.py']) {
        const result = await wake([tool('desk_write', { path, content: 'print(2)' }), '记下想法了'], goal.id);
        assert.ok(result.artifactsCreated);
        assert.equal(result.taskCompleted, false);
        assert.equal(goals.listGoals()[0].checkpoint.nextAction, goal.checkpoint.nextAction);
      }
      const done = await wake([tool('desk_write', { path: 'scene/draw.py', content: 'print(3)' }), '好了'], goal.id);
      assert.equal(done.taskCompleted, true);
      assert.equal(goals.listGoals()[0].status, 'completed');
    }));

  await test('只核对既有成稿后可以明确结案，清空断点与本轮结果一致', async () =>
    isolated(async ({ goals, wake, desk }) => {
      desk.writeFile('draw.py', 'print(1)');
      const goal = goals.createGoal({ title: '查看草稿', checkpoint: {
        nextAction: '修改 draw.py', artifacts: ['draw.py'] } });
      const result = await wake([tool('desk_read', { path: 'draw.py' }),
        tool('goal_manage', { id: goal.id, action: 'complete' }), '原来已经改过了。'], goal.id);
      assert.equal(result.taskCompleted, true);
      assert.equal(goals.listGoals()[0].status, 'completed');
      assert.equal(goals.listGoals()[0].checkpoint, null);
    }));

  await test('暂停旧项目再改做另一件事，已写文件、已读位置、工具计数和当前目标分别归档', async () =>
    isolated(async ({ goals, wake, app, desk, requests }) => {
      const a = goals.createGoal({ title: '旧稿', checkpoint: { nextAction: '下回再看' } });
      const write = path => tool('desk_write', { path, content: '一\n二\n三' });
      const read = path => tool('desk_read', { path, endLine: 1 });
      const result = await wake([write('first.txt'), read('first.txt'),
        tool('goal_manage', { action: 'update', id: a.id, status: 'paused' }),
        tool('goal_manage', { action: 'create', title: '新稿', checkpoint: { nextAction: '补一行' } }),
        write('second.txt'), read('second.txt'), '[[PENDING]]'], a.id);
      const [old, next] = goals.listGoals();
      assert.equal(old.status, 'paused');
      assert.equal(next.status, 'active');
      assert.equal(result.chosenGoal, next.title);
      assert.equal(result.checkpointSaved, true);
      assert.equal(result.toolUsage.deskReads, 2);
      assert.deepEqual(result.toolsUsed, ['desk_write', 'desk_read', 'goal_manage', 'goal_manage', 'desk_write', 'desk_read']);
      assert.ok(requests.at(-1).includes(next.id));
      for (const [g, file, other] of [[old, 'first.txt', 'second.txt'], [next, 'second.txt', 'first.txt']]) {
        const t = app.taskLedger.getTask(g.id);
        assert.deepEqual(t.artifacts, [file]);
        assert.deepEqual(g.checkpoint.artifacts, [file]);
        assert.deepEqual(g.checkpoint.reading.map(x => x.path), [file]);
        assert.equal(t.stepsDone, 3);
        assert.equal(t.status, 'checkpointed');
        assert.ok(!JSON.stringify(g.checkpoint).includes(other));
        assert.ok(desk.readFile(file));
      }
    }));

  await test('同轮结案后为已有项目写断点，后续文件不计入已结束的项目', async () =>
    isolated(async ({ goals, wake, app }) => {
      const a = goals.createGoal({ title: '先休息一下', checkpoint: { nextAction: '回顾' } });
      const b = goals.createGoal({ title: '下一篇', checkpoint: { nextAction: '再看' } });
      const out = await wake([tool('goal_manage', { action: 'complete', id: a.id }) +
        tool('goal_manage', { action: 'checkpoint', id: b.id, nextAction: '再写一点' }) +
        tool('desk_write', { path: 'b.md', content: '第二段' }), '[[PENDING]]'], a.id);
      assert.deepEqual(app.taskLedger.getTask(a.id).artifacts, []);
      assert.equal(app.taskLedger.getTask(a.id).status, 'completed');
      assert.equal(out.chosenGoal, b.title);
      assert.equal(out.taskCompleted, false);
      assert.deepEqual(goals.listGoals()[1].checkpoint.artifacts, ['b.md']);
    }));
  await test('延期后保留待办、书签和新时间，切换项目后延期同样有效', async () => {
    for (const opening of ['延期', 'paused', 'completed']) await isolated(async ({ dataDir, goals, wake, desk, app }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const intent = persona.addProspectiveIntent({ action: '校对海浪', triggerValue: '海浪' });
      const first = opening !== '延期' && goals.createGoal({ title: '一号', checkpoint: { nextAction: '核对' } });
      const g = goals.createGoal({ title: '二号', intentId: intent.id, checkpoint: { nextAction: '选一段' } });
      desk.writeFile('book.md', '甲\n乙\n丙');
      const future = new Date(Date.now() + 86400000).toISOString();
      const result = await wake([
        ...(first ? [tool('goal_manage', { action: 'update', id: first.id, status: opening }),
          tool('goal_manage', { action: 'update', id: g.id, status: 'active' })] : []),
        tool('desk_read', { path: 'book.md', startLine: 2, endLine: 2 }),
        tool('goal_manage', { action: 'update', id: g.id, title: '海潮', schedule: { nextRunAt: future } }),
        '明天再看。',
      ], first?.id || g.id);
      assert.equal(result.taskCompleted, false);
      assert.equal(result.checkpointSaved, true);
      assert.equal(result.chosenGoal, '海潮');
      assert.equal(persona.load().prospectiveIntents.find(x => x.id === intent.id).status, 'pending');
      const current = goals.listGoals().find(x => x.id === g.id);
      assert.equal(current.status, 'active');
      assert.equal(current.schedule.nextRunAt, future);
      assert.equal(current.checkpoint.reading[0].next.startLine, 3);
      assert.equal(goals.pickDueGoals().length, 0);
      assert.equal(app.taskLedger.getTask(g.id).status, 'checkpointed');
      assert.equal(app.autonomousLoop.decisions.list().at(-1).projectPending, true);
      assert.equal(readLifeJournal(dataDir, 1)[0].taskCompleted, false);
    });
  });

  await test('最后一次工具明确结项后单独记录额度用尽，待办与决策同步', async () => {
    for (const action of ['complete', 'update']) await isolated(async ({ dataDir, goals, wake, app }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const intent = persona.addProspectiveIntent({ action: '回想昨天', triggerValue: '昨天' });
      const g = goals.createGoal({ title: '回想', intentId: intent.id, checkpoint: { nextAction: '核对' } });
      const result = await wake([tool('goal_manage', { id: g.id, action, status: 'completed' })], g.id);
      assert.equal(goals.listGoals()[0].status, 'completed');
      assert.equal(app.taskLedger.getTask(g.id).status, 'completed');
      assert.equal(persona.load().prospectiveIntents.find(x => x.id === intent.id).status, 'done');
      assert.equal(result.budgetExhausted, true);
      assert.equal(result.taskCompleted, true);
      assert.equal(result.checkpointSaved, false);
      const record = readLifeJournal(dataDir, 1)[0];
      assert.equal(record.taskCompleted, true);
      assert.equal(record.toolUsage.stopReason, 'budget');
      assert.match(record.status, /已完成/);
      assert.match(record.status, /额度用尽/);
      const decision = app.autonomousLoop.decisions.list().at(-1);
      assert.equal(decision.outcome, 'completed');
      assert.ok(!decision.projectPending);
    }, 1);
  });
  await test('结项后模型断线仍保留已完成和故障两项事实，不重开项目', async () =>
    isolated(async ({ app, dataDir, goals }) => {
      const g = goals.createGoal({ title: '潮声', checkpoint: { nextAction: '看末页' } });
      app.autonomousLoop.decisions.decide = () => ({ activity: 'continue_project', targetTaskId: g.id });
      let n = 0;
      app.llmEngine.chat = async () => n++ ? { ok: false } :
        { ok: true, text: tool('goal_manage', { id: g.id, action: 'complete' }) };
      const result = await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
      assert.equal(result.ok, false);
      assert.equal(result.taskCompleted, true);
      const record = readLifeJournal(dataDir, 1)[0];
      assert.equal(record.toolUsage.stopReason, 'model_error');
      assert.match(record.status, /已完成/);
      assert.match(record.status, /模型未正常返回/);
      assert.equal(goals.listGoals().length, 1);
      assert.equal(goals.listGoals()[0].status, 'completed');
      const decision = app.autonomousLoop.decisions.list().at(-1);
      assert.equal(decision.outcome, 'failed');
      assert.ok(!decision.projectPending);
    }));

  await test('明确结项再继续别的项目，整轮记录与最后一个项目分开', async () => {
    for (const finish of [false, true]) await isolated(async ({ goals, app, dataDir, wake }) => {
      const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '看' } });
      const b = goals.createGoal({ title: '乙', checkpoint: { nextAction: '听' } });
      const result = await wake([
        tool('goal_manage', { action: 'complete', id: a.id }),
        tool('goal_manage', { action: 'update', id: b.id, status: 'active' }),
        tool('goal_manage', { action: finish ? 'complete' : 'checkpoint', id: b.id, nextAction: '再听' }),
      ], a.id);
      assert.equal(result.chosenGoal, '乙');
      assert.equal(result.taskCompleted, finish);
      const record = readLifeJournal(dataDir, 1)[0];
      assert.equal(record.toolUsage.explicitCompletions, finish ? 2 : 1);
      assert.equal(record.checkpointSaved, !finish);
      assert.equal(!!app.autonomousLoop.decisions.list().at(-1).projectPending, !finish);
    }, 3);
  });

  await test('暂停时确实保存了书签或新稿才记为本轮已保存', async () => {
    for (const method of ['read', 'write', 'pause']) await isolated(async ({ app, dataDir, goals, desk, wake }) => {
      const g = goals.createGoal({ title: '树影', checkpoint: { nextAction: '看看' } });
      desk.writeFile('book.md', '晴\n雨');
      const result = await wake([
        ...(method === 'read' ? [tool('desk_read', { path: 'book.md', endLine: 1 })]
          : method === 'write' ? [tool('desk_write', { path: 'note.txt', content: '晴' })] : []),
        tool('goal_manage', { action: 'update', id: g.id, status: 'paused' }), '[[PENDING]]',
      ], g.id);
      assert.equal(goals.listGoals()[0].status, 'paused');
      assert.equal(app.taskLedger.getTask(g.id).projectPaused, true);
      assert.equal(result.taskCompleted, false);
      assert.equal(readLifeJournal(dataDir, 1)[0].checkpointSaved, method !== 'pause');
    });
  });
  await test('读完一页同批暂停，收到结果后保留已读位置，下一轮不漏读也不重读', async () => {
    for (const mode of ['pause', 'same', 'other', 'return', 'budget', 'error', 'pauseFirst', 'differentFile']) {
      await isolated(async ({ goals, app, dataDir, desk }) => {
        const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '看后文' } });
        const b = goals.createGoal({ title: '乙', checkpoint: { nextAction: '复核' } });
        const lines = Array.from({ length: 15 }, (_, i) => '句子' + (i + 1) + '。');
        desk.writeFile('book.md', lines.join('\n'));
        desk.writeFile('new.md', lines.join('\n'));
        const read = (n, path = 'book.md') => tool('desk_read', { path, ...(n ? { startLine: n, endLine: n } : {}) });
        const change = (g, status) => tool('goal_manage', { action: 'update', id: g.id, status });
        const second = [read(7), change(a, 'paused')];
        if (mode === 'other' || mode === 'budget' || mode === 'error') second.push(change(b, 'active'), read(13));
        if (mode === 'same' || mode === 'differentFile') second.push(change(a, 'active'));
        if (mode === 'differentFile') second.push(read(3, 'new.md'));
        const queue = [...(mode === 'pauseFirst' ? [] : [read(6)]), second.join('\n')];
        if (mode === 'return') queue.push(change(a, 'active'), read());
        queue.push('[[PENDING]]');
        const latest = [];
        app.autonomousLoop.decisions.decide = () => ({ activity: 'continue_project', targetTaskId: a.id });
        app.llmEngine.chat = async ({ messages }) => {
          if (mode === 'error' && !latest.length && messages.length >= 5) return { ok: false };
          if (messages.at(-1).content.includes('句子7。')) latest.push(true);
          return { ok: true, text: queue.shift() || '[[PENDING]]' };
        };
        const result = await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
        const [first, next] = goals.listGoals();
        const delivered = !['budget', 'error'].includes(mode);
        assert.equal(latest.length > 0, delivered, mode);
        assert.equal(result.toolUsage.undeliveredReads, delivered ? 0 : 2, mode);
        assert.equal(first.checkpoint.reading.find(m => m.path === 'book.md')?.startLine,
          mode === 'return' ? 8 : delivered ? 7 : 6, mode);
        if (mode === 'differentFile') assert.equal(first.checkpoint.reading.at(-1).path, 'new.md');
        if (mode === 'return') {
          assert.equal(first.checkpoint.reading.at(-1).next, null);
          return;
        }
        if (mode === 'pauseFirst') assert.ok(readLifeJournal(dataDir, 1)[0].checkpointSaved);
        assert.deepEqual(next.checkpoint.reading.map(m => m.startLine), mode === 'other' ? [13] : [], mode);
        if (first.status === 'paused') goals.updateGoal(first.id, { status: 'active' });
        const seen = [];
        app.llmEngine.chat = async ({ messages }) => {
          if (messages.length === 1) return { ok: true, text: read() };
          seen.push(JSON.parse(messages.at(-1).content.split('\n')[1]).result);
          return { ok: true, text: '[[PENDING]]' };
        };
        await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: first.id });
        assert.deepEqual(seen, [lines.slice(delivered ? 7 : 6).join('\n')], mode);
      }, mode === 'budget' ? 5 : 12);
    }
  });
  await test('暂停后等待模型时另行清空断点、改稿或终止，不恢复旧计划也不跳页', async () => {
    for (const mode of ['clear', 'changed', 'stop', 'clearAndWrite']) await isolated(async ({ app, dataDir, goals, desk }) => {
      const g = goals.createGoal({ title: '试读', checkpoint: { nextAction: '看看' } });
      desk.writeFile('pad.md', '一\n二\n三');
      const first = tool('desk_read', { path: 'pad.md', endLine: 1 }) +
        tool('goal_manage', { id: g.id, action: 'update', status: 'paused' });
      let n = 0;
      app.autonomousLoop.decisions.decide = () => ({ activity: 'continue_project', targetTaskId: g.id });
      app.llmEngine.chat = async () => {
        if (!n++) return { ok: true, text: first };
        if (mode === 'clear') goals.updateGoal(g.id, { checkpoint: null });
        if (mode === 'clearAndWrite') goals.updateGoal(g.id, { checkpoint: { nextAction: '改看别的', reading: [] } });
        if (mode === 'changed') desk.writeFile('pad.md', '新稿\n启程');
        if (mode === 'stop') goals.updateGoal(g.id, { status: 'abandoned' });
        return { ok: true, text: '[[PENDING]]' };
      };
      await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
      const current = goals.listGoals()[0];
      if (mode === 'clear') assert.equal(current.checkpoint, null);
      if (mode === 'clearAndWrite') {
        assert.equal(current.checkpoint.nextAction, '改看别的');
        assert.deepEqual(current.checkpoint.reading, []);
      }
      if (mode === 'stop') {
        assert.equal(current.status, 'abandoned');
        assert.deepEqual(current.checkpoint.reading, []);
      }
      if (mode === 'changed') {
        assert.match(app.agentToolbox.readingBrief(current.checkpoint.reading), /旧书签作废/);
        goals.updateGoal(g.id, { status: 'active' });
        const replies = [tool('desk_read', { path: 'pad.md' }), '[[PENDING]]'];
        app.llmEngine.chat = async () => ({ ok: true, text: replies.shift() });
        await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: g.id });
        assert.equal(goals.listGoals()[0].checkpoint.reading[0].startLine, 1);
      }
      assert.doesNotMatch(JSON.stringify(readLifeJournal(dataDir, 1)), /新稿|启程|改看别的/);
    });
  });
  await test('末批回执保留执行成败，醒来知道文件已写入或操作失败，不存参数和错误原文', async () => {
    for (const mode of ['written','failed','both','switch']) await isolated(async ({ goals, app, dataDir, desk, requests, wake }) => {
      const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '核对这份稿子' } });
      const b = goals.createGoal({ title: '乙', checkpoint: { nextAction: '听听雨' } });
      const ok = tool('desk_write', { path: 'note.txt', content: '不进手记的草稿' });
      const bad = tool('desk_edit', { path: '不存在的文件.txt', target: '不进手记的原话', replacement: '还没写' });
      const batch = mode === 'switch'
        ? [ok, tool('goal_manage', { id: a.id, action: 'complete' }), tool('goal_manage', { id: b.id, action: 'update', status: 'active' }), bad]
        : mode === 'both' ? [ok, bad] : [mode === 'written' ? ok : bad];
      const result = await wake([batch.join('\n')], a.id);
      assert.equal(requests.length, 1);
      assert.equal(result.toolUsage.undeliveredResults, batch.length);
      assert.equal(result.toolUsage.undeliveredReads, 0);
      assert.equal(result.toolUsage.stopReason, 'budget');
      assert.equal(readLifeJournal(dataDir, 1)[0].toolUsage.undeliveredResults, batch.length);
      const g = goals.listGoals().find(g => g.id === (mode === 'switch' ? b.id : a.id));
      const stored = JSON.stringify(g.checkpoint.lastBatch);
      assert.ok(stored?.length > 0);
      assert.doesNotMatch(stored, /还没写|不进手记|不存在的文件|note.txt/);
      await wake(['[[REST]]'], g.id);
      const last = requests[0];
      assert.match(last, /上次末批.*未送达/);
      if (mode === 'written' || mode === 'both') {
        assert.match(last, /写入成功 1/);
        assert.match(last, /note\.txt.*版本一致/);
        assert.equal(desk.readFile('note.txt'), '不进手记的草稿');
      } else assert.doesNotMatch(last, /写入成功|note\.txt/);
      if (mode !== 'written') assert.match(last, /失败 1/);
      assert.doesNotMatch(last, /还没写|不进手记|不存在的文件/);
      assert.deepEqual(goals.listGoals().find(x => x.id === g.id).checkpoint, g.checkpoint);
      app.configStore.save({ autonomous: { maxSteps: 5 } });
      await wake([tool('desk_list', {}), '[[PENDING]]'], g.id);
      assert.equal(goals.listGoals().find(x => x.id === g.id).checkpoint.lastBatch, undefined);
    }, mode === 'switch' ? 4 : mode === 'both' ? 2 : 1);
  });

  await test('末批单独指定第十七行未送达时只提示原处，未推进书签，换稿则作废', async () =>
    isolated(async ({ goals, dataDir, app, desk, requests, wake }) => {
      const g = goals.createGoal({ title: '翻页', checkpoint: { nextAction: '再看' } });
      desk.writeFile('文稿.md', '机密正文\n'.repeat(20));
      const read = n => tool('desk_read', { path: '文稿.md', startLine: n, endLine: n, reread: true, extra: '机密参数' });
      const r = await wake([read(6), read(17)], g.id);
      assert.equal(r.toolUsage.undeliveredReads, 1);
      assert.equal(r.toolUsage.undeliveredResults, 1);
      const first = goals.listGoals()[0].checkpoint;
      assert.equal(first.reading[0].next.startLine, 7);
      assert.doesNotMatch(JSON.stringify(first), /机密/);
      assert.doesNotMatch(JSON.stringify(readLifeJournal(dataDir, 1)), /文稿|机密/);
      await wake(['[[REST]]'], g.id);
      assert.match(requests[0], /未送达.*17行1列/);
      assert.match(requests[0], /"startLine":7/);
      assert.doesNotMatch(requests[0], /机密参数|机密正文/);
      desk.writeFile('文稿.md', '新稿\n'.repeat(20));
      await wake(['[[REST]]'], g.id);
      assert.match(requests[0], /已变更/);
      assert.doesNotMatch(requests[0], /17行1列|"startLine":7/);
      assert.equal(requests[0].match(/旧书签作废/g)?.length, 1);
      assert.equal(app.taskLedger.getTask(g.id).stepsDone, 2);
    }, 2));

  await test('暂停和休息标记不能变成内心念头，也不覆盖她自己留下的问题', async () =>
    isolated(async ({ goals, app, wake }) => {
      const a = goals.createGoal({ title: '落日', checkpoint: { nextAction: '看明暗' } });
      const thoughts = () => app.autonomousLoop.innerThoughts.listActive().filter(t => t.source === 'agent').map(t => t.thought);
      const ask = '日落前的云为什么更亮？';
      await wake([ask + '\n[[PENDING]]'], a.id);
      assert.deepEqual(thoughts(), [ask]);
      for (const reply of ['[[PENDING]]', '[[REST]]']) {
        const result = await wake([tool('desk_list', {}), reply], a.id);
        assert.equal(result.taskCompleted, false);
        assert.equal(goals.listGoals()[0].status, 'active');
        assert.deepEqual(thoughts(), [ask]);
      }
    }));

  await test('匿名探索最后只看了不同文件时，未到达的阅读位置分开保留', async () =>
    isolated(async ({ goals, desk, wake }) => {
      for (const path of ['alpha.txt','beta.txt']) {
        desk.writeFile(path, '一\n二');
        await wake([tool('desk_read', { path, startLine: 2 })]);
      }
      const list = goals.listGoals();
      assert.equal(list.length, 2);
      assert.deepEqual(list.map(g => g.checkpoint.reading), [[], []]);
      assert.deepEqual(list.map(g => g.checkpoint.lastBatch.pages[0].path), ['alpha.txt', 'beta.txt']);
    }, 1));

  await test('回执由宿主生成，改题、开局断线和伪造断点不替换回执，换稿后重验', async () =>
    isolated(async ({ app, goals, desk, wake, requests }) => {
      const fake = { written: 75, other: 2, failed: 0, untrusted: '不可信' };
      const a = goals.createGoal({ title: '水色', checkpoint: { nextAction: '核稿', lastBatch: fake } });
      assert.equal(a.checkpoint.lastBatch, undefined);
      await wake([tool('desk_write', { path: 'a.md', content: '湛蓝' })], a.id);
      const receipt = goals.listGoals()[0].checkpoint.lastBatch;
      assert.equal(receipt.written, 1);
      goals.updateGoal(a.id, { title: '再看水色', checkpoint: { lastBatch: fake } });
      app.llmEngine.chat = async () => ({ ok: false });
      await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: a.id });
      assert.deepEqual(goals.listGoals()[0].checkpoint.lastBatch, receipt);
      desk.writeFile('a.md', '深蓝');
      await wake(['[[REST]]'], a.id);
      assert.match(requests[0], /上次末批.*写入成功 1/);
      assert.match(requests[0], /a\.md.*已变更/);
      assert.doesNotMatch(requests[0], /不可信|湛蓝|深蓝|写入成功 75/);
      goals.updateGoal(a.id, { checkpoint: null });
      assert.equal(goals.listGoals()[0].checkpoint, null);
    }, 1));

  await test('同批暂停后回执跟随原项目，同批恢复合计，模型正常收到则不留下回执', async () => {
    for (const mode of ['pause', 'other', 'same', 'seen']) await isolated(async ({ goals, wake, desk }) => {
      const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '看看' } });
      const b = goals.createGoal({ title: '乙', checkpoint: { nextAction: '再看看' } });
      desk.writeFile('book.md', '一\n二');
      const change = (goal, status) => tool('goal_manage', { id: goal.id, action: 'update', status });
      const batch = [tool('desk_read', { path: 'book.md', startLine: 2 }), change(a, 'paused')];
      if (mode !== 'pause') batch.push(change(mode === 'same' ? a : b, 'active'), tool('desk_write', { path: 'b.md', content: '乙' }));
      const result = await wake([batch.join('\n'), '[[PENDING]]'], a.id);
      const [first, second] = goals.listGoals().map(g => g.checkpoint);
      if (mode === 'seen') {
        assert.equal(result.toolUsage.undeliveredResults, 0);
        assert.equal(first.lastBatch, undefined);
        assert.equal(second.lastBatch, undefined);
        assert.equal(first.reading[0].startLine, 2);
      } else {
        assert.equal(result.toolUsage.undeliveredResults, batch.length);
        assert.equal(first.lastBatch.written, Number(mode === 'same'));
        assert.equal(first.lastBatch.pages[0].startLine, 2);
        assert.deepEqual(first.reading, []);
        if (mode === 'other') {
          assert.equal(second.lastBatch.written, 1);
          assert.equal(second.lastBatch.read, 0);
          assert.equal(second.lastBatch.pages, undefined);
        } else assert.equal(second.lastBatch, undefined);
      }
    }, mode === 'pause' ? 2 : mode === 'seen' ? 5 : 4);
  });

  await test('延期或暂停后下一轮不能借前瞻提醒提前核销和覆盖书签，独立待办仍可触发', async () => {
    for (const mode of ['later', 'paused', 'other', 'any', 'unbound']) await isolated(async ({ goals, app, dataDir, wake, desk }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const add = action => persona.addProspectiveIntent({ action, triggerType: mode === 'any' ? 'any' : 'time',
        dueAt: new Date(Date.now() - 60000).toISOString() });
      const task = add('校对纸船ZK');
      const other = mode === 'other' && add('整理小舟RZ');
      const a = goals.createGoal({ title: '甲稿', intentId: mode === 'unbound' ? '' : task.id, checkpoint: { nextAction: '核对' } });
      desk.writeFile('a.md', '纸船\n'.repeat(15));
      const real = app.autonomousLoop.decisions.decide;
      const read = n => tool('desk_read', { path: 'a.md', startLine: n, endLine: n });
      const change = mode === 'paused' ? { status: 'paused' } : { schedule: { nextRunAt: new Date(Date.now() + 86400000).toISOString() } };
      await wake([read(8), tool('goal_manage', { action: 'update', id: a.id, ...change }), '明天再看。'], a.id);
      const saved = goals.listGoals()[0];
      assert.equal(saved.checkpoint.reading[0].startLine, 8);
      assert.deepEqual(goals.pickDueGoals(), []);
      app.autonomousLoop.decisions.decide = real;
      const requests = [];
      app.llmEngine.chat = async ({ system, messages }) => {
        requests.push([system, ...messages.map(m => m.content)].join('\n'));
        return { ok: true, text: mode === 'later' ? (requests.length === 1 ? read(12) : '[[PENDING]]') : '今天先去看云。' };
      };
      await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
      assert.ok(requests.length);
      assert.equal(requests[0].includes(task.action), mode === 'unbound', mode);
      const state = id => persona.load().prospectiveIntents.find(t => t.id === id).status;
      assert.equal(state(task.id), mode === 'unbound' ? 'done' : 'pending', mode);
      if (other) {
        assert.ok(requests[0].includes('待办：' + other.action));
        assert.equal(state(other.id), 'done');
      }
      assert.deepEqual(goals.listGoals().find(g => g.id === a.id), saved, mode);
    });
  });

  await test('项目绑定的提醒由项目处理，聊天、到期、主动话题和旧的聊天回执不能再核销', async () =>
    isolated(async ({ dataDir, goals, wake }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const task = persona.addProspectiveIntent({ action: '校对纸船ZK', triggerType: 'topic', triggerValue: '纸船' });
      const matched = () => persona.matchTriggeredIntents({ queryText: '纸船' }).map(t => t.id);
      const queued = matched();
      assert.deepEqual(queued, [task.id]);
      const a = goals.createGoal({ title: '甲稿', intentId: task.id, checkpoint: { nextAction: '核对' } });
      const next = persona.addProspectiveIntent({ action: '看看晴空RZ', triggerType: 'topic', triggerValue: '晴空' });
      assert.deepEqual(matched(), []);
      assert.doesNotMatch(persona.buildPromptBlock({ queryText: '纸船' }), /校对纸船ZK/);
      const focus = persona.decideAutonomousFocus({ nowMs: Date.now() + 4 * 3600000 });
      assert.equal(focus.dueIntents[0]?.id, next.id);
      assert.equal(persona.markIntentFired(queued), 0);
      assert.equal(goals.pickDueGoals()[0]?.id, a.id);
      await wake([tool('goal_manage', { action: 'complete', id: a.id })], a.id);
      assert.equal(persona.load().prospectiveIntents.find(t => t.id === task.id).status, 'done');
    }, 1));

  await test('同轮重新打开刚结项的目标，按本轮最终状态保留原待办，下次真正结束才核销', async () => {
    for (const together of [true, false]) await isolated(async ({ dataDir, goals, wake }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const task = persona.addProspectiveIntent({ action: '留意晚霞', triggerType: 'any' });
      const a = goals.createGoal({ title: '晚霞', intentId: task.id, checkpoint: { nextAction: '核对' } });
      const actions = [tool('goal_manage', { action: 'complete', id: a.id }),
        tool('goal_manage', { action: 'update', id: a.id, status: 'active' })];
      const result = await wake([...(together ? [actions.join('\n')] : actions), '[[PENDING]]'], a.id);
      assert.equal(goals.listGoals()[0].status, 'active');
      assert.equal(result.toolUsage.explicitCompletions, 0);
      assert.equal(persona.load().prospectiveIntents[0].status, 'pending');
      await wake([tool('goal_manage', { action: 'complete', id: a.id }), '再看过了。'], a.id);
      assert.equal(persona.load().prospectiveIntents[0].status, 'done');
    });
  });

  await test('已到期的项目按自己的日程完成，重复任务保留下一次，聊天不代办', async () => {
    for (const kind of ['one_shot', 'recurring']) await isolated(async ({ goals, wake, dataDir }) => {
      const persona = createPersonaAutonomy({ dataDir });
      const i = persona.addProspectiveIntent({ action: '查看晴雨', triggerType: 'any' });
      const before = Date.now();
      const a = goals.createGoal({ title: '窗外晴雨', kind, intentId: i.id, checkpoint: { nextAction: '看看天气' },
        schedule: { intervalMinutes: 90, nextRunAt: new Date(before - 120000).toISOString() } });
      assert.deepEqual(persona.matchTriggeredIntents({ markFired: true }), []);
      assert.equal(persona.load().prospectiveIntents[0].status, 'pending');
      const result = await wake([tool('desk_list', {}), '看完了。'], a.id);
      assert.ok(result.taskCompleted);
      const goal = goals.listGoals()[0];
      assert.equal(goal.status, kind === 'one_shot' ? 'completed' : 'active');
      if (kind === 'recurring') assert.ok(Date.parse(goal.schedule.nextRunAt) > before);
      assert.deepEqual(goals.pickDueGoals(), []);
      assert.equal(persona.load().prospectiveIntents[0].status, 'done');
    });
  });

  await test('项目已经暂停或完成，补旧稿备注不能抢回随后另起的稿件和书签', async () => {
    for (const status of ['paused', 'completed']) for (const method of ['note', 'checkpoint', 'rename', 'read', 'limit']) {
      await isolated(async ({ app, goals, desk, wake }) => {
        desk.writeFile('book.md', '读到\n这里只是新起点');
        const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '再看看' } });
        const entries = [tool('goal_manage', { action: 'update', id: a.id, status }),
          method === 'read' ? tool('desk_read', { path: 'book.md', startLine: 2 }) : tool('desk_write', { path: 'new.md', content: '新稿' }),
          tool('goal_manage', { id: a.id, ...(method === 'checkpoint' ? { action: 'checkpoint', nextAction: '旧稿附记' }
            : { action: 'update', ...(method === 'rename' ? { title: '改名' } : { progressNote: '旧稿附记' }) }) })];
        const result = await wake([...(method === 'note' ? entries : [entries.join('\n')]), '[[PENDING]]'], a.id);
        assert.equal(result.toolUsage.toolFailures, 0);
        assert.equal(result.taskCompleted, false, method);
        assert.equal(result.checkpointSaved, true);
        assert.equal(result.toolUsage.explicitCompletions, Number(status === 'completed'));
        const [old, next] = goals.listGoals();
        assert.equal(old.status, status);
        assert.deepEqual(old.checkpoint?.reading || [], []);
        assert.deepEqual(app.taskLedger.getTask(old.id).artifacts, []);
        assert.ok(next?.checkpoint, status + ' ' + method);
        assert.equal(result.chosenGoal, next.title);
        assert.equal(next.status, 'active');
        if (method === 'read') assert.equal(next.checkpoint.reading[0].startLine, 2);
        else {
          assert.deepEqual(next.checkpoint.artifacts, ['new.md']);
          assert.deepEqual(app.taskLedger.getTask(next.id).artifacts, ['new.md']);
        }
        if (method === 'limit') {
          assert.equal(next.checkpoint.lastBatch.written, 1);
          assert.equal(old.checkpoint?.lastBatch?.written || 0, 0);
        }
      }, method === 'limit' ? 3 : 8);
    }
  });

  await test('同批恢复和改下一步只更新文字，保留已送达的书签，断线和额度用尽留下回执', async () => {
    for (const mode of ['update', 'first', 'pauseAgain', 'failure', 'limit', 'separate']) await isolated(async ({ app, goals, desk }) => {
      desk.writeFile('book.md', '页\n'.repeat(12));
      const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '核对' } });
      const update = opts => tool('goal_manage', { id: a.id, action: 'update', ...opts });
      const read = n => tool('desk_read', { path: 'book.md', startLine: n, endLine: n });
      const pause = update({ status: 'paused' });
      const again = update({ status: 'active', checkpoint: { nextAction: '继续校对' } });
      const batch = [read(7), pause, again];
      if (mode === 'pauseAgain') batch.push(pause);
      const replies = [...(mode === 'first' ? [] : [read(6)]),
        ...(mode === 'separate' ? [batch.slice(0, 2).join('\n'), again] : [batch.join('\n')])];
      app.llmEngine.chat = async () => !replies.length && mode === 'failure' ? { ok: false } : { ok: true, text: replies.shift() || '[[PENDING]]' };
      const r = await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: a.id });
      const cp = goals.listGoals()[0].checkpoint;
      const seen = !['limit','failure'].includes(mode);
      assert.equal(cp.nextAction, '继续校对');
      assert.equal(cp.reading[0]?.startLine, seen ? 7 : 6, mode);
      assert.equal(cp.lastBatch?.pages?.[0].startLine, seen ? undefined : 7, mode);
      assert.equal(r.toolUsage.undeliveredReads, seen ? 0 : 1, mode);
    }, mode === 'limit' ? 4 : 12);
  });

  await test('主动清空断点后，内存也不再沿用原书签或待确认页', async () => {
    for (const mode of ['resume', 'next', 'active', 'middle', 'side']) await isolated(async ({ goals, desk, wake }) => {
      desk.writeFile('book.md', '页\n'.repeat(12));
      const a = goals.createGoal({ title: '甲', checkpoint: { nextAction: '看看' } });
      const update = opts => tool('goal_manage', { id: a.id, action: 'update', ...opts });
      const read = n => tool('desk_read', { path: 'book.md', ...(n ? { startLine: n, endLine: n } : {}) });
      const batch = [read(7)];
      if (mode !== 'active') batch.push(update({ status: 'paused' }));
      if (mode === 'middle') batch.push(update({ checkpoint: null }), update({ status: 'active', checkpoint: { nextAction: '从头开始' } }));
      else if (mode === 'side') batch.push(tool('goal_manage', { action: 'create', title: '乙', schedule: { nextRunAt: new Date(Date.now()+60000).toISOString() } }), update({ status: 'active' }));
      else batch.push(update({ status: 'active', checkpoint: null }));
      const replies = mode === 'next' ? [batch.join('\n'), read()] : [[...batch, read()].join('\n')];
      const r = await wake([read(6), ...replies, '[[PENDING]]'], a.id);
      assert.equal(r.toolUsage.toolFailures, 0);
      assert.equal(goals.listGoals()[0].checkpoint.reading[0].startLine, mode === 'side' ? 8 : 1, mode);
    });
  });

  await test('未命名探索只读了第十七行就断线，也能找回没送达的页，空失败不新建', async () => {
    for (const mode of ['empty', 'failure', 'throw', 'after', 'paused']) await isolated(async ({ goals, app, desk, wake, requests }) => {
      const a = ['after','paused'].includes(mode) && goals.createGoal({ title: '甲', checkpoint: { nextAction: '确认' } });
      desk.writeFile('alpha.md', '第几行\n'.repeat(22));
      const read = tool('desk_read', { path: 'alpha.md', startLine: 17, endLine: 17 });
      const calls = mode === 'empty' ? [] : a ? [tool('goal_manage', { action: 'update', id: a.id,
        status: mode === 'after' ? 'completed' : 'paused' }), read] : [read];
      app.autonomousLoop.decisions.decide = () => a ? { activity: 'continue_project', targetTaskId: a.id } : { activity: 'explore_interest' };
      app.llmEngine.chat = async () => {
        if (calls.length) return { ok: true, text: calls.shift() };
        if (mode === 'throw') throw Error('离线');
        return { ok: false };
      };
      const result = await app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
      assert.equal(result.ok, false);
      assert.equal(result.toolUsage.stopReason, 'model_error');
      if (mode === 'empty') {
        assert.equal(goals.listGoals().length, 0);
        return;
      }
      assert.equal(result.checkpointSaved, true, mode);
      assert.equal(result.toolUsage.undeliveredResults, 1);
      const g = goals.listGoals().at(-1);
      assert.notEqual(g.id, a?.id);
      assert.equal(g.checkpoint.lastBatch.pages[0].startLine, 17);
      assert.deepEqual(g.checkpoint.reading, []);
      await wake(['[[REST]]'], g.id);
      assert.match(requests[0], /未送达.*17行1列/);
      assert.doesNotMatch(requests[0], /第几行/);
    });
  });

  await test('延期的匿名项目不会因另一轮查看同一文件而被覆盖，到期且唯一的匹配仍可续接', async () => {
    for (const mode of ['confirmed','unseen','output','due']) await isolated(async ({ goals, app, desk, wake, configStore }) => {
      desk.writeFile('a.md', '雨\n'.repeat(18));
      const work = n => mode === 'output' ? tool('desk_write', { path: 'draft.md', content: '稿件' + n })
        : tool('desk_read', { path: 'a.md', startLine: n, endLine: n });
      if (mode === 'unseen') configStore.save({ autonomous: { maxSteps: 1 } });
      await wake([work(6), '[[PENDING]]']);
      const old = goals.listGoals()[0];
      const a = mode === 'due' ? old : goals.updateGoal(old.id, { schedule: { nextRunAt: new Date(Date.now()+86400000).toISOString() } });
      const steps = app.taskLedger.getTask(a.id).stepsDone;
      configStore.save({ autonomous: { maxSteps: 6 } });
      await wake([work(13), '[[PENDING]]']);
      const list = goals.listGoals();
      if (mode === 'due') {
        assert.equal(list.length, 1);
        assert.equal(list[0].checkpoint.reading[0].startLine, 13);
        return;
      }
      assert.equal(list.length, 2, mode);
      assert.deepEqual(list[0], a);
      assert.equal(app.taskLedger.getTask(a.id).stepsDone, steps);
      if (mode !== 'output') assert.equal(list[1].checkpoint.reading[0].startLine, 13);
      else assert.deepEqual(list[1].checkpoint.artifacts, ['draft.md']);
    });
  });

  await test('项目待办与同一话题下的新问题区分，原动作重复可识别，两项分别核销', async () => {
    for (const second of ['问问纸船', '问老爹小时候喜欢在哪里放纸船']) await isolated(async ({ dataDir, goals, wake }) => {
      const pa = createPersonaAutonomy({ dataDir });
      const add = action => pa.addProspectiveIntent({ action, triggerType: 'topic', triggerValue: '纸船' });
      const i = add('整理纸船绘画底稿');
      const a = goals.createGoal({ title: '甲稿', intentId: i.id, checkpoint: { nextAction: '确认' } });
      const other = add(second);
      assert.notEqual(other.id, i.id);
      assert.equal(add(i.action).id, i.id);
      const get = id => pa.load().prospectiveIntents.find(x => x.id === id);
      assert.equal(get(i.id).action, '整理纸船绘画底稿');
      assert.equal(get(other.id).action, second);
      assert.deepEqual(pa.matchTriggeredIntents({ queryText: '纸船' }).map(i => i.id), [other.id]);
      await wake([tool('goal_manage', { id: a.id, action: 'complete' }), '整理好了。'], a.id);
      assert.equal(get(i.id).status, 'done');
      assert.equal(get(other.id).status, 'pending');
    });
  });

  await test('主人私聊通过工具明确结项才核销，暂停、同轮重开和无权调用保留原待办', async () => {
    for (const mode of ['complete','update','later','reopen','pause','group','guest','disconnect','throw']) await isolated(async ({ app, goals, dataDir }) => {
      const pa = createPersonaAutonomy({ dataDir });
      const i = pa.addProspectiveIntent({ action: '看看纸船', triggerType: 'any' });
      const g = goals.createGoal({ title: '船', intentId: i.id, checkpoint: { nextAction: '看看' } });
      const call = fields => tool('goal_manage', { id: g.id, action: 'update', ...fields });
      const input = [mode === 'later' ? call({schedule:{nextRunAt:new Date(Date.now()+86400000).toISOString()}})
        : mode === 'pause' ? call({status:'paused'}) : mode === 'update' ? call({status:'completed'}) : call({action:'complete'})];
      if (mode === 'reopen') input.push(call({status:'active'}));
      const run = () => app.agentToolbox.runToolLoop({ scope: mode === 'group' ? 'group' : 'qq_private',
        isOwner: mode !== 'guest', isGroup: mode === 'group', maxSteps: 5, llmChat: () => {
          if (input.length) return input.shift();
          if (mode === 'throw') throw Error('已离线');
          return mode === 'disconnect' ? {ok:false} : '好了';
        } });
      if (mode === 'throw') await assert.rejects(run(), /已离线/);
      else await run();
      const closed = ['complete','update','disconnect','throw'].includes(mode);
      assert.equal(goals.listGoals()[0].status === 'completed', closed, mode);
      assert.equal(pa.load().prospectiveIntents[0].status, closed ? 'done' : 'pending', mode);
    });
  });

  await test('自主项目等模型期间另一条渠道清空或替换断点，旧回复不能恢复或结项', async () => {
    for (const mode of ['clear', 'failure', 'replaced', 'finish', 'metadata', 'oldClose', 'oldCheckpoint', 'oldWrite', 'delay']) await isolated(async ({ app, goals, desk, dataDir }) => {
      const a = goals.createGoal({ title: '甲稿', checkpoint: { nextAction: '核对' } });
      desk.writeFile('a.md', '风\n'.repeat(12));
      const read = n => tool('desk_read', { path: 'a.md', startLine:n, endLine:n });
      let n = 0, latest;
      app.llmEngine.chat = async () => {
        if (n++ < 2) return {ok:true,text:read(n+5)};
        const change = mode === 'metadata' ? { progressNote: '无关补记' }
          : mode === 'delay' ? { schedule: { nextRunAt: new Date(Date.now() + 86400000).toISOString() } }
          : { checkpoint: mode === 'replaced' ? { nextAction: '先等一等' } : null };
        const replies = [tool('goal_manage', { id: a.id, action: 'update', ...change }), '好了'];
        const changed = await app.agentToolbox.runToolLoop({ scope: 'owner', isOwner: true, maxSteps: 3, llmChat: () => replies.shift() });
        assert.equal(changed.results[0].ok, true);
        latest = goals.listGoals()[0];
        if (n > 3) return {ok:true, text:'[[PENDING]]'};
        if (mode === 'oldWrite') return {ok:true, text:tool('desk_write', {path:'stale.txt', content:'过期'})};
        if (mode === 'oldClose' || mode === 'delay') return {ok:true, text:tool('goal_manage', {id:a.id, action:'complete'})};
        if (mode === 'oldCheckpoint') return {ok:true, text:tool('goal_manage', {id:a.id, action:'checkpoint', nextAction:'过期'})};
        return mode === 'failure' ? {ok:false} : {ok:true,text:mode === 'finish' ? '看完了。' : '[[PENDING]]'};
      };
      const r = await app.autonomousLoop.runWakeOnce({ withLlm: true, projectId: a.id });
      assert.ok(latest);
      assert.equal(n, 3, mode);
      assert.equal(r.toolUsage.stopReason, mode === 'metadata' ? 'returned' : mode === 'failure' ? 'model_error' : 'project_changed');
      if (mode === 'oldWrite') assert.match(readLifeJournal(dataDir, 1)[0].status, /项目已在别处更新/);
      assert.throws(() => desk.readFile('stale.txt'));
      const saved = goals.listGoals()[0];
      assert.equal(saved.status, 'active', mode);
      assert.equal(r.taskCompleted, false, mode);
      if (mode === 'metadata') {
        assert.equal(saved.progressNotes.at(-1),'无关补记');
        assert.equal(saved.checkpoint.reading[0].startLine, 7);
      } else {
        assert.deepEqual(saved, latest, mode);
        assert.equal(r.checkpointSaved, false);
      }
    });
  });

  await test('末批读同书不同位置或五本书时，重启后分别提示所有有效起点，已确认书签不动', async () => {
    for (const mode of ['pair','identical','five','changed','damaged']) {
      const dataDir = makeTempDir();
      const paths = Array.from({ length: 5 }, (_, i) => mode === 'five' ? 'book-' + i + '.md' : 'a.md');
      const reads = mode === 'identical' ? [6,6] : mode === 'five' ? [2,3,4,5,6] : [6,17];
      testConfig(dataDir, { explore:{ enabled:false }, autonomous:{ enabled:false, pushToOwnerQQ:false, maxSteps: reads.length+1 } });
      const open = () => createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
      let app = open();
      try {
        for (const path of new Set(paths)) app.xiaojingDesk.writeFile(path, '不能进入提示的内容\n'.repeat(25));
        const goals = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
        const g = goals.createGoal({ title: '比较片段', checkpoint: { nextAction: '核对' } });
        const read = (n, i) => tool('desk_read', { path: paths[i], startLine:n, endLine:n, reread:true });
        const replies = [read(1,0), reads.map(read).join('\n')];
        app.llmEngine.chat = async () => ({ ok:true, text:replies.shift() || '[[PENDING]]' });
        const result = await app.autonomousLoop.runWakeOnce({ withLlm:true, projectId:g.id });
        assert.equal(result.toolUsage.undeliveredReads, reads.length);
        await app.close();
        app = open();
        const cp = createLifeGoals({ dataDir }).listGoals()[0].checkpoint;
        const expected = [...new Set(reads)];
        assert.deepEqual(cp.lastBatch.pages.map(p => p.startLine), expected, mode);
        assert.equal(cp.reading.length, 1);
        assert.equal(cp.reading[0].next.startLine, 2);
        if (mode === 'changed') app.xiaojingDesk.writeFile('a.md', '另起一稿');
        if (mode === 'damaged') {
          const [a] = cp.lastBatch.pages;
          const shown = app.agentToolbox.readingBrief([], [{ ...a, startLine: 3 }, { ...a, stamp: undefined }]);
          assert.equal(shown, '');
        }
        let latest;
        app.llmEngine.chat = async ({ messages }) => { latest = messages.at(-1).content; return { ok:true,text:'[[REST]]' }; };
        await app.autonomousLoop.runWakeOnce({ withLlm:true, projectId:g.id });
        assert.doesNotMatch(latest, /不能进入提示的内容/);
        if (mode === 'changed') {
          assert.equal(latest.match(/已变更，旧书签作废/g)?.length, 1);
          assert.doesNotMatch(latest, /17行1列|6行1列/);
        } else {
          assert.deepEqual([...latest.matchAll(/正文未送达，从(\d+)行1列/g)].map(m => Number(m[1])), expected);
          assert.match(latest, /"startLine":2/);
        }
      } finally { await app.close(); }
    }
  });

  await test('等待批内异步工具期间项目更新，保留已执行计数，停止后续写入、结项和模型请求', async () => {
    for (const mode of ['clear', 'pause', 'replace', 'complete', 'last', 'note']) await isolated(async ({ goals, wake, desk, requests }) => {
      const a = goals.createGoal({ title: '纸船', checkpoint: { nextAction: '核对折法' } });
      let latest;
      const list = desk.listFiles;
      desk.listFiles = async path => {
        if (path !== 'wait') return list(path);
        await Promise.resolve();
        latest = goals.updateGoal(a.id, mode === 'note' ? { progressNote: '纸张颜色' }
          : mode === 'pause' ? { status: 'paused' } : mode === 'complete' ? { status: 'completed' }
          : { checkpoint: mode === 'replace' ? { nextAction: '换一张纸' } : null });
        return [];
      };
      const batch = [tool('desk_list', { path:'wait' })];
      if (mode !== 'last') batch.push(tool('desk_write', { path:'fold.md', content:'原折法' }),
        tool('goal_manage', { action:'complete', id:a.id }));
      const r = await wake([batch.join('\n'), '核对过了。'], a.id);
      assert.ok(latest);
      if (mode === 'note') {
        assert.equal(r.taskCompleted, true);
        assert.equal(r.steps, 3);
        assert.equal(requests.length, 2);
        assert.equal(goals.listGoals()[0].progressNotes.at(-1), '纸张颜色');
      } else {
        assert.equal(r.steps, 1, mode);
        assert.equal(r.toolUsage.stopReason, 'project_changed', mode);
        assert.equal(r.toolUsage.undeliveredResults, 1, mode);
        assert.equal(r.taskCompleted, false);
        assert.equal(requests.length, 1);
        assert.deepEqual(goals.listGoals()[0], latest);
        assert.throws(() => desk.readFile('fold.md'));
      }
    });
  });

  await test('外部结项或取消后不再标记待续，旧计划的分享准确显示拦下的原因', async () => {
    for (const status of ['completed','abandoned','paused','active']) await isolated(async ({ goals, wake, app, dataDir }) => {
      const a = goals.createGoal({ title: '纸船', checkpoint: { nextAction: '核对' } });
      const r = await wake([tool('send_owner_message', { text:'旧想法' }), () => {
        goals.updateGoal(a.id, { status, title: '另有安排' });
        return '[[PENDING]]';
      }], a.id);
      assert.equal(r.toolUsage.stopReason, 'project_changed');
      assert.equal(r.taskCompleted, false);
      assert.equal(r.shareSucceeded, false);
      assert.equal(app.outboxDrafts.listDrafts().length, 0);
      const decision = app.autonomousLoop.decisions.list().at(-1);
      assert.equal(!!decision.projectPending, ['active','paused'].includes(status), status);
      const row = readLifeJournal(dataDir, 1)[0];
      assert.equal(row.shareCode, 'project_changed');
      assert.match(row.shareReason, /项目已在别处更新，未发送/);
    });
  });
}
