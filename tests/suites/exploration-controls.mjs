import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createBiliExplorer } from '../../src/bili-explore.mjs';
import { createEgoExplorer } from '../../src/ego-explorer.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createTraceHub } from '../../src/trace.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createHumanVerifyService } from '../../src/human-verify.mjs';
import { explorationGuard } from '../../src/interest-policy.mjs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createInterestLoop } from '../../src/interest-loop.mjs';
import { createWebExplorer } from '../../src/web-explore.mjs';

const call = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
const link = 'https://example.org/search?q=' + encodeURIComponent('水彩');
const plain = 'https://example.org/page';
function sample() {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, { explore: { enabled: true, rssFeeds: [] },
    autonomous: { enabled: false, autoBiliOnWake: true, autoBrowseOnWake: true, pushToOwnerQQ: false } });
  const calls = [];
  const webExplorer = {
    async search({ query }) { calls.push('search'); return { results: [{ title: query, url: link }, { title: '画册', url: plain }] }; },
    async readPage({ url }) { calls.push('read'); return { ok: true, url, title: '画册', text: '', links: [{ url: link, text: '目录' }] }; },
  };
  const biliExplorer = { async fetchPopular() { calls.push('popular'); return { items: [] }; } };
  const egoExplorer = {
    async exploreInteractive({ url }) { calls.push('ego'); return { ok: true, digest: { url, title: '画册', excerpt: '纸张', screenshotPath: 'test.png' } }; },
    async analyzeScreenshot() { calls.push('vision'); return { ok: true, analysis: '感想' }; },
  };
  const loop = createInterestLoop({ configStore, webExplorer, egoExplorer, biliExplorer });
  const box = createAgentToolbox({ configStore, interestLoop: loop, webExplorer, egoExplorer, biliExplorer });
  const run = (inputs, opts = {}) => box.runToolLoop({ scope: 'autonomous', maxSteps: 20,
    llmChat: () => inputs.shift() || '结束', ...opts });
  const disable = () => configStore.save({ explore: { enabled: false },
    autonomous: { autoBrowseOnWake: false, autoBiliOnWake: false } });
  const pause = () => loop.reflectInterest({ topic: '水彩', action: 'pause', detail: '过几天再看' });
  return { dataDir, configStore, calls, loop, run, pause, disable, webExplorer, egoExplorer };
}

