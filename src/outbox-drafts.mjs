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

const key = file => path.normalize(file).replaceAll('\\', '/').toLowerCase();
export const isImageArtifact = file => /\.(png|jpe?g|webp|gif)$/i.test(file);
export function attachmentOptions(file) {
  if (!file) return {};
  return isImageArtifact(file) ? { imagePath: file } : { artifactPath: file };
}

export function selectArtifact({ files, projectId, creativeReview, verify, preferred, bestVersion, fixedArtifact = false }) {
  if (!verify) return null;
  const candidates = [...new Set([preferred, ...files.slice().reverse()].filter(Boolean))];
  const project = creativeReview?.getProject?.(projectId) || creativeReview?.listProjects?.()
    .find(p => p.versions.some(v => candidates.some(f => key(f) === key(v.artifactPath))));
  const versions = project?.versions.filter(v => v.verified) || [];
  const best = creativeReview?.getBestArtifact?.(project?.projectId || projectId)
    ?? versions.find(v => v.version === project?.bestVersion);
  const order = fixedArtifact ? [preferred] : [best?.artifactPath, preferred, ...candidates.filter(isImageArtifact), ...candidates].filter(Boolean);
  for (const file of new Set(order)) {
    if (project?.versions.some(v => key(v.artifactPath) === key(file)) &&
        !versions.some(v => key(v.artifactPath) === key(file))) continue;
    const check = verify(file, { fingerprint: fixedArtifact });
    if (!check?.ok || (fixedArtifact && !check.digest)) continue;
    const version = file === best?.artifactPath ? best : versions.findLast(v => key(v.artifactPath) === key(file));
    return { artifactPath: file, projectId: project?.projectId || projectId, ...(fixedArtifact && { fixedArtifact: true, artifactDigest: check.digest }),
      bestVersion: version?.version || bestVersion || 'v1', artifactSize: check.size, artifactUpdatedAt: check.updatedAt };
  }
  return null;
}

