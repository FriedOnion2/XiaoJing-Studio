import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { scanCodeSafety } from './evolution-guard.mjs';

const OUT_LIMIT = 16 * 1024;
const BLENDER_DENY = /\b(?:subprocess|socket|shutil\.rmtree|os\.(?:system|popen|remove|rmdir)|eval\s*\(|exec\s*\(|__import__|winreg|powershell|cmd\.exe)\b|[a-z]:[\\/](?!XiaoJingDesk)/i;

function safeEnv() {
  const env = { PYTHONUTF8: '1' };
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

function findExe(names, extraGlobs = []) {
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

function runHeadless(bin, args, { cwd, timeoutMs = 45000 }) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '', stderr = '', timedOut = false;
    const child = spawn(bin, args, { cwd, env: safeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, Math.max(2000, Math.min(timeoutMs, 90000)));
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout = (stdout + s).slice(0, OUT_LIMIT); });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(0, OUT_LIMIT); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: -1, stdout, stderr: String(err?.message || err), durationMs: Date.now() - start, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, exitCode: code ?? -1, stdout, stderr, durationMs: Date.now() - start, timedOut });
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

export function createCreativeStudio({ desk, fetchImpl = globalThis.fetch, traceHub = null } = {}) {
  function status() {
    return {
      blender: findExe(['blender.exe']),
      godot: findExe(['godot_console.exe', 'godot.exe', 'Godot_v*_win64_console.exe', 'Godot_v*_win64.exe']),
      zotero: findExe(['zotero.exe'], ['C:\\Program Files\\Zotero\\zotero.exe', 'C:\\Program Files (x86)\\Zotero\\zotero.exe']),
    };
  }

  async function runBlender({ scriptPath, outputImage = '', timeoutMs = 60000 } = {}) {
    const bin = status().blender;
    if (!bin) throw Error('未检测到 Blender，请先安装 Blender');
    if (!scriptPath || !String(scriptPath).toLowerCase().endsWith('.py')) throw Error('需要书桌内的 .py Blender 脚本路径');
    const abs = desk.resolveSafePath(String(scriptPath));
    const code = desk.readFile(String(scriptPath), { maxChars: 256 * 1024 });
    if (!scanCodeSafety(code, { isSkill: true }).ok || BLENDER_DENY.test(code)) throw Error('Blender 脚本安全扫描未通过');
    const args = ['--background', '--factory-startup', '--python-exit-code', '1'];
    if (outputImage) {
      const absOut = desk.resolveSafePath(String(outputImage));
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      args.push('--render-output', absOut);
    }
    args.push('--python', abs);
    const res = await runHeadless(bin, args, {
      cwd: desk.deskRoot, timeoutMs: Number(timeoutMs) || 60000,
    });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `Blender 执行${res.ok ? '成功' : '失败'} (${res.durationMs}ms)`, meta: { scriptPath } });
    return res;
  }

  async function runGodot({ projectDir, scriptPath = '', checkOnly = true, timeoutMs = 30000 } = {}) {
    const bin = status().godot;
    if (!bin) throw Error('未检测到 Godot，请先安装 Godot');
    if (!projectDir) throw Error('需要书桌内的 Godot 项目目录 projectDir');
    const absProj = desk.resolveSafePath(String(projectDir));
    const args = ['--headless', '--path', absProj];
    if (scriptPath) {
      const absScript = desk.resolveSafePath(String(scriptPath));
      args.push('--script', absScript);
      if (checkOnly !== false) args.push('--check-only');
      args.push('--quit');
    } else {
      args.push('--import', '--quit');
    }
    const res = await runHeadless(bin, args, { cwd: absProj, timeoutMs: Number(timeoutMs) || 30000 });
    traceHub?.record({ channel: 'system', stage: 'info', summary: `Godot 校验${res.ok ? '成功' : '失败'} (${res.durationMs}ms)`, meta: { projectDir } });
    return res;
  }

  async function manageZotero({ action = 'list', query = '', item = null, limit = 15 } = {}) {
    const libPath = 'papers/zotero-library.json';
    const bibPath = 'papers/zotero-library.bib';
    const readLib = () => {
      try { return JSON.parse(desk.readFile(libPath, { maxChars: 512 * 1024 })); } catch { return []; }
    };
    if (action === 'status') {
      let localApi = false;
      try {
        const r = await fetchImpl('http://127.0.0.1:23119/api/users/0/items?limit=1', { signal: AbortSignal.timeout(1500) });
        localApi = r.ok;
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

  return { status, runBlender, runGodot, manageZotero };
}
