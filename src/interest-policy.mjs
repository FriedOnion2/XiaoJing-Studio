import { isTopicForbidden } from './companion-cognition.mjs';
import { redactSensitiveText } from './trace.mjs';

export const topicKey = value => typeof value === 'string'
  ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';

export function interestVisible(value, memory = {}) {
  const text = topicKey(value);
  if (!text || redactSensitiveText(text) !== text || /\[\[|<\/?(?:system|tool|think)\b/i.test(text)
      || /(?:^|[^a-z0-9])[a-z]:[\\/]|(?:^|\s)\/(?:home|users)\/|(?:手机号|电话|qq号|微信号|密码|密钥)\s*[:=]/i.test(text)) return false;
  const terms = [memory.forbiddenTopics, memory.doNotMention].flat().map(x => x === true ? true : topicKey(x));
  return !isTopicForbidden(text, { forbiddenTopics: terms });
}

function matchesTopic(text, topic) {
  if (text === topic) return true;
  if (topic.length < 2 || !text.includes(topic)) return false;
  if (!/^[a-z0-9 ]+$/.test(topic)) return true;
  // Short English keywords must not match the middle of an unrelated word.
  return new RegExp('(?:^|[^a-z0-9])' + topic + '(?:$|[^a-z0-9])').test(text);
}

export function automaticFilter({ config, records, topics, now }) {
  const avoid = new Set([
    ...records.filter(x => x.state === 'paused').map(x => topicKey(x.topic)),
    ...topics.filter(x => x.localOnly || Date.parse(x.cooldownUntil) > now).map(x => topicKey(x.topic)),
  ]);
  return value => {
    if (config.explore?.enabled === false || !interestVisible(value, config.memory)) return false;
    const text = topicKey(value);
    for (const topic of avoid) if (matchesTopic(text, topic)) return false;
    return true;
  };
}

// Search pages often encode the same term once in the query and again in
// a redirect. Bound decoding and check each component on its own as well.
function searchValues(raw) {
  const values = new Set([String(raw)]);
  let value = String(raw).replaceAll('+', ' ');
  for (let pass = 0; pass < 3; pass++) {
    values.add(value);
    try {
      const decoded = decodeURIComponent(value);
      if (value === decoded) break;
      value = decoded;
    } catch { break; }
  }
  return [...values].filter(s => s.trim());
}

const isBiliHost = host => /(?:^|\.)(?:bilibili\.com|b23\.tv|bilivideo\.com|hdslb\.com)\.?$/i.test(host);
const textFields = ['title', 'query', 'keyword', 'category', 'goal', 'snippet', 'description', 'desc', 'tname',
  'text', 'excerpt', 'summary', 'summaryText', 'coreSummary', 'visualSummary', 'author', 'alt', 'snapshot'];
const urlFields = ['url', 'href', 'link', 'seedUrl', 'finalUrl', 'pic', 'cover', 'src'];

export function explorationStopped() {
  return Object.assign(Error('这个主题或渠道暂不用于自主探索。可以换方向或休息，想重新关注曾搁置的话题可用 interest_note 的 revisit。'),
    { code: 'EXPLORATION_STOPPED' });
}

// Make a fresh predicate after each await. A single synchronous batch (e.g.
// dozens of links) can share a snapshot without re-reading the graph for each.
export function explorationGuard({ configStore, automaticTopics, initial, channel = 'web', request, signal }) {
  function snapshot() {
    const cfg = configStore.load();
    const allowed = automaticTopics?.() || (value => interestVisible(value, cfg.memory));
    const configs = [initial, cfg].filter(Boolean);
    const bili = configs.every(c => c.autonomous?.autoBiliOnWake !== false);
    const enabled = !signal?.aborted && configs.every(c => c.explore?.enabled !== false &&
      (channel === 'bili' || c.autonomous?.autoBrowseOnWake !== false)) && (channel === 'web' || bili);
    const visible = value => !value || typeof value !== 'string' || !value.trim()
      || searchValues(value).every(s => allowed(s) && (!initial || interestVisible(s, initial.memory)));
    const urlOk = raw => {
      if (!raw || typeof raw !== 'string') return true;
      if (!visible(raw)) return false;
      let parsed;
      try { parsed = new URL(raw, 'https://local.invalid/'); } catch { return false; }
      if (!bili && isBiliHost(parsed.hostname)) return false;
      return [parsed.hostname, parsed.pathname, parsed.hash.slice(1), ...parsed.pathname.split('/'),
        ...Array.from(parsed.searchParams).flat()].every(visible);
    };
    const check = item => typeof item === 'string' ? urlOk(item) : !item ||
      (textFields.every(field => visible(item[field])) && urlFields.every(field => urlOk(item[field])) &&
       (!Array.isArray(item.keyFacts) || item.keyFacts.every(visible)));
    const ok = enabled && check(request);
    return item => ok && check(item);
  }
  function assertTarget(item) {
    if (!snapshot()(item)) throw explorationStopped();
  }
  function filterResult(result) {
    const allowed = snapshot();
    if (!allowed(result) || !allowed(result?.followed)) throw explorationStopped();
    if (!result || typeof result !== 'object') return result;
    const clean = { ...result };
    for (const field of ['items', 'results', 'links', 'topLinks', 'images', 'followedList']) {
      if (!Array.isArray(result[field])) continue;
      clean[field] = result[field].filter(allowed);
      if (['items', 'results'].includes(field) && 'count' in clean) clean.count = clean[field].length;
    }
    return clean;
  }
  return { snapshot, assertTarget, filterResult };
}
