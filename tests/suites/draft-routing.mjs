import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createOutboxDrafts, selectArtifact } from '../../src/outbox-drafts.mjs';

const tool = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
const send = (text, artifactPath) => tool('send_owner_message', { text, artifactPath });
const write = (file, content) => tool('desk_write', { path: file, content });
const pause = id => tool('goal_manage', { action: 'update', id, status: 'paused' });
const next = id => tool('goal_manage', { action: 'checkpoint', id, nextAction: '核对' });
const author = '12345', other = '67890';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function isolated(run) {
  const dataDir = makeTempDir();
  const config = testConfig(dataDir, { qq: { enabled: false, ownerQQ: author }, explore: { enabled: false },
    autonomous: { enabled: false, pushToOwnerQQ: true, autoBiliOnWake: false, autoReflectDaily: false, maxSteps: 12 } });
  const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
  const goals = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
  const add = title => goals.createGoal({ title, checkpoint: { nextAction: '核对' } });
  const a = add('第一稿'), b = add('第二稿');
  const sent = [];
  app.qqService.sendOwnerMessage = async (text, info) => {
    sent.push({ text, owner: info?.expectedOwner });
    return { ok: true, deliveredText: text };
  };
  const wake = (id, ...replies) => {
    app.autonomousLoop.decisions.decide = () => ({ activity: 'continue_project', targetTaskId: id, reason: '接着做' });
    app.llmEngine.chat = async () => ({ ok: true, text: replies.shift() || '[[PENDING]]' });
    return app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: true });
  };
  function configure(quiet, ownerQQ = author) {
    const hour = (new Date().getUTCHours() + 8) % 24;
    config.save({ qq: { ownerQQ }, autonomous: { quietHoursStart: hour, quietHoursEnd: quiet ? (hour + 2) % 24 : hour } });
  }
  configure(true);
  try { await run({ app, sent, config, configure, a, b, wake, box: app.outboxDrafts }); }
  finally { await app.close(); }
}

