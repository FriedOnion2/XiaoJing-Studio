import { readJsonBody, sendJson } from './http.mjs';

export function createExploreRoutes({
  webExplorer, biliExplorer, exploreCache, authorityExplorer, humanVerify, egoExplorer,
  interestLoop, imageSourceFinder,
}) {
  return [
    ['POST /api/explore/search', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await webExplorer.search(body));
    }],
    ['POST /api/explore/read', async (req, res) => {
      const body = await readJsonBody(req);
      const page = await webExplorer.readPage(body);
      const digest = exploreCache.spillAndSummarize({
        title: page.title,
        url: page.url,
        source: page.mode,
        rawText: page.text,
        links: page.links,
      });
      sendJson(res, 200, { ...page, digest });
    }],
    ['POST /api/explore/rss', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await webExplorer.readRss(body));
    }],
    ['POST /api/explore/interactive', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await egoExplorer.exploreInteractive(body));
    }],
    ['POST /api/explore/vision', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await egoExplorer.analyzeScreenshot(body));
    }],
    ['POST /api/explore/authority', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await authorityExplorer.query(body));
    }],
    ['GET /api/explore/cache', async (_req, res) => {
      sendJson(res, 200, { ok: true, items: exploreCache.listRecent(20) });
    }],
    ['GET /api/interest', async (_req, res) => {
      sendJson(res, 200, { ok: true, graph: interestLoop.loadGraph(), cardsFile: interestLoop.cardsFile });
    }],
    ['POST /api/interest/topic', async (req, res) => {
      const body = await readJsonBody(req);
      const item = interestLoop.addTopic(body);
      sendJson(res, 200, { ok: true, item, graph: interestLoop.loadGraph() });
    }],
    ['POST /api/interest/remove', async (req, res) => {
      const body = await readJsonBody(req);
      const graph = interestLoop.removeTopic(body.id);
      sendJson(res, 200, { ok: true, graph });
    }],
    ['POST /api/interest/run', async (req, res) => {
      const body = await readJsonBody(req);
      const result = await interestLoop.runCuriosityCycle(body);
      sendJson(res, 200, { ...result, ok: result.ok || Boolean(result.skipped), graph: interestLoop.loadGraph() });
    }],
    ['GET /api/bili/popular', async (_req, res, urlObj) => {
      const pn = Number(urlObj.searchParams.get('pn') || 1);
      const ps = Number(urlObj.searchParams.get('ps') || 10);
      sendJson(res, 200, await biliExplorer.fetchPopular({ pn, ps }));
    }],
    ['POST /api/bili/search', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await biliExplorer.searchVideos(body));
    }],
    ['POST /api/bili/video', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await biliExplorer.fetchVideoDetail(body.bvid || body.url || ''));
    }],
    ['GET /api/bili/dynamics', async (_req, res) => {
      sendJson(res, 200, await biliExplorer.fetchMyDynamics());
    }],
    ['GET /api/bili/dm-history', async (_req, res, urlObj) => {
      const size = Number(urlObj.searchParams.get('size') || 12);
      sendJson(res, 200, await biliExplorer.fetchOwnerDmHistory({ size }));
    }],
    ['POST /api/image/source', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await imageSourceFinder.findSource({
        imageUrl: body.imageUrl || '',
        dataUrl: body.dataUrl || '',
        filePath: body.filePath || '',
        only: Array.isArray(body.only) ? body.only : undefined,
        channel: 'direct',
      }));
    }],
    ['GET /api/verify/list', async (_req, res, urlObj) => {
      const includeBlocked = urlObj.searchParams.get('includeBlocked') === '1';
      const includeCompleted = urlObj.searchParams.get('includeCompleted') === '1';
      sendJson(res, 200, humanVerify.listRequests({ includeBlocked, includeCompleted }));
    }],
    ['POST /api/verify/open', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await humanVerify.openVerifyWindow({
        id: body.id || '',
        source: body.source || '',
        url: body.url || '',
        shared: Boolean(body.shared),
      }));
    }],
    ['POST /api/verify/resolve', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await humanVerify.resolveAndRead({
        id: body.id,
        source: body.source || '',
        userAction: body.userAction || 'verification',
      }));
    }],
    ['POST /api/verify/dismiss', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, humanVerify.updateRequestStatus({
        id: body.id,
        source: body.source || '',
        action: 'dismiss',
      }));
    }],
    ['POST /api/verify/retry', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await humanVerify.retryPendingReads({
        limit: Number(body.limit) || 5,
      }));
    }],
  ];
}
