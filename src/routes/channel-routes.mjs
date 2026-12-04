import { readJsonBody, sendJson } from './http.mjs';

export function createChannelRoutes({
  configStore, ttsClient, qqService, autonomousLoop,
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
      sendJson(res, 200, { ok: true, autonomous: autonomousLoop.stop() });
    }],
    ['POST /api/autonomous/wake-once', async (req, res) => {
      const body = await readJsonBody(req);
      const result = body.morningBrief
        ? await autonomousLoop.sendMorningBriefOnce({ force: true, useLlm: body.withLlm ?? null })
        : await autonomousLoop.runWakeOnce({ withLlm: body.withLlm, consolidate: Boolean(body.consolidate) });
      sendJson(res, 200, { ok: true, result, autonomous: autonomousLoop.status() });
    }],
    ['POST /api/tts/speak', async (req, res) => {
      const body = await readJsonBody(req);
      const result = await ttsClient.synthesize(body.text || '');
      sendJson(res, 200, result);
    }],
  ];
}
