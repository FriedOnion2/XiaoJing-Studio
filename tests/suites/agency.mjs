import assert from 'node:assert/strict';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createInterestLoop } from '../../src/interest-loop.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { gateChatMemory } from '../../src/companion-cognition.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createGrowthJournal } from '../../src/growth-journal.mjs';
import { readFileSync, utimesSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as learning from '../../src/learning-tools.mjs';

const request = (name, args = {}) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
async function withWake(activity, run, maxSteps = 10) {
  const dataDir = makeTempDir();
  testConfig(dataDir, { qq: { enabled: false, ownerQQ: '12345' }, explore: { enabled: false },
    autonomous: { enabled: false, maxSteps, pushToOwnerQQ: true, autoBiliOnWake: false,
      quietHoursStart: 0, quietHoursEnd: 0 } });
  const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
  const loop = app.autonomousLoop;
  const sent = [];
  app.qqService.sendOwnerMessage = async (text, opts) => {
    sent.push({ text, image: opts.imagePath, file: opts.artifactPath });
    return { ok: true, deliveredText: text };
  };
  loop.decisions.decide = () => ({ activity, reason: '测试' });
  async function wake(replies, projectId) {
    app.llmEngine.chat = async () => ({ ok: true, text: replies.shift() || '[[PENDING]]' });
    const result = await loop.runWakeOnce({ withLlm: true, projectId });
    const latest = loop.decisions.list().at(-1);
    return { ...result, feedback: latest.outcome, projectPending: latest.projectPending };
  }
  try { await run({ app, dataDir, wake, sent }); }
  finally { await app.close(); }
}

export async function registerAgencyTests(test) {
  await test('本轮写入不等于同意分享，指定附件只交付选中的那一份', async () => {
    for (const choice of ['text', 'note', 'lost', 'replaced']) await withWake('share_with_owner', async ({ app, wake, sent }) => {
      const args = { text: '我发现了一个倒影' };
      if (choice !== 'text') args.artifactPath = choice === 'lost' ? '旧日记.txt' : '水面.txt';
      app.xiaojingDesk.writeFile('旧日记.txt', '没有选择');
      const out = await wake([request('desk_write', { path: '水面.txt', content: '初稿' }),
        request('desk_write', { path: '私下.txt', content: '不想发送' }), request('send_owner_message', args),
        ...(choice === 'replaced' ? [request('desk_write', { path: '水面.txt', content: '重新写的私稿' })] : []), '好了']);
      if (choice === 'lost' || choice === 'replaced') {
        assert.equal(sent.length, 0);
        assert.equal(out.shareSucceeded, false);
        assert.equal(app.outboxDrafts.listDrafts().length, 0);
      } else {
        assert.equal(sent.length, 1);
        assert.equal(sent[0].file, choice === 'note' ? '水面.txt' : undefined);
        assert.equal(out.shareSucceeded, true);
      }
    });
  });

  await test('自主分享选中的文件在延期后仍按原版本核对，不能换成项目里另一份作品', async () =>
    withWake('share_with_owner', async ({ app, wake, sent }) => {
      const hour = (new Date().getUTCHours() + 8) % 24;
      app.configStore.save({ autonomous: { quietHoursStart: hour, quietHoursEnd: (hour + 2) % 24 } });
      const out = await wake([request('desk_write', { path: 'A.txt', content: 'A' }),
        request('send_owner_message', { text: '看看这段', artifactPath: 'A.txt' }), '结束']);
      assert.equal(out.shareSucceeded, false);
      assert.equal(sent.length, 0);
      const [draft] = app.outboxDrafts.listDrafts();
      assert.equal(draft.artifactPath, 'A.txt');
      app.xiaojingDesk.writeFile('B.txt', '不想发送');
      const box = app.outboxDrafts;
      app.configStore.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0 } });
      const options = { verifyArtifact: app.taskLedger.verify, owner: '12345',
        creativeReview: { getBestArtifact: () => ({ artifactPath: 'B.txt', version: 'v2' }) } };
      const pick = () => box.pickReadyForProactive(Date.now(), options);
      assert.equal(pick()?.artifactPath, 'A.txt');
      const file = app.xiaojingDesk.resolveSafePath('A.txt');
      // Simulate a copy tool retaining the recorded mtime even after replacing the bytes.
      app.xiaojingDesk.writeFile('A.txt', 'Z');
      utimesSync(file, new Date(draft.artifactUpdatedAt), new Date(draft.artifactUpdatedAt));
      assert.equal(app.taskLedger.verify('A.txt').size, draft.artifactSize);
      assert.equal(app.taskLedger.verify('A.txt').updatedAt, draft.artifactUpdatedAt);
      assert.equal(pick(), null);
    }));

  await test('中间一次工具不可用不把已送达的分享记为失败，也不替她宣布结项', () =>
    withWake('share_with_owner', async ({ wake, sent }) => {
      const result = await wake([request('missing_tool'), request('send_owner_message', { text: '窗边的风变凉了' }), '[[PENDING]]']);
      assert.equal(sent.length, 1);
      assert.equal(result.shareSucceeded, true);
      assert.equal(result.taskCompleted, false);
      assert.equal(result.feedback, 'completed');
      assert.equal(result.projectPending, true);
    }));

  await test('已有有效结果时，额度耗尽或自己决定暂缓都记为中断，执行报错仍可追踪', async () => {
    for (const end of ['budget', 'pending']) await withWake('explore_interest', async ({ wake }) => {
      const out = await wake([request('missing_tool'), request('desk_write', { path: '云.txt', content: '一朵云' }), '[[PENDING]]']);
      assert.equal(out.budgetExhausted, end === 'budget');
      assert.equal(out.taskCompleted, false);
      assert.equal(out.artifactsCreated, true);
      assert.equal(out.toolUsage.toolFailures, 1);
      assert.equal(out.feedback, 'interrupted');
    }, end === 'budget' ? 2 : 6);
    await withWake('explore_interest', async ({ wake }) => {
      const out = await wake(Array(3).fill(request('missing_tool')));
      assert.equal(out.toolUsage.stopReason, 'tool_error');
      assert.equal(out.feedback, 'failed');
    });
  });

  await test('只更新项目说明时，不能把账上旧作品和不存在的文件记作本轮新作', () =>
    withWake('explore_interest', async ({ app, wake }) => {
      app.xiaojingDesk.writeFile('旧稿.txt', '原来的内容');
      const { id } = app.xiaojingDesk.createProject({ title: '读稿' });
      app.xiaojingDesk.updateProject(id, { artifacts: ['旧稿.txt', '还没有.txt'] });
      const out = await wake([request('project_manage', { action: 'update', id, progressNote: '看了封面' }), '整理好了']);
      assert.deepEqual(out.artifacts, []);
      assert.equal(out.artifactsCreated, false);
    }));

  await test('空作品没有通过实际验收，不记为本轮产出', () =>
    withWake('explore_interest', async ({ wake }) => {
      const out = await wake([request('desk_write', { path: '空稿.txt', content: '' }), '写好了']);
      assert.equal(out.artifactsCreated, false);
      assert.deepEqual(out.artifacts, []);
      assert.equal(out.taskCompleted, false);
    }));

  await test('续做项目中只想聊一句时，不附上以前的私人文件', () =>
    withWake('continue_project', async ({ app, dataDir, wake, sent }) => {
      app.xiaojingDesk.writeFile('旧草稿.txt', '不准备分享');
      const goal = createLifeGoals({ dataDir, taskLedger: app.taskLedger }).createGoal({
        title: '看看天空', checkpoint: { artifacts: ['旧草稿.txt'], nextAction: '看云' } });
      const result = await wake([request('send_owner_message', { text: '今天云的边缘像一道光' }), '看完了'], goal.id);
      assert.equal(result.shareSucceeded, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].file, undefined);
      assert.equal(sent[0].image, undefined);
    }));

  await test('学习工具优先采用明确路径，也支持工作区相邻的工具目录', () => {
    const root = makeTempDir();
    const appRoot = path.join(root, 'studio');
    const lab = path.join(root, 'skill-lab');
    mkdirSync(path.join(lab, 'runtime'), { recursive: true });
    assert.equal(learning.resolveSkillLab(appRoot, ''), lab);
    const explicit = path.join(root, '独立 工具');
    assert.equal(learning.resolveSkillLab(appRoot, explicit), explicit);
  });
  await test('个人空间显示两份偏好、未定结果和真实读数，主人改选不影响小鲸', async () => {
    const node = () => ({ children: [], addEventListener() {}, setAttribute() {},
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      get textContent() { return this.children.map(c => c.textContent).join(' '); },
      set textContent(s) { this.children = [{ textContent: String(s) }]; } });
    const targets = Object.fromEntries(['tab-space', 'reloadSpace', 'btnRefreshOverview', 'creativeProjects',
      'lifeTimeline', 'growthReview'].map(id => [id, node()]));
    const document = { body: { dataset: {} }, createElement: node, getElementById: id => targets[id], addEventListener() {} };
    const project = { projectId: 'a', title: '海', kind: 'illustration', bestVersion: 'v1', manualBest: true,
      ownerChoice: { version: 'v1', reason: '水蓝' }, selfChoice: { version: 'v2', reason: '朦胧' },
      versions: ['v1', 'v2'].map(version => ({ version, strengths: [], flaws: [], verified: true, createdAt: '2026-10-01' })) };
    let sent;
    const window = { addEventListener() {}, XJCommon: { api: async (url, opts) => {
      if (url.endsWith('select-best')) sent = opts.body;
      return { projects: [project], entries: [{ at: '2026-10-01', summary: '校对', toolUsage: {
        used: 8, limit: 48, deskReads: 6, repeatedPages: 2, changedFiles: 1, autoContinued: 3, resumedReads: 1 } }],
        interests: [{ topic: '光影', activeDays: 2, state: 'exploring', latest: { action: 'question', detail: '为什么散射' } }],
        reflections: [{ question: '怎样排版？', judgment: '留白', state: 'reflect', uses: 3, worked: 1, failed: 1, revisions: 2, updated: '2026-10-01' }] };
    } } };
    runInNewContext(readFileSync(new URL('../../ui/companion.js', import.meta.url), 'utf8'),
      { window, document, setTimeout, URLSearchParams });
    await window.XJOcean.refresh('space');
    assert.match(targets.growthReview.textContent, /为什么散射/);
    assert.match(targets.growthReview.textContent, /未定 1/);
    assert.match(targets.lifeTimeline.textContent, /重读 2/);
    assert.match(targets.lifeTimeline.textContent, /自动续页 3（含跨轮 1）/);
    assert.match(targets.creativeProjects.textContent, /朦胧/);
    assert.match(targets.creativeProjects.textContent, /水蓝/);
    const all = n => [n, ...(n.children || []).flatMap(all)];
    const second = all(targets.creativeProjects).filter(n => n.placeholder)[1];
    second.value = '我更喜欢这一版';
    await all(targets.creativeProjects).find(n => n.onclick && !n.disabled && /选为|选这/.test(n.textContent)).onclick();
    assert.equal(sent.version, 'v2');
    assert.equal(sent.reason, second.value);
  });
  await test('成长回顾要求本地授权，按最近判断区分验证结果并隐去原始证据', async () => {
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir);
    createInterestLoop({ configStore }).reflectInterest({ topic: '蓝色', action: 'question', detail: '为什么显得安静？' });
    const j = createGrowthJournal(dataDir);
    const { id } = j({ action: 'ask', question: '如何构图？' });
    const note = { action: 'reflect', id, judgment: '留白', source: '隐私原文', uncertainty: '待查', counterexample: '海报' };
    const { eventId } = j(note);
    j({ action: 'apply', id, basis: eventId, situation: '竖屏', difference: '字号变小',
      outcome: '隐私原文', verdict: 'failed', evidence: '隐私原文' });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const endpoint = url + '/api/life/growth';
      assert.equal((await fetch(endpoint)).status, 401);
      const get = async () => (await fetch(endpoint, { headers: { 'x-xj-token': token } })).json();
      const before = await get();
      assert.equal(before.interests[0].topic, '蓝色');
      assert.equal(before.interests[0].activeDays, 1);
      assert.equal(before.reflections[0].failed, 1);
      assert.doesNotMatch(JSON.stringify(before), /隐私原文/);
      j({ ...note, judgment: '对角构图' });
      const after = await get();
      assert.equal(after.reflections[0].revisions, 1);
      assert.equal(after.reflections[0].failed, 0);
      assert.equal(after.reflections[0].judgment, '对角构图');
    } finally { await app.close(); }
  });
  await test('闲聊不翻偏好旧账，主动追问时可回顾，撤销或禁提的内容不出现', () => {
    const items = [{ id: 'tea', line: '以前喜欢花茶', topic: '花茶' },
      { id: 'night', line: '上次累了去散步', topic: '散步' },
      { id: 'no', line: '散步去过一座桥', topic: '散步', status: 'superseded' }];
    const chat = (queryText, extra = {}) => gateChatMemory({ items, resources: ['旧档案正文'] },
      { interestSelf: '旧兴趣清单', crossDigest: '另一条旧记录' }, { queryText, ...extra });
    const light = chat('今天有点累。');
    assert.doesNotMatch(light.text, /花茶|散步|旧/);
    assert.deepEqual(light.usedIds, []);
    const explicit = chat('上次我累了去散步，记得吗？');
    assert.match(explicit.text, /去散步/);
    assert.doesNotMatch(explicit.text, /花茶|一座桥/);
    assert.doesNotMatch(chat('上次我去散步', { forbiddenTopics: ['散步'] }).text, /散步/);
    assert.match(chat('我之前喜欢喝哪种花茶？').text, /以前喜欢花茶/);
  });

  await test('近期已经说过的经历抑制复述，明确要求重复时恢复', () => {
    const line = '当时挑的是蓝绿色封面';
    const recall = queryText => gateChatMemory({ items: [{ id: 'a', line, topic: '封面' }] }, {},
      { queryText, recentMessages: [{ role: 'assistant', content: '我记得，' + line + '。' }] });
    assert.doesNotMatch(recall('接着聊封面吧').text, /蓝绿色/);
    assert.match(recall('封面选了什么，再说一遍？').text, /蓝绿色/);
    const conflict = gateChatMemory({ items: [{ id: 'a', line: '过去偏好橙色封面', topic: '封面' }] }, {},
      { queryText: '现在不想要橙色封面了' });
    assert.doesNotMatch(conflict.text, /过去偏好橙色/);
  });

  await test('候选兴趣与自选兴趣分开，允许转向、搁置、跨天回访和改变判断', () => {
    let time = '2026-12-29T14:59:00Z';
    const configStore = testConfig(makeTempDir());
    const loop = () => createInterestLoop({ configStore, clock: () => new Date(time) });
    const interests = loop();
    const topic = '水下折射';
    interests.addTopic({ topic });
    assert.doesNotMatch(interests.getInterestSummaryText(), /平时喜欢|直接按这个回答/);
    const note = { topic, action: 'question', detail: '蓝光为什么更明显' };
    interests.reflectInterest(note);
    interests.reflectInterest(note);
    assert.equal(loop().interestHistory(topic).events.length, 1);
    interests.reflectInterest({ topic, action: 'like', detail: '颜色很有层次' });
    time = '2026-12-29T16:10:00Z';
    interests.reflectInterest({ topic, action: 'connect', detail: '和雾气对比', related: '光散射' });
    const first = loop().interestHistory(topic);
    assert.equal(first.activeDays, 2);
    assert.equal(first.events.at(-1).related, '光散射');
    assert.match(loop().getInterestSummaryText(), /喜欢.*水下折射/);
    interests.reflectInterest({ topic, action: 'pause', detail: '过段时间再看' });
    assert.doesNotMatch(loop().getInterestSummaryText(), /水下折射/);
    assert.equal(loop().interestHistory(topic).state, 'paused');
    interests.reflectInterest({ topic, action: 'revisit', detail: '换一种角度' });
    assert.equal(loop().interestHistory(topic).state, 'exploring');
    assert.doesNotMatch(loop().getInterestSummaryText(), /喜欢.*水下折射/);
    assert.equal(loop().interestHistory(topic).events.length, 5);
  });

  await test('兴趣决定只能由自主活动写入，聊天和群聊不可代填', async () => {
    const configStore = testConfig(makeTempDir());
    const interestLoop = createInterestLoop({ configStore });
    const box = createAgentToolbox({ configStore, interestLoop });
    const tool = '[[TOOL:{"name":"interest_note","args":{"topic":"反射","action":"like","detail":"我喜欢镜面"}}]]';
    const call = async scope => (await box.runToolLoop({ scope, llmChat: ({messages}) => messages.length ? '结束' : tool })).results[0];
    assert.ok(!(await call('direct')).ok);
    assert.ok(!(await call('qq_group')).ok);
    assert.ok((await call('autonomous')).ok);
    assert.equal(interestLoop.interestHistory('反射').events.length, 1);
  });
}
