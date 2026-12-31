import assert from 'node:assert/strict';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createCognitiveWorld } from '../../src/cognitive-world.mjs';
import { createOutboxDrafts } from '../../src/outbox-drafts.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const ownerQQ = '12345';
function fixture({ failUpload = false, onText } = {}) {
  const dataDir = makeTempDir();
  const store = testConfig(dataDir, {
    qq: { enabled: false, ownerQQ, allowedPrivates: ['67890'], allowedGroups: ['54321'] },
    autonomous: { enabled: false, quietHoursStart: 0, quietHoursEnd: 0 },
    explore: { enabled: false },
  });
  const sent = [];
  const app = createXiaoJingApp({ dataDir, fetchImpl: async (url, opts) => {
    if (!/send_private_msg|send_group_msg|upload_private_file/.test(url)) throw Error('offline');
    sent.push(JSON.parse(opts.body));
    if (String(url).endsWith('/send_private_msg')) onText?.(app.xiaojingDesk);
    if (failUpload && String(url).endsWith('/upload_private_file')) return Response.json({ status: 'failed', retcode: 1 });
    return Response.json({ status: 'ok', retcode: 0, data: { message_id: 9 } });
  } });
  return { app, store, dataDir, sent };
}

export async function registerV220Tests(test) {
  await test('QQ 文字回执期间换稿，不上传刚被替换的文件', async () => {
    const { app, sent } = fixture({ onText: desk => desk.writeFile('海.md', '临时不想分享') });
    try {
      const replies = ['[[TOOL:{"name":"desk_write","args":{"path":"海.md","content":"一段潮声"}}]]',
        '[[TOOL:{"name":"send_owner_message","args":{"text":"听听海","artifactPath":"海.md"}}]]', '结束'];
      app.llmEngine.chat = async () => ({ text: replies.shift() || '结束' });
      const result = await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(result.qqPushed, true);
      assert.equal(result.shareSucceeded, false);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].file, undefined);
      assert.equal(app.outboxDrafts.pickReadyForProactive(Date.now(), { verifyArtifact: app.taskLedger.verify }), null);
    } finally { await app.close(); }
  });
  await test('v220 四层熟练度按成功调用、验收作品及完成任务晋升，摘要排除未用技能', () => {
    const dataDir = makeTempDir();
    const world = createCognitiveWorld({ dataDir });
    const skills = ['未用技能', '试画', '上色', '勾线'].map((name, i) => ({
      id: String(i), name, instructions: '执行步骤', useCount: [0, 1, 1, 3][i],
      status: 'enabled', updatedAt: new Date().toISOString(),
    }));
    const sync = () => world.syncFromEvidence({ selfSkills: { listSkills: () => skills },
      creativeReview: { listProjects: () => [{ projectId: 'p', versions: [
        { verified: true, version: 'v1', skillId: '2', createdAt: skills[0].updatedAt },
        { verified: false, version: 'v2', skillId: '0' },
      ] }] } });
    sync();
    sync();
    const levels = () => skills.map(s => world.getSelfPortrait().skills.find(n => n.subject === s.name).masteryLevel);
    assert.deepEqual(levels(), ['acquired', 'tried', 'proven_by_artifact', 'mastered']);
    const brief = world.buildCognitionBrief({ query: '试画' });
    assert.match(brief, /试画/);
    assert.doesNotMatch(brief, /未用技能|执行步骤/);
    assert.ok(world.buildCognitionBrief({ maxChars: 12 }).length <= 12);
    world.syncFromEvidence({ taskLedger: { listTasks: () => [
      { id: 't', status: 'completed', skillIds: ['1', '2'], updatedAt: skills[0].updatedAt },
    ] } });
    assert.deepEqual(levels(), ['acquired', 'proven_by_artifact', 'mastered', 'mastered']);
    const belief = { kind: 'self_belief', subject: '颜色', statement: '喜欢湖蓝', evidenceRef: 'a', nowMs: 1 };
    world.recordNode(belief);
    assert.doesNotMatch(world.buildCognitionBrief(), /喜欢湖蓝/);
    world.recordNode({ ...belief, evidenceRef: 'b', nowMs: 2 });
    assert.match(createCognitiveWorld({ dataDir }).buildCognitionBrief(), /喜欢湖蓝/);
  });

  await test('v220 独立舱、主人私聊和自主规划收到认知摘要，访客及主人在群内均不调用摘要', async () => {
    const { app } = fixture();
    const { url, token } = await app.listen(0);
    try {
      const prompts = [], queries = [];
      const original = app.cognitiveWorld.buildCognitionBrief;
      assert.equal(original(), '');
      app.cognitiveWorld.recordNode({ kind: 'verified_fact', subject: '色卡', statement: '珊瑚色卡七号', evidenceRef: 'fact' });
      app.cognitiveWorld.buildCognitionBrief = opts => { queries.push(opts.query); return original(opts); };
      app.agentToolbox.runToolLoop = app.llmEngine.chat = ({ system, systemPrompt }) => {
        prompts.push(system || systemPrompt);
        return { text: '我在看海', results: [], model: 'offline' };
      };
      const check = expected => {
        assert.ok(prompts.length);
        assert.equal(prompts.some(s => s.includes('珊瑚色卡七号')), expected);
        assert.equal(queries.length, Number(expected));
        prompts.length = queries.length = 0;
      };
      const res = await fetch(url + '/api/chat/send', { method: 'POST',
        headers: { 'x-xj-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '今天在看什么', remember: false }) });
      await res.text();
      check(true);
      for (const [user_id, group] of [[67890, false], [12345, true], [12345, false]]) {
        await app.qqService.handleOneBotEvent({ post_type: 'message', message_type: group ? 'group' : 'private',
          user_id, self_id: 11111, message_id: group ? 99 : user_id, group_id: group ? 54321 : undefined,
          message: group ? [{ type: 'at', data: { qq: '11111' } }, { type: 'text', data: { text: '今天在看什么' } }] : '今天在看什么' });
        check(!group && user_id === 12345);
      }
      await app.autonomousLoop.runWakeOnce({ withLlm: true });
      check(true);
    } finally { await app.close(); }
  });

  await test('v220 附件提及后仍可补发，复验失败跳过，跨渠道去重并持久化反馈', () => {
    const opts = { dataDir: makeTempDir(), isQuietHours: false };
    const box = createOutboxDrafts(opts);
    const input = { topic: '鲸歌', content: '画好啦', artifactPath: '歌.png', projectId: '歌', bestVersion: 'v2' };
    const { id } = box.saveDraft(input);
    box.markMentioned(id);
    assert.equal(box.listDrafts()[0].deliveryState, 'mentioned');
    const pick = verifyArtifact => box.pickReadyForProactive(Date.now(), { verifyArtifact });
    assert.equal(pick(() => ({ ok: false })), null);
    assert.equal(pick(() => { throw Error('missing'); }), null);
    assert.equal(pick(file => file === input.artifactPath).id, id);
    assert.ok(box.markArtifactDelivered(id, 'desktop'));
    assert.equal(box.markArtifactDelivered(id, 'desktop'), false);
    assert.equal(box.saveDraft({ ...input, topic: '新标题' }).id, id);
    assert.equal(pick(() => true), null);
    box.recordOwnerFeedback(id, '喜欢');
    const [d] = createOutboxDrafts(opts).listDrafts();
    assert.deepEqual(d.deliveredChannels, ['desktop']);
    assert.equal(d.ownerFeedback, '喜欢');
    assert.equal(d.deliveryState, 'artifact_delivered');
  });

  await test('v220 后台 QQ 失败后按手选最佳版本落盘，直接补发原图并更新账本', async () => {
    const { app, dataDir, sent } = fixture();
    try {
      let runs = 0;
      const send = app.qqService.sendOwnerMessage;
      app.qqService.sendOwnerMessage = async () => ({ ok: false, reason: 'offline' });
      app.agentToolbox.runToolLoop = async ({ creativeProjectId: projectId }) => {
        runs++;
        for (const artifactPath of ['初稿.png', '定稿.png', '尝试.png']) {
          app.xiaojingDesk.writeBinaryFile(artifactPath, png);
          app.creativeReview.recordVersion({ projectId, artifactPath, kind: 'illustration' });
        }
        app.creativeReview.selectBestVersion({ projectId, version: 'v2' });
        return { text: '画好了', files: ['初稿.png', '定稿.png', '尝试.png'] };
      };
      const task = await new Promise(onDone => app.backgroundWorker.submitTask({
        convKey: 'private:12345', userId: ownerQQ, userText: '画海', onDone }));
      assert.equal(task.status, 'completed');
      assert.equal(task.deliveryStatus, 'failed');
      const [draft] = createOutboxDrafts({ dataDir }).listDrafts();
      assert.equal(draft.artifactPath, '定稿.png');
      assert.equal(draft.bestVersion, 'v2');
      assert.equal(draft.projectId, task.id);
      app.qqService.sendOwnerMessage = send;
      app.xiaojingDesk.deleteFile('尝试.png');
      assert.equal((await app.autonomousLoop.runWakeOnce({ withLlm: true })).qqPushed, true);
      assert.equal(sent[0].message[1].data.file, 'base64://' + png.toString('base64'));
      assert.equal(runs, 1);
      assert.equal(app.taskLedger.getTask(task.id).deliveryStatus, 'delivered');
      assert.equal(app.outboxDrafts.listDrafts()[0].deliveryState, 'artifact_delivered');
    } finally { await app.close(); }
  });

  await test('v220 自主发送仅文字成功仍保留附件，桌面交付后不再补发', async () => {
    const { app } = fixture();
    const { url, token } = await app.listen(0);
    try {
      app.qqService.sendOwnerMessage = async text => ({ ok: true, interrupted: true, deliveredText: text });
      app.agentToolbox.runToolLoop = async ({ queueOwnerMessage }) => {
        const imagePath = '海.png';
        app.xiaojingDesk.writeBinaryFile(imagePath, png);
        queueOwnerMessage({ text: '看看这片海', imagePath });
        return { text: '画好了', files: [imagePath], results: [{ name: 'desk_run', ok: true }] };
      };
      const wake = await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(wake.shareSucceeded, false);
      assert.equal(app.outboxDrafts.listDrafts()[0].deliveryState, 'mentioned');
      app.agentToolbox.runToolLoop = app.llmEngine.chat = () =>
        ({ text: '这张给你看 [[SEND_IMAGE: 海.png]]', results: [], model: 'offline' });
      const res = await fetch(url + '/api/chat/send', { method: 'POST',
        headers: { 'x-xj-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ text: '我来看看海', remember: false }) });
      assert.match(await res.text(), /data:image\/png/);
      const [d] = app.outboxDrafts.listDrafts();
      assert.deepEqual(d.deliveredChannels, ['desktop']);
      assert.equal(d.deliveryState, 'artifact_delivered');
      assert.equal(app.outboxDrafts.pickReadyForProactive(Date.now(), { verifyArtifact: app.taskLedger.verify }), null);
    } finally { await app.close(); }
  });

  await test('v220 OneBot 已发文字但上传文件失败时保留提及状态和原作品', async () => {
    const { app, sent } = fixture({ failUpload: true });
    try {
      app.agentToolbox.runToolLoop = async () => {
        app.xiaojingDesk.writeFile('潮汐.md', '涨潮');
        return { text: '写好啦', files: ['潮汐.md'] };
      };
      const task = await new Promise(onDone => app.backgroundWorker.submitTask({
        convKey: 'private:12345', userId: ownerQQ, userText: '写首诗', onDone }));
      assert.equal(task.status, 'completed');
      assert.equal(task.deliveryStatus, 'failed');
      assert.equal(sent.at(-1).name, '潮汐.md');
      const draft = app.outboxDrafts.pickReadyForProactive(Date.now(), { verifyArtifact: app.taskLedger.verify });
      assert.equal(draft.deliveryState, 'mentioned');
      assert.deepEqual(draft.deliveredChannels, []);
      assert.equal(draft.artifactPath, '潮汐.md');
    } finally { await app.close(); }
  });

  for (const withFile of [false, true]) await test('静默期间没有提交分享时不补发' + (withFile ? '个人作品' : '私人文字'), async () => {
    const { app, store, sent } = fixture();
    try {
      const hour = (new Date().getUTCHours() + 8) % 24;
      store.save({ autonomous: { quietHoursStart: hour, quietHoursEnd: (hour + 2) % 24 } });
      app.agentToolbox.runToolLoop = async () => {
        if (withFile) app.xiaojingDesk.writeFile('私人手记.md', '留给自己');
        return { text: '今天只想把这段感想留给自己', files: withFile ? ['私人手记.md'] : [],
          results: [{ name: withFile ? 'desk_write' : 'desk_list', ok: true }] };
      };
      const first = await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(first.wantsToShare, false);
      assert.equal(app.outboxDrafts.listDrafts().length, 0);
      store.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0 } });
      await app.autonomousLoop.runWakeOnce({ withLlm: false });
      assert.equal(sent.length, 0);
    } finally { await app.close(); }
  });

  await test('v220 自主创作明确申请分享才静默留稿，文件缺失不发送，补发无需模型', async () => {
    const { app, store, sent } = fixture();
    try {
      const hour = (new Date().getUTCHours() + 8) % 24;
      store.save({ autonomous: { quietHoursStart: hour, quietHoursEnd: (hour + 2) % 24 } });
      let runs = 0;
      app.agentToolbox.runToolLoop = async ({ queueOwnerMessage, onToolResult }) => {
        runs++;
        app.xiaojingDesk.writeFile('海.md', '潮声');
        const row = { name: 'desk_write', ok: true, files: ['海.md'] };
        onToolResult(row);
        queueOwnerMessage({ text: '想让你看看这段潮声', artifactPath: '海.md' });
        return { text: '写好了', files: ['海.md'], results: [row] };
      };
      await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(sent.length, 0);
      const [d] = app.outboxDrafts.listDrafts();
      assert.equal(d.artifactPath, '海.md');
      store.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0 } });
      const pick = () => app.outboxDrafts.pickReadyForProactive(Date.now(), { verifyArtifact: app.taskLedger.verify });
      assert.equal(pick().id, d.id);
      await app.autonomousLoop.runWakeOnce({ withLlm: false });
      assert.equal(sent.at(-1).name, '海.md');
      assert.equal(runs, 1);
      app.outboxDrafts.saveDraft({ topic: '消失', content: '新作', artifactPath: '缺失.png' });
      assert.equal(pick(), null);
    } finally { await app.close(); }
  });
}
