import { readJsonBody, sendJson } from './http.mjs';

export function createCompanionRoutes({
  stickerStore, reminderService, groupAmbient, screenWatcher, traceHub,
}) {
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
  ];
}
