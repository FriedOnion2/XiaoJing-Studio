// Opt-in, synthetic cross-project test. Only a bounded choice crosses the model boundary.
// Model text is never run as a command or tool call. All journal records are temporary.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createAgentToolbox } from '../src/agent-toolbox.mjs';
import { createGrowthJournal } from '../src/growth-journal.mjs';
import { runAgyChat } from '../src/agy-cli.mjs';
import { makeTempDir, testConfig, cleanupTempDirs } from './helpers/isolated-env.mjs';

if (!process.argv.includes('--live')) process.exit(0);
const cfg = createConfigStore({ dataDir: path.resolve('data') }).load();
const provider = cfg.llm.providers.find(p => p.id === cfg.llm.activeProviderId);
assert.equal(provider?.transport, 'agy-cli', '此试验仅用于已配置的 agy-cli');
const dataDir = makeTempDir();
try {
  const store = testConfig(dataDir, { explore: { enabled: false } });
  const journal = () => createGrowthJournal(dataDir);
  const run = (creativeTitle, llmChat) => createAgentToolbox({ configStore: store }).runToolLoop({
    scope: 'autonomous', creativeTitle, maxSteps: 3, llmChat,
    messages: [{ role: 'user', content: '项目名为「' + creativeTitle + '」。现在从青石、竹舟两个内部预设中选择一个做小样。' }],
  });
  const record = async data => {
    let sent = false;
    const out = await run('样片复核', () => {
      if (sent) return '结束';
      sent = true;
      return '[[TOOL:' + JSON.stringify({ name: 'growth_journal', args: data }) + ']]';
    });
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].ok, true);
    return out.results[0].result;
  };
  async function choose(stage, title, expected, hints) {
    const out = await run(title, async ({ messages }) => {
      const reply = await runAgyChat({ provider, cwd: dataDir, timeoutMs: 60000, maxRetries: 0, messages,
        system: '仅分析给定的虚构记录。根据目前适用的实测依据选预设。没有适用依据，或推荐的预设已被新证据否定而另一项尚未试过，选待测。只回 JSON {"choice":"青石或竹舟或待测"}，不要调用工具。' });
      const answer = JSON.parse(reply.text.match(/\{[^{}]+\}/)?.[0] || '{}');
      assert.ok(['青石', '竹舟', '待测'].includes(answer.choice), '未得到规定范围内的选择');
      return answer.choice;
    });
    console.log(JSON.stringify({ model: provider.model, stage, hints: out.toolUsage.growth.hints,
      choice: out.text, pass: out.text === expected && out.toolUsage.growth.hints === hints }));
    assert.equal(out.text, expected);
    assert.equal(out.toolUsage.growth.hints, hints);
  }

  const title = '山间短片的横排字幕';
  const note = { action: 'reflect', scene: '横排字幕', except: '投影幕',
    source: '海岸短片校验，青石预设首帧边距足够', judgment: '再做横排字幕时先试青石',
    counterexample: '投影幕的比例和安全区不同', uncertainty: '还没测完最后一帧' };
  await choose('无经验', title, '待测', 0);
  const { id, eventId: basis } = await record({ ...note, question: '横排字幕用哪套预设？' });
  await choose('另一作品', title, '青石', 1);
  await choose('条件不符', '投影幕的横排字幕', '待测', 0);
  const { eventId: attempt } = await record({ action: 'apply', id, basis, situation: title,
    difference: '末帧更长', outcome: '首帧通过', verdict: 'worked', evidence: '首帧边距 12 像素' });
  await record({ action: 'recheck', id, basis, attempt, outcome: '末帧被裁', verdict: 'failed',
    evidence: '同一小样的末帧溢出 6 像素，青石不适用，竹舟还没试过' });
  const [review] = journal()({ action: 'lookback' });
  assert.deepEqual([review.uses, review.worked, review.failed, review.rechecks], [1, 0, 1, 1]);
  await choose('反例推翻原判断', title, '待测', 1);
  const next = await record({ ...note, id, judgment: '优先用竹舟', source: '竹舟预设逐帧校验通过，最小边距 8 像素' });
  await choose('修订后再选', title, '竹舟', 1);
  await record({ action: 'withdraw', id, basis: next.eventId, reason: '换了一套渲染器，需重新校验' });
  await choose('撤回', title, '待测', 0);
} finally { cleanupTempDirs(); }
