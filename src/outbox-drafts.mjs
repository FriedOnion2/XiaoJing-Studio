import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { reconsiderContextBlocks } from './companion-cognition.mjs';

const hour = 3600000;
const normalized = text => String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
function relevant(text, draft) {
  const query = normalized(text);
  const topic = normalized(draft.topic);
  if (topic && query.includes(topic)) return true;
  const terms = topic.match(/[a-z0-9]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  return terms.some(term => query.includes(term) || (/\p{Script=Han}/u.test(term)
    && Array.from(term.slice(1), (_, i) => term.slice(i, i + 2)).some(pair => query.includes(pair))));
}

export function draftAppearsIn(reply, draft) {
  return relevant(reply, draft) || normalized(reply).includes(normalized(draft.content));
}

export function createOutboxDrafts({ dataDir, clock = Date.now,
  isQuietHours = ms => {
    const localHour = (new Date(ms).getUTCHours() + 8) % 24;
    return localHour >= 1 && localHour < 7;
  },
  canPushOwner = () => true }) {
  const file = path.join(dataDir, 'outbox-drafts.json');
  const write = rows => atomicWriteFile(file, JSON.stringify(rows));
  function pruneExpired(nowMs = +clock()) {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let changed = false;
    for (const row of rows) {
      if (row.status === 'pending' && Date.parse(row.expiresAt) <= nowMs) {
        row.status = 'expired';
        changed = true;
      }
    }
    if (changed) write(rows);
    return rows;
  }
  function saveDraft({ topic, content, reasonToShare = '', relatedProjectId = null,
    ttlHours = 36, relevance = 0.65, sourceEvent = null }) {
    const now = +clock();
    topic = String(topic || '').trim();
    content = String(content || '').trim();
    if (!topic || !content) throw new Error('草稿需有主题和内容');
    const rows = pruneExpired(now);
    const sameTopic = rows.filter(d => now - Date.parse(d.createdAt) < 24 * hour
      && normalized(d.topic) === normalized(topic) && d.relatedProjectId === relatedProjectId);
    const shared = sameTopic.find(d => ['sent', 'mentioned'].includes(d.status)
      && normalized(d.content) === normalized(content));
    if (shared) return shared;
    const old = sameTopic.find(d => d.status === 'pending');
    const draft = { id: old?.id || randomUUID(), topic, reasonToShare, content, relatedProjectId,
      relevance: Math.max(0, Math.min(1, Number(relevance) || 0)),
      createdAt: old?.createdAt || new Date(now).toISOString(),
      expiresAt: new Date(now + ttlHours * hour).toISOString(), status: 'pending', sourceEvent };
    write([draft, ...rows.filter(d => d !== old)].slice(0, 15));
    return draft;
  }
  function mark(id, status) {
    const rows = pruneExpired();
    const draft = rows.find(d => d.id === id && d.status === 'pending');
    if (!draft) return false;
    draft.status = status;
    write(rows);
    return true;
  }
  const pending = ms => pruneExpired(ms).filter(d => d.status === 'pending' && Date.parse(d.createdAt) <= ms)
    .sort((a, b) => b.relevance - a.relevance);
  function matchForConversation(userText, nowMs = +clock()) {
    const catchUp = /(?:昨晚|昨天|昨夜|今天|今早|刚才|最近).{0,10}(?:干嘛|干啥|做啥|干了?什么|做了?什么|忙啥|忙什么|做了?些?啥|在忙)/.test(userText);
    const rows = pending(nowMs);
    const direct = rows.filter(d => relevant(userText, d));
    if (!catchUp) return direct.slice(0, 2);
    const byRecency = rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return [...new Set([...direct, ...byRecency])].slice(0, 2);
  }
  function pickReadyForProactive(nowMs = +clock()) {
    const check = fn => typeof fn === 'function' ? fn(nowMs) : fn;
    if (check(isQuietHours) || !check(canPushOwner)) return null;
    return pending(nowMs).find(d => d.relevance >= 0.5) || null;
  }
  function conversationHint(text, context) {
    const matches = matchForConversation(text).filter(d =>
      reconsiderContextBlocks({ draft: d.topic + ' ' + d.content }, context).draft);
    const hint = matches.map(d => '【可顺口聊起，不必提及，只作参考】' +
      (d.topic + '：' + d.content).replace(/\s+/g, ' ').slice(0, 180)).join('\n');
    return { hint, acknowledge(reply) {
      for (const d of matches) {
        if (draftAppearsIn(reply, d)) mark(d.id, 'mentioned');
      }
    } };
  }
  return { saveDraft, pruneExpired, matchForConversation, pickReadyForProactive, conversationHint,
    markMentioned: id => mark(id, 'mentioned'), markSent: id => mark(id, 'sent'),
    listDrafts: ({ includeExpired = false } = {}) => pruneExpired().filter(d => includeExpired || d.status !== 'expired') };
}
