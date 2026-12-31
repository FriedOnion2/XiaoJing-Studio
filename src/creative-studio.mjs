import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHeavyScheduler } from './background-worker.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { scanCodeSafety } from './evolution-guard.mjs';

// Full fingerprints are for selected attachments and bounded, recent work.
export function attachmentDigest(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function verifyArtifact(desk, relPath, { fingerprint = false, capture = false } = {}) {
  const result = { path: relPath, ok: false };
  try {
    if (!relPath || typeof relPath !== 'string') throw Error('缺少书桌路径');
    const resolve = rel => desk.resolveArtifactPath ? desk.resolveArtifactPath(rel) : desk.resolveSafePath(rel);
    let file = resolve(relPath);
    if (!fingerprint && fs.statSync(file).isDirectory()) file = resolve(path.join(relPath, 'project.godot'));
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) throw Error('空文件或无效作品');
    if (/\.(png|jpe?g)$/i.test(file)) {
      const magic = Buffer.from(/\.png$/i.test(file) ? '89504e470d0a1a0a' : 'ffd8ff', 'hex');
      const head = Buffer.alloc(magic.length);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, head); } finally { fs.closeSync(fd); }
      if (!head.equals(magic)) throw Error('图片文件头无效');
    } else if (/\.(json|bib)$/i.test(file)) {
      if (stat.size > 16 * 1024 * 1024) throw Error('文献文件过大');
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (/\.json$/i.test(file)) {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || !Object.keys(data).length) throw Error('JSON 内容为空');
        if (/zotero|papers[\\/]/i.test(relPath) && !(Array.isArray(data) ? data : data.items || [data]).some(x => x?.title?.trim()))
          throw Error('缺少文献条目');
      } else if (!/^@\w+\s*\{\s*[^,{}]+,\s*\w+\s*=\s*[\s\S]+\}$/.test(raw)) throw Error('BibTeX 无效');
    }
    // Never send this internal stamp to a model. Do not stream a large render into
    // the hash function on every tool call. Its full hash is taken on explicit selection.
    const version = capture && fs.statSync(file, { bigint: true });
    return { ...result, ok: true, size: stat.size, updatedAt: stat.mtime.toISOString(),
      ...(capture && { fileStamp: [version.dev, version.ino, version.ctimeNs, version.mtimeNs, version.size].join('/') }),
      ...((fingerprint || (capture && stat.size <= 16 * 1024 * 1024)) && { digest: attachmentDigest(file) }) };
  } catch (error) {
    return { ...result, error: error.code ? '书桌文件不存在或不可读' : error instanceof SyntaxError ? 'JSON 无效' : error.message };
  }
}

const OUT_LIMIT = 16 * 1024;
const BLENDER_DENY = /\b(?:subprocess|socket|shutil\.rmtree|os\.(?:system|popen|remove|rmdir)|eval\s*\(|exec\s*\(|__import__|winreg|powershell|cmd\.exe)\b|[a-z]:[\\/](?!XiaoJingDesk)/i;

function safeEnv() {
  const env = { PYTHONUTF8: '1' };
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

const exeCache = new Map();
function findExe(names, extraGlobs = [], refresh = false) {
  const key = JSON.stringify([names, extraGlobs]);
  if (refresh || !exeCache.has(key)) exeCache.set(key, probeExe(names, extraGlobs));
  return exeCache.get(key);
}

function probeExe(names, extraGlobs) {
  const dirs = (process.env.PATH || '').split(';').filter(Boolean);
  const localApp = process.env.LOCALAPPDATA || '';
  if (localApp) dirs.push(path.join(localApp, 'Microsoft', 'WinGet', 'Links'));
  for (const dir of dirs) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) return p;
    }
  }
  for (const p of extraGlobs) {
    if (p && fs.existsSync(p)) return p;
  }
  // Scan common install roots (shallow)
  const roots = ['C:\\Program Files\\Blender Foundation', 'C:\\Program Files\\Zotero', 'C:\\Program Files (x86)\\Zotero',
    localApp && path.join(localApp, 'Microsoft', 'WinGet', 'Packages')].filter(Boolean);
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const entry of fs.readdirSync(root)) {
        const sub = path.join(root, entry);
        for (const n of names) {
          const direct = path.join(sub, n);
          if (fs.existsSync(direct)) return direct;
        }
        try {
          if (fs.statSync(sub).isDirectory()) {
            const entries2 = fs.readdirSync(sub);
            for (const n of names) {
              const rx = n.includes('*') ? new RegExp('^' + n.replace(/\*/g, '.*') + '$', 'i') : null;
              for (const sub2 of entries2) {
                const p2 = path.join(sub, sub2);
                if (rx ? rx.test(sub2) : sub2.toLowerCase() === n.toLowerCase()) {
                  if (fs.statSync(p2).isFile()) return p2;
                }
                const deep = path.join(p2, n);
                if (!rx && fs.existsSync(deep)) return deep;
              }
            }
          }
        } catch {}
      }
    } catch {}
  }
  return '';
}

