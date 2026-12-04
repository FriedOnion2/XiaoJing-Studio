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

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

export function loadBiliAccountReadOnly(home = os.homedir()) {
  const base = path.join(home, '.dsh', 'surfcore');
  const cfg = readJsonSafe(path.join(base, 'bili.config.json'));
  const cred = readJsonSafe(path.join(base, 'bili', 'credentials.json'));
  const mid = String(cfg?.self?.mid ?? '').trim();
  const name = String(cfg?.self?.name ?? '').trim();
  const ownerMid = String(cfg?.owner?.mid ?? '').trim();
  const ownerName = String(cfg?.owner?.name ?? '').trim();
  const cookie = [
    cred.sessdata ? `SESSDATA=${cred.sessdata}` : '',
    cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
    cred.buvid3 ? `buvid3=${cred.buvid3}` : '',
  ].filter(Boolean).join('; ');
  return {
    mid,
    name,
    ownerMid,
    ownerName,
    csrf: String(cred.bili_jct || '').trim(),
    hasCredentials: Boolean(cred.sessdata && cred.bili_jct && cred.buvid3),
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

export function createBiliExplorer(traceHub, { fetchImpl = globalThis.fetch, home = os.homedir(), lookupImpl } = {}) {
  function resolveBiliHeaders(allowAuthenticated = true) {
    if (!allowAuthenticated) {
      return {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        cookie: 'buvid3=xiaojing-readonly-guest',
      };
    }
    return loadBiliAccountReadOnly(home).headers;
  }

  function status() {
    const acc = loadBiliAccountReadOnly(home);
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
  async function fetchVideoRichContext(bvidInput, { visionEngine = null, channel = 'system', correlationId = '', allowAuthenticated = true } = {}) {
    const base = await fetchVideoDetail(bvidInput, { allowAuthenticated });
    const v = base.video;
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
              fetchImpl, lookupImpl, headers: { 'user-agent': UA }, timeoutMs: 6000,
            });
            if (subRes.ok) {
              const subJson = await subRes.json().catch(() => ({}));
              const lines = Array.isArray(subJson?.body) ? subJson.body.map((b) => String(b?.content || '').trim()).filter(Boolean) : [];
              transcriptSnippet = lines.join('，').replace(/\s+/g, ' ').slice(0, 500);
            }
          }
        }
      } catch {}
    }

    let visualSummary = '';
    let visionModel = '';
    const mediaUrls = [v.pic, ...storyboardUrls].filter(Boolean).slice(0, 3);
    if (visionEngine?.describeImages && mediaUrls.length) {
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

    return {
      ok: true,
      video: {
        ...v,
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
    const acc = loadBiliAccountReadOnly(home);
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
    const acc = loadBiliAccountReadOnly(home);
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
    const acc = loadBiliAccountReadOnly(home);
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

  return { status, fetchPopular, searchVideos, fetchVideoDetail, fetchVideoRichContext, fetchMyDynamics, fetchOwnerDmHistory, sendOwnerDm };
}
