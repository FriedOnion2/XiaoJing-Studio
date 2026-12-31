import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { verifyArtifact } from './creative-studio.mjs';
import { topicKey, interestVisible, automaticFilter } from './interest-policy.mjs';

const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const day = at => localDay.format(new Date(at));
const normalize = s => typeof s === 'string' ? s.trim().replace(/\s+/gu, ' ') : '';
const events = new Set(['question', 'like', 'pause', 'revisit', 'connect', 'create', 'change']);
const stateChanges = new Set(['pause', 'revisit', 'like', 'change']);
const origins = new Set(['timer', 'manual']);
const bounded = (n, fallback, min, max) => Number.isSafeInteger(+n) ? Math.max(min, Math.min(max, +n)) : fallback;

// Preserve every recorded day, including older pauses. Limit only what a prompt or page reads.
// Old installations may have several spellings of one topic. Merge the views chronologically,
// without migrating or rewriting the file during a read.
function groupHistories(rows) {
  if (!Array.isArray(rows)) throw Error('兴趣记录格式异常');
  const groups = new Map();
  for (const row of rows) {
    const key = topicKey(row?.topic);
    if (!key || !Array.isArray(row.events) || row.events.some(e => !e || !Number.isFinite(Date.parse(e.at))))
      throw Error('兴趣记录格式异常');
    const existing = groups.get(key);
    if (!existing) groups.set(key, { ...row, events: [...row.events] });
    else {
      if (Date.parse(row.events.at(-1)?.at) > Date.parse(existing.events.at(-1)?.at)) {
        existing.topic = row.topic;
        existing.state = row.state;
      }
      existing.events = [...row.events, ...existing.events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    }
  }
  return [...groups.values()];
}

export function createInterestHistory({ configStore, desk, clock }) {
  const file = path.join(configStore.dataDir, 'interest-history.json');

  let stamp, cached = [];
  const views = new Map();
  function histories({ fresh = false } = {}) {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    const version = stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    if (!fresh && stamp === version) return cached;
    const rows = stat ? groupHistories(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))) : [];
    cached = rows;
    views.clear();
    stamp = version;
    return cached;
  }

  function visibleRows({ forbiddenTopics, doNotMention } = {}, { forHint = false } = {}) {
    const stored = configStore.load().memory || {};
    const memory = { forbiddenTopics: [stored.forbiddenTopics, forbiddenTopics].flat(),
      doNotMention: [stored.doNotMention, doNotMention].flat() };
    const source = histories();
    const key = JSON.stringify([memory, forHint]);
    if (views.has(key)) return views.get(key);
    const visible = text => interestVisible(text, memory);
    const rows = [];
    for (const row of source) {
      if (!visible(row.topic)) continue;
      // Restrict by the last change before filtering private events. Otherwise hiding a
      // changed opinion could bring the older opinion back as a current suggestion.
      const since = forHint ? row.events.findLastIndex(e => ['pause', 'change', 'revisit'].includes(e.action)) : 0;
      const visibleEvents = row.events.slice(Math.max(0, since)).filter(e => events.has(e.action) && visible(e.detail)
        && (!e.related || visible(e.related)) && (!e.artifact?.path || visible(e.artifact.path)));
      if (!visibleEvents.length) continue;
      rows.push({ topic: row.topic, state: row.state, events: visibleEvents });
    }
    if (views.size >= 3) views.delete(views.keys().next().value);
    views.set(key, rows);
    return rows;
  }

  function present(e, recheck = false) {
    const out = { at: e.at, action: e.action, detail: e.detail, related: e.related || '',
      origin: origins.has(e.origin) ? e.origin : 'unknown' };
    if (e.action === 'create' && e.artifact) {
      const { path: rel, digest } = e.artifact;
      out.artifact = { path: rel, status: 'unchecked' };
      if (recheck) {
        const current = verifyArtifact(desk, rel, { fingerprint: true });
        out.artifact.status = !current.ok || !digest ? 'unavailable' : digest === current.digest ? 'unchanged' : 'changed';
      }
    }
    return out;
  }

  function describe({ topic, state, events: all }) {
    const active = all.filter(e => e.action !== 'pause');
    const days = [...new Set(active.map(e => day(e.at)))];
    return { topic, state, activeDays: days.length, firstDay: days[0], lastDay: days.at(-1),
      timerDays: new Set(active.filter(e => e.origin === 'timer').map(e => day(e.at))).size };
  }

  function interestHistory(topic) {
    const row = visibleRows().find(i => topicKey(i.topic) === topicKey(topic));
    return row ? { ...describe(row), events: row.events.map(e => present(e)) } : null;
  }

  function interestPage({ topic, offset, limit } = {}, restrictions) {
    const rows = visibleRows(restrictions);
    const start = bounded(offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const count = bounded(limit, 5, 1, 10);
    const end = start + count;
    if (!topicKey(topic)) return {
      items: rows.slice(start, end).map(row => ({ ...describe(row), latest: present(row.events.at(-1)) })),
      next: end < rows.length ? end : null,
    };
    const key = topicKey(topic);
    const row = rows.find(i => topicKey(i.topic) === key);
    if (!row) return null;
    const links = new Map();
    for (const e of row.events) if (e.action === 'connect' && e.related)
      links.set(topicKey(e.related), e.related);
    for (const other of rows) if (other.events.some(e => e.action === 'connect' && topicKey(e.related) === key))
      links.set(topicKey(other.topic), other.topic);
    const list = row.events;
    const stop = Math.max(0, list.length - start);
    return { ...describe(row), links: [...links.values()].slice(0, 8),
      events: list.slice(Math.max(0, stop - count), stop).reverse().map(e => present(e, true)),
      next: end < list.length ? end : null };
  }

  function reflectInterest({ topic, action, detail, related, artifactPath }, { origin, produced, restrictions = {} } = {}) {
    topic = normalize(topic);
    detail = normalize(detail);
    related = action === 'connect' ? normalize(related) : '';
    if (!topic || !detail || !events.has(action)) throw Error('请注明主题、变化和具体原因');
    if ([topic, detail, related].some(text => text.length > 120)) throw Error('每项最多 120 字，请保留原意并简写');
    if (action === 'connect' && (!related || topicKey(related) === topicKey(topic))) throw Error('请注明不同的关联话题');
    const fields = [topic, detail, related, action === 'create' && artifactPath].filter(Boolean);
    const memory = configStore.load().memory;
    if (!fields.every(s => interestVisible(s, memory) && interestVisible(s, restrictions)))
      throw Error('请避开隐私、禁提内容或指令文本');
    const list = histories({ fresh: true });
    const current = list.find(i => topicKey(i.topic) === topicKey(topic)) || { topic, state: 'exploring', events: [] };
    if (current.state === 'paused' && action === 'like') throw Error('该主题暂时搁置，想重新关注时请先明确重访');
    const now = new Date(clock());
    const event = { at: now.toISOString(), action, detail, related, origin: origins.has(origin) ? origin : 'unknown' };
    if (action === 'create') {
      if (!produced?.has(artifactPath)) throw Error('只可关联本轮自己写出的书桌作品');
      const saved = produced.get(artifactPath);
      const check = verifyArtifact(desk, artifactPath, { fingerprint: true, capture: true });
      if (!check.ok || !check.digest || !saved.fileStamp || check.fileStamp !== saved.fileStamp
        || (saved.digest && saved.digest !== check.digest)) throw Error('作品已变化或无法核验，请重新检查');
      event.artifact = { path: artifactPath, digest: check.digest };
    }
    for (let i = current.events.length - 1; i >= 0; i--) {
      const prev = current.events[i];
      if (day(prev.at) !== day(now)) break;
      if (prev.action === action && prev.detail === detail && topicKey(prev.related) === topicKey(related)
        && prev.artifact?.path === event.artifact?.path && prev.artifact?.digest === event.artifact?.digest)
        return { topic: current.topic, state: current.state, duplicate: true };
      if (stateChanges.has(action) && stateChanges.has(prev.action) && prev.action !== action) break;
    }
    if (action === 'pause') current.state = 'paused';
    if (action === 'like') current.state = 'liked';
    if ((action === 'revisit' && current.state === 'paused') || (action === 'change' && current.state !== 'paused'))
      current.state = 'exploring';
    // Never leave a mutated in-memory row authoritative after a failed write.
    stamp = null;
    current.events.push(event);
    atomicWriteFile(file, JSON.stringify([current, ...list.filter(row => row !== current)]), { mode: 0o600 });
    return { topic: current.topic, state: current.state, count: current.events.length };
  }

  // At most one optional cue in the first request. Reading it never changes the interest.
  // A later decision to pause, change view or revisit takes precedence over old questions.
  const offered = new Map();
  function interestHint({ query, exploring, restrictions }) {
    const config = configStore.load();
    if (config.autonomous?.growthRecall === false || config.autonomous?.deskCreationAutoApproved === false) return null;
    const focus = topicKey(query);
    if (!focus && !exploring) return null;
    const allowed = automaticFilter({ config: { memory: config.memory }, records: histories(), topics: [], now: +clock() });
    const today = day(clock());
    for (const [key, d] of offered) if (d !== today) offered.delete(key);
    for (const row of visibleRows(restrictions, { forHint: true })) {
      const key = topicKey(row.topic);
      if (row.state === 'paused' || !allowed(row.topic)) continue;
      const recent = row.events.toReversed()
        .filter(e => e.action !== 'create' && allowed(e.detail) && (!e.related || allowed(e.related)));
      const matches = topic => topicKey(topic).length >= 2 && focus.includes(topicKey(topic));
      const candidate = focus && !matches(row.topic)
        ? recent.find(e => e.action === 'connect' && matches(e.related))
        : recent.find(e => e.action === 'question') || recent[0];
      if (!candidate) continue;
      const cue = JSON.stringify([key, candidate.at, candidate.action]);
      if (offered.has(cue)) continue;
      const text = JSON.stringify({ topic: row.topic, event: present(candidate) });
      if (text.length <= 460) return { text, delivered: () => offered.set(cue, today) };
    }
    return null;
  }

  return { histories, visibleRows, interestPage, reflectInterest, interestHistory, interestHint };
}
