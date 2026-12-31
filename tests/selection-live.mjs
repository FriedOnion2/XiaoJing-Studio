// Opt-in, synthetic selection test. The model receives only gated, fictional memory text.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createMemoryEngine } from '../src/memory.mjs';
import { gateChatMemory } from '../src/companion-cognition.mjs';
import { runAgyChat } from '../src/agy-cli.mjs';
import { makeTempDir, testConfig, cleanupTempDirs } from './helpers/isolated-env.mjs';

if (!process.argv.includes('--live')) process.exit(0);
const cfg = createConfigStore({ dataDir: path.resolve('data') }).load();
const provider = cfg.llm.providers.find(p => p.id === cfg.llm.activeProviderId);
assert.equal(provider?.transport, 'agy-cli', '此试验仅用于已配置的 agy-cli');
const dataDir = makeTempDir();
try {
  const store = testConfig(dataDir, { explore: { enabled: false } });
  const memory = createMemoryEngine(store, { fetchImpl: async () => { throw Error('offline'); } });
  const viewer = { includeGlobal: true, privateKeys: ['direct', 'pet'] };
  for (const [title, text] of [
    ['花茶', '我偏好茉莉花茶'],
    ['封面', '我们共同选了蓝绿色封面'],
    ['散步', '上次去散步去了木桥'],
    ['备忘', '下次一起学素描'],
  ]) memory.addMemory({ title, text, pinned: true, asyncEmbed: false });
  const cases = [
    ['记得我们上次的封面选了什么吗？', ['封面']],
    ['之前喝哪种花茶来着？', ['花茶']],
    ['今天有点累。', []],
    ['不想聊上次的封面了，记得那座木桥吗？', ['散步']],
    ['上次的散步和封面分别说了什么？', ['散步', '封面']],
    ['空气密度和温度有关吗？', []],
  ];
  for (const [query, expected] of cases) {
    const recalled = await memory.recall({ query, viewer, maxChars: 2200, limit: 8, deferHeatRecord: true });
    const gate = gateChatMemory(recalled, {}, { queryText: query, viewer });
    const reply = await runAgyChat({
      provider, cwd: dataDir, timeoutMs: 60000, maxRetries: 0,
      system: '只分析下面的虚构回忆闸门结果。返回 JSON {"mentions":["封面","花茶","散步","备忘"]}，只填正文里明确出现且与当前问题有关的标题。若没有就返回空数组。不要调用工具。',
      messages: [{ role: 'user', content: '当前问题：' + query + '\n可用回忆：' + (gate.text || '（没有）') }],
    });
    const answer = JSON.parse(reply.text.match(/\{[\s\S]*\}/)?.[0] || '{}');
    assert.deepEqual(answer.mentions.slice().sort(), expected.slice().sort(), query + ' / ' + reply.text);
    assert.deepEqual(gate.usedIds.length, expected.length, query);
    console.log(JSON.stringify({ model: provider.model, query, mentions: answer.mentions, passed: true }));
  }
} finally { cleanupTempDirs(); }
