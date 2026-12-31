import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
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

export async function registerInterestTests(test) {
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
      llmEngine: { chat: async () => { start.resolve(); return finish.promise; } },
    });
    seed([]);
    const running = loop.runCuriosityCycle({ useLlm: true });
    await start.promise;
    pause('纸艺');
    finish.resolve({ text: '[{"topic":"纸艺"},{"topic":"铅笔"}]' });
    assert.equal((await running).topic, '铅笔');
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
}
