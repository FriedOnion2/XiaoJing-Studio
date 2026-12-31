import { isEofError, isTransientNetworkError, waitForRetry } from './network-retry.mjs';
/**
 * 官方 Antigravity CLI (`agy`) 适配器（仅用于小鲸独立客户端）。
 *
 * 合规路径：
 *   - 仅调用用户本机通过官方渠道安装并完成官方登录的 `agy` CLI；
 *   - 使用官方文档支持的 `-p --model <slug> --output-format text` 非交互模式与 `stdin` 传参；
 *   - `agy models` 用于零费用只读连通性与模型列表探测。
 */
import { StringDecoder } from 'node:string_decoder';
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

export const AGY_MAX_PROMPT_CHARS = 28000;

function clipKeepHeadTail(text, maxLen, protectRecall = false) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  if (maxLen < 120) return s.slice(0, Math.max(0, maxLen));
  const sep = '\n…（中间过长已省略）…\n';
  const avail = maxLen - sep.length;
  const headLen = Math.floor(avail * 0.45);
  const tailLen = avail - headLen;
  function cut(index, head) {
    if (!protectRecall || s[index - 1] === '\n' || s[index] === '\n') return index;
    const start = s.lastIndexOf('\n', index - 1) + 1;
    if (!/^- \[[^\n|]{1,10}\|(?:高信任|低信任只读)\|/.test(s.slice(start, start + 28))) return index;
    const end = s.indexOf('\n', index);
    return head ? start : end < 0 ? s.length : end;
  }
  return `${s.slice(0, cut(headLen, true))}${sep}${s.slice(cut(s.length - tailLen, false))}`;
}

export function buildAgyPrompt(options) {
  return formatAgyInput(options).prompt;
}

