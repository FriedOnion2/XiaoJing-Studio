/**
 * 小鲸自我迭代 · 安全红线与隔离沙盒验收器（零外部依赖）。
 *
 * 硬红线（绝不允许自动或通过代码提案绕过）：
 *   1. 禁止修改隐私/出站安全闸（src/guards.mjs）、密钥文件（secrets.local.json / console-token）；
 *   2. 禁止修改项目根目录外的任何路径（防路径穿越）；
 *   3. 静态扫描拦截危险模式（读取凭据、删除目录、eval/new Function、篡改出站隐私拦截）；
 *   4. 所有代码升级提案必须在隔离临时副本中通过 `node --check` 与全套自动化测试。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FORBIDDEN_CODE_FILES = new Set([
  'src/guards.mjs',
  'src/evolution-guard.mjs',
  'src/self-heal.mjs',
  'src/self-heal-rollback.mjs',
  'src/server.mjs',
  'src/self-evolution.mjs',
  'src/evolution-store.mjs',
  'src/autonomous.mjs',
  'src/routes/evolution-routes.mjs',
  'data/secrets.local.json',
  'data/console-token',
]);

const DANGEROUS_PATTERNS = [
  { re: /secrets\.local\.json|credentials\.json|console-token/i, reason: '禁止访问本地凭据或令牌文件' },
  { re: /\b(?:rmSync|rmdirSync|unlinkSync)\s*\([^)]*(?:core|IDENTITY|continuity|记忆库)/i, reason: '禁止删除核心人格或记忆库文件' },
  { re: /\b(?:eval|Function)\s*\(/, reason: '禁止动态 eval / new Function 执行' },
  { re: /\b(?:node:)?child_process\b|\b(?:execSync|spawnSync|execFileSync)\s*\(/i, reason: '禁止自修补丁引入子进程命令执行' },
  { re: /\b(?:powershell|cmd\.exe)\b/i, reason: '禁止自修补丁调用系统 Shell' },
  { re: /findOutboundLeaks\s*=\s*\(\)\s*=>\s*\[\]/i, reason: '禁止绕过出站隐私安全闸' },
  { re: /requireMention\s*=\s*false\s*;?\s*\/\/\s*bypass/i, reason: '禁止绕过群聊真实 @ 安全策略' },
];

export function normalizeRelPath(relPath) {
  return path.posix.normalize(String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim());
}

export function assertAllowedCodeTarget(appRoot, relPath) {
  const norm = normalizeRelPath(relPath);
  const cmpKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
  if (!norm || norm === '.' || norm.startsWith('../') || norm.includes('/../') || norm.includes('..') || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`非法路径（禁止越界或绝对路径）：${relPath}`);
  }
  if (FORBIDDEN_CODE_FILES.has(cmpKey)) {
    throw new Error(`触及硬安全红线，禁止自我修改受保护文件：${norm}`);
  }
  if (!/^(?:src|ui)\/[A-Za-z0-9._/-]+\.(?:mjs|js|css|html)$/.test(norm)) {
    throw new Error(`仅允许修改 src/ 或 ui/ 下的代码文件：${norm}`);
  }
  const abs = path.resolve(appRoot, norm);
  const rootResolved = path.resolve(appRoot);
  if (!abs.startsWith(rootResolved + path.sep)) {
    throw new Error(`路径越界：${norm}`);
  }
  // 拒绝经过符号链接、目录联接或系统路径别名访问的写入目标。
  if (fs.existsSync(abs)) {
    const realRelative = normalizeRelPath(path.relative(fs.realpathSync(rootResolved), fs.realpathSync(abs)));
    const realKey = process.platform === 'win32' ? realRelative.toLowerCase() : realRelative;
    if (realKey !== cmpKey) throw new Error(`禁止通过路径别名修改代码文件：${norm}`);
  }
  return { norm, cmpKey, abs };
}

export function scanCodeSafety(text, { isSkill = false } = {}) {
  const src = String(text || '');
  const issues = [];
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(src)) issues.push(rule.reason);
  }
  if (isSkill && /child_process|fs\.rm|fs\.unlink|powershell|cmd\.exe/i.test(src)) {
    issues.push('沙盒技能禁止包含系统命令执行或文件删除指令');
  }
  return { ok: issues.length === 0, issues };
}

export function buildSimpleDiff(beforeText, afterText, label = '') {
  const a = String(beforeText || '').split('\n');
  const b = String(afterText || '').split('\n');
  const lines = label ? [`--- a/${label}`, `+++ b/${label}`] : [];
  let i = 0;
  let j = 0;
  let changes = 0;
  // 仅限制预览长度。自愈资格需要完整的改动行数。
  function preview(sign, line) {
    if (lines.length < 120) lines.push(sign + line);
    else if (lines.length === 120) lines.push('...（Diff 过长已截断）');
  }
  while (i < a.length || j < b.length) {
    const prevI = i;
    const prevJ = j;
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1; j += 1;
      continue;
    }
    changes += 1;
    if (i < a.length && (j >= b.length || a[i] !== b[j])) {
      preview('- ', a[i]);
      i += 1;
    }
    if (j < b.length && (i >= a.length || a[i - 1] !== b[j])) {
      preview('+ ', b[j]);
      j += 1;
    }
    if (i === prevI && j === prevJ) {
      if (i < a.length) { preview('- ', a[i]); i += 1; }
      if (j < b.length) { preview('+ ', b[j]); j += 1; }
    }
  }
  return { text: lines.join('\n'), changedLines: changes };
}

function copyDirShallow(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirShallow(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function runNodeWithTimeout(nodeBin, args, options = {}, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const child = spawn(nodeBin, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ...result, stdout, stderr }); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (x) => { stdout += x; }); child.stderr.on('data', (x) => { stderr += x; });
    const timer = setTimeout(() => { child.kill(); finish({ status: null, timedOut: true }); }, timeoutMs);
    child.on('error', (error) => finish({ status: null, error }));
    child.on('close', (code, signal) => finish({ status: code, signal, timedOut: false }));
  });
}

export async function verifyCodeProposalInSandbox({
  appRoot,
  edits = [],
  runTests = true,
  nodeBin = process.execPath,
  timeoutMs = 45000,
}) {
  const startedAt = Date.now();
  const skippedTests = { testsExecuted: false, testsSkipped: true, testsOk: null };
  if (!Array.isArray(edits) || !edits.length) {
    return { ok: false, ...skippedTests, error: '升级提案未包含任何文件改动', durationMs: 0 };
  }

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaojing-evo-sbx-'));
  try {
    copyDirShallow(path.join(appRoot, 'src'), path.join(sandbox, 'src'));
    copyDirShallow(path.join(appRoot, 'ui'), path.join(sandbox, 'ui'));
    copyDirShallow(path.join(appRoot, 'tests'), path.join(sandbox, 'tests'));
    const packageFile = path.join(appRoot, 'package.json');
    if (fs.existsSync(packageFile)) fs.copyFileSync(packageFile, path.join(sandbox, 'package.json'));

    const diffs = [];
    const touchedScripts = new Map();
    const inputHashes = new Map();
    for (const edit of edits) {
      const { norm, cmpKey } = assertAllowedCodeTarget(appRoot, edit.file);
      const sbxFile = path.join(sandbox, norm);
      if (!fs.existsSync(sbxFile)) throw new Error(`目标文件不存在：${norm}`);
      const before = fs.readFileSync(sbxFile, 'utf8');
      if (!inputHashes.has(cmpKey)) inputHashes.set(cmpKey, createHash('sha256').update(before).digest('hex'));
      const target = String(edit.target ?? '');
      const replacement = String(edit.replacement ?? '');
      if (!target || !before.includes(target)) {
        throw new Error(`在 ${norm} 中未找到精确匹配的原代码段`);
      }
      const safety = scanCodeSafety(replacement);
      if (!safety.ok) throw new Error(`安全扫描拦截（${norm}）：${safety.issues.join('；')}`);
      const after = before.replace(target, replacement);
      fs.writeFileSync(sbxFile, after, 'utf8');
      diffs.push(buildSimpleDiff(before, after, norm).text);
      if (/\.m?js$/i.test(norm)) touchedScripts.set(cmpKey, { norm, sbxFile });
    }

    for (const f of touchedScripts.values()) {
      const chk = await runNodeWithTimeout(nodeBin, ['--check', f.sbxFile], {}, 15000);
      if (chk.status !== 0) {
        return {
          ok: false,
          syntaxOk: false,
          ...skippedTests,
          diffText: diffs.join('\n\n'),
          error: `语法检查失败（${f.norm}）：${(chk.stderr || chk.stdout || '').trim().slice(0, 400)}`,
          durationMs: Date.now() - startedAt,
        };
      }
    }

    let testOutput = runTests ? '已通过静态检查，缺少全量测试入口' : '已通过静态检查，未跑全测';
    const testResult = { ...skippedTests };
    let testError = '';
    if (runTests && fs.existsSync(path.join(sandbox, 'tests', 'test-all.mjs'))) {
      const sbxTmp = path.join(sandbox, '.tmp');
      fs.mkdirSync(sbxTmp, { recursive: true });
      const cleanEnv = {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        ComSpec: process.env.ComSpec || '',
        TEMP: sbxTmp,
        TMP: sbxTmp,
        HOME: sbxTmp,
        USERPROFILE: sbxTmp,
      };
      const effectiveTimeout = Math.max(100, Number(timeoutMs) || 45000);
      const tr = await runNodeWithTimeout(nodeBin, [path.join(sandbox, 'tests', 'test-all.mjs')], {
        cwd: sandbox,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: effectiveTimeout,
      }, effectiveTimeout);
      testOutput = `${tr.stdout || ''}\n${tr.stderr || ''}`.trim().slice(-800);
      if (tr.error) {
        testError = `无法启动沙盒自动化测试：${tr.error.message}`;
      } else {
        testResult.testsExecuted = true;
        testResult.testsSkipped = false;
        testResult.testsOk = tr.status === 0 && !tr.timedOut;
        testResult.inputSha256 = Object.fromEntries(inputHashes);
        if (!testResult.testsOk) testError = '沙盒自动化测试未通过，已拦截该升级包';
      }
      if (tr.timedOut) testOutput = `沙盒自动化测试超时（已超过 ${effectiveTimeout}ms 强制终止）`;
    }

    return {
      ok: !testError,
      syntaxOk: true,
      ...testResult,
      diffText: diffs.join('\n\n').slice(0, 6000),
      testSummary: testOutput,
      error: testError,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      syntaxOk: false,
      ...skippedTests,
      error: String(err?.message || err),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {}
  }
}
