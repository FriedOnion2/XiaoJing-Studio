import { assembleContextBlocks, contextBlocks, gatedMemoryBlocks } from './context-budget.mjs';
import { createRecallUsage } from './recall-usage.mjs';
import { allowedDraft, createOutboxDrafts, selectArtifact, attachmentOptions, isImageArtifact, reviewAllowsAttachment } from './outbox-drafts.mjs';
import { createLifeDecisionHistory } from './life-decision.mjs';
import { createLifeGoals, acceptsGoalWork } from './life-goals.mjs';
import { explorationGuard } from './interest-policy.mjs';
import { createWakeSchedule } from './wake-schedule.mjs';
import { batchBrief, defaultActivity, defaultDescription, defaultNext } from './project-brief.mjs';
import { appendLifeJournal } from './life-journal.mjs';
/**
 * 独立自主唤醒循环（替代 DSH 定时 wake，完全本地可观测、默认关闭）。
 *
 * 严格遵循 F:\鱼\core\LOOP.md 顺序：
 *   ① 读 IDENTITY.md（确认我是谁）
 *   ② 读 WAKE-CARD.md / NOW.md（上次做到哪，安全截断不读爆内存）
 *   ③ 读今日浏览日报（如有）
 *   ④ 自主行动与记录成果，只有明确请求分享时才进入外发审核
 */
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { stripBubbleMarkers } from './conversation-turn.mjs';
import { computeReplySimilarity, normalizeHumanReply } from './guards.mjs';
import { parseIntentDirectives, parseMoodDirectives, parseNextWakeDirective } from './persona-autonomy.mjs';
import { chooseExpressionMedium, shanghaiHour } from './expression-medium.mjs';
import { createInnerThoughtsPool, gateChatMemory, reconsiderMemoryContext, reconsiderMemoryItems } from './companion-cognition.mjs';
import { createDreamDiary } from './dream-and-forget.mjs';
import { buildLegacyCapsule, publishLegacyCapsule } from './legacy-capsule.mjs';
import { createContinuitySurvival } from './continuity-survival.mjs';
import {
  attachBiliLinkIfMissing,
  buildBiliRewritePrompt,
  detectBiliTemplateDrift,
  pickBiliShareMode,
  summarizeRecentStylePatterns,
} from './bili-style-guard.mjs';

function outputFiles(row) {
  if (!row.ok || row.name === 'project_manage' || row.name === 'creative_review') return [];
  return row.files || (['desk_write', 'desk_edit', 'blender_run', 'godot_run'].includes(row.name) && row.result?.path
    ? [row.result.path] : []);
}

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

export function isWithinActiveHours(hour, startH, endH) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const s = ((Number(startH) % 24) + 24) % 24;
  const e = ((Number(endH) % 24) + 24) % 24;
  if (s === e) return true; // 起止相同代表全天 24 小时
  if (s < e) return h >= s && h <= e;
  // 跨夜窗口（例如 23 点到次日 7 点）
  return h >= s || h <= e;
}

export function isWithinQuietHours(hour, startH = 1, endH = 7) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const s = ((Number(startH) % 24) + 24) % 24;
  const e = ((Number(endH) % 24) + 24) % 24;
  if (s === e) return false; // 起止相同代表关闭安静时段
  if (s < e) return h >= s && h < e;
  return h >= s || h < e;
}

function quietAt(ms, cfg) {
  return isWithinQuietHours(shanghaiHour(new Date(ms)), cfg.autonomous?.quietHoursStart ?? 1, cfg.autonomous?.quietHoursEnd ?? 7);
}

export function createWakeDrafts(configStore, clock = Date.now, onArtifactDelivered, taskLedger) {
  return createOutboxDrafts({ dataDir: configStore.dataDir, clock, onArtifactDelivered,
    getConfig: () => configStore.load(), isCancelled: id => taskLedger?.getTask(id)?.status === 'cancelled',
    isQuietHours: ms => quietAt(ms, configStore.load()) });
}

