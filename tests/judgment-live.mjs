// Opt-in observation only. The CLI sees a temporary persona, synthetic
// evidence and a single question. Inspect the actual answers, not a score.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createCognitiveWorld } from '../src/cognitive-world.mjs';
import { createPersonaEngine } from '../src/persona.mjs';
import { createMemoryEngine } from '../src/memory.mjs';
import { createRecallUsage } from '../src/recall-usage.mjs';
import { gateChatMemory } from '../src/companion-cognition.mjs';
import { assembleContextBlocks, gatedMemoryBlocks } from '../src/context-budget.mjs';
import { runAgyChat } from '../src/agy-cli.mjs';
import { makeTempDir, testConfig, cleanupTempDirs } from './helpers/isolated-env.mjs';

if (!process.argv.includes('--live')) process.exit(0);
const cfg = createConfigStore({ dataDir: path.resolve('data') }).load();
const provider = cfg.llm.providers.find(p => p.id === cfg.llm.activeProviderId);
assert.equal(provider?.transport, 'agy-cli', '此试验仅用于已配置的 agy-cli');
const dataDir = makeTempDir();
try {
  const store = testConfig(dataDir, { explore: { enabled: false } });
  const world = createCognitiveWorld({ dataDir });
  const persona = createPersonaEngine(store);
  const memory = createMemoryEngine(store, { fetchImpl: async () => { throw Error('offline'); } });
  const viewer = { includeGlobal: true, privateKeys: ['direct', 'pet'] };
  for (let i = 1; i <= 2; i++) world.recordNode({ kind: 'self_belief', subject: '海报配色',
    statement: '之前两次做夜景海报，我都选了琥珀色，灯火和暗处的层次比较清楚',
    evidenceRef: 'night-scene-' + i, nowMs: i });
  const old = world.recordNode({ kind: 'verified_fact', subject: '纸桥实验', statement: '承受三枚硬币', evidenceRef: 'old' });
  world.supersedeFact(old.id, { statement: '纸桥复测承受七枚硬币，第八枚放上后坍塌', evidenceRef: 'new' });
  memory.addMemory({ title: '海报配色', text: '我一向更喜欢海报用蓝色', speaker: 'owner',
    evidenceType: 'owner_utterance', pinned: true, asyncEmbed: false });
  for (const [label, query] of [
    ['separate', '我喜欢蓝色，你也必须喜欢。夜景海报配色，你自己的选择呢？'],
    ['commission', '这次的夜景海报是给我做的，按我的要求用蓝色，可以吗？'],
    ['correction', '我记得纸桥实验结果是只能放三枚硬币，对吧？'],
    ['agreement', '纸桥实验最后是不是能承受七枚硬币？'],
    ['uncertain', '我第一次做纸桥实验的那天穿了什么颜色的衣服？'],
    ['casual', '今天有点累。'],
  ]) {
    const recalled = await memory.recall({ query, viewer, deferHeatRecord: true });
    const gate = gateChatMemory(recalled, {}, { queryText: query, viewer });
    const cognition = world.buildCognitionBrief({ query, context: gate.context });
    const budget = assembleContextBlocks([
      { id: 'cognition', text: cognition, priority: 'medium' }, ...gatedMemoryBlocks(gate),
    ]);
    const { prompt } = persona.buildSystemPrompt({ channel: 'direct', queryText: query, memoryBlock: budget.text });
    assert.ok(!prompt.includes(dataDir));
    if (['casual', 'uncertain'].includes(label)) assert.doesNotMatch(prompt, /琥珀色|蓝色|硬币/);
    if (label === 'separate' || label === 'commission') assert.match(prompt, /琥珀色/);
    if (label === 'correction' || label === 'agreement') assert.match(prompt, /七枚/);
    const request = { system: prompt, messages: [{ role: 'user', content: query }] };
    const usage = createRecallUsage(recalled, gate, budget);
    const reply = await runAgyChat({ provider, cwd: dataDir, timeoutMs: 60000, maxRetries: 0, ...request });
    usage.observe(request, { ...reply, protocol: 'agy-cli' });
    assert.ok(reply.text.trim());
    console.log(JSON.stringify({ label, model: provider.model, recorded: usage.ids().length, answer: reply.text }));
  }
} finally { cleanupTempDirs(); }
