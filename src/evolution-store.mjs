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

  const journal = path.join(evoDir, 'pending-operation.json');
  const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const original = (file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;

  function targetPath(kind, file) {
    const expected = kind === 'persona' ? configStore.load().paths.identityFile
      : assertAllowedCodeTarget(appRoot, file.relPath).abs;
    if (path.resolve(file.absPath) !== path.resolve(expected)) throw new Error('升级目标路径不匹配');
    return expected;
  }

  function recover() {
    if (!fs.existsSync(journal)) return;
    const { payload, sha256 } = JSON.parse(fs.readFileSync(journal, 'utf8'));
    if (hash(payload) !== sha256) throw new Error('未完成升级操作的现场摘要不匹配');
    const { kind, files, proposals, snapshots, newSnapshot } = JSON.parse(payload);
    const entries = files.map((file) => [targetPath(kind, file), file.content]);
    entries.push([proposalsFile, proposals], [snapshotsFile, snapshots]);
    for (const [file, content] of entries) {
      if (original(file) === content) continue;
      if (content === null) fs.unlinkSync(file);
      else atomicWriteFile(file, content, { mode: 0o644 });
    }
    if (newSnapshot && /^snap-[a-f0-9-]+$/.test(newSnapshot)) {
      fs.rmSync(path.join(evoDir, 'snapshots', newSnapshot), { recursive: true, force: true });
    }
    fs.unlinkSync(journal);
  }

  function transaction(kind, files, newSnapshot, apply) {
    const before = files.map((file) => ({
      relPath: file.relPath, absPath: file.absPath, content: original(targetPath(kind, file)),
    }));
    const proposals = original(proposalsFile);
    const snapshots = original(snapshotsFile);
    for (const value of [proposals, snapshots]) {
      if (value !== null && !Array.isArray(JSON.parse(value.replace(/^\uFEFF/, '')))) throw new Error('升级元数据格式错误');
    }
    const payload = JSON.stringify({ kind, files: before, proposals, snapshots, newSnapshot });
    atomicWriteFile(journal, JSON.stringify({ payload, sha256: hash(payload) }));
    try {
      const result = apply();
      fs.unlinkSync(journal);
      return result;
    } catch (error) {
      recover();
      throw error;
    }
  }

  recover();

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

  function computeProposalFingerprint(proposal = {}) {
    const editsNorm = Array.isArray(proposal.edits)
      ? proposal.edits.map((e) => ({ file: String(e?.file || '').trim(), target: String(e?.target || ''), replacement: String(e?.replacement || '') }))
      : [];
    const payload = JSON.stringify({
      kind: String(proposal.kind || ''),
      title: editsNorm.length ? '' : String(proposal.title || '').trim(),
      experimentId: proposal.review?.experimentId,
      edits: editsNorm,
    });
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
  }

  function addProposal(proposal) {
    recover();
    const list = readJsonArray(proposalsFile);
    const fingerprint = computeProposalFingerprint(proposal);
    const existing = list.find((p) => p?.status === 'pending' && p?.fingerprint === fingerprint);
    if (existing) {
      existing.updatedAt = new Date().toISOString();
      writeJsonArray(proposalsFile, list.slice(0, 80));
      return existing;
    }
    const now = new Date().toISOString();
    const item = {
      id: `evo-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      status: 'pending',
      fingerprint,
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

  function saveSnapshot({ proposalId, kind, title, files, snapId }) {
    const snapDir = path.join(evoDir, 'snapshots', snapId);
    fs.mkdirSync(snapDir, { recursive: true });
    const manifest = [];
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      const backupName = `${i}-${path.basename(f.absPath)}.bak`;
      fs.writeFileSync(path.join(snapDir, backupName), f.beforeContent, 'utf8');
      const sha256 = hash(f.beforeContent);
      if (hash(fs.readFileSync(path.join(snapDir, backupName), 'utf8')) !== sha256) throw new Error('备份摘要不匹配');
      const appliedSha256 = hash(fs.readFileSync(f.absPath));
      manifest.push({ relPath: f.relPath, absPath: f.absPath, backupName, sha256, appliedSha256 });
    }
    const snaps = readJsonArray(snapshotsFile);
    const entry = { id: snapId, proposalId, kind, title, createdAt: new Date().toISOString(), files: manifest, rolledBackAt: '' };
    snaps.unshift(entry);
    writeJsonArray(snapshotsFile, snaps.slice(0, 30));
    return entry;
  }

  const approving = new Set();
  async function approveProposal(id, { runSandboxTests = true, sandboxTimeoutMs = 45000, priorVerification } = {}) {
    if (approving.has(id)) throw new Error('该提案正在后台验收批准中，请勿重复并发操作');
    approving.add(id);
    try { return await approveProposalUnlocked(id, { runSandboxTests, sandboxTimeoutMs, priorVerification }); } finally { approving.delete(id); }
  }

  async function approveProposalUnlocked(id, { runSandboxTests, sandboxTimeoutMs, priorVerification }) {
    recover();
    const snapId = 'snap-' + crypto.randomUUID();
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
      const files = [{ relPath: 'IDENTITY.md', absPath: raw.path, beforeContent: fs.readFileSync(raw.path, 'utf8') }];
      return transaction('persona', files, snapId, () => {
        const saved = personaEngine.saveIdentityRaw(nextText);
        const snap = saveSnapshot({
          snapId,
          proposalId: id,
          kind: 'persona',
          title: prop.title || '人格成长提案',
          files,
        });
        const updated = updateProposal(id, { status: 'applied', snapshotId: snap.id, appliedAt: new Date().toISOString() });
        traceHub?.record({ channel: 'system', stage: 'info', summary: `已批准并合入人格成长提案「${prop.title}」（可随时回滚）` });
        return { ok: true, proposal: updated, snapshot: snap, saved, needsRestart: false };
      });
    }

    if (prop.kind === 'code') {
      const edits = Array.isArray(prop.edits) ? prop.edits : [];
      const baseline = new Map();
      for (const e of edits) { const { cmpKey, abs } = assertAllowedCodeTarget(appRoot, e.file); if (!baseline.has(cmpKey)) baseline.set(cmpKey, fs.readFileSync(abs, 'utf8')); }
      const check = await verifyCodeProposalInSandbox({ appRoot, edits, runTests: runSandboxTests, timeoutMs: sandboxTimeoutMs });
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
      for (const item of staged) if (baseline.get(assertAllowedCodeTarget(appRoot, item.relPath).cmpKey) !== item.beforeContent) throw new Error(`${item.relPath} 在沙盒验收期间被外部修改，请重新生成提案`);
      let verification = check;
      const previousCheck = priorVerification ?? prop.verification;
      if (!check.testsExecuted && previousCheck?.testsExecuted === true && previousCheck.testsOk === true) {
        let unchanged = true;
        for (const [key, content] of baseline) {
          if (previousCheck.inputSha256?.[key] === hash(content)) continue;
          if (priorVerification) throw new Error(`${key} 自愈全测后已发生变化，请重新验收提案`);
          unchanged = false;
          break;
        }
        if (unchanged) verification = previousCheck;
      }
      const latest = listProposals().find((p) => p.id === id);
      if (!latest || latest.status !== 'pending') throw new Error('提案状态已变更，不能重复批准合入');
      return transaction('code', staged, snapId, () => {
        for (const s of staged) atomicWriteFile(s.absPath, s.afterContent, { mode: 0o644 });
        const snap = saveSnapshot({ snapId, proposalId: id, kind: 'code', title: prop.title || '代码自我升级', files: staged });
        const updated = updateProposal(id, { status: 'applied', snapshotId: snap.id, verification, appliedAt: new Date().toISOString() });
        traceHub?.record({ channel: 'system', stage: 'info', summary: `已批准并应用代码升级包「${prop.title}」（快照 ${snap.id}，需重启本地服务生效）` });
        return { ok: true, proposal: updated, snapshot: snap, needsRestart: true };
      });
    }

    throw new Error(`不支持的提案类型：${prop.kind}`);
  }

  function rejectProposal(id, reason = '') {
    recover();
    const updated = updateProposal(id, { status: 'rejected', rejectReason: String(reason || '').trim() });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `已驳回迭代提案「${updated.title || id}」` });
    return updated;
  }

  function rollbackSnapshot(snapId = '', { force = false } = {}) {
    recover();
    const snaps = readJsonArray(snapshotsFile);
    const target = snapId ? snaps.find((s) => s.id === snapId) : snaps.find((s) => !s.rolledBackAt);
    if (!target) throw new Error('没有可回滚的升级快照');
    const snapDir = path.join(evoDir, 'snapshots', target.id);
    const files = target.files.map((f) => {
      const file = targetPath(target.kind, f);
      if (force !== true && f.appliedSha256 && (!fs.existsSync(file) || hash(fs.readFileSync(file)) !== f.appliedSha256)) {
        throw new Error(`${f.relPath} 与快照合入后的版本不一致（文件已修改或缺失），已阻止回滚。确认覆盖后可传 force: true 强制回滚`);
      }
      if (path.basename(f.backupName) !== f.backupName) throw new Error('备份路径错误');
      const bakPath = path.join(snapDir, f.backupName);
      if (!fs.existsSync(bakPath)) throw new Error(`备份文件缺失：${f.backupName}`);
      const orig = fs.readFileSync(bakPath, 'utf8');
      if (f.sha256 && hash(orig) !== f.sha256) throw new Error('备份摘要不匹配');
      return { ...f, orig };
    });
    return transaction(target.kind, files, null, () => {
      for (const f of files) atomicWriteFile(f.absPath, f.orig, { mode: 0o644 });
      const now = new Date().toISOString();
      const nextSnaps = snaps.map((s) => (s.id === target.id ? { ...s, rolledBackAt: now } : s));
      writeJsonArray(snapshotsFile, nextSnaps);
      if (listProposals().some((p) => p.id === target.proposalId)) {
        updateProposal(target.proposalId, { status: 'rolled_back' });
      }
      traceHub?.record({ channel: 'system', stage: 'info', meta: { rolledBackSnapshot: target.id },
        summary: `已回滚升级快照 ${target.id}（${target.title}）` });
      return { ok: true, snapshot: { ...target, rolledBackAt: now }, needsRestart: target.kind === 'code' };
    });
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
