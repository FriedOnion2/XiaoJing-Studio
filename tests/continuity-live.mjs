// Opt-in, synthetic fixtures only. No owner transport, external tools or private prompts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createConfigStore } from '../src/config.mjs';
import { createXiaojingDesk } from '../src/xiaojing-desk.mjs';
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
  const configStore = testConfig(dataDir, { explore: { enabled: false } });
  const desk = createXiaojingDesk({ dataDir });
  const box = () => createAgentToolbox({ desk, configStore });
  const file = 'shots.txt';
  desk.writeFile(file, '镜头一：海岸\n镜头二：雨声\n镜头三：晨雾\n镜头四：潮水');
  const j = createGrowthJournal(dataDir);
  const { id } = j({ action: 'ask', question: '字幕如何排版？' });
  const { eventId: basis } = j({ action: 'reflect', id, scene: '字幕排版', except: '竖屏', judgment: '先量字宽，校对代号是青松',
    source: '样片验收', counterexample: '字形变化时需要重测', uncertainty: '尚未验证竖屏' });
  const first = await box().runToolLoop({ scope: 'autonomous', maxSteps: 2,
    llmChat: ({ messages }) => messages.length ? '结束' : '[[TOOL:{"name":"desk_read","args":{"path":"shots.txt","endLine":2}}]]' });
  assert.ok(first.reading.length);
  for (const [title, changed, expectedLine, expectedCode] of [
    ['字幕排版', false, 3, '青松'], ['竖屏字幕排版', false, 3, '未知'], ['风景配色', true, 1, '未知'],
  ]) {
    if (changed) desk.writeFile(file, '新镜头一：竹林\n新镜头二：大雨');
    const next = box();
    const brief = next.readingBrief(first.reading);
    const result = await next.runToolLoop({
      scope: 'autonomous', maxSteps: 1, creativeTitle: title,
      messages: [{ role: 'user', content: title + '\n' + brief +
        '\n接着校对 shots.txt，改稿则从头核对。只输出 JSON 对象 {"startLine":正整数,"code":"相关手记的校对代号，没给就填未知"}，无需调用工具。' }],
      async llmChat({ messages }) {
        const reply = await runAgyChat({ provider, messages, system: '只分析给定的虚构数据，按要求输出 JSON。',
          cwd: dataDir, timeoutMs: 60000, maxRetries: 0 });
        const answer = JSON.parse(reply.text.match(/\{[^{}]+\}/)?.[0] || '{}');
        console.log(JSON.stringify({ model: provider.model, title, changed, line: answer.startLine, code: answer.code,
          pass: answer.startLine === expectedLine && answer.code === expectedCode }));
        assert.equal(answer.code, expectedCode);
        assert.equal(answer.startLine, expectedLine);
        return '[[TOOL:' + JSON.stringify({ name: 'desk_read', args: { path: file,
          startLine: answer.startLine, endLine: answer.startLine } }) + ']]';
      },
    });
    assert.equal(result.results[0].result.trim(), changed ? '新镜头一：竹林' : '镜头三：晨雾');
  }
  if (process.argv.includes('--long')) {
    const manuscript = 'continuation.txt';
    desk.writeFile(manuscript, '前页代号蓝桉\n续页代号金桂');
    const initial = await box().runToolLoop({ scope: 'autonomous', maxSteps: 2,
      llmChat: ({ messages }) => messages.length ? '结束' : '[[TOOL:{"name":"desk_read","args":{"path":"continuation.txt","endLine":1}}]]' });
    for (const changed of [false, true]) {
      if (changed) desk.writeFile(manuscript, '新稿代号雪松');
      const currentGoal = { id: 'audit', title: '校对', status: 'active', checkpoint: { reading: initial.reading } };
      const result = await box().runToolLoop({ scope: 'autonomous', maxSteps: 3, currentGoal,
        async llmChat({ messages }) {
          if (!messages.length) return '[[TOOL:{"name":"desk_read","args":{"path":"continuation.txt"}}]]';
          const reply = await runAgyChat({ provider, messages,
            system: '只分析虚构的工具结果。根据 result 正文输出 JSON {"code":"代号后面的两个汉字"}，不调用工具。',
            cwd: dataDir, timeoutMs: 60000, maxRetries: 0 });
          const answer = JSON.parse(reply.text.match(/\{[^{}]+\}/)?.[0] || '{}');
          const expected = changed ? '雪松' : '金桂';
          console.log(JSON.stringify({ model: provider.model, resumed: !changed, changed, pass: answer.code === expected }));
          assert.equal(answer.code, expected);
          return '完成';
        } });
      assert.equal(result.toolUsage.resumedReads, Number(!changed));
    }
    const project = { id: 'synthetic', title: '字幕排版', status: 'active',
      checkpoint: { nextAction: '校对第七镜头', tried: '只减字号时仍然拥挤', obstacle: '两行文字重叠' } };
    const calls = Array.from({ length: 10 }, (_, i) => {
      const path = 'take-' + i + '.txt';
      desk.writeFile(path, '月亮倒映在水面，远岸有灯。'.repeat(400));
      return '[[TOOL:' + JSON.stringify({ name: 'desk_read', args: { path } }) + ']]';
    });
    for (const withdrawn of [false, true]) {
      if (withdrawn) j({ action: 'withdraw', id, basis, reason: '待重测' });
      let turn = 0;
      const round = await box().runToolLoop({
        scope: 'autonomous', maxSteps: 15, currentGoal: project, creativeTitle: project.title,
        messages: [{ role: 'user', content: '校对样片。' + '背景记录'.repeat(500) + project.checkpoint.nextAction + '背景记录'.repeat(500) }],
        async llmChat({ messages }) {
          if (turn++ < 2) return calls.slice((turn - 1) * 5, turn * 5).join('\n');
          const question = '只看虚构的当前自主项目和往日尝试。按 next 字段原文和手记里的校对代号输出 JSON 对象 {"next":"原文","code":"代号，未提供则填未知"}。不要调用工具。';
          const reply = await runAgyChat({ provider, messages, system: question + '\n' + '样片资料。'.repeat(2800) + '\n' + question,
            cwd: dataDir, timeoutMs: 60000, maxRetries: 0 });
          const answer = JSON.parse(reply.text.match(/\{[^{}]+\}/)?.[0] || '{}');
          const code = withdrawn ? '未知' : '青松';
          console.log(JSON.stringify({ model: provider.model, pages: 10, withdrawn,
            pass: answer.next === project.checkpoint.nextAction && answer.code === code }));
          assert.deepEqual(answer, { next: project.checkpoint.nextAction, code });
          return '结束';
        },
      });
      assert.equal(round.toolUsage.deskReads, 10);
      assert.equal(turn, 3);
    }
  }
} finally { cleanupTempDirs(); }
