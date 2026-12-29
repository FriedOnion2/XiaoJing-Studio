import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { checkDeskScript, executeDeskScript } from './desk-script.mjs';

const LIMIT = 512 * 1024;
const ledger = 'projects.json';
const statuses = new Set(['active', 'paused', 'completed', 'abandoned']);
const now = () => new Date().toISOString();

function checkText(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > LIMIT)
    throw Error('书桌仅支持不超过 512 KB 的文本文件');
  return content;
}

export function createXiaojingDesk({ dataDir, traceHub = null, nodeBin = process.execPath, pythonBin = 'python' }) {
  const deskRoot = path.resolve(dataDir, 'xiaojing-desk');
  fs.mkdirSync(deskRoot, { recursive: true });

  function resolveSafePath(relPath) {
    if (typeof relPath !== 'string' || /^[\\/]/.test(relPath) || /[<>:"|?*\x00-\x1f]/.test(relPath))
      throw Error('非法书桌路径');
    let current = deskRoot;
    for (const part of ['', ...relPath.split(/[\\/]/)]) {
      if (part === '.') continue;
      if (/[. ]$/.test(part) || /^(con(in\$|out\$)?|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part))
        throw Error('禁止路径穿越或设备路径');
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))))
        throw Error('禁止书桌链接或特殊文件');
    }
    const relative = path.relative(deskRoot, current);
    if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative))
      throw Error('路径超出书桌');
    return current;
  }
  resolveSafePath('');

  function artifact(rel) {
    const file = resolveSafePath(rel);
    const first = path.relative(deskRoot, file).split(path.sep)[0];
    if (!first || first.toLowerCase() === ledger || /~\d/.test(first))
      throw Error('书桌根目录与项目账本受保护');
    return file;
  }

  function listFiles(subDir = '') {
    const files = [];
    function visit(dir) {
      for (const name of fs.readdirSync(dir)) {
        if (dir === deskRoot && name.toLowerCase() === ledger) continue;
        const rel = path.relative(deskRoot, path.join(dir, name)).split(path.sep).join('/');
        const file = artifact(rel);
        const stat = fs.statSync(file);
        if (stat.isDirectory()) visit(file);
        else files.push({ path: rel, size: stat.size, updatedAt: stat.mtime.toISOString() });
      }
    }
    visit(subDir && subDir !== '.' ? artifact(subDir) : resolveSafePath(''));
    return files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function readText(file) {
    if (fs.statSync(file).size > LIMIT) throw Error('文件超过 512 KB');
    return fs.readFileSync(file, 'utf8');
  }
  function readFile(rel, { maxChars = 16000 } = {}) {
    return readText(artifact(rel)).slice(0, Math.max(0, maxChars));
  }
  function writeFile(rel, content) {
    const file = artifact(rel);
    atomicWriteFile(file, checkText(content));
    return { path: rel, size: Buffer.byteLength(content) };
  }
  function appendFile(rel, content) {
    const file = artifact(rel);
    return writeFile(rel, (fs.existsSync(file) ? readText(file) : '') + checkText(content));
  }
  function deleteFile(rel) {
    fs.unlinkSync(artifact(rel));
    return { ok: true };
  }
  function mkdir(rel) {
    fs.mkdirSync(artifact(rel), { recursive: true });
    return { ok: true };
  }

  function listProjects() {
    const file = resolveSafePath(ledger);
    return fs.existsSync(file) ? JSON.parse(readText(file)) : [];
  }
  function saveProject(project, others) {
    atomicWriteFile(resolveSafePath(ledger), checkText(JSON.stringify([project, ...others], null, 2)));
    return project;
  }
  function getProject(id) {
    return listProjects().find(p => p.id === id) ?? null;
  }
  function createProject({ title, goal = '', tags = [], initialNote = '' }) {
    if (!String(title ?? '').trim() || !Array.isArray(tags)) throw Error('项目需要标题和有效标签');
    const createdAt = now();
    return saveProject({
      id: randomUUID(), title: String(title).trim(), goal: String(goal), tags: tags.map(String),
      status: 'active', artifacts: [], nextStep: '', createdAt, updatedAt: createdAt,
      notes: initialNote ? [{ at: createdAt, text: String(initialNote) }] : [],
    }, listProjects());
  }
  function updateProject(id, { status, progressNote, artifacts, nextStep }) {
    const all = listProjects();
    const project = all.find(p => p.id === id);
    if (!project) throw Error('项目不存在');
    if (status !== undefined && !statuses.has(status)) throw Error('无效项目状态');
    if (artifacts !== undefined) {
      if (!Array.isArray(artifacts)) throw Error('作品列表格式错误');
      artifacts.forEach(artifact);
      project.artifacts = [...new Set([...project.artifacts, ...artifacts])];
    }
    project.updatedAt = now();
    if (status) project.status = status;
    if (progressNote) project.notes.push({ at: project.updatedAt, text: String(progressNote) });
    if (nextStep !== undefined) project.nextStep = String(nextStep);
    return saveProject(project, all.filter(p => p !== project));
  }
  function buildDeskSummaryForPrompt({ maxChars = 600 } = {}) {
    const lines = listProjects().filter(p => p.status === 'active').slice(0, 4).map(p =>
      [p.title, p.goal, p.notes.at(-1)?.text, p.nextStep && '下一步 ' + p.nextStep].filter(Boolean).join(' · ').slice(0, 115));
    const files = listFiles().slice(0, 5).map(f => f.path);
    if (files.length) lines.push('最近作品 ' + files.join('、'));
    return lines.join('\n').slice(0, Math.max(0, maxChars));
  }

  let busy = false;
  async function runScript({ lang = 'node', code = '', entryFile = '', timeoutMs = 15000, input = {} }) {
    if (busy) throw Error('书桌已有脚本运行中');
    if (entryFile) code = readFile(entryFile, { maxChars: LIMIT });
    checkDeskScript(lang, code);
    const files = Object.create(null);
    let total = 0;
    for (const item of listFiles()) {
      total += item.size;
      if (total > 16 * 1024 * 1024) throw Error('脚本书桌快照超过 16 MB');
      files[item.path] = readText(artifact(item.path));
    }
    busy = true;
    try {
      const { writes, ...result } = await executeDeskScript({
        lang, code, files, input, nodeBin, pythonBin, deskRoot, timeoutMs,
      });
      const entries = Object.entries(writes);
      const targets = new Set();
      for (const [rel, content] of entries) {
        checkText(content);
        const target = artifact(rel);
        const canonical = process.platform === 'win32' ? target.toLowerCase() : target;
        for (const other of targets) {
          if (other === canonical || other.startsWith(canonical + path.sep) || canonical.startsWith(other + path.sep))
            throw Error('脚本输出路径冲突');
        }
        targets.add(canonical);
        const key = path.relative(deskRoot, target).split(path.sep).join('/');
        if ((fs.existsSync(target) ? readText(target) : undefined) !== files[key])
          throw Error('书桌文件已变化，请重新运行');
      }
      for (const [rel, content] of entries) {
        if (!fs.existsSync(artifact(rel))) result.createdFiles.push(rel);
        writeFile(rel, content);
      }
      traceHub?.record({ channel: 'system', stage: 'info', summary: '书桌脚本' + (result.ok ? '完成' : '失败'),
        meta: { lang, durationMs: result.durationMs, timedOut: result.timedOut } });
      return result;
    } finally { busy = false; }
  }

  return { deskRoot, resolveSafePath, listFiles, readFile, writeFile, appendFile, deleteFile, mkdir,
    listProjects, createProject, getProject, updateProject, buildDeskSummaryForPrompt, runScript };
}
