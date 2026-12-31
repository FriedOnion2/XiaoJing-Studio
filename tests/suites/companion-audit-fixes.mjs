import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { testConfig } from '../helpers/isolated-env.mjs';
import { APP_ROOT, createConfigStore } from '../../src/config.mjs';
import { createVersionChecker, readLocalVersion } from '../../src/version-check.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { isAllowedOutboundLocalImage } from '../../src/outbound-image.mjs';
import { createScreenWatcher } from '../../src/screen-watch.mjs';
import { createReminderService, parseChineseReminder } from '../../src/reminders.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { resolveRoleTarget } from '../../src/capability-router.mjs';
import { resetCapabilityConfig } from '../../src/capability-import.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createWatchTogetherService } from '../../src/watch-together.mjs';
import { createSystemAudioService } from '../../src/system-audio.mjs';
import { createBiliExplorer } from '../../src/bili-explore.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function registerCompanionAuditTests(test) {
  await test('磁盘升级后当前实例仍报告启动版本，仅向本机授权请求显示进程与启动时间', async () => {
    const tmp = makeTmp('xj-running-');
    testConfig(tmp);
    const initialVersion = readLocalVersion(APP_ROOT);
    const offline = async () => { throw Error('offline'); };
    const app = createXiaoJingApp({ dataDir: tmp, fetchImpl: offline });
    const checker = createVersionChecker({ fetchImpl: offline });
    const original = fs.readFileSync;
    try {
      const { url, token } = await app.listen(0);
      const health = async auth => (await fetch(url + '/api/health', auth ? { headers: { 'x-xj-token': token } } : {})).json();
      const before = await health(true);
      fs.readFileSync = (file, ...args) => file === path.join(APP_ROOT, 'package.json')
        ? '{"version":"99.0.0"}' : original(file, ...args);
      assert.equal(readLocalVersion(APP_ROOT), '99.0.0');
      const after = await health(true), publicInfo = await health(false);
      assert.equal(after.version, initialVersion);
      assert.equal(publicInfo.version, initialVersion);
      assert.equal(checker.getCurrentVersion(), initialVersion);
      assert.equal((await checker.checkForUpdates()).currentVersion, initialVersion);
      assert.equal(after.pid, process.pid);
      assert.ok(Date.parse(after.startedAt) <= Date.now());
      assert.equal(after.startedAt, before.startedAt);
      assert.ok(!('pid' in publicInfo) && !('startedAt' in publicInfo));
    } finally {
      fs.readFileSync = original;
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('自动分配的本地端口不被客户端接受时重新申请，启动服务只做一次', async () => {
    const tmp = makeTmp('xj-listen-');
    testConfig(tmp);
    const app = createXiaoJingApp({ dataDir: tmp, fetchImpl: async () => { throw Error('offline'); } });
    const bound = app.server.address.bind(app.server);
    let starts = 0;
    app.server.on('listening', () => { starts++; });
    app.server.address = () => starts === 1 ? { ...bound(), port: 6000 } : bound();
    try {
      const info = await app.listen(0);
      assert.ok(starts > 1);
      assert.equal(info.port, bound().port);
      assert.equal((await fetch(info.url + '/api/health')).status, 200);
      assert.equal(app.traceHub.list({ limit: 50 }).filter(r => r.summary.includes('服务已启动')).length, 1);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('audit-p0: 截屏私有目录隔离销毁与 Host 回环校验', async () => {
    const tmp = makeTmp('xj-p0-');
    try {
      const privDir = path.join(tmp, '_private-screen');
      fs.mkdirSync(privDir, { recursive: true });
      const fakeShot = path.join(privDir, 'screen-1.png');
      fs.writeFileSync(fakeShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]));
      assert.equal(isAllowedOutboundLocalImage(fakeShot, { dataDir: tmp }), '', '_private-screen 严禁被出站白名单放行');

      let spawnCalled = false;
      const watcherNoVis = createScreenWatcher({ dataDir: tmp, visionEngine: null, spawnImpl: () => { spawnCalled = true; throw new Error('should not spawn'); } });
      const rNoVis = await watcherNoVis.describeCurrentScreen();
      assert.equal(rNoVis.ok, false);
      assert.equal(spawnCalled, false, '未启用视觉引擎前不得先抓屏');

      const app = createXiaoJingApp({ dataDir: tmp });
      await assert.rejects(() => app.listen(0, '0.0.0.0'), /回环/);
      const info = await app.listen(0, '127.0.0.1');
      try {
        const status = await new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port: info.port, path: '/', headers: { host: 'evil.example:3210' } }, (res) => {
            res.resume();
            resolve(res.statusCode);
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(status, 403, '非本机回环 Host 头必须返回 403');
      } finally {
        await app.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('audit-p1-reminders: 并发 tick 去重/保活与中文解析边界', async () => {
    const tmp = makeTmp('xj-rem-');
    try {
      const base = new Date(2026, 4, 10, 14, 0, 0, 0).getTime();
      const r1001 = parseChineseReminder('1001分钟后提醒我喝水', base);
      assert.ok(r1001 && Math.round((r1001.dueMs - base) / 60000) === 1001, '1001分钟不得截断为1分钟');
      const rCn = parseChineseReminder('明早八点半提醒我开会', base);
      assert.ok(rCn, '应支持中文数字时间');
      const dCn = new Date(rCn.dueMs);
      assert.equal(dCn.getHours(), 8);
      assert.equal(dCn.getMinutes(), 30);
      assert.equal(dCn.getDate(), 11);
      assert.equal(parseChineseReminder('今天8点提醒我开会', base), null, '明确说今天但已过去的时间不得静默推到明天');

      let sent = 0;
      let releaseSend;
      const svc = createReminderService({
        dataDir: tmp,
        qqService: {
          sendOwnerMessage: () => new Promise((resolve) => {
            sent += 1;
            releaseSend = resolve;
          }),
        },
      });
      svc.addReminder({ text: '吃药', dueAt: new Date(base - 1000).toISOString(), trusted: true });
      const p1 = svc.tickDue(base);
      const p2 = svc.tickDue(base);
      svc.addReminder({ text: '中途新增', dueAt: new Date(base + 60000).toISOString(), trusted: true });
      releaseSend();
      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(sent, 1, '并发 tickDue 不得重复发送');
      assert.equal(res1.length, 1);
      assert.equal(res2.length, 0);
      assert.equal(svc.listReminders().length, 2, 'tickDue 期间新增的提醒不得丢失');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('audit-p1-sse-skill-memory: 流式表情过滤/写技能独立/时间线字段与墓碑保护', async () => {
    const tmp = makeTmp('xj-p1b-');
    try {
      const cfg = createConfigStore({ appRoot: tmp, dataDir: tmp });
      cfg.save({
        paths: { continuityDb: path.join(tmp, 'continuity.sqlite') },
        evolution: { mode: 'inherit', skillMode: 'provider', skillProviderId: 'antigravity-neon-medium', skillModel: 'gemini-4-neon-medium' },
      });
      const skillTarget = resolveRoleTarget(cfg, 'evolution_skill');
      assert.equal(skillTarget.mode, 'provider');
      assert.equal(skillTarget.provider.model, 'gemini-4-neon-medium', 'evolution.mode=inherit 不得劫持 evolution_skill');
      resetCapabilityConfig(cfg, 'evolution');
      assert.equal(cfg.load().evolution.skillModel, 'gemini-4-neon-medium', '重置 evolution 不得覆盖 skillModel');

      const deltas = [];
      const persona = createPersonaEngine(cfg);
      await runChatWithProactiveSearch({
        personaEngine: persona,
        channel: 'direct',
        personaChannel: 'direct',
        messages: [{ role: 'user', content: 'hi' }],
        userText: 'hi',
        stream: true,
        onDelta: (d) => deltas.push(d),
        llmEngine: {
          chat: async ({ onDelta }) => {
            onDelta?.('你好呀 [[STICKER: 无语]]');
            return { text: '你好呀 [[STICKER: 无语]]' };
          },
        },
      });
      assert.ok(!deltas.join('').includes('[[STICKER'), '流式 delta 不得泄露 [[STICKER:...]] 指令');

      const mem = createMemoryEngine(cfg);
      const rec = mem.addMemory({ title: '测试标题', text: '测试正文内容', visibility: 'private', scopeKey: 'direct', trustLevel: 'high', sourceChannel: 'direct' });
      const tl = mem.getTimeline({ trust: 'all', limit: 10 });
      const hit = tl.items.find((x) => x.id === rec.id);
      assert.ok(hit, '时间线应返回记录');
      assert.equal(hit.title, '测试标题');
      assert.equal(hit.text, '测试正文内容');
      assert.equal(hit.scopeKey, 'direct');

      mem.updateMemoryAction(rec.id, 'forget');
      assert.throws(() => mem.updateMemoryAction(rec.id, 'restore'), /永久遗忘/);

      const purgeNoOp = mem.purgeMismatchedVectors({});
      assert.equal(purgeNoOp.ok, true);

      // Watch-Together: 静态帧跳过 + 隐私窗口避让 + 阅后即焚
      let visionCalls = 0;
      const tmpShot = path.join(tmp, '_private-screen', 'wt-test.png');
      fs.mkdirSync(path.dirname(tmpShot), { recursive: true });
      let frameSeq = 0;
      const frames = [
        { windowTitle: 'Bilibili - 番剧', fingerprint: new Array(96).fill(100) },
        { windowTitle: 'Bilibili - 番剧', fingerprint: new Array(96).fill(102) },
        { windowTitle: '1Password - 密码库', fingerprint: new Array(96).fill(240) },
      ];
      const wt = createWatchTogetherService({
        configStore: cfg,
        personaEngine: persona,
        screenWatcher: {
          captureFrameWithMeta: async () => {
            fs.writeFileSync(tmpShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            const cur = frames[frameSeq++] || frames[0];
            return { filePath: tmpShot, ...cur };
          },
        },
        visionEngine: { describeImages: async () => { visionCalls += 1; return { ok: true, description: '番剧高能打戏' }; } },
        llmEngine: { chat: async () => ({ text: '哇这段打戏好帅！', model: 'mock' }) },
      });
      wt.start({ mode: 'watch', intervalSec: 60, cooldownSec: 45 });
      const r1 = await wt.runOneTick({ nowMs: 1_000_000 });
      assert.equal(r1.ok, true);
      assert.equal(visionCalls, 1);
      assert.equal(fs.existsSync(tmpShot), false, '陪伴截屏必须阅后即焚');
      const r2 = await wt.runOneTick({ nowMs: 1_060_000 });
      assert.equal(r2.skipped, 'static_frame', '无明显变化帧必须跳过识图');
      const r3 = await wt.runOneTick({ nowMs: 1_120_000 });
      assert.equal(r3.skipped, 'privacy_or_self', '密码管理器窗口必须自动避让');
      assert.equal(visionCalls, 1);
      wt.stop();

      // Watch-Together 2.0: 指定窗口锁定 + 系统音频台词融合 + 表情包提取
      const sysAud = createSystemAudioService({
        fetchImpl: async (u) => {
          const s = String(u);
          if (s.endsWith('/health')) return new Response(JSON.stringify({ ok: true, ready: true, model: 'SenseVoiceSmall', loopbackAvailable: true }), { status: 200 });
          if (s.includes('capture-transcribe')) return new Response(JSON.stringify({ ok: true, silent: false, text: '前方高能小心Boss大招', elapsedMs: 120 }), { status: 200 });
          return new Response('{}', { status: 404 });
        },
      });
      const cap = await sysAud.captureAndTranscribeOnce(4);
      assert.equal(cap.ok, true);
      assert.ok(sysAud.getRecentTranscript(60_000).includes('Boss大招'));
      let seenPrompt = '';
      const wt2 = createWatchTogetherService({
        configStore: cfg,
        personaEngine: persona,
        systemAudio: sysAud,
        screenWatcher: {
          captureFrameWithMeta: async () => {
            fs.writeFileSync(tmpShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            return { filePath: tmpShot, windowTitle: 'Visual Studio Code', fingerprint: new Array(96).fill(180) };
          },
        },
        visionEngine: { describeImages: async () => ({ ok: true, description: '游戏Boss开大' }) },
        llmEngine: {
          chat: async ({ system }) => {
            seenPrompt = system;
            return { text: '快闪避呀！ [[STICKER: 震惊]]', model: 'mock' };
          },
        },
      });
      wt2.start({ mode: 'game', targetWindow: '原神', withAudio: true });
      const mismatch = await wt2.runOneTick({ nowMs: 2_000_000 });
      assert.equal(mismatch.skipped, 'target_mismatch', '切到非锁定窗口必须跳过');
      wt2.start({ mode: 'game', targetWindow: 'Visual Studio', withAudio: true });
      const matched = await wt2.runOneTick({ nowMs: 2_100_000 });
      assert.equal(matched.ok, true);
      assert.equal(matched.hasAudioContext, true);
      assert.ok(seenPrompt.includes('Boss大招'), '系统音频转写台词必须注入陪伴上下文');
      assert.ok(!matched.text.includes('[[STICKER'), '表情包指令必须被剥离');
      wt2.stop();
      sysAud.shutdown();

      // B站账号 UID 可自由编辑 + 扫码登录轮询落盘 + 不泄露凭据 + 清除凭据
      const bili = createBiliExplorer(null, {
        dataDir: tmp,
        fetchImpl: async (u) => {
          const s = String(u);
          if (s.includes('/qrcode/generate')) {
            return new Response(JSON.stringify({ code: 0, data: { url: 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=k1', qrcode_key: 'k1' } }), { status: 200 });
          }
          if (s.includes('qrserver.com')) {
            return new Response(Buffer.alloc(160, 1), { status: 200, headers: { 'content-type': 'image/png' } });
          }
          if (s.includes('/qrcode/poll')) {
            return new Response(JSON.stringify({ code: 0, data: { code: 0, url: 'https://passport.biligame.com/x?SESSDATA=s123&bili_jct=csrf456&DedeUserID=998877' } }), { status: 200 });
          }
          if (s.includes('/finger/spi')) {
            return new Response(JSON.stringify({ code: 0, data: { b_3: 'buvid-test-3' } }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      });
      assert.throws(() => bili.saveAccountConfig({ ownerMid: 'not-a-uid' }), /纯数字 UID/);
      const savedAcc = bili.saveAccountConfig({ ownerMid: '3747574611709747', ownerName: '老爹' });
      assert.equal(savedAcc.ownerMid, '3747574611709747');
      assert.equal(savedAcc.hasCredentials, false);
      const qr = await bili.startQrLogin();
      assert.equal(qr.ok, true);
      assert.ok(qr.qrImageDataUrl.startsWith('data:image/png;base64,'));
      const polled = await bili.pollQrLogin(qr.qrcodeKey);
      assert.equal(polled.state, 'confirmed');
      assert.equal(polled.account.hasCredentials, true);
      assert.equal(polled.account.selfMid, '998877');
      assert.equal(polled.account.ownerMid, '3747574611709747');
      assert.equal(polled.account.sessdata, undefined, '绝不向前端回显 SESSDATA 明文');
      const cleared = bili.clearCredentials();
      assert.equal(cleared.hasCredentials, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