export async function registerExplorationControls(test) {
  await test('主动搁置后，编码网址、浏览目的和返回链接也尊重该选择，手动阅读仍可用', async () => {
    const { run, pause, calls } = sample();
    pause();
    const rows = (await run([call('web_fetch', { url: link }), call('browser_explore', { url: link }),
      call('web_fetch', { url: plain }), call('browser_explore', { url: plain, goal: '水彩' }),
      call('web_search', { query: '画具' })])).results;
    assert.deepEqual(rows.map(r => r.ok), [false, false, true, false, true]);
    assert.deepEqual(calls, ['read', 'search']);
    assert.deepEqual(rows[2].result.links, []);
    assert.deepEqual(rows[4].result.results.map(x => x.title), ['画册']);
    assert.ok((await run([call('web_fetch', { url: link })], { scope: 'direct' })).results[0].ok);
  });

  await test('中途关闭探索后，直读、渲染、空参数热门和搜索都不进入网络工具', async () => {
    const { run, disable, calls } = sample();
    const rows = (await run([call('web_search', { query: '纸艺' }), call('web_fetch', { url: plain }),
      call('browser_explore', { url: plain }), call('bili_explore', {}), call('web_search', { query: '画具' })],
    { onToolResult: () => disable() })).results;
    assert.equal(rows[0].ok, true);
    assert.ok(rows.slice(1).every(r => !r.ok));
    assert.deepEqual(calls, ['search']);
  });

  await test('网页返回后立即关停探索，停止备用渲染和截图分析，丢弃已过期的返回值', async () => {
    for (const name of ['web_fetch', 'browser_explore']) {
      const { run, disable, calls, webExplorer, egoExplorer } = sample();
      const obj = name === 'web_fetch' ? webExplorer : egoExplorer;
      const method = obj === webExplorer ? 'readPage' : 'exploreInteractive';
      const original = obj[method];
      obj[method] = async a => { const out = await original(a); disable(); return out; };
      const [r] = (await run([call(name, { url: plain, renderJs: true })])).results;
      assert.equal(r.ok, false);
      assert.deepEqual(calls, [name === 'web_fetch' ? 'read' : 'ego']);
    }
  });

  await test('关闭自主 B 站后，普通网页入口也不访问 B 站，公开网页不受波及', async () => {
    const { run, calls, configStore } = sample();
    configStore.save({ autonomous: { autoBiliOnWake: false } });
    const rows = (await run([call('web_fetch', { url: 'https://search.bilibili.com/all?keyword=纸艺' }),
      call('browser_explore', { url: 'https://b23.tv/foo' }), call('web_fetch', { url: plain })])).results;
    assert.deepEqual(rows.map(r => r.ok), [false, false, true]);
    assert.deepEqual(calls, ['read']);
  });

  await test('网页转向暂停的检索词时，停在上一个请求且不再启用备用浏览器', async () => {
    const { pause, configStore, loop, calls, egoExplorer } = sample();
    pause();
    const webExplorer = createWebExplorer(configStore, null, { lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async url => {
        calls.push(url);
        return url === plain ? new Response('', { status: 302, headers: { location: link } }) : new Response('不该读取');
      } });
    const box = createAgentToolbox({ configStore, interestLoop: loop, webExplorer, egoExplorer });
    let n = 0;
    const row = (await box.runToolLoop({ scope: 'autonomous',
      llmChat: () => n++ ? '结束' : call('web_fetch', { url: plain, renderJs: true }) })).results[0];
    assert.deepEqual(calls, [plain]);
    assert.equal(row.ok, false);
  });

  await test('自动选题依次核实摘要、编码链接、真实页名和正文，过滤后不再落盘或回退', async () => {
    for (const where of ['snippet', 'url', 'title', 'text', 'final']) {
      const { configStore, calls, pause, egoExplorer } = sample();
      pause();
      configStore.save({ memory: { forbiddenTopics: ['家中藏书'] } });
      const saved = [];
      const loop = createInterestLoop({ configStore, egoExplorer,
        webExplorer: {
          search: async () => ({ results: [{ title: '绘图', url: where === 'url' ? link : plain,
            snippet: where === 'snippet' ? '水彩与家中藏书' : '纸张' }] }),
          readPage: async () => {
            calls.push('read');
            return { title: where === 'title' ? '水彩' : '画纸', text: where === 'text' ? '家中藏书' : '纸张和铅笔。'.repeat(60) };
          },
        },
        exploreCache: { spillAndSummarize: ({ rawText }) => { calls.push('cache'); return { coreSummary: rawText, keyFacts: [] }; } },
        llmEngine: { chat: async () => ({ text: '家中藏书' }) },
        memoryEngine: { addMemory: x => saved.push(x) } });
      const r = await loop.runCuriosityCycle({ automatic: true, topic: '美术', useLlm: where === 'final' });
      assert.ok(r.skipped, where);
      assert.deepEqual(calls, ['snippet', 'url'].includes(where) ? [] : where === 'final' ? ['read', 'cache'] : ['read'], where);
      assert.deepEqual(saved, []);
      assert.equal(fs.existsSync(loop.cardsFile), false);
    }
  });

  await test('自动读网页跳过被搁置的顺链与图片，保留其余材料', async () => {
    const { configStore, calls, pause } = sample();
    pause();
    const loop = createInterestLoop({ configStore,
      webExplorer: {
        search: async () => ({ results: [{ title: '绘图', url: plain }] }),
        readPage: async ({ url }) => {
          calls.push(url);
          return { title: '铅笔', text: '铅笔的线条。'.repeat(80),
            links: [{ text: '名录', url: link }], images: [link] };
        },
      },
      exploreCache: { spillAndSummarize: ({ rawText, links }) => ({ coreSummary: rawText, keyFacts: [], links }) },
      visionEngine: { describeImages: async () => { calls.push('vision'); } } });
    const r = await loop.runCuriosityCycle({ automatic: true, topic: '美术' });
    assert.ok(r.ok);
    assert.deepEqual(calls, [plain]);
    assert.deepEqual(r.digest.links, []);
  });

  await test('自动订阅不请求受限地址，不把编码链接与摘要藏进后续候选', async () => {
    const { configStore, calls, pause } = sample();
    pause();
    configStore.save({ explore: { rssFeeds: [{ url: link }, { url: plain }] } });
    const loop = createInterestLoop({ configStore, webExplorer: { readRss: async ({ url }) => {
      calls.push(url);
      return { items: [{ title: '画册', url: link }, { title: '海报', url: plain, snippet: '水彩' }, { title: '纸张', url: plain }] };
    } } });
    const added = await loop.replenishCuriosityQueue();
    assert.deepEqual(calls, [plain]);
    assert.deepEqual(added.map(t => t.topic), ['纸张']);
  });

  await test('只取本地快照时不触发自动重读队列', async () => {
    const { dataDir, configStore, disable } = sample();
    disable();
    configStore.save({ autonomous: { quietHoursStart: 0, quietHoursEnd: 0, autoReflectDaily: false } });
    let calls = 0;
    const auto = createAutonomousLoop({ configStore, traceHub: createTraceHub({ dataDir }),
      clock: () => new Date('2026-04-01T04:00:00Z'), personaEngine: createPersonaEngine(configStore),
      memoryEngine: createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('离线'); } }),
      humanVerify: { retryPendingReads: async () => { calls++; return { completedCount: 0 }; } } });
    const result = await auto.runWakeOnce({ withBili: false, withLlm: false, withBrowse: false });
    assert.equal(result.mode, 'local_snapshot_only');
    assert.equal(calls, 0);
  });

  await test('队列自动重读跳过已暂缓页面，用户选择手动重读仍然有效', async () => {
    const { configStore, calls, loop, pause } = sample();
    const guard = explorationGuard({ configStore, automaticTopics: loop.automaticTopics });
    const verify = createHumanVerifyService({ configStore, findEgoBrowserImpl: () => false,
      webExplorer: { readPage: async ({ url }) => { calls.push(url); return { ok: true, title: '画纸', text: '这里介绍画纸。'.repeat(70) }; } } });
    const item = verify.recordStudioNeedHuman({ url: link, title: '画纸', reason: '待验证' });
    verify.updateRequestStatus({ id: item.id, source: 'studio', action: 'resolve' });
    pause();
    await verify.retryPendingReads({ guard });
    assert.deepEqual(calls, []);
    assert.equal((await verify.retryPendingReads()).completedCount, 1);
    assert.deepEqual(calls, [link]);
  });

  await test('自主浏览器在主进程逐条判断同站链接，只进入允许的页面', async () => {
    const { configStore, calls, loop, pause } = sample();
    pause();
    const guard = explorationGuard({ configStore, automaticTopics: loop.automaticTopics });
    const next = 'https://example.org/paper';
    const cached = [];
    const ego = createEgoExplorer({ configStore,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      exploreCache: { spillAndSummarize: ({ title, url, rawText, links }) => {
        cached.push({ url, links }); return { title, url, excerpt: rawText, topLinks: links };
      } },
      spawnImpl: () => {
        const p = new EventEmitter();
        p.stdout = new EventEmitter();
        p.stdin = { write(source) {
          const url = JSON.parse(/await page\.goto\(("[^"]+")\)/.exec(source)[1]);
          calls.push([url, source.includes('goto(nextLink.url)')]);
          const payload = { ok: true, title: '纸张', text: '笔记', url,
            links: [{ url: link }, { url: 'https://another.example.org/page' }, { url: next }] };
          setImmediate(() => { p.stdout.emit('data', '__XJ_EGO_INTERACTIVE__' + JSON.stringify(payload) + '\n'); p.emit('close', 0); });
        }, end() {} };
        return p;
      } });
    const result = await ego.exploreInteractive({ url: plain, followLinks: 2, guard, captureScreenshot: false });
    assert.deepEqual(calls, [[plain, false], [next, false]]);
    assert.equal(result.followed.url, next);
    assert.ok(!JSON.stringify(cached).includes(link));
  });

  await test('B 站视频详情触及搁置主题或刚关闭开关，不再继续读取分镜、字幕或调用视觉', async () => {
    for (const mode of ['title', 'disabled']) {
      const { dataDir, configStore, calls, loop, pause, disable } = sample();
      pause();
      const guard = explorationGuard({ configStore, automaticTopics: loop.automaticTopics, channel: 'bili' });
      const bili = createBiliExplorer(null, { home: dataDir, dataDir,
        fetchImpl: async () => {
          calls.push('read');
          if (mode === 'disabled') disable();
          return Response.json({ code: 0, data: { bvid: 'BV1234567890', aid: 1, cid: 2, title: mode === 'title' ? '水彩' : '画册' } });
        } });
      await assert.rejects(bili.fetchVideoRichContext('BV1234567890', { assertTarget: guard.assertTarget,
        allowAuthenticated: false, visionEngine: { describeImages: async () => { calls.push('vision'); } } }),
      err => err.code === 'EXPLORATION_STOPPED');
      assert.deepEqual(calls, ['read']);
    }
  });

  await test('自动搜索取消后不换搜索引擎，双重编码检索词也不出站', async () => {
    const { configStore, calls, loop, pause, disable } = sample();
    pause();
    const guard = explorationGuard({ configStore, automaticTopics: loop.automaticTopics });
    assert.throws(() => guard.assertTarget(plain + '?v=' + encodeURIComponent(link)), /暂不用于/);
    const web = createWebExplorer(configStore, null, {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => { calls.push('fetch'); disable(); throw Error('停止'); } });
    await assert.rejects(web.search({ query: '画具', assertTarget: guard.assertTarget }), /暂不用于/);
    assert.deepEqual(calls, ['fetch']);
  });

  await test('队首的可选主题连续没有合适内容时进入冷却，本轮仍可停下，下轮可选另一项', async () => {
    const { configStore, calls, pause } = sample();
    pause();
    const loop = createInterestLoop({ configStore,
      webExplorer: {
        search: async ({ query }) => {
          calls.push(query);
          return { results: [{ title: '几句话', snippet: query === '美术' ? '水彩' : '认识昆虫', url: plain }] };
        },
        readPage: async () => ({ title: '昆虫', text: '不同种类的昆虫。'.repeat(60) }),
      },
      exploreCache: { spillAndSummarize: ({ rawText }) => ({ coreSummary: rawText, keyFacts: [] }) } });
    loop.addTopic({ topic: '美术', priority: 90 });
    loop.addTopic({ topic: '昆虫', priority: 80 });
    assert.equal((await loop.runCuriosityCycle()).skipped, true);
    assert.deepEqual(calls, ['美术']);
    assert.equal((await loop.runCuriosityCycle()).skipped, true);
    assert.equal((await loop.runCuriosityCycle()).topic, '昆虫');
    assert.deepEqual(calls, ['美术', '美术', '昆虫']);
    assert.equal(loop.loadGraph().topics.find(t => t.topic === '美术').emptyStreak, 2);
  });

  await test('正文或摘要被过滤也会冷却，但中途停止与主动搁置不累计空结果', async () => {
    for (const where of ['page', 'final', 'disable', 'pause', 'abort']) {
      const { configStore, pause, disable } = sample();
      const abort = new AbortController();
      pause();
      const loop = createInterestLoop({ configStore,
        webExplorer: {
          search: async () => ({ results: [{ title: '画布', url: plain }] }),
          readPage: async () => {
            if (where === 'disable') disable();
            if (where === 'pause') loop.reflectInterest({ topic: '美术', action: 'pause', detail: '现在不想读' });
            if (where === 'abort') abort.abort();
            return { title: '纸张', text: (where === 'page' ? '水彩' : '画布').repeat(200) };
          },
        },
        exploreCache: { spillAndSummarize: ({ rawText }) => ({ coreSummary: rawText, keyFacts: [] }) },
        llmEngine: { chat: async () => ({ text: '水彩' }) } });
      loop.addTopic({ topic: '美术', priority: 90 });
      const result = await loop.runCuriosityCycle({ signal: abort.signal, useLlm: true });
      assert.equal(result.skipped, true, where);
      assert.equal(loop.loadGraph().topics.find(t => t.topic === '美术').emptyStreak || 0,
        ['page', 'final'].includes(where) ? 1 : 0, where);
      assert.equal(fs.existsSync(loop.cardsFile), false, where);
    }
  });
}
