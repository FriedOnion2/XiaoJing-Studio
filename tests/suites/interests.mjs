import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import { createInterestLoop, scoreAndFilterCandidates } from '../../src/interest-loop.mjs';
import { createExploreCache } from '../../src/explore-cache.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { createTraceHub } from '../../src/trace.mjs';

function setup(options = {}) {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, { explore: { enabled: true, rssFeeds: [] },
    autonomous: { enabled: false, useLlmOnWake: true, autoBiliOnWake: true, pushToOwnerQQ: false,
      pushBiliToBiliDm: false, quietHoursStart: 0, quietHoursEnd: 0 } });
  const calls = [], saved = [];
  const article = { title: '铅笔线条的轻重', url: 'https://example.org/drawing', text: '线条的轻重和笔尖的形状有关。'.repeat(30), links: [] };
  const webExplorer = {
    search: async ({ query }) => { calls.push(query); return { results: [article] }; },
    readPage: async () => article, ...options.webExplorer,
  };
  const loop = createInterestLoop({ configStore, clock: () => new Date('2026-04-01T04:00Z'),
    memoryEngine: { addMemory: m => saved.push(m) }, exploreCache: createExploreCache(dataDir),
    ...options, webExplorer });
  const seed = topics => fs.writeFileSync(path.join(dataDir, 'interest-graph.json'), JSON.stringify({
    topics: topics.map((t, i) => ({ id: 'topic-' + i, topic: t, sourceHint: 'web', priority: 100 - i, status: 'queued' })),
  }));
  const pause = topic => loop.reflectInterest({ topic, action: 'pause', detail: '先做别的' });
  return { loop, seed, pause, calls, saved, dataDir, configStore, article };
}

const invoke = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
async function toolRun(box, rows, options = {}) {
  let turn = 0;
  const prompts = [];
  const reply = await box.runToolLoop({ scope: 'autonomous', maxSteps: rows.length + 1, ...options,
    llmChat: ({ messages, system }) => {
      prompts.push({ messages, system });
      const row = rows[turn++];
      return row ? invoke(...row) : '结束';
    } });
  return { ...reply, prompts };
}