function runHeadless(bin, args, { cwd, timeoutMs, signal }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let stdout = '', stderr = '', timedOut = false;
    const child = spawn(bin, args, { cwd, env: safeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', kill, { once: true });
    const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(2000, timeoutMs));
    child.stdout.setEncoding('utf8').on('data', s => { stdout = (stdout + s).slice(-OUT_LIMIT); });
    child.stderr.setEncoding('utf8').on('data', s => { stderr = (stderr + s).slice(-OUT_LIMIT); });
    let failed = false;
    child.on('error', err => { failed = true; stderr = err.message; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) return reject(signal.reason);
      resolve({ ok: !failed && !timedOut && code === 0, exitCode: code ?? -1, stdout, stderr, durationMs: Date.now() - start, timedOut });
    });
  });
}

function toBibTeX(items) {
  return items.map((it, idx) => {
    const key = (String(it.arxivId || it.doi || it.id || `paper${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)) || `paper${idx + 1}`;
    const fields = [
      it.title && `  title = {${String(it.title).replace(/[{}]/g, '')}}`,
      it.authors && `  author = {${(Array.isArray(it.authors) ? it.authors.join(' and ') : String(it.authors)).replace(/[{}]/g, '')}}`,
      it.year && `  year = {${String(it.year).slice(0, 8)}}`,
      it.url && `  url = {${String(it.url)}}`,
      it.doi && `  doi = {${String(it.doi)}}`,
      it.arxivId && `  eprint = {${String(it.arxivId)}}`,
      it.summary && `  note = {${String(it.summary).replace(/[\r\n{}]+/g, ' ').slice(0, 300)}}`,
    ].filter(Boolean).join(',\n');
    return `@article{${key},\n${fields}\n}`;
  }).join('\n\n') + '\n';
}

export function createCreativeStudio({ desk, heavyScheduler = createHeavyScheduler(), fetchImpl = globalThis.fetch, traceHub = null } = {}) {
  const lastSuccess = {};
  function status({ refresh = false } = {}) {
    return {
      blender: findExe(['blender.exe'], [], refresh),
      godot: findExe(['godot_console.exe', 'godot.exe', 'Godot_v*_win64_console.exe', 'Godot_v*_win64.exe'], [], refresh),
      zotero: findExe(['zotero.exe'], ['C:\\Program Files\\Zotero\\zotero.exe', 'C:\\Program Files (x86)\\Zotero\\zotero.exe'], refresh),
    };
  }

  function getStudioHealth(options) {
    return Object.fromEntries(Object.entries(status(options)).map(([name, path]) =>
      [name, { path, available: Boolean(path), lastSuccessAt: lastSuccess[name] || null }]));
  }

  async function runBlender({ scriptPath, outputImage = '', timeoutMs = 60000, signal } = {}) {
    const bin = status().blender;
    if (!bin) throw Error('未检测到 Blender，请先安装 Blender');
    if (!scriptPath || !String(scriptPath).toLowerCase().endsWith('.py')) throw Error('需要书桌内的 .py Blender 脚本路径');
    const abs = desk.resolveSafePath(String(scriptPath));
    const code = desk.readFile(String(scriptPath), { maxChars: 512 * 1024 });
    if (!scanCodeSafety(code, { isSkill: true }).ok || BLENDER_DENY.test(code)) throw Error('Blender 脚本安全扫描未通过');
    const args = ['--background', '--factory-startup', '--python-exit-code', '1'];
    let absOut, before;
    if (outputImage) {
      if (!/\.(png|jpe?g)$/i.test(outputImage)) throw Error('请指定 PNG 或 JPG 渲染图片');
      absOut = desk.resolveSafePath(String(outputImage));
      before = fs.statSync(absOut, { throwIfNoEntry: false });
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      args.push('--render-output', absOut);
    }
    args.push('--python', abs);
    const res = await runHeadless(bin, args, {
      cwd: desk.deskRoot, signal, timeoutMs: Math.min(Number(timeoutMs) || 60000, 180000),
    });
    if (res.ok && absOut) {
      const after = fs.statSync(desk.resolveSafePath(String(outputImage)), { throwIfNoEntry: false });
      if (!after?.isFile() || !after.size || (before && before.ino === after.ino && before.mtimeMs === after.mtimeMs && before.size === after.size)) {
        res.ok = false;
        res.error = 'Blender 未生成新的非空目标图片';
      } else if (!verifyArtifact(desk, outputImage).ok) {
        res.ok = false;
        res.error = '渲染图片无效';
      } else {
        res.path = outputImage;
        res.verified = true;
      }
    }
    if (res.ok) lastSuccess.blender = new Date().toISOString();
    traceHub?.record({ channel: 'system', stage: 'info', summary: `Blender 执行${res.ok ? '成功' : '失败'} (${res.durationMs}ms)`, meta: { scriptPath } });
    return res;
  }

  async function runGodot({ projectDir, scriptPath = '', checkOnly = true, timeoutMs = 30000, signal } = {}) {
    const bin = status().godot;
    if (!bin) throw Error('未检测到 Godot，请先安装 Godot');
    if (!projectDir) throw Error('需要书桌内的 Godot 项目目录 projectDir');
    const absProj = desk.resolveSafePath(String(projectDir));
    const args = ['--headless', '--path', absProj];
    if (scriptPath) {
      const absScript = desk.resolveSafePath(String(scriptPath));
      const code = desk.readFile(String(scriptPath), { maxChars: 512 * 1024 });
      if (!scanCodeSafety(code, { isSkill: true }).ok) throw Error('Godot 脚本安全扫描未通过');
      args.push('--script', absScript);
      if (checkOnly !== false) args.push('--check-only');
      args.push('--quit');
    } else {
      args.push('--import', '--quit');
    }
    const res = await runHeadless(bin, args, { cwd: absProj, signal, timeoutMs: Math.min(Number(timeoutMs) || 30000, 90000) });
    if (res.ok) res.path = path.posix.join(projectDir.replaceAll('\\', '/'), 'project.godot');
    if (res.ok && !verifyArtifact(desk, res.path).ok) {
      res.ok = false;
      res.error = '缺少有效的 project.godot';
    }
    if (res.ok) {
      res.verified = true;
      lastSuccess.godot = new Date().toISOString();
    }
    traceHub?.record({ channel: 'system', stage: 'info', summary: `Godot 校验${res.ok ? '成功' : '失败'} (${res.durationMs}ms)`, meta: { projectDir } });
    return res;
  }

  async function manageZotero({ action = 'list', query = '', item = null, limit = 15 } = {}) {
    const libPath = 'papers/zotero-library.json';
    const bibPath = 'papers/zotero-library.bib';
    const readLib = () => {
      let raw;
      try { raw = desk.readFile(libPath, { maxChars: 512 * 1024 }); }
      catch (error) {
        if (error.code === 'ENOENT') return [];
        throw Error('Zotero 论文库读取失败，已停止写入：' + error.message);
      }
      try {
        const items = JSON.parse(raw);
        if (!Array.isArray(items)) throw Error('根节点必须是数组');
        return items;
      } catch (error) {
        throw Error('Zotero 论文库 JSON 损坏，已停止写入：' + error.message);
      }
    };
    if (action === 'status') {
      let localApi = false;
      try {
        const r = await fetchImpl('http://127.0.0.1:23119/api/users/0/items?limit=1', { signal: AbortSignal.timeout(1500) });
        localApi = r.ok;
        if (localApi) lastSuccess.zotero = new Date().toISOString();
      } catch {}
      return { ok: true, zoteroExe: Boolean(status().zotero), localApi, deskPaperCount: readLib().length, bibPath };
    }
    if (action === 'add') {
      if (!item?.title) throw Error('论文至少需要 title');
      const all = readLib();
      const entry = {
        id: randomUUID(), title: String(item.title).trim().slice(0, 240),
        authors: Array.isArray(item.authors) ? item.authors.map(String) : (item.authors ? [String(item.authors)] : []),
        year: String(item.year || new Date().getFullYear()).slice(0, 8),
        url: String(item.url || '').slice(0, 400), arxivId: String(item.arxivId || '').slice(0, 64),
        doi: String(item.doi || '').slice(0, 128), tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
        summary: String(item.summary || '').slice(0, 800), notes: String(item.notes || '').slice(0, 2000),
        addedAt: new Date().toISOString(),
      };
      const next = [entry, ...all.filter((x) => x.title !== entry.title)];
      desk.writeFile(libPath, JSON.stringify(next, null, 2));
      desk.writeFile(bibPath, toBibTeX(next));
      return { ok: true, item: entry, total: next.length, bibPath };
    }
    const all = readLib();
    if (action === 'export_bib') {
      desk.writeFile(bibPath, toBibTeX(all));
      return { ok: true, total: all.length, bibPath };
    }
    const q = String(query || '').trim().toLowerCase();
    const matched = q ? all.filter((x) => JSON.stringify(x).toLowerCase().includes(q)) : all;
    return { ok: true, total: matched.length, items: matched.slice(0, Math.max(1, Math.min(Number(limit) || 15, 50))) };
  }

  const scheduled = execute => (args = {}, context = {}) => {
    const signal = context.signal ?? args.signal;
    return heavyScheduler.run(() => execute({ ...args, signal }), { signal, autonomous: context.autonomous });
  };
  return { status, getStudioHealth, runBlender: scheduled(runBlender), runGodot: scheduled(runGodot), manageZotero };
}
