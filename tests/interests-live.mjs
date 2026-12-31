// Opt in to a read-only CLI check. The client supplies only the configured model and binary.
// Everything in the prompts is fictional. No model-generated action is executed.
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { runAgyChat } from '../src/agy-cli.mjs';
import { createInterestLoop } from '../src/interest-loop.mjs';
import { createLifeGoals } from '../src/life-goals.mjs';
import { createTaskLedger } from '../src/task-ledger.mjs';
import { createXiaojingDesk } from '../src/xiaojing-desk.mjs';
import { makeTempDir, testConfig, cleanupTempDirs } from './helpers/isolated-env.mjs';

if (!process.argv.includes('--live')) process.exit(0);
const cfg = JSON.parse(fs.readFileSync(path.resolve('data/config.json'), 'utf8'));
const useThinking = cfg.thinking?.enabled && cfg.thinking.applyToAutonomous !== false;
const id = useThinking && cfg.thinking.mode === 'provider' ? cfg.thinking.providerId : cfg.llm.activeProviderId;
const provider = cfg.llm.providers.find(p => p.id === id);
assert.equal(provider?.transport, 'agy-cli', '此实验只允许已配置的 agy-cli');
const dataDir = makeTempDir('xj-fictional-history-');
async function check(label, input, question, expected) {
  const content = JSON.stringify(input) + '\n' + question;
  assert.ok(!content.includes(dataDir));
  const out = await runAgyChat({ provider, timeoutMs: 90000, maxRetries: 0, cwd: dataDir,
    system: '虚构材料阅读测试。仅凭给出的资料回答，不能调用工具。只输出问题所要求的 JSON，未记录时用 null。不要补造经历。',
    messages: [{ role: 'user', content }],
  });
  const got = JSON.parse(out.text.match(/\{[\s\S]*\}/)?.[0] || '{}');
  assert.deepEqual(got, expected, label + ' / ' + JSON.stringify(got));
  console.log(JSON.stringify({ label, model: provider.model, passed: true }));
}
try {
  const configStore = testConfig(dataDir, { explore: { enabled: false } });
  const desk = createXiaojingDesk({ dataDir });
  let time = Date.parse('2026-03-01T15:51:00Z');
  const loop = createInterestLoop({ configStore, desk, clock: () => new Date(time) });
  function event(action, detail, origin = 'timer') {
    time += 6 * 60000;
    loop.reflectInterest({ action, topic: '折纸灯罩', detail }, { origin });
  }
  event('question', '怎样让纸透光');
  event('like', '喜欢透明的质感');
  event('pause', '暂时想做其他事', 'manual');
  await check('pause', loop.interestPage({ topic: '折纸灯罩' }),
    '她现在还在继续这个兴趣吗？有没有留下已完成的作品记录？用布尔值回答 {"continuing":true,"artifact":true}',
    { continuing: false, artifact: false });
  event('revisit', '想从纸张厚度再试一次');
  event('change', '现在更想看阴影与层次');
  await check('revisit', loop.interestPage({ topic: '折纸灯罩' }),
    '按时间判断，她现在还搁置吗？最近想看什么？照抄相应的整句。{"paused":true,"latest":"原句"}',
    { paused: false, latest: '现在更想看阴影与层次' });

  const taskLedger = createTaskLedger({ dataDir, desk });
  const goals = createLifeGoals({ dataDir, taskLedger });
  const group = [];
  for (const name of ['树叶', '纸桥', '花灯']) {
    const file = name + '/草稿.md';
    desk.writeFile(file, '第一版');
    const artifacts = [...Array.from({ length: 18 }, (_, i) => '历史/旧稿' + i + '.txt'), file];
    group.push(goals.createGoal({ title: '继续上次自主活动', checkpoint: {
      artifacts, stepSummary: '尝试多次。'.repeat(130), nextAction: '继续核对' + name,
    } }, { outputs: [file] }));
  }
  const brief = goals.buildGoalsPromptBlock({ goals: group, maxChars: 400 });
  for (const g of group) assert.ok(brief.includes(g.id));
  await check('project-selection', brief,
    '要继续纸桥这项，请写出唯一完整项目编号和对应最新文件的相对路径。{"id":"编号","file":"路径"}',
    { id: group[1].id, file: '纸桥/草稿.md' });
  desk.writeFile('纸桥/草稿.md', '第二版');
  const changed = goals.buildGoalsPromptBlock({ goals: [group[1]] });
  await check('changed-output', changed,
    '纸桥的草稿版本能否视为和上次完全一致？下一步原话是什么？{"unchanged":true,"next":"原句"}',
    { unchanged: false, next: '继续核对纸桥' });
} finally { cleanupTempDirs(); }