export async function registerInterestTests(test) {
  await test('跨实例同长改写、文件删除和权限变更后不能沿用上次的兴趣提示', () => {
    const { loop, dataDir, configStore } = setup();
    const other = createInterestLoop({ configStore });
    const p = path.join(dataDir, 'interest-history.json');
    other.reflectInterest({ topic: '夜灯', action: 'question', detail: '如何用暖光' });
    assert.equal(loop.recentInterests()[0].latest.detail, '如何用暖光');
    const prior = fs.statSync(p);
    const updated = fs.readFileSync(p, 'utf8').replace('暖光', '冷光');
    fs.writeFileSync(p, updated);
    fs.utimesSync(p, prior.atime, prior.mtime);
    assert.equal(loop.recentInterests()[0].latest.detail, '如何用冷光');
    const visible = loop.interestPage({ topic: '夜灯' });
    visible.events[0].detail = '不应回写';
    assert.equal(loop.interestPage({ topic: '夜灯' }).events[0].detail, '如何用冷光');
    assert.equal(loop.interestPage({ topic: '夜灯' }, { doNotMention: ['冷光'] }), null);
    other.reflectInterest({ topic: '夜灯', action: 'pause', detail: '到这里' });
    assert.equal(loop.canExploreAutomatically('夜灯'), false);
    fs.unlinkSync(p);
    assert.deepEqual(loop.recentInterests(), []);
    assert.equal(loop.interestHint({ query: '夜灯' }), null);
  });

  await test('旧题搁置后不通过另一条联系反复提示，禁提的改变不让更早判断复活', async () => {
    const { loop, pause, configStore } = setup();
    const note = { topic: '图画书', action: 'question', detail: '要不要考虑红色封面' };
    loop.reflectInterest(note);
    loop.reflectInterest({ ...note, action: 'connect', related: '色彩练习', detail: '换一种渐变' });
    pause('色彩练习');
    assert.equal(loop.interestHint({ query: '色彩练习' }), null);
    loop.reflectInterest({ ...note, action: 'change', detail: '现在要先问家人的意见' });
    configStore.save({ memory: { forbiddenTopics: ['家人的意见'] } });
    assert.equal(loop.interestHint({ query: '图画书' }), null);
    configStore.save({ memory: { forbiddenTopics: [] } });
    const hint = loop.interestHint({ query: '图画书' });
    assert.match(hint.text, /家人的意见/);
    hint.delivered();
    assert.equal(loop.interestHint({ query: '图画书' }), null);
    assert.equal(loop.interestHistory('图画书').events.length, 3);
  });

  await test('兴趣档案异常时普通聊天仍可进行，自动查询停止，不覆盖原有文件', async () => {
    const { loop, seed, dataDir, calls } = setup();
    seed(['公开候选']);
    const file = path.join(dataDir, 'interest-history.json');
    fs.writeFileSync(file, 'broken');
    assert.equal(loop.getInterestSummaryText(), '');
    await assert.rejects(loop.runCuriosityCycle());
    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
  });

  await test('停用联网不抹掉原有兴趣，恢复时仍搁置，误发的伪标记和敏感文字不保存', () => {
    const { loop, configStore } = setup();
    loop.reflectInterest({ topic: '手工', action: 'like', detail: '做手工让我专注' });
    configStore.save({ explore: { enabled: false } });
    assert.match(loop.getInterestSummaryText(), /喜欢 手工/);
    assert.throws(() => loop.reflectInterest({ topic: '文字', action: 'like', detail: '本地 C:\\Users\\tester\\private.txt' }), /隐私|禁提/);
    assert.throws(() => loop.reflectInterest({ topic: '文字', action: 'like', detail: '［［TOOL:' }), /隐私|禁提/);
  });

  await test('真实唤醒路径只给可选的相关提示；手动与定时分开，读过、搁置、关闭和休息都不催促', async () => {
    const { loop, dataDir, configStore } = setup();
    configStore.save({ explore: { enabled: false }, autonomous: { autoReflectDaily: false, autoBiliOnWake: false } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    const note = { action: 'question', topic: '铅笔', detail: '角度怎么改变灰度' };
    const prompts = [];
    let sequence = [];
    app.autonomousLoop.decisions.decide = () => ({ activity: 'explore_interest', reason: '可自由选择' });
    app.llmEngine.chat = async ({ messages }) => {
      prompts.push(messages.map(m => m.content).join('\n'));
      return { ok: true, text: sequence.shift() || '结束' };
    };
    const wake = (replies, timer = true) => {
      sequence = replies;
      prompts.length = 0;
      return app.autonomousLoop.runWakeOnce({ withLlm: true, fromTimer: timer });
    };
    try {
      loop.addTopic({ topic: '排队没看过' });
      await wake([invoke('interest_note', { ...note, origin: 'manual' }), '结束']);
      assert.equal(loop.interestHistory(note.topic).events[0].origin, 'timer');
      assert.equal(loop.interestPage({ topic: note.topic }).timerDays, 1);
      const rest = await wake(['[[REST]]']);
      assert.match(prompts[0], /角度怎么改变灰度/);
      assert.doesNotMatch(prompts[0], /排队没看过/);
      assert.equal(rest.mode, 'idle_rest_skip');
      assert.equal(rest.toolUsage.interests.hints, 1);
      assert.equal(loop.interestHistory(note.topic).events.length, 1);
      await wake([invoke('interest_note', { ...note, action: 'pause', detail: '先做别的', origin: 'timer' }), '结束'], false);
      assert.equal(loop.interestHistory(note.topic).events.at(-1).origin, 'manual');
      assert.doesNotMatch(prompts.at(-1), /角度怎么改变灰度/);
      await wake(['[[REST]]']);
      assert.doesNotMatch(prompts[0], /角度怎么改变灰度/);
      loop.reflectInterest({ ...note, action: 'revisit', detail: '又想看看' });
      configStore.save({ autonomous: { growthRecall: false } });
      await wake(['[[REST]]']);
      assert.doesNotMatch(prompts[0], /角度怎么改变灰度|又想看看/);
      const journal = fs.readFileSync(path.join(dataDir, 'life-journal.jsonl'), 'utf8');
      assert.match(journal, /"interests":/);
      assert.doesNotMatch(journal, /角度怎么改变灰度|先做别的|又想看看/);
    } finally { await app.close(); }
  });

  await test('提示仅来自当前话题和明确联系，不泄漏无关问题、禁提内容、已搁置话题或错误历史', async () => {
    const { loop, configStore, dataDir } = setup();
    const note = { topic: '折纸', action: 'question', detail: '怎样把纸压得更薄' };
    loop.reflectInterest(note);
    loop.reflectInterest({ ...note, action: 'connect', related: '透光', detail: '纸灯的光会更柔和吗' });
    loop.reflectInterest({ topic: '新书', action: 'question', detail: '这是谁写的' });
    const box = createAgentToolbox({ configStore, interestLoop: loop });
    async function ask(title, extra = {}) {
      const out = await toolRun(box, [], { creativeTitle: title, ...extra });
      return JSON.stringify(out.prompts);
    }
    assert.match(await ask('折纸教程'), /怎样把纸压得更薄/);
    assert.match(await ask('透光效果'), /纸灯的光会更柔和吗/);
    assert.doesNotMatch(await ask('折纸教程'), /这是谁写的/);
    assert.doesNotMatch(await ask('植物画'), /压得更薄|透光|这是谁写的/);
    assert.doesNotMatch(await ask('折纸教程', { memoryGateContext: { forbiddenTopics: ['折纸'] } }), /压得更薄/);
    assert.doesNotMatch(await ask('折纸教程', { scope: 'direct' }), /压得更薄/);
    const p = path.join(dataDir, 'interest-history.json');
    fs.writeFileSync(p, 'broken');
    assert.doesNotMatch(await ask('折纸教程'), /压得更薄/);
    assert.equal(fs.readFileSync(p, 'utf8'), 'broken');
  });

  await test('成长回顾按页展开并保护原文，未授权者、禁提内容均不可见', async () => {
    const { loop, dataDir, configStore } = setup();
    for (let i = 0; i < 8; i++) {
      loop.reflectInterest({ action: 'question', topic: '主题' + i, detail: '以前的问题' + i });
      for (let j = 0; j < 6; j++) loop.reflectInterest({ action: 'change', topic: '主题' + i, detail: '后来想法' + j });
    }
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const base = url + '/api/life/interests';
      assert.equal((await fetch(base)).status, 401);
      const request = async (topic = '', offset = 0) => (await fetch(base + '?' + new URLSearchParams({ topic, offset }),
        { headers: { 'x-xj-token': token } })).json();
      const first = await request();
      assert.equal(first.items.length, 5);
      assert.equal(first.next, 5);
      assert.equal((await request('', first.next)).items.length, 3);
      const events = await request('主题1');
      assert.equal(events.events.length, 5);
      assert.equal(events.events[0].detail, '后来想法5');
      assert.equal((await request('主题1', events.next)).events.at(-1).detail, '以前的问题1');
      configStore.save({ memory: { doNotMention: ['主题1'] } });
      assert.doesNotMatch(JSON.stringify(await request('主题1')), /主题1|以前的问题/);
    } finally { await app.close(); }
  });

  await test('兴趣关联只接受本轮实际产物且引用指定版本，覆盖、删除和再创作分开', async () => {
    const dataDir = makeTempDir(), configStore = testConfig(dataDir);
    const desk = createXiaojingDesk({ dataDir });
    const loop = createInterestLoop({ configStore, desk });
    const box = createAgentToolbox({ configStore, interestLoop: loop, desk });
    const rel = 'sketch.txt';
    desk.writeFile(rel, '以前的草图');
    const note = ['interest_note', { topic: '纸上光影', action: 'create', detail: '留了一幅速写', artifactPath: rel, origin: 'timer' }];
    const fake = await toolRun(box, [note]);
    assert.ok(!fake.results[0].ok);
    assert.equal(loop.interestHistory('纸上光影'), null);
    const first = await toolRun(box, [['desk_write', { path: rel, content: '阳光下的纸' }], note]);
    assert.ok(first.results[1].ok);
    const events = () => loop.interestPage({ topic: '纸上光影' }).events;
    assert.equal(events()[0].artifact.path, rel);
    assert.equal(events()[0].artifact.status, 'unchanged');
    assert.notEqual(events()[0].origin, 'timer');
    assert.doesNotMatch(JSON.stringify(events()), /digest|阳光下的纸/);
    desk.writeFile(rel, '相同路径新内容');
    assert.equal(events()[0].artifact.status, 'changed');
    await toolRun(box, [['desk_write', { path: rel, content: '又画了一次' }], note]);
    assert.deepEqual(events().map(e => e.artifact.status), ['unchanged', 'changed']);
    assert.equal((await toolRun(box, [note])).results[0].ok, false);
    fs.unlinkSync(desk.resolveArtifactPath(rel));
    assert.deepEqual(events().map(e => e.artifact.status), ['unavailable', 'unavailable']);
    assert.equal(loop.interestHistory('纸上光影').state, 'exploring');
    assert.throws(() => loop.reflectInterest({ ...note[1], artifactPath: '../bad.txt' }), /作品/);
  });

  await test('自主工具按需列出兴趣和旧问题，允许反悔；中途关掉写入权限后立即生效', async () => {
    const { loop, configStore } = setup();
    const box = createAgentToolbox({ configStore, interestLoop: loop });
    const note = { action: 'question', topic: '纸张的纹理', detail: '不同方向为何手感不同' };
    loop.reflectInterest(note);
    const read = ['interest_note', { action: 'history' }];
    const call = await toolRun(box, [read, ['interest_note', { action: 'history', topic: note.topic }]]);
    assert.ok(call.results[0].result?.items.some(x => x.topic === note.topic));
    assert.ok(call.results[1].result?.events.some(e => e.detail === note.detail));
    assert.equal(call.toolUsage.interests.reads, 2);
    assert.equal(loop.interestHistory(note.topic).events.length, 1);
    for (const opts of [{ scope: 'direct' }, { scope: 'qq_group' }, { scope: 'autonomous', isGroup: true }]) {
      const result = await toolRun(box, [read], opts);
      assert.equal(result.results[0].ok, false);
      assert.doesNotMatch(JSON.stringify(result), /不同方向为何/);
    }
    const blocked = await box.runToolLoop({ scope: 'autonomous', llmChat: ({ messages }) => {
      if (messages.length) return '结束';
      configStore.save({ autonomous: { deskCreationAutoApproved: false } });
      return invoke('interest_note', { ...note, action: 'like' });
    } });
    assert.equal(blocked.results[0].ok, false);
    assert.equal(loop.interestHistory(note.topic).state, 'exploring');
    assert.doesNotMatch(JSON.stringify((await toolRun(box, [read])).prompts), /纸张的纹理/);
  });

  await test('同日重传去重，搁置需明确重访，跨日本地记录和观点变化不被新条目挤掉', () => {
    let time = new Date('2026-03-01T15:57:00Z');
    const { loop, dataDir, configStore } = setup({ clock: () => time });
    const note = (action, detail, extra) => loop.reflectInterest({ topic: '折纸', action, detail, ...extra });
    note('question', '纸面如何弯曲');
    note('like', '喜欢折痕');
    assert.equal(note('question', '纸面如何弯曲').duplicate, true);
    assert.equal(note('change', '这次反而想试试平滑的线').state, 'exploring');
    note('pause', '暂时搁置');
    note('connect', '能联想到纸的质感', { related: '纹理' });
    assert.equal(loop.interestHistory('折纸').state, 'paused');
    assert.throws(() => note('like', '尝试绕过搁置'), /重访/);
    time = new Date('2026-03-01T16:01:00Z');
    note('revisit', '想起了一个问题');
    note('question', '纸面如何弯曲');
    for (let i = 0; i < 57; i++) note('question', '第' + i + '个问题');
    const before = loop.interestHistory('折纸');
    assert.equal(before.events.length, 64);
    assert.equal(before.activeDays, 2);
    assert.equal(before.events[0].detail, '纸面如何弯曲');
    assert.equal(note('pause', '暂时搁置').state, 'paused');
    const file = path.join(dataDir, 'interest-history.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    const others = Array.from({ length: 202 }, (_, i) => ({ topic: '主题' + i, state: 'exploring',
      events: [{ at: time.toISOString(), action: 'question', detail: '为什么呢', related: '' }] }));
    fs.writeFileSync(file, JSON.stringify([...others, ...old]));
    const again = createInterestLoop({ configStore, clock: () => time });
    again.reflectInterest({ topic: '新主题', action: 'question', detail: '保留之前的选择' });
    assert.equal(again.interestHistory('折纸').state, 'paused');
    assert.equal(again.canExploreAutomatically('折纸'), false);
    assert.equal(again.interestHistory('折纸').events.length, 65);
    assert.ok(!again.recentInterests().some(x => x.topic === '折纸'));
  });

  await test('旧记录同主题不同写法合并展示，禁止修改原文，找回相关问题也不暗示对方喜欢', () => {
    const { loop, configStore, dataDir } = setup();
    const file = path.join(dataDir, 'interest-history.json');
    const raw = JSON.stringify([
      { topic: 'Ｐaper  Art', state: 'exploring', events: [
        { at: '2026-03-01T16:02Z', action: 'connect', detail: '光怎么穿过纸张', related: '透光' }] },
      { topic: '纸灯', state: 'exploring', events: [
        { at: '2026-03-01T16:00Z', action: 'connect', detail: '同样有折痕', related: 'paper art' }] },
      { topic: 'Paper Art', state: 'exploring', events: [
        { at: '2026-03-01T15:59Z', action: 'question', detail: '薄纸为什么透明' }] },
    ]);
    fs.writeFileSync(file, raw);
    const index = loop.interestPage({ limit: 1 });
    assert.equal(index.items.length, 1);
    assert.equal(index.next, 1);
    assert.equal(loop.interestPage({ offset: index.next }).items.length, 1);
    const p = loop.interestPage({ topic: 'paper Art', limit: 1 });
    assert.equal(p.activeDays, 2);
    assert.equal(p.events[0].action, 'connect');
    assert.equal(p.events[0].origin, 'unknown');
    assert.deepEqual(p.links.sort(), ['纸灯', '透光'].sort());
    assert.equal(p.next, 1);
    const prior = loop.interestPage({ topic: 'paper Art', offset: 1 });
    assert.equal(prior.events[0].action, 'question');
    assert.equal(prior.next, null);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    loop.reflectInterest({ topic: 'Paper Art', action: 'change', detail: '更喜欢粗纸的声音' });
    assert.equal(loop.interestHistory('paper art').events.length, 3);
    configStore.save({ memory: { forbiddenTopics: ['透光', '纸灯'] } });
    assert.doesNotMatch(JSON.stringify(loop.interestPage({ topic: 'paper art' })), /透光|纸灯/);
    assert.equal(loop.interestHistory('纸灯'), null);
    assert.throws(() => loop.reflectInterest({ topic: '透光', action: 'question', detail: '测试' }), /隐私|禁提/);
    assert.throws(() => loop.reflectInterest({ topic: '纸', action: 'connect', related: '纸灯', detail: '测试' }), /隐私|禁提/);
    assert.throws(() => loop.reflectInterest({ topic: '纸', action: 'like', detail: '[[TOOL:xxx]]' }), /隐私|禁提/);
  });

  await test('私域复盘产生的建议只留在本地，不进入检索、候选摘要和再补充', async () => {
    const { loop, configStore, dataDir, calls, pause } = setup();
    pause('水彩');
    const traceHub = createTraceHub({ dataDir });
    const evo = createSelfEvolutionEngine({
      appRoot: dataDir, dataDir, configStore, traceHub, personaEngine: createPersonaEngine(configStore),
      interestLoop: loop,
      llmEngine: { chat: async () => ({ text: JSON.stringify({
        summary: '这是一条复盘', interestAddTopics: ['家中藏书目录', '水彩'],
      }) }) },
    });
    await evo.runCognitiveReflection({ useLlm: true });
    assert.equal(loop.loadGraph().topics.find(x => x.topic === '家中藏书目录')?.localOnly, true);
    assert.doesNotMatch(loop.getInterestSummaryText(), /家中藏书目录|水彩/);
    assert.equal((await loop.runCuriosityCycle({ autoReplenish: false })).skipped, true);
    assert.deepEqual(calls, []);
    assert.equal((await loop.runCuriosityCycle({ topic: '家中藏书目录' })).ok, true);
  });

  await test('自主规划不把已搁置和禁提关键词送出，开放搜索结果也要过滤，明确手动查询仍可用', async () => {
    const { loop, configStore, pause } = setup();
    configStore.save({ memory: { forbiddenTopics: ['家中藏书'] } });
    const calls = [];
    const webExplorer = { search: async ({ query }) => {
      calls.push(query);
      return { results: [{ title: '水彩工作室' }, { title: '新画具' }, { title: '家中藏书' }] };
    } };
    const biliExplorer = {
      fetchPopular: async () => ({ count: 2, items: [{ title: '水彩工作室' }, { title: '图画书' }] }),
      searchVideos: async ({ keyword }) => { calls.push(keyword); return { items: [] }; },
    };
    const box = createAgentToolbox({ configStore, interestLoop: loop, webExplorer, biliExplorer });
    const call = async (name, args, scope = 'autonomous') => {
      const tool = '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
      return (await box.runToolLoop({ scope, llmChat: ({ messages }) => messages.length ? '结束' : tool })).results[0];
    };
    pause('水彩');
    assert.equal((await call('web_search', { query: '水彩 颜料' })).ok, false);
    assert.equal((await call('bili_explore', { keyword: '家中藏书' })).ok, false);
    assert.deepEqual(calls, []);
    const { result } = await call('bili_explore', {});
    assert.deepEqual(result.items.map(x => x.title), ['图画书']);
    assert.equal(result.count, 1);
    const web = await call('web_search', { query: '画具' });
    assert.deepEqual(web.result.results.map(x => x.title), ['新画具']);
    assert.equal((await call('web_search', { query: '水彩' }, 'direct')).ok, true);
    assert.deepEqual(calls, ['画具', '水彩']);
    assert.equal(loop.interestHistory('水彩').state, 'paused');
  });

  await test('来源来自实际网址和最终渠道，重试网页不能沿用原本学术来源的可信度', async () => {
    const options = { allowlist: ['arxiv.org'], denylist: ['example.org/banned/'] };
    const ranked = scoreAndFilterCandidates([
      { url: 'https://www.example.net/?q=arxiv.org' },
      { url: 'https://arxiv.org.example.net/test' },
      { url: 'https://export.arxiv.org/abs/1' },
      { url: 'https://www.example.org/banned/1' },
    ], options);
    assert.deepEqual(ranked.map(x => x.trusted), [true, false, false]);
    let read = 0;
    const { loop } = setup({
      authorityExplorer: { query: async () => ({ items: [] }) },
      webExplorer: { readPage: async () => { read++; return { text: '来自公开网页的一段说明。'.repeat(30) }; } },
    });
    const result = await loop.runCuriosityCycle({ topic: '纸张', sourceHint: 'arxiv' });
    assert.equal(read, 1);
    assert.equal(result.confidence, 0.7);
  });

  await test('损坏的图谱不能被静默重置成空数据', async () => {
    const { loop, dataDir } = setup();
    const file = path.join(dataDir, 'interest-graph.json');
    fs.writeFileSync(file, '{"topics":[');
    assert.throws(() => loop.loadGraph(), /图谱/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"topics":[');
  });

  await test('新环境没有替她安排好的兴趣，自动探索遵守关闭、禁提、搁置和冷却', async () => {
    const { loop, seed, configStore, dataDir, calls } = setup();
    assert.deepEqual(loop.loadGraph().topics, []);
    configStore.save({ memory: { forbiddenTopics: ['花粉'], doNotMention: ['住院'] } });
    seed(['花粉的传播', '住进医院', 'Bearer testprivate0000', '彩色铅笔']);
    assert.doesNotMatch(loop.getInterestSummaryText(), /花粉|医院|private/);
    assert.equal((await loop.runCuriosityCycle()).topic, '彩色铅笔');
    const graph = loop.loadGraph();
    graph.topics.push({ id: 'cool', topic: '植物学', status: 'queued', cooldownUntil: '2026-04-01T05:30Z' });
    fs.writeFileSync(path.join(dataDir, 'interest-graph.json'), JSON.stringify(graph));
    assert.equal((await loop.runCuriosityCycle({ topic: '植物学', automatic: true })).skipped, true);
    configStore.save({ explore: { enabled: false } });
    assert.equal((await loop.runCuriosityCycle({ topic: '明暗' })).skipped, true);
    assert.deepEqual(calls, ['彩色铅笔']);
  });

  await test('唤醒不直接外搜私下的交代，也不因标题开头相同就把承诺销账', async () => {
    const { loop, configStore, dataDir, calls, seed } = setup();
    seed(['图书馆新书目录']);
    const closed = [];
    const auto = createAutonomousLoop({ configStore, traceHub: createTraceHub({ dataDir }),
      clock: () => new Date('2026-04-01T04:00:00Z'), interestLoop: loop, personaEngine: createPersonaEngine(configStore),
      personaAutonomy: { decideAutonomousFocus: () => ({ browseMode: 'question_deep_dive' }) },
      memoryEngine: createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } }),
      memoryLifecycle: { listOpenLoops: () => [{ id: 'p', text: '老爹待办/交代：图书馆新书目录取书凭据私有' }],
        resolveOpenLoop: id => { closed.push(id); }, status: () => ({ stagingCount: 0 }) },
    });
    await auto.runWakeOnce({ withBili: false, withLlm: false, withBrowse: true });
    assert.deepEqual(calls, ['图书馆新书目录']);
    assert.deepEqual(closed, []);
  });

  await test('明确选择空白后不改逛 B 站，关掉探索也不走强制浏览路径', async () => {
    const { loop, configStore, dataDir, seed } = setup({ llmEngine: { chat: async () => ({ text: '[]' }) } });
    seed([]);
    let popular = 0;
    const auto = createAutonomousLoop({ configStore, traceHub: createTraceHub({ dataDir }),
      clock: () => new Date('2026-04-01T04:00:00Z'), interestLoop: loop, personaEngine: createPersonaEngine(configStore),
      memoryEngine: createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } }),
      llmEngine: { chat: async () => ({ text: '今天想休息。' }) },
      biliExplorer: { fetchPopular: async () => { popular++; return { items: [] }; } },
    });
    await auto.runWakeOnce({ withLlm: true, withBrowse: true });
    assert.equal(popular, 0);
    configStore.save({ explore: { enabled: false } });
    await auto.runWakeOnce({ withBili: true, withLlm: true, withBrowse: true });
    assert.equal(popular, 0);
  });

  await test('自动检索使用规范主题并尊重搁置，主动指定的一次查询不改变选择', async () => {
    const { loop, seed, pause, calls } = setup();
    seed(['Ｗater   Color', '铅笔明暗']);
    pause('Water Color');
    assert.equal(loop.interestHistory('water  COLOR')?.state, 'paused');
    assert.doesNotMatch(loop.getInterestSummaryText(), /Color/);
    const first = await loop.runCuriosityCycle();
    assert.equal(first.topic, '铅笔明暗');
    assert.deepEqual(calls, ['铅笔明暗']);
    const result = await loop.runCuriosityCycle({ topic: 'Water Color', automatic: true });
    assert.equal(result.skipped, true);
    assert.deepEqual(calls, ['铅笔明暗']);
    assert.equal((await loop.runCuriosityCycle({ topic: 'Water Color' })).ok, true);
    assert.equal(loop.interestHistory('Water Color').state, 'paused');
    assert.equal(loop.recentInterests().length, 1);
    loop.reflectInterest({ action: 'revisit', topic: 'water color', detail: '想换个角度' });
    assert.equal(loop.recentInterests().length, 1);
    assert.equal(loop.interestHistory('Water Color').state, 'exploring');
    assert.equal((await loop.runCuriosityCycle()).topic, 'Ｗater   Color');
  });

  await test('同时从队列和点题检索同一主题不重复，途中搁置后不写手记或共享记忆', async () => {
    const start = Promise.withResolvers(), finish = Promise.withResolvers();
    const { loop, seed, pause, saved, article } = setup({ webExplorer: {
      readPage: async () => { start.resolve(); return finish.promise; },
    } });
    seed(['平涂']);
    const running = loop.runCuriosityCycle();
    await start.promise;
    const second = loop.runCuriosityCycle({ topic: '平涂' }).then(() => '重复执行', e => e.message);
    pause('平涂');
    finish.resolve(article);
    const [status, answer] = await Promise.all([running, second]);
    assert.match(answer, /正在探索/);
    assert.equal(status.skipped, true);
    assert.deepEqual(saved, []);
    assert.equal(fs.existsSync(loop.cardsFile), false);
    assert.equal(loop.loadGraph().topics[0].status, 'queued');
  });

  await test('明确返回空数组时可以不探索，补充主题不读取私人聊天或把未看的候选当成经历', async () => {
    const asked = [];
    let rss = 0;
    const { loop, configStore, seed, calls } = setup({
      llmEngine: { chat: async opts => { asked.push(opts); return { text: '[]' }; } },
      memoryEngine: { listItems: () => [{ payload: { title: '私人对话片段' } }] },
      webExplorer: { readRss: async () => { rss++; return { items: [] }; } },
    });
    configStore.save({ explore: { rssFeeds: [{ url: 'https://example.org/feed' }] } });
    seed(['尚未看过']);
    const added = await loop.replenishCuriosityQueue({ useLlm: true });
    assert.deepEqual(added, []);
    assert.doesNotMatch(JSON.stringify(asked), /私人对话片段|尚未看过|挑 3～4/);
    assert.match(JSON.stringify(asked), /\[\]/);
    seed([]);
    const choice = await loop.runCuriosityCycle({ useLlm: true });
    assert.equal(choice.skipped, true);
    assert.equal(choice.reason, 'no_choice');
    assert.equal(rss, 0);
    assert.equal(calls.length, 0);
  });

  await test('等待补充时发生的搁置也生效，补充和冷却重排不主动复活暂停项', async () => {
    const start = Promise.withResolvers(), finish = Promise.withResolvers();
    const { loop, seed, pause, dataDir, calls } = setup({
      llmEngine: { chat: async ({ system, messages }) => {
        if (system.includes('知识卡片')) {
          assert.doesNotMatch(messages[0].content, /原文缓存|纸艺/);
          return { text: '铅笔的线条' };
        }
        start.resolve();
        return finish.promise;
      } },
    });
    seed([]);
    const running = loop.runCuriosityCycle({ useLlm: true });
    await start.promise;
    pause('纸艺');
    finish.resolve({ text: '[{"topic":"纸艺"},{"topic":"铅笔"}]' });
    const result = await running;
    assert.equal(result.topic, '铅笔');
    assert.equal(result.cardText, '铅笔的线条');
    assert.deepEqual(calls, ['铅笔']);
    assert.ok(!loop.loadGraph().topics.some(t => t.topic === '纸艺'));
    fs.writeFileSync(path.join(dataDir, 'interest-graph.json'), JSON.stringify({ topics: [
      { id: 'a', topic: '纸艺', status: 'done', lastExploredAt: '2026-01-01T00:00:00Z' },
      { id: 'b', topic: '铅笔', status: 'done', lastExploredAt: '2026-02-01T00:00:00Z' },
    ] }));
    assert.equal((await loop.replenishCuriosityQueue())[0]?.topic, '铅笔');
  });

  await test('B 站自动挑选遵守搁置与冷却，不打开同主题的热门视频', async () => {
    const { loop: interestLoop, seed, pause, configStore, dataDir } = setup();
    seed(['散射光']);
    pause('散射光');
    const searched = [], details = [];
    const auto = createAutonomousLoop({ configStore, traceHub: createTraceHub({ dataDir }),
      clock: () => new Date('2026-04-01T04:00:00Z'), interestLoop, personaEngine: createPersonaEngine(configStore),
      memoryEngine: createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } }),
      llmEngine: { chat: async () => ({ text: '无须打扰' }) },
      biliExplorer: {
        fetchPopular: async () => ({ items: [{ bvid: 'BV1TestVideo1', title: '散射光的画法' },
          { bvid: 'BV1TestVideo2', title: '纸张纹路' }] }),
        searchVideos: async ({ keyword }) => { searched.push(keyword); return { items: [] }; },
        fetchVideoDetail: async id => { details.push(id); return { video: { bvid: id, title: '纸张纹路' } }; },
      },
    });
    await auto.runWakeOnce({ withBili: true, withLlm: true, withBrowse: false });
    assert.deepEqual(searched, []);
    assert.deepEqual(details, ['BV1TestVideo2']);
  });

  await test('写完到关联兴趣之间，同长改写且还原修改时间的文件仍需重新核对', async () => {
    const dataDir = makeTempDir(), configStore = testConfig(dataDir);
    const desk = createXiaojingDesk({ dataDir });
    const loop = createInterestLoop({ configStore, desk });
    const box = createAgentToolbox({ configStore, interestLoop: loop, desk });
    const rel = 'later.txt';
    const write = desk.writeFile;
    desk.writeFile = (...args) => {
      const result = write(...args);
      fs.utimesSync(desk.resolveArtifactPath(rel), 1700000000, 1700000000);
      return result;
    };
    const row = await toolRun(box, [['desk_write', { path: rel, content: '原稿' }],
      ['interest_note', { topic: '信纸', action: 'create', detail: '试了竖排', artifactPath: rel }]], {
      onToolResult(item) {
        if (item.name !== 'desk_write') return;
        const file = desk.resolveArtifactPath(rel);
        const saved = fs.statSync(file);
        fs.writeFileSync(file, '改稿');
        fs.utimesSync(file, saved.atime, saved.mtime);
        assert.equal(saved.mtime.toISOString(), fs.statSync(file).mtime.toISOString());
      },
    });
    assert.equal(row.results[1].ok, false);
    assert.equal(loop.interestHistory('信纸'), null);
  });

  await test('大型作品仅在明确关联时计算完整指纹，核验信息不进工具输出', async () => {
    const dataDir = makeTempDir(), configStore = testConfig(dataDir);
    const desk = createXiaojingDesk({ dataDir });
    const loop = createInterestLoop({ configStore, desk });
    const box = createAgentToolbox({ configStore, interestLoop: loop, desk });
    const write = desk.writeFile;
    const rel = 'large.txt';
    desk.writeFile = (...args) => {
      const result = write(...args);
      fs.truncateSync(desk.resolveArtifactPath(rel), 16 * 1024 * 1024 + 1);
      return result;
    };
    const { verifyArtifact } = await import('../../src/creative-studio.mjs');
    const row = await toolRun(box, [['desk_write', { path: rel, content: '草稿' }],
      ['interest_note', { topic: '书签排版', action: 'create', detail: '留了初稿', artifactPath: rel }]]);
    const saved = verifyArtifact(desk, rel, { capture: true });
    assert.ok(saved.fileStamp && !saved.digest);
    assert.ok(row.results[1].ok);
    assert.doesNotMatch(JSON.stringify(row.prompts), /fileStamp|"digest"/);
    assert.equal(loop.interestPage({ topic: '书签排版' }).events[0].artifact.status, 'unchanged');
  });
}