export async function registerDraftRoutingTests(test) {
  await test('图片提交后才登记验收失败，当轮、静默后及等候上传期间都重新核对', async () => {
    for (const timing of ['same', 'later', 'queued']) for (const own of [true, false]) {
      await isolated(async ({ app, a, b, wake, configure, sent, box }) => {
        const file = 'same.png';
        app.xiaojingDesk.writeBinaryFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
        const version = { projectId: own ? a.id : '未关联', kind: 'illustration', artifactPath: file, verified: false };
        configure(timing !== 'same');
        await wake(a.id, tool('send_owner_message', { text: '试着画了一张', imagePath: file }),
          ...(timing === 'same' ? [tool('creative_review', { action: 'record_version', ...version })] : []));
        if (timing !== 'same') {
          assert.equal(box.listDrafts().length, 1);
          if (timing === 'later') app.creativeReview.recordVersion(version);
          else app.qqService.sendOwnerMessage = async (text, opts) => {
            app.creativeReview.recordVersion(version);
            const still = opts.stillRequested();
            if (still) sent.push(text);
            return { ok: still };
          };
          configure(false);
          await wake(b.id, '[[REST]]');
          assert.equal(box.listDrafts()[0].status, 'pending');
        }
        assert.deepEqual(sent, [], timing);
      });
    }
  });

  await test('指定附件沿用当前项目编号，同时尊重已经登记的验收失败', async () =>
    isolated(async ({ app }) => {
      const preferred = 'page.md';
      app.xiaojingDesk.writeFile(preferred, '草稿');
      const register = (projectId, verified) => app.creativeReview.recordVersion({ projectId, verified,
        artifactPath: preferred, kind: 'paper' });
      const select = projectId => selectArtifact({ projectId, files: [preferred], preferred, fixedArtifact: true,
        creativeReview: app.creativeReview, verify: app.taskLedger.verify });
      register('甲', false);
      assert.equal(select('乙'), null);
      register('甲', true);
      assert.equal(select('乙').projectId, '乙');
      register('乙', true);
      register('甲', false);
      assert.equal(select('甲'), null);
      assert.equal(select('乙').projectId, '乙');
    }));

  await test('同一项目还有其他附件时，只发出一份不会把整个项目标为送达', async () =>
    isolated(async ({ a, app, box, wake, configure }) => {
      await wake(a.id, write('a.md', '甲'), send('看甲', 'a.md'));
      await wake(a.id, write('b.md', '乙'), send('看乙', 'b.md'));
      configure(false);
      await wake(a.id);
      assert.equal(app.taskLedger.getTask(a.id).deliveryStatus, 'pending');
      const [last] = box.listDrafts().filter(d => d.status === 'pending');
      assert.ok(box.markArtifactDelivered(last.id, 'desktop'));
      assert.equal(app.taskLedger.getTask(a.id).deliveryStatus, 'delivered');
    }));

  await test('文字已发、文件上传失败也计入限额与冷却，跨日恢复仅补附件', async () => {
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir, { qq: { enabled: false, ownerQQ: author, bubbleMode: 'single' },
      explore: { enabled: false }, autonomous: { enabled: false, pushToOwnerQQ: true, maxDailyQqPush: 1,
        minPushIntervalMinutes: 120, quietHoursStart: 0, quietHoursEnd: 0, autoBiliOnWake: false, autoReflectDaily: false } });
    const calls = [];
    let uploading = false;
    const app = createXiaoJingApp({ dataDir, fetchImpl: async url => {
      const method = String(url).split('/').at(-1);
      if (!['send_private_msg', 'upload_private_file'].includes(method)) throw Error('offline');
      calls.push(method);
      return Response.json(method === 'send_private_msg' || uploading
        ? { status: 'ok', retcode: 0, data: { message_id: 1 } } : { status: 'failed', retcode: 100 });
    } });
    const base = Date.UTC(2026, 11, 15, 2), day = 86400000;
    let now = base;
    const clock = () => new Date(now);
    const loop = createAutonomousLoop({ configStore, clock, agentToolbox: app.agentToolbox, qqService: app.qqService,
      taskLedger: app.taskLedger, traceHub: app.traceHub, personaEngine: app.personaEngine, memoryEngine: app.memoryEngine,
      llmEngine: { chat: async () => ({ ok: true, text: '[[REST]]' }) } });
    const box = createOutboxDrafts({ dataDir, clock, isQuietHours: false, getConfig: () => configStore.load() });
    const wake = () => loop.runWakeOnce({ fromTimer: true, withLlm: true });
    try {
      app.xiaojingDesk.writeFile('note.md', '正文');
      box.saveDraft({ topic: '小船', content: '这是说明。', artifactPath: 'note.md' });
      const partial = await wake();
      assert.deepEqual(calls, ['send_private_msg', 'upload_private_file']);
      assert.equal(partial.qqPushed, true);
      assert.equal(partial.shareSucceeded, false);
      assert.equal(box.listDrafts()[0].deliveryState, 'mentioned');
      now += 3 * 3600000;
      await wake();
      assert.equal(calls.length, 2, '当天已达上限');
      now = base + day;
      uploading = true;
      assert.equal((await wake()).shareSucceeded, true);
      assert.deepEqual(calls, ['send_private_msg', 'upload_private_file', 'upload_private_file']);
      assert.equal(box.listDrafts()[0].deliveryState, 'artifact_delivered');
    } finally { loop.stop(); await app.close(); }
  });

  await test('一份稿件的补发故障会单独退避，其余草稿和学习仍能继续', async () =>
    isolated(async ({ app, a, b, wake, configure, box }) => {
      await wake(a.id, write('a.md', '纸船'), send('甲', 'a.md'));
      await wake(b.id, write('b.md', '纸鸢'), send('乙', 'b.md'));
      configure(false);
      const attempts = [];
      app.qqService.sendOwnerMessage = async text => {
        attempts.push(text);
        return { ok: text === '甲' };
      };
      assert.equal((await wake(a.id)).qqPushed, false);
      await wake(a.id);
      await wake(a.id, write('study.md', '继续学习'));
      assert.deepEqual(attempts, ['乙', '甲']);
      assert.equal(app.xiaojingDesk.readFile('study.md'), '继续学习');
      const [failed] = box.listDrafts().filter(d => d.status === 'pending');
      assert.ok(Date.parse(failed.nextRetryAt) > Date.now());
      const pick = t => box.pickReadyForProactive(t, { owner: author, verifyArtifact: app.taskLedger.verify });
      assert.equal(pick(Date.parse(failed.nextRetryAt) - 1), null);
      assert.equal(pick(Date.parse(failed.nextRetryAt))?.id, failed.id);
    }));

  await test('静默期间重写同一附件的说明，只补发最后提交的一版', async () =>
    isolated(async ({ a, app, box, wake, configure, sent }) => {
      const submit = text => tool('send_owner_message', { text, imagePath: 'same.png' });
      app.xiaojingDesk.writeBinaryFile('same.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      await wake(a.id, submit('先写一句'));
      const [before] = box.listDrafts();
      await wake(a.id, submit('用这句就好'));
      assert.deepEqual(box.listDrafts().map(d => d.content), ['用这句就好']);
      assert.equal(box.markArtifactDelivered(before.id, 'qq'), false);
      configure(false);
      await wake(a.id, '[[REST]]');
      assert.deepEqual(sent, [{ text: '用这句就好', owner: author }]);
      assert.equal(box.listDrafts()[0].deliveryState, 'artifact_delivered');
    }));

  await test('话题不变但生成回复期间已经改稿，旧回复不消耗新稿', () => {
    const box = createOutboxDrafts({ dataDir: makeTempDir(), isQuietHours: false });
    const save = content => box.saveDraft({ topic: '月色', content, taskId: 'a', expectedOwner: author });
    const context = { viewer: { privateKeys: ['private:' + author] } };
    const first = save('月色偏冷');
    const oldHint = box.conversationHint('月色', context);
    assert.match(oldHint.hint, /偏冷/);
    assert.equal(save('月色偏暖').id, first.id);
    oldHint.acknowledge('月色偏冷');
    assert.equal(box.pickReadyForProactive(Date.now(), { owner: author })?.content, '月色偏暖');
    box.conversationHint('月色', context).acknowledge('月色偏暖');
    assert.equal(box.listDrafts()[0].status, 'mentioned');
  });

  await test('同图同说明重复留稿不倒退已送达的账本，修改说明另行送达', async () =>
    isolated(async ({ a, app, wake, box, sent, configure }) => {
      const submit = text => tool('send_owner_message', { text, imagePath: 'same.png' });
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      app.xiaojingDesk.writeBinaryFile('same.png', bytes);
      const status = () => app.taskLedger.getTask(a.id).deliveryStatus;
      await wake(a.id, submit('第一条说明'));
      const file = app.xiaojingDesk.resolveArtifactPath('same.png');
      assert.ok(box.acknowledgeImage(file, path.dirname(file), 'qq', { owner: author, bytes }));
      assert.equal(status(), 'delivered');
      await wake(a.id, submit('第一条说明'));
      assert.equal(status(), 'delivered');
      assert.equal(box.listDrafts().length, 1);
      await wake(a.id, submit('另一条说明'));
      assert.equal(status(), 'pending');
      assert.deepEqual(box.listDrafts().map(d => [d.content, d.status]), [['另一条说明', 'pending'], ['第一条说明', 'sent']]);
      await wake(a.id, submit('第一条说明'));
      assert.equal(status(), 'delivered');
      assert.deepEqual(box.listDrafts().map(d => d.status), ['sent']);
      await wake(a.id, submit('另一条说明'));
      assert.equal(box.acknowledgeImage(file, path.dirname(file), 'qq', { owner: author, bytes }), false);
      configure(false);
      await wake(a.id, '[[REST]]');
      assert.deepEqual(sent, [{ text: '另一条说明', owner: author }]);
      assert.equal(status(), 'delivered');
    }));

  await test('同一句分享在另一项目发出，不能勾掉第一份草稿', async () =>
    isolated(async ({ a, b, wake, sent, box, configure, app }) => {
      const note = '今天做完了。';
      await wake(a.id, send(note));
      configure(false);
      await wake(a.id, pause(a.id), next(b.id), send(note));
      assert.deepEqual(sent, [{ text: note, owner: author }]);
      const [draft] = box.listDrafts();
      assert.equal(draft.status, 'pending');
      assert.equal(draft.expectedOwner, author);
      assert.equal(app.taskLedger.getTask(b.id).deliveryStatus, 'delivered');
    }));

  await test('换收件人时，旧说明或附件不进入新账号的提示、自动补发或合并', async () =>
    isolated(async ({ a, b, wake, sent, box, configure }) => {
      await wake(a.id, send('甲的纸鸢'));
      await wake(a.id, write('a.md', '第一页'), send('甲的灯影', 'a.md'));
      const viewer = { privateKeys: ['private:' + other, 'direct', 'pet'] };
      assert.equal(box.conversationHint('最近做了什么？', { viewer }).hint, '');
      configure(false, other);
      assert.equal(box.conversationHint('最近做了什么？', { viewer }).hint, '');
      assert.equal(box.pickReadyForProactive(Date.now(), { owner: other, verifyArtifact: () => true }), null);
      await wake(b.id, '[[REST]]');
      assert.equal(sent.length, 0);
      const more = box.saveDraft({ topic: a.title, relatedProjectId: a.id, taskId: a.id, content: '乙的新话题' });
      assert.equal(more.expectedOwner, other);
      assert.equal(box.listDrafts().length, 3);
      const hint = box.conversationHint('最近做了什么？', { viewer }).hint;
      assert.match(hint, /乙的新话题/);
      assert.doesNotMatch(hint, /甲的/);
    }));

  await test('空账号留下的草稿不能自动改投第一次绑定的账号', async () =>
    isolated(async ({ a, b, wake, sent, configure, box }) => {
      configure(true, '');
      await wake(a.id, write('a.md', '旧文'), send('未指定收件人', 'a.md'));
      configure(false, other);
      await wake(b.id, '[[REST]]');
      assert.equal(sent.length, 0);
      assert.equal(box.listDrafts()[0].status, 'pending');
    }));

  await test('静默期过后重查禁提内容，题目、说明和附件名都要符合新设置', async () => {
    for (const field of ['forbiddenTopics', 'doNotMention']) await isolated(async ({ a, b, config, wake, sent, configure, box }) => {
      await wake(a.id, write('a.md', '手记'), send('里面有蓝灯', 'a.md'));
      await wake(b.id, write('蓝灯.md', '手记'), send('里面有草图', '蓝灯.md'));
      box.saveDraft({ topic: '蓝灯', content: '第三份手记' });
      config.save({ memory: { [field]: ['蓝灯'] } });
      configure(false);
      await wake(b.id, '[[REST]]');
      assert.equal(sent.length, 0, field);
      assert.equal(box.pickReadyForProactive(), null);
      assert.equal(box.conversationHint('最近做了什么？', {}).hint, '');
    });
  });

  await test('图片回执只认本次发送的字节与收件人，不以当前路径代替作品版本', () => {
    const dataDir = makeTempDir(), delivered = [];
    const box = createOutboxDrafts({ dataDir, onArtifactDelivered: draft => delivered.push(draft.taskId) });
    const save = (taskId, content, expectedOwner) => box.saveDraft({ topic: '草稿', content, taskId, expectedOwner,
      projectId: taskId, artifactPath: 'same.png', fixedArtifact: true, artifactDigest: digest(content) });
    save('A', '第一稿', author);
    save('B', '第二稿', author);
    save('C', '第二稿', other);
    const ack = opts => box.acknowledgeImage(path.join(dataDir, 'same.png'), dataDir, 'qq', opts);
    ack();
    assert.deepEqual(delivered, []);
    ack({ owner: author, bytes: Buffer.from('第二稿') });
    assert.deepEqual(delivered, ['B']);
    assert.deepEqual(box.listDrafts().filter(d => d.status === 'pending').map(d => d.taskId), ['C', 'A']);
  });

  await test('同一图片供不同项目使用时分别留稿，回执有歧义就等到能判定具体一份', () => {
    const dataDir = makeTempDir(), delivered = [];
    const box = createOutboxDrafts({ dataDir, onArtifactDelivered: d => delivered.push(d.taskId) });
    const bytes = Buffer.from('相同图稿');
    const save = taskId => box.saveDraft({ topic: taskId, taskId, content: '说明' + taskId, projectId: taskId,
      artifactPath: 'same.png', fixedArtifact: true, artifactDigest: digest(bytes), expectedOwner: author });
    const first = save('A'), second = save('B');
    assert.notEqual(first.id, second.id);
    const ack = draftId => box.acknowledgeImage(path.join(dataDir, 'same.png'), dataDir, 'qq', { bytes, owner: author, draftId });
    ack();
    assert.deepEqual(delivered, []);
    ack(second.id);
    assert.deepEqual(delivered, ['B']);
    ack();
    assert.deepEqual(delivered, ['B']);
    ack(first.id);
    assert.deepEqual(delivered, ['B', 'A']);
  });

  await test('发出文字后换号、撤回授权或新增禁提时，随后上传的附件留在本机', async () => {
    for (const change of ['owner', 'restriction', 'switch']) {
      const dataDir = makeTempDir();
      const config = testConfig(dataDir, { qq: { enabled: false, ownerQQ: author }, explore: { enabled: false },
        autonomous: { enabled: false, pushToOwnerQQ: true } });
      const calls = [];
      const app = createXiaoJingApp({ dataDir, fetchImpl: async url => {
        calls.push(String(url).split('/').at(-1));
        config.save(change === 'owner' ? { qq: { ownerQQ: other } } : change === 'switch'
          ? { autonomous: { pushToOwnerQQ: false } } : { memory: { doNotMention: ['蓝灯'] } });
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 1 } });
      } });
      try {
        app.xiaojingDesk.writeFile('蓝灯.md', '第一份');
        const result = await app.qqService.sendOwnerMessage('分享一段文字', {
          artifactPath: '蓝灯.md', expectedOwner: author, autonomousShare: true });
        assert.deepEqual(calls, ['send_private_msg'], change);
        assert.ok(result.interrupted && !result.ok, change);
        assert.equal(result.deliveredText, '分享一段文字');
      } finally { await app.close(); }
    }
  });

  await test('已明确放弃的项目停止自动补发，单纯暂停的项目保留原分享选择', async () => {
    for (const abandon of [true, false]) await isolated(async ({ a, b, app, wake, configure, sent, box }) => {
      await wake(a.id, write('a.md', '纸鸢'), send('风来了', 'a.md'));
      await wake(a.id, abandon ? tool('goal_manage', { action: 'abandon', id: a.id }) : pause(a.id), next(b.id));
      configure(false);
      await wake(b.id, '[[REST]]');
      assert.equal(sent.length, Number(!abandon));
      assert.equal(app.taskLedger.getTask(a.id).status, abandon ? 'cancelled' : 'checkpointed');
      assert.equal(box.pickReadyForProactive(Date.now(), { verifyArtifact: app.taskLedger.verify }), null);
    });
  });
}
