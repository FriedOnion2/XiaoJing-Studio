import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { appendLifeJournal, readLifeJournal } from '../../src/life-journal.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createGrowthJournal } from '../../src/growth-journal.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { buildAgyPrompt } from '../../src/agy-cli.mjs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';

function reflection() {
  const dataDir = makeTempDir();
  const store = testConfig(dataDir);
  const j = createGrowthJournal(dataDir);
  const { id } = j({ action: 'ask', question: '字幕排版怎样避免溢出？' });
  const note = { action: 'reflect', id, source: '初版回看', counterexample: '短句不用拆',
    judgment: '拆分镜头', uncertainty: '换字体待查', scene: '字幕排版', except: '竖屏' };
  const { eventId: basis } = j(note);
  return { store, j, id, note, basis };
}

export async function registerGrowthTests(test) {
  await test('同一批里新选定项目并读长稿，书签只跨过真正传给 CLI 的正文', async () => {
    const { store, j, note } = reflection();
    j({ ...note, judgment: '先量字宽'.repeat(60), counterexample: '竖排另测'.repeat(60),
      source: '中文横屏视频'.repeat(60), uncertainty: '字体待定'.repeat(60) });
    const desk = createXiaojingDesk({ dataDir: store.dataDir });
    const box = createAgentToolbox({ configStore: store, desk });
    const path = '分镜.txt';
    desk.writeFile(path, '海\n风\\\t"潮"🌊'.repeat(2500));
    const goal = createLifeGoals({ dataDir: store.dataDir }).createGoal({ title: '字幕排版' + '"'.repeat(95) });
    const tool = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
    const checkpoint = { nextAction: '"'.repeat(140), obstacle: '"'.repeat(90), tried: '"'.repeat(90),
      stepSummary: '初稿'.repeat(560) };
    const calls = [tool('goal_manage', { action: 'checkpoint', id: goal.id, checkpoint }),
      ...Array(4).fill(tool('desk_read', { path }))];
    let turn = 0;
    const out = await box.runToolLoop({ scope: 'autonomous', maxSteps: 10,
      systemPrompt: '系统说明'.repeat(4500), messages: [{ role: 'user', content: '校对' }],
      llmChat({ system, messages }) {
        if (!turn++) return calls.join('\n');
        const latest = messages.at(-1).content;
        const prompt = buildAgyPrompt({ system, messages });
        assert.ok(latest.includes('竖排另测'.repeat(60)));
        assert.ok(prompt.includes(latest), '当前消息超出窗口，实际长度 ' + latest.length);
        return '结束';
      } });
    assert.equal(out.toolUsage.deskReads, 4);
    assert.equal(out.reading[0].next.startLine, out.results.at(-1).page.next.startLine);
  });
  await test('失败模型响应里的残缺指令不能写手记，也不能推进阅读位置', async () => {
    const { store, j } = reflection();
    const desk = createXiaojingDesk({ dataDir: store.dataDir });
    desk.writeFile('页.txt', '没有交给模型的末行');
    const box = createAgentToolbox({ configStore: store, desk });
    let i = 0;
    const replies = ['[[TOOL:{"name":"desk_read","args":{"path":"页.txt"}}]]',
      { ok: false, text: '[[TOOL:{"name":"growth_journal","args":{"action":"ask","question":"这是残片"}}]]' }, '结束'];
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 8, llmChat: () => replies[i++] });
    assert.equal(result.ok, false);
    assert.equal(result.steps, 1);
    assert.equal(result.toolUsage.stopReason, 'model_error');
    assert.equal(result.reading.length, 0);
    assert.equal(j({ action: 'review' }).total, 1);
  });

  await test('多条尝试时，最近有效依据和最近未定尝试分别绑定正确编号', () => {
    const { j, id, basis } = reflection();
    const input = { action: 'apply', id, basis, situation: '甲', difference: '窄屏', outcome: '可用' };
    const checked = j({ ...input, verdict: 'worked', evidence: '片段甲' });
    const pending = j({ ...input, situation: '乙', outcome: '仍未核对' });
    const [item] = j({ action: 'recall', query: '字幕排版' }).items;
    assert.equal(item.lastAttempt, pending.eventId);
    assert.equal(item.attemptVerdict, 'uncertain');
    assert.equal(item.lastEvidence, '片段甲');
    assert.equal(item.checkedAttempt, checked.eventId);
  });

  await test('无预选目标时，自己选中一个有效断点后也能参考匹配的经验', async () => {
    const { store } = reflection();
    const box = createAgentToolbox({ configStore: store });
    const goals = createLifeGoals({ dataDir: store.dataDir });
    const { id } = goals.createGoal({ title: '短片', kind: 'ongoing' });
    let turn = 0;
    const res = await box.runToolLoop({ scope: 'autonomous', lifeGoals: goals,
      messages: [{ role: 'user', content: '探索时间' }], llmChat({ messages }) {
        const current = messages.at(-1).content;
        if (!turn++) {
          assert.doesNotMatch(current, /拆分镜头/);
          return '[[TOOL:' + JSON.stringify({ name: 'goal_manage', args: { action: 'checkpoint', id,
            checkpoint: { nextAction: '字幕排版' } } }) + ']]';
        }
        assert.match(current, /拆分镜头/);
        return '[[PENDING]]';
      } });
    assert.equal(res.toolUsage.growth.hints, 1);
    assert.equal(res.toolUsage.growth.attempts, 0);
  });

  await test('长依据、反例和失败复核一起出现，仍保留判断边界并核对排除条件', async () => {
    const { store, j, note, id } = reflection();
    const { eventId: basis } = j({ ...note, source: '横屏测量'.repeat(100), judgment: '拆成两幕'.repeat(60),
      counterexample: '窄屏无效'.repeat(60), uncertainty: '换字重测'.repeat(60) });
    j({ action: 'apply', id, basis, situation: '重看', difference: '新画幅', outcome: '不合适', verdict: 'failed', evidence: '遮住尾字'.repeat(60) });
    const box = createAgentToolbox({ configStore: store });
    const res = await box.runToolLoop({ scope: 'autonomous', creativeTitle: '字幕排版',
      messages: [{ role: 'user', content: '开始' }], llmChat: ({ messages }) => {
        const current = messages.at(-1).content;
        assert.match(current, /遮住尾字/);
        assert.ok(current.includes('窄屏无效'.repeat(60)));
        assert.ok(current.includes('换字重测'.repeat(60)));
        assert.ok(current.includes('竖屏'));
        return '结束';
      } });
    assert.equal(res.toolUsage.growth.hints, 1);
  });

  await test('看到同一条提示多次只记一次，查阅、尝试、复核、重放和撤回分别计数', async () => {
    const { store, j, id, basis } = reflection();
    const box = createAgentToolbox({ configStore: store });
    const growth = args => '[[TOOL:' + JSON.stringify({ name: 'growth_journal', args }) + ']]';
    const apply = { action: 'apply', id, basis, situation: '虚构镜头', difference: '小画幅', outcome: '待查' };
    const prompts = [];
    let round = 0;
    const result = await box.runToolLoop({ scope: 'autonomous', maxSteps: 12, creativeTitle: '字幕排版',
      messages: [{ role: 'user', content: '独立校对' }], llmChat: ({ messages }) => {
        prompts.push(messages.at(-1).content);
        switch (round++) {
          case 0: return growth({ action: 'review', id });
          case 1: return growth(apply);
          case 2: return growth(apply);
          case 3: return growth({ action: 'recheck', id, basis, attempt: j({ action: 'recall', query: '字幕排版' }).items[0].lastAttempt,
            verdict: 'failed', outcome: '看不清', evidence: '虚构的复核依据' });
          case 4: return growth({ action: 'withdraw', id, basis, reason: '需要重想' });
          case 5: return growth(apply);
          default: return '到这里';
        }
      } });
    assert.equal(result.steps, 6);
    assert.equal(result.results.at(-1).ok, false);
    assert.doesNotMatch(prompts.at(-1), /往日尝试/);
    assert.ok(prompts[4].includes('虚构的复核依据'));
    const counts = result.toolUsage.growth;
    assert.deepEqual([counts.hints, counts.reads, counts.attempts, counts.rechecks, counts.duplicates, counts.withdrawals, counts.rejected],
      [1, 1, 1, 1, 1, 1, 1]);
    appendLifeJournal(store.dataDir, { toolUsage: { ...result.toolUsage,
      growth: { ...counts, extra: '不可入日志', questions: -1, reflections: 99 } } }, 'test', '2026-12-01');
    const [record] = readLifeJournal(store.dataDir, 1);
    assert.equal(record.toolUsage.growth.rechecks, 1);
    assert.equal(record.toolUsage.growth.questions, undefined);
    assert.equal(record.toolUsage.growth.reflections, undefined);
    const log = JSON.stringify(record);
    for (const value of ['不可入日志', '虚构', '判断', id, basis]) assert.ok(!log.includes(value));
  });

  await test('模型没有成功接收经验、选择休息或只看不试均不会记成学习成功', async () => {
    const { store, j } = reflection();
    const box = createAgentToolbox({ configStore: store });
    for (const ok of [false, true]) {
      const out = await box.runToolLoop({ scope: 'autonomous', creativeTitle: '字幕排版',
        llmChat: () => ({ ok, text: '[[REST]]' }) });
      assert.equal(out.toolUsage.growth.hints, Number(ok));
      assert.equal(out.toolUsage.growth.attempts, 0);
      assert.equal(j({ action: 'lookback' })[0].uses, 0);
    }
  });

  await test('临时关闭书桌授权后，不再允许在原循环里写手记', async () => {
    const { store, j } = reflection();
    const box = createAgentToolbox({ configStore: store });
    let turn = 0;
    const out = await box.runToolLoop({ scope: 'autonomous', creativeTitle: '字幕排版', llmChat: () => {
      if (turn++) return '暂停';
      store.save({ autonomous: { deskCreationAutoApproved: false } });
      return '[[TOOL:{"name":"growth_journal","args":{"action":"ask","question":"不应写入"}}]]';
    } });
    assert.equal(out.results[0].ok, false);
    assert.equal(j({ action: 'review' }).total, 1);
  });

  await test('一条观察可直接形成反思，缺少反例时不留下空问题，重放不覆盖现在的判断', () => {
    const dataDir = makeTempDir();
    const j = createGrowthJournal(dataDir);
    const input = { action: 'reflect', question: '字幕怎么放？', scene: '横屏字幕', source: '第二帧',
      counterexample: '竖排未试', judgment: '留一行边距', uncertainty: '字号需重测' };
    assert.throws(() => j({ ...input, counterexample: '' }));
    assert.equal(j({ action: 'review' }).total, 0);
    const { id, eventId: basis } = j(input);
    assert.ok(id && basis);
    assert.equal(j(input).duplicate, true);
    assert.throws(() => j({ ...input, judgment: '另一个结论' }));
    const read = createGrowthJournal(dataDir);
    assert.equal(read({ action: 'review', id }).items[0].count, 1);
    assert.equal(read({ action: 'recall', query: '校对横屏字幕' }).items[0].basis, basis);
    j({ action: 'withdraw', id, basis, reason: '条件不符' });
    assert.throws(() => j(input));
    assert.equal(j({ action: 'recall', query: '横屏字幕' }).total, 0);
  });

  await test('重复的尝试或相同反思不制造新证据，旧版与撤回后均拒绝追加尝试', () => {
    const { j, id, note, basis } = reflection();
    const apply = { action: 'apply', id, basis, situation: '第一版', difference: '字变多', outcome: '略挤' };
    const first = j(apply);
    j({ ...apply, situation: '第二版' });
    assert.equal(j(apply).eventId, first.eventId);
    assert.equal(j(note).eventId, basis);
    assert.equal(j({ action: 'lookback' })[0].uses, 2);
    const updated = j({ ...note, judgment: '先量字宽' });
    assert.throws(() => j(apply));
    j({ action: 'withdraw', id, basis: updated.eventId, reason: '改换目标' });
    assert.throws(() => j({ ...apply, basis: updated.eventId }));
    assert.equal(j({ action: 'review', id }).items[0].count, 5);
  });

  await test('同一次尝试可以先留待观察，再补证据、改判或恢复未定，始终只算一次', () => {
    const { j, id, basis, note } = reflection();
    const { eventId: attempt } = j({ action: 'apply', id, basis, situation: '新片', difference: '字号加大', outcome: '等回放' });
    const check = { action: 'recheck', id, basis, attempt, verdict: 'worked', outcome: '字幕完整', evidence: '回放第八帧' };
    const summary = () => j({ action: 'recall', query: '字幕排版' }).items[0];
    const totals = () => { const { uses, worked, failed } = summary(); return [uses, worked, failed]; };
    assert.deepEqual(totals(), [1, 0, 0]);
    assert.equal(summary().lastAttempt, attempt);
    for (const wrong of [{ evidence: '' }, { attempt: 'missing' }, { basis: 'missing' }, { verdict: 'maybe' }])
      assert.throws(() => j({ ...check, ...wrong }));
    const verified = j(check);
    assert.equal(j(check).eventId, verified.eventId);
    assert.deepEqual(totals(), [1, 1, 0]);
    j({ ...check, verdict: 'failed', outcome: '末尾被裁', evidence: '回放第九帧' });
    assert.deepEqual(totals(), [1, 0, 1]);
    assert.equal(summary().lastEvidence, '回放第九帧');
    assert.equal(j({ action: 'lookback' })[0].failed, 1);
    j({ ...check, verdict: 'uncertain', outcome: '重看后无法判定', evidence: '播放器画幅不一致' });
    assert.deepEqual(totals(), [1, 0, 0]);
    assert.equal(summary().lastVerdict, '');
    assert.equal(j({ action: 'review', id }).items[0].count, 5);
    const next = j({ ...note, judgment: '量字宽' }).eventId;
    assert.throws(() => j(check));
    assert.throws(() => j({ ...check, basis: next }));
    assert.deepEqual(totals(), [0, 0, 0]);
  });

  await test('反思里写明某次失败时，相关项目仍能参考反例，禁提和不相关场景不提示', async () => {
    const { store, j, note } = reflection();
    j({ ...note, source: '第十帧回放', judgment: '缩小字号的尝试失败，改拆镜', except: '竖屏' });
    const box = createAgentToolbox({ configStore: store });
    async function prompt(obstacle, extra = {}, description = '潮声') {
      let latest;
      const currentGoal = { id: 'work', status: 'active', title: '制作短片', description, checkpoint: {
        nextAction: '检查第二幕', obstacle } };
      await box.runToolLoop({ scope: 'autonomous', currentGoal, creativeTitle: currentGoal.title,
        projectContext: description, memoryGateContext: { tone: 'light', ...extra },
        messages: [{ role: 'user', content: '今天接着看' }],
        llmChat: ({ messages }) => { latest = messages.at(-1).content; return '[[REST]]'; } });
      return latest;
    }
    assert.match(await prompt('字幕排版仍然拥挤'), /尝试失败/);
    assert.doesNotMatch(await prompt('字幕排版', { forbiddenTopics: ['第十帧'] }), /尝试失败/);
    assert.doesNotMatch(await prompt('光线不足'), /尝试失败/);
    assert.doesNotMatch(await prompt('竖屏', {}, '字幕排版' + '旧'.repeat(1480)), /尝试失败/);
    assert.match(await prompt('字幕排版', {}, '旧'.repeat(1480)), /尝试失败/);
    assert.doesNotMatch(await prompt('字幕排版', { forbiddenTopics: ['失败'] }), /尝试失败/);
    j({ ...note, judgment: '这段经历让我伤心' });
    assert.doesNotMatch(await prompt('字幕排版'), /经历让我伤心/);
    j({ ...note, judgment: '不得带入工作记录', source: 'Bearer abcdefghijk' });
    assert.doesNotMatch(await prompt('字幕排版'), /不得带入/);
  });

  await test('长标题、控制字符和大段反思同时出现，五页正文与反例仍完整送达', async () => {
    const { store, j, note } = reflection();
    j({ ...note, judgment: '先量字宽'.repeat(60), counterexample: '竖排另测'.repeat(60),
      source: '中文横屏视频'.repeat(60), uncertainty: '字体待定'.repeat(60) });
    const desk = createXiaojingDesk({ dataDir: store.dataDir });
    const box = createAgentToolbox({ configStore: store, desk });
    const path = '剧组'.repeat(55) + '.md';
    desk.writeFile(path, '风景'.repeat(8000));
    const title = '字幕排版' + '\u0001'.repeat(96);
    const currentGoal = { id: 'abc', title, status: 'active', checkpoint: {
      nextAction: '\u0001'.repeat(140), tried: '\u0001'.repeat(90), obstacle: '\u0001'.repeat(90) } };
    let turn = 0;
    await box.runToolLoop({ scope: 'autonomous', creativeTitle: title, currentGoal, maxSteps: 48,
      systemPrompt: '系统说明'.repeat(4500), messages: [{ role: 'user', content: '校对' }],
      llmChat({ system, messages }) {
        if (!turn++) return Array.from({ length: 5 }, (_, i) => '[[TOOL:' + JSON.stringify({
          name: 'desk_read', args: { path, startColumn: 1 + 2000 * i },
        }) + ']]').join('\n');
        const latest = messages.at(-1).content;
        const prompt = buildAgyPrompt({ system, messages });
        assert.equal(latest.split('"name":"desk_read"').length - 1, 5);
        assert.ok(latest.includes('竖排另测'.repeat(60)));
        assert.ok(prompt.includes(latest));
        assert.ok(prompt.length <= 28000);
        return '结束';
      } });
    assert.equal(turn, 2);
  });

  await test('大批工具结果后完整保留反例，撤回或关闭后自动提示从请求中消失', async () => {
    for (const choice of ['withdraw', 'disable', 'forbid']) {
      const { store, j, id, basis } = reflection();
      const box = createAgentToolbox({ configStore: store });
      let turn = 0;
      await box.runToolLoop({ scope: 'autonomous', maxSteps: 10, creativeTitle: '字幕排版',
        messages: [{ role: 'user', content: '自主校对' }],
        llmChat: ({ messages }) => {
          const all = JSON.stringify(messages);
          if (turn <= 1) {
            assert.ok(messages.at(-1).content.includes('短句不用拆'));
            assert.equal(all.split('换字体待查').length - 1, 1);
          } else {
            assert.ok(!all.includes('拆分镜头'), '不应从旧提示恢复已撤回的判断');
            return '结束';
          }
          if (turn++ === 1) {
            if (choice === 'withdraw') j({ action: 'withdraw', id, basis, reason: '需重测' });
            else if (choice === 'forbid') store.save({ memory: { forbiddenTopics: ['字幕排版'] } });
            else store.save({ autonomous: { growthRecall: false } });
          }
          return '[[TOOL:{"name":"goal_manage","args":{"action":"list"}}]]';
        },
      });
      assert.equal(turn, 2);
    }
  });

  await test('同场景反思按版本统计尝试，修订和撤回后不再推荐旧策略', () => {
    const { j, id, note, basis } = reflection();
    const apply = { action: 'apply', id, basis, situation: '第二版', difference: '改为窄屏', outcome: '仍遮挡',
      verdict: 'failed', evidence: '回放第2帧' };
    assert.throws(() => j({ ...apply, evidence: '' }));
    j(apply);
    j(apply);
    j({ ...apply, situation: '第三版', verdict: 'worked', outcome: '完整显示', evidence: '回放第3帧' });
    const recall = () => j({ action: 'recall', query: '调整字幕排版' }).items;
    const [item] = recall();
    assert.equal(item.basis, basis);
    assert.deepEqual([item.uses, item.worked, item.failed], [2, 1, 1]);
    assert.ok(Date.parse(item.lastChecked));
    assert.equal(item.lastEvidence, '回放第3帧');
    const revised = j({ ...note, judgment: '先量字宽' });
    assert.equal(recall()[0].uses, 0);
    assert.equal(recall()[0].judgment, '先量字宽');
    assert.throws(() => j({ action: 'withdraw', id, basis, reason: '过时' }));
    j({ action: 'withdraw', id, basis: revised.eventId, reason: '重新实验' });
    assert.equal(recall().length, 0);
    assert.ok(j({ action: 'review', id }).items[0].events.some(e => e.kind === 'withdraw'));
  });

  await test('自主项目才可自动提示相关手记，排除条件、禁提、群聊和关闭设置都生效', async () => {
    const { store } = reflection();
    const box = createAgentToolbox({ configStore: store });
    async function shown(title, extra = {}) {
      let prompt;
      const res = await box.runToolLoop({ scope: 'autonomous', creativeTitle: title, ...extra,
        messages: [{ role: 'user', content: '独立活动' }],
        llmChat: ({ system, messages }) => { prompt = system + JSON.stringify(messages); return '先放一放'; } });
      assert.equal(res.steps, 0);
      return prompt;
    }
    const title = '继续调整字幕排版';
    const context = await shown(title);
    assert.match(context, /拆分镜头/);
    assert.match(context, /短句不用拆/);
    assert.match(context, /换字体待查/);
    for (const other of ['竖屏字幕排版', '夜景摄影', '']) assert.doesNotMatch(await shown(other), /拆分镜头/);
    for (const opts of [{ scope: 'qq_group', isGroup: true }, { scope: 'direct' }, { isOwner: false },
      { memoryGateContext: { forbiddenTopics: ['字幕'] } }, { cfg: { autonomous: { deskCreationAutoApproved: false } } }])
      assert.doesNotMatch(await shown(title, opts), /拆分镜头/);
    store.save({ autonomous: { growthRecall: false } });
    assert.doesNotMatch(await shown(title), /拆分镜头/);
  });
  await test('成长手记保留反思历史、经验依据和权限边界', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
    try {
      const j = createGrowthJournal(dataDir);
      const ask = { action: 'ask', question: '什么时候可以迁移经验？' };
      const { id } = j(ask);
      assert.equal(j(ask).id, id);
      assert.equal(j({ action: 'review', openOnly: true }).total, 1);
      const reflect = { action: 'reflect', id, source: '实验记录', counterexample: '条件不同', judgment: '先比条件', uncertainty: '样本少' };
      const { eventId } = j(reflect);
      assert(j(reflect).duplicate);
      assert.equal(j({ action: 'review', openOnly: true }).total, 0);
      const apply = { action: 'apply', id, situation: '重试', difference: '换了设备', outcome: '未复现' };
      assert.throws(() => j({ ...apply, basis: 'missing' }));
      j({ ...apply, basis: eventId });
      j({ ...reflect, judgment: '需要额外样本' });
      const events = createGrowthJournal(dataDir)({ action: 'review', id }).items[0].events;
      assert.equal(events[1].basis, events[0].id);
      assert.equal(events[2].judgment, '需要额外样本');
      const box = createAgentToolbox({ configStore: { dataDir, load: () => ({}) } });
      const shown = opts => box.buildToolboxPromptSection(opts).includes('growth_journal');
      assert(shown({scope:'direct'}) && shown({scope:'autonomous'}));
      assert(!shown({scope:'qq_group',isGroup:true}));
      assert(!shown({scope:'autonomous',cfg:{autonomous:{deskCreationAutoApproved:false}}}));
    } finally { fs.rmSync(dataDir, { recursive:true, force:true }); }
  });
}
