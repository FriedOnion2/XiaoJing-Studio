/**
 * 小鲸独立客户端 · B 站只读浏览与检索模块（零第三方依赖）。
 *
 * 严格边界：
 *   1. 纯只读（热门榜 / 视频搜索 / BV 视频详情 / 可选空间动态），绝不评论、点赞、投币、发动态；
 *   2. 凭据可选只读复用 `~/.dsh/surfcore/bili/credentials.json`，绝不写日志、绝不回显明文；
 *   3. 绝不读取任何私信文件（dm-*.json）或私信接口。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeHtmlText, safeFetchPublic } from './web-explore.mjs';
import { findOutboundLeaks, normalizeHumanReply } from './guards.mjs';
import { atomicWriteFile } from './config.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

export function loadBiliAccountReadOnly(home = os.homedir(), dataDir = '') {
  const localBiliDir = dataDir ? path.join(dataDir, 'bili') : '';
  const legacyBase = path.join(home, '.dsh', 'surfcore');
  const cfgPath = (localBiliDir && fs.existsSync(path.join(localBiliDir, 'bili.config.json')))
    ? path.join(localBiliDir, 'bili.config.json')
    : path.join(legacyBase, 'bili.config.json');
  const credPath = (localBiliDir && fs.existsSync(path.join(localBiliDir, 'credentials.json')))
    ? path.join(localBiliDir, 'credentials.json')
    : path.join(legacyBase, 'bili', 'credentials.json');
  const cfg = readJsonSafe(cfgPath);
  const cred = readJsonSafe(credPath);
  const mid = String(cfg?.self?.mid ?? cred?.dedeUserId ?? '').trim();
  const name = String(cfg?.self?.name ?? '').trim();
  const ownerMid = String(cfg?.owner?.mid ?? '').trim();
  const ownerName = String(cfg?.owner?.name ?? '').trim();
  const buvid3 = String(cred.buvid3 || (cred.sessdata ? 'xiaojing-local-buvid3' : '')).trim();
  const cookie = [
    cred.sessdata ? `SESSDATA=${cred.sessdata}` : '',
    cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
    buvid3 ? `buvid3=${buvid3}` : '',
    mid ? `DedeUserID=${mid}` : '',
  ].filter(Boolean).join('; ');
  return {
    mid,
    name,
    ownerMid,
    ownerName,
    csrf: String(cred.bili_jct || '').trim(),
    hasCredentials: Boolean(cred.sessdata && cred.bili_jct),
    headers: {
      'user-agent': UA,
      referer: 'https://www.bilibili.com/',
      origin: 'https://www.bilibili.com',
      ...(cookie ? { cookie } : { cookie: 'buvid3=xiaojing-readonly-guest' }),
    },
  };
}

function mapVideoCard(v) {
  const bvid = String(v?.bvid || '').trim();
  const rawTitle = String(v?.title || '').replace(/<\/?em\b[^>]*>/gi, '');
  return {
    bvid,
    title: decodeHtmlText(rawTitle).slice(0, 160),
    author: decodeHtmlText(v?.owner?.name || v?.author || '').slice(0, 60),
    desc: decodeHtmlText(v?.desc || v?.description || '').slice(0, 260),
    duration: v?.duration || '',
    play: Number(v?.stat?.view ?? v?.play ?? 0) || 0,
    danmaku: Number(v?.stat?.danmaku ?? v?.video_review ?? 0) || 0,
    like: Number(v?.stat?.like ?? v?.like ?? 0) || 0,
    tname: String(v?.tname || v?.typename || ''),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : '',
  };
}

export function createBiliExplorer(traceHub, { fetchImpl = globalThis.fetch, home = os.homedir(), dataDir = '', lookupImpl, videoWatcher = null } = {}) {
  const readAcc = () => loadBiliAccountReadOnly(home, dataDir);
  function resolveBiliHeaders(allowAuthenticated = true) {
    if (!allowAuthenticated) {
      return {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        cookie: 'buvid3=xiaojing-readonly-guest',
      };
    }
    return readAcc().headers;
  }

  function status() {
    const acc = readAcc();
    return {
      readOnly: false,
      dmOwnerOnly: Boolean(acc.ownerMid),
      accountName: acc.name || '',
      ownerName: acc.ownerName || '',
      hasMid: Boolean(acc.mid),
      hasOwnerMid: Boolean(acc.ownerMid),
      hasCredentials: acc.hasCredentials,
    };
  }

  async function fetchPopular({ pn = 1, ps = 10, allowAuthenticated = true } = {}) {
    const hdrs = resolveBiliHeaders(allowAuthenticated);
    const page = Math.max(1, Math.min(10, Number(pn) || 1));
    const size = Math.max(1, Math.min(20, Number(ps) || 10));
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/popular?pn=${page}&ps=${size}`, {
      headers: hdrs,
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) throw new Error(`B 站热门接口 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站热门返回 code=${j?.code} (${j?.message || ''})`);
    const items = (j?.data?.list || []).map(mapVideoCard).filter((x) => x.bvid);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `B 站只读热门榜：拉取 ${items.length} 条` });
    return { ok: true, count: items.length, items };
  }

  async function searchVideos({ keyword, page = 1, order = 'totalrank', allowAuthenticated = true } = {}) {
    const kw = String(keyword ?? '').trim().slice(0, 120);
    if (!kw) throw new Error('B 站搜索词不能为空');
    const hdrs = resolveBiliHeaders(allowAuthenticated);
    const allowedOrders = new Set(['totalrank', 'click', 'pubdate', 'dm', 'stow']);
    const ord = allowedOrders.has(order) ? order : 'totalrank';
    const u = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page=${Math.max(1, Number(page) || 1)}&order=${ord}`;
    const res = await fetchImpl(u, { headers: hdrs, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`B 站搜索 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站搜索返回 code=${j?.code}（${j?.message || '可能需要有效 buvid3/Cookie'}）`);
    const items = (j?.data?.result || []).slice(0, 15).map(mapVideoCard).filter((x) => x.bvid);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `B 站只读搜索「${kw.slice(0, 30)}」命中 ${items.length} 条` });
    return { ok: true, keyword: kw, count: items.length, items };
  }

  async function fetchVideoDetail(rawBv, { allowAuthenticated = true } = {}) {
    const m = /(BV[0-9A-Za-z]{10})/.exec(String(rawBv ?? ''));
    if (!m) throw new Error('请输入有效的 BV 号（如 BV1xx411c7mD）或包含 BV 号的链接');
    const bvid = m[1];
    const hdrs = resolveBiliHeaders(allowAuthenticated);
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: hdrs,
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) throw new Error(`B 站视频详情 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站视频详情返回 code=${j?.code} (${j?.message || ''})`);
    const d = j.data || {};
    return {
      ok: true,
      video: {
        ...mapVideoCard(d),
        aid: Number(d.aid || 0) || 0,
        cid: Number(d.cid || d.pages?.[0]?.cid || 0) || 0,
        pic: String(d.pic || '').trim(),
        durationSec: Number(d.duration || 0) || 0,
        desc: String(d.desc || '').trim().slice(0, 1000),
        pubdate: d.pubdate ? new Date(Number(d.pubdate) * 1000).toISOString() : '',
        reply: Number(d.stat?.reply || 0),
        coin: Number(d.stat?.coin || 0),
        favorite: Number(d.stat?.favorite || 0),
      },
    };
  }

  /** 深度看视频：封面图 + 官方进度条多帧画面雪碧图（覆盖整段视频） + 高赞热评 + 视觉理解 */
  async function fetchVideoRichContext(bvidInput, { visionEngine = null, channel = 'system', correlationId = '', allowAuthenticated = true, assertTarget } = {}) {
    assertTarget?.();
    const base = await fetchVideoDetail(bvidInput, { allowAuthenticated });
    const v = base.video;
    assertTarget?.(v);
    const reqHeaders = resolveBiliHeaders(allowAuthenticated);

    let storyboardUrls = [];
    try {
      const vsRes = await fetchImpl(`https://api.bilibili.com/x/player/videoshot?bvid=${encodeURIComponent(v.bvid)}&index=1`, {
        headers: reqHeaders,
        signal: AbortSignal.timeout(8000),
      });
      if (vsRes.ok) {
        const vs = await vsRes.json().catch(() => ({}));
        if (vs?.code === 0 && Array.isArray(vs?.data?.image)) {
          storyboardUrls = vs.data.image.slice(0, 2).map((u) => (String(u).startsWith('//') ? `https:${u}` : String(u)));
        }
      }
    } catch {}

    let hotComments = [];
    assertTarget?.(v);
    if (v.aid) {
      try {
        const rpRes = await fetchImpl(`https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(String(v.aid))}&sort=2&ps=10`, {
          headers: reqHeaders,
          signal: AbortSignal.timeout(8000),
        });
        if (rpRes.ok) {
          const rp = await rpRes.json().catch(() => ({}));
          if (rp?.code === 0 && Array.isArray(rp?.data?.replies)) {
            hotComments = rp.data.replies
              .slice(0, 6)
              .map((r) => String(r?.content?.message || '').replace(/\s+/g, ' ').trim().slice(0, 140))
              .filter(Boolean);
          }
        }
      } catch {}
    }

    let danmakuSample = [];
    assertTarget?.({ ...v, text: hotComments.join('\n') });
    if (v.cid) {
      try {
        const dmRes = await fetchImpl(`https://comment.bilibili.com/${encodeURIComponent(String(v.cid))}.xml`, {
          headers: reqHeaders,
          signal: AbortSignal.timeout(6000),
        });
        if (dmRes.ok) {
          const xml = await dmRes.text().catch(() => '');
          const seenDm = new Set();
          for (const m of xml.matchAll(/<d\b[^>]*>([^<]{3,60})<\/d>/gi)) {
            const txt = decodeHtmlText(m[1]).replace(/\s+/g, ' ').trim();
            if (!txt || /^[\d.\s!！?？]+$/.test(txt) || seenDm.has(txt)) continue;
            seenDm.add(txt);
            danmakuSample.push(txt);
            if (danmakuSample.length >= 12) break;
          }
        }
      } catch {}
    }

    let transcriptSnippet = '';
    assertTarget?.({ ...v, text: danmakuSample.join('\n') });
    if (v.cid && v.bvid) {
      try {
        const plRes = await fetchImpl(`https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(v.bvid)}&cid=${encodeURIComponent(String(v.cid))}`, {
          headers: reqHeaders,
          signal: AbortSignal.timeout(6000),
        });
        if (plRes.ok) {
          const pl = await plRes.json().catch(() => ({}));
          const subUrlRaw = pl?.data?.subtitle?.subtitles?.[0]?.subtitle_url || '';
          const subUrl = subUrlRaw.startsWith('//') ? `https:${subUrlRaw}` : subUrlRaw;
          if (/^https:\/\//i.test(subUrl)) {
            const { res: subRes } = await safeFetchPublic(subUrl, {
              fetchImpl, lookupImpl, assertTarget, headers: { 'user-agent': UA }, timeoutMs: 6000,
            });
            if (subRes.ok) {
              const subJson = await subRes.json().catch(() => ({}));
              const lines = Array.isArray(subJson?.body) ? subJson.body.map((b) => String(b?.content || '').trim()).filter(Boolean) : [];
              transcriptSnippet = lines.join('，').replace(/\s+/g, ' ').slice(0, 500);
            }
          }
        }
      } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
    }

    let visualSummary = '';
    const checkVideo = () => assertTarget?.({ ...v, visualSummary,
      text: [transcriptSnippet, ...hotComments, ...danmakuSample].join('\n') });
    checkVideo();
    let visionModel = '';
    let watchMode = 'storyboard';
    const canDeepDash = Boolean(videoWatcher?.watchBiliDash && v.cid && v.bvid && (!transcriptSnippet || !storyboardUrls.length || allowAuthenticated));
    if (canDeepDash) {
      try {
        const dashRes = await videoWatcher.watchBiliDash({
          assertTarget,
          bvid: v.bvid,
          cid: v.cid,
          title: v.title,
          author: v.author,
          durationSec: Number(v.durationSec || v.duration || 0),
          headers: reqHeaders,
          needAudio: !transcriptSnippet,
          needVideo: Boolean(visionEngine?.describeImages),
          channel,
          correlationId,
        });
        if (dashRes?.ok) {
          if (!transcriptSnippet && dashRes.transcript) transcriptSnippet = dashRes.transcript.slice(0, 1400);
          if (dashRes.visualSummary) {
            visualSummary = dashRes.visualSummary;
            visionModel = dashRes.visionModel || '';
            watchMode = 'dash_ffmpeg';
          }
        }
      } catch (err) { if (err.code === 'EXPLORATION_STOPPED') throw err; }
    }

    checkVideo();
    const mediaUrls = [v.pic, ...storyboardUrls].filter(Boolean).slice(0, 3);
    if (!visualSummary && visionEngine?.describeImages && mediaUrls.length) {
      for (const url of mediaUrls) assertTarget?.(url);
      const vis = await visionEngine.describeImages({
        urls: mediaUrls,
        headers: { referer: 'https://www.bilibili.com/' },
        prompt: `你正在帮小鲸看 B 站视频《${v.title}》（UP:${v.author}）。第 1 张通常是封面，后面是覆盖整段视频的多帧画面雪碧图。别按时间线报流水账：请直接抓视频想表达的核心主题或情绪氛围、最抓眼球的细节/反差或槽点、以及屏幕里的关键文字（220字以内，纯文本，看不清绝不编造）。`,
        channel,
        correlationId,
      });
      if (vis?.ok && vis.description) {
        visualSummary = vis.description;
        visionModel = vis.model || '';
      }
    }
    checkVideo();
    if (watchMode !== 'dash_ffmpeg' && (transcriptSnippet || visualSummary)) {
      try {
        videoWatcher?.saveVideoResource?.({
          sourceId: v.bvid,
          title: v.title,
          author: v.author,
          durationSec: Number(v.durationSec || v.duration || 0),
          visualSummary,
          transcript: transcriptSnippet,
        });
      } catch {}
    }

    const summaryText = [
      `【B站视频】《${v.title}》（UP：${v.author} · ${v.bvid}）`,
      v.desc ? `【简介】${String(v.desc).slice(0, 260)}` : '',
      visualSummary ? `【画面观感（${watchMode === 'dash_ffmpeg' ? '高清分镜' : '雪碧图'}）】${visualSummary}` : '',
      transcriptSnippet ? `【完整口播/字幕摘录】\n${transcriptSnippet.slice(0, 1200)}` : '',
      danmakuSample.length ? `【弹幕反应】${danmakuSample.slice(0, 8).join(' / ')}` : '',
      hotComments.length ? `【高赞热评】${hotComments.slice(0, 4).join(' | ')}` : '',
    ].filter(Boolean).join('\n');

    return {
      ok: true,
      detail: v,
      summaryText,
      video: {
        ...v,
        watchMode,
        storyboardCount: storyboardUrls.length,
        hotComments,
        danmakuSample,
        transcriptSnippet,
        visualSummary,
        visionModel,
      },
    };
  }

  async function fetchMyDynamics() {
    const acc = readAcc();
    if (!acc.mid || !acc.hasCredentials) {
      return { ok: false, items: [], error: '未检测到本地只读 B 站凭据或 mid（不影响热门榜与视频详情）' };
    }
    const res = await fetchImpl(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${encodeURIComponent(acc.mid)}`, {
      headers: acc.headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`B 站动态 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站动态返回 code=${j?.code}`);
    const items = (j?.data?.items || []).slice(0, 12).map((it) => {
      const id = String(it?.id_str || it?.id || '');
      const dyn = it?.modules?.module_dynamic || {};
      return {
        id,
        pubText: String(it?.modules?.module_author?.pub_time || ''),
        text: String(dyn?.desc?.text || '').trim().slice(0, 300),
        bvid: String(dyn?.major?.archive?.bvid || ''),
        title: String(dyn?.major?.archive?.title || ''),
        url: id ? `https://t.bilibili.com/${id}` : '',
      };
    }).filter((x) => x.id);
    return { ok: true, count: items.length, items };
  }

  // 严格仅允许向 bili.config.json 中唯一绑定的 owner.mid 发送 B 站私信，绝不发给陌生人，绝不评论/点赞/发动态
  async function sendOwnerDm(text, { protectedIds = [], protectedNames = [], correlationId = '' } = {}) {
    const acc = readAcc();
    if (!acc.hasCredentials || !acc.csrf || !acc.mid) {
      throw new Error('缺少本地 B 站登录凭据或 self.mid，无法发送 B 站私信');
    }
    if (!/^\d{4,20}$/.test(acc.ownerMid)) {
      throw new Error('未在 bili.config.json 中配置有效的专属收信人 owner.mid');
    }
    const clean = normalizeHumanReply(text).slice(0, 500);
    if (!clean) return { ok: false, reason: 'empty_after_normalize' };

    const leaks = findOutboundLeaks(clean, {
      isPublicOrGroup: true,
      protectedIds: [...protectedIds, acc.ownerMid],
      protectedNames,
    });
    if (leaks.length > 0) {
      traceHub?.record({
        correlationId,
        channel: 'autonomous',
        stage: 'guard_blocked',
        level: 'warn',
        summary: `B 站私信安全闸拦截（${leaks.map((l) => l.label).join('、')}），未发送`,
      });
      return { ok: false, reason: 'guard_blocked', leaks };
    }

    const body = new URLSearchParams();
    body.set('msg[sender_uid]', acc.mid);
    body.set('msg[receiver_id]', acc.ownerMid);
    body.set('msg[receiver_type]', '1');
    body.set('msg[msg_type]', '1');
    body.set('msg[msg_status]', '0');
    body.set('msg[timestamp]', String(Math.floor(Date.now() / 1000)));
    body.set('msg[dev_id]', `WEB-${crypto.randomUUID().toUpperCase()}`);
    body.set('msg[content]', JSON.stringify({ content: clean }));
    body.set('csrf', acc.csrf);

    const res = await fetchImpl('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
      method: 'POST',
      headers: { ...acc.headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j?.code !== 0) {
      throw new Error(`B 站私信发送失败 (HTTP ${res.status}, code=${j?.code ?? 'unknown'} ${j?.message || ''})`);
    }
    traceHub?.record({
      correlationId,
      channel: 'autonomous',
      stage: 'sent',
      summary: `小鲸已在 B 站向专属对象私信分享（${clean.length}字）`,
      meta: { platform: 'bilibili_dm', chars: clean.length, msgKey: j?.data?.msg_key || '' },
    });
    return { ok: true, msgKey: j?.data?.msg_key || '', chars: clean.length };
  }

  async function fetchOwnerDmHistory({ size = 10 } = {}) {
    const acc = readAcc();
    if (!acc.hasCredentials || !acc.mid) {
      return { ok: false, messages: [], error: '未检测到本地只读 B 站凭据或 self.mid' };
    }
    if (!/^\d{4,20}$/.test(acc.ownerMid)) {
      return { ok: false, messages: [], error: '未在 bili.config.json 中配置有效的专属对象 owner.mid' };
    }
    const qs = new URLSearchParams({
      talker_id: acc.ownerMid,
      session_type: '1',
      size: String(Math.max(1, Math.min(30, Number(size) || 10))),
      sender_device_id: '1',
      build: '0',
      mobi_app: 'web',
    });
    const res = await fetchImpl(`https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs?${qs.toString()}`, {
      headers: acc.headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`B 站私信记录 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站私信记录返回 code=${j?.code}`);
    const raw = Array.isArray(j?.data?.messages) ? j.data.messages : [];
    const messages = raw
      .filter((m) => m && (m.msg_status === undefined || Number(m.msg_status) === 0))
      .map((m) => {
        const msgType = Number(m.msg_type || 0);
        let text = '';
        let sharedBvid = '';
        try {
          const parsed = typeof m.content === 'string' ? JSON.parse(m.content) : (m.content || {});
          const rawStr = typeof m.content === 'string' ? m.content : JSON.stringify(parsed || {});
          const bvHit = /(BV[0-9A-Za-z]{10})/.exec(rawStr);
          if (bvHit) sharedBvid = bvHit[1];
          if (msgType === 1) {
            text = String(parsed?.content || '').trim();
          } else if (msgType === 2) {
            text = '[图片]';
          } else if (sharedBvid || parsed?.title || parsed?.attach_msg?.title || parsed?.source) {
            const cardTitle = String(parsed?.title || parsed?.attach_msg?.title || parsed?.desc || '').trim();
            text = sharedBvid
              ? `[分享视频${cardTitle ? `《${cardTitle}》` : ''} (${sharedBvid})]`
              : `[分享内容：${cardTitle || String(parsed?.url || '').slice(0, 80)}]`;
          }
        } catch {
          if (msgType === 1) text = String(m.content || '').trim();
          const bvHit = /(BV[0-9A-Za-z]{10})/.exec(String(m.content || ''));
          if (bvHit) sharedBvid = bvHit[1];
        }
        return {
          msgKey: String(m.msg_key || ''),
          seqno: String(m.msg_seqno || ''),
          senderUid: String(m.sender_uid || ''),
          fromOwner: String(m.sender_uid || '') === String(acc.ownerMid),
          fromSelf: String(m.sender_uid || '') === String(acc.mid),
          msgType,
          sharedBvid,
          text: text.slice(0, 300),
          timestamp: Number(m.timestamp || 0),
          at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : '',
        };
      })
      .filter((m) => m.text)
      .sort((a, b) => a.timestamp - b.timestamp || a.seqno.localeCompare(b.seqno));
    return { ok: true, selfMid: acc.mid, ownerMid: acc.ownerMid, messages };
  }

  function resolveBiliStorageDir() {
    const dir = dataDir ? path.join(dataDir, 'bili') : path.join(home, '.dsh', 'surfcore', 'bili');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function getAccountConfig() {
    const acc = readAcc();
    const dir = dataDir ? path.join(dataDir, 'bili') : path.join(home, '.dsh', 'surfcore');
    const credPath = dataDir ? path.join(dir, 'credentials.json') : path.join(dir, 'bili', 'credentials.json');
    const cred = readJsonSafe(credPath);
    return {
      hasCredentials: acc.hasCredentials,
      selfMid: acc.mid,
      selfName: acc.name || '小鲸',
      ownerMid: acc.ownerMid,
      ownerName: acc.ownerName || '老爹',
      savedAt: String(cred?.savedAt || ''),
    };
  }

  function saveAccountConfig({ ownerMid, ownerName, selfMid, selfName } = {}) {
    const cleanUid = (v, label) => {
      const s = String(v ?? '').trim();
      if (!s) return '';
      if (!/^\d{4,20}$/.test(s)) throw new Error(`${label} 必须为 4~20 位纯数字 UID`);
      return s;
    };
    const dir = resolveBiliStorageDir();
    const cfgPath = path.join(dir, 'bili.config.json');
    const cur = readJsonSafe(cfgPath);
    const nextOwnerMid = ownerMid !== undefined ? cleanUid(ownerMid, '主人收信 UID') : String(cur?.owner?.mid || '').trim();
    const nextSelfMid = selfMid !== undefined ? cleanUid(selfMid, '小鲸账号 UID') : String(cur?.self?.mid || '').trim();
    const next = {
      ...cur,
      owner: {
        ...(cur.owner || {}),
        mid: nextOwnerMid,
        name: ownerName !== undefined ? String(ownerName || '').trim().slice(0, 24) : String(cur?.owner?.name || '老爹'),
      },
      self: {
        ...(cur.self || {}),
        mid: nextSelfMid,
        name: selfName !== undefined ? String(selfName || '').trim().slice(0, 24) : String(cur?.self?.name || '小鲸'),
      },
    };
    atomicWriteFile(cfgPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已更新 B 站账号配置（小鲸 UID=${nextSelfMid || '未填'} · 主人 UID=${nextOwnerMid || '未填'}）` });
    return getAccountConfig();
  }

  function clearCredentials() {
    const dir = resolveBiliStorageDir();
    const credPath = path.join(dir, 'credentials.json');
    try { fs.rmSync(credPath, { force: true }); } catch {}
    traceHub?.record({ channel: 'system', stage: 'info', summary: '已清除本机 B 站登录凭据' });
    return getAccountConfig();
  }

  async function renderQrPngDataUrl(qrUrl) {
    const providers = [
      `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(qrUrl)}`,
      `https://quickchart.io/qr?size=240&margin=2&text=${encodeURIComponent(qrUrl)}`,
    ];
    for (const u of providers) {
      try {
        const r = await fetchImpl(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 100) return `data:image/png;base64,${buf.toString('base64')}`;
      } catch {}
    }
    return '';
  }

  const qrSessions = new Map();

  function parseCookiePairs(rawList = [], urlStr = '') {
    const ck = {};
    const put = (k, v) => {
      const nk = String(k || '').trim().toLowerCase();
      const nv = String(v || '').trim();
      if (nk && nv && !ck[nk]) ck[nk] = nv;
    };
    for (const raw of rawList) {
      const kv = String(raw || '').split(';')[0];
      const eq = kv.indexOf('=');
      if (eq > 0) put(kv.slice(0, eq), kv.slice(eq + 1));
    }
    if (urlStr) {
      const qIdx = urlStr.indexOf('?');
      if (qIdx >= 0) {
        for (const part of urlStr.slice(qIdx + 1).split('&')) {
          const eq = part.indexOf('=');
          if (eq > 0) put(part.slice(0, eq), part.slice(eq + 1));
        }
      }
      try {
        const u = new URL(urlStr);
        for (const [k, v] of u.searchParams.entries()) put(k, v);
      } catch {}
    }
    return ck;
  }

  function extractResponseSetCookies(resp) {
    const rawList = typeof resp?.headers?.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    if (rawList.length) return rawList;
    const h = resp?.headers?.get?.('set-cookie');
    return h ? String(h).split(/,\s*(?=[^;,\s]+=)/) : [];
  }

  async function fetchFreshBuvid() {
    try {
      const r = await fetchImpl('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(3000),
      });
      if (r.ok) {
        const j = await r.json();
        return { buvid3: String(j?.data?.b_3 || '').trim(), buvid4: String(j?.data?.b_4 || '').trim() };
      }
    } catch {}
    return { buvid3: '', buvid4: '' };
  }

  async function startQrLogin() {
    const { buvid3, buvid4 } = await fetchFreshBuvid();
    const seedCookies = [
      buvid3 ? `buvid3=${buvid3}` : '',
      buvid4 ? `buvid4=${buvid4}` : '',
      `b_nut=${Math.floor(Date.now() / 1000)}`,
    ].filter(Boolean).join('; ');
    const res = await fetchImpl('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        ...(seedCookies ? { cookie: seedCookies } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`获取 B 站二维码失败 HTTP ${res.status}`);
    const genSetCookies = extractResponseSetCookies(res);
    const j = await res.json();
    if (j?.code !== 0 || !j?.data?.url || !j?.data?.qrcode_key) {
      throw new Error(`获取 B 站二维码失败：${j?.message || j?.code || '未知'}`);
    }
    const qrUrl = String(j.data.url);
    const qrcodeKey = String(j.data.qrcode_key);
    const mergedCk = parseCookiePairs([...(seedCookies ? seedCookies.split(/;\s*/) : []), ...genSetCookies]);
    const sessionCookie = Object.entries(mergedCk).map(([k, v]) => `${k}=${v}`).join('; ');
    qrSessions.set(qrcodeKey, { cookie: sessionCookie, buvid3, createdAt: Date.now() });
    if (qrSessions.size > 16) {
      const oldest = [...qrSessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) qrSessions.delete(oldest[0]);
    }
    const qrImageDataUrl = await renderQrPngDataUrl(qrUrl);
    return { ok: true, qrcodeKey, qrUrl, qrImageDataUrl, expiresInSec: 180 };
  }

  async function pollQrLogin(qrcodeKey) {
    const key = String(qrcodeKey || '').trim();
    if (!key) throw new Error('缺少 qrcodeKey');
    const sess = qrSessions.get(key) || {};
    const res = await fetchImpl(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`, {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        ...(sess.cookie ? { cookie: sess.cookie } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`轮询扫码状态失败 HTTP ${res.status}`);
    const j = await res.json();
    const innerCode = j?.data && j.data.code !== undefined ? Number(j.data.code) : NaN;
    const outerCode = j?.code !== undefined ? Number(j.code) : NaN;
    const code = Number.isFinite(innerCode) ? innerCode : outerCode;
    if (code === 86101) return { ok: true, state: 'waiting', message: '等待手机 B 站扫码…' };
    if (code === 86090) return { ok: true, state: 'scanned', message: '已扫码，请在手机上点击确认登录…' };
    if (code === 86038) {
      qrSessions.delete(key);
      return { ok: true, state: 'expired', message: '二维码已过期，请点击刷新二维码' };
    }
    if (code !== 0 || outerCode !== 0) {
      const detail = `outer=${outerCode} inner=${innerCode} msg=${String(j?.data?.message || j?.message || '未知')}`;
      traceHub?.record({ channel: 'system', stage: 'warn', level: 'warn', summary: `B 站扫码轮询异常：${detail}` });
      return { ok: false, state: 'error', error: `B 站风控或状态异常（${detail}），请重试或用下方粘贴 Cookie 导入`, message: `异常：${detail}` };
    }

    const crossUrl = String(j?.data?.url || '');
    const ck = parseCookiePairs(extractResponseSetCookies(res), crossUrl);
    if ((!ck.sessdata || !ck.bili_jct) && /^https:\/\//i.test(crossUrl)) {
      try {
        const r2 = await fetchImpl(crossUrl, { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' }, redirect: 'manual', signal: AbortSignal.timeout(6000) });
        const ck2 = parseCookiePairs(extractResponseSetCookies(r2), '');
        for (const [k, v] of Object.entries(ck2)) { if (!ck[k]) ck[k] = v; }
      } catch {}
    }
    if (!ck.sessdata || !ck.bili_jct) {
      const foundKeys = Object.keys(ck).join(',') || 'none';
      traceHub?.record({ channel: 'system', stage: 'warn', level: 'warn', summary: `B 站扫码已确认但未提取到完整凭据（keys=${foundKeys}）` });
      throw new Error(`扫码确认成功但未取到有效凭据（已提取字段：${foundKeys}）`);
    }
    let buvid3 = ck.buvid3 || sess.buvid3 || '';
    if (!buvid3) {
      buvid3 = (await fetchFreshBuvid()).buvid3;
    }
    qrSessions.delete(key);
    const dir = resolveBiliStorageDir();
    const credObj = {
      sessdata: ck.sessdata,
      bili_jct: ck.bili_jct,
      buvid3: buvid3 || 'xiaojing-local-buvid3',
      dedeUserId: String(ck.dedeuserid || ''),
      savedAt: new Date().toISOString(),
    };
    atomicWriteFile(path.join(dir, 'credentials.json'), `${JSON.stringify(credObj, null, 2)}\n`, { mode: 0o600 });
    const account = saveAccountConfig({ ...(credObj.dedeUserId ? { selfMid: credObj.dedeUserId } : {}) });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `B 站扫码登录成功（小鲸 UID=${account.selfMid || 'ok'}）` });
    return { ok: true, state: 'confirmed', message: '登录成功！凭据已自动生效，无需重启服务。', account };
  }

  async function importCookieString(rawCookie) {
    const raw = String(rawCookie || '').trim().replace(/^cookie\s*:\s*/i, '');
    if (!raw) throw new Error('请粘贴浏览器里的 B 站 Cookie 字符串');
    const ck = parseCookiePairs(raw.split(/;\s*/));
    if (!ck.sessdata || !ck.bili_jct) {
      throw new Error('未在粘贴内容中找到 SESSDATA 和 bili_jct（请从已登录小鲸账号的 bilibili.com 复制完整 Cookie）');
    }
    const buvid3 = ck.buvid3 || (await fetchFreshBuvid()).buvid3 || 'xiaojing-local-buvid3';
    let selfMid = String(ck.dedeuserid || '').trim();
    let selfName = '';
    try {
      const navRes = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', {
        headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: `SESSDATA=${ck.sessdata}; bili_jct=${ck.bili_jct}; buvid3=${buvid3}` },
        signal: AbortSignal.timeout(6000),
      });
      if (navRes.ok) {
        const nav = await navRes.json();
        if (nav?.code === 0 && nav?.data?.isLogin) {
          if (nav.data.mid) selfMid = String(nav.data.mid);
          if (nav.data.uname) selfName = String(nav.data.uname);
        }
      }
    } catch {}
    const dir = resolveBiliStorageDir();
    const credObj = {
      sessdata: ck.sessdata,
      bili_jct: ck.bili_jct,
      buvid3,
      dedeUserId: selfMid,
      savedAt: new Date().toISOString(),
    };
    atomicWriteFile(path.join(dir, 'credentials.json'), `${JSON.stringify(credObj, null, 2)}\n`, { mode: 0o600 });
    const account = saveAccountConfig({ ...(selfMid ? { selfMid } : {}), ...(selfName ? { selfName } : {}) });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已通过 Cookie 导入 B 站登录凭据（UID=${account.selfMid || 'ok'}）` });
    return { ok: true, account };
  }

  return {
    status, fetchPopular, searchVideos, fetchVideoDetail, fetchVideoRichContext, fetchMyDynamics,
    fetchOwnerDmHistory, sendOwnerDm,
    getAccountConfig, saveAccountConfig, clearCredentials, startQrLogin, pollQrLogin, importCookieString,
  };
}
