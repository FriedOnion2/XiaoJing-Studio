/**
 * 专用多模态视觉通道（Vision Sidecar，零外部依赖）。
 *
 * 架构分工：
 *   - 单纯看图 / 看 B 站多帧画面拼图 / 看网页配图 → 默认走 `gemini-4-hydrogen-low`；
 *   - 若主识图通道波动或限流，自动无缝降级到 `claude-sonnet-5-5-low` 兜底；
 *   - 绝不触碰工作区源码：每轮图片独立暂存到系统临时沙盒目录，读完立即彻底销毁。
 */
import { readScreenText } from './screen-ocr.mjs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { AGY_AUTH_RE, resolveAgyBinary } from './agy-cli.mjs';
import { callHttpAdapter, normalizeProtocol, stripReasoningTags } from './api-adapters.mjs';
import { resolveRoleTarget } from './capability-router.mjs';
import { assertSafePublicUrl, ensureDomesticNoProxy, safeFetchPublic } from './web-explore.mjs';
import { extractHtmlImageUrls, readResponseBytesLimited } from './http-utils.mjs';
export { extractHtmlImageUrls } from './http-utils.mjs';
import { redactSensitiveText } from './trace.mjs';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function normalizeMediaUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  return s;
}

function guessExtFromUrl(url) {
  const m = /\.(png|jpe?g|webp|gif)(?:[?#]|$)/i.exec(String(url || ''));
  if (!m) return '.jpg';
  const e = m[1].toLowerCase();
  return e === 'jpeg' ? '.jpg' : `.${e}`;
}

function sniffImageMagic(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { ext: '.gif', mime: 'image/gif' };
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}


export function createVisionEngine({ configStore, traceHub = null, budgetLedger = null, fetchImpl = globalThis.fetch, spawnImpl = spawn, lookupImpl = undefined, sharedAgyAuthState = null }) {
  const agyAuthState = sharedAgyAuthState || { blockedUntil: 0 };
  const AGY_AUTH_COOLDOWN_MS = 30 * 60 * 1000;

  function directGetBuffer(urlStr, headers = {}, timeoutMs = 12000) {
    // Windows 下腾讯 NT 图床会拒绝 Node OpenSSL 3.5 的 ClientHello，优先用系统 curl.exe (Schannel TLS) 绕过代理直连
    if (process.platform === 'win32') {
      return new Promise((resolve, reject) => {
        const args = ['--noproxy', '*', '-sS', '-L', '--max-time', String(Math.max(4, Math.ceil(timeoutMs / 1000))), '--max-filesize', String(MAX_IMAGE_BYTES)];
        for (const [k, v] of Object.entries(headers || {})) {
          if (v) args.push('-H', `${k}: ${String(v).replace(/[\r\n]/g, ' ')}`);
        }
        args.push('--', urlStr);
        const child = spawnImpl('curl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        if (!child || !child.stdout) return reject(new Error('curl unavailable'));
        const chunks = [];
        let total = 0;
        let errText = '';
        const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('curl image timeout')); }, timeoutMs + 2000);
        child.stdout.on('data', (c) => {
          total += c.length;
          if (total > MAX_IMAGE_BYTES) { try { child.kill(); } catch {}; return; }
          chunks.push(c);
        });
        child.stderr?.on('data', (c) => { errText += c.toString('utf8'); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0 && chunks.length) resolve({ ct: '', buf: Buffer.concat(chunks) });
          else reject(new Error(errText.trim().slice(0, 120) || `curl exit ${code}`));
        });
      });
    }
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(u, { headers, timeout: timeoutMs }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > MAX_IMAGE_BYTES) { req.destroy(new Error('image too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ ct: String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), buf: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('direct image download timeout')));
      req.on('error', reject);
    });
  }

  async function downloadImageToDir(rawUrl, destDir, idx, headers = {}) {
    const cleanUrl = normalizeMediaUrl(rawUrl);
    if (!cleanUrl) return null;
    ensureDomesticNoProxy();
    await assertSafePublicUrl(cleanUrl, { lookupImpl });
    const reqHeaders = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ...headers,
    };
    const saveBuf = (buf, ct) => {
      if (!buf.length) return null;
      const magic = sniffImageMagic(buf);
      if (!magic && ct && !ct.startsWith('image/') && !/\.(?:png|jpe?g|webp|gif)(?:[?#]|$)/i.test(cleanUrl)) return null;
      const ext = magic?.ext || EXT_BY_MIME[ct] || (ct.startsWith('image/') ? '.jpg' : guessExtFromUrl(cleanUrl));
      const name = `img-${idx}${ext}`;
      fs.writeFileSync(path.join(destDir, name), buf);
      return { name, mime: magic?.mime || MIME_BY_EXT[ext] || 'image/jpeg', base64: buf.toString('base64') };
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { res } = await safeFetchPublic(cleanUrl, {
          fetchImpl,
          lookupImpl,
          timeoutMs: 12000,
          headers: reqHeaders,
        });
        if (!res.ok) {
          if (attempt === 0 && (res.status >= 500 || res.status === 429)) {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          return null;
        }
        const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const buf = await readResponseBytesLimited(res, MAX_IMAGE_BYTES);
        return saveBuf(buf, ct);
      } catch (err) {
        // 腾讯/国内图床经由代理发生 TLS 断开时，自动用原生 node:https 绕过代理直连兜底
        if (fetchImpl === globalThis.fetch && /qq\.com|qpic\.cn|hdslb\.com|TLS|socket disconnected/i.test(`${cleanUrl} ${err?.cause?.message || err?.message || ''}`)) {
          try {
            const direct = await directGetBuffer(cleanUrl, reqHeaders, 12000);
            const saved = saveBuf(direct.buf, direct.ct);
            if (saved) return saved;
          } catch {}
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  function stageDataUrlToDir(dataUrl, destDir, idx) {
    const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
    if (!m) return null;
    const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
    const cleanB64 = m[2].replace(/\s+/g, '');
    const buf = Buffer.from(cleanB64, 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
    const name = `upload-${idx}${EXT_BY_MIME[mime] || '.png'}`;
    if (destDir) fs.writeFileSync(path.join(destDir, name), buf);
    return { name, mime, base64: cleanB64 };
  }

  function callAgyVisionOnce({ signal, bin, model, cwd, promptText, timeoutMs = 45000 }) {
    const sec = Math.max(15, Math.round(timeoutMs / 1000));
    const args = ['--model', model, '--disable-slash-commands', '--output-format', 'text', '--print-timeout', `${sec}s`, '-p', promptText];
    return new Promise((resolve, reject) => {
      let out = '';
      let errOut = '';
      let done = false;
      const child = spawnImpl(bin, args, { signal, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill(); } catch {}
        reject(new Error(`视觉模型超时 (>${sec}s)`));
      }, timeoutMs);
      const makeAuthErr = () => {
        agyAuthState.blockedUntil = Date.now() + AGY_AUTH_COOLDOWN_MS;
        const err = new Error('agy CLI 登录凭据已过期（已中止识图防弹窗）');
        err.code = 'AGY_AUTH_REQUIRED';
        return err;
      };
      child.stdout?.on('data', (c) => {
        out += c.toString('utf8');
        if (!done && AGY_AUTH_RE.test(`${out}\n${errOut}`)) {
          done = true; clearTimeout(timer);
          try { child.kill(); } catch {}
          reject(makeAuthErr());
        }
      });
      child.stderr?.on('data', (c) => {
        errOut += c.toString('utf8');
        if (!done && AGY_AUTH_RE.test(`${out}\n${errOut}`)) {
          done = true; clearTimeout(timer);
          try { child.kill(); } catch {}
          reject(makeAuthErr());
        }
      });
      child.on('error', (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const text = out.trim();
        if (code !== 0 && !text) {
          if (AGY_AUTH_RE.test(errOut)) return reject(makeAuthErr());
          return reject(new Error(redactSensitiveText(errOut.trim().slice(-300) || `exit ${code}`)));
        }
        resolve(text);
      });
    });
  }

  async function callVisionTarget({ signal, target, staged, stageDir, prompt, channel }) {
    const budgetChannel = channel === 'system' ? 'direct' : channel;
    const gate = budgetLedger?.checkGate?.(budgetChannel);
    if (gate?.blocked) {
      const err = new Error(`预算硬上限已拦截识图：${gate.reasons.join('；')}`);
      err.budgetBlocked = true;
      throw err;
    }
    const { provider, apiKey, mode } = target;
    if (mode === 'agy-cli' || provider?.transport === 'agy-cli') {
      if (!stageDir) return '';
      if (Date.now() < (agyAuthState.blockedUntil || 0)) {
        const err = new Error('agy CLI 登录凭据已过期（识图冷却熔断中，防连续弹窗）');
        err.code = 'AGY_AUTH_REQUIRED';
        throw err;
      }
      const resolved = resolveAgyBinary(provider?.cliPath || '');
      if (!resolved.found && spawnImpl === spawn) throw new Error('agy_not_found');
      const fullPrompt = `请调用文件读取工具查看当前目录下的图片文件：${staged.map((s) => s.name).join('、')}。\n${prompt}\n要求：只输出你实际看到的客观描述，不要输出文件路径或链接，不要编造看不清的细节。`;
      return callAgyVisionOnce({ signal, bin: resolved.bin || 'agy', model: provider.model, cwd: stageDir, promptText: fullPrompt, timeoutMs: Number(provider.timeoutMs || 45000) });
    }
    const base = String(provider.baseURL || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) throw new Error('识图外部 API baseURL 无效');
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base);
    if (!apiKey && !isLocal) throw new Error('识图外部 API 尚未配置 API Key');
    const protocol = normalizeProtocol(provider.protocol || provider.transport, base);
    const out = await callHttpAdapter({
      provider: { ...provider, protocol },
      apiKey,
      system: '',
      messages: [{ role: 'user', content: `${prompt}\n要求：只输出你实际看到的客观描述，不要编造看不清的细节。`, images: staged }],
      temperature: 0.2,
      maxTokens: Number(provider.maxTokens || 600),
      stream: false,
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.max(5000, Number(provider.timeoutMs || 45000)))]),
      fetchImpl,
    });
    const pt = Number(out.usage?.prompt_tokens || 300);
    const ct = Number(out.usage?.completion_tokens || Math.ceil((out.text || '').length * 0.7));
    const costCNY = (pt / 1_000_000) * Number(provider.inputPricePer1MCNY || 0) + (ct / 1_000_000) * Number(provider.outputPricePer1MCNY || 0);
    budgetLedger?.record?.({ channel: channel === 'system' ? 'direct' : channel, role: 'vision', promptTokens: pt, completionTokens: ct, costCNY });
    return stripReasoningTags(out.text).text;
  }

  async function describeImages({
    urls = [],
    dataUrls = [], memoryOnly = false,
    localFiles = [],
    headers = {},
    prompt = '请客观简洁地描述这些图片里的核心画面、文字内容、人物/角色、表情梗或关键信息（纯文本，不要用 Markdown 符号，控制在 220 字内）。',
    model = '',
    fallbackModel = '',
    role = 'vision',
    signal,
    channel = 'system',
    correlationId = '',
  } = {}) {
    const cfg = configStore.load();
    if (cfg.vision?.enabled === false) return { ok: false, count: 0, description: '', reason: 'vision_disabled' };

    const primary = resolveRoleTarget(configStore, role);
    if (model) primary.provider = { ...primary.provider, model: String(model).trim() };
    const targets = [primary];
    if (role === 'vision') {
      const fb = resolveRoleTarget(configStore, 'vision_fallback');
      if (fallbackModel) fb.provider = { ...fb.provider, model: String(fallbackModel).trim() };
      if (fb.provider?.model && (fb.mode !== primary.mode || fb.provider.model !== primary.provider?.model || fb.provider.baseURL !== primary.provider?.baseURL)) {
        targets.push(fb);
      }
    }

    if (memoryOnly && (localFiles?.length || urls?.length)) throw new Error('内存模式仅接受内联图片');
    const stageDir = memoryOnly ? null : fs.mkdtempSync(path.join(os.tmpdir(), `xj-vis-${crypto.randomBytes(2).toString('hex')}-`));
    try {
      const staged = [];
      let idx = 1;
      for (const f of (localFiles || []).slice(0, 4)) {
        if (!f) continue;
        try {
          const st = fs.statSync(f);
          if (!st.isFile() || !st.size || st.size > MAX_IMAGE_BYTES) continue;
          const buf = fs.readFileSync(f);
          const magic = sniffImageMagic(buf);
          if (!magic) continue;
          const name = `local-${idx}${magic.ext}`;
          fs.writeFileSync(path.join(stageDir, name), buf);
          staged.push({ name, mime: magic.mime, base64: buf.toString('base64') });
          idx += 1;
        } catch {}
      }
      for (const du of (dataUrls || []).slice(0, 4)) {
        if (staged.length >= 4) break;
        const item = stageDataUrlToDir(du, stageDir, idx);
        if (item) { staged.push(item); idx += 1; }
      }
      let downloadErr = '';
      for (const u of (urls || []).slice(0, 4)) {
        if (staged.length >= 4) break;
        try {
          const item = await downloadImageToDir(u, stageDir, idx, headers);
          if (item) { staged.push(item); idx += 1; }
        } catch (err) {
          downloadErr = String(err?.cause?.message || err?.message || err || '').slice(0, 140);
        }
      }

      if (!staged.length) return { ok: false, count: 0, description: '', reason: 'no_valid_images', ...(downloadErr ? { error: downloadErr } : {}) };

      let usedModel = primary.provider?.model || '';
      let description = '';
      let lastErr = null;
      for (const t of targets) {
        try {
          signal?.throwIfAborted();
          usedModel = t.provider?.model || usedModel;
          description = await callVisionTarget({ signal, target: t, staged, stageDir, prompt, channel });
          if (description) break;
        } catch (err) {
          signal?.throwIfAborted();
          lastErr = err;
          if (err?.budgetBlocked) break;
        }
      }

      if (!description && memoryOnly && process.platform === 'win32' && !lastErr?.budgetBlocked &&
          targets.some(t => t.mode === 'agy-cli' || t.provider?.transport === 'agy-cli')) {
        signal?.throwIfAborted();
        usedModel = 'Windows OCR';
        const text = await readScreenText(staged.at(-1).base64, signal);
        if (text) description = '仅识别到屏幕文字，无法判断图像内容：' + text;
        else lastErr = new Error('未识别到屏幕文字，图像分析需要支持内联图片的视觉接口');
      }
      if (!description) {
        traceHub?.record({ correlationId, channel, stage: 'info', level: 'warn', summary: `视觉读图降级：${String(lastErr?.message || '空结果').slice(0, 120)}` });
        return { ok: false, count: staged.length, description: '', error: String(lastErr?.message || ''), reason: lastErr?.message === 'agy_not_found' ? 'agy_not_found' : '' };
      }

      const cleanDesc = description
        .replace(/\[[^\]]+\]\(file:\/\/\/[^)]+\)/gi, '')
        .replace(/\*\*/g, '')
        .trim()
        .slice(0, 800);
      traceHub?.record({
        correlationId,
        channel,
        stage: 'recall',
        summary: `视觉通道 (${usedModel}) 看懂 ${staged.length} 张图（${cleanDesc.length}字）`,
      });
      return { ok: true, model: usedModel, count: staged.length, description: cleanDesc };
    } finally {
      if (stageDir) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  return { describeImages };
}
