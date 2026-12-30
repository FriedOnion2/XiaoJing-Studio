import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createOutboxDrafts } from '../../src/outbox-drafts.mjs';
import { createLifeDecisionHistory, decideLifeActivity } from '../../src/life-decision.mjs';
import { assembleContextBlocks } from '../../src/context-budget.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { readLifeJournal } from '../../src/life-journal.mjs';

export async function registerV175Tests(test) {
  await test('v175 草稿合并、跨项目隔离、过期与上限', () => {
    const dataDir = makeTempDir();
    let now = Date.now();
    const box = createOutboxDrafts({ dataDir, clock: () => now });
    const item = { topic: '水彩', content: '新颜色', relatedProjectId: 'p' };
    const first = box.saveDraft(item);
    now += 3600000;
    assert.equal(box.saveDraft({ ...item, content: '月光蓝' }).id, first.id);
    box.saveDraft({ ...item, relatedProjectId: 'q', ttlHours: 1 });
    now += 3600000;
    assert.equal(box.listDrafts()[0].content, '月光蓝');
    assert.equal(box.listDrafts({ includeExpired: true })[0].status, 'expired');
    now += 24 * 3600000;
    assert.notEqual(box.saveDraft(item).id, first.id);
    for (let i = 0; i < 16; i++) box.saveDraft({ ...item, topic: '水彩' + i });
    assert.equal(createOutboxDrafts({ dataDir, clock: () => now }).listDrafts({ includeExpired: true }).length, 15);
  });

  await test('v175 自然接话只消费实际提到的草稿，遵守禁提与安静时段', () => {
    const box = createOutboxDrafts({ dataDir: makeTempDir(), clock: () => Date.UTC(2026, 11, 29, 18) });
    box.saveDraft({ topic: '鲸歌', content: '画了鲸歌的声谱' });
    box.saveDraft({ topic: '雪花', content: '雪花有六角' });
    assert.equal(box.pickReadyForProactive(), null);
    assert.equal(box.matchForConversation('昨晚干嘛了').length, 2);
    assert.equal(box.matchForConversation('今天干嘛了').length, 2);
    assert.equal(box.matchForConversation('喝茶吗').length, 0);
    assert.equal(box.conversationHint('鲸歌', { forbiddenTopics: ['鲸歌'] }).hint, '');
    const hint = box.conversationHint('鲸歌怎么样', { queryText: '鲸歌怎么样' });
    assert.match(hint.hint, /声谱/);
    hint.acknowledge('先吃饭吧');
    assert.equal(box.matchForConversation('鲸歌').length, 1);
    hint.acknowledge('画完鲸歌啦');
    assert.equal(box.listDrafts().find(d => d.topic === '鲸歌').status, 'mentioned');
    assert.equal(box.pickReadyForProactive(Date.UTC(2026, 11, 30, 3)).topic, '雪花');
  });

  await test('v175 生活决策保护安静与低精力，推进项目并轮换，历史只保留20条', () => {
    const input = { canPushOwner: true, personaState: { energy: 0.94, drives: { social: 1, curiosity: 0.7 } },
      drafts: [{ id: 'd', relevance: 1 }] };
    assert.equal(decideLifeActivity(input).targetDraftId, 'd');
    assert.ok(!('share_with_owner' in decideLifeActivity({ ...input, isQuietHours: true }).scoreBreakdown));
    assert.equal(decideLifeActivity({ ...input, personaState: { energy: 0.08 } }).activity, 'rest_quietly');
    input.activeTasks = [{ id: 'yesterday', status: 'checkpointed' }];
    const dir = makeTempDir();
    const history = createLifeDecisionHistory(dir);
    assert.equal(history.decide(input).targetTaskId, 'yesterday');
    assert.notEqual(history.decide(input).activity, 'continue_project');
    for (let i = 0; i < 21; i++) history.decide(input);
    assert.equal(createLifeDecisionHistory(dir).list().length, 20);
  });

  await test('v175 预算保留关键与高优先级，首尾裁剪并计入分隔符', () => {
    const blocks = ['low', 'high', 'critical'].map(priority => ({ id: priority, priority, text: '0123456789' }));
    const result = assembleContextBlocks(blocks, { maxChars: 23 });
    assert.deepEqual(result.keptIds, ['critical', 'high']);
    assert.deepEqual(result.droppedIds, ['low']);
    const clipped = assembleContextBlocks(blocks, { maxChars: 29 });
    assert.deepEqual(clipped.clippedIds, ['low']);
    assert.equal(clipped.totalChars, clipped.text.length);
    assert.equal(clipped.totalChars, 29);
    assert.ok(clipped.text.endsWith('01…89'));
    assert.equal(assembleContextBlocks(blocks, { maxChars: 2 }).text, '0123456789');
  });

  await test('v175 人格缓存跟随文件修改和删除失效', () => {
    const store = testConfig(makeTempDir());
    const engine = createPersonaEngine(store);
    const file = store.load().paths.identityFile;
    fs.writeFileSync(file, '第一版');
    assert.equal(engine.getIdentityRaw().content, '第一版');
    fs.writeFileSync(file, '第二版');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 3000));
    assert.equal(engine.getIdentityRaw().content, '第二版');
    fs.unlinkSync(file);
    assert.equal(engine.getIdentityRaw().exists, false);
    assert.equal(engine.getIdentityRaw().content, '');
  });

  await test('v175 安静唤醒留稿，今日接口返回草稿与理由，确认送达才标 sent', async () => {
    const dataDir = makeTempDir();
    const hour = (new Date().getUTCHours() + 8) % 24;
    const store = testConfig(dataDir, { qq: { enabled: false, ownerQQ: '12345' },
      autonomous: { enabled: false, quietHoursStart: hour, quietHoursEnd: (hour + 2) % 24 } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    const { url, token } = await app.listen(0);
    try {
      let delivered = false, calls = 0, plan, message = '鲸歌，画成了一片海';
      app.qqService.sendOwnerMessage = async () => { calls++; return { ok: delivered }; };
      app.agentToolbox.runToolLoop = async ({ messages, queueOwnerMessage }) => {
        plan = messages[0].content;
        queueOwnerMessage({ text: message });
        return { text: '画好了', results: [] };
      };
      const wake = () => app.autonomousLoop.runWakeOnce({ withLlm: true });
      const first = await wake();
      const latest = () => readLifeJournal(dataDir, 1)[0];
      assert.equal(latest().shareCode, 'quiet');
      assert.doesNotMatch(JSON.stringify(latest()), /画成了一片海/);
      assert.ok(plan.includes(first.lifeDecision.reason));
      assert.equal(calls, 0);
      const response = await fetch(url + '/api/life/today', { headers: { 'x-xj-token': token } });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.drafts[0].topic, '鲸歌');
      assert.equal(body.decisions[0].reason, first.lifeDecision.reason);
      store.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0 } });
      const retry = await wake();
      assert.equal(latest().shareCode, 'delivery_failed');
      assert.equal(retry.lifeDecision.targetDraftId, body.drafts[0].id);
      assert.match(plan, /可选分享素材.*鲸歌/);
      assert.equal(calls, 1);
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'pending');
      delivered = true;
      assert.equal((await wake()).qqPushed, true);
      assert.equal(latest().shareCode, 'delivered');
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'sent');
      const throttled = await wake();
      assert.equal(latest().shareCode, 'cooldown');
      assert.match(throttled.entry.pushSkipReason, /间隔|上限/);
      assert.deepEqual(app.outboxDrafts.listDrafts().map(d => d.status), ['sent']);
      message = '海星，今天画了五个角';
      await wake();
      assert.equal(calls, 2);
      assert.equal(app.outboxDrafts.listDrafts()[0].content, message);
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'pending');
    } finally { await app.close(); }
  });
  await test('v175 独立舱和 QQ 主人私聊接话，访客看不到草稿', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { qq: { enabled: false, ownerQQ: '12345', allowedPrivates: ['67890'] },
      explore: { enabled: false } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async url => {
      if (!String(url).endsWith('/send_private_msg')) throw Error('offline');
      return Response.json({ status: 'ok', retcode: 0, data: { message_id: 9 } });
    } });
    const { url, token } = await app.listen(0);
    try {
      const prompts = [];
      const respond = ({ system, systemPrompt }) => {
        prompts.push(system || systemPrompt);
        return { text: '鲸歌真好听', results: [], model: 'offline' };
      };
      app.agentToolbox.runToolLoop = respond;
      app.llmEngine.chat = respond;
      const save = content => app.outboxDrafts.saveDraft({ topic: '鲸歌', content });
      save('声谱像一朵蓝花');
      const response = await fetch(url + '/api/chat/send', {
        method: 'POST', headers: { 'x-xj-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '鲸歌怎么样', remember: false }),
      });
      await response.text();
      assert.ok(prompts.some(p => p.includes('声谱像一朵蓝花')));
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'mentioned');
      save('海底的音符');
      const qq = user_id => app.qqService.handleOneBotEvent({ post_type: 'message', message_type: 'private',
        user_id, self_id: 11111, message_id: user_id, message: '鲸歌怎么样', raw_message: '鲸歌怎么样' });
      prompts.length = 0;
      await qq(67890);
      assert.ok(prompts.length && prompts.every(p => !p.includes('海底的音符')));
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'pending');
      await qq(12345);
      assert.ok(prompts.some(p => p.includes('海底的音符')));
      assert.equal(app.outboxDrafts.listDrafts()[0].status, 'mentioned');
    } finally { await app.close(); }
  });
}
