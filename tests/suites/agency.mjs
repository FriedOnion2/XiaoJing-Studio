import assert from 'node:assert/strict';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createInterestLoop } from '../../src/interest-loop.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { gateChatMemory } from '../../src/companion-cognition.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createGrowthJournal } from '../../src/growth-journal.mjs';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as learning from '../../src/learning-tools.mjs';

export async function registerAgencyTests(test) {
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
