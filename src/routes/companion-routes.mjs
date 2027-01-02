import { createPersonalSpace } from '../personal-space.mjs';
import { projectTitle } from '../project-brief.mjs';
import { createLifeGoals } from '../life-goals.mjs';
import { createDreamDiary } from '../dream-and-forget.mjs';
import path from 'node:path';
import { mediaTypes } from '../xiaojing-desk.mjs';
import { createGrowthJournal } from '../growth-journal.mjs';
import { readLifeJournal } from '../life-journal.mjs';
import { AUTONOMY_PRESETS, resolveEffectiveAutonomy } from '../config.mjs';
import { readJsonBody, sendJson } from './http.mjs';

export function createCompanionRoutes({
  cognitiveWorld, evolutionLab, selfEvolution, memoryEngine, interestLoop,
  configStore, autonomousLoop, xiaojingDesk, backgroundWorker, taskLedger, creativeReview, creativeStudio,
  stickerStore, reminderService, groupAmbient, screenWatcher, watchTogether = null, systemAudio = null, duplexVoice = null, agentWatcher = null, personaAutonomy = null, traceHub,
}) {
  const space = createPersonalSpace({ dataDir: configStore.dataDir, desk: xiaojingDesk });
  const goals = createLifeGoals({ dataDir: configStore.dataDir, taskLedger });
  const diary = createDreamDiary({ dataDir: configStore.dataDir });
  const shanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
  function today() {
    const date = shanghai.format(new Date());
    const entries = [];
    function add(at, source, summary, anchor, extra = []) {
      if (Number.isFinite(Date.parse(at)) && shanghai.format(new Date(at)) === date)
        entries.push({ at, source, summary, evidenceAnchors: [anchor, ...extra] });
    }
    for (const row of readLifeJournal(configStore.dataDir, 200))
      add(row.at, 'journal', row.summary, 'life-journal.jsonl#' + row.at, row.artifacts);
    for (const t of taskLedger.listTasks())
      add(t.updatedAt, 'task', t.title + ' · ' + (t.stage || t.status), 'task-ledger.json#' + t.id, t.artifacts);
    const profile = space.read();
    for (const post of profile.blogPosts) add(post.createdAt, 'post', post.title, 'personal-space.json#' + post.id);
    for (const file of profile.pinnedArtifacts) {
      const check = taskLedger.verify(file);
      if (check.ok) add(check.updatedAt, 'artifact', '置顶作品更新 · ' + file, file);
    }
    for (const d of diary.list(30)) add(d.createdAt, 'dream', '梦境日记 · ' + d.mood, 'dream-diary.json#' + d.id,
      (d.evidenceAnchors || []).map(a => a.eventId).filter(Boolean));
    entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const isToday = at => shanghai.format(new Date(at)) === date;
    const drafts = autonomousLoop.outboxDrafts.listDrafts({ includeExpired: true })
      .filter(d => isToday(d.createdAt)).map(({ id, topic, status, createdAt, reasonToShare }) =>
        ({ id, topic, status, createdAt, reasonToShare }));
    const decisions = autonomousLoop.decisions.list().filter(d => isToday(d.at))
      .map(({ at, activity, reason, targetTaskId, targetDraftId }) => ({ at, activity, reason, targetTaskId, targetDraftId }));
    return { ok: true, date, drafts, decisions, timeZone: 'Asia/Shanghai', entries };
  }
  const control = action => async (_req, res, id) => {
    const task = taskLedger.getTask(id);
    if (!task) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    const result = task.kind === 'autonomous_project' ? autonomousLoop.controlProject(task, action)
      : action === 'resume' ? backgroundWorker.resumeTask(id) : backgroundWorker.pauseTask(id);
    sendJson(res, result.ok ? 200 : 409, result);
  };
  const sessionBootMs = Date.now();
  function sendLevel(res, cfg) {
    const effective = resolveEffectiveAutonomy(cfg);
    sendJson(res, 200, { ok: true, level: effective.autonomyLevel, effective });
  }
  return [
    ['GET /api/cognitive/world', async (_req, res) => sendJson(res, 200, {
      ok: true, stats: cognitiveWorld.stats(), selfPortrait: cognitiveWorld.getSelfPortrait(),
      recentNodes: cognitiveWorld.queryWorld({ limit: 20 }),
    })],
    ['GET /api/evolution/lab', async (_req, res) => sendJson(res, 200, {
      ok: true, failures: evolutionLab.listFailures(), experiments: evolutionLab.listExperiments(),
      failureClusters: evolutionLab.clusterFailures(), memoryPerf: memoryEngine.getPerfMetrics(),
    })],
    ['POST /api/evolution/lab/auto-draft', async (req, res) => {
      const { minOccurrences } = await readJsonBody(req);
      sendJson(res, 200, { ok: true, experiments: evolutionLab.autoDraftExperimentFromClusters({ minOccurrences }) });
    }],
    ['POST /api/evolution/lab/:id/evaluate', async (req, res, id) => {
      const metrics = await readJsonBody(req);
      sendJson(res, 200, { ok: true, experiment: evolutionLab.evaluateExperiment(id, metrics) });
    }],
    ['POST /api/evolution/lab/:id/propose', async (_req, res, id) => {
      try {
        const experiment = await evolutionLab.stageProposalFromExperiment(id, { selfEvolution });
        sendJson(res, 200, { ok: true, experiment, proposalId: experiment.proposalId });
      } catch (error) { sendJson(res, 400, { ok: false, error: error.message }); }
    }],
    ['GET /api/creative/projects', async (_req, res) =>
      sendJson(res, 200, { ok: true, projects: creativeReview.listProjects() })],
    ['POST /api/creative/projects/:id/select-best', async (req, res, projectId) => {
      const { version, reason } = await readJsonBody(req);
      const project = creativeReview.getProject(projectId);
      if (!project) return sendJson(res, 404, { ok: false, error: '项目不存在' });
      if (!project.versions.some(v => v.version === version))
        return sendJson(res, 400, { ok: false, error: '版本不存在' });
      sendJson(res, 200, { ok: true, project: creativeReview.selectBestVersion({ projectId, version, reason: reason || '主人选定' }) });
    }],
    ['GET /api/tasks/ledger', async (_req, res) => sendJson(res, 200, {
      ok: true, tasks: taskLedger.listTasks({ recheck: true }).map(t => t.kind === 'autonomous_project'
        ? { ...t, displayTitle: projectTitle(t, t.artifacts.at(-1)) } : t), studioHealth: creativeStudio.getStudioHealth(),
    })],
    ['POST /api/tasks/:id/resume', control('resume')],
    ['POST /api/tasks/:id/pause', control('pause')],
    ['GET /api/life/today', async (_req, res) => sendJson(res, 200, today())],
    ['GET /api/tasks', async (_req, res) => sendJson(res, 200, { ok: true, tasks: backgroundWorker.listTasks() })],
    ['POST /api/tasks/cancel', async (req, res) => {
      const { id, taskId, convKey } = await readJsonBody(req);
      const result = backgroundWorker.cancelTask(taskId || id || convKey);
      sendJson(res, result.ok ? 200 : 404, result);
    }],
    ['GET /api/space', async (_req, res) => sendJson(res, 200, { ok: true, space: space.read() })],
    ['POST /api/space', async (req, res) => {
      const patch = await readJsonBody(req);
      try { sendJson(res, 200, { ok: true, space: space.update(patch) }); }
      catch (error) { sendJson(res, 400, { ok: false, error: error.message }); }
    }],
    ['GET /api/life/growth', async (_req, res) => {
      const page = interestLoop.interestPage();
      sendJson(res, 200, { ok: true, interests: page.items, nextInterest: page.next,
        reflections: createGrowthJournal(configStore.dataDir)({ action: 'lookback' }) });
    }],
    ['GET /api/life/interests', async (_req, res, url) => {
      const page = interestLoop.interestPage({ topic: url.searchParams.get('topic'), offset: url.searchParams.get('offset') });
      sendJson(res, 200, { ok: true, ...(page || { events: [], next: null }) });
    }],
    ['GET /api/life-goals', async (_req, res) => {
      const rows = goals.listGoals();
      sendJson(res, 200, { ok: true, goals: rows, views: Object.fromEntries(rows.map(g => [g.id, goals.displayGoal(g)])) });
    }],
    ['GET /api/life-journal', async (_req, res, url) => {
      sendJson(res, 200, { ok: true, entries: readLifeJournal(configStore.dataDir, url.searchParams.get('limit')) });
    }],
    ['GET /api/autonomy/level', async (_req, res) => sendLevel(res, configStore.load())],
    ['POST /api/autonomy/level', async (req, res) => {
      const body = await readJsonBody(req);
      const level = body?.level ?? body?.autonomyLevel;
      if (typeof level !== 'string' || !Object.hasOwn(AUTONOMY_PRESETS, level)) {
        return sendJson(res, 400, { ok: false, error: '无效的自由度档位' });
      }
      const cfg = configStore.save({ autonomyLevel: level, ...AUTONOMY_PRESETS[level] });
      autonomousLoop?.refreshSchedule?.();
      sendLevel(res, cfg);
    }],
    ['GET /api/desk', async (_req, res) => {
      sendJson(res, 200, { ok: true, files: xiaojingDesk.listFiles(), projects: xiaojingDesk.listProjects() });
    }],
    ['GET /api/desk/raw', async (_req, res, url) => {
      const rel = url.searchParams.get('path') || '';
      const ext = path.extname(rel).toLowerCase();
      const html = ['.htm', '.html'].includes(ext);
      if (!html && !mediaTypes[ext]) return sendJson(res, 415, { error: '不支持的作品格式' });
      const data = html ? xiaojingDesk.readFile(rel, { maxChars: 512 * 1024 }) : xiaojingDesk.readBinaryFile(rel);
      res.writeHead(200, {
        'Content-Type': html ? 'text/html; charset=utf-8' : mediaTypes[ext],
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
      });
      res.end(data);
    }],
    ['GET /api/desk/file', async (_req, res, url) => {
      const path = url.searchParams.get('path');
      sendJson(res, 200, { ok: true, path, content: xiaojingDesk.readFile(path, { maxChars: 512 * 1024 }) });
    }],
    ['POST /api/desk/project', async (req, res) => {
      const body = await readJsonBody(req);
      const project = body.id ? xiaojingDesk.getProject(body.id) : xiaojingDesk.createProject(body);
      sendJson(res, project ? 200 : 404, { ok: Boolean(project), project });
    }],
    ['PATCH /api/desk/project', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, project: xiaojingDesk.updateProject(body.id, body) });
    }],
    ['POST /api/desk/run', async (req, res, url) => {
      // Only the authenticated console may dispatch. Never forward chat envelopes.
      const body = await readJsonBody(req);
      const fields = ['lang', 'code', 'entryFile', 'timeoutMs', 'input', 'preloadDir'];
      if (Object.keys(body).some(key => !fields.includes(key)) ||
          [...url.searchParams.keys()].some(key => key !== 'token')) {
        return sendJson(res, 403, { ok: false, error: '仅允许独立舱直接运行书桌脚本' });
      }
      sendJson(res, 200, await xiaojingDesk.runScript(body));
    }],
    ['GET /api/stickers', async (_req, res) => {
      sendJson(res, 200, { ok: true, items: stickerStore.listStickers() });
    }],
    ['POST /api/stickers', async (req, res) => {
      const body = await readJsonBody(req, 8 * 1024 * 1024);
      const item = await stickerStore.addSticker({
        dataUrl: body.dataUrl || '',
        name: body.name || '',
        tags: body.tags || [],
        public: body.public === true,
        autoTag: body.autoTag !== false,
      });
      traceHub.record({ channel: 'system', stage: 'info', summary: `新增表情包：${item.name}（标签：${item.tags.join('、')}）` });
      sendJson(res, 200, { ok: true, item, items: stickerStore.listStickers() });
    }],
    ['POST /api/stickers/delete', async (req, res) => {
      const body = await readJsonBody(req);
      const out = stickerStore.deleteSticker(body.id || '');
      sendJson(res, 200, { ...out, items: stickerStore.listStickers() });
    }],
    ['GET /api/reminders', async (_req, res) => {
      sendJson(res, 200, { ok: true, items: reminderService.listReminders() });
    }],
    ['POST /api/reminders', async (req, res) => {
      const body = await readJsonBody(req);
      const item = body.rawText
        ? reminderService.tryCreateFromText(body.rawText, { trusted: true, sourceChannel: 'direct' })
        : reminderService.addReminder({ text: body.text, dueAt: body.dueAt, sourceChannel: 'direct', trusted: true });
      if (!item) throw new Error('未识别到有效提醒时间，请试试“30分钟后提醒我喝水”或指定时间');
      sendJson(res, 200, { ok: true, item, items: reminderService.listReminders() });
    }],
    ['POST /api/reminders/delete', async (req, res) => {
      const body = await readJsonBody(req);
      const out = reminderService.deleteReminder(body.id || '');
      sendJson(res, 200, { ...out, items: reminderService.listReminders() });
    }],
    ['GET /api/group-profiles', async (_req, res, urlObj) => {
      const groupId = urlObj.searchParams.get('groupId') || '';
      sendJson(res, 200, { ok: true, items: groupAmbient.listProfiles(groupId) });
    }],
    ['POST /api/screen/capture', async (req, res) => {
      const body = await readJsonBody(req);
      const out = await screenWatcher.describeCurrentScreen({ prompt: body.prompt || '' });
      sendJson(res, 200, out);
    }],
    ['GET /api/watch-together/status', async (_req, res) => {
      sendJson(res, 200, { ok: true, status: watchTogether ? watchTogether.getStatus() : { active: false } });
    }],
    ['GET /api/watch-together/windows', async (_req, res) => {
      const windows = screenWatcher?.listVisibleWindows ? await screenWatcher.listVisibleWindows() : [];
      sendJson(res, 200, { ok: true, windows });
    }],
    ['GET /api/watch-together/audio-health', async (_req, res) => {
      const health = systemAudio?.probeHealth ? await systemAudio.probeHealth() : { ok: false, ready: false };
      sendJson(res, 200, { ok: true, health, status: systemAudio?.getStatus?.() || null });
    }],
    ['GET /api/watch-together/audio-processes', async (_req, res) => {
      const processes = systemAudio?.listAudioProcesses ? await systemAudio.listAudioProcesses() : [];
      sendJson(res, 200, { ok: true, processes });
    }],
    ['POST /api/watch-together/start', async (req, res) => {
      if (!watchTogether) throw new Error('陪伴模式模块未初始化');
      const body = await readJsonBody(req);
      const status = watchTogether.start({
        mode: body.mode || 'watch',
        userFocused: body.userFocused === true,
        spoilerRisk: body.spoilerRisk === true,
        dialogueDensity: body.dialogueDensity,
        targetWindow: body.targetWindow || '',
        withAudio: Boolean(body.withAudio),
        asrEngine: body.asrEngine || 'funasr-nano',
        audioProcess: body.audioProcess || '',
        hotwords: Array.isArray(body.hotwords) ? body.hotwords : [],
        speakOut: Boolean(body.speakOut),
        intervalSec: body.intervalSec,
        cooldownSec: body.cooldownSec,
      });
      sendJson(res, 200, { ok: true, status });
    }],
    ['POST /api/watch-together/stop', async (_req, res) => {
      const status = watchTogether ? watchTogether.stop() : { active: false };
      sendJson(res, 200, { ok: true, status });
    }],
    ['POST /api/watch-together/peek', async (_req, res) => {
      if (!watchTogether) throw new Error('陪伴模式模块未初始化');
      const result = await watchTogether.peekOnce();
      sendJson(res, 200, { ok: Boolean(result?.ok), result, status: watchTogether.getStatus() });
    }],
    ['GET /api/voice/duplex/status', async (_req, res) => {
      sendJson(res, 200, { ok: true, status: duplexVoice ? duplexVoice.getStatus() : { active: false } });
    }],
    ['POST /api/voice/duplex/start', async (req, res) => {
      if (!duplexVoice) throw new Error('全双工语音模块未初始化');
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, status: duplexVoice.startSession(body || {}) });
    }],
    ['POST /api/voice/duplex/barge-in', async (req, res) => {
      if (!duplexVoice) throw new Error('全双工语音模块未初始化');
      const body = await readJsonBody(req);
      sendJson(res, 200, duplexVoice.bargeIn(body || {}));
    }],
    ['POST /api/voice/duplex/backchannel', async (req, res) => {
      if (!duplexVoice) throw new Error('全双工语音模块未初始化');
      const body = await readJsonBody(req);
      sendJson(res, 200, duplexVoice.pickBackchannel(body?.text || ''));
    }],
    ['POST /api/voice/duplex/ingest', async (req, res) => {
      if (!duplexVoice) throw new Error('全双工语音模块未初始化');
      const body = await readJsonBody(req);
      sendJson(res, 200, duplexVoice.ingestTurnAsync(body || {}));
    }],
    ['POST /api/voice/duplex/end', async (_req, res) => {
      if (!duplexVoice) throw new Error('全双工语音模块未初始化');
      sendJson(res, 200, duplexVoice.endSession());
    }],
    ['GET /api/companion/context-pulse', async (_req, res) => {
      const uptimeMin = Math.floor((Date.now() - sessionBootMs) / 60_000);
      const agent = agentWatcher?.getStatus?.() || { active: false };
      const st = personaAutonomy?.getState?.() || {};
      const breakHint = uptimeMin >= 55 && (uptimeMin % 55) < 5 ? '已经连续对着屏幕快一小时啦，站起来喝口水活动下脖子~' : '';
      sendJson(res, 200, {
        ok: true,
        uptimeMin,
        mood: st.mood || '轻松',
        energy: st.energy ?? 0.78,
        agentActive: Boolean(agent?.active || agent?.agents?.length),
        agentSummary: agent?.summary || '',
        duplexActive: Boolean(duplexVoice?.getStatus?.()?.active),
        breakHint,
      });
    }],
  ];
}
