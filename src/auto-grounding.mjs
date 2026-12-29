/**
 * 对话/QQ 自动联网与 B 站感知注入模块（零外部依赖）。
 *
 * 原则：
 *   - 闲聊不乱搜（零额外延迟）；
 *   - 识别到 BV 号、公网 URL、B 站检索或明确的查资料/新闻/最新/科普/联网意图时，
 *     自动调用本机免费搜索（~200ms）或 B 站只读接口，把带出处的精炼摘要（≤1400字）注入本轮上下文。
 */

import { assertSafePublicUrl, readResponseBytesLimited, safeFetchPublic } from './web-explore.mjs';

const WEB_INTENT_RE = /上网|联网|搜一下|搜一搜|查一下|查一查|帮我查|帮我搜|百度|谷歌|必应|新闻|热搜|天气|汇率|股价|价格|官网|论文|arxiv|github|维基|百科|发布|版本|比赛|比分|谁赢|什么梗|怎么回事|发生了什么|介绍一下|科普|攻略|教程|怎么做|推荐几|最新|202[567]|能上网吗|能不能上网|有没有网/i;
const BILI_RE = /b站|B站|哔哩哔哩|bilibili/i;
const BILI_SHORT_RE = /^https?:\/\/(?:b23\.tv|bili2233\.cn|bili2233\.tv)\//i;
const BROWSER_HINT_RE = /浏览器|ego|打开网页|点开看|截屏|截图看|渲染/i;

export async function resolveBiliShortlink(rawUrl, { fetchImpl = globalThis.fetch, lookupImpl } = {}) {
  const s = String(rawUrl || '').trim();
  if (!BILI_SHORT_RE.test(s)) return '';
  try {
    const { res, finalUrl } = await safeFetchPublic(s, {
      fetchImpl,
      lookupImpl,
      timeoutMs: 7000,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
    });
    const finalHit = /(BV[0-9A-Za-z]{10})/.exec(String(finalUrl || res.url || ''));
    if (finalHit) return finalHit[1];
    const body = (await readResponseBytesLimited(res, 512 * 1024)).toString('utf8');
    const bodyHit = /(BV[0-9A-Za-z]{10})/.exec(body);
    return bodyHit ? bodyHit[1] : '';
  } catch {
    return '';
  }
}

