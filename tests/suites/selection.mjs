import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildAgyPrompt } from '../../src/agy-cli.mjs';
import { assembleContextBlocks, gatedMemoryBlocks } from '../../src/context-budget.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createRecallUsage } from '../../src/recall-usage.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { analyzeTurnAffect } from '../../src/emotion-core.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { gateChatMemory } from '../../src/companion-cognition.mjs';

const viewer = { privateKeys: ['pet', 'direct'], includeGlobal: true };
function memories() {
  const dataDir = makeTempDir();
  const configStore = testConfig(dataDir, { explore: { enabled: false } });
  const memory = createMemoryEngine(configStore, { fetchImpl: async () => { throw Error('offline'); } });
  const ids = {};
  for (const [title, text] of [
    ['花茶', '我偏好茉莉花茶'], ['封面', '我们共同选了蓝绿色封面'],
    ['散步', '上次去散步去了木桥'], ['备忘', '下次一起学素描'],
  ]) {
    ids[title] = memory.addMemory({ title, text, pinned: true, asyncEmbed: false }).id;
  }
  const recall = query => memory.recall({ query, viewer, maxChars: 2200, limit: 8, deferHeatRecord: true });
  const chat = async (queryText, extra = {}, blocks = {}) =>
    gateChatMemory(await recall(queryText), blocks, { queryText, viewer, ...extra });
  return { dataDir, configStore, ids, memory, recall, chat };
}

