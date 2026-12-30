import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { checkDeskScript, executeDeskScript } from './desk-script.mjs';

const LIMIT = 512 * 1024;
export const mediaTypes = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml',
});
const mediaLimit = 4 * 1024 * 1024;
function mediaExtension(rel) {
  const ext = path.extname(rel).toLowerCase();
  if (!mediaTypes[ext]) throw Error('不支持的媒体扩展名');
  return ext;
}
function checkMedia(rel, value) {
  mediaExtension(rel);
  if (typeof value === 'string' && value.length <= Math.ceil(mediaLimit / 3) * 4) {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw Error('无效的 base64');
    value = bytes;
  }
  if (!Buffer.isBuffer(value) || value.length > mediaLimit) throw Error('媒体需要 Buffer 或 base64，最多 4 MB');
  return value;
}
const ledger = 'projects.json';
const statuses = new Set(['active', 'paused', 'completed', 'abandoned']);
const now = () => new Date().toISOString();

const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'recovery', 'config.msi', 'node_modules', '.venv', '.git', '__pycache__']);
const SECRET_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|id_rsa|credentials\.json|[^\\/]+\.(?:pem|key))$/i;

function checkText(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > LIMIT)
    throw Error('书桌仅支持不超过 512 KB 的文本文件');
  return content;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function createXiaojingDesk({ dataDir, rootDir = '', traceHub = null, nodeBin = process.execPath, pythonBin = 'python' }) {
  const defaultDeskRoot = path.resolve(dataDir, 'xiaojing-desk');
  const deskRoot = String(rootDir || '').trim() ? path.resolve(String(rootDir).trim()) : defaultDeskRoot;
  const isCustomRoot = deskRoot.toLowerCase() !== defaultDeskRoot.toLowerCase();
  const protectedDataDir = path.resolve(dataDir);
  const protectedSrcDir = path.resolve(dataDir, '..', 'src');
  if (!fs.existsSync(defaultDeskRoot)) fs.mkdirSync(defaultDeskRoot, { recursive: true });
  if (!fs.existsSync(deskRoot)) fs.mkdirSync(deskRoot, { recursive: true });
  const ledgerPath = path.join(defaultDeskRoot, ledger);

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

  function artifact(rel, { write = false } = {}) {
    const file = resolveSafePath(rel);
    const first = path.relative(deskRoot, file).split(path.sep)[0];
    if (!first || (!isCustomRoot && first.toLowerCase() === ledger) || /~\d/.test(first))
      throw Error('书桌根目录与项目账本受保护');
    if (isCustomRoot) {
      const lowerRel = path.relative(deskRoot, file).toLowerCase();
      if (SKIP_DIRS.has(first.toLowerCase())) throw Error('系统或依赖目录受保护');
      if (SECRET_RE.test(lowerRel) || (isInside(protectedDataDir, file) && /(?:^|[\\/])(?:config\.json|continuity\.sqlite(?:-wal|-shm)?)$/i.test(file)))
        throw Error('敏感密钥或核心数据库受保护');
      if (write && (isInside(protectedSrcDir, file) || (isInside(protectedDataDir, file) && !isInside(defaultDeskRoot, file))))
        throw Error('自身核心代码与运行数据目录禁止覆盖写入');
    }
    return file;
  }

  function listFiles(subDir = '', { maxDepth = isCustomRoot && !subDir ? 2 : 16, maxEntries = isCustomRoot ? 120 : 4000 } = {}) {
    const files = [];
    function visit(dir, depth) {
      if (files.length >= maxEntries) return;
      let names;
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const name of names) {
        if (files.length >= maxEntries) break;
        if (!isCustomRoot && dir === deskRoot && name.toLowerCase() === ledger) continue;
        if (isCustomRoot && SKIP_DIRS.has(name.toLowerCase())) continue;
        const full = path.join(dir, name);
        const rel = path.relative(deskRoot, full).split(path.sep).join('/');
        let file, stat;
        try {
          file = artifact(rel);
          stat = fs.statSync(file);
        } catch (err) {
          if (!isCustomRoot) throw err;
          continue;
        }
        if (stat.isDirectory()) {
          if (depth < maxDepth) visit(file, depth + 1);
        } else {
          files.push({ path: rel, size: stat.size, updatedAt: stat.mtime.toISOString() });
        }
      }
    }
    visit(subDir && subDir !== '.' ? artifact(subDir) : resolveSafePath(''), 0);
    return files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function readText(file) {
    if (fs.statSync(file).size > LIMIT) throw Error('文件超过 512 KB');
    return fs.readFileSync(file, 'utf8');
  }
  function readFile(rel, { maxChars = 16000, startLine = null, endLine = null } = {}) {
    const raw = readText(artifact(rel));
    if (startLine != null || endLine != null) {
      const lines = raw.split(/\r?\n/);
      const s = Math.max(1, Math.floor(Number(startLine) || 1));
      const e = Math.min(lines.length, Math.max(s, Math.floor(Number(endLine) || (s + 119))));
      const body = lines.slice(s - 1, e).map((line, i) => `${s + i}: ${line}`).join('\n');
      return `[${rel} L${s}-${e}/${lines.length}]\n${body}`.slice(0, Math.max(0, maxChars));
    }
    return raw.slice(0, Math.max(0, maxChars));
  }
  function editFile(rel, { target, replacement = '', replaceAll = false } = {}) {
    if (typeof target !== 'string' || !target) throw Error('缺少要替换的 target 文本');
    if (typeof replacement !== 'string') throw Error('replacement 必须是文本');
    const file = artifact(rel, { write: true });
    const raw = readText(file);
    if (!raw.includes(target)) throw Error('未在文件中找到完全匹配的 target 片段');
    const next = replaceAll ? raw.replaceAll(target, () => replacement) : raw.replace(target, () => replacement);
    atomicWriteFile(file, checkText(next));
    return { ok: true, path: rel, size: Buffer.byteLength(next), totalLines: next.split(/\r?\n/).length };
  }
  function writeFile(rel, content) {
    const file = artifact(rel, { write: true });
    atomicWriteFile(file, checkText(content));
    return { path: rel, size: Buffer.byteLength(content) };
  }
  function readBinaryFile(rel) {
    const file = artifact(rel);
    mediaExtension(rel);
    if (fs.statSync(file).size > mediaLimit) throw Error('媒体超过 4 MB');
    const bytes = fs.readFileSync(file);
    if (bytes.length > mediaLimit) throw Error('媒体超过 4 MB');
    return bytes;
  }
  function writeBinaryFile(rel, value) {
    const file = artifact(rel, { write: true });
    const bytes = checkMedia(rel, value);
    atomicWriteFile(file, bytes);
    return { path: rel, size: bytes.length };
  }
  function appendFile(rel, content) {
    const file = artifact(rel, { write: true });
    return writeFile(rel, (fs.existsSync(file) ? readText(file) : '') + checkText(content));
  }
  function deleteFile(rel) {
    fs.unlinkSync(artifact(rel, { write: true }));
    return { ok: true };
  }
  function mkdir(rel) {
    fs.mkdirSync(artifact(rel, { write: true }), { recursive: true });
    return { ok: true };
  }

  function listProjects() {
    return fs.existsSync(ledgerPath) ? JSON.parse(readText(ledgerPath)) : [];
  }
  function saveProject(project, others) {
    atomicWriteFile(ledgerPath, checkText(JSON.stringify([project, ...others], null, 2)));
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
  async function runScript({ lang = 'node', code = '', entryFile = '', timeoutMs = 15000, input = {}, preloadDir = '' }) {
    if (busy) throw Error('书桌已有脚本运行中');
    if (entryFile) code = readFile(entryFile, { maxChars: LIMIT });
    checkDeskScript(lang, code);
    const files = Object.create(null);
    let total = 0;
    const snapshots = new Map();
    const folders = new Set();
    if (preloadDir) { artifact(preloadDir); folders.add(preloadDir); }
    else if (isCustomRoot) {
      if (entryFile && path.dirname(entryFile) !== '.') folders.add(path.dirname(entryFile));
      if (deskRoot !== path.parse(deskRoot).root) folders.add('');
    } else folders.add('');
    let count = 0;
    for (const folder of folders) {
      const items = listFiles(folder, isCustomRoot ? { maxDepth: 2, maxEntries: 4000 } : {});
      if (isCustomRoot) items.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      for (const item of items) {
        if (snapshots.has(item.path) || Object.hasOwn(files, item.path)) continue;
        if (isCustomRoot && /(?:^|\/)(?:console-token|secrets\.local\.json|\.ssh|\.gemini|_private-screen)(?:\/|$)/i.test(item.path)) continue;
        const ext = path.extname(item.path).toLowerCase();
        const file = artifact(item.path);
        if (mediaTypes[ext]) {
          const st = fs.statSync(file);
          snapshots.set(item.path, [st.size, st.mtimeMs, st.ino].join('/'));
          if (ext !== '.svg') continue;
        }
        if (item.size > LIMIT || (isCustomRoot && (count >= 60 || total + item.size > mediaLimit))) continue;
        const bytes = fs.readFileSync(file);
        if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes)) continue;
        total += bytes.length;
        if (total > 16 * 1024 * 1024) throw Error('脚本书桌快照超过 16 MB');
        files[item.path] = bytes.toString();
        count++;
      }
    }
    busy = true;
    try {
      const { writes, binaryWrites = {}, ...result } = await executeDeskScript({
        lang, code, files, input, nodeBin, pythonBin, deskRoot, timeoutMs,
      });
      const entries = [...Object.entries(writes), ...Object.entries(binaryWrites).map(([rel, data]) =>
        [rel, checkMedia(rel, data)])];
      const targets = new Set();
      for (const [rel, content] of entries) {
        if (!Buffer.isBuffer(content)) checkText(content);
        const target = artifact(rel, { write: true });
        const canonical = process.platform === 'win32' ? target.toLowerCase() : target;
        for (const other of targets) {
          if (other === canonical || other.startsWith(canonical + path.sep) || canonical.startsWith(other + path.sep))
            throw Error('脚本输出路径冲突');
        }
        targets.add(canonical);
        const key = path.relative(deskRoot, target).split(path.sep).join('/');
        const st = fs.statSync(target, { throwIfNoEntry: false });
        if (snapshots.has(key) ? !st || snapshots.get(key) !== [st.size, st.mtimeMs, st.ino].join('/')
          : (st ? readText(target) : undefined) !== files[key])
          throw Error('书桌文件已变化，请重新运行');
      }
      for (const [rel, content] of entries) {
        if (!fs.existsSync(artifact(rel, { write: true }))) result.createdFiles.push(rel);
        if (Buffer.isBuffer(content)) writeBinaryFile(rel, content);
        else writeFile(rel, content);
      }
      result.writtenFiles = entries.map(([rel]) => rel);
      traceHub?.record({ channel: 'system', stage: 'info', summary: '书桌脚本' + (result.ok ? '完成' : '失败'),
        meta: { lang, durationMs: result.durationMs, timedOut: result.timedOut } });
      return result;
    } finally { busy = false; }
  }

  return { deskRoot, resolveArtifactPath: rel => artifact(rel), readBinaryFile, writeBinaryFile, resolveSafePath, listFiles, readFile, writeFile, editFile, appendFile, deleteFile, mkdir,
    listProjects, createProject, getProject, updateProject, buildDeskSummaryForPrompt, runScript };
}
