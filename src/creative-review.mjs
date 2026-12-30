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
  function recordReview({ projectId, version, visualCritique, score, strengths, flaws, nextFix }) {
    const { p, entry } = lookup(projectId, version);
    if (!Number.isFinite(score) || score < 0 || score > 10 || !clean(visualCritique)) throw Error('需要具体评语和 0–10 分评分');
    Object.assign(entry, { visualCritique: clean(visualCritique), score, strengths: notes(strengths),
      flaws: notes(flaws), nextFix: clean(nextFix) });
    if (!p.manualBest) {
      const best = p.versions.filter(v => v.score !== null).reduce((a, b) => b.score > a.score ? b : a);
      p.bestVersion = best.version;
      p.bestReason = best === entry ? version + ' 自评最高（' + score + ' 分）' :
        version + '（' + score + ' 分）未超过 ' + best.version + '（' + best.score + ' 分），保留 ' + best.version;
    }
    return commit(p);
  }
  function selectBestVersion({ projectId, version, reason }) {
    const { p } = lookup(projectId, version);
    p.bestVersion = version;
    p.bestReason = clean(reason) || '手动选定';
    p.manualBest = true;
    return commit(p);
  }
  return { recordVersion, recordReview, selectBestVersion, canIterateMore, listProjects, getProject };
}
