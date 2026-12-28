/**
 * 官方 Antigravity CLI (`agy`) 适配器（仅用于小鲸独立客户端）。
 *
 * 合规路径：
 *   - 仅调用用户本机通过官方渠道安装并完成官方登录的 `agy` CLI；
 *   - 使用官方文档支持的 `-p --model <slug> --output-format text` 非交互模式与 `stdin` 传参；
 *   - `agy models` 用于零费用只读连通性与模型列表探测。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSensitiveText } from './trace.mjs';

export const AGY_INSTALL_CMD = 'irm https://antigravity.google/cli/install.ps1 | iex';
export const AGY_AUTH_RE = /accounts\.google\.com\/o\/oauth2|Waiting for authentication|please log ?in|not authenticated|auth login/i;

export function resolveAgyBinary(explicitPath = '') {
  const manual = String(explicitPath || process.env.AGY_BIN || '').trim();
  if (manual) {
    if (fs.existsSync(manual)) return { found: true, bin: manual, source: 'explicit' };
    return { found: false, bin: manual, source: 'explicit_missing' };
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    path.join(os.homedir(), '.local', 'bin', 'agy.exe'),
    path.join(os.homedir(), '.agy', 'bin', 'agy.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { found: true, bin: c, source: 'standard_path' };
  }

  // 检查 PATH 中是否存在 agy / agy.exe / agy.cmd
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return { found: true, bin: full, source: 'PATH' };
    }
  }
  return { found: false, bin: '', source: 'not_installed' };
}

export function buildAgyPrompt({ system = '', messages = [] } = {}) {
  const parts = [];
  if (system && system.trim()) {
    parts.push(`<SYSTEM_INSTRUCTIONS>\n${system.trim()}\n</SYSTEM_INSTRUCTIONS>`);
  }
  const clean = (messages || []).filter((m) => m && m.role && m.content != null);
  const history = clean.slice(0, -1);
  const latest = clean[clean.length - 1];

  if (history.length) {
    const histLines = history.map((m) => `${m.role === 'assistant' ? '小鲸' : '对方'}：${String(m.content).trim()}`);
    parts.push(`<CONVERSATION_HISTORY>\n${histLines.join('\n')}\n</CONVERSATION_HISTORY>`);
  }
  if (latest) {
    parts.push(`<CURRENT_MESSAGE>\n${String(latest.content).trim()}\n</CURRENT_MESSAGE>`);
  }
  parts.push('请直接以小鲸的身份回复 <CURRENT_MESSAGE>。只输出回复正文，不要调用任何工具、不要读写文件、不要输出 XML 标签或解释。');
  return `${parts.join('\n\n')}\n`;
}

function extractUsefulAgyError(stderrText, code) {
  if (AGY_AUTH_RE.test(String(stderrText || ''))) {
    return 'agy CLI 登录凭据已过期，需要在终端执行 agy 完成一次登录认证';
  }
  const lines = String(stderrText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/Failed to redirect output for CLI|not in local config, defaulting to|resolver\.go:/i.test(l));
  const picked = (lines.length ? lines.join('\n') : String(stderrText || '').trim()) || `退出码 ${code}`;
  const clean = redactSensitiveText(picked);
  return clean.length > 420 ? clean.slice(-420) : clean;
}

function runAgyChatOnce({
  bin,
  args,
  timeoutMs,
  sec,
  onDelta,
  cwd,
  signal, spawnImpl,
  promptChars,
}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawnImpl(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: signal ?? undefined, windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`agy CLI 响应超时（>${sec}s）`));
    }, Math.max(15000, Number(timeoutMs) || 60000));

    const makeAuthErr = () => {
      const err = new Error('agy CLI 需要重新登录认证（检测到 OAuth 登录等待，已中止以防连续弹窗）');
      err.code = 'AGY_AUTH_REQUIRED';
      err.diagnostics = { httpStatus: 401, errorType: 'agy_auth_required', errorCode: '401', errorMessage: 'agy CLI 登录已过期，需重新登录' };
      return err;
    };

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (!settled && AGY_AUTH_RE.test(`${stdout}\n${stderr}`)) {
        settled = true;
        clearTimeout(timer);
        try { child.kill(); } catch {}
        reject(makeAuthErr());
        return;
      }
      if (typeof onDelta === 'function' && text) onDelta(text);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (!settled && AGY_AUTH_RE.test(`${stdout}\n${stderr}`)) {
        settled = true;
        clearTimeout(timer);
        try { child.kill(); } catch {}
        reject(makeAuthErr());
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 agy CLI：${redactSensitiveText(err?.message || String(err))}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const reply = stdout.trim();
      if (code !== 0 && !reply) {
        if (AGY_AUTH_RE.test(stderr)) return reject(makeAuthErr());
        const detail = extractUsefulAgyError(stderr, code);
        const err = new Error(`agy CLI 返回错误（exit ${code}）：${detail}`);
        err.diagnostics = { httpStatus: 0, errorType: 'agy_cli_error', errorCode: String(code), errorMessage: detail };
        reject(err);
        return;
      }
      resolve({ text: reply, stderr: stderr.trim(), bin, inputChars: promptChars });
    });
  });
}

export async function runAgyChat({
  provider,
  system = '',
  messages = [],
  timeoutMs = 90000,
  onDelta = null,
  cwd = os.tmpdir(),
  signal, spawnImpl = spawn,
  maxRetries = undefined,
}) {
  const resolved = resolveAgyBinary(provider.cliPath || '');
  if (!resolved.found && spawnImpl === spawn) {
    throw new Error(
      `尚未检测到官方 agy CLI。请先在 PowerShell 运行：\n${AGY_INSTALL_CMD}\n安装完成后执行一次 agy 完成官方登录，再回来对话。`,
    );
  }

  const bin = resolved.bin || 'agy';
  const model = String(provider.model || 'gemini-4-hydrogen-low').trim();
  const rawPrompt = buildAgyPrompt({ system, messages });
  // Windows CreateProcessW 命令行上限 32,767 字符，安全截断避免超长报错
  const promptText = rawPrompt.length > 24000 ? `${rawPrompt.slice(0, 23980)}\n` : rawPrompt;
  const effectiveTimeoutMs = Math.min(Math.max(15000, Number(timeoutMs) || 55000), 90000);
  const sec = Math.max(15, Math.round(effectiveTimeoutMs / 1000));
  const args = [
    '--model', model,
    '--disable-slash-commands',
    '--output-format', 'text',
    '--print-timeout', `${sec}s`,
    '-p', promptText,
  ];
  const retries = maxRetries == null ? (spawnImpl === spawn ? 1 : 0) : Math.max(0, Number(maxRetries) || 0);

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let emittedAny = false;
    try {
      signal?.throwIfAborted();
      return await runAgyChatOnce({
        bin,
        args,
        timeoutMs: effectiveTimeoutMs,
        sec,
        cwd,
        signal, spawnImpl,
        promptChars: promptText.length,
        onDelta: onDelta ? (t) => { emittedAny = true; onDelta(t); } : null,
      });
    } catch (err) {
      signal?.throwIfAborted();
      lastErr = err;
      const noRetryErr = err?.code === 'AGY_AUTH_REQUIRED' || AGY_AUTH_RE.test(String(err?.message || ''))
        || /invalid model selection|not recognized as a known model|429|RESOURCE_EXHAUSTED|quota\s*reached|credits balance|响应超时|timeout/i.test(String(err?.message || ''));
      if (attempt >= retries || emittedAny || noRetryErr) throw err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr;
}

export function probeAgyModels(provider, { spawnImpl = spawn } = {}) {
  const startedAt = Date.now();
  const resolved = resolveAgyBinary(provider?.cliPath || '');
  if (!resolved.found && spawnImpl === spawn) {
    return Promise.resolve({
      ok: false,
      latencyMs: Date.now() - startedAt,
      errorMessage: `未检测到 agy CLI。请在 PowerShell 安装：${AGY_INSTALL_CMD}`,
    });
  }

  const bin = resolved.bin || 'agy';
  const targetModel = String(provider?.model || 'gemini-4-hydrogen-low').trim();

  return new Promise((resolve) => {
    let out = '';
    let errOut = '';
    let done = false;
    const child = spawnImpl(bin, ['models'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, latencyMs: Date.now() - startedAt, errorMessage: 'agy models 探测超时（>20s）' });
    }, 20000);

    child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { errOut += c.toString('utf8'); });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, latencyMs: Date.now() - startedAt, errorMessage: redactSensitiveText(err?.message || String(err)) });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const latencyMs = Date.now() - startedAt;
      if (code !== 0) {
        resolve({ ok: false, latencyMs, errorMessage: redactSensitiveText(errOut.trim() || out.trim() || `agy models 退出码 ${code}`).slice(0, 300) });
        return;
      }
      const lines = out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0]).filter((s) => s && !/^Fetching/i.test(s));
      const found = out.toLowerCase().includes(targetModel.toLowerCase());
      resolve({
        ok: true,
        latencyMs,
        bin,
        modelCount: lines.length,
        configuredModelFound: found,
        sampleModels: lines.slice(0, 60),
      });
    });
  });
}
