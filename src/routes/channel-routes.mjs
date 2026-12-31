import { readJsonBody, sendJson } from './http.mjs';

export function createChannelRoutes({
  configStore, ttsClient, personaAutonomy, qqService, autonomousLoop, biliExplorer = null,
}) {
  return [
    ['POST /api/qq/start', async (req, res) => {
      const body = await readJsonBody(req);
      const st = await qqService.start({ force: Boolean(body.force) });
      configStore.save({ qq: { enabled: true } });
      sendJson(res, 200, { ok: true, qq: st });
    }],
    ['POST /api/qq/stop', async (_req, res) => {
      const st = qqService.stop();
      configStore.save({ qq: { enabled: false } });
      sendJson(res, 200, { ok: true, qq: st });
    }],
    ['POST /api/qq/launch-snowluma', async (_req, res) => {
      const result = await qqService.launchSnowLuma();
      sendJson(res, 200, { ok: true, result, qq: await qqService.status() });
    }],
    ['POST /api/qq/send-test', async (req, res) => {
      const body = await readJsonBody(req);
      const result = await qqService.sendPrivateTest(body);
      sendJson(res, 200, result);
    }],
    ['POST /api/autonomous/start', async (_req, res) => {
      sendJson(res, 200, { ok: true, autonomous: autonomousLoop.start() });
    }],
    ['POST /api/autonomous/stop', async (_req, res) => {
      sendJson(res, 200, { ok: true, autonomous: autonomousLoop.stop({ forgetSchedule: true }) });
    }],
    ['POST /api/autonomous/wake-once', async (req, res) => {
      const body = await readJsonBody(req);
      const result = body.morningBrief
        ? await autonomousLoop.sendMorningBriefOnce({ force: true, useLlm: body.withLlm ?? null })
        : await autonomousLoop.runWakeOnce({ withLlm: body.withLlm, withBili: body.withBili, withBrowse: body.withBrowse, consolidate: Boolean(body.consolidate) });
      sendJson(res, 200, { ok: true, result, autonomous: autonomousLoop.status() });
    }],
    ['POST /api/tts/speak', async (req, res) => {
      const body = await readJsonBody(req);
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      const prosody = body.sentenceSpeech ? personaAutonomy?.getProsody?.() : {};
      const result = await ttsClient.synthesize(body.text || '', { ...prosody, signal: controller.signal });
      sendJson(res, 200, result);
    }],
    ['GET /api/bili/account', async (_req, res) => {
      if (!biliExplorer?.getAccountConfig) throw new Error('B 站模块未初始化');
      sendJson(res, 200, { ok: true, account: biliExplorer.getAccountConfig() });
    }],
    ['POST /api/bili/account', async (req, res) => {
      if (!biliExplorer?.saveAccountConfig) throw new Error('B 站模块未初始化');
      const body = await readJsonBody(req);
      const account = biliExplorer.saveAccountConfig({
        ownerMid: body.ownerMid,
        ownerName: body.ownerName,
        selfMid: body.selfMid,
        selfName: body.selfName,
      });
      sendJson(res, 200, { ok: true, account });
    }],
    ['POST /api/bili/account/logout', async (_req, res) => {
      if (!biliExplorer?.clearCredentials) throw new Error('B 站模块未初始化');
      sendJson(res, 200, { ok: true, account: biliExplorer.clearCredentials() });
    }],
    ['POST /api/bili/qr/start', async (_req, res) => {
      if (!biliExplorer?.startQrLogin) throw new Error('B 站模块未初始化');
      sendJson(res, 200, await biliExplorer.startQrLogin());
    }],
    ['GET /api/bili/qr/poll', async (_req, res, urlObj) => {
      if (!biliExplorer?.pollQrLogin) throw new Error('B 站模块未初始化');
      sendJson(res, 200, await biliExplorer.pollQrLogin(urlObj.searchParams.get('key') || ''));
    }],
    ['POST /api/bili/account/cookie', async (req, res) => {
      if (!biliExplorer?.importCookieString) throw new Error('B 站模块未初始化');
      const body = await readJsonBody(req);
      sendJson(res, 200, await biliExplorer.importCookieString(body.cookie || ''));
    }],
  ];
}
