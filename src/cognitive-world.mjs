import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';

const kinds = ['episodic', 'verified_fact', 'self_belief', 'procedural_skill', 'hypothesis'];
const clean = value => typeof value === 'string' ? value.trim() : '';

export function createCognitiveWorld({ dataDir }) {
  const file = path.join(dataDir, 'cognitive-world.json');
  let nodes = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).nodes : [];

  function commit(next, result) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify({ nodes: next }));
    nodes = next;
    return structuredClone(result);
  }

  function merge(rows, { kind, subject, statement, speaker = '小鲸', evidenceType = 'observation',
    evidenceRef, confidence = 0.7, nowMs = Date.now(), boundary = '' }, fresh = false) {
    subject = clean(subject);
    statement = clean(statement);
    evidenceRef = clean(evidenceRef);
    if (!kinds.includes(kind) || !subject || !statement || !evidenceRef ||
        !Number.isFinite(nowMs) || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)
      throw Error('认知节点需要有效类型、主题、陈述、证据锚点、时间与置信度');
    let node = !fresh && rows.find(n => n.kind === kind && n.subject === subject &&
      n.statement === statement && ['confirmed', 'tentative'].includes(n.status));
    if (!node) {
      node = { id: randomUUID(), kind, subject, statement, speaker, evidenceType, boundary,
        createdAt: nowMs, updatedAt: nowMs, supersededBy: null, evidence: [] };
      rows.push(node);
    }
    if (node.evidence.some(e => e.evidenceRef === evidenceRef)) {
      if (evidenceType === 'enabled_skill' && node.boundary !== boundary) {
        node.boundary = boundary;
        node.updatedAt = nowMs;
      }
      return node;
    }
    node.evidence.push({ evidenceRef, speaker, evidenceType, confidence, at: nowMs });
    node.updatedAt = Math.max(node.updatedAt, nowMs);
    node.evidenceCount = node.evidence.length;
    const weights = new Map();
    for (const e of node.evidence) {
      if (e.confidence > 0) weights.set(e.at, Math.max(weights.get(e.at) || 0, e.confidence));
    }
    node.independentCount = weights.size;
    node.confidence = 1 - [...weights.values()].reduce((p, weight) => p * (1 - weight), 1);
    node.status = kind === 'hypothesis' || weights.size < (kind === 'self_belief' ? 2 : 1)
      ? 'tentative' : 'confirmed';
    return node;
  }

  function recordNode(input) {
    const rows = structuredClone(nodes);
    return commit(rows, merge(rows, input));
  }

  function replace(id, kind, { statement, reason, refuted = false, ...input }) {
    const rows = structuredClone(nodes);
    const old = rows.find(n => n.id === id && n.kind === kind && !n.supersededBy && n.status !== 'archived');
    if (!old) throw Error('找不到可更新的认知节点');
    if (old.evidence.some(e => e.evidenceRef === clean(input.evidenceRef))) throw Error('需要新的证据锚点');
    const next = merge(rows, { speaker: old.speaker, evidenceType: 'correction', ...input,
      kind: refuted ? 'episodic' : 'verified_fact', subject: old.subject,
      statement: statement || (kind === 'hypothesis' ? old.statement : '') }, true);
    if (next.status !== 'confirmed') throw Error('需要有效的后续证据');
    next.supersedes = id;
    Object.assign(old, { supersededBy: next.id, reason: clean(reason), updatedAt: next.updatedAt,
      status: refuted ? 'archived' : 'superseded' });
    return commit(rows, next);
  }

  function queryWorld({ kind, query = '', onlyConfirmed = false, limit = 30 } = {}) {
    const term = clean(query).toLowerCase();
    return structuredClone(nodes.filter(n => (!kind || n.kind === kind) &&
      (!onlyConfirmed || n.status === 'confirmed') &&
      (n.subject + ' ' + n.statement).toLowerCase().includes(term))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, limit)));
  }

  function getSelfPortrait() {
    const confirmed = kind => queryWorld({ kind, onlyConfirmed: true, limit: Infinity });
    return { beliefs: confirmed('self_belief'), skills: confirmed('procedural_skill') };
  }

  function stats() {
    return Object.fromEntries(kinds.map(kind => [kind, nodes.filter(n => n.kind === kind).length]));
  }

  function syncFromEvidence({ creativeReview, taskLedger, selfSkills }) {
    const rows = structuredClone(nodes);
    const add = (kind, subject, statement, evidenceType, evidenceRef, at, boundary) =>
      merge(rows, { kind, subject, statement, evidenceType, evidenceRef, nowMs: Date.parse(at), boundary });
    for (const p of creativeReview?.listProjects() || []) {
      const v = p.versions.find(v => v.verified === true);
      if (!v) continue;
      add('episodic', p.projectId, '完成作品《' + p.title + '》', 'artifact',
        'project:' + p.projectId + ':' + v.version, v.createdAt);
      // One vote per project, regardless of revision count.
      add('self_belief', '创作倾向', '我常创作 ' + p.kind + ' 类作品', 'artifact',
        'project:' + p.projectId, v.createdAt);
    }
    for (const t of taskLedger?.listTasks() || []) {
      if (t.status !== 'completed' || t.artifactChecks?.some(a => !a.ok)) continue;
      add('episodic', t.id, '完成任务 ' + (t.title || t.goal || t.id), 'task', 'task:' + t.id, t.updatedAt);
    }
    if (selfSkills) {
      const active = new Set();
      for (const s of selfSkills.listSkills()) {
        if (s.status !== 'enabled') continue;
        const skill = add('procedural_skill', s.name, s.instructions || s.description || s.name,
          'enabled_skill', 'skill:' + s.id, s.updatedAt, s.triggerKeywords?.join('、') || s.inputDescription || '');
        active.add(skill.id);
      }
      for (const n of rows) {
        if (n.kind === 'procedural_skill' && n.evidenceType === 'enabled_skill' && !active.has(n.id))
          n.status = 'archived';
      }
    }
    if (JSON.stringify(rows) !== JSON.stringify(nodes)) commit(rows);
    return stats();
  }

  return { recordNode, queryWorld, getSelfPortrait, stats, syncFromEvidence,
    supersedeFact: (id, input) => replace(id, 'verified_fact', input),
    resolveHypothesis: (id, input) => replace(id, 'hypothesis', input) };
}
