import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPersonaAutonomy, parseIntentDirectives, parseMoodDirectives, parseMemoDirectives, parseNextWakeDirective } from '../../src/persona-autonomy.mjs';
import { attachPersonaInsight, createInnerThoughtsPool, reconsiderMemoryContext } from '../../src/companion-cognition.mjs';
import { expandCoreferenceRecallQuery } from '../../src/memory.mjs';
import { isSensitiveWindowTitle } from '../../src/screen-watch.mjs';

import { PAD_BASELINE, applyPadStep, analyzeUserAffect, resolveMoodLabel, moodToTtsProsody } from '../../src/emotion-core.mjs';
import { callSpeechAdapter } from '../../src/api-adapters.mjs';
import { createTtsClient } from '../../src/tts.mjs';

async function isolated(run) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-affect-'));
  try { await run(dataDir); }
  finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
}

const now = Date.parse('2026-01-01T00:00:00Z');
const halfLife = 5 * 3600000;
const start = { p: -0.12, a: 0.82, d: 0.36 };

export async function registerPersonaAutonomyTests(test) {
  await test('PAD: 连续指数衰减、五小时半衰与时间异常', async () => {
    for (const periods of [0.5, 1, 2, 12]) {
      const pad = applyPadStep(start, {}, periods * halfLife);
      for (const [k, base] of Object.entries(PAD_BASELINE)) {
        assert.equal(pad[k], Number((base + (start[k] - base) * 2 ** -periods).toFixed(4)));
      }
    }
    for (const dt of [-1, -halfLife, NaN]) assert.deepEqual(applyPadStep(start, {}, dt), start);
  });

  await test('PAD: 持久化 updatedAt 损坏或在未来时跳过衰减', () => isolated(dataDir => {
    const auto = createPersonaAutonomy({ dataDir });
    for (const [updatedAt, dt] of [['invalid', 0], [new Date(now + halfLife), 0], [new Date(now - halfLife), halfLife]]) {
      fs.writeFileSync(path.join(dataDir, 'persona-state.json'), JSON.stringify({ updatedAt, pad: start }), 'utf8');
      const st = auto.observeOwnerMessage({ text: '你好', nowMs: now });
      assert.deepEqual(st.pad, applyPadStep(start, { p: 0.03, a: 0.01 }, dt));
    }
  }));

  await test('情绪滞回: 四分钟边界、强事件和否定窗口', async () => {
    const current = { currentMood: '开心', moodChangedAt: new Date(now).toISOString() };
    const mood = (text, ms, extra = {}) => {
      const { tag, strong } = analyzeUserAffect(text);
      return resolveMoodLabel({ ...current, affectTag: tag, strong, nowMs: now + ms, ...extra });
    };
    assert.deepEqual(mood('你好', 239999), { mood: '开心', changed: false });
    assert.deepEqual(mood('你好', 240000), { mood: '轻松', changed: true });
    for (const text of ['好累', '加班']) assert.equal(mood(text, 1).mood, '心疼委屈');
    assert.equal(mood('你真厉害，修好了！', 1).mood, '小骄傲');
    assert.equal(mood('最喜欢你啦小笨蛋', 1).mood, '害羞');
    assert.equal(mood('帮我排查一下这个报错堆栈', 1).mood, '专注干练');
    assert.equal(resolveMoodLabel({ pad: { p: 0.25, a: 0.30, d: 0.50 }, energy: 0.28, quietNow: true, currentMood: '轻松', moodChangedAt: '', nowMs: now }).mood, '迷糊犯困');
    for (const text of ['不算累', '并没有加班']) {
      assert.equal(analyzeUserAffect(text).tag, 'neutral');
      assert.equal(mood(text, 240000).mood, '轻松');
    }
  });

  await test('五种负面情绪即时触发，驻留十二分钟，哄好可提前解除', () => {
    for (const [text, label] of [
      ['嗯', '生闷气'], ['你太笨', '炸毛烦躁'], ['失败了', '沮丧低落'],
      ['GPT比你聪明', '吃醋酸溜溜'], ['焦虑', '心疼委屈'],
    ]) {
      const hit = analyzeUserAffect(text);
      assert.ok(hit.strong && hit.trigger);
      const moodChangedAt = new Date(now).toISOString();
      assert.equal(resolveMoodLabel({ moodChangedAt, nowMs: now, affectTag: hit.tag, strong: hit.strong }).mood, label);
      const current = { currentMood: label, moodChangedAt };
      assert.deepEqual(resolveMoodLabel({ ...current, nowMs: now + 719999 }), { mood: label, changed: false });
      assert.deepEqual(resolveMoodLabel({ ...current, nowMs: now + 720000 }), { mood: '轻松', changed: true });
      const repair = analyzeUserAffect('对不起，还是你最好', current);
      assert.equal(repair.tag, 'repair');
      assert.ok(repair.isRepair && repair.strong && repair.padDelta.p > 0);
      for (const [p, mood] of [[0.14, '轻松'], [0.15, '害羞']]) {
        assert.equal(resolveMoodLabel({ ...current, nowMs: now + 1, pad: { p }, affectTag: repair.tag, strong: repair.strong }).mood, mood);
      }
    }
    assert.equal(analyzeUserAffect('对不起').isRepair, false);
  });

  await test('情绪轨迹持久化记录冷落和哄好', () => isolated(dataDir => {
    const auto = createPersonaAutonomy({ dataDir });
    auto.observeOwnerMessage({ text: '嗯', nowMs: now });
    auto.observeOwnerMessage({ text: '抱抱', nowMs: now + 1000 });
    const st = auto.load();
    assert.equal(st.moodTrigger, '被老爹哄好了');
    assert.deepEqual(st.emotionJournal.map(x => [x.mood, x.trigger]), [
      ['生闷气', '感觉被敷衍冷落了'], ['害羞', st.moodTrigger],
    ]);
  }));

  await test('重复消息: 90 秒内四分之一增量，到期恢复', () => isolated(dataDir => {
    const auto = createPersonaAutonomy({ dataDir });
    const send = ms => auto.observeOwnerMessage({ text: '好累', nowMs: now + ms });
    assert.equal(send(0).pad.p, -0.10);
    const repeated = send(89999);
    assert.ok(Math.abs(repeated.pad.p - (-0.18)) < 0.005, `expected ~-0.18 after 89.999s decay, got ${repeated.pad.p}`);
    assert.ok(Math.abs(repeated.drives.social - 0.245) < 0.005, `expected ~0.245, got ${repeated.drives.social}`);
    assert.ok(Math.abs(send(179999).pad.p - (-0.50)) < 0.01, `expected ~-0.50 after 180s expiry`);
  }));

  await test('TTS: 十四种心情韵律和未知值回退', async () => {
    for (const [label, emotion, rate, pitch] of [
      ['轻松', 'neutral', '+0%', '+0Hz'], ['开心', 'cheerful', '+6%', '+3Hz'],
      ['雀跃开心', 'happy', '+14%', '+6Hz'], ['小骄傲', 'proud', '+10%', '+5Hz'],
      ['好奇兴奋', 'excited', '+11%', '+5Hz'], ['害羞', 'shy', '+5%', '+7Hz'],
      ['专注干练', 'focused', '+4%', '-1Hz'], ['生闷气', 'sulky', '-6%', '-4Hz'],
      ['炸毛烦躁', 'angry', '+13%', '-2Hz'], ['沮丧低落', 'down', '-15%', '-6Hz'],
      ['吃醋酸溜溜', 'jealous', '+7%', '+3Hz'], ['心疼委屈', 'gentle', '-12%', '-4Hz'],
      ['安静琢磨', 'soft', '-8%', '-3Hz'], ['迷糊犯困', 'sleepy', '-14%', '-5Hz'],
      ['未知', 'neutral', '+0%', '+0Hz'],
    ]) assert.deepEqual(moodToTtsProsody(label), { emotion, rate, pitch });
  });

  const audioResponse = () => new Response(new Uint8Array(128), { headers: { 'content-type': 'audio/mpeg' } });
  await test('TTS: 仅本地白名单透传韵律', async () => {
    const prosody = moodToTtsProsody('心疼委屈');
    for (const [baseURL, local] of [
      ['http://localhost:8095/v1', true], ['https://127.0.0.1', true],
      ['https://voice.example/v1', false], ['http://localhost.example', false],
      ['http://127.0.0.10:8095', false],
    ]) {
      let body;
      await callSpeechAdapter({ baseURL, input: '你好', ...prosody, fetchImpl: async (_, opts) => {
        body = JSON.parse(opts.body);
        return audioResponse();
      } });
      assert.equal(body.input, '你好');
      for (const [key, value] of Object.entries(prosody)) {
        if (local) assert.equal(body[key], value);
        else assert.equal(Object.hasOwn(body, key), false);
      }
    }
  });

  await test('TTS: 同文本不同情绪独立缓存，同情绪复用', () => isolated(async dataDir => {
    let calls = 0;
    const client = createTtsClient({
      dataDir, load: () => ({ tts: { mode: 'openai-speech', baseUrl: 'http://localhost:8095' } }),
    }, { fetchImpl: async () => { calls++; return audioResponse(); } });
    const say = emotion => client.synthesize('你好', { emotion });
    const first = await say('happy');
    const other = await say('gentle');
    const replay = await say('happy');
    assert.notEqual(first.key, other.key);
    assert.equal(first.key, replay.key);
    assert.deepEqual([first.cached, other.cached, replay.cached, calls], [false, false, true, 2]);
  }));

  await test('persona-autonomy: 前瞻记忆(Prospective)、内在驱力仲裁、观点演化与Sleep-time Compute', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-autonomy-'));
    try {
      const memories = [];
      const auto = createPersonaAutonomy({
        dataDir: tmp,
        memoryEngine: { addMemory: (m) => memories.push(m) },
      });

      // 1. 解析 [[INTENT: ...]] 指令
      const parsed = parseIntentDirectives('好的老爹我记着啦[[INTENT: 游戏王|问问老爹新卡组测得咋样]]\n[[INTENT: 2小时后|去看看新论文]]');
      assert.equal(parsed.intents.length, 2);
      assert.equal(parsed.intents[0].triggerType, 'topic');
      assert.equal(parsed.intents[1].triggerType, 'time');
      assert.ok(!parsed.cleanedText.includes('INTENT:'));

      // 2. 前瞻意图写入与按话题/时间触发
      auto.addProspectiveIntent(parsed.intents[0]);
      auto.addProspectiveIntent({ triggerType: 'time', dueAt: new Date(Date.now() - 60000).toISOString(), action: '提醒老爹喝水' });
      const topicHit = auto.matchTriggeredIntents({ queryText: '今晚打游戏王吗', markFired: false });
      assert.ok(topicHit.some((x) => x.action.includes('新卡组')));

      // 3. 内在驱力仲裁：有到期前瞻意图时优先 prospective_followup
      const dec = auto.decideAutonomousFocus({ quietNow: false });
      assert.equal(dec.focus, 'prospective_followup');
      assert.ok(dec.dueIntents.length >= 1);

      // 4. 观点演化与 Prompt 块生成
      auto.recordStanceEvolution({ topic: '鲸落', oldView: '以为都能撑几十年', newView: '其实洋流活跃海域一年就散架' });
      const block = auto.buildPromptBlock({ queryText: '游戏王', includePrivate: true });
      assert.ok(block.includes('前瞻意图已触发') && block.includes('之前觉得以为都能撑几十年'));
      assert.equal(auto.buildPromptBlock({ queryText: '游戏王', includePrivate: false }), '');

      // 5. Sleep-time Compute 离线认知沉淀 + 自动埋次日前瞻意图
      const slp = await auto.runSleepTimeCompute({
        llmEngine: {
          chat: async () => ({
            text: JSON.stringify({
              insight: '深海热液口与鲸落都是无光环境下的能量孤岛。',
              stance: { topic: '深海生态', oldView: '以为只有鲸落', newView: '热液口和冷泉同样关键' },
              nextIntent: { trigger: '深海', action: '下次聊深海时顺嘴提一句热液管虫' },
            }),
          }),
        },
        recentNotes: '今天读了海底热泉和鲸落的论文资料，收获很大，记录一下这两者的相似与区别，准备整理成笔记。'.repeat(2),
      });
      assert.equal(slp.ok, true);
      assert.equal(memories.length, 1);
      assert.ok(auto.load().evolvingStances.some((s) => s.topic === '深海生态'));
      assert.ok(auto.load().prospectiveIntents.some((p) => p.action.includes('热液管虫')));

      // 6. screenpipe 风格敏感窗口隐私过滤
      assert.equal(isSensitiveWindowTitle('1Password - 保险库'), true);
      assert.equal(isSensitiveWindowTitle('支付宝收银台 - Google Chrome'), true);
      assert.equal(isSensitiveWindowTitle('InPrivate - Microsoft Edge'), true);
      assert.equal(isSensitiveWindowTitle('【双语】60分钟专访 - bilibili - Chrome'), false);

      // 7. 小鲸自主情绪控制（[[MOOD: 心情 | 原因]]）且 selfDriven 不强行覆写心情
      const mParsed = parseMoodDirectives('哼，那你去找它聊呗！\n[[MOOD: 有点小酸 | 老爹当面夸别的AI]]');
      assert.equal(mParsed.cleanedText, '哼，那你去找它聊呗！');
      assert.deepEqual(mParsed.moodDirective, { mood: '有点小酸', reason: '老爹当面夸别的AI' });
      const selfSt = auto.applySelfMood({ ...mParsed.moodDirective, source: 'test' });
      assert.equal(selfSt.mood, '有点小酸');
      assert.equal(selfSt.moodTrigger, '老爹当面夸别的AI');
      const afterSilent = auto.observeOwnerMessage({ text: '嗯', channel: 'qq_private', selfDriven: true });
      assert.equal(afterSilent.mood, '有点小酸', 'selfDriven 模式下绝不能用硬规则覆盖小鲸自己的心情');

      // 8. 指代追问自动补全上一轮话题上下文
      const expanded = expandCoreferenceRecallQuery('咱们之前不是讨论过吗 你忘了？', [
        { role: 'assistant', content: '刚才翻特摄片百科顺手逛到皮套特摄（suitmation），觉得实景爆破和皮套很有物理味儿。' },
      ]);
      assert.ok(expanded.includes('皮套特摄') && expanded.includes('suitmation'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('2026前沿认知: Reconsider门控、DualMem双轨记忆、内心念头池与动态自主排程', () => isolated(dataDir => {
    const gated = reconsiderMemoryContext({
      queryText: '早安呀',
      mood: '雀跃开心',
      recalledText: '上次电脑死机强制重启很烦躁',
      openLoopsBlock: '【未完待续】\n- 核查主动外发未回复退避机制是否生效\n- 问问老爹圣诞节吃啥',
      channel: 'direct',
    });
    assert.equal(gated.deferredLoopsCount, 1);
    assert.ok(!gated.openLoopsBlock.includes('退避机制'));
    assert.ok(gated.openLoopsBlock.includes('圣诞节吃啥'));
    assert.equal(gated.memoryUsageHint, 'background_only');
    assert.ok(gated.recalledText.includes('Reconsider'));

    const dual = attachPersonaInsight({ title: '新模型', text: '老爹续费了大号可以用氖了', insight: '太好了我又能用强脑子写代码了' });
    assert.ok(dual.includes('【小鲸主观印象】太好了我又能用强脑子写代码了'));
    const memoParsed = parseMemoDirectives('记住啦[[MEMO: 习惯 | 老爹喜欢晚睡 | 以后熬夜少吵他]]');
    assert.equal(memoParsed.memos[0].insight, '以后熬夜少吵他');

    const pool = createInnerThoughtsPool({ dataDir });
    const th = pool.addThought({ topic: 'Rust推理', thought: '刚看到95B模型塞进23G显存太离谱了', motivation: 0.78 });
    assert.ok(pool.pickBestThought({ minMotivation: 0.6 })?.id === th.id);
    pool.markSpoken(th.id);
    assert.equal(pool.pickBestThought({ minMotivation: 0.6 }), null);

    const nw = parseNextWakeDirective('好嘞先去逛逛[[NEXT_WAKE: 45 | 想继续看那篇记忆论文]]');
    assert.deepEqual(nw.nextWake, { minutes: 45, reason: '想继续看那篇记忆论文' });
    const auto = createPersonaAutonomy({ dataDir });
    const selfPlan = auto.computeNextWakeMinutes({ baseMinutes: 90, requestedMinutes: 45, requestedReason: '想早点醒' });
    assert.equal(selfPlan.minutes, 45);
    assert.equal(selfPlan.selfChosen, true);
    const backoffPlan = auto.computeNextWakeMinutes({ baseMinutes: 90, unrepliedStreak: 3 });
    assert.ok(backoffPlan.minutes > 90);
  }));
}
