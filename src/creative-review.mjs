import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.mjs';
import { verifyArtifact } from './creative-studio.mjs';

const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const kinds = new Set(['blender', 'godot', 'illustration', 'code', 'paper']);
const clean = value => typeof value === 'string' ? value.trim().slice(0, 2000) : '';
const notes = values => Array.isArray(values) ? values.slice(0, 20).map(clean).filter(Boolean) : [];

export function createCreativeReview({ dataDir, desk, clock = () => new Date(), onVerified }) {
  const file = path.join(dataDir, 'creative-reviews.json');
  let projects = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).projects : [];
  const getProject = id => structuredClone(projects.find(p => p.projectId === id) || null);
  const listProjects = () => structuredClone(projects);
  function commit(project) {
    project.updatedAt = new Date(clock()).toISOString();
    const next = [project, ...projects.filter(p => p.projectId !== project.projectId)];
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify({ projects: next }, null, 2), { mode: 0o600 });
    projects = next;
    return structuredClone(project);
  }
  function relative(value) {
    if (!clean(value) || /[:\0]|^[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(value)) throw Error('需要书桌相对路径');
    const rel = path.posix.normalize(value.replaceAll('\\', '/'));
    if (rel === '.') throw Error('需要作品路径');
    desk?.resolveSafePath(rel);
    return rel;
  }
  function canIterateMore(projectId) {
    if (!clean(projectId) || projectId !== projectId.trim() || projectId.length > 160 || /[\\/\0]|^\.\.?$/.test(projectId))
      throw Error('无效的项目 ID');
    const p = getProject(projectId);
    const today = day.format(new Date(clock()));
    const roundsUsed = p?.versions.filter(v => day.format(new Date(v.createdAt)) === today).length || 0;
    const maxRounds = p?.maxSelfReviewRounds ?? 3;
    const allowed = roundsUsed < maxRounds;
    return { allowed, roundsUsed, maxRounds, reason: allowed ? '可以继续迭代' : '今日自评轮数已达上限，停止重绘' };
  }
  function recordVersion({ projectId, title, kind, artifactPath, scriptPath = '', verified, skillIds = [] }) {
    const limit = canIterateMore(projectId);
    if (!limit.allowed) throw Error(limit.reason);
    const p = getProject(projectId) || { projectId, title: clean(title) || projectId, kind,
      maxSelfReviewRounds: limit.maxRounds, versions: [], bestVersion: null, bestReason: '' };
    if (!kinds.has(p.kind) || (kind && kind !== p.kind)) throw Error('项目类型无效或不一致');
    const rel = relative(artifactPath);
    const entry = { version: 'v' + (p.versions.length + 1), artifactPath: rel,
      ...(skillIds.length ? { skillIds: [...new Set(skillIds)] } : {}),
      scriptPath: scriptPath ? relative(scriptPath) : '',
      verified: desk ? verified !== false && verifyArtifact(desk, rel).ok : verified === true,
      visualCritique: '', score: null, strengths: [], flaws: [], nextFix: '', createdAt: new Date(clock()).toISOString() };
    p.versions.push(entry);
    commit(p);
    if (entry.verified) onVerified?.();
    return structuredClone(entry);
  }
  function lookup(projectId, version) {
    const p = getProject(projectId);
    const entry = p?.versions.find(v => v.version === version);
    if (!entry) throw Error('项目或版本不存在');
    return { p, entry };
  }
  function highestVerified(p) {
    return p.versions.reduce((best, v) => v.verified && Number.isFinite(v.score)
      && (!best || v.score > best.score) ? v : best, null);
  }
  function getBestArtifact(projectId) {
    const p = getProject(projectId);
    if (!p) return null;
    const manual = p.manualBest && p.versions.find(v => v.version === p.bestVersion && v.verified);
    const best = manual || highestVerified(p);
    if (!best) return null;
    const { version, artifactPath, score } = best;
    return { version, artifactPath, score, manualSelected: Boolean(manual) };
  }
  function buildRevisionBrief(projectId) {
    const p = getProject(projectId);
    const review = p?.versions.findLast(v => Number.isFinite(v.score));
    const choices = [p?.selfChoice && '我偏好 ' + p.selfChoice.version + '，' + p.selfChoice.reason,
      p?.ownerChoice && '主人选择 ' + p.ownerChoice.version + '，' + p.ownerChoice.reason].filter(Boolean).join('。');
    if (!review?.nextFix) return choices;
    const latest = p.versions.at(-1);
    const { roundsUsed, maxRounds } = canIterateMore(projectId);
    return [
      choices,
      '创作复评 ' + projectId + '，最新 ' + latest.version + '（' + latest.artifactPath + '），最佳 ' + (p.bestVersion || '待定'),
      review.version + ' 自评 ' + review.score + ' 分，缺点：' + (review.flaws.join('、').slice(0, 300) || '未列出'),
      '下一版 nextFix：' + review.nextFix.slice(0, 500),
      '今日剩余 ' + Math.max(0, maxRounds - roundsUsed) + ' 轮' + (roundsUsed >= maxRounds ? '，今天停止重绘' : '，请另存新版并复评'),
    ].filter(Boolean).join('。');
  }
  function recordReview({ projectId, version, visualCritique, score, strengths, flaws, nextFix }) {
    const { p, entry } = lookup(projectId, version);
    if (!Number.isFinite(score) || score < 0 || score > 10 || !clean(visualCritique)) throw Error('需要具体评语和 0–10 分评分');
    Object.assign(entry, { visualCritique: clean(visualCritique), score, strengths: notes(strengths),
      flaws: notes(flaws), nextFix: clean(nextFix) });
    if (!p.manualBest) {
      const best = highestVerified(p);
      if (!best) return commit(p);
      p.bestVersion = best.version;
      p.bestReason = !entry.verified ? version + ' 未通过验收，保留 ' + best.version :
        best === entry ? version + ' 自评最高（' + score + ' 分）' :
        version + '（' + score + ' 分）未超过 ' + best.version + '（' + best.score + ' 分），保留 ' + best.version;
    }
    return commit(p);
  }
  function choose({ projectId, version, reason }, by) {
    const { p, entry } = lookup(projectId, version);
    if (by === 'self' && !entry.verified) throw Error('先核验作品再选版本');
    if (p.manualBest && !p.ownerChoice && !p.selfChoice && !p.legacyChoice) {
      p.legacyChoice = { version: p.bestVersion, reason: p.bestReason };
    }
    const choice = { by, version, reason: clean(reason).slice(0, 240), at: new Date(clock()).toISOString() };
    p[by === 'owner' ? 'ownerChoice' : 'selfChoice'] = choice;
    p.choices = [...(p.choices || []), choice].slice(-32);
    const selected = p.ownerChoice || p.legacyChoice || p.selfChoice;
    p.bestVersion = selected.version;
    p.bestReason = selected.reason || '手动选定';
    p.manualBest = true;
    return commit(p);
  }
  const selectBestVersion = input => choose(input, 'owner');
  const selectSelfVersion = input => choose(input, 'self');
  return { buildRevisionBrief, getBestArtifact, recordVersion, recordReview, selectBestVersion, selectSelfVersion, canIterateMore, listProjects, getProject };
}
