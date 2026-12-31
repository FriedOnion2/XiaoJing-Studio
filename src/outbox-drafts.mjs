import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { isTopicForbidden, reconsiderContextBlocks } from './companion-cognition.mjs';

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

const key = file => {
  const value = path.normalize(file).replaceAll('\\', '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
};
const account = value => String(value ?? '').trim();
const sameOwner = (d, owner) => account(d.expectedOwner) === account(owner);
export function allowedDraft(d, memory) {
  return !isTopicForbidden([d.topic, d.content, d.artifactPath].filter(Boolean).join('\n'), memory);
}
export const isImageArtifact = file => /\.(png|jpe?g|webp|gif)$/i.test(file);
export function attachmentOptions(file) {
  if (!file) return {};
  return isImageArtifact(file) ? { imagePath: file } : { artifactPath: file };
}

// An explicit upload may reuse a file without adopting its former project.
// The review can change while the draft waits, even if its bytes do not.
export function reviewAllowsAttachment(creativeReview, { projectId, artifactPath, fixedArtifact }, project = creativeReview?.getProject?.(projectId)) {
  const lastAtPath = p => p?.versions.findLast(v => key(v.artifactPath) === key(artifactPath));
  const own = lastAtPath(project);
  if (own) return Boolean(own.verified);
  return !fixedArtifact || !creativeReview?.listProjects?.().some(p => lastAtPath(p)?.verified === false);
}

export function selectArtifact({ files, projectId, creativeReview, verify, preferred, bestVersion, fixedArtifact = false }) {
  if (!verify) return null;
  const candidates = [...new Set([preferred, ...files.slice().reverse()].filter(Boolean))];
  const project = creativeReview?.getProject?.(projectId) || (fixedArtifact ? null : creativeReview?.listProjects?.()
    .find(p => p.versions.some(v => candidates.some(f => key(f) === key(v.artifactPath)))));
  const versions = project?.versions.filter(v => v.verified) || [];
  const best = creativeReview?.getBestArtifact?.(project?.projectId || projectId)
    ?? versions.find(v => v.version === project?.bestVersion);
  const order = fixedArtifact ? [preferred] : [best?.artifactPath, preferred, ...candidates.filter(isImageArtifact), ...candidates].filter(Boolean);
  for (const file of new Set(order)) {
    if (!reviewAllowsAttachment(creativeReview, { projectId, artifactPath: file, fixedArtifact }, project)) continue;
    const check = verify(file, { fingerprint: fixedArtifact || isImageArtifact(file) });
    if (!check?.ok || (fixedArtifact && !check.digest)) continue;
    const version = !fixedArtifact && file === best?.artifactPath ? best : versions.findLast(v => key(v.artifactPath) === key(file));
    return { artifactPath: file, projectId: project?.projectId || projectId, ...(fixedArtifact && { fixedArtifact: true }),
      ...(check.digest && { artifactDigest: check.digest }),
      bestVersion: version?.version || bestVersion || 'v1', artifactSize: check.size, artifactUpdatedAt: check.updatedAt };
  }
  return null;
}

export function createOutboxDrafts({ dataDir, clock = Date.now, getConfig, isCancelled,
  isQuietHours = ms => {
    const localHour = (new Date(ms).getUTCHours() + 8) % 24;
    return localHour >= 1 && localHour < 7;
  },
  canPushOwner = () => true, onArtifactDelivered }) {
  const file = path.join(dataDir, 'outbox-drafts.json');
  const write = rows => atomicWriteFile(file, JSON.stringify(rows));
  // Resolve the audience before limiting or ranking the candidates. A blank
  // recipient stays local even after the first owner is configured.
  function audience(owner) {
    const cfg = getConfig?.();
    const current = cfg?.qq?.ownerQQ;
    const recipient = owner ?? current;
    const consistent = !cfg || account(recipient) === account(current);
    return d => consistent && sameOwner(d, recipient) && allowedDraft(d, cfg?.memory)
      && !(d.taskId && isCancelled?.(d.taskId));
  }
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
    expectedOwner = getConfig?.()?.qq?.ownerQQ, taskId, artifactSize, artifactUpdatedAt, fixedArtifact = false, artifactDigest,
    ttlHours = 36, relevance = 0.65, sourceEvent = null }) {
    const now = +clock();
    topic = String(topic || '').trim();
    content = String(content || '').trim();
    if (!topic || !content) throw new Error('草稿需有主题和内容');
    const rows = pruneExpired(now);
    const sameOrigin = d => sameOwner(d, expectedOwner) && (d.taskId || null) === (taskId || null)
      && (d.projectId || null) === (projectId || null);
    let replaced;
    if (artifactPath) {
      const sameFile = rows.filter(d => d.artifactPath && d.deliveryState !== 'expired'
        && sameOrigin(d) && Boolean(d.fixedArtifact) === fixedArtifact && d.artifactDigest === artifactDigest
        && (key(d.artifactPath) === key(artifactPath) || (!fixedArtifact && projectId && bestVersion && d.projectId === projectId && d.bestVersion === bestVersion))
        && (!artifactUpdatedAt || !d.artifactUpdatedAt || artifactUpdatedAt === d.artifactUpdatedAt));
      replaced = sameFile.find(d => ['pending', 'mentioned'].includes(d.deliveryState));
      const existing = sameFile.find(d => d.content === content);
      if (existing) {
        if (replaced && replaced !== existing) write(rows.filter(d => d !== replaced));
        return existing;
      }
    }
    const sameTopic = rows.filter(d => !artifactPath && !d.artifactPath && now - Date.parse(d.createdAt) < 24 * hour
      && sameOrigin(d) && normalized(d.topic) === normalized(topic) && d.relatedProjectId === relatedProjectId);
    const shared = sameTopic.find(d => ['sent', 'mentioned'].includes(d.status)
      && normalized(d.content) === normalized(content));
    if (shared) return shared;
    const old = sameTopic.find(d => d.status === 'pending');
    const draft = { id: old?.id || randomUUID(), topic, reasonToShare, content, relatedProjectId,
      artifactPath, projectId, bestVersion, ownerFeedback, deliveredChannels: [], deliveryState: 'pending',
      expectedOwner, taskId, artifactSize, artifactUpdatedAt, artifactDigest, ...(fixedArtifact && { fixedArtifact: true }),
      relevance: Math.max(0, Math.min(1, Number(relevance) || 0)),
      createdAt: old?.createdAt || new Date(now).toISOString(),
      expiresAt: new Date(now + ttlHours * hour).toISOString(), status: 'pending', sourceEvent };
    // Give a revised caption its own receipt ID and retire the unsent copy.
    write([draft, ...rows.filter(d => d !== old && d !== replaced)].slice(0, 15));
    return draft;
  }
  function mark(id, status, shown) {
    const rows = pruneExpired();
    const draft = rows.find(d => d.id === id && d.status === 'pending');
    if (!draft) return false;
    // A pending text can be edited in place while QQ or desktop generates
    // a reply. Acknowledgements belong to the actual version in the prompt.
    if (shown && (draft.topic !== shown.topic || draft.content !== shown.content)) return false;
    draft.status = draft.artifactPath ? 'mentioned' : status;
    draft.deliveryState = 'mentioned';
    write(rows);
    return true;
  }
  function deliveryAfterSuccess(taskId, owner, rows = pruneExpired()) {
    return taskId && rows.some(d => d.taskId === taskId && sameOwner(d, owner) && d.artifactPath &&
      ['pending', 'mentioned'].includes(d.deliveryState)) ? 'pending' : 'delivered';
  }
  function markArtifactDelivered(id, channel) {
    const rows = pruneExpired();
    const d = rows.find(d => d.id === id && d.artifactPath && d.deliveryState !== 'expired');
    if (!d || !channel || d.deliveredChannels.includes(channel)) return false;
    d.deliveredChannels.push(channel);
    delete d.nextRetryAt;
    delete d.retryCount;
    d.deliveryState = 'artifact_delivered';
    d.status = 'sent';
    write(rows);
    onArtifactDelivered?.(d, deliveryAfterSuccess(d.taskId, d.expectedOwner, rows));
    return true;
  }
  function recordUploadFailure(id, receipt, { retry = false } = {}) {
    const rows = pruneExpired();
    const d = rows.find(row => row.id === id && row.artifactPath && ['pending', 'mentioned'].includes(row.deliveryState));
    if (!d) return false;
    if (receipt?.deliveredText?.trim()) {
      d.status = d.deliveryState = 'mentioned';
      if (receipt.captionComplete === true) d.qqCaptionDelivered = true;
    }
    if (retry) {
      // A broken upload must not take every subsequent wake. This cooldown
      // belongs to this request only, and never extends the draft's lifetime.
      d.retryCount = Math.min(4, (d.retryCount || 0) + 1);
      d.nextRetryAt = new Date(+clock() + Math.min(6, 2 ** (d.retryCount - 1)) * hour).toISOString();
    }
    write(rows);
    return true;
  }
  function acknowledgeImage(file, root, channel, { bytes, owner, draftId } = {}) {
    if (!file || !bytes?.length || (channel === 'qq' && !account(owner))) return false;
    // Hash the bytes in the response, never the possibly replaced file on disk.
    const digest = createHash('sha256').update(bytes).digest('hex');
    const matches = pruneExpired().filter(d => d.artifactPath && (!draftId || draftId === d.id)
      && sameOwner(d, owner) && d.artifactDigest === digest && key(path.resolve(root, d.artifactPath)) === key(file)
      && d.deliveryState !== 'expired');
    // An unlabelled repeat of a receipt for B must not consume A, even
    // when A has become the last open request for those exact same bytes.
    return matches.length === 1 && ['pending', 'mentioned'].includes(matches[0].deliveryState)
      && markArtifactDelivered(matches[0].id, channel);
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
  function matchForConversation(userText, nowMs = +clock(), owner) {
    const catchUp = /(?:昨晚|昨天|昨夜|今天|今早|刚才|最近).{0,10}(?:干嘛|干啥|做啥|干了?什么|做了?什么|忙啥|忙什么|做了?些?啥|在忙)/.test(userText);
    const rows = pending(nowMs).filter(audience(owner));
    const direct = rows.filter(d => relevant(userText, d));
    if (!catchUp) return direct.slice(0, 2);
    const byRecency = rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return [...new Set([...direct, ...byRecency])].slice(0, 2);
  }
  function pickReadyForProactive(nowMs = +clock(), { verifyArtifact, owner, creativeReview } = {}) {
    const check = fn => typeof fn === 'function' ? fn(nowMs) : fn;
    if (check(isQuietHours) || !check(canPushOwner)) return null;
    const rows = pruneExpired(nowMs);
    const visible = audience(owner);
    const candidates = rows.filter(visible).sort((a, b) => b.relevance - a.relevance);
    for (const d of candidates) {
      if (!d.artifactPath || !['pending', 'mentioned'].includes(d.deliveryState) ||
          d.relevance < 0.5 || Date.parse(d.createdAt) > nowMs || Date.parse(d.nextRetryAt) > nowMs) continue;
      try {
        const best = !d.fixedArtifact && d.projectId && creativeReview?.getBestArtifact?.(d.projectId);
        if (best && key(best.artifactPath) !== key(d.artifactPath)) {
          if (!visible({ ...d, artifactPath: best.artifactPath })) continue;
          if (!reviewAllowsAttachment(creativeReview, { ...d, artifactPath: best.artifactPath })) continue;
          const check = verifyArtifact?.(best.artifactPath, { fingerprint: isImageArtifact(best.artifactPath) });
          if (!check?.ok) continue;
          const duplicate = candidates.find(other => other !== d && other.projectId === d.projectId && other.taskId === d.taskId &&
            other.expectedOwner === d.expectedOwner && other.deliveryState !== 'expired' &&
            other.artifactPath && key(other.artifactPath) === key(best.artifactPath));
          if (duplicate) continue;
          Object.assign(d, { artifactPath: best.artifactPath, bestVersion: best.version,
            artifactSize: check.size, artifactUpdatedAt: check.updatedAt, artifactDigest: check.digest });
          write(rows);
          return d;
        }
        if (!reviewAllowsAttachment(creativeReview, d)) continue;
        const result = verifyArtifact?.(d.artifactPath, { fingerprint: Boolean(d.artifactDigest) });
        if ((d.fixedArtifact || d.artifactDigest) && (!d.artifactDigest || result?.digest !== d.artifactDigest)) continue;
        if (result === true || (result?.ok && (!d.artifactSize || result.size === d.artifactSize)
          && (!d.artifactUpdatedAt || result.updatedAt === d.artifactUpdatedAt))) return d;
      } catch { /* Try the next draft if the file became inaccessible. */ }
    }
    return candidates.find(d => !d.artifactPath && d.status === 'pending' && Date.parse(d.createdAt) <= nowMs && d.relevance >= 0.5) || null;
  }
  function acknowledgeText(content, { owner, taskId, goalId, proposed } = {}) {
    const candidates = pending(+clock()).filter(audience(owner)).filter(d => !d.artifactPath);
    const matches = candidates.filter(d => d.content === content && (d.taskId || null) === (taskId || null)
      && (d.relatedProjectId || null) === (goalId || null));
    if (matches.length === 1) return mark(matches[0].id, 'sent');
    if (goalId || !proposed) return false;
    const candidate = candidates.find(d => d.id === proposed.id && d.content === proposed.content);
    return Boolean(candidate && draftAppearsIn(content, candidate) && mark(candidate.id, 'sent'));
  }
  function conversationHint(text, context) {
    const keys = context?.viewer?.privateKeys;
    const owner = keys && (keys.find(k => /^private:\d+$/.test(k))?.slice(8) || '');
    const matches = matchForConversation(text, +clock(), owner).filter(d =>
      reconsiderContextBlocks({ draft: d.topic + ' ' + d.content }, context).draft);
    const hint = matches.map(d => '【可顺口聊起，不必提及，只作参考】' +
      (d.topic + '：' + d.content).replace(/\s+/g, ' ').slice(0, 180)).join('\n');
    return { hint, acknowledge(reply) {
      const used = matches.filter(d => draftAppearsIn(reply, d));
      if (used.length === 1) mark(used[0].id, 'mentioned', used[0]);
    } };
  }
  return { saveDraft, markArtifactDelivered, recordUploadFailure, deliveryAfterSuccess, acknowledgeImage, acknowledgeText, recordOwnerFeedback,
    isQuiet: () => typeof isQuietHours === 'function' ? isQuietHours(+clock()) : isQuietHours,
    pruneExpired, matchForConversation, pickReadyForProactive, conversationHint,
    markMentioned: id => mark(id, 'mentioned'), markSent: id => mark(id, 'sent'),
    listDrafts: ({ includeExpired = false } = {}) => pruneExpired().filter(d => includeExpired || d.status !== 'expired') };
}
