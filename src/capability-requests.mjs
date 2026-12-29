import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';

export function createCapabilityRequests(dataDir) {
  if (!dataDir) return null;
  const file = path.join(dataDir, 'capability-requests.json');
  function list() {
    if (!fs.existsSync(file)) return [];
    const items = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(items)) throw Error('能力申请箱格式错误');
    return items;
  }
  function save(items) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify(items, null, 2), { mode: 0o600 });
  }
  function submit({ name, reason, suggestedType = 'mcp' }, caller) {
    if (![name, reason, suggestedType].every(v => typeof v === 'string' && v.trim())) throw Error('请提供能力名称、理由与类型');
    name = name.trim().slice(0, 80);
    const items = list();
    const existing = items.find(r => r.status === 'pending' && r.name === name);
    if (existing) return existing;
    const item = { id: randomUUID(), name, reason: reason.trim().slice(0, 800),
      suggestedType: suggestedType.trim().slice(0, 48), caller, status: 'pending', createdAt: new Date().toISOString() };
    save([item, ...items]);
    return item;
  }
  function resolve({ id, status, decision = status }) {
    const items = list();
    const item = items.find(r => r.id === id);
    const next = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : decision;
    if (!item || item.status !== 'pending' || !['approved', 'rejected'].includes(next)) throw Error('申请不存在、已处理或审批结果无效');
    item.status = next;
    item.resolvedAt = new Date().toISOString();
    save(items);
    return item;
  }
  return { list, submit, resolve };
}
