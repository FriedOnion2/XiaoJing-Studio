/**
 * 零依赖局部裁剪工具（基于本机 Chromium / ego-browser 离屏 Canvas）：
 *   - 接收 Gemini/VLM 标准归一化坐标 box_2d = [ymin, xmin, ymax, xmax]（0..1000）；
 *   - 支持 PNG / JPEG / WebP / GIF，裁剪失败时返回 null 由调用方自动回退原图。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findEgoBrowser } from './web-explore.mjs';

const MARKER = '__XJ_CROP_RES__';

export function parseBox2d(raw) {
  let parts = null;
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    const nums = raw.match(/\d+(?:\.\d+)?/g);
    if (nums && nums.length === 4) parts = nums;
  }
  if (!parts || parts.length !== 4) return null;
  const nums = parts.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const ymin = Math.max(0, Math.min(1000, Math.round(nums[0])));
  const xmin = Math.max(0, Math.min(1000, Math.round(nums[1])));
  const ymax = Math.max(0, Math.min(1000, Math.round(nums[2])));
  const xmax = Math.max(0, Math.min(1000, Math.round(nums[3])));
  const h = ymax - ymin;
  const w = xmax - xmin;
  if (h < 40 || w < 40) return null;
  if (h * w >= 920000) return null;
  return [ymin, xmin, ymax, xmax];
}

export function buildEgoCropScript({ dataUrl, box2d }) {
  const [ymin, xmin, ymax, xmax] = box2d;
  return [
    `const task = await taskSpace("xj-crop-" + Date.now());`,
    `let out = { ok: false, dataUrl: "" };`,
    `try {`,
    `  const page = task.page("p1");`,
    `  await page.goto("about:blank");`,
    `  out = await page.evaluate(async () => {`,
    `    const src = ${JSON.stringify(dataUrl)};`,
    `    const box = ${JSON.stringify([ymin, xmin, ymax, xmax])};`,
    `    const img = new Image();`,
    `    await new Promise((resolve, reject) => {`,
    `      img.onload = resolve;`,
    `      img.onerror = () => reject(new Error("img_decode_error"));`,
    `      img.src = src;`,
    `    });`,
    `    const w = img.naturalWidth || img.width;`,
    `    const h = img.naturalHeight || img.height;`,
    `    if (!w || !h) return { ok: false, dataUrl: "" };`,
    `    const sx = Math.max(0, Math.floor((box[1] / 1000) * w));`,
    `    const sy = Math.max(0, Math.floor((box[0] / 1000) * h));`,
    `    const sw = Math.max(16, Math.min(w - sx, Math.round(((box[3] - box[1]) / 1000) * w)));`,
    `    const sh = Math.max(16, Math.min(h - sy, Math.round(((box[2] - box[0]) / 1000) * h)));`,
    `    const canvas = document.createElement("canvas");`,
    `    canvas.width = sw;`,
    `    canvas.height = sh;`,
    `    const ctx = canvas.getContext("2d");`,
    `    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);`,
    `    return { ok: true, width: sw, height: sh, dataUrl: canvas.toDataURL("image/png") };`,
    `  });`,
    `} catch {} finally {`,
    `  try { await task.finish({ keep: [] }); } catch {}`,
    `}`,
    `console.log(${JSON.stringify(MARKER)} + JSON.stringify(out));`,
  ].join('\n');
}

export async function cropImageByBox({
  bytes,
  mime = 'image/png',
  box2d,
  egoBin = '',
  spawnImpl = spawn,
  timeoutMs = 15000,
} = {}) {
  const box = parseBox2d(box2d);
  if (!box || !Buffer.isBuffer(bytes) || !bytes.length) return null;
  const bin = egoBin || (spawnImpl === spawn ? findEgoBrowser() : 'ego-browser');
  if (!bin) return null;

  const srcDataUrl = `data:${mime || 'image/png'};base64,${bytes.toString('base64')}`;
  const script = buildEgoCropScript({ dataUrl: srcDataUrl, box2d: box });

  const parsed = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawnImpl(bin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve(null);
    }, Math.max(4000, Number(timeoutMs) || 15000));

    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', () => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(null); }
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const combined = `${stdout}\n${stderr}`;
      const idx = combined.lastIndexOf(MARKER);
      if (idx < 0) return resolve(null);
      const line = combined.slice(idx + MARKER.length).split(/\r?\n/)[0];
      try { resolve(JSON.parse(line)); } catch { resolve(null); }
    });
    try { child.stdin?.write(`${script}\n`, 'utf8'); child.stdin?.end(); } catch {}
  });

  if (!parsed?.ok || typeof parsed.dataUrl !== 'string') return null;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(parsed.dataUrl);
  if (!m) return null;
  return {
    字节: Buffer.from(m[2].replace(/\s+/g, ''), 'base64'),
    类型: m[1].toLowerCase(),
    box2d: box,
    width: parsed.width || 0,
    height: parsed.height || 0,
  };
}

export async function searchGoogleLensWithEgo({
  bytes,
  mime = 'image/png',
  egoBin = '',
  spawnImpl = spawn,
  timeoutMs = 22000,
} = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return { ok: false, results: [] };
  const bin = egoBin || (spawnImpl === spawn ? findEgoBrowser() : 'ego-browser');
  if (!bin) return { ok: false, results: [] };

  const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : mime.includes('gif') ? '.gif' : '.jpg';
  const tmpFile = path.join(os.tmpdir(), `xj-lens-${Date.now()}-${crypto.randomBytes(2).toString('hex')}${ext}`);
  fs.writeFileSync(tmpFile, bytes);

  const marker = '__XJ_LENS_RES__';
  const script = [
    `const task = await taskSpace("xj-lens-" + Date.now());`,
    `let out = { ok: false, needsHuman: false, links: [] };`,
    `try {`,
    `  const page = task.page("p1");`,
    `  await page.goto("https://images.google.com/");`,
    `  await new Promise((r) => setTimeout(r, 1500));`,
    `  await page.evaluate(() => {`,
    `    const el = document.querySelector('[aria-label="Search by image"]') || document.querySelector('[aria-label*="按图"]');`,
    `    if (el) el.click();`,
    `  });`,
    `  await new Promise((r) => setTimeout(r, 1200));`,
    `  const doc = await page.cdp("DOM.getDocument", { depth: -1 });`,
    `  const q = await page.cdp("DOM.querySelector", { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });`,
    `  if (q?.nodeId) {`,
    `    await page.cdp("DOM.setFileInputFiles", { files: [${JSON.stringify(tmpFile)}], nodeId: q.nodeId });`,
    `    await new Promise((r) => setTimeout(r, 4200));`,
    `    const gate = await page.evaluate(() => /unusual traffic|sorry\\/index|captcha|人机验证/i.test((document.body?.innerText || '').slice(0, 800)));`,
    `    if (gate) { out.needsHuman = true; } else {`,
    `      const extract = () => page.evaluate(() => {`,
    `        const links = []; const seen = new Set();`,
    `        for (const a of document.querySelectorAll("a[href]")) {`,
    `          const href = a.href || ""; const text = (a.innerText || a.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();`,
    `          try { const h = new URL(href).hostname.toLowerCase(); if (!/^https?:\\/\\//i.test(href) || h.includes("google.") || h.includes("gstatic.") || h.includes("googleusercontent.") || seen.has(href)) continue; } catch { continue; }`,
    `          if (text.length < 2) continue;`,
    `          seen.add(href); links.push({ text: text.slice(0, 80), url: href });`,
    `          if (links.length >= 6) break;`,
    `        }`,
    `        return links;`,
    `      });`,
    `      const clickTab = (reStr) => page.evaluate(() => {`,
    `        const re = new RegExp(${JSON.stringify('^(?:Exact matches|完全匹配)$')}, 'i');`,
    `        const el = [...document.querySelectorAll("a, div[role=tab], span")].find((e) => re.test((e.innerText || "").trim()));`,
    `        if (el) { el.click(); return true; } return false;`,
    `      });`,
    `      if (await clickTab()) { await new Promise((r) => setTimeout(r, 2500)); }`,
    `      let links = await extract();`,
    `      if (!links.length) {`,
    `        const clickedVis = await page.evaluate(() => {`,
    `          const el = [...document.querySelectorAll("a, div[role=tab], span")].find((e) => /^(?:Visual matches|外观匹配)$/i.test((e.innerText || "").trim()));`,
    `          if (el) { el.click(); return true; } return false;`,
    `        });`,
    `        if (clickedVis) { await new Promise((r) => setTimeout(r, 2500)); links = await extract(); }`,
    `      }`,
    `      const blocked = await page.evaluate(() => /content guidelines|unable to process this search/i.test((document.body?.innerText || '').slice(0, 1200)));`,
    `      out.links = links; out.ok = links.length > 0; out.blockedPolicy = !out.ok && blocked;`,
    `    }`,
    `  }`,
    `} catch {} finally { try { await task.finish({ keep: [] }); } catch {} }`,
    `console.log(${JSON.stringify(marker)} + JSON.stringify(out));`,
  ].join('\n');

  try {
    const parsed = await new Promise((resolve) => {
      let stdout = ''; let stderr = ''; let settled = false;
      let child;
      try { child = spawnImpl(bin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch { return resolve(null); }
      const timer = setTimeout(() => { if (!settled) { settled = true; try { child.kill(); } catch {} resolve(null); } }, Math.max(8000, Number(timeoutMs) || 22000));
      child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(null); } });
      child.on('close', () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        const combined = `${stdout}\n${stderr}`;
        const idx = combined.lastIndexOf(marker);
        if (idx < 0) return resolve(null);
        const line = combined.slice(idx + marker.length).split(/\r?\n/)[0];
        try { resolve(JSON.parse(line)); } catch { resolve(null); }
      });
      try { child.stdin?.write(`${script}\n`, 'utf8'); child.stdin?.end(); } catch {}
    });
    if (!parsed?.ok || !Array.isArray(parsed.links)) {
      return { ok: false, needsHuman: Boolean(parsed?.needsHuman), blockedPolicy: Boolean(parsed?.blockedPolicy), results: [] };
    }
    const results = parsed.links.map((l) => {
      let host = '';
      try { host = new URL(l.url).hostname; } catch {}
      return { 引擎: 'Google Lens', 相似度: '', 标题: l.text || host || '匹配结果', 详情: host, 链接: [l.url] };
    });
    return { ok: results.length > 0, needsHuman: false, results };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}
