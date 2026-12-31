/**
 * Ego Lite 多步交互探索 + 截图视觉读图模块（方向 1 & 方向 4）。
 *
 * 严格遵循 ego-browser v2.2.1 官方 Skill 规范与安全边界：
 *   1. 支持多步探索：打开网页 → 滚动加载评论/长文 → 点击只读“展开”按钮 → 提取 page.snapshot() 与正文 → 可选顺链点开 1 条高价值参考链接；
 *   2. 严守反绕过底线：遇到登录墙、验证码或人机校验立刻停止并返回 `needsHuman: true`，绝不尝试绕过或破解；
 *   3. 截图通过 Chromium 标准 CDP `Page.captureScreenshot` 落盘到 explore-cache/shots/，并自动走两阶段摘要落盘；
 *   4. 视觉读图支持多模态 OpenAI 兼容接口（base64 image_url）或官方 agy CLI，不依赖额外 npm 包。
 */
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafePublicUrl, findEgoBrowser } from './web-explore.mjs';
import { isAgyCliProvider } from './llm.mjs';
import { runAgyChat } from './agy-cli.mjs';

const MARKER = '__XJ_EGO_INTERACTIVE__';

export function buildEgoInteractiveScript({ url, scrollSteps = 3, followOneLink = false, followLinks = 0, screenshotPath = '', waitMs = 2500 }) {
  const steps = Math.max(0, Math.min(12, Number(scrollSteps) || 0));
  const followBudget = Math.max(0, Math.min(3, Number(followLinks) || (followOneLink ? 1 : 0)));
  const pause = Math.max(600, Math.min(6000, Number(waitMs) || 2500));
  return [
    `const fs = await import("node:fs");`,
    `const task = await taskSpace("xj-explore-" + Date.now());`,
    `const out = { ok: false, url: ${JSON.stringify(url)}, needsHuman: false, reason: "", title: "", text: "", snapshot: "", links: [], followed: null, followedList: [], screenshotSaved: false };`,
    `try {`,
    `  const page = task.page("p1");`,
    `  await page.goto(${JSON.stringify(url)});`,
    `  await new Promise((r) => setTimeout(r, ${pause}));`,
    `  out.finalUrl = await page.evaluate(() => location.href);`,
    `  const gate = await page.evaluate(() => {`,
    `    const t = (document.body?.innerText || "").slice(0, 2000);`,
    `    const blocked = /captcha|verify you are human|人机验证|安全验证|拖动滑块|请先登录以查看/i.test(t) && t.length < 900;`,
    `    return { blocked, sample: t.slice(0, 200) };`,
    `  });`,
    `  if (gate.blocked) {`,
    `    out.needsHuman = true;`,
    `    out.reason = "页面触发人机校验或登录墙，已停止自动探索并交回人工处理";`,
    `  } else {`,
    `    for (let i = 0; i < ${steps}; i += 1) {`,
    `      try { await page.mouse.wheel(0, 900, { label: "Scroll down to load content" }); } catch {}`,
    `      await new Promise((r) => setTimeout(r, 900));`,
    `    }`,
    `    await page.evaluate(() => {`,
    `      const btns = [...document.querySelectorAll("button, a, span")];`,
    `      let clicked = 0;`,
    `      for (const el of btns) {`,
    `        const tx = (el.textContent || "").trim();`,
    `        if (/^(展开|展开全文|展开更多|查看更多|Show more|Read more)$/i.test(tx) && el.offsetParent !== null) {`,
    `          try { el.click(); clicked += 1; } catch {}`,
    `          if (clicked >= 2) break;`,
    `        }`,
    `      }`,
    `    });`,
    `    await new Promise((r) => setTimeout(r, 700));`,
    `    const extracted = await page.evaluate(() => {`,
    `      const links = []; const seen = new Set();`,
    `      for (const a of document.querySelectorAll("a[href]")) {`,
    `        const text = (a.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 80);`,
    `        const href = a.href || "";`,
    `        if (text.length < 6 || !/^https?:\\/\\//i.test(href) || seen.has(href)) continue;`,
    `        seen.add(href); links.push({ text, url: href });`,
    `        if (links.length >= 24) break;`,
    `      }`,
    `      return { title: document.title || "", text: (document.body?.innerText || "").slice(0, 28000), links };`,
    `    });`,
    `    out.title = extracted.title; out.text = extracted.text; out.links = extracted.links;`,
    `    try { const snap = await page.snapshot(); out.snapshot = String(typeof snap === "string" ? snap : JSON.stringify(snap)).slice(0, 8000); } catch {}`,
    screenshotPath ? [
      `    try {`,
      `      const shot = await page.cdp("Page.captureScreenshot", { format: "png" });`,
      `      if (shot?.data) { fs.writeFileSync(${JSON.stringify(screenshotPath)}, Buffer.from(shot.data, "base64")); out.screenshotSaved = true; }`,
      `    } catch {}`,
    ].join('\n') : '',
    followBudget > 0 ? [
      `    const nextLinks = extracted.links.filter((l) => {`,
      `      try {`,
      `        const u = new URL(l.url);`,
      `        const h = u.hostname.toLowerCase();`,
      `        if (u.protocol !== "http:" && u.protocol !== "https:") return false;`,
      `        if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(?:127\\.|10\\.|192\\.168\\.|169\\.254\\.|0\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)/.test(h) || h.includes(":")) return false;`,
      `        if (u.username || u.password || u.origin !== new URL(${JSON.stringify(url)}).origin) return false;`,
      `        return l.url !== ${JSON.stringify(url)} && !/login|signin|passport|logout/i.test(l.url);`,
      `      } catch { return false; }`,
      `    }).slice(0, ${followBudget});`,
      `    for (const nextLink of nextLinks) {`,
      `      try {`,
      `        await page.goto(nextLink.url);`,
      `        await new Promise((r) => setTimeout(r, 2000));`,
      `        const sub = await page.evaluate(() => ({ title: document.title || "", text: (document.body?.innerText || "").slice(0, 9000) }));`,
      `        if (/captcha|verify you are human|人机验证|安全验证|拖动滑块|请先登录以查看/i.test(sub.text) && sub.text.length < 900) { out.needsHuman = true; out.reason = "后续页面需要人工验证"; break; }`,
      `        const fItem = { url: nextLink.url, title: sub.title, text: sub.text };`,
      `        out.followedList.push(fItem);`,
      `        if (!out.followed) out.followed = fItem;`,
      `      } catch {}`,
      `    }`,
    ].join('\n') : '',
    `    out.ok = true;`,
    `  }`,
    `} finally {`,
    `  try { await task.finish({ keep: [] }); } catch {}`,
    `}`,
    `console.log(${JSON.stringify(MARKER)} + JSON.stringify(out));`,
  ].filter(Boolean).join('\n');
}

