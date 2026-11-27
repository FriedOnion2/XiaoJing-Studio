/**
 * 独立自主唤醒循环（替代 DSH 定时 wake，完全本地可观测、默认关闭）。
 *
 * 严格遵循 F:\鱼\core\LOOP.md 顺序：
 *   ① 读 IDENTITY.md（确认我是谁）
 *   ② 读 WAKE-CARD.md / NOW.md（上次做到哪，安全截断不读爆内存）
 *   ③ 读今日浏览日报（如有）
 *   ④ 若开启了 LLM 自主思考，则带证据等级标签生成一条“想说的话 / 待办建议”，写入软权重主动收件箱
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';

function readHeadOrTail(filePath, maxChars = 6000, tail = true) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    if (stat.size <= maxChars * 3) {
      const full = fs.readFileSync(filePath, 'utf8');
      return full.length > maxChars ? (tail ? full.slice(-maxChars) : full.slice(0, maxChars)) : full;
    }
    // 大文件只读最后部分，避免 2MB 日志撑爆内存
    const fd = fs.openSync(filePath, 'r');
    try {
      const readBytes = Math.min(stat.size, maxChars * 4);
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, tail ? stat.size - readBytes : 0);
      const text = buf.toString('utf8');
      return tail ? text.slice(-maxChars) : text.slice(0, maxChars);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function createAutonomousLoop({ configStore, personaEngine, memoryEngine, memoryLifecycle = null, memoryVault = null, llmEngine, interestLoop = null, traceHub }) {
  let timer = null;
  let running = false;
  let lastWakeAt = null;
  let lastResult = null;
  const outboxFile = path.join(configStore.dataDir, 'proactive-outbox.json');

  function readOutbox() {
    try {
      const data = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  function writeOutbox(items) {
    atomicWriteFile(outboxFile, `${JSON.stringify(items.slice(-60), null, 2)}\n`, { mode: 0o600 });
  }

  function inspectLocalState() {
    const cfg = configStore.load();
    const autoDir = cfg.paths?.autonomousDir || '';
    const wakeCard = readHeadOrTail(path.join(autoDir, 'WAKE-CARD.md'), 3500, true);
    const nowTail = readHeadOrTail(path.join(autoDir, 'NOW.md'), 2500, true);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const dailyBrowse = readHeadOrTail(path.join(autoDir, `DAILY-BROWSE-${today}.md`), 2000, false);
    return { autoDir, wakeCard, nowTail, dailyBrowse, today };
  }

  async function runWakeOnce({ withLlm = null, withBrowse = null, fromTimer = false, consolidate = false } = {}) {
    const cfg = configStore.load();
    const corrId = traceHub.newCorrelationId('auto');
    const local = inspectLocalState();
    lastWakeAt = new Date().toISOString();

    traceHub.record({
      correlationId: corrId,
      channel: 'autonomous',
      stage: 'wake',
      summary: `独立唤醒执行（WAKE-CARD ${local.wakeCard.length}字 · NOW摘要 ${local.nowTail.length}字）`,
      meta: { hasWakeCard: Boolean(local.wakeCard), hasDailyBrowse: Boolean(local.dailyBrowse), fromTimer },
    });

    const useLlm = withLlm === null ? Boolean(cfg.autonomous?.useLlmOnWake) : Boolean(withLlm);
    const shouldBrowse = withBrowse !== null
      ? Boolean(withBrowse)
      : Boolean(fromTimer && cfg.autonomous?.autoBrowseOnWake !== false && cfg.explore?.enabled !== false);

    let browseResult = null;
    if (shouldBrowse && interestLoop?.runCuriosityCycle) {
      try {
        browseResult = await interestLoop.runCuriosityCycle({ useLlm, saveToMemory: true });
        if (browseResult?.ok) {
          traceHub.record({
            correlationId: corrId,
            channel: 'autonomous',
            stage: 'info',
            summary: `自主上网探索完成：主题「${browseResult.topic}」·《${String(browseResult.picked?.title || '').slice(0, 36)}》已记入知识卡片与共享记忆`,
            meta: { topic: browseResult.topic, url: browseResult.picked?.url || '' },
          });
        }
      } catch (err) {
        traceHub.record({
          correlationId: corrId,
          channel: 'autonomous',
          stage: 'info',
          level: 'warn',
          summary: `自主上网探索跳过：${String(err?.message || err).slice(0, 120)}`,
        });
      }
    }

    async function finishWake(result) {
      if (memoryLifecycle && (fromTimer || consolidate || memoryLifecycle.status().stagingCount > 0)) {
        result.consolidation = await memoryLifecycle.consolidateStaging({ useLlm: false });
      }
      lastResult = result;
      return result;
    }

    if (!useLlm) {
      if (browseResult?.ok) {
        const box = readOutbox();
        box.push({
          id: corrId,
          at: lastWakeAt,
          text: `【自主上网笔记 · ${browseResult.topic}】刚自己逛到《${browseResult.picked?.title || '一篇新资料'}》（${browseResult.picked?.url || ''}），已整理进知识卡片和共享记忆。`,
          model: 'autonomous-browse',
          read: false,
        });
        writeOutbox(box);
      }
      return finishWake({
        at: lastWakeAt,
        mode: browseResult?.ok ? 'autonomous_browse' : 'local_snapshot_only',
        wakeCardChars: local.wakeCard.length,
        nowTailChars: local.nowTail.length,
        browse: browseResult?.ok ? { topic: browseResult.topic, title: browseResult.picked?.title, url: browseResult.picked?.url } : null,
        note: browseResult?.ok ? '已完成自主上网探索并写入知识卡片与共享记忆（未额外消耗对话模型额度）' : '仅做只读唤醒快照（未消耗模型额度）',
      });
    }

    const recalled = await memoryEngine.recall({
      query: local.wakeCard.slice(0, 200) || '最近在做什么',
      viewer: { includeGlobal: true, privateKeys: ['direct', 'pet'] },
      maxChars: 1400,
    });
    const promptPack = personaEngine.buildSystemPrompt({
      channel: 'autonomous',
      memoryBlock: recalled.text,
      extraContext: [
        local.wakeCard ? `【交接卡 WAKE-CARD】\n${local.wakeCard.slice(0, 1800)}` : '',
        local.dailyBrowse ? `【今日上网日报】\n${local.dailyBrowse.slice(0, 1000)}` : '',
        browseResult?.ok ? `【刚才自主上网刚看到的新内容】\n主题：${browseResult.topic}\n标题：${browseResult.picked?.title || ''}\n摘录：${String(browseResult.cardText || '').slice(0, 800)}` : '',
      ].filter(Boolean).join('\n\n'),
    });

    const llmRes = await llmEngine.chat({
      channel: 'autonomous',
      system: promptPack.prompt,
      messages: [{
        role: 'user',
        content: '这是一次独立自主唤醒。按 IDENTITY.md 第三条判据判断：此刻有没有真正值得向老爹汇报的结果或需要他拍板的事？没有就简短说「无须打扰」并说明当前状态；有的话写清事实、证据来源等级（一手/转述）和建议重要性权重（1-5）。',
      }],
      stream: false,
      correlationId: corrId,
    });

    const entry = {
      id: corrId,
      at: lastWakeAt,
      text: llmRes.text,
      model: llmRes.model,
      read: false,
    };
    const box = readOutbox();
    box.push(entry);
    writeOutbox(box);
    return finishWake({ at: lastWakeAt, mode: 'llm_wake', entry });
  }

  function start() {
    if (running) return status();
    const cfg = configStore.load();
    const mins = Math.max(5, Math.min(720, Number(cfg.autonomous?.intervalMinutes) || 75));
    running = true;
    timer = setInterval(() => {
      const c = configStore.load();
      const hour = new Date().getHours();
      const startH = Number(c.autonomous?.activeHoursStart ?? 13);
      const endH = Number(c.autonomous?.activeHoursEnd ?? 23);
      if (hour >= startH && hour <= endH) {
        void runWakeOnce({ fromTimer: true }).catch((e) => {
          traceHub.record({ channel: 'autonomous', stage: 'llm_error', level: 'error', summary: String(e?.message || e) });
        });
      }
    }, mins * 60 * 1000);
    traceHub.record({ channel: 'autonomous', stage: 'info', summary: `独立自主定时循环已启动（每 ${mins} 分钟）` });
    return status();
  }

  function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    return status();
  }

  function status() {
    const local = inspectLocalState();
    return {
      running,
      lastWakeAt,
      lastResult,
      hasWakeCard: Boolean(local.wakeCard),
      hasDailyBrowse: Boolean(local.dailyBrowse),
      outbox: readOutbox().slice(-15).reverse(),
    };
  }

  return { start, stop, runWakeOnce, status, inspectLocalState };
}
