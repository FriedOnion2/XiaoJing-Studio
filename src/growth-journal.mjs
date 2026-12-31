import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';

function field(value, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('手记字段不能为空或超过 ' + max + ' 字');
  return value.trim();
}

function currentNote(entry) {
  return entry.events.findLast(e => e.kind === 'reflect' || e.kind === 'withdraw');
}

// Keep the audit trail immutable. Only the latest finding for each attempt
// contributes to a version's totals, even when the finding is still uncertain.
function attempts(entry, note) {
  const findings = new Map();
  for (const e of entry.events) {
    if (e.basis !== note?.id) continue;
    if (e.kind === 'apply') findings.set(e.id, e);
    if (e.kind === 'recheck' && findings.has(e.attempt)) {
      findings.delete(e.attempt);
      findings.set(e.attempt, e);
    }
  }
  const applied = [...findings.values()];
  const checked = applied.filter(e => e.evidence && ['worked', 'failed'].includes(e.verdict));
  const worked = checked.filter(e => e.verdict === 'worked').length;
  return { applied, checked, worked };
}

function lookback(entries) {
  return entries.slice().sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 5).map(entry => {
    const notes = entry.events.filter(e => e.kind === 'reflect');
    const note = currentNote(entry);
    const { applied, checked, worked } = attempts(entry, note);
    return { question: entry.question, updated: entry.updated, judgment: note?.judgment || '',
      state: note?.kind || 'open', revisions: Math.max(0, notes.length - 1),
      uses: applied.length, worked, failed: checked.length - worked, lastChecked: checked.at(-1)?.date || '',
      rechecks: entry.events.filter(e => e.kind === 'recheck' && e.basis === note?.id).length };
  });
}

function findExperience(entries, query) {
  const q = field(query, 3200).normalize('NFKC').toLowerCase();
  const matches = phrase => phrase && q.includes(phrase.normalize('NFKC').toLowerCase());
  const items = [];
  for (const entry of entries) {
    const note = currentNote(entry);
    if (note?.kind !== 'reflect' || !note.scene || note.scene.length < 2
        || !matches(note.scene) || matches(note.except)) continue;
    const { applied, checked, worked } = attempts(entry, note);
    items.push({ id: entry.id, basis: note.id, scene: note.scene, except: note.except,
      judgment: note.judgment, counterexample: note.counterexample, uncertainty: note.uncertainty,
      source: note.source, uses: applied.length, worked, failed: checked.length - worked,
      lastChecked: checked.at(-1)?.date || '', lastEvidence: checked.at(-1)?.evidence || '',
      lastVerdict: checked.at(-1)?.verdict || '', updated: entry.updated,
      checkedAttempt: checked.at(-1)?.attempt || checked.at(-1)?.id || '',
      lastAttempt: applied.at(-1)?.attempt || applied.at(-1)?.id || '',
      attemptVerdict: applied.at(-1)?.verdict || '' });
  }
  items.sort((a, b) => b.scene.length - a.scene.length || b.updated.localeCompare(a.updated));
  return { total: items.length, items: items.slice(0, 3) };
}

export function createGrowthJournal(dataDir) {
  const file = path.join(dataDir, 'growth-journal.json');
  return function journal(a) {
    const entries = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(entries)) throw Error('手记格式异常，已停止写入');
    const now = new Date().toISOString();
    if (a.action === 'lookback') return lookback(entries);
    if (a.action === 'recall') return findExperience(entries, a.query);
    if (a.action === 'review') {
      const query = a.query ? field(a.query).toLowerCase() : '';
      const items = entries.filter(e => (!a.id || e.id === a.id) &&
        (!a.openOnly || !e.events.some(v => v.kind === 'reflect')) &&
        (!query || [e.question, ...e.events.flatMap(v => Object.values(v))].some(s => s.toLowerCase().includes(query))));
      items.sort((a,b) => b.updated.localeCompare(a.updated));
      return { total: items.length, items: items.slice(0, a.id ? 1 : 5).map(e => {
        const { events, ...meta } = e;
        const offset = Number.isSafeInteger(a.offset) && a.offset > 0 ? a.offset : 0;
        const end = Math.max(0, events.length - offset);
        return { ...meta, count: events.length, events: events.slice(Math.max(0, end - (a.id ? 3 : 1)), end) };
      }) };
    }
    let entry;
    const byQuestion = a.action === 'reflect' && a.id == null;
    if (a.action === 'ask' || byQuestion) {
      const question = field(a.question);
      entry = entries.find(e => e.question === question);
      if (entry && !byQuestion) return { id: entry.id, duplicate: true };
      if (!entry) {
        entry = { id: randomUUID(), question, created: now, updated: now, events: [] };
        entries.push(entry);
      }
    } else {
      entry = entries.find(e => e.id === a.id);
      if (!entry) throw Error('先用 review 查找问题编号');
    }
    if (a.action !== 'ask') {
      const latest = currentNote(entry);
      let event;
      if (a.action === 'reflect') {
        event = { kind: 'reflect', source: field(a.source, 400), counterexample: field(a.counterexample),
          judgment: field(a.judgment), uncertainty: field(a.uncertainty),
          scene: a.scene ? field(a.scene, 48) : '', except: a.except ? field(a.except, 80) : '' };
      } else if (a.action === 'withdraw') {
        if (latest?.kind !== 'reflect' || latest.id !== a.basis) throw Error('只能撤回当前反思');
        event = { kind: 'withdraw', basis: latest.id, reason: field(a.reason) };
      } else if (a.action === 'apply' || a.action === 'recheck') {
        if (latest?.kind !== 'reflect' || latest.id !== a.basis) throw Error('请核对当前有效的反思编号，旧判断不能追加尝试');
        const recheck = a.action === 'recheck';
        if (recheck && !entry.events.some(e => e.kind === 'apply' && e.id === a.attempt && e.basis === latest.id))
          throw Error('复核需要本次判断下的尝试编号');
        const verdict = recheck ? a.verdict : a.verdict ?? 'uncertain';
        if (!['worked', 'failed', 'uncertain'].includes(verdict)) throw Error('未知验证结果');
        event = { kind: a.action, basis: latest.id,
          ...(recheck ? { attempt: a.attempt } : { situation: field(a.situation), difference: field(a.difference) }),
          outcome: field(a.outcome), verdict, evidence: !recheck && verdict === 'uncertain' && !a.evidence ? '' : field(a.evidence) };
      } else throw Error('未知手记操作');
      const same = old => Object.keys(event).every(k => old[k] === event[k]);
      const prev = a.action === 'apply' ? entry.events.findLast(same)
        : a.action === 'recheck' ? entry.events.findLast(e => e.kind === 'recheck' && e.attempt === a.attempt) : latest;
      if (prev && same(prev)) return { id: entry.id, eventId: prev.id, duplicate: true };
      if (byQuestion && latest) throw Error('该问题已有判断，请先 review 并用 id 明确修订');
      entry.events.push({ ...event, date: now, id: randomUUID() });
      entry.updated = now;
    }
    atomicWriteFile(file, JSON.stringify(entries));
    return { id: entry.id, eventId: entry.events.at(-1)?.id, count: entry.events.length };
  };
}
