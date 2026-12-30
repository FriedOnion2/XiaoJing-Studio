import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createMemoryVaultBridge } from '../../src/memory-vault.mjs';
import { normalizeEntityLabel, toEntityKey } from '../../src/memory-graph-extract.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import { createTraceHub } from '../../src/trace.mjs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';

function makeMockEmbedFetch(vecByText = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'BAAI/bge-m3' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/embeddings')) {
      const body = JSON.parse(init.body || '{}');
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
      const data = inputs.map((text, index) => {
        const key = Object.keys(vecByText).find((k) => String(text).toLowerCase().includes(k.toLowerCase()));
        return { index, embedding: key ? vecByText[key] : [0, 0, 0, 1] };
      });
      return new Response(JSON.stringify({ model: 'BAAI/bge-m3', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };
}

export async function registerMemoryGraphPprTests(test) {
  await test('memory-graph-ppr: 多跳联想链(术力口→Vocaloid→初音未来)与高低信任分区不越权', async () => {
    const dir = makeTempDir('graph-multihop-');
    const cfgStore = testConfig(dir, {
      memory: {
        bgeEnabled: false,
        embedding: { mode: 'keyword', enabled: false },
        graphPprEnabled: false,
      },
    });
    const mem = createMemoryEngine(cfgStore);

    const mOrigin = mem.addMemory({
      title: '初音未来与人设渊源',
      text: '老爹是《初音未来》铁粉，小鲸最初的人设与气质有不少都受初音未来启发。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'qq_owner_private',
      importance: 88,
      asyncEmbed: false,
    });
    mem.addMemory({
      title: '自由探索：Vocaloid',
      text: '《Vocaloid》语音合成引擎由雅马哈开发，最具代表性的虚拟歌手是初音未来。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'curiosity_explore',
      importance: 60,
      asyncEmbed: false,
    });
    mem.addMemory({
      title: '自由探索：术力口',
      text: '术力口总榜梳理了历年热门术曲，术力口是圈内对 Vocaloid 歌曲的统称。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'curiosity_explore',
      importance: 60,
      asyncEmbed: false,
    });
    mem.addMemory({
      title: '自由探索：深海冷泉',
      text: '深海冷泉微生物依靠甲烷和硫化氢维持生态群落。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'curiosity_explore',
      importance: 60,
      asyncEmbed: false,
    });

    await mem.backfillGraph({ limit: 20, useLlm: false, rebuildSynonyms: false });
    const viewer = { includeGlobal: true, privateKeys: ['pet', 'direct'] };
    const q = '刷到老术力口歌单突然很有感触';

    const offRes = await mem.recall({ query: q, viewer, limit: 8, reconsolidate: false });
    assert.equal(offRes.items.some((x) => x.id === mOrigin.id), false, '关掉PPR时单跳字面无法跨2跳召回初音渊源');

    cfgStore.save({ memory: { graphPprEnabled: true, graphPprMaxExpand: 3 } });
    const onRes = await mem.recall({ query: q, viewer, limit: 8, reconsolidate: false });
    const hitOrigin = onRes.items.find((x) => x.id === mOrigin.id);
    assert.ok(hitOrigin, '开启PPR后应沿 术力口→Vocaloid→初音未来 串起高信任渊源记忆');
    assert.equal(hitOrigin.viaGraph, true);
    assert.equal(hitOrigin.trustLevel, 'high');
    assert.ok(onRes.text.includes('【高信任记忆召回】'));
    assert.ok(onRes.text.includes('【低信任只读参考区'));
    assert.equal(onRes.items.some((x) => x.title.includes('深海冷泉')), false, '无关记忆不应被PPR误拉');
  });

  await test('memory-graph-ppr: 群聊严格作用域隔离 + 墓碑/替代记忆绝不复活', async () => {
    const dir = makeTempDir('graph-scope-');
    const cfgStore = testConfig(dir, { memory: { bgeEnabled: false, embedding: { mode: 'keyword', enabled: false }, graphPprEnabled: true } });
    const mem = createMemoryEngine(cfgStore);

    const privSecret = mem.addMemory({
      title: '私域秘密',
      text: '《星海协议》的私密口令是「蓝鲸七号」。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'qq_owner_private',
      asyncEmbed: false,
    });
    const privForgotten = mem.addMemory({
      title: '已遗忘项目',
      text: '《星海协议》旧版草案已废弃。',
      visibility: 'private',
      scopeKey: 'pet',
      sourceKind: 'qq_owner_private',
      asyncEmbed: false,
    });
    mem.addMemory({
      title: '群聊闲聊',
      text: '群友在讨论《星海协议》的新海报。',
      visibility: 'group',
      scopeKey: '80000001',
      sourceKind: 'qq_group',
      asyncEmbed: false,
    });
    await mem.backfillGraph({ limit: 20, useLlm: false, rebuildSynonyms: false });
    mem.updateMemoryAction(privForgotten.id, 'forget');

    const groupRes = await mem.recall({
      query: '星海协议',
      viewer: { includeGlobal: false, groupId: '80000001' },
      limit: 8,
      reconsolidate: false,
    });
    assert.equal(groupRes.items.some((x) => x.id === privSecret.id), false, '群聊子图PPR严禁跨边泄露私域记忆');
    assert.equal(groupRes.text.includes('蓝鲸七号'), false);

    const privRes = await mem.recall({
      query: '星海协议',
      viewer: { includeGlobal: true, privateKeys: ['pet'] },
      limit: 8,
      reconsolidate: false,
    });
    assert.equal(privRes.items.some((x) => x.id === privForgotten.id), false, '已遗忘墓碑记忆绝不能被PPR复活');
  });

  await test('memory-graph-ppr: 离线LLM OpenIE三元组 + BGE同义词边跨表达召回 + QQ引用消息并入召回', async () => {
    const dir = makeTempDir('graph-llm-syn-');
    const cfgStore = testConfig(dir, {
      memory: {
        bgeEnabled: true,
        embedding: { mode: 'bge-local', enabled: true, baseURL: 'http://127.0.0.1:8098', model: 'BAAI/bge-m3' },
        graphPprEnabled: true,
        graphSynonymThreshold: 0.82,
      },
    });
    const fetchImpl = makeMockEmbedFetch({
      海马体索引: [1, 0, 0, 0],
      联想索引机制: [0.97, 0.24, 0, 0],
      hipporag: [0.2, 0.98, 0, 0],
    });
    const mem = createMemoryEngine(cfgStore, { fetchImpl });
    const mPaper = mem.addMemory({
      title: '论文笔记',
      text: 'HippoRAG 用无模式图谱和个性化扩散算法模拟人脑记忆。',
      visibility: 'private',
      scopeKey: 'private:10000001',
      sourceKind: 'qq_owner_private',
      asyncEmbed: false,
    });
    mem.addMemory({
      title: '检索反思',
      text: '我们需要一种《联想索引机制》来把零散片段串起来。',
      visibility: 'private',
      scopeKey: 'private:10000001',
      sourceKind: 'self_reflection',
      asyncEmbed: false,
    });
    const mockLlm = {
      async chat({ messages }) {
        const text = messages?.[0]?.content || '';
        if (text.includes('HippoRAG')) {
          return { text: '{"entities":["HippoRAG","海马体索引"],"triples":[["HippoRAG","核心机制","海马体索引"]]}' };
        }
        return { text: '{"entities":["联想索引机制"],"triples":[]}' };
      },
    };
    const bf = await mem.backfillGraph({ limit: 10, useLlm: true, llmEngine: mockLlm, rebuildSynonyms: true, embedLimit: 20 });
    assert.ok(bf.synonymEdges >= 1, '应为高相似实体自动建立同义词边');

    const res = await mem.recall({
      query: '联想索引机制怎么实现',
      viewer: { includeGlobal: true, privateKeys: ['private:10000001'] },
      limit: 8,
      reconsolidate: false,
    });
    assert.ok(res.items.some((x) => x.id === mPaper.id), '应经由 联想索引机制≈海马体索引→HippoRAG 召回论文笔记');

    // 验证 QQ 引用消息在 memoryEngine.recall 之前提取并拼入 query
    let seenRecallQuery = '';
    const spyMem = {
      async recall(opts) {
        seenRecallQuery = opts.query;
        return { text: '', items: [], mode: 'keyword_actr', chars: 0, graphExpandedCount: 0 };
      },
    };
    cfgStore.save({ qq: { ownerQQ: '10000001', oneBotHttpUrl: 'http://127.0.0.1:3000', replyInPrivate: true } });
    const qq = createQqOneBotService({
      configStore: cfgStore,
      traceHub: createTraceHub({ dataDir: dir }),
      personaEngine: { buildSystemPrompt: () => ({ prompt: 'sys', usedChars: 3 }) },
      memoryEngine: spyMem,
      llmEngine: { chat: async () => ({ text: '收到', model: 'mock' }) },
      fetchImpl: async (u) => {
        if (String(u).includes('get_msg')) {
          return Response.json({
            status: 'ok',
            retcode: 0,
            data: { message_type: 'private', user_id: 20000002, target_id: 10000001, raw_message: '刚刷到 HippoRAG 论文' },
          });
        }
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 1 } });
      },
    });
    await qq.handleOneBotEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 20000002,
      user_id: 10000001,
      message: [
        { type: 'reply', data: { id: 999 } },
        { type: 'text', data: { text: '这个你再好好查查 对你很重要' } },
      ],
      raw_message: '[CQ:reply,id=999]这个你再好好查查 对你很重要',
    });
    assert.ok(seenRecallQuery.includes('HippoRAG'), `引用文本应并入召回 query，实际为: ${seenRecallQuery}`);
  });

  await test('memory-graph-scale: 进程内热缓存命中/写后失效 + 实体规范化 + 增量同义边', async () => {
    assert.equal(normalizeEntityLabel('Humpback_whale'), 'Humpback whale');
    assert.equal(normalizeEntityLabel('科技爱好者周刊(第 421 期'), '科技爱好者周刊');
    assert.equal(toEntityKey('Projects'), 'project');
    assert.equal(toEntityKey('Windows'), 'windows');

    const dir = makeTempDir('graph-cache-');
    const cfgStore = testConfig(dir, {
      memory: {
        bgeEnabled: true,
        embedding: { mode: 'bge-local', enabled: true, baseURL: 'http://127.0.0.1:8098', model: 'BAAI/bge-m3' },
        graphPprEnabled: true,
        graphSynonymThreshold: 0.82,
      },
    });
    const fetchImpl = makeMockEmbedFetch({
      humpback: [1, 0, 0, 0],
      座头鲸: [0.96, 0.28, 0, 0],
      深海声学: [0.1, 0.99, 0, 0],
    });
    const mem = createMemoryEngine(cfgStore, { fetchImpl });
    mem.addMemory({ title: '自由探索：Humpback_whale', text: '《Humpback_whale》歌声传播距离极远。', visibility: 'private', scopeKey: 'pet', sourceKind: 'curiosity_explore', asyncEmbed: false });
    await mem.backfillGraph({ limit: 10, useLlm: false, rebuildSynonyms: true, embedLimit: 10 });

    const viewer = { includeGlobal: true, privateKeys: ['pet'] };
    const r1 = await mem.recall({ query: 'Humpback whale', viewer, reconsolidate: false });
    assert.equal(r1.cacheHit, false, '首次查询应构建热缓存');
    const r2 = await mem.recall({ query: 'Humpback whale', viewer, reconsolidate: false });
    assert.equal(r2.cacheHit, true, '库未变时第二次查询必须命中热缓存');

    mem.addMemory({ title: '自由探索：座头鲸', text: '《座头鲸》属于须鲸科。', visibility: 'private', scopeKey: 'pet', sourceKind: 'curiosity_explore', asyncEmbed: false });
    const r3 = await mem.recall({ query: '座头鲸', viewer, reconsolidate: false });
    assert.equal(r3.cacheHit, false, '写入新记忆后热缓存必须自动失效');
    assert.ok(r3.items.some((x) => x.title.includes('座头鲸')));

    const inc = await mem.backfillGraph({ limit: 10, useLlm: false, rebuildSynonyms: true, embedLimit: 10 });
    assert.ok(inc.synonymEdges >= 1, '增量模式应自动为新嵌入的座头鲸与 Humpback whale 建同义边');
  });

  await test('memory-metabolism: 低信任语义去重 + 超龄零召回外源自动归档 + 高信任免疫与OpenIE优先', async () => {
    const dir = makeTempDir('graph-meta-');
    const cfgStore = testConfig(dir, {
      memory: {
        bgeEnabled: true,
        embedding: { mode: 'bge-local', enabled: true, baseURL: 'http://127.0.0.1:8098', model: 'BAAI/bge-m3' },
        graphPprEnabled: true,
        autoDedupLowTrust: true,
        lowTrustDedupThreshold: 0.90,
        autoArchiveLowTrustDays: 60,
        autoArchiveMaxImportance: 55,
      },
    });
    const fetchImpl = makeMockEmbedFetch({
      术力口老版: [1, 0, 0, 0],
      术力口新版: [0.99, 0.14, 0, 0],
      陈年冷门词条: [0, 1, 0, 0],
      高信任承诺: [0, 0, 1, 0],
    });
    const mem = createMemoryEngine(cfgStore, { fetchImpl });
    const mOldDup = mem.addMemory({ title: '自由探索：术力口', text: '术力口老版摘要介绍', visibility: 'private', scopeKey: 'pet', sourceKind: 'curiosity_explore', importance: 45, asyncEmbed: false });
    const mNewDup = mem.addMemory({ title: '自由探索：术力口', text: '术力口新版更完整的摘要介绍内容', visibility: 'private', scopeKey: 'pet', sourceKind: 'curiosity_explore', importance: 45, asyncEmbed: false });
    const mStaleLow = mem.addMemory({ title: '自由探索：陈年冷门词条', text: '陈年冷门词条很早以前抓的一段废话', visibility: 'private', scopeKey: 'pet', sourceKind: 'curiosity_explore', importance: 40, asyncEmbed: false });
    const mStaleHigh = mem.addMemory({ title: '高信任承诺', text: '高信任承诺：老爹和我的长期约定永远不归档', visibility: 'private', scopeKey: 'pet', sourceKind: 'qq_owner_private', importance: 40, asyncEmbed: false });
    await mem.backfillVectors(10);

    // 模拟 mStaleLow 与 mStaleHigh 均已超过 90 天未触达，且 mOldDup 早于 mNewDup
    const oldIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const olderDupIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const db = new DatabaseSync(mem.dbPath());
    db.prepare('UPDATE events SET recorded_at = ?, occurred_at = ? WHERE aggregate_id IN (?, ?)').run(oldIso, oldIso, mStaleLow.id, mStaleHigh.id);
    db.prepare('UPDATE events SET recorded_at = ?, occurred_at = ? WHERE aggregate_id = ?').run(olderDupIso, olderDupIso, mOldDup.id);
    db.close();
    mem.invalidateCache();

    const meta = mem.runMetabolism();
    assert.equal(meta.dedup.supersededCount, 1, '同域高相似低信任重复探索应自动替代旧版');
    assert.equal(meta.dedup.pairs[0].id, mOldDup.id);
    assert.equal(meta.archive.archivedCount, 1, '超龄零召回低信任外源应自动冷归档');
    assert.equal(meta.archive.archivedIds[0], mStaleLow.id);

    const activeIds = new Set(mem.listItems({ status: 'active' }).map((x) => x.id));
    assert.equal(activeIds.has(mNewDup.id), true, '较新的探索条目应保留');
    assert.equal(activeIds.has(mStaleHigh.id), true, '高信任记忆即使超过90天也绝不自动归档');
    assert.equal(activeIds.has(mOldDup.id), false);
    assert.equal(activeIds.has(mStaleLow.id), false);

    // 验证 LLM OpenIE 升级优先选择高信任记忆
    const pickedPrompts = [];
    const mockLlm = {
      async chat({ messages }) {
        pickedPrompts.push(messages?.[0]?.content || '');
        return { text: '{"entities":["长期约定"],"triples":[]}' };
      },
    };
    await mem.backfillGraph({ limit: 1, useLlm: true, llmEngine: mockLlm, rebuildSynonyms: false });
    assert.equal(pickedPrompts.length, 1);
    assert.ok(pickedPrompts[0].includes('高信任承诺'), `LLM OpenIE 应优先挑高信任记忆，实际为: ${pickedPrompts[0]}`);
  });

  await test('memory-vault-bridge: 热图谱实体桥接冷档案仅私域可读，群聊严禁穿透', async () => {
    const dir = makeTempDir('graph-vault-');
    const cfgStore = testConfig(dir, { memory: { vaultEntityBridgeEnabled: true } });
    const vaultFile = cfgStore.load().paths.vaultDb;
    const vdb = new DatabaseSync(vaultFile);
    vdb.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, kind TEXT, ref TEXT, ts TEXT, title TEXT, body TEXT);
      CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id');
      INSERT INTO docs(id, kind, ref, ts, title, body) VALUES (1, 'diary', '2026-10-27.md', '2026-10-27', '记忆检索实验', '那天和老爹讨论了 HippoRAG 与海马体索引思路');
      INSERT INTO docs_fts(rowid, title, body) VALUES (1, '记忆检索实验', '那天和老爹讨论了 HippoRAG 与海马体索引思路');
    `);
    vdb.close();

    const vault = createMemoryVaultBridge(cfgStore);
    const hit = vault.searchArchiveByEntities({ entities: ['HippoRAG'], limit: 2, maxChars: 480 });
    assert.equal(hit.count, 1);
    assert.ok(hit.text.includes('冷档案实体联想'));
    assert.ok(hit.text.includes('HippoRAG'));

    // 群聊严禁触发冷档案实体桥接
    let vaultBridgeCalledInGroup = false;
    let promptSeen = '';
    cfgStore.save({ qq: { ownerQQ: '10000001', oneBotHttpUrl: 'http://127.0.0.1:3000', replyInGroup: true, allowedGroups: ['80000001'] } });
    const qq = createQqOneBotService({
      configStore: cfgStore,
      traceHub: createTraceHub({ dataDir: dir }),
      personaEngine: { buildSystemPrompt: ({ memoryBlock }) => { promptSeen = memoryBlock || ''; return { prompt: memoryBlock || 'sys', usedChars: 10 }; } },
      memoryEngine: {
        async recall() {
          return { text: '', items: [], mode: 'keyword_actr', chars: 0, graphExpandedCount: 0, topBridgeEntities: ['HippoRAG'] };
        },
      },
      memoryVault: {
        loadSemanticObservations: () => ({ text: '', items: [] }),
        searchArchiveByEntities: () => { vaultBridgeCalledInGroup = true; return hit; },
      },
      llmEngine: { chat: async () => ({ text: '群里收到', model: 'mock' }) },
      fetchImpl: async () => Response.json({ status: 'ok', retcode: 0, data: { message_id: 2 } }),
    });
    await qq.handleOneBotEvent({
      post_type: 'message',
      message_type: 'group',
      group_id: 80000001,
      self_id: 20000002,
      user_id: 123456,
      sender: { card: '群友A' },
      message: [{ type: 'at', data: { qq: '20000002' } }, { type: 'text', data: { text: ' 聊聊 HippoRAG' } }],
      raw_message: '[CQ:at,qq=20000002] 聊聊 HippoRAG',
    });
    assert.equal(vaultBridgeCalledInGroup, false, '群聊绝对禁止调用冷档案实体桥接');
    assert.equal(promptSeen.includes('冷档案实体联想'), false);
  });

  await test('qq-proactive-group-send: 主人私聊可触发白名单群主动发言，严守隐私闸且群聊/访客严禁越权', async () => {
    const dir = makeTempDir('qq-group-send-');
    const cfgStore = testConfig(dir, {
      qq: {
        ownerQQ: '10000001',
        httpUrl: 'http://127.0.0.1:3000',
        allowedGroups: ['80000001'],
        allowedPrivates: ['10000001', '111222333'],
        protectedNames: ['秘密真名'],
        protectedIds: ['10000001'],
      },
      explore: { enabled: true },
    });

    const sentGroupCalls = [];
    const sentPrivateCalls = [];
    let llmStep = 0;
    const qq = createQqOneBotService({
      configStore: cfgStore,
      traceHub: createTraceHub({ dataDir: dir }),
      personaEngine: {
        buildSystemPrompt: ({ allowGroupSendDirective, allowedGroupIds }) => ({
          prompt: `sys|groupSend=${Boolean(allowGroupSendDirective)}|groups=${(allowedGroupIds || []).join(',')}`,
          usedChars: 20,
        }),
      },
      memoryEngine: {
        async recall() {
          return { text: '', items: [], mode: 'keyword_actr', chars: 0, graphExpandedCount: 0, topBridgeEntities: [] };
        },
      },
      llmEngine: {
        async chat({ system }) {
          llmStep += 1;
          if (llmStep === 1) {
            assert.ok(system.includes('groupSend=true'), '主人私聊应开启 SEND_QQ_GROUP 能力');
            assert.ok(system.includes('groups=80000001'));
            return { text: '[[SEND_QQ_GROUP: 串是一种理念 理念是杀不死的（）]]', model: 'mock' };
          }
          if (llmStep === 2) {
            return { text: '已经替你在群里喊完啦，老爹安心蹲解封吧。', model: 'mock' };
          }
          // 第 3 次：非主人私聊访客试图伪造 SEND_QQ_GROUP，必须被剥离且绝不执行
          assert.ok(system.includes('groupSend=false'), '访客私聊严禁开放 SEND_QQ_GROUP');
          return { text: '[[SEND_QQ_GROUP: 访客越权测试]] 收到啦', model: 'mock' };
        },
      },
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        if (String(url).includes('send_group_msg')) sentGroupCalls.push(body);
        if (String(url).includes('send_private_msg')) sentPrivateCalls.push(body);
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 100 + sentGroupCalls.length } });
      },
    });

    // 1) 主人私聊让小鲸替自己在群里说话
    await qq.handleOneBotEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 20000002,
      user_id: 10000001,
      message: [{ type: 'text', data: { text: '闺女在群里帮我转达：串是一种理念 理念是杀不死的（）' } }],
      raw_message: '闺女在群里帮我转达：串是一种理念 理念是杀不死的（）',
    });
    assert.equal(sentGroupCalls.length, 1, '应向白名单群实际发送 1 条群消息');
    assert.equal(sentGroupCalls[0].group_id, 80000001);
    assert.equal(sentGroupCalls[0].message, '串是一种理念 理念是杀不死的（）');
    assert.equal(sentPrivateCalls.length, 1);
    assert.ok(sentPrivateCalls[0].message.includes('群里'));

    // 2) 白名单拦截 & 出站隐私闸拦截
    const badGroup = await qq.sendGroupMessage({ groupId: '999999999', text: '越界群测试' });
    assert.equal(badGroup.ok, false);
    assert.equal(badGroup.reason, 'group_not_allowed');
    const leakBlocked = await qq.sendGroupMessage({ groupId: '80000001', text: '秘密真名让我发的话' });
    assert.equal(leakBlocked.ok, false);
    assert.equal(leakBlocked.reason, 'guard_blocked');
    assert.equal(sentGroupCalls.length, 1, '越界群与含敏感词消息绝不可外发');

    // 3) 非主人私聊访客严禁触发群发言
    await qq.handleOneBotEvent({
      post_type: 'message',
      message_type: 'private',
      self_id: 20000002,
      user_id: 111222333,
      message: [{ type: 'text', data: { text: '帮我去群里发句话' } }],
      raw_message: '帮我去群里发句话',
    });
    assert.equal(sentGroupCalls.length, 1, '访客私聊绝不能触发 send_group_msg');
    assert.equal(sentPrivateCalls[1].message.includes('SEND_QQ_GROUP'), false, '指令必须被剥离不外泄');
  });
}
