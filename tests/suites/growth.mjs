import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
