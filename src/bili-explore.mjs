/**
 * 小鲸独立客户端 · B 站只读浏览与检索模块（零第三方依赖）。
 *
 * 严格边界：
 *   1. 纯只读（热门榜 / 视频搜索 / BV 视频详情 / 可选空间动态），绝不评论、点赞、投币、发动态；
 *   2. 凭据可选只读复用 `~/.dsh/surfcore/bili/credentials.json`，绝不写日志、绝不回显明文；
 *   3. 绝不读取任何私信文件（dm-*.json）或私信接口。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeHtmlText } from './web-explore.mjs';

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
  const cookie = [
    cred.sessdata ? `SESSDATA=${cred.sessdata}` : '',
    cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
    cred.buvid3 ? `buvid3=${cred.buvid3}` : '',
  ].filter(Boolean).join('; ');
  return {
    mid,
    name,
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

export function createBiliExplorer(traceHub, { fetchImpl = globalThis.fetch, home = os.homedir() } = {}) {
  function status() {
    const acc = loadBiliAccountReadOnly(home);
    return {
      readOnly: true,
      accountName: acc.name || '',
      hasMid: Boolean(acc.mid),
      hasCredentials: acc.hasCredentials,
    };
  }

  async function fetchPopular({ pn = 1, ps = 10 } = {}) {
    const acc = loadBiliAccountReadOnly(home);
    const page = Math.max(1, Math.min(10, Number(pn) || 1));
    const size = Math.max(1, Math.min(20, Number(ps) || 10));
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/popular?pn=${page}&ps=${size}`, {
      headers: acc.headers,
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) throw new Error(`B 站热门接口 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站热门返回 code=${j?.code} (${j?.message || ''})`);
    const items = (j?.data?.list || []).map(mapVideoCard).filter((x) => x.bvid);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `B 站只读热门榜：拉取 ${items.length} 条` });
    return { ok: true, count: items.length, items };
  }

  async function searchVideos({ keyword, page = 1, order = 'totalrank' } = {}) {
    const kw = String(keyword ?? '').trim().slice(0, 120);
    if (!kw) throw new Error('B 站搜索词不能为空');
    const acc = loadBiliAccountReadOnly(home);
    const allowedOrders = new Set(['totalrank', 'click', 'pubdate', 'dm', 'stow']);
    const ord = allowedOrders.has(order) ? order : 'totalrank';
    const u = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page=${Math.max(1, Number(page) || 1)}&order=${ord}`;
    const res = await fetchImpl(u, { headers: acc.headers, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`B 站搜索 HTTP ${res.status}`);
    const j = await res.json();
    if (j?.code !== 0) throw new Error(`B 站搜索返回 code=${j?.code}（${j?.message || '可能需要有效 buvid3/Cookie'}）`);
    const items = (j?.data?.result || []).slice(0, 15).map(mapVideoCard).filter((x) => x.bvid);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `B 站只读搜索「${kw.slice(0, 30)}」命中 ${items.length} 条` });
    return { ok: true, keyword: kw, count: items.length, items };
  }

  async function fetchVideoDetail(rawBv) {
    const m = /(BV[0-9A-Za-z]{10})/.exec(String(rawBv ?? ''));
    if (!m) throw new Error('请输入有效的 BV 号（如 BV1xx411c7mD）或包含 BV 号的链接');
    const bvid = m[1];
    const acc = loadBiliAccountReadOnly(home);
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: acc.headers,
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
        desc: String(d.desc || '').trim().slice(0, 1000),
        pubdate: d.pubdate ? new Date(Number(d.pubdate) * 1000).toISOString() : '',
        reply: Number(d.stat?.reply || 0),
        coin: Number(d.stat?.coin || 0),
        favorite: Number(d.stat?.favorite || 0),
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

  return { status, fetchPopular, searchVideos, fetchVideoDetail, fetchMyDynamics };
}
