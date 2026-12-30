import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createXiaoJingApp } from '../../src/server.mjs';
import { playSentences } from '../../ui/speech.js';
import { EventEmitter } from 'node:events';
import { createDuplexVoiceManager, splitSpeechSentences } from '../../src/duplex-voice.mjs';
import { createWatchTogetherService, createMultimodalTimeline } from '../../src/watch-together.mjs';
import { createScreenWatcher } from '../../src/screen-watch.mjs';
import { createVisionEngine } from '../../src/vision.mjs';
import { importCapabilityConfig } from '../../src/capability-import.mjs';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';

export async function registerV300Tests(test) {
  await test('v3.0 同步打断生成、视觉、朗读并按序取回原话', async () => {
    const calls = [];
    const voice = createDuplexVoiceManager({
      abortGeneration() { calls.push('generation'); throw Error('already closed'); },
      abortVision() { calls.push('vision'); },
      stopTTS() { calls.push('tts'); },
    });
    const { gen } = voice.startSession();
    voice.transition('thinking');
    const playing = voice.speak('第一句。第二句。', s => calls.push(s), { minChars: 1 });
    const nextTranscript = '等一下，我还没说完！';
    voice.interrupt({ nextTranscript });
    assert.deepEqual(calls, ['第一句。', 'generation', 'vision', 'tts']);
    assert.equal(await playing, false);
    assert.equal(voice.getStatus().state, 'interrupted');
    assert.equal(voice.transition('speaking', gen), false);
    voice.interrupt({ nextTranscript: '还有一件事' });
    assert.equal(voice.takeNextTranscript(), nextTranscript);
    assert.equal(voice.takeNextTranscript(), '还有一件事');
    assert.equal(voice.takeNextTranscript(), '');
    voice.endSession();
    assert.equal(voice.getStatus().state, 'idle');
  });

  await test('v3.0 自然句读及第二句打断后禁止第三句', async () => {
    const parts = ['我们先看看这段画面。', '刚才那个是什么呀？', '下一段等会儿再看！'];
    assert.deepEqual(splitSpeechSentences(parts.join('')), parts);
    assert.deepEqual(splitSpeechSentences('鲸'.repeat(121)).map(s => s.length), [60, 60, 1]);
    const v = createDuplexVoiceManager();
    v.startSession();
    const heard = [];
    await v.speak(parts.join(''), s => { heard.push(s); if (heard.length === 2) v.interrupt(); });
    assert.deepEqual(heard, parts.slice(0, 2));
  });

  await test('v3.0 重复帧零追加请求，变化、显式请求及语音看屏立即识别', async () => {
    let pixel = 0, count = 0;
    const w = createWatchTogetherService({
      screenWatcher: { captureFrameWithMeta: async () => ({
        windowTitle: 'Movie', fingerprint: [pixel], dataUrl: 'data:image/png;base64,AAAA',
      }) },
      visionEngine: { describeImages: async opts => {
        count++;
        assert.equal(opts.memoryOnly, true);
        return { ok: true, description: '画面转场' };
      } },
    });
    w.start();
    const tick = opts => w.runOneTick({ observeOnly: true, ...opts });
    try {
      assert.ok((await tick()).ok);
      count = 0;
      await w.sampleFrameOnce();
      assert.equal((await tick()).skipped, 'static_frame');
      assert.equal(count, 0);
      pixel = 255;
      await tick();
      assert.equal(count, 1);
      await tick({ explicitRequest: true });
      await tick({ transcript: '屏幕上是谁？' });
      assert.equal(count, 3);
    } finally { w.stop(); }
    assert.deepEqual(w.getTimelineContext(), []);
  });

  await test('v3.0 迟到的视觉回复不能回写时间轴或覆盖新观察', async () => {
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    let first = true;
    const w = createWatchTogetherService({
      screenWatcher: { captureFrameWithMeta: async () => ({
        windowTitle: 'Movie', fingerprint: [100], dataUrl: 'data:image/png;base64,AAAA',
      }) },
      visionEngine: { describeImages: ({ signal }) => {
        if (!first) return { ok: true, description: '新画面' };
        first = false;
        started.resolve(signal);
        return pending.promise;
      } },
    });
    w.start();
    try {
      const old = w.runOneTick({ observeOnly: true });
      const signal = await started.promise;
      const next = w.peekOnce({ observeOnly: true });
      assert.ok(signal.aborted);
      assert.equal((await next).description, '新画面');
      pending.resolve({ ok: true, description: '过期画面' });
      assert.equal((await old).skipped, 'stale');
      assert.deepEqual(w.getTimelineContext().map(e => e.text), ['新画面']);
    } finally { w.stop(); }
  });

  await test('v3.0 语音和画面共享最近十条摘要，过期及窗口过滤', () => {
    let now = 0;
    const timeline = createMultimodalTimeline({ clock: () => now });
    const v = createDuplexVoiceManager({ timeline });
    v.startSession();
    for (let i = 0; i < 12; i++) timeline.record('user', String(i));
    v.ingestTurnAsync({ userText: '刚才怎么了' });
    now += 500;
    timeline.record('screen', '小猫跳上桌子');
    timeline.record('screen', 'data:image/png;base64,AAAA');
    const events = timeline.getTimelineContext();
    assert.equal(events.length, 10);
    assert.deepEqual(events.slice(-2).map(e => e.text), ['刚才怎么了', '小猫跳上桌子']);
    assert.equal(timeline.getTimelineContext({ windowMs: 100 }).length, 1);
    now += 90001;
    assert.deepEqual(timeline.getTimelineContext(), []);
  });

  await test('v3.0 模拟 Windows 截屏到 HTTP 视觉接口全程不写图片', async () => {
    if (process.platform !== 'win32') return;
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir);
    importCapabilityConfig(configStore, { role: 'vision', payload: {
      baseURL: 'https://vis.example/v1', apiKey: 'sk-test', model: 'vis-test',
    } });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const visionEngine = createVisionEngine({ configStore, fetchImpl: async (_, opts) => {
      assert.ok(opts.body.includes(png));
      return Response.json({ choices: [{ message: { content: '草地' } }] });
    } });
    const watcher = createScreenWatcher({ dataDir, visionEngine, spawnImpl(_, args) {
      assert.match(args.at(-1), /Save\(\$ms,/);
      assert.doesNotMatch(args.at(-1), /screen-.*\.png/);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', '__XJ_PNG__' + png + '\n__XJ_META__{"title":"Movie","fp":[22]}');
        child.emit('close', 0);
      });
      return child;
    } });
    const writes = [];
    const original = fs.writeFileSync;
    try {
      fs.writeFileSync = (file, data, ...args) => {
        if (Buffer.isBuffer(data) || String(data).includes(png)) writes.push(file);
        return original(file, data, ...args);
      };
      assert.equal((await watcher.describeCurrentScreen()).description, '草地');
      assert.deepEqual(writes, []);
    } finally { fs.writeFileSync = original; }
  });

  await test('v3.0 本地 SSE 断连取消模型，下一轮可立即生成', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir, { explore: { enabled: false } });
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    const stopped = Promise.withResolvers();
    const started = Promise.withResolvers();
    const controller = new AbortController();
    try {
      const { url, token } = await app.listen(0);
      const { default: pkg } = await import('../../package.json', { with: { type: 'json' } });
      assert.equal((await (await fetch(url + '/api/health')).json()).version, pkg.version);
      assert.equal((await fetch(url + '/speech.js')).status, 200);
      const post = (text, signal) => fetch(url + '/api/chat/stream', {
        method: 'POST', headers: { 'x-xj-token': token }, signal,
        body: JSON.stringify({ text, voiceInput: true, remember: false }),
      });
      app.llmEngine.chat = ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true });
        started.resolve();
      });
      const timeout = AbortSignal.timeout(8000);
      const deadline = new Promise((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason)));
      const first = post('你好啊', controller.signal).catch(e => { if (!controller.signal.aborted) throw e; });
      await Promise.race([started.promise, deadline]);
      controller.abort();
      await Promise.race([stopped.promise, deadline]);
      await first;
      app.llmEngine.chat = async () => ({ text: '我在听呢', model: 'mock' });
      const next = await post('接着说吧', timeout);
      assert.match(await next.text(), /event: done\ndata: .*我在听呢/);
    } finally {
      controller.abort();
      app.server.closeAllConnections();
      await app.close();
    }
  });

  await test('v3.0 浏览器第二句打断即停，迟到的朗读事件无效', async () => {
    const spoken = [];
    let paused = 0, cancelled = 0;
    const player = { pause() { paused++; } };
    const document = { getElementById: id => {
      if (id === 'chatAudioPlayer') return player;
      if (['btnSendChat', 'chatHint'].includes(id)) return {};
      return null;
    } };
    const window = { speechSynthesis: {
      speak(u) { spoken.push(u); if (spoken.length === 1) u.onend(); },
      cancel() { cancelled++; },
    } };
    class SpeechSynthesisUtterance { constructor(text) { this.text = text; } }
    const script = fs.readFileSync(new URL('../../ui/app.js', import.meta.url), 'utf8');
    vm.runInNewContext(script.replace('  boot();', '  window.speak = speakReply;')
      .replace("import('/speech.js')", 'Promise.resolve({ playSentences: planner })'),
    { window, document, AbortController, planner: playSentences, SpeechSynthesisUtterance });
    const job = window.speak('今天我们一起去看海。你想几点钟出发呢？那我们就这么说好啦！', true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(spoken.length, 2);
    window.__xjVoiceController.interrupt();
    spoken[1].onend();
    await job;
    assert.deepEqual([paused, cancelled, spoken.length], [1, 1, 2]);
  });

  await test('v3.0 前端打断 SSE，保留草稿并立即发送新语音', async () => {
    const calls = [];
    const element = () => ({ value: '', classList: { add() {}, toggle() {} }, pause() {},
      querySelector() {}, appendChild() {}, remove() {}, focus() {} });
    const nodes = {};
    const document = { getElementById: id => nodes[id] ??= element(), createElement: element };
    const window = { speechSynthesis: { cancel() {} } };
    const fetch = (url, { signal, body }) => new Promise((_, reject) => {
      calls.push({ url, signal, text: JSON.parse(body).text });
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    const script = fs.readFileSync(new URL('../../ui/app.js', import.meta.url), 'utf8');
    vm.runInNewContext(script.replace('  boot();', ''), { window, document, fetch, AbortController });
    const v = window.__xjVoiceController;
    document.getElementById('chatInput').value = '未发送的草稿';
    v.receive('旧问题', true);
    v.receive('等一下', false);
    assert.equal(calls[0].signal.aborted, true);
    v.receive('等一下，看看屏幕', true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[1].url, '/api/chat/stream');
    assert.equal(calls[1].text, '等一下，看看屏幕');
    assert.equal(nodes.chatInput.value, '未发送的草稿');
    assert.equal(v.state, 'thinking');
    assert.equal(v.request.signal, calls[1].signal);
    v.interrupt();
  });
}