export async function registerSelectionTests(test) {
  await test('热度只识别系统中完整保留的条目，失败重试、重复提交与后台任务共用一次计数', async () => {
    const dataDir = makeTempDir(), heat = [];
    testConfig(dataDir, { qq: { enabled: false, ownerQQ: '12345' }, autonomous: { enabled: false } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const line = '封面参考了星图';
      const recalled = { items: [{ id: 'a', body: line }, { id: 'b', body: '封面'.repeat(70) }],
        recordUsedHeat: ids => heat.push(...ids) };
      const gate = gateChatMemory(recalled, {}, { queryText: '封面' });
      const budget = assembleContextBlocks(gatedMemoryBlocks(gate), { maxChars: 80 });
      const usage = createRecallUsage(recalled, gate, budget);
      const request = { system: line, messages: [{ role: 'user', content: line }] };
      usage.observe(request, { ok: false });
      usage.observe({ ...request, signal: AbortSignal.abort() }, { text: '好' });
      usage.observe({ ...request, system: '限制' }, { text: '好', protocol: 'agy-cli' });
      usage.observe({ ...request, system: '封面'.repeat(70) }, { text: '好' });
      assert.deepEqual(usage.ids(), []);
      assert.deepEqual(heat, []);
      app.llmEngine.chat = async () => ({ text: '这次用星图。' });
      app.qqService.sendOwnerMessage = async () => ({ ok: true });
      const task = await new Promise(onDone => app.backgroundWorker.submitTask({
        convKey: 'private:12345', userId: '12345', userText: '继续画封面', systemPrompt: line,
        recallUsage: usage, onDone,
      }));
      assert.equal(task.status, 'completed');
      assert.deepEqual(heat, ['a']);
      usage.observe(request, { text: '好' });
      assert.deepEqual(heat, ['a']);
      assert.deepEqual(usage.ids(), ['a']);
      assert.doesNotMatch(JSON.stringify(task), /星图/);
    } finally { await app.close(); }
  });

  await test('手动召回和人格模拟不改变热度，预览按当前话题筛选并显示候选数量', async () => {
    const { dataDir } = memories();
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const headers = { 'x-xj-token': token, 'content-type': 'application/json' };
      const heat = () => {
        const file = path.join(dataDir, 'recall-heat.json');
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      };
      const before = heat();
      const query = '还记得我们上次的封面吗？';
      const results = await (await fetch(url + '/api/memory/recall', {
        method: 'POST', headers, body: JSON.stringify({ query }),
      })).json();
      assert.equal(results.result.items.length, 4);
      assert.equal(heat(), before);
      const inspect = async q => (await fetch(url + '/api/persona/inspect?query=' + encodeURIComponent(q), { headers })).json();
      const data = await inspect(query);
      assert.equal(data.memoryPreview.candidateCount, 4);
      assert.equal(data.memoryPreview.items.length, 1);
      assert.match(data.assembled.prompt, /蓝绿色/);
      assert.doesNotMatch(JSON.stringify(data.memoryPreview), /茉莉|素描|木桥/);
      assert.equal((await inspect('晚安')).memoryPreview.items.length, 0);
      assert.equal(heat(), before);
    } finally { await app.close(); }
  });

  await test('CLI 裁剪系统提示时保留完整的记忆行，不留下半句结论', () => {
    const line = '- [a123456789|高信任|手记] 画稿要改成蓝色，后来决定不改。';
    for (let i = 0; i < 65; i++) {
      const system = '头'.repeat(6240 + i) + '\n' + line + '\n' + '中'.repeat(16000) + '\n' + line.replace('蓝色', '红色') + '\n' + '尾'.repeat(7620 + i);
      const prompt = buildAgyPrompt({ system });
      for (const fragment of prompt.split('\n')) {
        if (/画稿|决定不改|改成[蓝红]/.test(fragment)) {
          assert.ok(fragment === line || fragment === line.replace('蓝色', '红色'), fragment);
        }
      }
    }
  });

  await test('预算不够时跳过整条回忆，下一条较短的仍能进入上下文', () => {
    const long = '海报原先用红色，' + '经过多次校样'.repeat(60) + '最后没有选红色';
    const gate = gateChatMemory({ items: [
      { id: 'long', body: long }, { id: 'ok', body: '海报用了蓝色' },
    ] }, {}, { queryText: '海报呢' });
    const budget = assembleContextBlocks(gatedMemoryBlocks(gate), { maxChars: 24 });
    assert.equal(budget.text, '海报用了蓝色');
    assert.deepEqual(budget.recallIds, ['ok']);
    assert.deepEqual(budget.clippedIds, []);
  });

  await test('工具主动回想只带入检索主题，得到模型成功答复才计一次热度', async () => {
    const call = '[[TOOL:{"name":"memory_recall","args":{"query":"花茶"}}]]';
    for (const end of ['terminal', 'failed', 'complete', 'quiet', 'forbidden']) {
      const heat = [], requests = [];
      const tools = createAgentToolbox({ configStore: testConfig(makeTempDir()), memory: {
        recall: async () => ({ items: [
          { id: 'tea', body: '花茶选了“茉莉”\n不要加糖' },
          { id: 'cake', body: '点心选了蛋糕' },
        ], recordUsedHeat: ids => heat.push(...ids) }),
      } });
      const memoryGateContext = { queryText: end === 'quiet' ? '今天有点累' : '你帮忙找找',
        forbiddenTopics: end === 'forbidden' ? ['花茶'] : [] };
      const result = await tools.runToolLoop({
        scope: 'autonomous', maxSteps: end === 'terminal' ? 1 : 4, memoryGateContext,
        messages: [{ role: 'user', content: '翻查一下' }],
        llmChat: async opts => {
          requests.push(opts.messages.at(-1).content);
          if (requests.length < 3) assert.deepEqual(heat, [], end);
          if (requests.length === 2 && end === 'failed') return { ok: false };
          return { text: requests.length < 3 ? call : '好了' };
        },
      });
      assert.equal(result.steps > 0, true);
      if (end === 'complete') {
        assert.match(requests[1], /茉莉/);
        assert.doesNotMatch(requests[1], /蛋糕/);
      }
      if (['quiet', 'forbidden'].includes(end)) assert.doesNotMatch(requests.join(' '), /茉莉|蛋糕/);
      assert.deepEqual(heat, end === 'complete' ? ['tea'] : [], end);
    }
  });

  await test('独立聊天、QQ 和自主工作都在模型接收整条记忆后才记热度，失败或裁掉不计', async () => {
    for (const mode of ['ok', 'fail', 'clip', 'drop']) {
      const dataDir = makeTempDir();
      testConfig(dataDir, { explore: { enabled: false }, qq: { enabled: false, ownerQQ: '12345' },
        autonomous: { enabled: false, quietHoursStart: 0, quietHoursEnd: 0 } });
      const app = createXiaoJingApp({ dataDir, fetchImpl: async url => {
        if (!String(url).includes('send_private_msg')) throw Error('offline');
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 9 } });
      } });
      const { url, token } = await app.listen(0);
      try {
        const line = '这张海报用的是浅紫罗兰色';
        const heat = [], calls = [];
        app.memoryEngine.recall = async () => ({ items: [{ id: 'poster', body: line, line }],
          text: line, recordUsedHeat: ids => heat.push(...ids) });
        app.personaEngine.buildSystemPrompt = ({ memoryBlock = '' }) => ({
          prompt: mode === 'drop' ? '' : mode === 'clip' ? '前'.repeat(16000) + memoryBlock + '后'.repeat(16000) : memoryBlock,
        });
        app.llmEngine.chat = async ({ system }) => {
          calls.push({ heat: [...heat], system });
          if (mode === 'fail') throw Error('offline');
          return { text: '无须打扰', protocol: 'agy-cli' };
        };
        for (const route of ['direct', 'qq', 'autonomous']) {
          calls.length = heat.length = 0;
          if (route === 'direct') {
            const resp = await fetch(url + '/api/chat/send', { method: 'POST',
              headers: { 'x-xj-token': token, 'content-type': 'application/json' },
              body: JSON.stringify({ text: '还记得海报吗', remember: false }) });
            await resp.text();
          } else if (route === 'qq') {
            await app.qqService.handleOneBotEvent({ post_type: 'message', message_type: 'private',
              user_id: 12345, self_id: 11111, message_id: 99, message: '还记得海报吗' });
          } else {
            try { await app.autonomousLoop.runWakeOnce({ withLlm: true }); }
            catch (e) { if (mode !== 'fail' || !/offline/.test(e.message)) throw e; }
          }
          assert.ok(calls.length, route + mode);
          assert.deepEqual(calls[0].heat, [], route + mode);
          assert.deepEqual(heat, mode === 'ok' ? ['poster'] : [], route + mode);
        }
      } finally { await app.close(); }
    }
  });

  await test('分别说不等于别说，新话题不带入仅因置顶入选的旧事', async () => {
    const { ids, chat } = memories();
    const both = await chat('上次的散步和封面分别说了什么？');
    assert.deepEqual(both.usedIds.slice().sort(), [ids.散步, ids.封面].sort());
    assert.deepEqual((await chat('我今天有点小开心')).usedIds, []);
    assert.deepEqual((await chat('空气的密度和温度有关吗？')).usedIds, []);
    assert.deepEqual((await chat('我们还记得哪些共同经历？')).usedIds.includes(ids.封面), true);
    assert.deepEqual((await chat('还记得我喜欢什么吗？')).usedIds, [ids.花茶]);
  });
  await test('问类别能选出具体偏好，没提关键词也保留已有语义检索依据', () => {
    const items = [{ id: 'blue', title: '个人偏好', body: '我喜欢蓝色', fromAnchorSection: true },
      { id: 'tea', body: '我喜欢茉莉花茶', fromAnchorSection: true },
      { id: 'book', body: '喜欢书里的故事' }];
    const ask = queryText => gateChatMemory({ items }, {}, { queryText }).usedIds;
    assert.deepEqual(ask('今天好开心，你记得我喜欢什么颜色吗？'), ['blue']);
    assert.deepEqual(ask('我平时爱喝什么来着？'), ['tea']);
    const related = { id: 'lake', body: '在西湖泛舟', semanticMatch: true };
    assert.deepEqual(gateChatMemory({ items: [...items, related] }, {}, { queryText: '还记得杭州那趟旅行吗？' }).usedIds, ['lake']);
  });

  await test('只在有关联的浏览材料或问到兴趣时提供小鲸自己的兴趣背景', () => {
    const blocks = { interestSelf: '曾经喜欢山景', browseDigest: '一篇关于丘陵的访谈' };
    const ask = queryText => gateChatMemory({ items: [{ id: 'abc', title: '花茶', body: '我偏好茉莉花茶' }] },
      blocks, { queryText }).text;
    assert.match(ask('之前的丘陵访谈还记得吗？'), /山景/);
    assert.match(ask('之前你自己有什么兴趣来着？'), /山景/);
    assert.doesNotMatch(ask('之前喝哪种花茶来着？'), /山景|丘陵/);
    assert.doesNotMatch(ask('晚安'), /山景|丘陵/);
  });
  await test('明确换话题与要安静分开，表达休息意愿仍然留空间', () => {
    for (const text of ['我不想聊了', '好累，想静静', '不想说话，别打扰我', '不要再烦我了，我不想聊天', '不想聊工作，想自己静静']) {
      assert.equal(analyzeTurnAffect({ text }).disturbLevel, 'quiet', text);
    }
    for (const text of ['我不想聊工作了，聊聊刚才的配色吧', '不想聊上次的封面了，记得那座木桥吗？']) {
      assert.notEqual(analyzeTurnAffect({ text }).disturbLevel, 'quiet', text);
    }
  });
  await test('真实检索结构能按标题或正文聚焦，多话题追问都保留，不给其他锚点加热', async () => {
    const { ids, recall, chat } = memories();
    const q = '记得我们上次的封面选了什么吗？';
    const before = await recall(q);
    assert.equal(before.items.length, 4);
    for (const [question, expected] of [
      [q, ['封面']], ['上次去散步走到哪了？', ['散步']], ['之前喝哪种花茶来着？', ['花茶']],
      ['之前我们约好一起学的素描呢？', ['备忘']], ['我记得是蓝绿色的，是什么？', ['封面']],
      ['记得花茶和散步这两件事吗？', ['花茶', '散步']],
      ['我有点累，还是想知道上次的封面选了什么', ['封面']],
      ['早啊，记得我们约好学素描吗？', ['备忘']],
    ]) {
      const result = await chat(question);
      assert.deepEqual(result.usedIds.slice().sort(), expected.map(k => ids[k]).sort(), question);
    }
    const ctx = await chat(q, { forbiddenTopics: ['封面'] });
    assert.deepEqual(ctx.usedIds, []);
    assert.doesNotMatch(ctx.text, /蓝绿色|花茶|木桥|素描/);
  });

  await test('简单寒暄和表达眼前感受不主动引用旧事，复合问题仍可回忆', async () => {
    const { ids, chat } = memories();
    for (const text of ['今天有点累。', '今天真的有点累呀…', '我有点儿累，想歇会儿。', '唉 有点累了',
      '小鲸，我今天累坏了，抱抱我吧', '这会儿好困 🥱', '晚安', '早呀，小鲸！', '在吗？', '抱抱', '今天很开心～']) {
      const gate = await chat(text, {}, { crossDigest: '跨渠道旧事', semanticObs: '旧摘要' });
      assert.doesNotMatch(gate.text, /蓝绿色|花茶|木桥|素描|跨渠道旧事|旧摘要/, text);
      assert.deepEqual(gate.usedIds, [], text);
    }
    assert.deepEqual((await chat('晚安之前，能再讲讲木桥吗？')).usedIds, [ids.散步]);
    assert.deepEqual((await chat('我现在有点累，记得花茶吗？')).usedIds, [ids.花茶]);
  });

  await test('明确拒绝回顾和临时改主意时不翻旧账，问起原来偏好仍然找得到', async () => {
    const { ids, chat } = memories();
    for (const q of ['现在不想喝花茶了', '别再提以前散步的事了', '今天就不聊过去的事了', '不用再说上次的封面了']) {
      const gate = await chat(q);
      assert.deepEqual(gate.usedIds, [], q);
      assert.doesNotMatch(gate.text, /蓝绿色|茉莉|木桥|素描/, q);
    }
    assert.deepEqual((await chat('原来我喜欢哪种花茶？')).usedIds, [ids.花茶]);
    const pivot = await chat('不想聊上次的封面了，记得那座木桥吗？');
    assert.deepEqual(pivot.usedIds, [ids.散步]);
    assert.doesNotMatch(pivot.text, /蓝绿色|茉莉|素描/);
  });

  await test('刚讲过的真实记忆能识别标点和空白变化，明确重述时再讲，只看助手说过的话', async () => {
    const { ids, chat } = memories();
    const recentMessages = [{ role: 'assistant', content: '记得呀，我们共同选了 蓝绿色 封面！' }];
    const first = await chat('接着聊封面吧', { recentMessages });
    assert.doesNotMatch(first.text, /蓝绿色/);
    assert.deepEqual(first.usedIds, []);
    assert.deepEqual((await chat('我们选的封面是什么颜色，能再说一次吗？', { recentMessages })).usedIds, [ids.封面]);
    assert.deepEqual((await chat('接着聊封面吧', { recentMessages: [{ ...recentMessages[0], role: 'user' }] })).usedIds, [ids.封面]);
  });

  await test('追问一个话题时，辅助摘要和资源也需要相关，并保留真实的同义表达', async () => {
    const { ids, recall } = memories();
    const queryText = '还记得我们上次的封面吗？';
    const recalled = await recall(queryText);
    const gate = gateChatMemory({ ...recalled, resources: ['封面的第二版在岸边取景', '早前视频讲素描'] },
      { semanticObs: '水边的封面', vaultBridge: '私下聊过的花茶', crossDigest: '一件散步旧事' }, { queryText, viewer });
    assert.deepEqual(gate.usedIds, [ids.封面]);
    assert.match(gate.text, /岸边取景/);
    assert.match(gate.text, /水边的封面/);
    assert.doesNotMatch(gate.text, /素描|散步|花茶/);
    const negative = gateChatMemory({ items: [{ id: 'a', body: '之前住院时读了小说' },
      { id: 'b', body: '我们共同选择蓝绿色' }] }, {}, { queryText: '入院时看了什么书，还记得吗？' });
    assert.deepEqual(negative.usedIds, ['a']);
  });
}