export function createEgoExplorer({
  exploreCache,
  llmEngine,
  visionEngine = null,
  configStore,
  traceHub,
  humanVerify = null,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  lookupImpl = dns.lookup,
}) {
  async function exploreInteractive({
    url,
    scrollSteps = 3,
    followOneLink = false,
    followLinks = 0,
    captureScreenshot = true,
    waitMs = 2500,
    timeoutMs = 90000,
    guard,
  } = {}) {
    guard?.assertTarget(url);
    const safeUrl = await assertSafePublicUrl(url, { lookupImpl });
    guard?.assertTarget(safeUrl.href);
    const egoBin = findEgoBrowser();
    if (!egoBin && spawnImpl === spawn) {
      throw new Error('未检测到本机 ego-browser.exe');
    }

    const shotMeta = captureScreenshot ? exploreCache.nextScreenshotPath(safeUrl.hostname) : null;
    const script = buildEgoInteractiveScript({
      url: safeUrl.href,
      scrollSteps,
      followOneLink: !guard && followOneLink,
      followLinks: guard ? 0 : followLinks,
      screenshotPath: shotMeta?.fullPath || '',
      waitMs,
    });

    const rawResult = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawnImpl(egoBin || 'ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        reject(new Error('Ego Lite 多步探索超时'));
      }, Math.max(12000, Number(timeoutMs) || 90000));

      child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`启动 ego-browser 失败：${err.message}`));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const combined = `${stdout}\n${stderr}`;
        const idx = combined.lastIndexOf(MARKER);
        if (idx >= 0) {
          const line = combined.slice(idx + MARKER.length).split(/\r?\n/)[0];
          try { return resolve(JSON.parse(line)); } catch {}
        }
        reject(new Error(`ego-browser 退出 (${code})：${(stderr || stdout).trim().slice(0, 200)}`));
      });
      try { child.stdin?.write(`${script}\n`, 'utf8'); child.stdin?.end(); } catch {}
    });

    if (guard) {
      try {
        Object.assign(rawResult, guard.filterResult(rawResult));
        // The child has no access to live settings. Only the parent may pick
        // another page, after the previous result has been checked.
        const limit = Math.min(3, Math.max(0, Number(followLinks) || (followOneLink ? 1 : 0)));
        const visited = new Set([safeUrl.href, rawResult.finalUrl]);
        const followed = [];
        for (const link of rawResult.links || []) {
          if (rawResult.needsHuman || followed.length >= limit) break;
          let target;
          try { target = new URL(link.url); } catch { continue; }
          if (target.origin !== safeUrl.origin || target.username || target.password || visited.has(target.href) ||
              /login|signin|passport|logout/i.test(target.href) || !guard.snapshot()(link)) continue;
          visited.add(target.href);
          const sub = await exploreInteractive({ url: target.href, guard, captureScreenshot: false,
            scrollSteps: 0, waitMs, timeoutMs });
          guard.assertTarget(rawResult);
          if (sub.needsHuman) break;
          if (sub.ok) followed.push({ title: sub.digest.title, url: sub.digest.url,
            text: sub.digest.excerpt || sub.digest.coreSummary || '' });
        }
        rawResult.followedList = followed.filter(guard.snapshot());
        rawResult.followed = rawResult.followedList[0] || null;
        Object.assign(rawResult, guard.filterResult(rawResult));
      } catch (err) {
        if (rawResult.screenshotSaved && shotMeta?.fullPath) {
          try { fs.unlinkSync(shotMeta.fullPath); } catch {}
        }
        throw err;
      }
    }
    if (rawResult.needsHuman) {
      traceHub?.record({ channel: 'system', stage: 'filtered', level: 'warn', summary: `Ego 探索遇人工门禁：${rawResult.reason}` });
      humanVerify?.recordStudioNeedHuman?.({ url: safeUrl.href, title: rawResult.title || safeUrl.hostname, reason: rawResult.reason, reasonCode: 'captcha' });
      return { ok: false, needsHuman: true, reason: rawResult.reason, url: safeUrl.href };
    }

    const followedItems = Array.isArray(rawResult.followedList) && rawResult.followedList.length
      ? rawResult.followedList
      : (rawResult.followed ? [rawResult.followed] : []);
    const combinedText = [
      rawResult.text || '',
      ...followedItems.map((f) => `\n\n--- 顺链延伸阅读：${f.title} (${f.url}) ---\n${f.text}`),
    ].join('');

    const digest = exploreCache.spillAndSummarize({
      title: rawResult.title || safeUrl.hostname,
      url: safeUrl.href,
      source: 'ego_interactive',
      rawText: combinedText,
      snapshotText: rawResult.snapshot || '',
      links: rawResult.links || [],
      screenshot: rawResult.screenshotSaved ? shotMeta : null,
      meta: { scrollSteps, followedUrl: rawResult.followed?.url || '' },
    });

    traceHub?.record({
      channel: 'system',
      stage: 'info',
      summary: `Ego 多步探索完成：${digest.title.slice(0, 32)}（省 ${digest.savedPct}% 上下文${digest.screenshotUrl ? ' · 已截图' : ''}）`,
    });
    return { ok: true, digest, followed: rawResult.followed ? { title: rawResult.followed.title, url: rawResult.followed.url } : null };
  }

  /** 视觉多模态读图：优先走统一识图引擎（支持独立外部 API 或 agy CLI），也可指定特定通道 */
  async function analyzeScreenshot({ screenshotFilename, question = '请用小鲸的口吻简洁描述这张网页截图里最重要的画面、文字或图表要点。', providerId = '' } = {}) {
    const bytes = exploreCache.readScreenshot(screenshotFilename);
    if (!bytes) throw new Error('找不到指定的截图文件');
    const fullPath = path.join(exploreCache.shotsDir, screenshotFilename);
    if (!providerId && visionEngine?.describeImages) {
      const vis = await visionEngine.describeImages({ localFiles: [fullPath], prompt: question, channel: 'system' });
      if (vis?.ok) return { ok: true, mode: 'vision_slot', model: vis.model, analysis: vis.description };
      return { ok: false, mode: 'vision_slot', error: vis?.error || vis?.reason || '识图接口未返回结果' };
    }
    const { provider, apiKey } = llmEngine.resolveProvider(providerId);

    if (isAgyCliProvider(provider)) {
      const cfg = configStore.load();
      const visProvider = { ...provider, model: String(cfg.vision?.model || 'gemini-4-hydrogen-low') };
      const res = await runAgyChat({
        provider: visProvider,
        system: '你是小鲸。请基于给定本地截图文件进行只读视觉理解，直接说重点，不要修改任何文件。',
        messages: [{ role: 'user', content: `请读取本地图片文件 ${fullPath}，并回答：${question}` }],
        timeoutMs: 90000,
      });
      return { ok: true, mode: 'agy_cli_vision', model: visProvider.model, analysis: res.text };
    }

    if (!provider.supportsVision) {
      return {
        ok: false,
        mode: 'unsupported',
        error: `当前通道「${provider.name}」未标记支持视觉读图；可切到 Antigravity 官方 CLI 或支持多模态的通道。`,
      };
    }

    const base = String(provider.baseURL || '').replace(/\/+$/, '');
    const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model: provider.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: question }, { type: 'image_url', image_url: { url: dataUrl } }] }],
        max_tokens: 800,
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) throw new Error(`视觉模型接口 HTTP ${res.status}`);
    const j = await res.json();
    return { ok: true, mode: 'openai_vision', model: provider.model, analysis: String(j?.choices?.[0]?.message?.content || '') };
  }

  return { exploreInteractive, analyzeScreenshot };
}