export function createOutboxDrafts({ dataDir, clock = Date.now,
  isQuietHours = ms => {
    const localHour = (new Date(ms).getUTCHours() + 8) % 24;
    return localHour >= 1 && localHour < 7;
  },
  canPushOwner = () => true, onArtifactDelivered }) {
  const file = path.join(dataDir, 'outbox-drafts.json');
  const write = rows => atomicWriteFile(file, JSON.stringify(rows));
  function pruneExpired(nowMs = +clock()) {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let changed = false;
    for (const row of rows) {
      row.deliveryState ??= row.status === 'sent' ? 'mentioned' : row.status;
      row.deliveredChannels ??= [];
      row.ownerFeedback ??= null;
      row.projectId ??= row.relatedProjectId || null;
      if ((row.status === 'pending' || (row.artifactPath && row.deliveryState === 'mentioned')) && Date.parse(row.expiresAt) <= nowMs) {
        row.status = row.deliveryState = 'expired';
        changed = true;
      }
    }
    if (changed) write(rows);
    return rows;
  }
  function saveDraft({ topic, content, reasonToShare = '', relatedProjectId = null,
    artifactPath = null, projectId = relatedProjectId, bestVersion = null, ownerFeedback = null,
    expectedOwner, taskId, artifactSize, artifactUpdatedAt, fixedArtifact = false, artifactDigest,
    ttlHours = 36, relevance = 0.65, sourceEvent = null }) {
    const now = +clock();
    topic = String(topic || '').trim();
    content = String(content || '').trim();
    if (!topic || !content) throw new Error('草稿需有主题和内容');
    const rows = pruneExpired(now);
    if (artifactPath) {
      const existing = rows.find(d => d.artifactPath && d.deliveryState !== 'expired'
        && String(d.expectedOwner || '') === String(expectedOwner || '')
        && Boolean(d.fixedArtifact) === fixedArtifact && (!fixedArtifact || d.artifactDigest === artifactDigest)
        && (key(d.artifactPath) === key(artifactPath) || (!fixedArtifact && projectId && bestVersion && d.projectId === projectId && d.bestVersion === bestVersion))
        && (!artifactUpdatedAt || !d.artifactUpdatedAt || artifactUpdatedAt === d.artifactUpdatedAt));
      if (existing) return existing;
    }
    const sameTopic = rows.filter(d => !artifactPath && !d.artifactPath && now - Date.parse(d.createdAt) < 24 * hour
      && normalized(d.topic) === normalized(topic) && d.relatedProjectId === relatedProjectId);
    const shared = sameTopic.find(d => ['sent', 'mentioned'].includes(d.status)
      && normalized(d.content) === normalized(content));
    if (shared) return shared;
    const old = sameTopic.find(d => d.status === 'pending');
    const draft = { id: old?.id || randomUUID(), topic, reasonToShare, content, relatedProjectId,
      artifactPath, projectId, bestVersion, ownerFeedback, deliveredChannels: [], deliveryState: 'pending',
      expectedOwner, taskId, artifactSize, artifactUpdatedAt, ...(fixedArtifact && { fixedArtifact: true, artifactDigest }),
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
    draft.status = draft.artifactPath ? 'mentioned' : status;
    draft.deliveryState = 'mentioned';
    write(rows);
    return true;
  }
  function markArtifactDelivered(id, channel) {
    const rows = pruneExpired();
    const d = rows.find(d => d.id === id && d.artifactPath && d.deliveryState !== 'expired');
    if (!d || !channel || d.deliveredChannels.includes(channel)) return false;
    d.deliveredChannels.push(channel);
    d.deliveryState = 'artifact_delivered';
    d.status = 'sent';
    write(rows);
    onArtifactDelivered?.(d);
    return true;
  }
  function acknowledgeImage(file, root, channel) {
    if (!file) return;
    for (const d of pruneExpired()) {
      if (d.artifactPath && key(path.resolve(root, d.artifactPath)) === key(file))
        markArtifactDelivered(d.id, channel);
    }
  }
  function recordOwnerFeedback(id, feedback) {
    const rows = pruneExpired();
    const d = rows.find(d => d.id === id);
    if (!d) return false;
    d.ownerFeedback = feedback;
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
  function pickReadyForProactive(nowMs = +clock(), { verifyArtifact, owner, creativeReview } = {}) {
    const check = fn => typeof fn === 'function' ? fn(nowMs) : fn;
    if (check(isQuietHours) || !check(canPushOwner)) return null;
    const rows = pruneExpired(nowMs).sort((a, b) => b.relevance - a.relevance);
    for (const d of rows) {
      if (!d.artifactPath || !['pending', 'mentioned'].includes(d.deliveryState) ||
          d.relevance < 0.5 || Date.parse(d.createdAt) > nowMs ||
          (owner && d.expectedOwner && String(owner) !== String(d.expectedOwner))) continue;
      try {
        const best = !d.fixedArtifact && d.projectId && creativeReview?.getBestArtifact?.(d.projectId);
        if (best && key(best.artifactPath) !== key(d.artifactPath)) {
          const check = verifyArtifact?.(best.artifactPath);
          if (!check?.ok) continue;
          const duplicate = rows.find(other => other !== d && other.projectId === d.projectId &&
            other.expectedOwner === d.expectedOwner && other.deliveryState !== 'expired' &&
            other.artifactPath && key(other.artifactPath) === key(best.artifactPath));
          if (duplicate) continue;
          Object.assign(d, { artifactPath: best.artifactPath, bestVersion: best.version,
            artifactSize: check.size, artifactUpdatedAt: check.updatedAt });
          write(rows);
          return d;
        }
        const result = verifyArtifact?.(d.artifactPath, { fingerprint: Boolean(d.fixedArtifact) });
        if (d.fixedArtifact && (!d.artifactDigest || result?.digest !== d.artifactDigest)) continue;
        if (result === true || (result?.ok && (!d.artifactSize || result.size === d.artifactSize)
          && (!d.artifactUpdatedAt || result.updatedAt === d.artifactUpdatedAt))) return d;
      } catch { /* Try the next draft if the file became inaccessible. */ }
    }
    return rows.find(d => !d.artifactPath && d.status === 'pending' && Date.parse(d.createdAt) <= nowMs && d.relevance >= 0.5) || null;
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
  return { saveDraft, markArtifactDelivered, acknowledgeImage, recordOwnerFeedback,
    isQuiet: () => typeof isQuietHours === 'function' ? isQuietHours(+clock()) : isQuietHours,
    pruneExpired, matchForConversation, pickReadyForProactive, conversationHint,
    markMentioned: id => mark(id, 'mentioned'), markSent: id => mark(id, 'sent'),
    listDrafts: ({ includeExpired = false } = {}) => pruneExpired().filter(d => includeExpired || d.status !== 'expired') };
}
