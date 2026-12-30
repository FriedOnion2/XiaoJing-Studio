import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCreativeStudio } from '../../src/creative-studio.mjs';
import { createHeavyScheduler } from '../../src/background-worker.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';

export async function gradeWorker(kind, dataDir) {
  const desk = createXiaojingDesk({ dataDir });
  if (kind === 'worker-library') {
    const file = 'papers/zotero-library.json';
    desk.writeFile(file, '[{"title":"保留"}');
    await assert.rejects(createCreativeStudio({ desk }).manageZotero({ action: 'add', item: { title: '新论文' } }), /JSON 损坏/);
    return assert.equal(desk.readFile(file), '[{"title":"保留"}');
  }
  if (kind === 'worker-lock') {
    const lock = createHeavyScheduler(), order = [];
    let active = 0;
    const run = (id, autonomous, signal) => lock.run(async () => {
      assert.equal(++active, 1);
      order.push(id);
      await new Promise(resolve => setImmediate(resolve));
      active--;
    }, { autonomous, signal });
    const controller = new AbortController();
    const all = Promise.all([run(1, true), run(3, true), run(2, false),
      assert.rejects(run(4, false, controller.signal), { name: 'AbortError' })]);
    controller.abort();
    await all;
    return assert.deepEqual(order, [1, 2, 3]);
  }
  const toolbox = createAgentToolbox({ desk, configStore: { dataDir, load: () => ({}) },
    creativeStudio: { runBlender: () => ({ ok: false, stderr: 'Traceback: missing mesh' }) } });
  const call = (name, args = {}) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
  const write = call('desk_write', { path: 'fix.py', content: 'pass' });
  let summary, round = 0;
  const loop = (text, maxSteps) => toolbox.runToolLoop({ scope: 'qq_owner_private', maxSteps,
    llmChat: async ({ messages }) => {
      if (!round++) return text;
      summary = messages.at(-1).content;
      return '好了 [[SEND_IMAGE: old.png]]';
    } });
  if (kind === 'worker-stall') {
    const result = await loop((call('blender_run') + write).repeat(3), 8);
    assert.equal(result.steps, 5);
    assert.equal(result.stalled, true);
    assert.equal(result.toolUsage.stopReason, 'tool_error');
    assert.equal(result.budgetExhausted, false);
    assert.equal(result.results.filter(row => row.name === 'blender_run' && !row.ok).length, 3);
    assert.match(summary, /同一工具连续三次报错/);
    return assert.doesNotMatch(summary, /步数已满/);
  }
  assert.equal(kind, 'worker-image');
  desk.writeFile('old.png', 'old');
  const old = new Date(Date.now() - 30000);
  fs.utimesSync(desk.resolveSafePath('old.png'), old, old);
  const result = await loop(write, 1);
  assert.equal(result.latestImg, '');
  assert.match(summary, /步数已满/);
  assert.doesNotMatch(result.text, /old\.png/);
  assert.doesNotMatch(summary, /old\.png/);
}