export function formatAgyInput({ system = '', messages = [], maxChars = AGY_MAX_PROMPT_CHARS } = {}) {
  const limit = Math.max(2000, Number(maxChars) || AGY_MAX_PROMPT_CHARS);
  const footer = '请直接以小鲸的身份回复 <CURRENT_MESSAGE>。只输出回复正文，不要调用 agy CLI 自身内置工具或直接读写文件，小鲸的 [[TOOL:...]] 文本协议按系统指令使用。不要输出 XML 标签或解释。';
  const clean = (messages || []).filter((m) => m && m.role && m.content != null);
  const history = clean.slice(0, -1);
  const latest = clean[clean.length - 1];

  // 1) 优先保留 <CURRENT_MESSAGE>（最新用户输入 / 最新工具输出绝不可被尾部截断！）
  const latestMax = Math.min(12000, Math.floor(limit * 0.45));
  const latestText = latest ? clipKeepHeadTail(latest.content, latestMax) : '';
  const latestBlock = latestText ? `<CURRENT_MESSAGE>\n${latestText}\n</CURRENT_MESSAGE>` : '';

  // 2) 其次保留 <SYSTEM_INSTRUCTIONS>（为最新历史留出至少 2400 字符余量）
  const reservedForFixed = footer.length + latestBlock.length + 120;
  const sysMax = Math.max(1200, Math.min(14000, limit - reservedForFixed - (history.length ? 2400 : 0)));
  const sysText = system && system.trim() ? clipKeepHeadTail(system.trim(), sysMax, true) : '';
  const sysBlock = sysText ? `<SYSTEM_INSTRUCTIONS>\n${sysText}\n</SYSTEM_INSTRUCTIONS>` : '';

  // 3) 剩余预算从最新往最旧填充 <CONVERSATION_HISTORY>（同时尽量保留第 1 条原始任务目标）
  let histBlock = '';
  const histBudget = limit - footer.length - latestBlock.length - sysBlock.length - 80;
  if (history.length && histBudget > 200) {
    const formatLine = (m) => `${m.role === 'assistant' ? '小鲸' : '对方'}：${String(m.content).trim()}`;
    const allLines = history.map(formatLine);
    const fullJoined = allLines.join('\n');
    if (fullJoined.length <= histBudget) {
      histBlock = `<CONVERSATION_HISTORY>\n${fullJoined}\n</CONVERSATION_HISTORY>`;
    } else {
      const pickedTail = [];
      let used = 0;
      const firstLine = allLines.length > 2 ? clipKeepHeadTail(allLines[0], Math.min(1200, Math.floor(histBudget * 0.2))) : '';
      const omitMarker = '…（更早的对话已省略，保留最初任务与最新进展）…';
      const headReserve = firstLine ? firstLine.length + omitMarker.length + 4 : omitMarker.length + 2;
      const tailBudget = Math.max(200, histBudget - headReserve);
      for (let i = allLines.length - 1; i >= (firstLine ? 1 : 0); i -= 1) {
        const line = allLines[i].length > Math.floor(tailBudget * 0.65)
          ? clipKeepHeadTail(allLines[i], Math.floor(tailBudget * 0.65))
          : allLines[i];
        if (used + line.length + 1 > tailBudget) {
          if (!pickedTail.length) pickedTail.unshift(clipKeepHeadTail(line, tailBudget));
          break;
        }
        pickedTail.unshift(line);
        used += line.length + 1;
      }
      const assembled = firstLine ? [firstLine, omitMarker, ...pickedTail] : [omitMarker, ...pickedTail];
      histBlock = `<CONVERSATION_HISTORY>\n${assembled.join('\n')}\n</CONVERSATION_HISTORY>`;
    }
  }

  const parts = [sysBlock, histBlock, latestBlock, footer].filter(Boolean);
  return { prompt: `${parts.join('\n\n')}\n`, system: sysText, latest: latestText };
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

function readPipe(pipe, stopped, append, overflow) {
  const decoder = new StringDecoder('utf8');
  let bytes = 0;
  pipe?.on('data', chunk => {
    if (stopped()) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > 2 * 1024 * 1024) return overflow();
    const text = decoder.write(buf);
    if (text) append(text);
  });
  return () => {
    const tail = decoder.end();
    if (tail && !stopped()) append(tail);
  };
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
    }, timeoutMs);

    const makeAuthErr = () => {
      const err = new Error('agy CLI 需要重新登录认证（检测到 OAuth 登录等待，已中止以防连续弹窗）');
      err.partialText = stdout.trim();
      err.code = 'AGY_AUTH_REQUIRED';
      err.diagnostics = { httpStatus: 401, errorType: 'agy_auth_required', errorCode: '401', errorMessage: 'agy CLI 登录已过期，需重新登录' };
      return err;
    };

    function fail(err) {
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      reject(err);
    }
    const overflow = () => fail(Object.assign(new Error('agy CLI 输出超过 2 MiB'), { partialText: stdout.trim() }));
    const endOut = readPipe(child.stdout, () => settled, text => {
      stdout += text;
      if (AGY_AUTH_RE.test(stdout)) return fail(makeAuthErr());
      if (typeof onDelta === 'function') onDelta(text);
    }, overflow);
    const endErr = readPipe(child.stderr, () => settled, text => {
      stderr += text;
      if (AGY_AUTH_RE.test(stderr)) fail(makeAuthErr());
    }, overflow);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 agy CLI：${redactSensitiveText(err?.message || String(err))}`));
    });
    child.on('close', (code) => {
      endOut();
      endErr();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const reply = stdout.trim();
      if (code !== 0) {
        const detail = extractUsefulAgyError(stderr, code);
        const err = new Error(`agy CLI 返回错误（exit ${code}）：${detail}`);
        err.partialText = reply;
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
  // Windows CreateProcessW 命令行上限 32,767 字符；由 buildAgyPrompt 智能裁剪中段旧历史，确保 system 与最新工具输出绝不被截断
  const promptText = buildAgyPrompt({ system, messages, maxChars: AGY_MAX_PROMPT_CHARS });
  const effectiveTimeoutMs = Math.min(Math.max(1, Number(timeoutMs) || 55000), 90000);
  const deadline = Date.now() + effectiveTimeoutMs;
  const timeout = AbortSignal.timeout(Math.ceil(effectiveTimeoutMs));
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const args = [
    '--model', model,
    '--disable-slash-commands',
    '--output-format', 'text',
    '-p', promptText,
  ];
  const retries = Math.min(2, Math.max(0, Math.floor(Number(maxRetries ?? 2) || 0)));

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let emittedAny = false;
    try {
      signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('agy CLI 响应超时');
      const sec = Math.ceil(remaining / 1000);
      return await runAgyChatOnce({
        bin,
        args: ['--print-timeout', sec + 's', ...args],
        timeoutMs: remaining,
        sec,
        cwd,
        signal, spawnImpl,
        promptChars: promptText.length,
        onDelta: onDelta ? (t) => { emittedAny = true; onDelta(t); } : null,
      });
    } catch (err) {
      signal?.throwIfAborted();
      lastErr = err;
      const transient = isTransientNetworkError(err);
      const noRetryErr = err?.code === 'AGY_AUTH_REQUIRED' || AGY_AUTH_RE.test(String(err?.message || ''))
        || /invalid model selection|not recognized as a known model|429|RESOURCE_EXHAUSTED|quota\s*reached|credits balance|响应超时/i.test(String(err?.message || ''))
        || (!transient && /timeout/i.test(String(err?.message || '')));
      const limit = isEofError(err) ? 2 : transient || spawnImpl === spawn ? 1 : 0;
      if (attempt >= Math.min(limit, retries) || emittedAny || noRetryErr) throw err;
      await waitForRetry(attempt, signal);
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

    const overflow = () => {
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve({ ok: false, latencyMs: Date.now() - startedAt, errorMessage: 'agy models 输出超过 2 MiB' });
    };
    const endOut = readPipe(child.stdout, () => done, text => { out += text; }, overflow);
    const endErr = readPipe(child.stderr, () => done, text => { errOut += text; }, overflow);
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, latencyMs: Date.now() - startedAt, errorMessage: redactSensitiveText(err?.message || String(err)) });
    });
    child.on('close', (code) => {
      endOut();
      endErr();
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