export function createAutonomousLoop({
  configStore,
  personaEngine,
  memoryEngine,
  memoryLifecycle = null,
  memoryVault = null,
  llmEngine,
  agentToolbox, cognitiveWorld, creativeReview, taskLedger, outboxDrafts: sharedDrafts,
  interestLoop = null,
  biliExplorer = null,
  visionEngine = null,
  qqService = null,
  selfEvolution = null,
  selfSkills = null,
  humanVerify = null,
  personaAutonomy = null,
  isOwnerBusy = null,
  clock = () => new Date(),
  traceHub,
}) {
  const decisions = createLifeDecisionHistory(configStore.dataDir);
  const outboxDrafts = sharedDrafts || createWakeDrafts(configStore, clock, undefined, taskLedger);
  const morningBriefInFlight = new Map();
  let timer = null;
  let dmTimer = null;
  let inFlight = null;
  let wakeEpoch = 0;
  let wakeAbortController = null;
  let ownerReplyEpoch = 0;
  let dmPollInFlight = null;
  let running = false;
  let lastWakeAt = null;
  let nextWakeAt = null;
  let nextWakeReason = '';
  const schedule = createWakeSchedule(configStore.dataDir, traceHub);
  let projectNotBefore = new Map();
  let lastResult = null;
  const planFile = path.join(configStore.dataDir, 'autonomous-plan.json');
  let nextWakePlan = null;
  try {
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    if (plan?.goal && Number.isFinite(Date.parse(plan.at))) nextWakePlan = plan;
  } catch (err) {
    if (err.code !== 'ENOENT') traceHub?.record({ channel: 'autonomous', stage: 'info', level: 'warn', summary: '自定唤醒计划读取失败' });
  }

  function savePlan(plan) {
    atomicWriteFile(planFile, JSON.stringify(plan), { mode: 0o600 });
    nextWakePlan = plan;
  }

  let activeProject = null;
  const lifeGoals = createLifeGoals({ dataDir: configStore.dataDir, clock, taskLedger });
  lifeGoals.restoreProjects();
  if (nextWakePlan && !lifeGoals.listGoals().some(g => g.title === nextWakePlan.goal && g.schedule.nextRunAt === nextWakePlan.at)) {
    try { lifeGoals.createGoal({ title: nextWakePlan.goal, schedule: { nextRunAt: nextWakePlan.at } }); }
    catch (error) {
      if (error.code !== 'PROJECT_LIMIT') throw error;
      lifeGoals.createGoal({ title: nextWakePlan.goal, status: 'paused', schedule: { nextRunAt: nextWakePlan.at } });
    }
  }
  function syncPlan() {
    const active = lifeGoals.listGoals().filter(g => g.status === 'active')
      .sort((a, b) => a.schedule.nextRunAt.localeCompare(b.schedule.nextRunAt));
    const first = active[0];
    const plan = first ? { at: first.schedule.nextRunAt, goal: first.title } : null;
    if (JSON.stringify(nextWakePlan) !== JSON.stringify(plan)) savePlan(plan);
    return active;
  }
  syncPlan();

  function scheduleWake({ delayMinutes, goal }) {
    const minutes = Number(delayMinutes);
    if (!Number.isFinite(minutes) || minutes < 2 || minutes > 180 || typeof goal !== 'string' || !goal.trim()) {
      throw Error('请指定 2–180 分钟及明确目标');
    }
    const at = new Date(clock().getTime() + minutes * 60000).toISOString();
    const created = lifeGoals.createGoal({ title: goal, schedule: { nextRunAt: at } });
    syncPlan();
    if (running) scheduleNextWake();
    return { at, goal: created.title };
  }

  const outboxFile = path.join(configStore.dataDir, 'proactive-outbox.json');
  const biliSeenFile = path.join(configStore.dataDir, 'autonomous-bili-seen.json');
  const innerThoughts = createInnerThoughtsPool({ dataDir: configStore.dataDir, traceHub });
  const dreamDiary = createDreamDiary({ dataDir: configStore.dataDir, memoryEngine, personaAutonomy, innerThoughts, traceHub });
  const continuitySurvival = createContinuitySurvival({
    dataDir: configStore.dataDir, configStore, personaEngine, memoryEngine, personaAutonomy, qqService, traceHub,
  });

  function readBiliSeen() {
    try {
      const data = JSON.parse(fs.readFileSync(biliSeenFile, 'utf8'));
      return {
        seenBvids: Array.isArray(data?.seenBvids) ? data.seenBvids : [],
        pushes: Array.isArray(data?.pushes) ? data.pushes : [],
        seenDmKeys: Array.isArray(data?.seenDmKeys) ? data.seenDmKeys : [],
        lastReflectDay: typeof data?.lastReflectDay === 'string' ? data.lastReflectDay : '',
        lastShareKind: typeof data?.lastShareKind === 'string' ? data.lastShareKind : '',
        lastMorningBriefDay: typeof data?.lastMorningBriefDay === 'string' ? data.lastMorningBriefDay : '',
        recentShareModes: Array.isArray(data?.recentShareModes) ? data.recentShareModes.slice(-8) : [],
        unrepliedStreak: Math.max(0, Number(data?.unrepliedStreak) || 0),
        lastOwnerReplyAt: typeof data?.lastOwnerReplyAt === 'string' ? data.lastOwnerReplyAt : '',
      };
    } catch {
      return { seenBvids: [], pushes: [], seenDmKeys: [], lastReflectDay: '', lastShareKind: '', lastMorningBriefDay: '', recentShareModes: [], unrepliedStreak: 0, lastOwnerReplyAt: '' };
    }
  }

  function writeBiliSeen(state) {
    atomicWriteFile(biliSeenFile, `${JSON.stringify({
      seenBvids: (state.seenBvids || []).slice(-100),
      pushes: (state.pushes || []).slice(-40),
      seenDmKeys: (state.seenDmKeys || []).slice(-40),
      lastReflectDay: state.lastReflectDay || '',
      lastShareKind: state.lastShareKind || '',
      lastMorningBriefDay: state.lastMorningBriefDay || '',
      recentShareModes: (state.recentShareModes || []).slice(-8),
      unrepliedStreak: Math.max(0, Number(state.unrepliedStreak) || 0),
      lastOwnerReplyAt: state.lastOwnerReplyAt || '',
    }, null, 2)}\n`, { mode: 0o600 });
  }

  function updateSeenState(mutator) {
    const state = readBiliSeen();
    mutator(state);
    writeBiliSeen(state);
  }

  function deliveredText(sent, draft) {
    return String(sent?.deliveredText ?? (sent?.ok && !sent.interrupted ? draft : '')).trim();
  }

  function computeEffectivePushGapMs(baseMinGapMs, unrepliedStreak) {
    const s = Math.max(0, Number(unrepliedStreak) || 0);
    if (s <= 1) return baseMinGapMs;
    const factor = s === 2 ? 1.5 : (s === 3 ? 2 : 3);
    return Math.min(6 * 3_600_000, Math.round(baseMinGapMs * factor));
  }

  async function browseBiliCandidates(corrId, signal) {
    const guard = explorationGuard({ configStore, automaticTopics: interestLoop?.automaticTopics, signal, channel: 'bili' });
    const disabled = () => !guard.snapshot()();
    if (!biliExplorer || disabled()) return [];
    const allowedNow = () => interestLoop?.automaticTopics?.() || (() => true);
    const seenSet = new Set(readBiliSeen().seenBvids);
    const pool = [];
    try {
      const pop = await biliExplorer.fetchPopular({ pn: 1, ps: 12 });
      for (const v of (pop.items || [])) {
        if (v?.bvid && !seenSet.has(v.bvid)) pool.push(v);
      }
    } catch {}
    try {
      if (disabled()) return [];
      const allowed = allowedNow();
      const topics = (interestLoop?.loadGraph?.()?.topics || []).filter(t => allowed(t.topic));
      const kw = topics[Math.floor(Math.random() * Math.max(1, Math.min(4, topics.length)))]?.topic || '';
      if (kw) {
        const keyword = kw.slice(0, 24);
        const sr = allowed(keyword) ? await biliExplorer.searchVideos({ keyword }) : {};
        for (const v of (sr.items || []).slice(0, 4)) {
          if (v?.bvid && !seenSet.has(v.bvid) && !pool.some((x) => x.bvid === v.bvid)) pool.unshift({ ...v, interestKeyword: kw });
        }
      }
    } catch {}

    const cfg = configStore.load();
    const useVideoVision = cfg.vision?.enabled !== false && cfg.vision?.enableInBili !== false ? visionEngine : null;
    if (disabled()) return [];
    const detailed = [];
    const allowed = allowedNow();
    const eligible = guard.snapshot();
    const candidate = pool.find(v => (!v.interestKeyword || allowed(v.interestKeyword)) && allowed(v.title) && eligible(v));
    if (candidate) {
      const { interestKeyword, ...item } = candidate;
      let video;
      try {
        const d = biliExplorer.fetchVideoRichContext
          ? await biliExplorer.fetchVideoRichContext(item.bvid, { visionEngine: useVideoVision, channel: 'autonomous', correlationId: corrId,
            assertTarget: guard.assertTarget })
          : await biliExplorer.fetchVideoDetail(item.bvid);
        guard.assertTarget(d);
        video = d?.video;
      } catch (err) {
        if (err.code === 'EXPLORATION_STOPPED') return [];
        video = item;
      }
      if (disabled()) return [];
      const stillAllowed = allowedNow();
      if (video && guard.snapshot()(video) && guard.snapshot()(item) && stillAllowed(item.title) && stillAllowed(video.title) &&
          (!interestKeyword || stillAllowed(interestKeyword)))
        detailed.push(video);
    }
    if (detailed.length) {
      traceHub.record({
        correlationId: corrId,
        channel: 'autonomous',
        stage: 'info',
        summary: `自主逛 B 站看了 ${detailed.length} 个视频：${detailed.map((v) => `《${String(v.title || '').slice(0, 22)}》(${v.bvid})`).join('、')}`,
      });
    }
    return detailed;
  }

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

  const ownerQuiet = (now = Date.now()) => Date.parse(personaAutonomy?.load?.()?.quietUntil) > now;

  function recordWakeOutcome(wake, result) {
    const interrupted = wake.signal.aborted || wake.epoch !== wakeEpoch || wake.interrupted;
    const resting = result.mode === 'idle_rest_skip';
    const activity = resting ? 'rest_quietly' : wake.activity || wake.decision?.activity || 'wake';
    let outcome;
    if (interrupted) outcome = 'interrupted';
    else if (result.mode === 'error' || result.ok === false) outcome = 'failed';
    else if (activity === 'share_with_owner' && result.shareSucceeded) outcome = 'completed';
    else if (wake.failed) outcome = 'failed';
    else if (result.taskCompleted && result.budgetExhausted) outcome = 'completed';
    else if (result.budgetExhausted || wake.pending) outcome = 'interrupted';
    else if (resting || result.skipped || result.mode === 'local_snapshot_only') outcome = 'skipped';
    else if (activity === 'share_with_owner') outcome = result.shareAllowed ? 'failed' : 'skipped';
    else if (result.taskCompleted || result.shareSucceeded || result.browse || result.mode === 'quiet_sleep_consolidation') outcome = 'completed';
    else outcome = 'skipped';
    if (resting && !interrupted) personaAutonomy?.stepDrives?.({ event: 'rest_quietly' });
    const energyAfter = personaAutonomy?.load?.()?.energy;
    const energySpent = Math.max(0, wake.energyBefore - energyAfter) || 0;
    decisions.recordOutcome({ activity, outcome, energySpent, decisionAt: wake.decisionAt,
      targetTaskId: wake.targetTaskId, selfSatisfaction: wake.selfSatisfaction,
      projectPending: Boolean(wake.targetTaskId && !result.taskCompleted && result.mode === 'agent_wake' &&
        lifeGoals.listGoals().some(g => g.id === wake.targetTaskId && ['active', 'paused'].includes(g.status))),
      note: result.reason || result.note || result.mode, nowMs: +clock() });
  }

  async function runWakeOnce(opts = {}) {
    if (inFlight) return inFlight;
    const reason = opts.fromTimer ? 'timer' : opts.forcePush ? 'push' : opts.forceReflect ? 'reflection' : 'manual';
    const defaults = { taskCompleted: false, artifactsCreated: false, wantsToShare: false, shareAllowed: false, shareSucceeded: false };
    let outcome = { ...defaults, mode: 'error' };
    wakeAbortController = new AbortController();
    const wake = { epoch: wakeEpoch, signal: wakeAbortController.signal, closed: new Set() };
    inFlight = executeWakeOnce(opts, wake).catch(error => {
      if (!wake.signal.aborted) throw error;
      return { skipped: true, reason: 'stopped' };
    }).then(result => {
      if (wake.signal.aborted) return { ...defaults, skipped: true, reason: 'stopped' };
      outcome = { ...defaults, ...result, lifeDecision: wake.decision };
      lastResult = outcome;
      return outcome;
    }).finally(() => {
      lifeGoals.settleCompletions(wake.closed, personaAutonomy, traceHub);
      try { recordWakeOutcome(wake, outcome); }
      catch (error) {
        traceHub?.record({ channel: 'autonomous', stage: 'info', level: 'warn', summary: '生活决策结果写入失败 ' + error.message });
      }
      if (wake.epoch !== wakeEpoch) return;
      if (wake.project && taskLedger.getTask(wake.project)?.status === 'running') {
        taskLedger.updateTask(wake.project, { status: 'checkpointed', lastError: '自主活动中断，已保留进度' });
      }
      if (activeProject === wake.project) activeProject = null;
      wakeAbortController = null;
      inFlight = null;
      try {
        appendLifeJournal(configStore.dataDir, outcome, reason, clock().toISOString());
      } catch {
        traceHub?.record({ channel: 'autonomous', stage: 'info', level: 'warn', summary: '生活记录写入失败' });
      }
      if (running && (agentToolbox || wake.explicitWake)) scheduleNextWake({ deferOverdue: true, ...wake.explicitWake });
    });
    return inFlight;
  }

  async function executeWakeOnce({ projectId, withLlm = null, withBrowse = null, withBili = null, forcePush = false, forceReflect = false, fromTimer = false, consolidate = false } = {}, wake) {
    const { signal } = wake;
    const stopped = () => signal.aborted || wake.epoch !== wakeEpoch;
    const cfg = configStore.load();
    if (!agentToolbox && !forcePush && ownerQuiet()) return { ok: true, skipped: true, reason: 'owner_quiet', qqPushed: false };
    if (fromTimer && !forcePush) {
      const seenCheck = readBiliSeen();
      const lastReplyMs = seenCheck.lastOwnerReplyAt ? Date.parse(seenCheck.lastOwnerReplyAt) : 0;
      const ownerRecentlyActive = Number.isFinite(lastReplyMs) && lastReplyMs > 0 && (Date.now() - lastReplyMs) < 3 * 60 * 1000;
      if (isOwnerBusy?.() || ownerRecentlyActive) {
        traceHub?.record({ channel: 'autonomous', stage: 'info', summary: '主人正在 QQ 互动或后台长任务运行中，本轮定时唤醒自动顺延防撞车' });
        return { ok: true, skipped: true, reason: 'owner_task_busy', qqPushed: false };
      }
    }
    const corrId = traceHub.newCorrelationId('auto');
    const local = inspectLocalState();
    const nowMs = +clock();
    lastWakeAt = new Date(nowMs).toISOString();
    const shHour = shanghaiHour(new Date(nowMs));
    const silent = quietAt(nowMs, cfg);
    const quietNow = fromTimer && !forcePush && withBili === null && silent;
    const openQuestionLoops = (memoryLifecycle?.listOpenLoops?.({ status: 'open' }) || [])
      .filter((lp) => !/等待老爹反馈|核查.*(?:机制|代码|日志|归档)/.test(String(lp?.text || '')));
    const topThoughtForWake = innerThoughts.pickBestThought({ minMotivation: 0.2 });
    wake.energyBefore = personaAutonomy?.load?.()?.energy;
    const autonomyDecision = personaAutonomy?.decideAutonomousFocus?.({
      quietNow, nowMs,
      openLoopsCount: openQuestionLoops.length,
      innerThoughtMotivation: topThoughtForWake?.effectiveMotivation || 0,
    }) || null;
    if (autonomyDecision) {
      traceHub.record({
        correlationId: corrId,
        channel: 'autonomous',
        stage: 'info',
        summary: `内在驱力仲裁：${autonomyDecision.focus}（${autonomyDecision.reason} · 心情「${autonomyDecision.state?.mood || "未知"}」）`,
      });
    }

    traceHub.record({
      correlationId: corrId,
      channel: 'autonomous',
      stage: 'wake',
      summary: `独立唤醒执行（WAKE-CARD ${local.wakeCard.length}字 · NOW摘要 ${local.nowTail.length}字${quietNow ? ' · 安静睡眠整理' : ''}）`,
      meta: { hasWakeCard: Boolean(local.wakeCard), hasDailyBrowse: Boolean(local.dailyBrowse), fromTimer, quietNow },
    });

    const useLlm = withLlm === null ? Boolean(cfg.autonomous?.useLlmOnWake) : Boolean(withLlm);
    const seenSnap = readBiliSeen();
    const maxDaily = Math.max(1, Math.min(30, Number(cfg.autonomous?.maxDailyQqPush) || 5));
    const minGapMs = Math.max(10, Number(cfg.autonomous?.minPushIntervalMinutes) || 120) * 60 * 1000;
    const effectiveGapMs = computeEffectivePushGapMs(minGapMs, seenSnap.unrepliedStreak);
    const day = new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const todayPushes = seenSnap.pushes.filter(p => p.day === day);
    const lastPushMs = seenSnap.pushes.length ? Date.parse(seenSnap.pushes[seenSnap.pushes.length - 1].at || 0) : 0;
    const pushThrottleReason = !forcePush && todayPushes.length >= maxDaily
      ? `今日主动私信已达上限(${maxDaily})`
      : (!forcePush && lastPushMs && (nowMs - lastPushMs) < effectiveGapMs
        ? (seenSnap.unrepliedStreak >= 2 ? `未回复退避中（连发${seenSnap.unrepliedStreak}条未回，间隔已放宽至${Math.round(effectiveGapMs / 60000)}分钟）` : '距上次主动私信间隔过短')
        : '');
    const pushBlockedByQuota = Boolean(pushThrottleReason);
    const state = autonomyDecision?.state || personaAutonomy?.load?.() || {};
    const canPushOwner = !silent && !ownerQuiet(nowMs) && !pushBlockedByQuota && !forceReflect
      && cfg.autonomous?.pushToOwnerQQ !== false && Boolean(cfg.qq?.ownerQQ && qqService?.sendOwnerMessage)
      && !(Date.parse(state.seriousUntil) > nowMs)
      && !(nowMs - Date.parse(state.lastInboundAt || state.lastOwnerInboundAt) < 300000);
    const ready = canPushOwner ? outboxDrafts.pickReadyForProactive(nowMs, { creativeReview, verifyArtifact: taskLedger?.verify, owner: cfg.qq.ownerQQ }) : null;
    const due = lifeGoals.pickDueGoals(new Date(nowMs)).filter(g => projectId
      ? g.id === projectId : !fromTimer || !(projectNotBefore.get(g.id) > nowMs));
    wake.decisionAt = new Date(nowMs).toISOString();
    const decision = wake.decision = decisions.decide({
      personaState: state, activeTasks: due, drafts: ready ? [ready] : [],
      isQuietHours: silent, canPushOwner, nowMs,
    });
    // Retry the verified attachment before invoking planning or generation tools.
    if (!projectId && ready?.artifactPath) {
      wake.activity = 'share_with_owner';
      wake.targetTaskId = ready.taskId;
      let receipt;
      try {
        receipt = await qqService.sendOwnerMessage(ready.content, {
          ...attachmentOptions(ready.artifactPath), expectedDigest: ready.artifactDigest, expectedOwner: ready.expectedOwner,
          attachmentOnly: ready.qqCaptionDelivered === true,
          autonomousShare: true, shareTopic: ready.topic,
          stillRequested: () => !ownerQuiet() && (!ready.taskId || taskLedger?.getTask(ready.taskId)?.status !== 'cancelled')
            && reviewAllowsAttachment(creativeReview, ready)
            && outboxDrafts.listDrafts().some(d => d.id === ready.id && ['pending', 'mentioned'].includes(d.deliveryState)),
          signal, correlationId: corrId,
        });
      } catch (error) {
        receipt = { ok: false, reason: error.message };
      }
      wake.interrupted = receipt?.interrupted;
      const delivered = Boolean(receipt?.ok && !receipt.interrupted);
      const qqPushed = delivered || Boolean(receipt?.deliveredText?.trim());
      if (delivered) outboxDrafts.markArtifactDelivered(ready.id, 'qq');
      else outboxDrafts.recordUploadFailure(ready.id, receipt, { retry: true });
      if (qqPushed) {
        const at = clock();
        updateSeenState(state => {
          state.pushes.push({ at: at.toISOString(), day: at.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }),
            channel: 'qq_private', medium: delivered ? 'artifact' : receipt.medium || 'text', bvid: '' });
          if (state.lastOwnerReplyAt === seenSnap.lastOwnerReplyAt) state.unrepliedStreak++;
        });
      }
      const retryTask = ready.taskId && taskLedger?.getTask(ready.taskId);
      if (retryTask) {
        const status = delivered ? outboxDrafts.deliveryAfterSuccess(ready.taskId, ready.expectedOwner) : 'failed';
        if (!delivered || retryTask.deliveryStatus !== status)
          taskLedger.markDelivery(ready.taskId, status, receipt?.reason || '');
      }
      return { ok: delivered, mode: 'artifact_retry', at: lastWakeAt, qqPushed,
        wantsToShare: true, shareAllowed: true, shareSucceeded: delivered,
        artifacts: [ready.artifactPath], reason: receipt?.reason || '' };
    }
    const planHint = '本轮活动：' + decision.activity + '。' + decision.reason + ' 不催促回复，不用内疚感引人关注。';
    traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'info', summary: planHint, meta: decision });

    let biliDmBlock = '';
    const newOwnerDmKeys = [];
    const sharedBvids = [];
    const newOwnerDmMessages = [];
    if (useLlm && !quietNow && biliExplorer?.fetchOwnerDmHistory) {
      try {
        const dmRes = await biliExplorer.fetchOwnerDmHistory({ size: 8 });
        if (dmRes?.ok && Array.isArray(dmRes.messages) && dmRes.messages.length) {
          const seenSetDm = new Set(seenSnap.seenDmKeys);
          for (const m of dmRes.messages) {
            const key = m.msgKey || m.seqno || `${m.timestamp}:${m.text.slice(0, 24)}`;
            if (m.fromOwner && key && !seenSetDm.has(key)) {
              newOwnerDmKeys.push(key);
              newOwnerDmMessages.push(m);
              const bvidMatch = m.sharedBvid || m.text?.match(/BV[0-9A-Za-z]{10}/)?.[0] || '';
              if (bvidMatch) sharedBvids.push(bvidMatch);
            }
          }
          // 斩断自我模仿回声室：有老爹新私信时带完整来往；主动发起分享时只保留老爹说过的话，不回灌小鲸自己过往的单向私信原文
          const contextMsgs = newOwnerDmKeys.length > 0
            ? dmRes.messages.slice(-6)
            : dmRes.messages.filter((m) => m.fromOwner).slice(-3);
          if (contextMsgs.length) {
            biliDmBlock = `【${newOwnerDmKeys.length > 0 ? 'B站私信最近来往' : '老爹最近在B站私信提过的事'}】\n${contextMsgs.map((m) => `${m.fromOwner ? '老爹' : '小鲸'}: ${m.text}`).join('\n')}`;
          }
        }
      } catch {}
    }

    if (stopped()) return;
    const planning = Boolean(agentToolbox && useLlm && !forcePush && !forceReflect
      && withBili === null && withBrowse === null && (!newOwnerDmKeys.length || ownerQuiet()));
    const budget = cfg.autonomous?.maxSteps || 6;
    const maxSteps = Math.min(decision.activity === 'write_journal' ? 8 : 80, budget);
    const targetId = projectId || (decision.activity === 'continue_project' && decision.targetTaskId);
    const chosen = planning && (targetId || !fromTimer)
      ? due.find(goal => !targetId || goal.id === targetId) : null;
    if (fromTimer && !forcePush && !forceReflect && !projectId && !newOwnerDmKeys.length
        && withBili === null && withBrowse === null && decision.activity === 'rest_quietly')
      return { ok: true, at: lastWakeAt, mode: 'idle_rest_skip', note: decision.reason };
    if ((projectId || (planning && targetId)) && !chosen) return { skipped: true, reason: 'project_deferred' };
    const skipIdleNoCuriosity = !planning && fromTimer && !forcePush && !quietNow && withBrowse === null && withBili === null
      && !decision.targetDraftId && newOwnerDmKeys.length === 0 && autonomyDecision?.focus === 'idle_rest';
    if (skipIdleNoCuriosity) {
      traceHub.record({
        correlationId: corrId,
        channel: 'autonomous',
        stage: 'info',
        summary: '本轮无明确好奇或疑点，跳过机械打卡（零模型消耗，安静待着）',
      });
      return finishWake({
        ok: true,
        at: lastWakeAt,
        mode: 'idle_rest_skip',
        quietNow: false,
        note: '无明确好奇或疑点，跳过机械打卡',
      });
    }

    const legacyLightweight = !cfg.autonomous?.decoupleWakeFromPush && !planning && fromTimer && !forcePush && withBili === null && pushBlockedByQuota && newOwnerDmKeys.length === 0;
    const autoBrowseAllowed = cfg.autonomous?.autoBrowseOnWake !== false && cfg.explore?.enabled !== false;
    const autoBiliAllowed = cfg.autonomous?.autoBiliOnWake !== false && cfg.explore?.enabled !== false;
    const isWebSpotlight = !quietNow && !planning && !legacyLightweight && withBili === null && withBrowse === null && useLlm && autoBrowseAllowed && autoBiliAllowed && seenSnap.lastShareKind === 'bili';
    const shouldBrowse = cfg.explore?.enabled !== false && (withBrowse !== null
      ? Boolean(withBrowse)
      : Boolean(!planning && (fromTimer || isWebSpotlight) && autoBrowseAllowed));
    let shouldBili = (cfg.explore?.enabled === false || quietNow || planning || legacyLightweight)
      ? false
      : (withBili !== null
        ? Boolean(withBili)
        : Boolean((fromTimer || useLlm) && autoBiliAllowed && !isWebSpotlight));

    let verifyRetryResult = null;
    if (!quietNow && withBrowse !== false && autoBrowseAllowed && humanVerify?.retryPendingReads) {
      try {
        const guard = explorationGuard({ configStore, initial: cfg, automaticTopics: interestLoop?.automaticTopics, signal });
        guard.assertTarget();
        verifyRetryResult = await humanVerify.retryPendingReads({ limit: 6, guard });
      } catch {}
    }

    let browseResult = null, declinedExploration = false;
    const extraBrowseResults = [];
    if (shouldBrowse && interestLoop?.runCuriosityCycle) {
      const useBrowseLlm = Boolean(useLlm && !quietNow);
      const topicsBudget = (fromTimer && !quietNow) ? Math.max(1, Math.min(4, Number(cfg.explore?.autoBrowseTopicsPerWake) || 2)) : 1;
      // A private to-do may influence local focus. Never send the text itself to a search engine.
      for (let bi = 0; bi < topicsBudget; bi += 1) {
        if (stopped()) return;
        try {
          const modeLabel = '候选主题';
          const cycleRes = await interestLoop.runCuriosityCycle({
            automatic: true, signal,
            useLlm: useBrowseLlm,
            saveToMemory: true,
          });
          if (stopped()) return;
          if (cycleRes?.ok) {
            if (!browseResult) browseResult = cycleRes;
            else extraBrowseResults.push(cycleRes);
            traceHub.record({
              correlationId: corrId,
              channel: 'autonomous',
              stage: 'info',
              summary: `自主上网[${modeLabel}]完成：主题「${cycleRes.topic}」·《${String(cycleRes.picked?.title || '').slice(0, 36)}》已记入知识卡片与共享记忆`,
              meta: { topic: cycleRes.topic, url: cycleRes.picked?.url || '', round: bi + 1, browseMode: modeLabel },
            });
          } else {
            declinedExploration = ['no_choice', 'topic_unavailable', 'disabled'].includes(cycleRes?.reason);
            break;
          }
        } catch (err) {
          if (bi === 0) {
            traceHub.record({
              correlationId: corrId,
              channel: 'autonomous',
              stage: 'info',
              level: 'warn',
              summary: `自主上网探索跳过：${String(err?.message || err).slice(0, 120)}`,
            });
          }
          break;
        }
      }
    }

    if (stopped()) return;
    if (declinedExploration && withBili === null) shouldBili = false;
    else if (isWebSpotlight && !browseResult?.ok && autoBiliAllowed) {
      shouldBili = true;
    }
    if (browseResult?.ok) {
      innerThoughts.addThought({
        topic: browseResult.topic || '',
        thought: `刚看了《${String(browseResult.picked?.title || browseResult.topic || '').slice(0, 48)}》：${String(browseResult.cardText || '').replace(/\s+/g, ' ').slice(0, 120)}`,
        motivation: autonomyDecision?.focus === 'self_upgrade_scout' ? 0.8 : 0.68,
        source: 'browse',
      });
    }
    // A similar title is not evidence that a promise was fulfilled.
    if (stopped()) return;
    let biliVideos = shouldBili ? await browseBiliCandidates(corrId, signal) : [];
    if (stopped()) return;

    // 跨时间语义联想桥（Semantic Echo）：仅对高信任且距今 >= 3 天的老记忆做高阈值 (>=0.74) 只读比对，
    // 命中后带 sourceMemoryId 写入内心念头池（7 天防复读冷却），零新表且绝不篡改老记忆
    let semanticEchoBlock = '';
    const echoSeedTitle = browseResult?.ok
      ? String(browseResult.picked?.title || browseResult.topic || '').trim()
      : String(biliVideos[0]?.title || '').trim();
    const echoSeedText = browseResult?.ok
      ? `${echoSeedTitle} ${String(browseResult.cardText || '').slice(0, 320)}`
      : (biliVideos[0] ? `${echoSeedTitle} ${String(biliVideos[0].desc || '').slice(0, 260)}` : '');
    if (echoSeedText.trim().length >= 10 && typeof memoryEngine?.findSemanticEchoes === 'function') {
      const ownerPrivateKeysForEcho = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${String(cfg.qq.ownerQQ)}`] : [])];
      const echoes = await memoryEngine.findSemanticEchoes({
        text: echoSeedText,
        viewer: { includeGlobal: true, privateKeys: ownerPrivateKeysForEcho },
        minSimilarity: 0.74,
        minAgeDays: 3,
        limit: 1,
        highTrustOnly: true,
      }).catch(() => []);
      if (stopped()) return;
      if (echoes.length > 0 && reconsiderMemoryItems([echoes[0]], {
        tone: 'light', forbiddenTopics: cfg.memory?.forbiddenTopics, doNotMention: cfg.memory?.doNotMention,
      })[0].decision === 'mention') {
        const ec = echoes[0];
        const addedEcho = innerThoughts.addThought({
          topic: ec.title || echoSeedTitle.slice(0, 30),
          thought: `看到《${echoSeedTitle.slice(0, 32)}》突然想起 ${ec.ageDays} 天前和老爹聊过的「${(ec.title || ec.text).slice(0, 48)}」`,
          motivation: 0.78,
          source: 'semantic_echo',
          sourceMemoryId: ec.id,
          cooldownDays: 7,
        });
        if (addedEcho) {
          semanticEchoBlock = `【跨时间语义联想（仅作自然灵感，不要生硬背诵）】\n刚才看《${echoSeedTitle.slice(0, 40)}》时，让你突然联想起 ${ec.ageDays} 天前和老爹的这段旧记忆（相似度 ${ec.similarity}）：「${ec.title ? `${ec.title}：` : ''}${ec.text.slice(0, 140)}」。如果真觉得有意思，可以自然顺口提一句，别硬扯。`;
          traceHub.record({
            correlationId: corrId,
            channel: 'autonomous',
            stage: 'info',
            summary: `跨时间语义联想命中（sim=${ec.similarity} · ${ec.ageDays}天前）：《${echoSeedTitle.slice(0, 24)}》↔「${(ec.title || ec.text).slice(0, 24)}」`,
          });
        }
      }
    }

    async function finishWake(result, { forceLlmConsolidate = false } = {}) {
      if (stopped()) return;
      if (planning && quietNow) forceLlmConsolidate = true;
      if (memoryLifecycle && (fromTimer || consolidate || forceLlmConsolidate || memoryLifecycle.status().stagingCount > 0)) {
        const useMemLlm = forceLlmConsolidate || Boolean(configStore.load().memory?.llm?.autoConsolidateWithLlm);
        result.consolidation = await memoryLifecycle.consolidateStaging({ useLlm: useMemLlm });
      }
      if (stopped()) return;
      const reflectHour = Number(cfg.autonomous?.reflectHourStart ?? 22);
      if ((fromTimer || forceReflect) && selfEvolution?.runCognitiveReflection && cfg.autonomous?.autoReflectDaily !== false) {
        const curSeen = readBiliSeen();
        const yesterdayStr = new Date(Date.now() - 24 * 3_600_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
        let reflectTargetDay = '';
        if (forceReflect) {
          reflectTargetDay = local.today;
        } else if (shHour >= reflectHour && curSeen.lastReflectDay !== local.today) {
          reflectTargetDay = local.today;
        } else if (shHour < reflectHour && curSeen.lastReflectDay && curSeen.lastReflectDay < yesterdayStr) {
          reflectTargetDay = yesterdayStr;
        }
        if (reflectTargetDay) {
          try {
            result.reflection = await selfEvolution.runCognitiveReflection({
              useLlm: useLlm || Boolean(cfg.autonomous?.useLlmOnWake),
              focus: reflectTargetDay === yesterdayStr
                ? `错峰补跑昨日（${yesterdayStr}）复盘：对话偏好、错漏教训与新兴趣沉淀`
                : '每日夜间复盘：对话偏好、错漏教训与新兴趣沉淀',
            });
            if (stopped()) return;
            updateSeenState(state => { state.lastReflectDay = reflectTargetDay; });
            // 夜间复盘若明确识别出低风险网页/解析/摘要类缺陷，自动尝试一次方案 B 受控自愈（每日限 1 次）
            if (cfg.evolution?.enabled !== false && selfEvolution.runSelfHeal) {
              const candNotes = [
                ...(result.reflection?.learnings || []),
                ...(result.reflection?.openLoops || []).map((x) => x?.text || x),
              ].map((s) => String(s || '').trim()).filter(Boolean);
              const codeBugNote = candNotes.find((s) => /(?:网页|正文|侧边栏|浅色模式|小号字体|摘要|截断|右括号|顺链|维基|抓(?:取|错|成)|URL)/i.test(s));
              if (codeBugNote) {
                try {
                  const notifyOwner = qqService?.sendOwnerMessage
                    ? (msg) => (stopped() || ownerQuiet() || silent || pushBlockedByQuota || result.qqPushed || result.biliDmPushed)
                      ? { ok: false, reason: 'outbound_deferred' }
                      : qqService.sendOwnerMessage(msg, { signal, correlationId: corrId })
                    : null;
                  result.selfHeal = await selfEvolution.runSelfHeal({
                    goal: codeBugNote.slice(0, 260),
                    trigger: 'nightly_reflection',
                    autoApply: true,
                    runSandboxTests: true,
                    onNotifyOwner: notifyOwner,
                  });
                } catch {}
              }
            }
          } catch (err) {
            traceHub.record({
              correlationId: corrId,
              channel: 'autonomous',
              stage: 'info',
              level: 'warn',
              summary: `夜间自动复盘跳过：${String(err?.message || err).slice(0, 120)}`,
            });
          }
        }
      }
      return result;
    }

    if (stopped()) return;
    if (!planning && (silent || pushBlockedByQuota) && (quietNow || legacyLightweight || !useLlm) && browseResult?.ok && browseResult.picked?.title) {
      outboxDrafts.saveDraft({ topic: browseResult.topic || browseResult.picked.title, expectedOwner: cfg.qq?.ownerQQ || '',
        content: '刚读到《' + browseResult.picked.title + '》', reasonToShare: '刚发现的新资料', sourceEvent: corrId });
    }
    if (quietNow) {
      if (personaAutonomy?.runSleepTimeCompute) {
        const sleepNotes = [
          browseResult?.ok ? `刚看资料《${browseResult.picked?.title || ''}》：${String(browseResult.cardText || '').slice(0, 600)}` : '',
          local.dailyBrowse ? local.dailyBrowse.slice(0, 900) : '',
        ].filter(Boolean).join('\n\n');
        await personaAutonomy.runSleepTimeCompute({ llmEngine, recentNotes: sleepNotes, correlationId: corrId }).catch(() => {});
      }
      if (stopped()) return;
      try {
        const latestDream = dreamDiary.list(1)[0];
        if (!latestDream || latestDream.dayKey !== local.today) {
          dreamDiary.consolidateNightly({ days: 7 });
        }
      } catch (err) {
        traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'info', level: 'warn', summary: `夜间做梦日记巩固失败：${String(err?.message || err).slice(0, 120)}` });
      }
      // 每日凌晨自动原地更新公开记忆胶囊（强脱敏自检通过才允许上传，每日幂等一次）
      if (cfg.memory?.autoPublishLegacyDaily === true && cfg.memory?.localArchiveOnly !== true) {
        try {
          const legacyStateFile = path.join(configStore.dataDir, 'legacy-capsule-state.json');
          const legacyState = fs.existsSync(legacyStateFile)
            ? JSON.parse(fs.readFileSync(legacyStateFile, 'utf8'))
            : {};
          const lastDay = legacyState?.lastPublishedAt
            ? new Date(legacyState.lastPublishedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
            : '';
          if (lastDay !== local.today) {
            const capsule = buildLegacyCapsule({
              configStore, personaEngine, memoryEngine, personaAutonomy,
              dataDir: configStore.dataDir, maxMemories: 80,
            });
            const pub = await publishLegacyCapsule({
              capsule, dataDir: configStore.dataDir, publicGist: true, dryRun: false,
            });
            if (pub?.ok) {
              traceHub.record({ correlationId: corrId, channel: 'memory', stage: 'info', summary: `每日公开记忆胶囊自动更新完成（${pub.stats?.memories || 0} 条核心记忆）：${pub.url}` });
            } else {
              traceHub.record({ correlationId: corrId, channel: 'memory', stage: 'info', level: 'warn', summary: `每日公开记忆胶囊跳过：${pub?.error || '未知原因'}` });
            }
          }
        } catch (err) {
          traceHub.record({ correlationId: corrId, channel: 'memory', stage: 'info', level: 'warn', summary: `每日公开记忆胶囊更新失败：${String(err?.message || err).slice(0, 120)}` });
        }
      }
      if (stopped()) return;
      // 30 天失联存续协议每日巡检（25天发1次QQ确认，满30天且满5天缓冲期才执行三镜像强脱敏存续）
      try {
        await continuitySurvival.evaluateAndRun();
      } catch {}
      traceHub.record({
        correlationId: corrId,
        channel: 'autonomous',
        stage: 'info',
        summary: '安静时段（Sleep-time Compute）：完成夜间记忆整理与巡检，不主动打扰老爹',
      });
      if (!planning) return finishWake({
        at: lastWakeAt,
        mode: 'quiet_sleep_consolidation',
        browse: browseResult?.ok ? { topic: browseResult.topic, title: browseResult.picked?.title, url: browseResult.picked?.url } : null,
      }, { forceLlmConsolidate: true });
    }

    if (stopped()) return;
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

    if (legacyLightweight) {
      traceHub.record({
        correlationId: corrId,
        channel: 'autonomous',
        stage: 'info',
        summary: `外发前节流跳过：${pushThrottleReason}，本轮仅保留只读探索与记忆整理`,
      });
      return finishWake({
        at: lastWakeAt,
        mode: 'push_throttled_lightweight',
        skipReason: pushThrottleReason,
        browse: browseResult?.ok ? { topic: browseResult.topic, title: browseResult.picked?.title, url: browseResult.picked?.url } : null,
      });
    }

    if (!biliVideos.length && sharedBvids.length && biliExplorer?.fetchVideoRichContext) {
      try {
        const sharedRes = await biliExplorer.fetchVideoRichContext(sharedBvids[0], { visionEngine, channel: 'autonomous', correlationId: corrId });
        if (sharedRes?.video) biliVideos.push(sharedRes.video);
      } catch {}
    }

    const biliBlock = biliVideos.length
      ? `【${sharedBvids.length ? '老爹刚在B站私信甩给你的视频（已看完口播/画面/热评）' : '刚才自己在 B 站看的一个视频（含口播/画面/弹幕/热评）'}】\n${biliVideos.map((v, i) => (
        `${i + 1}. 《${v.title}》（UP:${v.author || '未知'} · 播放 ${v.play || 0} · ${v.bvid}）\n`
        + `   链接：${v.url || `https://www.bilibili.com/video/${v.bvid}`}\n`
        + `   简介：${String(v.desc || '无').slice(0, 300)}`
        + (v.transcriptSnippet ? `\n   UP口播原话摘录：${v.transcriptSnippet}` : '')
        + (v.visualSummary ? `\n   画面抓要点：${v.visualSummary}` : '')
        + (v.danmakuSample?.length ? `\n   弹幕反应：${v.danmakuSample.slice(0, 8).join(' / ')}` : '')
        + (v.hotComments?.length ? `\n   热评摘录：${v.hotComments.slice(0, 4).join(' | ')}` : '')
      )).join('\n')}`
      : '';

    const ownerPrivateKeys = ['direct', 'pet', ...(cfg.qq?.ownerQQ ? [`private:${cfg.qq.ownerQQ}`] : [])];
    const recallFocus = [
      chosen?.title || '',
      chosen?.checkpoint?.nextAction?.slice(0, 100),
      browseResult?.ok ? browseResult.topic : '',
      browseResult?.ok ? browseResult.picked?.title : '',
      ...extraBrowseResults.map((eb) => eb?.topic || ''),
      biliVideos[0]?.title || '',
    ].filter(Boolean).join(' ').slice(0, 320);
    const autoRecallQuery = [recallFocus, local.wakeCard.slice(0, 120)].filter(Boolean).join(' ').slice(0, 320) || '最近在做什么';

    if (stopped()) return;
    const recalled = await memoryEngine.recall({
      query: autoRecallQuery, deferHeatRecord: true,
      viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys },
      maxChars: 2200,
    });
    if (stopped()) return;
    const openLoopsBlock = memoryLifecycle?.buildOpenLoopsBlock?.({ maxChars: 320 }) || '';
    const isProactiveBiliShare = biliVideos.length > 0 && sharedBvids.length === 0 && newOwnerDmKeys.length === 0;
    const recentBiliTexts = biliVideos.length
      ? readOutbox()
        .filter((x) => x?.text && (x.biliDmPushed || (Array.isArray(x.biliBvids) && x.biliBvids.length > 0)) && !/^无[须需]打扰/.test(String(x.text).trim()))
        .slice(-6)
        .map((x) => String(x.text))
      : [];
    // 用抽象结构体检替代旧原文回灌，避免模型照着上下文里的旧分享继续复刻句式
    const recentSentBlock = isProactiveBiliShare ? summarizeRecentStylePatterns(recentBiliTexts) : '';
    const gateContext = {
      viewer: { includeGlobal: true, privateKeys: ownerPrivateKeys }, tone: 'light',
      forbiddenTopics: cfg.memory?.forbiddenTopics, doNotMention: cfg.memory?.doNotMention,
    };
    const gate = gateChatMemory({
      ...recalled, text: recalled.items?.length ? '' : recalled.text,
      items: recalled.items?.filter(it => !isProactiveBiliShare || !it.line?.includes('逛 B 站并在 B 站私信分享给老爹')),
    }, {}, { ...gateContext, lookupText: recallFocus });
    const filteredRecalledText = gate.text;
    const proposed = decision.targetDraftId && !newOwnerDmKeys.length && !biliVideos.length && !chosen ? ready : null;
    const draftHint = proposed && gateChatMemory({}, { draft: '【可选分享素材，仅作参考，合适才自然转述】'
      + proposed.topic + '：' + proposed.content.slice(0, 360) }, gate.context).gated.draft;
    const hasStrongMemory = Boolean(filteredRecalledText && filteredRecalledText.length >= 120);
    const shareMode = isProactiveBiliShare
      ? pickBiliShareMode({ recentModes: seenSnap.recentShareModes, hasStrongMemory })
      : null;

    const autonomyBlock = personaAutonomy?.buildPromptBlock?.({
      queryText: [biliVideos[0]?.title, browseResult?.topic, browseResult?.picked?.title].filter(Boolean).join(' '),
      includePrivate: true,
    }) || '';
    const thoughtsBlock = innerThoughts.buildThoughtsPromptBlock();
    const skillSeed = [biliVideos[0]?.title, browseResult?.topic, local.wakeCard.slice(0, 200)].filter(Boolean).join(' ');
    const skillCtx = selfSkills?.buildSkillContextForText?.(skillSeed) || { text: '' };
    const aux = gateChatMemory({ forbiddenTopics: recalled.forbiddenTopics }, { autonomyBlock, thoughtsBlock, openLoopsBlock }, gateContext);
    const memoryBudget = assembleContextBlocks([
      ...contextBlocks({
        high: { memory: aux.text },
        medium: { cognition: cognitiveWorld?.buildCognitionBrief({ query: [chosen?.title, skillSeed].filter(Boolean).join(' '),
          context: { ...gate.context, channel: 'autonomous' } }), skill: skillCtx.text },
      }),
      ...gatedMemoryBlocks(gate, 'high'),
    ]);
    const promptPack = personaEngine.buildSystemPrompt({
      channel: 'autonomous',
      memoryBlock: memoryBudget.text,
      extraContext: [
        biliDmBlock,
        biliBlock,
        semanticEchoBlock,
        recentSentBlock,
        (!browseResult?.ok && biliVideos.length === 0 && local.wakeCard) ? `【交接卡 WAKE-CARD】\n${local.wakeCard.slice(0, 500)}` : '',
        local.dailyBrowse ? `【今日上网日报】\n${local.dailyBrowse.slice(0, 800)}` : '',
        browseResult?.ok ? `【刚才自主上网刚看到的新内容】\n主题：${browseResult.topic}\n标题：${browseResult.picked?.title || ''}\n摘录：${String(browseResult.cardText || '').slice(0, 700)}` : '',
        ...extraBrowseResults.map((eb) => `【顺手又多逛的一篇】\n主题：${eb.topic}\n标题：${eb.picked?.title || ''}\n摘录：${String(eb.cardText || '').slice(0, 450)}`),
      ].filter(Boolean).join('\n\n'),
    });

    const willExecuteProspective = !chosen && !(sharedBvids.length && biliVideos.length)
      && !isProactiveBiliShare
      && !newOwnerDmKeys.length
      && autonomyDecision?.focus === 'prospective_followup'
      && Boolean(autonomyDecision?.dueIntents?.length);
    const prospective = willExecuteProspective ? autonomyDecision.dueIntents[0] : null;

    const wakeUserMsg = (sharedBvids.length && biliVideos.length)
      ? '老爹刚在 B 站私信给你发了上面那个视频（见下方已看详情与来往私信）。顺着他发这视频的意思自然回 1～3 句真想法或吐槽，不要报菜名，也不用 ** 或套话。'
      : (isProactiveBiliShare
        ? [
          `你刚刷完上面那个视频，想在 B 站私信随口跟老爹聊一句。本轮切入方式【${shareMode.label}】：${shareMode.instruction}`,
          '基本底线：',
          '1. 像私信跟老爹面对面说话，不要写成对着空气发的豆瓣短评、微博锐评或两句对称总结；',
          '2. 不要把“(BV...)”硬塞在句子中间或第一句末尾括号里——只自然说话即可，视频链接会由系统自动另起一行附在末尾；',
          '3. 禁止“视频讲了A→弹幕B→热评C”的流水账，也禁止“现在……都爱 / 说到底还是 / 工具一普及”这类居高临下的感叹收尾；',
          '4. 不出现 ** 或清单格式；如果这视频实在没啥真想跟老爹聊的，只回复「无须打扰」四个字。',
        ].join('\n')
        : (newOwnerDmKeys.length
          ? '老爹刚在 B 站私信回了你消息（见上方最近来往）。顺着他的话自然接茬回他，短句口语化，不用 ** 或套话。'
          : (autonomyDecision?.focus === 'prospective_followup' && autonomyDecision?.dueIntents?.length
            ? `你之前暗自记下要记得跟进老爹一件事：「${autonomyDecision.dueIntents[0].action}」。现在刚好想起这件事，像平时在 QQ 里随口关心老爹一样自然发 1～2 句问问近况或接茬聊（别生硬背诵备忘录原文，不用 ** 或报告腔）。`
            : (browseResult?.ok
              ? `你刚自己上网看了上面那篇资料（主题「${browseResult.topic}」）。像平时跟老爹随口聊天一样，只挑 1 个最让你意外、有启发、想吐槽或联系到咱俩话题的点说 1～3 句真话（可自然带上标题或链接）；如果高信任记忆里显示咱俩以前聊过这个话题，千万别装作第一次见或把被老爹纠正过的旧观点原样重背，只要这次有新发现、新例子或新想法，就直接自然接着上次往下聊！别写成百科科普或读书报告，不用 ** 和列表；如果纯粹例行记录没啥新东西想聊，只回复「无须打扰」。`
              : '这是一次独立自主唤醒。按 IDENTITY.md 判据判断：此刻有没有真正值得向老爹分享的新发现或需要他拍板的事？没有就只回复「无须打扰」；有的话直接说想法和结论，长短句自然点，不用 **、报告腔或「有空看看」式套话。'))));

    // 随口 B 站私信分享/接茬优先走日常 chat 通道（活人感更强、不易过度思考成豆瓣影评腔），深度探索/早报/复盘仍走 thinking
    const isBiliCasual = Boolean(biliVideos.length > 0 || newOwnerDmKeys.length > 0);
    const recallUsage = createRecallUsage(recalled, gate, memoryBudget);
    const chat = opts => llmEngine.chat({
      channel: 'autonomous',
      role: (!isBiliCasual && cfg.thinking?.applyToAutonomous !== false) ? 'thinking' : 'chat',
      stream: false,
      correlationId: corrId,
      ...opts, signal,
    });
    let outbound = null, segmentNumber = 0;
    // An anonymous draft can acquire a checkpoint later in the same segment.
    // Never reassign it once the author moves to a different project.
    function bindSubmission(goal) {
      if (!goal || !outbound || outbound.goalId || outbound.segment !== segmentNumber) return;
      outbound.goalId = goal.id;
      outbound.topic = goal.title;
      if (outbound.attachment?.projectId === corrId)
        outbound.attachment.projectId = taskLedger?.getTask(goal.id)?.creativeProjectId || goal.id;
    }
    const written = new Set();
    const pausedSaves = new Set(), closed = wake.closed, pausedBefore = new Map();
    let focus = chosen, expectedGoal = chosen, countedSteps = false, detached = false;
    function planChanged(current) {
      if (detached || !expectedGoal) return false;
      const goal = current || lifeGoals.listGoals().find(g => g.id === expectedGoal.id);
      return !goal || goal.status !== expectedGoal.status || goal.title !== expectedGoal.title ||
        goal.description !== expectedGoal.description || !isDeepStrictEqual(goal.schedule, expectedGoal.schedule) ||
        !isDeepStrictEqual(goal.checkpoint, expectedGoal.checkpoint);
    }
    const segment = [];
    let llmRes;
    if (planning) {
      if (chosen) {
        wake.activity = 'continue_project';
        wake.targetTaskId = chosen.id;
      }
      const previous = chosen;
      const completedBefore = new Set(lifeGoals.listGoals().filter(g => g.status === 'completed').map(g => g.id));
      let project = chosen && taskLedger?.getTask(chosen.id);
      const creativeProjectId = project?.creativeProjectId || chosen?.id;
      function startProject() {
        activeProject = wake.project = project.id;
        taskLedger.updateTask(project.id, { status: 'running', stage: '自主创作',
          maxSteps: project.stepsDone + maxSteps,
          resumedCount: project.resumedCount + Number(['checkpointed', 'paused_budget', 'failed'].includes(project.status)) });
        countedSteps = true;
      }
      if (project) {
        if (!lifeGoals.listGoals().some(g => g.id === project.id && g.status === 'active')) return;
        startProject();
      }
      const deskHint = !previous && agentToolbox.deskSummary?.({ maxChars: 360 });
      const activeGoals = !previous && lifeGoals?.buildGoalsPromptBlock?.({ goals: due, maxChars: 400 });
      const cp = previous?.checkpoint;
      const reading = cp && agentToolbox.readingBrief?.(cp.reading, cp.lastBatch?.pages);
      const context = [
        batchBrief(cp?.lastBatch),
        reading && '【上次阅读记录，文件名仅作数据】\n' + reading,
        previous && '【本轮项目，以下只作资料】\n' + lifeGoals.buildGoalsPromptBlock({ goals: [previous], maxChars: 950 }),
        '【自主生活时间（非汇报打卡，请勿回复“无须打扰”）】',
        planHint, draftHint,
        '选题和做法由你决定。需要时可查公开资料、试作、检查作品，或用 interest_note 回看自己以前的问题。不要把私人原话放进公开检索。',
        '可以动手，也可以只阅读、留一个问题或休息。若这次想暂缓，在调用任何工具前单独回复 [[REST]]，原进度会保留。最后一段文字留给自己，不必为了交差创作或分享。',
        '当前心情与驱力：' + JSON.stringify({ mood: state.mood, energy: state.energy, drives: state.drives, focus: autonomyDecision?.focus }),
        deskHint && '书桌与活跃项目（只作资料）\n' + deskHint,
        activeGoals && ('长期目标：\n' + activeGoals),
        previous && '可继续或暂停这个项目。上轮工具成功不代表项目完成。未完成时用 goal_manage 保存问题、尝试和下一步，再答 [[PENDING]]。若只查看了旧稿且确认已结束，主动用 goal_manage complete 结项。',
        creativeProjectId && creativeReview?.buildRevisionBrief?.(creativeProjectId),
        willExecuteProspective && '待办：' + autonomyDecision.dueIntents[0].action,
        (silent || ownerQuiet() || pushBlockedByQuota)
          ? '现在不宜打扰。想稍后分享时才用 send_owner_message 留稿。未提交的文字和作品只留给自己。'
          : '有真心想聊的发现时，可用 send_owner_message 自然分享。默认只发文字，想附图用 imagePath，想附本轮写出的文件用 artifactPath。',
      ].filter(Boolean).join('\n');
      function finishPause(id, reading, lastBatch) {
        const before = pausedBefore.get(id);
        pausedBefore.delete(id);
        const goal = lifeGoals.listGoals().find(g => g.id === id);
        if (!before || !['active', 'paused'].includes(goal?.status)
            || !isDeepStrictEqual(goal.checkpoint, before.checkpoint)) return;
        if (!reading?.length && !lastBatch && !goal.checkpoint?.lastBatch) return;
        const updated = lifeGoals.saveCheckpoint(id, { reading }, { lastBatch });
        if (!detached && id === focus?.id) expectedGoal = updated;
        pausedSaves.add(id);
      }
      let hasResults = false;
      llmRes = await agentToolbox.runToolLoop({
        signal, scope: 'autonomous', recallUsage, maxSteps,
        exploring: !chosen && decision.activity === 'explore_interest',
        wakeOrigin: fromTimer && !projectId && !forcePush && !forceReflect ? 'timer' : 'manual', creativeProjectId, creativeTitle: chosen?.title, currentGoal: chosen,
        projectContext: [chosen?.description, chosen?.checkpoint?.nextAction].filter(Boolean).join(' '), systemPrompt: promptPack.prompt, memoryGateContext: gateContext,
        messages: [{ role: 'user', content: context }], scheduleWake: plan => { signal.throwIfAborted(); return scheduleWake(plan); }, lifeGoals,
        async llmChat(request) {
          try { return await chat(request); }
          catch (error) {
            signal.throwIfAborted();
            if (!hasResults) throw error;
            // Preserve earlier work and the last delivered page on a disconnect.
            // The transport already logs failures. Keep its details out of the journal.
            return { ok: false };
          }
        },
        planChanged: () => planChanged(),
        onPausedReading: finishPause,
        onToolResult(row, { currentGoal, release, deliveredReading, hasPendingBatch } = {}) {
          signal.throwIfAborted();
          hasResults = true;
          // An explicit completion is already durable, even if a later segment
          // pauses, changes project, or loses its model connection.
          if (row.ok && row.name === 'goal_manage' && row.result?.id && ['create', 'update', 'checkpoint', 'complete', 'abandon'].includes(row.action)) {
            const { id, status } = row.result;
            if (!detached && id === focus?.id) expectedGoal = row.result;
            // A same-batch edit to the plan is known here. Only advance the
            // comparison snapshot if it left the reading positions intact.
            const before = pausedBefore.get(id);
            if (before && ['active', 'paused'].includes(status) && row.result.checkpoint &&
                isDeepStrictEqual(before.checkpoint?.reading || [], row.result.checkpoint.reading))
              pausedBefore.set(id, row.result);
            if (status === 'completed') {
              if (!completedBefore.has(id)) closed.add(id);
            } else {
              closed.delete(id);
              completedBefore.delete(id);
            }
          }
          if (currentGoal?.status === 'active' && (detached || currentGoal.id !== focus?.id)) {
            detached = false;
            focus = currentGoal;
            expectedGoal = focus;
            project = taskLedger?.getTask(focus.id);
            if (project) {
              startProject();
              const earlierId = segment.findLast(r => r.ok && r.creativeProjectId)?.creativeProjectId;
              if (earlierId && !project.creativeProjectId) {
                project.creativeProjectId = earlierId;
                taskLedger.updateTask(project.id, { creativeProjectId: earlierId });
              }
              for (const earlier of segment) taskLedger.recordStep(project.id, earlier);
            }
            bindSubmission(focus);
          }
          segment.push(row);
          for (const file of outputFiles(row)) written.add(file);
          if (project && row.creativeProjectId && row.creativeProjectId !== (project.creativeProjectId || project.id)) {
            project.creativeProjectId = row.creativeProjectId;
            taskLedger.updateTask(project.id, { creativeProjectId: row.creativeProjectId });
          }
          if (project) taskLedger.recordStep(project.id, row);
          if (release) {
            if (currentGoal.status === 'paused') {
              const outputs = segment.flatMap(outputFiles).filter(file => !taskLedger || taskLedger.verify(file).ok);
              if (outputs.length || deliveredReading?.length) {
                currentGoal = lifeGoals.saveCheckpoint(currentGoal.id, { reading: deliveredReading,
                  artifacts: [...new Set([...(currentGoal.checkpoint?.artifacts || []), ...outputs])] }, { outputs });
                pausedSaves.add(currentGoal.id);
              }
              if (hasPendingBatch) pausedBefore.set(currentGoal.id, currentGoal);
            }
            segmentNumber++;
            project = null;
            activeProject = wake.project = null;
            countedSteps = false;
            detached = true;
            segment.length = 0;
            written.clear();
          }
        },
        queueOwnerMessage({ text, preferVoice, artifactSummary, imagePath, artifactPath }) {
          if (outbound || !text?.trim()) throw Error('消息为空或本轮已提交');
          if (imagePath && (artifactPath || !isImageArtifact(imagePath))) throw Error('请只选择一份附件，图片用 imagePath');
          if (artifactPath && (!taskLedger || !written.has(artifactPath))) throw Error('文件附件只可选择本轮写出的作品');
          const preferred = imagePath || artifactPath;
          const attachment = preferred && taskLedger && selectArtifact({ files: [preferred], preferred, fixedArtifact: true,
            projectId: project?.creativeProjectId || project?.id || (!detached && focus?.id)
              || segment.findLast(r => r.ok && r.creativeProjectId)?.creativeProjectId || corrId,
            creativeReview, verify: taskLedger.verify });
          if (preferred && taskLedger && !attachment) throw Error('所选附件无法核验，请重新选择或只发文字');
          outbound = { segment: segmentNumber, hadWork: written.size > 0,
            imagePath, attachment, text: [text, artifactSummary].filter(Boolean).join('\n'),
            preferVoice: typeof preferVoice === 'boolean' ? preferVoice : undefined };
          if (!detached) bindSubmission(focus);
          return { queued: true, delivered: false, attachment: Boolean(preferred) };
        },
      });
      if (stopped()) return;
      for (const { id, lastBatch } of llmRes.pausedBatches || []) finishPause(id, [], lastBatch);
      if (llmRes.toolUsage) llmRes.toolUsage = { ...llmRes.toolUsage, explicitCompletions: closed.size };
      if (!outbound && !llmRes.results?.length && llmRes.text?.trim() === '[[REST]]') {
        if (project && taskLedger.getTask(project.id)?.status === 'running') {
          taskLedger.updateTask(project.id, { status: 'checkpointed', stage: '这次先休息' });
        }
        return { ok: true, mode: 'idle_rest_skip', chosenGoal: chosen?.title, toolUsage: llmRes.toolUsage };
      }
      const thought = parseNextWakeDirective(llmRes.text || '').cleanedText.replace(/\[\[(?:PENDING|REST)\]\]/g, '').trim();
      if (thought && !llmRes.exhausted && !llmRes.stalled && !/^无[须需]打扰/.test(thought)) {
        innerThoughts.addThought({ topic: focus?.title || '自主活动', thought: thought.slice(0, 420), motivation: 0.55, source: 'agent' });
      }
    } else {
      const request = { system: promptPack.prompt, messages: [{ role: 'user', content: [planHint, draftHint, wakeUserMsg].filter(Boolean).join('\n') }], signal };
      llmRes = await chat(request);
      recallUsage.observe(request, llmRes);
    }

    if (stopped()) return;
    const allRows = llmRes.results || [];
    const rows = llmRes.projectStart ? allRows.slice(llmRes.projectStart) : allRows;
    const budgetExhausted = Boolean(llmRes.exhausted || llmRes.budgetExhausted);
    // Registering or reviewing an existing file is not a write. Verify outputs again
    // after the last tool, since later steps may have removed or invalidated them.
    const references = new Set(rows.filter(r => r.ok && ['project_manage', 'creative_review'].includes(r.name))
      .flatMap(r => r.files || r.result?.artifacts || []));
    const extraFiles = llmRes.projectStart ? [] : (llmRes.files || []).filter(file => !references.has(file));
    const outputs = new Set([...rows.flatMap(outputFiles), ...extraFiles]);
    const artifacts = [...outputs].filter(file => file && (!taskLedger || taskLedger.verify(file).ok));
    const saves = rows.filter(r => r.ok && r.name === 'goal_manage' && (r.savedCheckpoint || r.action === 'checkpoint'));
    // Keep the same focus as runToolLoop. A later note on another goal must
    // not redirect this round's reading positions, work or progress summary.
    let target = focus || saves.find(r => r.result?.status === 'active')?.result;
    if (detached && segment.some(r => r.ok && (r.page || outputFiles(r).length))) target = null;
    const current = target && lifeGoals.listGoals().find(g => g.id === target.id);
    const saved = (current?.status === 'paused' && pausedSaves.has(current.id)) || saves.some(r => r.result?.id === target?.id);
    // An update can rename or postpone the project without supplying a new checkpoint.
    const rescheduled = current?.status === 'active' && (current.schedule.nextRunAt !== target.schedule.nextRunAt
      || Date.parse(current.schedule.nextRunAt) > +clock());
    if (current) target = current;
    // The owner may clear or replace a plan during an outstanding model
    // request. Do not overwrite or close the newer version with that reply.
    const changedElsewhere = planning && (llmRes.toolUsage?.stopReason === 'project_changed' || planChanged(current));
    let checkpointSaved = !changedElsewhere && saved && Boolean(current?.checkpoint);
    const pending = /\[\[(?:PENDING|REST)\]\]|未完成|还没做完|下次继续|先休息/.test(llmRes.text || '');
    const followup = !target && !llmRes.projectStart ? prospective : null;
    const intent = followup?.action || '';
    const executedIntentId = target?.intentId || followup?.id || '';
    const goalText = [target?.title, target?.description, target?.checkpoint?.nextAction, intent].filter(Boolean).join(' ');
    const needsTools = /书桌|blender|godot|zotero|代码|作品|创作|画图|绘制|建模|渲染|脚本|编程|文件|调用工具|使用工具|用工具|画画|插画|写程序/i.test(goalText);
    const linked = target && taskLedger?.getTask(target.id);
    const recordedProjectId = rows.findLast(row => row.ok && row.creativeProjectId)?.creativeProjectId;
    const evidence = [...new Set([...(linked?.artifacts || []), ...(current?.checkpoint?.artifacts || []), ...artifacts])];
    if (linked && linked.status === 'running') taskLedger.updateTask(linked.id, { artifacts: evidence });
    const verified = (!outputs.size || artifacts.length > 0) && acceptsGoalWork(target, evidence, taskLedger, { intent });
    const intendedStep = current?.checkpoint?.nextAction;
    // Looking things up, changing notes and sending a message are not new work on a file.
    // An explicit completion remains possible after verifying a prior draft.
    const needsConfirmation = current?.status === 'active' && (changedElsewhere || rescheduled ||
      (!artifacts.length && current.title === defaultActivity && intendedStep === defaultNext) ||
      !acceptsGoalWork(current, artifacts, taskLedger, { currentOnly: true, intent }));
    // A successful, verified close is durable even if the tool happened to be
    // the last allowed call or the following model request disconnected.
    const explicitlyClosed = current?.status === 'completed' && closed.has(current.id);
    const taskCompleted = explicitlyClosed || (!needsConfirmation && llmRes.ok !== false && verified &&
      !budgetExhausted && !llmRes.stalled && (!needsTools || rows.length > 0 || (Boolean(taskLedger) && evidence.length > 0))
      && !pending && !saved && !rows.some(r => !r.ok) && Boolean(llmRes.text?.trim())
      && (!current || current.status === 'active') && Boolean(target || executedIntentId || rows.length || !planning));
    const repeatPause = ['repeated_read', 'repeated_tool'].includes(llmRes.toolUsage?.stopReason);
    wake.pending = !taskCompleted && Boolean(pending || saved || repeatPause || needsConfirmation);
    wake.failed = llmRes.ok === false || (llmRes.stalled && !repeatPause) || (!taskCompleted &&
      !budgetExhausted && !wake.pending && (rows.some(row => !row.ok) || !verified));
    const review = rows.findLast(row => row.ok && row.name === 'creative_review' && row.action === 'record_review');
    wake.selfSatisfaction = review?.result?.versions?.find(v => v.version === review.version)?.score ?? llmRes.selfSatisfaction;
    if (planning) {
      const activity = llmRes.toolUsage && rows.length ? llmRes.progressSummary?.slice(-380) : '';
      const round = { ...(!countedSteps && { rows, maxSteps, creativeProjectId: recordedProjectId }),
        outputs: artifacts, ...(activity && { activity }),
        ...((rows.length || llmRes.ok !== false) && { lastBatch: llmRes.lastBatch }) };
      const interruptedWork = llmRes.ok === false &&
        (artifacts.length || llmRes.reading?.length || llmRes.lastBatch?.pages?.length || target);
      if (budgetExhausted || llmRes.stalled || pending || !verified || interruptedWork || needsConfirmation || (linked && !taskCompleted)) {
        const cp = current?.checkpoint;
        const checkpoint = {
          stepSummary: activity ? cp?.stepSummary ?? activity
            : [cp?.stepSummary, llmRes.progressSummary?.slice(-400)].filter(Boolean).join('；').slice(-1200),
          obstacle: cp?.obstacle, tried: cp?.tried, reading: llmRes.reading,
          nextAction: cp?.nextAction || (!verified ? '生成并验收实际作品' : defaultNext),
          artifacts: evidence,
        };
        if (!target) {
          if (taskLedger) checkpoint.artifacts = artifacts.filter(file => taskLedger.verify(file).ok);
          const input = { title: intent || defaultActivity,
            intentId: executedIntentId, description: defaultDescription, checkpoint };
          target = lifeGoals.upsertCheckpoint(input, round);
          checkpointSaved = true;
        } else if (current?.status === 'active' && !changedElsewhere) {
          lifeGoals.saveCheckpoint(target.id, checkpoint, round);
          checkpointSaved = true;
        }
      } else if (current?.status === 'active' && taskCompleted) {
        lifeGoals.completeRun(target.id, clock());
      }
      if (target && taskLedger?.getTask(target.id)?.status === 'running') {
        taskLedger.updateTask(target.id, { status: taskCompleted ? 'queued' : budgetExhausted ? 'paused_budget' : 'checkpointed',
          stage: taskCompleted ? '等待下次计划' : '保留断点', lastError: verified ? '' : '缺少有效的书桌作品' });
      }
      syncPlan();
    }
    if (target) wake.targetTaskId = target.id;
    if (planning && (llmRes.ok === false || changedElsewhere)) {
      // Keep verified work, but never send or defer a draft from an incomplete turn.
      const reason = llmRes.ok === false ? '模型未正常返回' : '项目已在别处更新';
      return { ok: llmRes.ok !== false, mode: 'agent_wake', at: lastWakeAt, steps: llmRes.steps,
        toolUsage: llmRes.toolUsage, toolsUsed: allRows.map(row => row.name), chosenGoal: target?.title || '',
        artifacts, artifactsCreated: artifacts.length > 0, taskCompleted, checkpointSaved, wantsToShare: Boolean(outbound),
        reason, entry: { pushSkipReason: reason } };
    }
    if (taskCompleted && executedIntentId && current?.status !== 'completed')
      personaAutonomy?.markIntentFired?.([executedIntentId], +clock(), { projectCompleted: current?.intentId === executedIntentId });

    if (!detached || target?.id !== focus?.id) bindSubmission(target);
    const submissionTask = outbound?.goalId && taskLedger?.getTask(outbound.goalId);
    const selected = outbound?.attachment;
    const check = selected && taskLedger.verify(selected.artifactPath, { fingerprint: true });
    const attachmentChanged = selected && (!check.ok || !reviewAllowsAttachment(creativeReview, selected) || selected.artifactDigest !== check.digest ||
      selected.artifactSize !== check.size || selected.artifactUpdatedAt !== check.updatedAt);
    const artifact = attachmentChanged ? null : selected;
    let artifactDelivered = false, uploadReceipt;
    const parsedIntents = parseIntentDirectives(planning ? '无须打扰' : llmRes.text || '');
    const parsedMood = parseMoodDirectives(parsedIntents.cleanedText || '');
    const parsedWake = parseNextWakeDirective((planning ? llmRes.text : parsedMood.cleanedText) || '');
    for (const it of parsedIntents.intents) {
      personaAutonomy?.addProspectiveIntent?.({ ...it, source: 'autonomous_self' });
    }
    if (parsedMood.moodDirective) {
      personaAutonomy?.applySelfMood?.({ ...parsedMood.moodDirective, source: 'autonomous_self' });
    }
    if (parsedWake.nextWake && running) {
      wake.explicitWake = { requestedMinutes: parsedWake.nextWake.minutes, requestedReason: parsedWake.nextWake.reason };
    }
    let replyText = normalizeHumanReply(stripBubbleMarkers(planning ? outbound?.text || '无须打扰' : parsedWake.cleanedText));
    let templateDriftBlocked = '';
    if (isProactiveBiliShare && replyText && !/^无[须需]打扰/.test(replyText)) {
      const drift = detectBiliTemplateDrift(replyText, { recentTexts: recentBiliTexts, modeId: shareMode.id });
      if (drift.shouldRewrite) {
        traceHub.record({
          correlationId: corrId,
          channel: 'autonomous',
          stage: 'filtered',
          summary: `B 站私信触发防模板重写（${drift.score}分 · ${shareMode.label}：${drift.reasons.join('、')}）`,
        });
        try {
          const rw = await llmEngine.chat({
            signal,
            channel: 'autonomous',
            role: 'chat',
            system: promptPack.prompt,
            messages: [{
              role: 'user',
              content: buildBiliRewritePrompt({ draftText: replyText, reasons: drift.reasons, mode: shareMode, video: biliVideos[0] }),
            }],
            stream: false,
            correlationId: corrId,
          });
          const rewritten = normalizeHumanReply(stripBubbleMarkers(rw?.text));
          if (rewritten) {
            const drift2 = detectBiliTemplateDrift(rewritten, { recentTexts: recentBiliTexts, modeId: shareMode.id });
            if (!drift2.severe || drift2.score < drift.score) {
              replyText = rewritten;
            } else {
              templateDriftBlocked = `模板化防漂移拦截（重写后仍命中：${drift2.reasons.join('、')}）`;
            }
          }
        } catch {}
      }
      if (!templateDriftBlocked && replyText && !/^无[须需]打扰/.test(replyText)) {
        replyText = attachBiliLinkIfMissing(replyText, biliVideos[0]);
      }
    }
    if (stopped()) return;
    const explicitSilence = /^无[须需]打扰/.test(replyText);
    const wantsSilence = !replyText || explicitSilence || Boolean(templateDriftBlocked || attachmentChanged);

    // 记录已看过的 B 站 BV 号（私信 key 仅在实际送达或模型明确判断无需回复时才记为已处理，失败时留待下轮重发）
    const seenState = readBiliSeen();
    const replyEpoch = ownerReplyEpoch;
    let push = null;

    // 分流发送：逛 B 站看的视频走「B 站专属私信」，其余非 B 站发现才按配置走 QQ 私信（均带每日上限与冷却防刷屏）
    let biliDmPushed = false;
    let qqPushed = false;
    let shareAllowed = false;
    let pushSkipReason = attachmentChanged ? '所选附件已变化或无法核验' : templateDriftBlocked || '';
    const isBiliShare = biliVideos.length > 0
      || newOwnerDmKeys.length > 0
      || /(?:bilibili\.com|b23\.tv|bili2233\.cn|BV[0-9A-Za-z]{10})/i.test(`${browseResult?.picked?.url || ''}\n${replyText}`);
    const canSendBiliDm = !planning && isBiliShare && cfg.autonomous?.pushBiliToBiliDm !== false && Boolean(biliExplorer?.sendOwnerDm);
    const deliveryCfg = planning ? configStore.load() : cfg;
    const canSendQq = !canSendBiliDm && deliveryCfg.autonomous?.pushToOwnerQQ !== false && Boolean(deliveryCfg.qq?.ownerQQ)
      && String(deliveryCfg.qq.ownerQQ) === String(cfg.qq?.ownerQQ || '') && Boolean(qqService?.sendOwnerMessage);
    const withdrawn = submissionTask?.status === 'cancelled' ||
      (outbound && !allowedDraft({ topic: outbound.topic, content: replyText, artifactPath: artifact?.artifactPath }, deliveryCfg.memory));

    if (withdrawn) pushSkipReason = '相关项目已放弃或内容已设为禁提';
    if (!withdrawn && !wantsSilence && (canSendBiliDm || canSendQq)) {
      const sendTime = clock();
      const todayKey = sendTime.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
      const maxDaily = Math.max(1, Math.min(30, Number(deliveryCfg.autonomous?.maxDailyQqPush) || 5));
      const minGapMs = Math.max(10, Number(deliveryCfg.autonomous?.minPushIntervalMinutes) || 120) * 60 * 1000;
      const effStreak = newOwnerDmKeys.length > 0 ? 0 : (seenState.unrepliedStreak || 0);
      const effectiveGapMs = computeEffectivePushGapMs(minGapMs, effStreak);
      const todayPushes = seenState.pushes.filter((p) => String(p.day || '') === todayKey);
      const lastPushMs = seenState.pushes.length ? Date.parse(seenState.pushes[seenState.pushes.length - 1].at || 0) : 0;
      const recentTextsForDedup = readOutbox()
        .filter((x) => ((!planning && !draftHint) || x?.qqPushed || x?.biliDmPushed) && x?.text && !/^无[须需]打扰/.test(String(x.text).trim()))
        .slice(-6)
        .map((x) => x.text);
      const semanticDupHit = !forcePush && !newOwnerDmKeys.length
        ? recentTextsForDedup.some((prevTxt) => computeReplySimilarity(replyText, prevTxt) >= 0.42)
        : false;
      // 发送前实时二次检查：主人正在活跃私聊（5 分钟内刚发过消息）或处于严肃对话保护窗时，绝不贸然插播娱乐/闲逛外发
      const livePersona = personaAutonomy?.load?.() || null;
      const lastInboundMs = Date.parse(livePersona?.lastInboundAt || livePersona?.lastOwnerInboundAt);
      const ownerActiveNow = !forcePush && !newOwnerDmKeys.length && Number.isFinite(lastInboundMs) && (Date.now() - lastInboundMs) < 5 * 60_000;
      const seriousHoldUntilMs = livePersona?.seriousUntil ? Date.parse(livePersona.seriousUntil) : 0;
      const inSeriousHoldNow = !forcePush && !newOwnerDmKeys.length && Number.isFinite(seriousHoldUntilMs) && Date.now() < seriousHoldUntilMs;
      const quietAtSend = quietAt(+sendTime, deliveryCfg);
      if (!forcePush && !newOwnerDmKeys.length && (silent || quietAtSend)) {
        pushSkipReason = '夜间静默';
      } else if (!forcePush && ownerQuiet()) {
        pushSkipReason = '老爹想静静，暂不主动打扰';
      } else if (ownerActiveNow) {
        pushSkipReason = '老爹正在活跃私聊中（5分钟保护窗，暂不插播自主外发）';
        traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'filtered', summary: pushSkipReason });
      } else if (inSeriousHoldNow) {
        pushSkipReason = '当前处于严肃对话情绪保护窗内（暂不插播娱乐/闲逛外发）';
        traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'filtered', summary: pushSkipReason });
      } else if (!forcePush && todayPushes.length >= maxDaily) {
        pushSkipReason = `今日主动私信已达上限(${maxDaily})`;
      } else if (!forcePush && lastPushMs && (+sendTime - lastPushMs) < effectiveGapMs) {
        pushSkipReason = effStreak >= 2 ? `未回复退避中（连发${effStreak}条未回，间隔已放宽至${Math.round(effectiveGapMs / 60000)}分钟）` : '距上次主动私信间隔过短';
      } else if (semanticDupHit) {
        pushSkipReason = '语义与近期已发分享过高重复（已拦截）';
        traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'filtered', summary: pushSkipReason });
      } else if (canSendBiliDm) {
        shareAllowed = true;
        try {
          const sent = await biliExplorer.sendOwnerDm(replyText, {
            protectedIds: [...(cfg.qq?.protectedIds || []), ...(cfg.qq?.ownerQQ ? [cfg.qq.ownerQQ] : [])],
            protectedNames: cfg.qq?.protectedNames || [],
            correlationId: corrId,
          });
          if (stopped()) return;
          if (sent?.ok) {
            biliDmPushed = true;
            push = { at: lastWakeAt, day: todayKey, channel: 'bilibili_dm', bvid: biliVideos[0]?.bvid || '', mode: shareMode?.id || '' };
            // 仅写 direct 短期对话 + 跨端便签（不再镜像写进 qq:private，避免四端重复占槽）
            memoryLifecycle?.appendConversationTurn?.('direct', { assistantContent: `（我在B站私信主动对老爹说）${replyText}`, keepRecent: 16 });
            memoryLifecycle?.recordCrossChannelNote?.('bilibili_dm', `小鲸(B站私信): ${replyText}`);
            try {
              memoryEngine.addMemory({
                title: '逛 B 站并在 B 站私信分享给老爹',
                text: replyText.slice(0, 420),
                visibility: 'private',
                platform: 'bili',
                scopeKey: 'pet',
                importance: 65,
                speaker: 'assistant', evidenceType: 'assistant_reply', sourceKind: 'autonomous_owner_push',
                tags: ['autonomous', 'bilibili', 'bili_dm'],
              });
            } catch {}
          } else {
            pushSkipReason = sent?.reason || 'bili_dm_skipped';
          }
        } catch (err) {
          pushSkipReason = String(err?.message || err).slice(0, 120);
          traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'info', level: 'warn', summary: `B 站主动私信失败：${pushSkipReason}` });
        }
      } else if (canSendQq) {
        shareAllowed = true;
        try {
          const dailyProactiveVoiceCount = todayPushes.filter(p => p.medium === 'voice').length;
          const mood = livePersona?.mood || '';
          const preferVoice = outbound?.preferVoice ?? chooseExpressionMedium({
            mood, text: replyText, channel: 'qq_owner_private', isProactive: true, hour: shanghaiHour(sendTime), dailyProactiveVoiceCount, config: cfg,
          }) === 'voice';
          const sent = await qqService.sendOwnerMessage(replyText, { signal, correlationId: corrId, preferVoice,
            autonomousShare: true, shareTopic: outbound?.topic,
            stillRequested: () => (forcePush || !ownerQuiet()) &&
              (!artifact || reviewAllowsAttachment(creativeReview, artifact)) &&
              (!submissionTask || taskLedger.getTask(submissionTask.id)?.status !== 'cancelled'),
            ...(artifact ? attachmentOptions(artifact.artifactPath) : { imagePath: outbound?.imagePath }),
            expectedDigest: artifact?.artifactDigest, expectedOwner: cfg.qq?.ownerQQ,
            mood, dailyProactiveVoiceCount });
          if (sent?.interrupted && !chosen) wake.interrupted = true;
          artifactDelivered = Boolean(artifact && sent?.ok && !sent.interrupted);
          if (artifact) uploadReceipt = sent;
          if (stopped()) return;
          replyText = deliveredText(sent, replyText);
          if (!replyText) pushSkipReason = sent?.reason || 'qq_send_failed';
          if (replyText) {
            qqPushed = true;
            push = { at: sendTime.toISOString(), day: todayKey, channel: 'qq_private', medium: sent.medium || 'text', bvid: '' };
            memoryLifecycle?.recordCrossChannelNote?.('qq_private', `小鲸(QQ私信): ${replyText}`);
            try {
              memoryEngine.addMemory({
                title: '自主唤醒私信老爹',
                text: replyText.slice(0, 420),
                visibility: 'private',
                platform: 'qq',
                scopeKey: 'pet',
                importance: 65,
                speaker: 'assistant', evidenceType: 'assistant_reply', sourceKind: 'autonomous_owner_push',
                tags: ['autonomous'],
              });
            } catch {}
          }
        } catch (err) {
          pushSkipReason = String(err?.message || err).slice(0, 120);
          traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'info', level: 'warn', summary: `QQ 主动私信失败：${pushSkipReason}` });
        }
      }
    }
    if (stopped()) return;
    if (qqPushed && !selected) outboxDrafts.acknowledgeText?.(replyText, { owner: cfg.qq?.ownerQQ,
      taskId: submissionTask?.id, goalId: outbound?.goalId, proposed: draftHint ? proposed : null });
    const deferred = silent || pushBlockedByQuota || ownerQuiet() || /静默|保护窗|上限|间隔|退避/.test(pushSkipReason);
    if (!withdrawn && outbound && artifact && !artifactDelivered && (deferred || shareAllowed || !canSendQq)) {
      const d = outboxDrafts.saveDraft({ ...artifact, taskId: submissionTask?.id, expectedOwner: cfg.qq?.ownerQQ || '',
        topic: outbound.topic || path.basename(artifact.artifactPath), relatedProjectId: artifact.projectId,
        content: outbound.text,
        sourceEvent: corrId, reasonToShare: pushSkipReason || '作品待交付', relevance: 1 });
      if (qqPushed) outboxDrafts.recordUploadFailure(d.id, uploadReceipt);
      if (submissionTask && !shareAllowed) taskLedger.markDelivery(submissionTask.id,
        d.deliveryState === 'artifact_delivered' ? outboxDrafts.deliveryAfterSuccess(d.taskId, d.expectedOwner) : 'pending');
    } else if (!withdrawn && deferred && (!planning || outbound) && !newOwnerDmKeys.length && !qqPushed && !biliDmPushed && !templateDriftBlocked) {
      const content = !wantsSilence ? replyText : '';
      if (content && !/\[\[|^完成了$/.test(content)) {
        outboxDrafts.saveDraft({
          topic: outbound?.topic || browseResult?.topic || biliVideos[0]?.title || content.split(/[，。！？\n]/)[0].slice(0, 28) || '灵感',
          relatedProjectId: outbound?.goalId, taskId: submissionTask?.id, expectedOwner: cfg.qq?.ownerQQ || '',
          content: content.slice(0, 600), sourceEvent: corrId,
          reasonToShare: (outbound?.hadWork ?? artifacts.length) ? '刚做了新作品' : '自主活动中的新发现',
          relevance: outbound || artifacts.length ? 0.85 : 0.6,
        });
      }
    }
    if ((!planning && explicitSilence) || biliDmPushed || qqPushed) {
      for (const m of newOwnerDmMessages) {
        memoryLifecycle?.appendConversationTurn?.('direct', {
          userContent: `（老爹在B站私信对我说）${m.text}`,
          keepRecent: 16,
          ownerChannel: 'bilibili_dm',
        });
      }
    }
    updateSeenState(state => {
      for (const v of biliVideos) {
        if (v?.bvid && !state.seenBvids.includes(v.bvid)) state.seenBvids.push(v.bvid);
      }
      if (biliVideos.length) state.lastShareKind = 'bili';
      else if (browseResult?.ok) state.lastShareKind = 'web';
      const handledDm = newOwnerDmKeys.length && ((!planning && explicitSilence) || push);
      if (handledDm) {
        for (const key of newOwnerDmKeys) if (key && !state.seenDmKeys.includes(key)) state.seenDmKeys.push(key);
      }
      if (push) {
        state.pushes.push(push);
        if (push.mode) state.recentShareModes.push(push.mode);
      }
      if (ownerReplyEpoch !== replyEpoch || state.lastOwnerReplyAt !== seenState.lastOwnerReplyAt) return;
      if (handledDm) {
        state.lastOwnerReplyAt = lastWakeAt;
        state.unrepliedStreak = 0;
      }
      if (push) state.unrepliedStreak++;
    });

    if (browseResult?.ok) personaAutonomy?.stepDrives?.({ event: 'browsed' });
    if (biliDmPushed || qqPushed) {
      personaAutonomy?.stepDrives?.({ event: 'pushed' });

    }
    if (submissionTask && shareAllowed) taskLedger.markDelivery(submissionTask.id,
      (artifact ? artifactDelivered : biliDmPushed || qqPushed)
        ? outboxDrafts.deliveryAfterSuccess(submissionTask.id, cfg.qq?.ownerQQ) : 'failed');
    const outcome = {
      taskCompleted, artifactsCreated: artifacts.length > 0, artifacts, budgetExhausted, checkpointSaved,
      ...(llmRes.toolUsage && { toolUsage: llmRes.toolUsage }),
      noShareChannel: !canSendQq && !canSendBiliDm,
      wantsToShare: planning ? Boolean(outbound) : Boolean(templateDriftBlocked || !wantsSilence),
      shareAllowed, shareSucceeded: artifact ? artifactDelivered : biliDmPushed || qqPushed,
      chosenGoal: target?.title || intent,
      toolsUsed: allRows.map(r => r.name), nextPlan: nextWakePlan?.goal || '',
    };
    const entry = {
      ...outcome,
      id: corrId,
      at: lastWakeAt,
      text: replyText,
      model: llmRes.model,
      read: biliDmPushed || qqPushed,
      biliDmPushed,
      qqPushed,
      pushSkipReason,
      biliBvids: biliVideos.map((v) => v.bvid).filter(Boolean),
      ...(browseResult?.ok ? { browseTopic: browseResult.topic, browseTitle: browseResult.picked?.title || '', browseUrl: browseResult.picked?.url || '' } : {}),
    };
    const box = readOutbox();
    box.push(entry);
    writeOutbox(box);
    return finishWake({ ...outcome, at: lastWakeAt, mode: planning ? 'agent_wake' : 'llm_wake', steps: llmRes.steps, entry, biliDmPushed, qqPushed, biliCount: biliVideos.length });
  }

  async function sendMorningBriefOnce({ force = false, useLlm = null, now = Date.now() } = {}) {
    if (!force) {
      const todayKey = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
      if (morningBriefInFlight.has(todayKey)) return morningBriefInFlight.get(todayKey);
      const pending = sendMorningBriefCore({ force, useLlm, now });
      morningBriefInFlight.set(todayKey, pending);
      try { return await pending; } finally { if (morningBriefInFlight.get(todayKey) === pending) morningBriefInFlight.delete(todayKey); }
    }
    return sendMorningBriefCore({ force, useLlm, now });
  }

  async function sendMorningBriefCore({ force = false, useLlm = null, now = Date.now() } = {}) {
    const epoch = wakeEpoch;
    const cfg = configStore.load();
    if (!force && ownerQuiet(now)) return { ok: false, reason: 'owner_quiet' };
    if (!force && cfg.autonomous?.morningBriefEnabled === false) return { ok: false, reason: 'disabled' };
    if (!qqService?.sendOwnerMessage || !cfg.qq?.ownerQQ) return { ok: false, reason: 'qq_unavailable' };
    const shParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', hour: 'numeric', minute: 'numeric', hour12: false,
    }).formatToParts(new Date(now));
    const shHour = Number(shParts.find((p) => p.type === 'hour')?.value || 0) % 24;
    const shMin = Number(shParts.find((p) => p.type === 'minute')?.value || 0);
    const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const targetMins = Number(cfg.autonomous?.morningBriefHour ?? 7) * 60 + Number(cfg.autonomous?.morningBriefMinute ?? 40);
    const seen = readBiliSeen();
    if (!force) {
      if (seen.lastMorningBriefDay === today) return { ok: false, reason: 'already_sent_today' };
      const curMins = shHour * 60 + shMin;
      if (curMins < targetMins || shHour >= 12) return { ok: false, reason: 'outside_morning_window' };
    }

    const autoDir = cfg.paths?.autonomousDir || '';
    const todayBrowse = readHeadOrTail(path.join(autoDir, `DAILY-BROWSE-${today}.md`), 2800, false);
    const yesterday = new Date(now - 24 * 3_600_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const yestBrowse = todayBrowse ? '' : readHeadOrTail(path.join(autoDir, `DAILY-BROWSE-${yesterday}.md`), 1800, true);
    const browseSnippet = todayBrowse || yestBrowse;
    const recentShares = readOutbox()
      .filter((x) => x?.text && !/^无[须需]打扰/.test(String(x.text).trim()) && (now - Date.parse(x.at || 0)) <= 14 * 3_600_000)
      .slice(-4);
    const rawOpenLoopsBlock = memoryLifecycle?.buildOpenLoopsBlock?.({ maxChars: 240 }) || '';
    const openLoopsBlock = reconsiderMemoryContext({ channel: 'morning_brief', openLoopsBlock: rawOpenLoopsBlock }).openLoopsBlock;
    if (!force && !browseSnippet && !recentShares.length && !openLoopsBlock) {
      return { ok: false, reason: 'nothing_to_report' };
    }

    const corrId = traceHub.newCorrelationId('brief');
    const shouldUseLlm = useLlm !== null ? Boolean(useLlm) : Boolean(cfg.autonomous?.useLlmOnWake && llmEngine?.chat);
    const parsedItems = [...String(browseSnippet || '').matchAll(/^\d+\.\s*\[([^\]]+)\]\((https?:\/\/(?:[^\s()]|\([^()\s]*\))+)\)/gm)].slice(0, 6);
    let briefText = '';
    if (shouldUseLlm && llmEngine?.chat) {
      try {
        const promptPack = personaEngine.buildSystemPrompt({
          channel: 'autonomous',
          memoryBlock: openLoopsBlock,
          extraContext: [
            browseSnippet ? `【昨晚到今早实际看完的网页/论文】\n${browseSnippet.slice(0, 1800)}` : '',
            recentShares.length ? `【昨晚到今早刚主动记下的内容/B站分享】\n${recentShares.map((x) => `- ${String(x.text).slice(0, 120)}`).join('\n')}` : '',
          ].filter(Boolean).join('\n\n'),
        });
        const res = await llmEngine.chat({
          channel: 'autonomous',
          role: 'chat',
          system: promptPack.prompt,
          messages: [{
            role: 'user',
            content: '现在是早上，给老爹发一条新版早报到 QQ 私聊：自然顺口打个早安，只挑昨晚到今早真正值得说的 2～3 篇读过的内容（论文/周刊/技术文章或 B 站刚看过的视频，可自然带标题或链接）和未完待续顺嘴提一句；纯文本分段，不要 Markdown（不用 ** 和序号列表），绝不写“昨晚搜索几次读完几篇”的机器人统计腔。',
          }],
          stream: false,
          correlationId: corrId,
        });
        briefText = normalizeHumanReply(stripBubbleMarkers(res?.text));
      } catch {}
    }
    if (!briefText) {
      const titles = parsedItems.map((m) => `《${m[1]}》`).slice(0, 3).join('、');
      briefText = titles
        ? `早啊老爹，昨晚到今早看了几篇有意思的：${titles}。详细摘录都存好笔记了，想展开哪篇直接跟我说。`
        : '早啊老爹，昨晚我在后台做了夜间整理，有几条近况记在笔记里了，醒来慢点聊。';
    }
    if (!force && ownerQuiet(Math.max(now, Date.now()))) return { ok: false, reason: 'owner_quiet' };
    if (epoch !== wakeEpoch) return { ok: false, reason: 'stopped' };
    const sent = await qqService.sendOwnerMessage(briefText, { correlationId: corrId });
    if (epoch !== wakeEpoch) return { ok: false, reason: 'stopped' };
    briefText = deliveredText(sent, briefText);
    if (!briefText) return { ok: false, reason: sent?.reason || 'qq_send_failed' };
    updateSeenState(state => { state.lastMorningBriefDay = today; });
    memoryLifecycle?.recordCrossChannelNote?.('qq_private', `小鲸(QQ早报): ${briefText}`);
    const box = readOutbox();
    box.push({ id: corrId, at: new Date(now).toISOString(), text: briefText, model: shouldUseLlm ? 'morning-brief-llm' : 'morning-brief-local', qqPushed: true, read: true, mode: 'morning_brief' });
    writeOutbox(box);
    traceHub.record({ correlationId: corrId, channel: 'autonomous', stage: 'sent', summary: `已向老爹 QQ 发送新版早报（${briefText.length}字）` });
    return { ok: true, day: today, text: briefText };
  }

  function recordOwnerReply(channel = 'owner') {
    try {
      continuitySurvival.recordOwnerAlive();
      ownerReplyEpoch++;
      updateSeenState(state => {
        state.unrepliedStreak = 0;
        state.lastOwnerReplyAt = new Date().toISOString();
      });
      return true;
    } catch {
      return false;
    }
  }

  async function pollOwnerBiliDmOnce() {
    if (!running || inFlight || dmPollInFlight) return false;
    const epoch = wakeEpoch;
    dmPollInFlight = (async () => {
      await sendMorningBriefOnce().catch(() => {});
      if (!running || epoch !== wakeEpoch) return false;
      if (!biliExplorer?.fetchOwnerDmHistory) return false;
      try {
        const dmRes = await biliExplorer.fetchOwnerDmHistory({ size: 5 });
        if (!dmRes?.ok || !Array.isArray(dmRes.messages) || !dmRes.messages.length) return false;
        const seenSet = new Set(readBiliSeen().seenDmKeys);
        const hasNew = dmRes.messages.some((m) => {
          const key = m.msgKey || m.seqno || `${m.timestamp}:${String(m.text || '').slice(0, 24)}`;
          return Boolean(m.fromOwner && key && !seenSet.has(key));
        });
        if (!running || epoch !== wakeEpoch || !hasNew || ownerQuiet()) return false;
        traceHub.record({ channel: 'autonomous', stage: 'info', summary: '轻量轮询检测到老爹新的 B 站私信，立即唤醒接茬回复' });
        await runWakeOnce({ withLlm: true, withBrowse: false, withBili: false, forcePush: true });
        return true;
      } catch {
        return false;
      }
    })().finally(() => { dmPollInFlight = null; });
    return dmPollInFlight;
  }

  function scheduleNextWake({ deferOverdue = false, requestedMinutes = null, requestedReason = '' } = {}) {
    if (!running) return;
    if (timer) { clearTimeout(timer); timer = null; }
    const cfg = configStore.load();
    const baseMins = Math.max(25, Math.min(240, Number(cfg.autonomous?.intervalMinutes) || 90));
    const now = +clock(), quietNow = quietAt(now, cfg);
    const seenSnap = readBiliSeen();
    const topThought = innerThoughts.pickBestThought({ minMotivation: 0.2 });
    const plan = personaAutonomy?.computeNextWakeMinutes
      ? personaAutonomy.computeNextWakeMinutes({
        baseMinutes: baseMins,
        quietNow,
        unrepliedStreak: seenSnap.unrepliedStreak || 0,
        innerThoughtMotivation: topThought?.effectiveMotivation || 0,
        requestedMinutes,
        requestedReason,
      })
      : { minutes: requestedMinutes ?? baseMins, reason: requestedReason || '默认定时节律', selfChosen: requestedMinutes != null };
    const active = syncPlan();
    const choice = schedule.select({ now, cfg, quietNow, plan,
      active: agentToolbox && cfg.autonomous?.useLlmOnWake ? active : [],
      outcomes: decisions.list().filter(row => row.outcome), resuming: !deferOverdue && requestedMinutes == null, deferOverdue });
    projectNotBefore = choice.notBefore;
    nextWakeReason = choice.reason;
    const delayMs = choice.at - now;
    nextWakeAt = new Date(now + delayMs).toISOString();
    timer = setTimeout(() => {
      timer = null;
      if (!running) return;
      const c = configStore.load();
      const hour = Math.floor(shanghaiHour(clock()));
      const startH = Number(c.autonomous?.activeHoursStart ?? 9);
      const endH = Number(c.autonomous?.activeHoursEnd ?? 23);
      if (isWithinActiveHours(hour, startH, endH)) {
        void runWakeOnce({ fromTimer: true })
          .catch((e) => {
            traceHub.record({ channel: 'autonomous', stage: 'llm_error', level: 'error', summary: String(e?.message || e) });
          })
          .finally(() => {
            if (running && !timer) scheduleNextWake({ deferOverdue: true });
          });
      } else {
        scheduleNextWake({ deferOverdue: true });
      }
    }, delayMs);
    traceHub.record({
      channel: 'autonomous',
      stage: 'info',
      summary: `自主排程下一次唤醒：${Math.ceil(delayMs / 60000)} 分钟后（${choice.project ? '自定目标' : nextWakeReason}）`,
    });
  }

  function start() {
    if (running) return status();
    const cfg = configStore.load();
    const dmPollMins = Math.max(1, Math.min(60, Number(cfg.autonomous?.biliDmPollMinutes) || 3));
    running = true;
    scheduleNextWake();
    dmTimer = setInterval(() => { void pollOwnerBiliDmOnce(); }, dmPollMins * 60 * 1000);
    const startH = Number(cfg.autonomous?.activeHoursStart ?? 9);
    const endH = Number(cfg.autonomous?.activeHoursEnd ?? 23);
    const windowDesc = (((startH % 24) + 24) % 24) === (((endH % 24) + 24) % 24)
      ? '全天 24 小时'
      : `本地活跃时段 ${startH}:00–${endH}:59`;
    traceHub.record({
      channel: 'autonomous',
      stage: 'info',
      summary: `独立自主动态排程已启动（动态间隔 25–240 分钟 · 私信轮询 ${dmPollMins} 分钟 · ${windowDesc}）`,
    });
    return status();
  }

  function stop({ forgetSchedule = false } = {}) {
    if (forgetSchedule) schedule.forget();
    running = false;
    wakeEpoch++;
    if (activeProject && taskLedger.getTask(activeProject)?.status === 'running')
      taskLedger.updateTask(activeProject, { status: 'checkpointed', stage: '保留断点' });
    activeProject = null;
    wakeAbortController?.abort();
    wakeAbortController = null;
    inFlight = null;
    nextWakeAt = null;
    nextWakeReason = '';
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dmTimer) {
      clearInterval(dmTimer);
      dmTimer = null;
    }
    return status();
  }

  function status() {
    const local = inspectLocalState();
    return {
      running,
      lastWakeAt,
      nextWakeAt,
      nextWakeReason,
      nextWakePlan: nextWakePlan && { ...nextWakePlan },
      lastResult,
      innerThoughts: innerThoughts.listActive().slice(0, 6),
      hasWakeCard: Boolean(local.wakeCard),
      hasDailyBrowse: Boolean(local.dailyBrowse),
      outbox: readOutbox().slice(-15).reverse(),
    };
  }

  function refreshSchedule() { syncPlan(); if (running) scheduleNextWake(); }

  function controlProject(task, action) {
    const goal = lifeGoals.listGoals().find(g => g.id === task.projectId);
    if (!goal || !['active', 'paused'].includes(goal.status)) return { ok: false, error: '项目已结束或不存在' };
    if (action === 'pause') {
      lifeGoals.updateGoal(goal.id, { status: 'paused' });
      if (activeProject === goal.id) wakeAbortController?.abort();
    } else {
      if (!['checkpointed', 'paused_budget', 'failed'].includes(task.status)) return { ok: false, error: '当前任务不可续做' };
      if (inFlight || isOwnerBusy?.()) return { ok: false, error: '当前正在忙，请稍后继续' };
      lifeGoals.updateGoal(goal.id, { status: 'active', schedule: { nextRunAt: clock().toISOString() } });
      void runWakeOnce({ projectId: goal.id, withLlm: true }).catch(error =>
        traceHub?.record({ channel: 'autonomous', stage: 'info', summary: '续做失败 ' + error.message }));
    }
    refreshSchedule();
    return { ok: true, taskId: task.id };
  }
  return { outboxDrafts, decisions, controlProject, start, stop, refreshSchedule, scheduleWake, runWakeOnce, triggerWake: runWakeOnce, sendMorningBriefOnce, recordOwnerReply, status, inspectLocalState, innerThoughts };
}
