/**
 * 只读权威结构化数据源直连模块（免反爬、零营销噪声、零外部依赖）。
 *
 * 支持五大公开 API：
 *   1. Wikipedia (zh/en) — 百科概念与基础事实
 *   2. arXiv             — 预印本论文（标题、作者、摘要、PDF）
 *   3. OpenAlex          — 学术论文图谱（被引数、期刊/会议、年份、OA 链接）
 *   4. GitHub            — 开源仓库检索与最新 Release（支持 `owner/repo` 精确查发行版）
 *   5. Bangumi (番组计划) — 动画/游戏/书籍/音乐权威条目与评分
 */
import { decodeHtmlText } from './web-explore.mjs';

const UA = 'XiaoJingStudio/1.0 (ReadOnlyAuthorityExplorer)';

function reconstructOpenAlexAbstract(invIdx) {
  if (!invIdx || typeof invIdx !== 'object') return '';
  const words = [];
  for (const [w, positions] of Object.entries(invIdx)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) words[pos] = w;
  }
  return words.filter(Boolean).join(' ').slice(0, 420);
}

export function parseArxivXml(xml, limit = 6) {
  const items = [];
  const tag = (s, name) => decodeHtmlText(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(s)?.[1] || '');
  for (const m of String(xml ?? '').matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = m[1];
    const title = tag(block, 'title');
    const url = tag(block, 'id');
    const summary = tag(block, 'summary').slice(0, 420);
    const published = tag(block, 'published').slice(0, 10);
    const authors = [...block.matchAll(/<author\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)]
      .map((a) => decodeHtmlText(a[1]))
      .slice(0, 4);
    if (title && url) {
      items.push({
        source: 'arxiv',
        title,
        url,
        snippet: `${published ? `[${published}] ` : ''}${authors.length ? `${authors.join(', ')} — ` : ''}${summary}`,
        meta: { published, authors },
      });
    }
    if (items.length >= limit) break;
  }
  return items;
}

export function createAuthorityExplorer(traceHub, { fetchImpl = globalThis.fetch } = {}) {
  async function queryWikipedia(q, limit) {
    const lang = /[\u3400-\u9fff]/.test(q) ? 'zh' : 'en';
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${limit}&format=json&utf8=1`;
    const res = await fetchImpl(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
    const j = await res.json();
    return (j?.query?.search || []).slice(0, limit).map((it) => ({
      source: `wikipedia:${lang}`,
      title: String(it.title || ''),
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(it.title || '').replaceAll(' ', '_'))}`,
      snippet: decodeHtmlText(it.snippet || '').slice(0, 420),
      meta: { wordcount: it.wordcount || 0 },
    }));
  }

  async function queryArxiv(q, limit) {
    const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&start=0&max_results=${limit}&sortBy=relevance`;
    const res = await fetchImpl(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
    return parseArxivXml(await res.text(), limit);
  }

  async function queryOpenAlex(q, limit) {
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=${limit}&sort=cited_by_count:desc`;
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`OpenAlex HTTP ${res.status}`);
    const j = await res.json();
    return (j?.results || []).slice(0, limit).map((w) => {
      const year = w.publication_year || '';
      const cites = Number(w.cited_by_count || 0);
      const venue = w.primary_location?.source?.display_name || '';
      const abs = reconstructOpenAlexAbstract(w.abstract_inverted_index);
      const urlOut = w.open_access?.oa_url || w.doi || w.id || '';
      return {
        source: 'openalex',
        title: String(w.display_name || '(无标题)'),
        url: String(urlOut),
        snippet: `[${year || '--'} · 被引 ${cites}${venue ? ` · ${venue}` : ''}] ${abs || '（开放学术索引条目）'}`.slice(0, 440),
        meta: { year, cites, venue },
      };
    });
  }

  async function queryGitHub(q, limit) {
    const headers = { 'user-agent': UA, accept: 'application/vnd.github+json' };
    // 若输入为 owner/repo，直接查该仓库最新 Release
    if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(q.trim())) {
      const repo = q.trim();
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=${Math.min(5, limit)}`, { headers, signal: AbortSignal.timeout(9000) });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length) {
          return list.map((rel) => ({
            source: 'github:release',
            title: `${repo} ${rel.tag_name || rel.name || ''}`.trim(),
            url: String(rel.html_url || `https://github.com/${repo}`),
            snippet: decodeHtmlText(rel.body || '').slice(0, 400) || `发布时间：${String(rel.published_at || '').slice(0, 10)}`,
            meta: { tag: rel.tag_name, publishedAt: rel.published_at },
          }));
        }
      }
    }
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=${limit}`;
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const j = await res.json();
    return (j?.items || []).slice(0, limit).map((r) => ({
      source: 'github',
      title: `${r.full_name} (★${r.stargazers_count || 0})`,
      url: String(r.html_url || ''),
      snippet: `${r.language ? `[${r.language}] ` : ''}${String(r.description || '无简介').slice(0, 340)}`,
      meta: { stars: r.stargazers_count || 0, language: r.language || '' },
    }));
  }

  async function queryBangumi(q, limit) {
    const url = `https://api.bgm.tv/search/subject/${encodeURIComponent(q)}?responseGroup=small&max_results=${limit}`;
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`Bangumi HTTP ${res.status}`);
    const j = await res.json();
    const list = Array.isArray(j?.list) ? j.list : [];
    const typeName = { 1: '书籍', 2: '动画', 3: '音乐', 4: '游戏', 6: '三次元' };
    return list.slice(0, limit).map((s) => ({
      source: 'bangumi',
      title: String(s.name_cn || s.name || '(无标题)'),
      url: String(s.url || (s.id ? `https://bgm.tv/subject/${s.id}` : '')),
      snippet: `[${typeName[s.type] || '条目'}${s.air_date ? ` · ${s.air_date}` : ''}${s.rating?.score ? ` · 评分 ${s.rating.score}` : ''}] ${decodeHtmlText(s.summary || s.name || '')}`.slice(0, 400),
      meta: { id: s.id, score: s.rating?.score || null, airDate: s.air_date || '' },
    }));
  }

  async function query({ source = 'wikipedia', query: rawQ = '', limit = 6 } = {}) {
    const q = String(rawQ ?? '').trim().slice(0, 200);
    if (!q) throw new Error('权威源查询词不能为空');
    const cap = Math.max(1, Math.min(12, Number(limit) || 6));
    const map = {
      wikipedia: queryWikipedia,
      arxiv: queryArxiv,
      openalex: queryOpenAlex,
      github: queryGitHub,
      bangumi: queryBangumi,
    };
    const fn = map[source];
    if (!fn) throw new Error(`不支持的权威数据源：${source}`);
    const items = await fn(q, cap);
    traceHub?.record({ channel: 'system', stage: 'info', summary: `权威源 [${source}] 检索「${q.slice(0, 30)}」命中 ${items.length} 条` });
    return { ok: true, source, query: q, count: items.length, items };
  }

  return { query };
}
