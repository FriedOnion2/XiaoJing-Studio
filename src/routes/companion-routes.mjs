import { readJsonBody, sendJson } from './http.mjs';

export function createCompanionRoutes({
  stickerStore, reminderService, groupAmbient, screenWatcher, watchTogether = null, systemAudio = null, duplexVoice = null, agentWatcher = null, personaAutonomy = null, traceHub,
}) {
  const sessionBootMs = Date.now();
  return [
    ['GET /api/stickers', async (_req, res) => {
      sendJson(res, 200, { ok: true, items: stickerStore.listStickers() });
    }],
    ['POST /api/stickers', async (req, res) => {
      const body = await readJsonBody(req, 8 * 1024 * 1024);
      const item = await stickerStore.addSticker({
        dataUrl: body.dataUrl || '',
        name: body.name || '',
        tags: body.tags || [],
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
