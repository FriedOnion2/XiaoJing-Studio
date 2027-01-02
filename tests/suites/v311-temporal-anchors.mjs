import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createTraceHub } from '../../src/trace.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import { formatTemporalSpan, isTemporalQuery, normalizeTemporalAnchors } from '../../src/memory-v2.mjs';

export async function registerV311TemporalAnchorsTests(test) {
  await test('v311: normalizeTemporalAnchors 跨日保留顺序、限长与体积上限', () => {
    const res = normalizeTemporalAnchors([
      { at: '2026-12-31T16:10:00.000Z', cue: '事件B：改成周六下午去看海洋展' },
      { at: '2026-12-31T15:50:00.000Z', cue: '事件A：确定周末去看展' },
      { at: '2027-01-01T05:00:00.000Z', cue: '事件C：顺便买票' },
    ]);
    assert.equal(res.temporalAnchors.length, 3);
    assert.equal(res.temporalAnchors[0].day, '2026-12-31');
    assert.equal(res.temporalAnchors[1].day, '2027-01-01');
    assert.ok(res.temporalAnchors[0].cue.includes('事件A'));
    assert.ok(res.temporalAnchors[1].cue.includes('事件B'));
    assert.equal(formatTemporalSpan(res.eventSpan), '2026-12-31~2027-01-01');
    assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') <= 450);
    assert.equal(isTemporalQuery('哪件事先发生'), true);
    assert.equal(isTemporalQuery('今天吃什么火锅'), false);
  });

  await test('v311: 跨午夜睡眠整合保留事件时间索引，时间提问展开先后顺序且遗忘零泄露', async () => {
    const dir = makeTempDir('v311-temp-');
    try {
      const cfg = testConfig(dir);
      const trace = createTraceHub({ dataDir: dir });
      const mem = createMemoryEngine(cfg, trace);
      const lc = createMemoryLifecycle({ dataDir: dir, configStore: cfg, memoryEngine: mem, traceHub: trace });

      // 构造两条跨午夜（上海 2026-12-31 23:50 与 2027-01-01 00:10）的暂存对话
      const stagingFile = path.join(dir, 'memory-staging.json');
      fs.writeFileSync(stagingFile, JSON.stringify({
        items: [
          {
            id: 'stg-a',
            at: '2026-12-31T15:50:00.000Z',
            title: '约定去看鲸鱼展',
            text: '老爹说：先去买了海洋馆门票',
            quote: '先去买了海洋馆门票',
            visibility: 'private', platform: 'cross', scopeKey: 'direct',
            trustLevel: 'high', sourceKind: 'direct_studio', score: 75,
          },
          {
            id: 'stg-b',
            at: '2026-12-31T16:10:00.000Z',
            title: '改约咖啡馆',
            text: '老爹说：后来改去海边咖啡馆聊',
            quote: '后来改去海边咖啡馆聊',
            visibility: 'private', platform: 'cross', scopeKey: 'direct',
            trustLevel: 'high', sourceKind: 'direct_studio', score: 76,
          },
        ],
      }, null, 2), 'utf8');

      const res = await lc.consolidateStaging({ useLlm: false, force: true });
      assert.equal(res.promoted, 2);

      const tl = mem.getTimeline({ limit: 10 });
      assert.equal(tl.items.length, 1);
      const item = tl.items[0];
      assert.ok(item.eventSpan && Date.parse(item.eventSpan.startAt) < Date.parse(item.eventSpan.endAt));
      assert.equal(item.temporalAnchors.length, 2);
      assert.equal(item.temporalAnchors[0].day, '2026-12-31');
      assert.equal(item.temporalAnchors[1].day, '2027-01-01');

      const viewer = { includeGlobal: true, privateKeys: ['direct'] };
      // 1) 普通非时间查询：不展开 cue 锚点
      const normalRecall = await mem.recall({ query: '买海洋馆门票的事情', viewer, localOnly: true });
      assert.ok(normalRecall.text.includes('2026-12-31~2027-01-01'), `应包含跨日标签: ${normalRecall.text}`);
      assert.equal(normalRecall.text.includes('时间锚点：'), false);

      // 2) 时间先后查询：展开按时间升序的锚点（A 在 B 前）
      const tempRecall = await mem.recall({ query: '海洋馆和咖啡馆哪件事先发生', viewer, localOnly: true });
      assert.ok(tempRecall.text.includes('时间锚点：'), `应展开时间锚点: ${tempRecall.text}`);
      const posA = tempRecall.text.indexOf('2026-12-31');
      const posB = tempRecall.text.indexOf('2027-01-01', posA + 1);
      assert.ok(posA >= 0 && posB > posA, `应按时间升序展示锚点: ${tempRecall.text}`);

      // 3) 遗忘后彻底脱敏：getTimeline 与 recall 均不得泄露 cue
      mem.updateMemoryAction(item.id, 'forget');
      const afterTl = mem.getTimeline({ status: 'all', limit: 10 });
      const forgotten = afterTl.items.find((x) => x.id === item.id);
      assert.equal(forgotten.title, '（已遗忘）');
      assert.deepEqual(forgotten.temporalAnchors, []);
      assert.equal(forgotten.eventSpan, null);
      const afterRecall = await mem.recall({ query: '哪件事先发生', viewer, localOnly: true });
      assert.equal(afterRecall.text.includes('海洋馆门票'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
