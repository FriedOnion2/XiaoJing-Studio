import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scanCodeSafety } from './evolution-guard.mjs';

const outputLimit = 16 * 1024;
const rules = [
  /\b[a-z]:[\\/]|(?:^|[\\/'"\x60\s])\.\.(?:[\\/]|['"\x60])|['"\x60](?:\\\\|\/(?:etc|proc|sys|dev|home|users|windows|root|var|tmp|usr|bin|mnt)(?:\/|['"\x60]))/i,
  /\b(?:readFileSync|writeFileSync|appendFileSync|open)\s*\(\s*['"\x60][\\/]/,
  /\b(?:child_process|worker_threads|process\s*\.\s*(?:binding|getBuiltinModule|mainModule|kill|dlopen)|execSync|spawnSync|rmSync|rmdirSync|unlinkSync|rmtree|subprocess|ctypes|socket|shutil|winreg|powershell|diskpart|mkfs|rmdir|deltree)\b/i,
  /\b(?:format\s+[a-z]:|rm\s+-[rf]+|os\s*\.\s*(?:system|remove|popen)|eval\s*\(|exec\s*\(|__import__|__builtins__)/i,
  /\b(?:getenv|environ|process\s*\.\s*env)\b(?!\s*(?:\.|\[\s*['"])[\w]*(?:API_?KEY|TOKEN|SECRET|PASSWORD)[\w]*['"]?\]?\s*(?:\|\||\?\?|===?\s*undefined|\?\s*['"]))/i,
  /\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(|\b(?:import|require)\s*\(\s*['"](?!(?:node:)?(?:fs|path)['"])/,
];

export function checkDeskScript(lang, code) {
  if (!['node', 'python'].includes(lang) || typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > 512 * 1024)
    throw Error('需要有效的 Node 或 Python 脚本（最多 512 KB）');
  if (!scanCodeSafety(code, { isSkill: true }).ok || rules.some(rule => rule.test(code)))
    throw Error('书桌脚本安全扫描未通过');
  if (lang === 'python') {
    const allowed = /^(math|json|sys|statistics|random|datetime|re|collections|itertools|colorsys|base64|struct|zlib|io|functools|string|textwrap|html|PIL(?:\.Image(?:Draw)?)?)$/;
    for (const [, from, imports] of code.matchAll(/(?:^|;)[ \t]*(?:from\s+([\w.]+)\s+import\b|import\s+([^#;\n]+))/gm)) {
      if ((from ? [from] : imports.split(',')).some(item => !allowed.test(item.trim().split(/\s+/)[0])))
        throw Error('不支持的 Python 模块');
    }
  }
}

// Keep the primitive-only codec/path bridge in a closure. Never return host objects or exceptions.
function deskRuntime(bridge) {
  function convert(op, ...args) {
    const result = bridge(op, JSON.stringify(args));
    if (typeof result !== 'string') throw Error('无效的编码或路径');
    return result;
  }
  class Buffer extends Uint8Array {
    static from(data, encoding = 'utf8') {
      if (typeof data !== 'string') return new Buffer(data);
      const bytes = convert('encode', data, encoding);
      const result = new Buffer(bytes.length);
      for (let i = 0; i < bytes.length; i++) result[i] = bytes.charCodeAt(i);
      return result;
    }
    static alloc(size, fill = 0) { return new Buffer(size).fill(fill); }
    static isBuffer(value) { return value instanceof Buffer; }
    static byteLength(value, encoding) { return Buffer.from(value, encoding).length; }
    static concat(parts, size = parts.reduce((n, b) => n + b.length, 0)) {
      const out = new Buffer(size);
      let offset = 0;
      for (const part of parts) {
        if (offset >= size) break;
        out.set(part.subarray(0, size - offset), offset);
        offset += part.length;
      }
      return out;
    }
    toString(encoding = 'utf8', start = 0, end = this.length) {
      const bytes = this.subarray(start, end);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192)
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return convert('decode', binary, encoding);
    }
    writeUInt32BE(n, offset = 0) {
      new DataView(this.buffer, this.byteOffset, this.byteLength).setUint32(offset, n);
      return offset + 4;
    }
  }
  const path = Object.fromEntries(['join','basename','dirname','extname','normalize'].map(op =>
    [op, (...parts) => convert(op, ...parts.map(p => String(p).replaceAll('\\', '/')))]));
  const binaryWrites = Object.create(null);
  const { files, input, env } = JSON.parse(payload);
  const writes = Object.create(null);
  let stdout = '', stderr = '';
  const line = args => args.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(' ') + '\n';
  const normalize = name => String(name).replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  const fs = {
    readFileSync(name) {
      if (name === 0) return JSON.stringify(input);
      const key = normalize(name);
      if (Object.hasOwn(binaryWrites, key)) return Buffer.from(binaryWrites[key], 'base64');
      if (Object.hasOwn(writes, key)) return writes[key];
      if (!Object.hasOwn(files, key)) throw Error('书桌文件不存在');
      return files[key];
    },
    writeFileSync(name, value) {
      const key = normalize(name);
      if (value instanceof Uint8Array) {
        if (value.byteLength > 4194304) throw Error('媒体超过 4 MB');
        binaryWrites[key] = Buffer.from(value).toString('base64');
        delete writes[key];
      } else {
        writes[key] = String(value);
        delete binaryWrites[key];
      }
    },
    appendFileSync(name, value) {
      fs.writeFileSync(name, (fs.existsSync(name) ? fs.readFileSync(name) : '') + value);
    },
    existsSync(name) { return Object.hasOwn(binaryWrites, normalize(name)) || Object.hasOwn(files, normalize(name)) || Object.hasOwn(writes, normalize(name)); },
    readdirSync() { return [...new Set([...Object.keys(files), ...Object.keys(writes), ...Object.keys(binaryWrites)])]; },
    mkdirSync() { /* Parent directories are created when files are committed. */ },
  };
  const log = (...args) => { stdout = (stdout + line(args)).slice(0, 16384); };
  Object.assign(globalThis, {
    input, Buffer, console: { log, info: log, error(...args) { stderr = (stderr + line(args)).slice(0, 16384); } },
    process: { env, stdout: { write(value) { stdout = (stdout + value).slice(0, 16384); } } },
    require(name) {
      if (['fs', 'node:fs'].includes(name)) return fs;
      if (['path', 'node:path'].includes(name)) return path;
      throw Error('不支持的书桌模块');
    },
  });
  return () => JSON.stringify({ stdout, stderr, writes, binaryWrites });
}

const nodeDriver = [
  "const vm = require('node:vm');",
  "let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', s => data += s);",
  "process.stdin.on('end', () => {",
  "const {code, ...rest} = JSON.parse(data);",
  "const context = vm.createContext(Object.assign(Object.create(null), {payload: JSON.stringify({...rest, env: process.env})}),",
  "{codeGeneration:{strings:false,wasm:false}, microtaskMode:'afterEvaluate'});",
  "try {",
  "const finish = vm.runInContext(" + JSON.stringify('(' + deskRuntime.toString() + ')') + ", context)((op, raw) => {",
  "try { if (typeof raw !== 'string') return; const args = JSON.parse(raw);",
  "if (op === 'encode') return Buffer.from(...args).toString('latin1');",
  "if (op === 'decode') return Buffer.from(args[0], 'latin1').toString(args[1]);",
  "if (['join','basename','dirname','extname','normalize'].includes(op)) return require('node:path').posix[op](...args);",
  "} catch {} });",
  "vm.runInContext(code, context, {displayErrors:false});",
  "const result = finish(); if(typeof result !== 'string') throw Error(); process.stdout.write(result);",
  "} catch { process.stderr.write('Node script failed or unsupported operation'); process.exitCode = 1; }",
  "});",
].join('\n');

function pythonExecutable(bin) {
  if (bin !== 'python' || process.platform !== 'win32') return bin;
  const candidates = (process.env.PATH || '').split(';').filter(dir => path.isAbsolute(dir) && !/WindowsApps/i.test(dir))
    .map(dir => path.join(dir, 'python.exe'));
  candidates.push('F:/whale-asr/.venv/Scripts/python.exe');
  const executable = candidates.find(file => fs.existsSync(file));
  if (!executable) throw Error('未找到本机 Python 解释器');
  return executable;
}

function clip(text) {
  return Buffer.from(text).subarray(0, outputLimit).toString('utf8').replace(/\uFFFD$/, '');
}

export async function executeDeskScript({ lang, code, files, input, nodeBin, pythonBin, deskRoot, timeoutMs }) {
  const env = { PYTHONUTF8: '1' };
  for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'COMSPEC']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const python = lang === 'python';
  const args = python
    ? ['-I', '-X', 'utf8', '-c', fs.readFileSync(new URL('./desk-python.py', import.meta.url), 'utf8')]
    : ['--permission', '--max-old-space-size=96', '-e', nodeDriver];
  const payload = JSON.stringify({ code, files, input });
  const start = Date.now();
  const child = spawn(python ? pythonExecutable(pythonBin) : nodeBin, args,
    { cwd: deskRoot, env, windowsHide: true, stdio: 'pipe' });
  let timedOut = false, overflow = false, stderr = '', bytes = 0;
  const chunks = [];
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, Math.max(1, Math.min(Number(timeoutMs) || 15000, 30000)));
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) {
      overflow = true;
      child.kill('SIGKILL');
    } else chunks.push(chunk);
  });
  child.stderr.setEncoding('utf8').on('data', s => { stderr = (stderr + s).slice(0, outputLimit); });
  child.on('error', error => { stderr = error.message; });
  child.stdin.on('error', () => {}); // early exit or timeout while feeding stdin
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end(payload);
  const exitCode = await closed;
  clearTimeout(timer);
  const result = { ok: false, exitCode, stdout: '', stderr: clip(stderr), durationMs: Date.now() - start,
    timedOut, createdFiles: [], writes: {} };
  if (timedOut || overflow || exitCode !== 0) {
    if (timedOut) result.stderr = '脚本执行超时';
    if (overflow) result.stderr = '脚本返回数据过大';
    return result;
  }
  const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!report.writes || typeof report.writes !== 'object' || !report.binaryWrites || typeof report.binaryWrites !== 'object' ||
      Object.keys(report.writes).length + Object.keys(report.binaryWrites).length > 128)
    throw Error('脚本作品数量超限或格式无效');
  return { ...result, ok: true, stdout: clip(String(report.stdout)), stderr: clip(String(report.stderr)), writes: report.writes, binaryWrites: report.binaryWrites };
}
