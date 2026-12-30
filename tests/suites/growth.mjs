import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createGrowthJournal } from '../../src/growth-journal.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';

export async function registerGrowthTests(test) {
  await test('成长手记保留反思历史、经验依据和权限边界', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
    try {
      const j = createGrowthJournal(dataDir);
      const ask = { action: 'ask', question: '什么时候可以迁移经验？' };
      const { id } = j(ask);
      assert.equal(j(ask).id, id);
      assert.equal(j({ action: 'review', openOnly: true }).total, 1);
      const reflect = { action: 'reflect', id, source: '实验记录', counterexample: '条件不同', judgment: '先比条件', uncertainty: '样本少' };
      const { eventId } = j(reflect);
      assert(j(reflect).duplicate);
      assert.equal(j({ action: 'review', openOnly: true }).total, 0);
      const apply = { action: 'apply', id, situation: '重试', difference: '换了设备', outcome: '未复现' };
      assert.throws(() => j({ ...apply, basis: 'missing' }));
      j({ ...apply, basis: eventId });
      j({ ...reflect, judgment: '需要额外样本' });
      const events = createGrowthJournal(dataDir)({ action: 'review', id }).items[0].events;
      assert.equal(events[1].basis, events[0].id);
      assert.equal(events[2].judgment, '需要额外样本');
      const box = createAgentToolbox({ configStore: { dataDir, load: () => ({}) } });
      const shown = opts => box.buildToolboxPromptSection(opts).includes('growth_journal');
      assert(shown({scope:'direct'}) && shown({scope:'autonomous'}));
      assert(!shown({scope:'qq_group',isGroup:true}));
      assert(!shown({scope:'autonomous',cfg:{autonomous:{deskCreationAutoApproved:false}}}));
    } finally { fs.rmSync(dataDir, { recursive:true, force:true }); }
  });
}
