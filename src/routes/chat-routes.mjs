import { readJsonBody, sendJson } from './http.mjs';

export function createChatRoutes({
  directChatService,
}) {
  return [
    ['GET /api/chat/history', async (_req, res) => {
      sendJson(res, 200, { ok: true, messages: directChatService.readDirectHistory() });
    }],
    ['POST /api/chat/clear', async (_req, res) => {
      directChatService.clearHistory();
      sendJson(res, 200, { ok: true });
    }],
    ['POST /api/chat/send', async (req, res) => {
      const turnHistoryEpoch = directChatService.captureEpoch();
      const body = await readJsonBody(req, 3 * 4 * Math.ceil(4 * 1024 * 1024 / 3) + 256 * 1024);
      const images = Array.isArray(body.images) ? body.images.filter((x) => typeof x === 'string' && x.startsWith('data:image/')).slice(0, 3) : [];
      const rawText = String(body.text ?? '').trim();
      const userText = rawText || (images.length ? '请看看我刚发的图片' : '');
      if (!userText && !images.length) {
        sendJson(res, 400, { ok: false, error: '消息不能为空' });
        return;
      }
      const openStream = () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        return (event, data) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
      };
      await directChatService.send({ body, images, userText, turnHistoryEpoch, openStream });
      res.end();
    }],
  ];
}