function cleanQuery(text) {
  return String(text ?? '')
    .replace(/@\d{5,15}/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/\[(?:图片|表情)\]/g, ' ')
    .replace(/允许上网检索|可以上网查|允许联网|上网检索|联网搜索|帮我查一下|帮我搜一下|帮我查|帮我搜|查一下|搜一下/g, ' ')
    .replace(/^(?:小鲸|请|帮我|帮老爹|麻烦|能不能|可以)\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
}

export function extractFirstUrl(text) {
  const m = /(https?:\/\/[^\s<>"'`）\]】]+)/i.exec(String(text ?? ''));
  if (!m) return '';
  let url = m[1].replace(/[.,;:!?，。；：！？]+$/, '');
  while (url.endsWith(')')) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (closes > opens) url = url.slice(0, -1);
    else break;
  }
  return url;
}

export function smartSearchHint(explore) {
  return explore?.enabled !== false && explore?.chatWebSearchDefault === true
    ? '遇到时效性或不确定的公开事实，主动提炼关键词联网核实。不要搜索私人信息或把聊天原文提交给搜索引擎。'
    : '';
}

export function detectOnlineIntent(text, { forceSearch = false, allowBlindWebSearch = false } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  const bvMatch = /(BV[0-9A-Za-z]{10})/.exec(raw);
  if (bvMatch) return { kind: 'bili_video', bvid: bvMatch[1] };

  const foundUrl = extractFirstUrl(raw);
  if (foundUrl) return { kind: 'web_url', url: foundUrl };

  if (BILI_RE.test(raw)) {
    if (/热门|热榜|排行榜|有什么好看/.test(raw)) return { kind: 'bili_popular' };
    const kw = cleanQuery(raw.replace(/b站|B站|哔哩哔哩|bilibili|搜一下|搜一搜|搜|查一下|视频|帮我/gi, ''));
    if (kw.length >= 2) return { kind: 'bili_search', keyword: kw };
  }

  // 一般性查资料/新闻/推荐不再盲目用原话直接搜，交给小鲸先读懂意图和上下文、自己提炼精准关键词再搜；
  // 仅当调用方显式指定 forceSearch（如界面勾选强制联网）或 allowBlindWebSearch 时才做前置直搜。
  if (forceSearch || (allowBlindWebSearch && WEB_INTENT_RE.test(raw))) {
    const q = cleanQuery(raw);
    if (q.length >= 2) return { kind: 'web_search', query: q };
  }
  return null;
}

export async function gatherAutoOnlineContext({
  text = '',
  forceSearch = false,
  webExplorer = null,
  biliExplorer = null,
  egoExplorer = null,
  visionEngine = null,
  allowBrowser = false,
  fetchImpl = globalThis.fetch,
  lookupImpl = undefined,
  traceHub = null,
  channel = 'qq',
  correlationId = '',
} = {}) {
  let intent = detectOnlineIntent(text, { forceSearch });
  if (!intent) return { text: '', info: null };

  try {
    if (intent.kind === 'web_url' && biliExplorer && BILI_SHORT_RE.test(intent.url)) {
      const bvid = await resolveBiliShortlink(intent.url, { fetchImpl, lookupImpl });
      if (bvid) intent = { kind: 'bili_video', bvid };
    }

    if (intent.kind === 'bili_video' && biliExplorer) {
      const res = biliExplorer.fetchVideoRichContext
        ? await biliExplorer.fetchVideoRichContext(intent.bvid, { visionEngine, channel, correlationId, allowAuthenticated: Boolean(allowBrowser) })
        : await biliExplorer.fetchVideoDetail(intent.bvid, { allowAuthenticated: Boolean(allowBrowser) });
      const v = res.video;
      const subLine = v.transcriptSnippet ? `\nUP口播摘录：${v.transcriptSnippet.slice(0, 320)}` : '';
      const visLine = v.visualSummary ? `\n画面观感（视觉识图）：${v.visualSummary}` : '';
      const dmLine = v.danmakuSample?.length ? `\n弹幕反应：${v.danmakuSample.slice(0, 8).join(' / ')}` : '';
      const cmtLine = v.hotComments?.length ? `\n评论摘录：${v.hotComments.slice(0, 4).join(' | ')}` : '';
      const block = `【本轮已看完的 B 站视频（只挑最戳你的点直接说看法或质疑，别像流水账逐项复述简介/画面/弹幕/热评）】\n标题：${v.title} (${v.bvid})\nUP主：${v.author} · 播放 ${v.play} · 弹幕 ${v.danmaku}\n简介：${(v.desc || '无').slice(0, 320)}${subLine}${visLine}${dmLine}${cmtLine}\n链接：${v.url}`.slice(0, 1800);
      traceHub?.record({ correlationId, channel, stage: 'recall', summary: `深度读取 B 站视频 ${v.bvid}：${v.title.slice(0, 28)}${v.visualSummary ? '（含多帧识图）' : ''}` });
      return { text: block, info: { engine: 'bili_video', count: 1, hasVision: Boolean(v.visualSummary) } };
    }

    if (intent.kind === 'bili_popular' && biliExplorer) {
      const res = await biliExplorer.fetchPopular({ pn: 1, ps: 6, allowAuthenticated: Boolean(allowBrowser) });
      const lines = (res.items || []).map((v, i) => `${i + 1}. 《${v.title}》（UP:${v.author} · 播放 ${v.play} · ${v.bvid}）`);
      const block = `【本轮已为你拉取的 B 站实时热门榜】\n${lines.join('\n')}`.slice(0, 1400);
      traceHub?.record({ correlationId, channel, stage: 'recall', summary: `自动拉取 B 站热门榜 ${res.items?.length || 0} 条` });
      return { text: block, info: { engine: 'bili_popular', count: res.items?.length || 0 } };
    }

    if (intent.kind === 'bili_search' && biliExplorer) {
      const res = await biliExplorer.searchVideos({ keyword: intent.keyword, allowAuthenticated: Boolean(allowBrowser) });
      const lines = (res.items || []).slice(0, 5).map((v, i) => `${i + 1}. 《${v.title}》（UP:${v.author} · 播放 ${v.play} · ${v.bvid}）`);
      if (!lines.length) return { text: '', info: { engine: 'bili_search', count: 0 } };
      const block = `【本轮 B 站实时搜索结果 · 词:${intent.keyword}】\n${lines.join('\n')}`.slice(0, 1400);
      traceHub?.record({ correlationId, channel, stage: 'recall', summary: `自动检索 B 站「${intent.keyword.slice(0, 20)}」命中 ${lines.length} 条` });
      return { text: block, info: { engine: 'bili_search', count: lines.length } };
    }

    if (intent.kind === 'web_url' && (webExplorer || (allowBrowser && egoExplorer))) {
      const wantBrowser = Boolean(allowBrowser && BROWSER_HINT_RE.test(text));
      let page = null;
      if (!wantBrowser && webExplorer) {
        page = await webExplorer.readPage({ url: intent.url, renderJs: false, maxChars: 4500, allowAuthenticated: Boolean(allowBrowser) }).catch(() => null);
      }
      const needEgo = Boolean(allowBrowser && egoExplorer?.exploreInteractive && (wantBrowser || !page || String(page.text || '').trim().length < 240));
      if (needEgo) {
        try {
          const egoRes = await egoExplorer.exploreInteractive({ url: intent.url, scrollSteps: 3, followOneLink: true, captureScreenshot: true });
          if (egoRes?.ok && egoRes.digest) {
            let visText = '';
            if (egoRes.digest.screenshotPath && visionEngine?.describeImages) {
              try {
                const vis = await visionEngine.describeImages({ localFiles: [egoRes.digest.screenshotPath], prompt: '请用纯文本简洁概括这张网页截图的主要视觉信息、文字和界面内容（180字内）。', channel, correlationId });
                if (vis?.ok && vis.description) visText = `\n页面截图视觉内容：${vis.description}`;
              } catch {}
            }
            const block = `【本轮已通过你的专属浏览器打开并读取的网页（消化成你自己的看法与人话再聊，勿照抄模板）】\n${egoRes.digest.compactText}${visText}`.slice(0, 3600);
            traceHub?.record({ correlationId, channel, stage: 'recall', summary: `专属浏览器打开网页：${egoRes.digest.title.slice(0, 28)}${visText ? '（含截图识图）' : ''}` });
            return { text: block, info: { engine: 'ego_browser', count: 1 } };
          }
        } catch {}
      }
      if (!page && webExplorer) {
        page = await webExplorer.readPage({ url: intent.url, renderJs: Boolean(allowBrowser), maxChars: 4500, allowAuthenticated: Boolean(allowBrowser) });
      }
      if (page) {
        const block = `【本轮已为你实时抓取的网页正文（消化成你自己的看法与人话再聊，别照抄原文结构或列清单复述，未出现的细节勿编造）】\n标题：${page.title}\n网址：${page.url}\n正文摘录：${page.text}`.slice(0, 3200);
        traceHub?.record({ correlationId, channel, stage: 'recall', summary: `自动抓取网页正文：${page.title.slice(0, 30)}` });
        return { text: block, info: { engine: `web_read:${page.mode}`, count: 1 } };
      }
    }

    if (intent.kind === 'web_search' && webExplorer) {
      const sr = await webExplorer.search({ query: intent.query, maxResults: 5 });
      const lines = (sr.results || []).map((r, i) => `${i + 1}. ${r.title} (${r.url})\n   ${r.snippet}`);
      const block = `【本轮已为你实时联网检索到的参考资料 · 引擎:${sr.engine}（用自己的话自然消化再开口，别像百科或客服按编号一条条复述，未出现的事实勿编造）】\n${lines.join('\n')}`.slice(0, 1400);
      traceHub?.record({ correlationId, channel, stage: 'recall', summary: `自动联网搜索 (${sr.engine}) 命中 ${sr.results.length} 条` });
      return { text: block, info: { engine: sr.engine, count: sr.results.length } };
    }
  } catch (err) {
    traceHub?.record({ correlationId, channel, stage: 'info', level: 'warn', summary: `自动联网检索降级：${String(err?.message || err).slice(0, 120)}` });
    return { text: '', info: { engine: 'failed', count: 0, error: String(err?.message || err) } };
  }
  return { text: '', info: null };
}
