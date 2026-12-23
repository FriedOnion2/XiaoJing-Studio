import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testConfig } from '../helpers/isolated-env.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createMemoryLifecycle } from '../../src/memory-lifecycle.mjs';
import {
  disambiguateTemporalText,
  formatProvenanceStamp,
  planMemoryRecallBudget,
  searchVideoResources,
} from '../../src/memory-v2.mjs';
import { executeProactiveLookup, parseProactiveDirectives } from '../../src/proactive-search.mjs';
import { createTraceHub } from '../../src/trace.mjs';
import { createVideoWatchService } from '../../src/video-watch.mjs';

function makeMockFfmpegSpawn() {
  return (bin, args = []) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      if (String(bin).includes('ffprobe')) {
        child.stdout.emit('data', Buffer.from('95.2\n'));
        child.emit('close', 0);
        return;
      }
      const outPath = args[args.length - 1];
      if (outPath && outPath.endsWith('.wav')) {
        fs.writeFileSync(outPath, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(1600, 1)]));
      } else if (outPath && outPath.endsWith('.png')) {
        fs.writeFileSync(outPath, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(3000, 2)]));
      }
      child.emit('close', 0);
    });
    return child;
  };
}

export async function registerVideoWatchAndMemoryV2Tests(test) {
  await test('video-watch: 本地视频 ffmpeg 3×3分镜 + 8096 ASR 转写 + MIRIX 视频资源索引与群聊隔离', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-vidwatch-'));
    try {
      const store = testConfig(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const sampleMp4 = path.join(tmp, 'whale-fall.mp4');
      fs.writeFileSync(sampleMp4, Buffer.alloc(4096, 3));

      let asrCalls = 0;
      let visCalled = false;
      const watcher = createVideoWatchService({
        dataDir: tmp,
        traceHub: trace,
        ffmpegBin: 'mock-ffmpeg',
        ffprobeBin: 'mock-ffprobe',
        spawnImpl: makeMockFfmpegSpawn(),
        fetchImpl: async (url) => {
          if (String(url).endsWith('/health')) return Response.json({ ok: true, ready: true });
          if (String(url).endsWith('/v1/audio/transcriptions')) {
            asrCalls += 1;
            return Response.json({ ok: true, text: `第${asrCalls}段口播：1988年夏威夷鲸落数据并不适用于强洋流海域`, engine: 'whisper-turbo' });
          }
          return new Response('', { status: 404 });
        },
        visionEngine: {
          describeImages: async ({ localFiles }) => {
            visCalled = Array.isArray(localFiles) && localFiles.length === 1;
            return { ok: true, model: 'mock-vis', description: '深海探测器拍摄的鲸骨与盲鳗群落演替对比图' };
          },
        },
      });

      const res = await watcher.watchLocalVideo(sampleMp4, { title: '深海鲸落生态科普', sourceId: 'BV18pyMzvEVu' });
      assert.equal(res.ok, true);
      assert.equal(visCalled, true);
      assert.ok(asrCalls >= 2, `预期按45秒分段多次转写，实际 ${asrCalls}`);
      assert.ok(res.transcript.includes('[00:00]') && res.transcript.includes('1988年夏威夷鲸落'));
      assert.ok(res.resourceId);

      // 回归：超长截断流按实测文件时长钳制分片，且尾部单段失败不丢弃前段已转写口播
      const seekStarts = [];
      let segIdx = 0;
      const truncatedWatcher = createVideoWatchService({
        dataDir: tmp,
        traceHub: trace,
        ffmpegBin: 'mock-ffmpeg',
        ffprobeBin: 'mock-ffprobe',
        spawnImpl: (bin, args = []) => {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          process.nextTick(() => {
            if (String(bin).includes('ffprobe')) {
              child.stdout.emit('data', Buffer.from('120.0\n'));
              child.emit('close', 0);
              return;
            }
            const ssIdx = args.indexOf('-ss');
            if (ssIdx >= 0) seekStarts.push(Number(args[ssIdx + 1]));
            segIdx += 1;
            const outPath = args[args.length - 1];
            if (segIdx >= 2) {
              child.stderr.emit('data', Buffer.from('truncated m4s tail'));
              child.emit('close', 1);
              return;
            }
            if (outPath?.endsWith('.wav')) fs.writeFileSync(outPath, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(1600, 1)]));
            child.emit('close', 0);
          });
          return child;
        },
        fetchImpl: async (url) => {
          if (String(url).endsWith('/health')) return Response.json({ ok: true, ready: true });
          if (String(url).endsWith('/v1/audio/transcriptions')) return Response.json({ ok: true, text: '前段口播保留成功' });
          return new Response('', { status: 404 });
        },
      });
      const truncAsr = await truncatedWatcher.transcribeAudioVia8096(sampleMp4, { durationSec: 4305 });
      assert.equal(truncAsr.ok, true);
      assert.ok(truncAsr.transcript.includes('前段口播保留成功'));
      assert.ok(seekStarts.every((s) => s <= 120), `不应越过实测120s时长，实际 ${seekStarts}`);

      // MIRIX 资源索引检索 + memory.recall 私域可见、群聊硬隔离
      const hits = searchVideoResources(tmp, '鲸落视频里1988年数据咋说的');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].sourceId, 'BV18pyMzvEVu');

      const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
      mem.addMemory({ title: '鲸落讨论', text: '聊过深海鲸落与海洋雪比例', visibility: 'private', scopeKey: 'pet', sourceKind: 'owner_chat', asyncEmbed: false });
      const privRec = await mem.recall({ query: '前几天看那个鲸落视频里1988年数据咋说的', viewer: { privateKeys: ['pet'] } });
      assert.ok(privRec.text.includes('MIRIX 资源回溯') && privRec.text.includes('1988年夏威夷鲸落'));
      const grpRec = await mem.recall({ query: '鲸落视频里1988年数据', viewer: { groupId: '856688211' } });
      assert.ok(!grpRec.text.includes('MIRIX 资源回溯'), '群聊严禁穿透私域视频资源记忆');

      // WATCH_VIDEO 指令仅主人私聊放行，群聊拦截
      const parsed = parseProactiveDirectives(`[[WATCH_VIDEO: ${sampleMp4}]]`, 2);
      assert.equal(parsed[0]?.kind, 'watch_video');
      const grpRes = await executeProactiveLookup({ directive: parsed[0], channel: 'qq_group', allowBrowser: true, videoWatcher: watcher });
      assert.equal(grpRes.text, '');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('memory-v2: SimpleMem 绝对时间消歧、3档意图自适应召回与 Agent Zero 双时间线标注', async () => {
    const refMs = Date.parse('2026-12-19T04:00:00Z'); // 北京时间 2026-12-19 12:00
    const dis = disambiguateTemporalText('昨晚抓维基翻车了，今早才修好，前天还查了群消息', refMs);
    assert.ok(dis.includes('昨晚(2026-12-18)') && dis.includes('今早(2026-12-19)') && dis.includes('前天(2026-12-17)'));
    // 幂等性：已带日期的不重复套壳
    assert.equal(disambiguateTemporalText(dis, refMs), dis);

    assert.equal(planMemoryRecallBudget('好的').tier, 'light');
    assert.equal(planMemoryRecallBudget('好的').enablePpr, false);
    assert.equal(planMemoryRecallBudget('还记得上次那个鲸落视频里讲了什么吗').tier, 'deep');
    assert.equal(planMemoryRecallBudget('还记得上次那个鲸落视频里讲了什么吗').enablePpr, true);

    assert.equal(formatProvenanceStamp('2026-12-12T14:20:00Z', refMs), '12-12·7天前');
    assert.equal(formatProvenanceStamp('2026-12-18T14:20:00Z', refMs), '12-18·昨天');

    // openLoops 必须显式标出真实日期避免“把旧待办说成昨晚”
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-prov-'));
    try {
      const store = testConfig(tmp);
      const trace = createTraceHub({ dataDir: tmp });
      const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
      const lc = createMemoryLifecycle({ configStore: store, memoryEngine: mem, llmEngine: null, traceHub: trace });
      lc.addOpenLoop({ text: '旧超时待办测试' });
      const block = lc.buildOpenLoopsBlock({ maxChars: 400 });
      assert.ok(block.includes('切勿把数天前遗留说成“昨晚”') && /\[\d{2}-\d{2}·今天\]/.test(block));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await test('memory-v2: A-MEM 卡片盒双向演化反向更新旧记忆且严守低信任不改高信任红线', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-amem-'));
    try {
      const store = testConfig(tmp);
      const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
      const oldHigh = mem.addMemory({
        title: 'Ado 歌手偏好',
        text: '老爹很喜欢 Ado 的现场唱功和黑铁笼舞台设计',
        tags: ['Ado'],
        visibility: 'private',
        scopeKey: 'pet',
        sourceKind: 'owner_chat',
        asyncEmbed: false,
      });

      // 1) 低信任外源新知绝不能反向修改高信任私域记忆
      const lowExt = mem.addMemory({
        title: 'Ado 外源网页新闻',
        text: 'Ado 举办 Hibana 世巡并发行黑铁笼现场专辑',
        tags: ['Hibana', '外部标签'],
        visibility: 'private',
        scopeKey: 'pet',
        sourceKind: 'web_explore',
        asyncEmbed: false,
      });
      assert.equal(lowExt.amemEvolved, 0, '低信任外源新知严禁反向演化高信任记忆');

      // 2) 高信任新记忆应自动反向演化旧的高信任相关记忆（合并标签并追加 contextNotes）
      const newHigh = mem.addMemory({
        title: 'Ado 2026 新专讨论',
        text: '今天和老爹又聊到 Ado 现场唱功、黑铁笼舞台以及新单曲 Vivarium',
        tags: ['Vivarium'],
        visibility: 'private',
        scopeKey: 'pet',
        sourceKind: 'owner_chat',
        asyncEmbed: false,
      });
      assert.ok(newHigh.amemEvolved >= 1, `高信任相关新知应反向演化旧记忆，实际 ${newHigh.amemEvolved}`);
      const rec = await mem.recall({ query: 'Ado 黑铁笼舞台', viewer: { privateKeys: ['pet'] }, adaptiveBudget: false });
      assert.ok(rec.text.includes('关联演化') && rec.text.includes('Ado 2026 新专讨论'), `召回结果应体现 A-MEM 反向演化附注，实际：${rec.text}`);
      assert.ok(oldHigh.id);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
}
