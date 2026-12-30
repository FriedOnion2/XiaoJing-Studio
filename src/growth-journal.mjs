import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';

function field(value, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('手记字段不能为空或超过 ' + max + ' 字');
  return value.trim();
}

export function createGrowthJournal(dataDir) {
  const file = path.join(dataDir, 'growth-journal.json');
  return function journal(a) {
    const entries = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(entries)) throw Error('手记格式异常，已停止写入');
    const now = new Date().toISOString();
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
    if (a.action === 'ask') {
      const question = field(a.question);
      entry = entries.find(e => e.question === question);
      if (entry) return { id: entry.id, duplicate: true };
      entry = { id: randomUUID(), question, created: now, updated: now, events: [] };
      entries.push(entry);
    } else {
      entry = entries.find(e => e.id === a.id);
      if (!entry) throw Error('先用 review 查找问题编号');
      let event;
      if (a.action === 'reflect') {
        event = { kind: 'reflect', source: field(a.source, 400), counterexample: field(a.counterexample),
          judgment: field(a.judgment), uncertainty: field(a.uncertainty) };
      } else if (a.action === 'apply') {
        const basis = entry.events.find(v => v.id === a.basis && v.kind === 'reflect');
        if (!basis) throw Error('请选择同一问题下的反思编号');
        event = { kind: 'apply', basis: basis.id, situation: field(a.situation), difference: field(a.difference), outcome: field(a.outcome) };
      } else throw Error('未知手记操作');
      const prev = entry.events.at(-1);
      if (prev && Object.keys(event).every(k => prev[k] === event[k])) return { id: entry.id, eventId: prev.id, duplicate: true };
      entry.events.push({ ...event, date: now, id: randomUUID() });
      entry.updated = now;
    }
    atomicWriteFile(file, JSON.stringify(entries));
    return { id: entry.id, eventId: entry.events.at(-1)?.id, count: entry.events.length };
  };
}
