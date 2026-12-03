/**
 * 自我迭代持久化与事务落盘层（提案、自学习笔记、快照与一键回滚）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { assertAllowedCodeTarget, buildSimpleDiff, scanCodeSafety, verifyCodeProposalInSandbox } from './evolution-guard.mjs';

export function createEvolutionStore({ appRoot, dataDir, configStore, personaEngine, traceHub = null }) {
  const evoDir = path.join(dataDir, 'evolution');
  const proposalsFile = path.join(evoDir, 'proposals.json');
  const snapshotsFile = path.join(evoDir, 'snapshots.json');
  const learningsFile = path.join(evoDir, 'learnings.md');

  function readJsonArray(file) {
    try {
      if (!fs.existsSync(file)) return [];
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  function writeJsonArray(file, list) {
    fs.mkdirSync(evoDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify(list, null, 2), { mode: 0o644 });
  }

  function appendLearnings(entries = []) {
    const clean = (entries || []).map((s) => String(s || '').trim()).filter(Boolean);
    if (!clean.length) return { added: 0, file: learningsFile };
    fs.mkdirSync(evoDir, { recursive: true });
    const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16);
    const block = `\n## ${stamp} 自我复盘沉淀\n${clean.map((x) => `- ${x}`).join('\n')}\n`;
    fs.appendFileSync(learningsFile, block, 'utf8');
    return { added: clean.length, file: learningsFile };
  }

  function readRecentLearnings(maxChars = 1200) {
    try {
      if (!fs.existsSync(learningsFile)) return '';
      const raw = fs.readFileSync(learningsFile, 'utf8').trim();
      return raw.length > maxChars ? raw.slice(-maxChars) : raw;
    } catch {
      return '';
    }
  }

  function addProposal(proposal) {
    const list = readJsonArray(proposalsFile);
    const now = new Date().toISOString();
    const item = {
      id: `evo-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      status: 'pending',
      ...proposal,
    };
    list.unshift(item);
    writeJsonArray(proposalsFile, list.slice(0, 80));
    return item;
  }

  function listProposals() {
    return readJsonArray(proposalsFile);
  }

  function listSnapshots() {
    return readJsonArray(snapshotsFile);
  }

  function updateProposal(id, patch) {
    const list = readJsonArray(proposalsFile);
    const idx = list.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error(`未找到迭代提案：${id}`);
    list[idx] = { ...list[idx], ...patch, updatedAt: new Date().toISOString() };
    writeJsonArray(proposalsFile, list);
    return list[idx];
  }

  function saveSnapshot({ proposalId, kind, title, files }) {
    const snapId = `snap-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const snapDir = path.join(evoDir, 'snapshots', snapId);
    fs.mkdirSync(snapDir, { recursive: true });
    const manifest = [];
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      const backupName = `${i}-${path.basename(f.absPath)}.bak`;
      fs.writeFileSync(path.join(snapDir, backupName), f.beforeContent, 'utf8');
      manifest.push({ relPath: f.relPath, absPath: f.absPath, backupName });
    }
    const snaps = readJsonArray(snapshotsFile);
    const entry = { id: snapId, proposalId, kind, title, createdAt: new Date().toISOString(), files: manifest, rolledBackAt: '' };
    snaps.unshift(entry);
    writeJsonArray(snapshotsFile, snaps.slice(0, 30));
    return entry;
  }

  function approveProposal(id, { runSandboxTests = true } = {}) {
    const prop = listProposals().find((p) => p.id === id);
    if (!prop) throw new Error(`未找到迭代提案：${id}`);
    if (prop.status === 'applied') throw new Error('该提案已应用，无需重复操作');

    if (prop.kind === 'persona') {
      const raw = personaEngine.getIdentityRaw();
      if (!raw.exists) throw new Error('未找到 IDENTITY.md 原件');
      const target = String(prop.originalSnippet || '');
      const replacement = String(prop.proposedSnippet || '');
      if (!target || !raw.content.includes(target)) {
        throw new Error('IDENTITY.md 中未匹配到提案原片段（文件可能已被手动修改）');
      }
      const nextText = raw.content.replace(target, replacement);
      const snap = saveSnapshot({
        proposalId: id,
        kind: 'persona',
        title: prop.title || '人格成长提案',
        files: [{ relPath: 'IDENTITY.md', absPath: raw.path, beforeContent: raw.content }],
      });
      const saved = personaEngine.saveIdentityRaw(nextText);
      const updated = updateProposal(id, { status: 'applied', snapshotId: snap.id, appliedAt: new Date().toISOString() });
      traceHub?.record({ channel: 'system', stage: 'info', summary: `已批准并合入人格成长提案「${prop.title}」（可随时回滚）` });
      return { ok: true, proposal: updated, snapshot: snap, saved, needsRestart: false };
    }

    if (prop.kind === 'code') {
      const edits = Array.isArray(prop.edits) ? prop.edits : [];
      const check = verifyCodeProposalInSandbox({ appRoot, edits, runTests: runSandboxTests });
      if (!check.ok) {
        updateProposal(id, { status: 'failed_verification', verification: check });
        throw new Error(`合入前沙盒复检未通过：${check.error}`);
      }
      const stagedByFile = new Map();
      for (const e of edits) {
        const { norm, cmpKey, abs } = assertAllowedCodeTarget(appRoot, e.file);
        const key = cmpKey || norm;
        let cur = stagedByFile.get(key);
        if (!cur) {
          const orig = fs.readFileSync(abs, 'utf8');
          cur = { relPath: norm, absPath: abs, beforeContent: orig, afterContent: orig };
          stagedByFile.set(key, cur);
        }
        const target = String(e.target ?? '');
        const replacement = String(e.replacement ?? '');
        if (!target || !cur.afterContent.includes(target)) {
          throw new Error(`${norm} 原代码已变化或片段不匹配，无法安全合入`);
        }
        const safety = scanCodeSafety(replacement);
        if (!safety.ok) throw new Error(`安全复检失败：${safety.issues.join('；')}`);
        cur.afterContent = cur.afterContent.replace(target, replacement);
      }
      const staged = [...stagedByFile.values()];
      const snap = saveSnapshot({ proposalId: id, kind: 'code', title: prop.title || '代码自我升级', files: staged });
      const written = [];
      try {
        for (const s of staged) {
          atomicWriteFile(s.absPath, s.afterContent, { mode: 0o644 });
          written.push(s);
        }
      } catch (writeErr) {
        for (const w of written) {
          try { atomicWriteFile(w.absPath, w.beforeContent, { mode: 0o644 }); } catch {}
        }
        throw writeErr;
      }
      const updated = updateProposal(id, { status: 'applied', snapshotId: snap.id, verification: check, appliedAt: new Date().toISOString() });
      traceHub?.record({ channel: 'system', stage: 'info', summary: `已批准并应用代码升级包「${prop.title}」（快照 ${snap.id}，需重启本地服务生效）` });
      return { ok: true, proposal: updated, snapshot: snap, needsRestart: true };
    }

    throw new Error(`不支持的提案类型：${prop.kind}`);
  }

  function rejectProposal(id, reason = '') {
    const updated = updateProposal(id, { status: 'rejected', rejectReason: String(reason || '').trim() });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已驳回迭代提案「${updated.title || id}」` });
    return updated;
  }

  function rollbackSnapshot(snapId = '') {
    const snaps = readJsonArray(snapshotsFile);
    const target = snapId ? snaps.find((s) => s.id === snapId) : snaps.find((s) => !s.rolledBackAt);
    if (!target) throw new Error('没有可回滚的升级快照');
    const snapDir = path.join(evoDir, 'snapshots', target.id);
    for (const f of target.files || []) {
      const bakPath = path.join(snapDir, f.backupName);
      if (!fs.existsSync(bakPath)) throw new Error(`备份文件缺失：${f.backupName}`);
      const orig = fs.readFileSync(bakPath, 'utf8');
      atomicWriteFile(f.absPath, orig, { mode: 0o644 });
    }
    const now = new Date().toISOString();
    const nextSnaps = snaps.map((s) => (s.id === target.id ? { ...s, rolledBackAt: now } : s));
    writeJsonArray(snapshotsFile, nextSnaps);
    if (target.proposalId) {
      try { updateProposal(target.proposalId, { status: 'rolled_back' }); } catch {}
    }
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已回滚升级快照 ${target.id}（${target.title}）` });
    return { ok: true, snapshot: { ...target, rolledBackAt: now }, needsRestart: target.kind === 'code' };
  }

  return {
    appendLearnings,
    readRecentLearnings,
    addProposal,
    listProposals,
    listSnapshots,
    approveProposal,
    rejectProposal,
    rollbackSnapshot,
    buildPersonaDiff: (orig, next) => buildSimpleDiff(orig, next, 'IDENTITY.md').text,
  };
}
