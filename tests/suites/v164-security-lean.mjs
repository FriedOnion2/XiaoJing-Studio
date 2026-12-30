import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createCreativeStudio } from '../../src/creative-studio.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { buildLegacyCapsule, publishLegacyCapsule } from '../../src/legacy-capsule.mjs';
import { runChatWithProactiveSearch } from '../../src/proactive-search.mjs';
import { createContinuitySurvival } from '../../src/continuity-survival.mjs';
import { createBackgroundTaskManager } from '../../src/background-worker.mjs';
import { createStickerStore } from '../../src/sticker-store.mjs';
import { loadOutboundImage } from '../../src/outbound-image.mjs';

export async function registerV164Tests(test) {
  await test('v164 创作路径缓存、手动刷新、健康状态与 512 KB 后段扫描', async () => {
    const dataDir = makeTempDir();
    const desk = createXiaojingDesk({ dataDir });
    const studio = createCreativeStudio({ desk, fetchImpl: async () => ({ ok: true }) });
    const original = process.env.PATH;
    const exe = path.join(dataDir, 'blender.exe');
    try {
      fs.writeFileSync(exe, '');
      process.env.PATH = dataDir + ';' + original;
      assert.equal(studio.status({ refresh: true }).blender, exe);
      process.env.PATH = original;
      const health = studio.getStudioHealth();
      assert.equal(health.blender.path, exe);
      assert.equal(health.blender.available, true);
      assert.equal(health.godot.lastSuccessAt, null);
      await studio.manageZotero({ action: 'status' });
      assert.ok(studio.getStudioHealth().zotero.lastSuccessAt);
      desk.writeFile('late.py', '#'.repeat(300 * 1024) + '\nimport subprocess');
      await assert.rejects(studio.runBlender({ scriptPath: 'late.py' }), /安全扫描/);
      assert.notEqual(studio.getStudioHealth({ refresh: true }).blender.path, exe);
    } finally {
      process.env.PATH = original;
      studio.status({ refresh: true });
    }
  });

  await test('v164 禁用脚本时拦截 Blender、Godot 和书桌执行', async () => {
    const configStore = testConfig(makeTempDir(), { autonomous: { scriptAutoApproved: false } });
    let executed = 0;
    const run = () => { executed++; };
    const tools = createAgentToolbox({ configStore, creativeStudio: { runBlender: run, runGodot: run }, desk: { runScript: run } });
    const names = ['desk_run', 'blender_run', 'godot_run'];
    const opts = { scope: 'direct' };
    const full = tools.buildToolboxPromptSection({ ...opts, cfg: {} });
    for (const name of names) {
      assert.ok(full.includes(name + '('));
      assert.ok(!tools.buildToolboxPromptSection(opts).includes(name + '('));
      const result = await tools.runToolLoop({ ...opts, maxSteps: 1, llmChat: async () => '[[TOOL:' + JSON.stringify({ name, args: {} }) + ']]' });
      assert.equal(result.results[0].ok, false);
    }
    assert.equal(executed, 0);
  });

  await test('v164 访客与主人各有可见记忆，只有主人能召回视频', async () => {
    const dataDir = makeTempDir();
    const store = testConfig(dataDir, { qq: { ownerQQ: '123456' } });
    const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
    const dir = path.join(dataDir, 'explore-cache', 'videos');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify([{ title: '鲸落视频', visualSummary: '深海私有画面' }]));
    for (const scopeKey of ['private:123456', 'private:654321']) {
      mem.addMemory({ scopeKey, text: '聊过鲸落主题', asyncEmbed: false });
      const hit = await mem.recall({ query: '鲸落视频', viewer: { privateKeys: [scopeKey] }, adaptiveBudget: false });
      assert.equal(hit.text.includes('深海私有画面'), scopeKey === 'private:123456');
    }
  });

  await test('v164 公开、显式授权和本地归档隔离，禁止发布本地副本', async () => {
    const configStore = testConfig(makeTempDir());
    const memoryEngine = createMemoryEngine(configStore);
    for (const item of [{ text: '我们吵架了很难过', pinned: true }, { text: '约好保持好奇心', publishable: true },
      { text: '小鲸的性格很活泼', title: '性格' }, { text: '今天去了超市买菜' }]) {
      memoryEngine.addMemory({ ...item, asyncEmbed: false });
    }
    const inputs = { configStore, memoryEngine };
    const pub = buildLegacyCapsule(inputs);
    assert.equal(pub.filteredPrivateCount, 2);
    assert.equal(pub.stats.memories, 2);
    assert.doesNotMatch(Object.values(pub.files).join(''), /吵架|超市/);
    const strict = buildLegacyCapsule({ ...inputs, requirePublishable: true });
    assert.equal(strict.stats.memories, 1);
    assert.match(strict.files['memories-legacy.md'], /好奇心/);
    const local = buildLegacyCapsule({ ...inputs, localArchiveOnly: true });
    assert.equal(local.stats.memories, 4);
    assert.equal(local.privacyMode, 'localArchiveOnly');
    assert.equal((await publishLegacyCapsule({ capsule: local, dryRun: false, execFileImpl: assert.fail })).ok, false);
  });

  await test('v164 free 闲聊精简首轮，工具仍可执行，后续与工作意图完整展开', async () => {
    const configStore = testConfig(makeTempDir(), { autonomyLevel: 'free' });
    const agentToolbox = createAgentToolbox({ configStore, desk: { listFiles: () => [] } });
    const prompts = [];
    const chat = userText => runChatWithProactiveSearch({
      userText, agentToolbox, personaEngine: { buildSystemPrompt: () => ({ prompt: '小鲸' }) },
      llmEngine: { chat: async ({ system }) => {
        prompts.push(system);
        return { text: prompts.length === 1 ? '[[TOOL:{"name":"desk_list","args":{}}]]' : '好呀' };
      } },
    });
    const turn = await chat('今天有点想你');
    assert.equal(turn.result.results[0].ok, true);
    await chat('帮我写个脚本');
    assert.doesNotMatch(prompts[0], /desk_list/);
    assert.match(prompts[1], /desk_list/);
    assert.match(prompts[2], /desk_list/);
    assert.ok(prompts[0].length < prompts[2].length * 0.7);
  });

  await test('v164 群聊仅允许当前授权的 QQ 缓存图片，书桌和截图始终拒绝', async () => {
    const dataDir = makeTempDir();
    const stickers = createStickerStore({ dataDir });
    const dataUrl = 'data:image/png;base64,' + Buffer.alloc(64).toString('base64');
    await stickers.addSticker({ dataUrl, tags: ['秘密'] });
    await stickers.addSticker({ dataUrl, tags: ['开心'], public: true });
    assert.equal(stickers.matchSticker('秘密', { publicOnly: true }), null);
    assert.ok(stickers.matchSticker('开心', { publicOnly: true }));
    assert.doesNotMatch(stickers.buildStickerPromptHint({ publicOnly: true }), /秘密/);
    const groupImages = { files: [], cacheDir: dataDir, privateDesk: path.join(dataDir, 'desk') };
    for (const sub of ['desk', 'explore-cache/shots', 'tmp', 'qq']) {
      const dir = path.join(dataDir, sub);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'a.png');
      fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a' + '00'.repeat(32), 'hex'));
      const load = () => loadOutboundImage(file, { dataDir, groupImages });
      await assert.rejects(load(), /未经授权/);
      groupImages.files.push(fs.realpathSync(file));
      if (sub === 'qq') assert.equal((await load()).mime, 'image/png');
      else await assert.rejects(load(), /未经授权/);
    }
  });
  await test('v164 公开自检阻断时仍保存本地应急副本', async () => {
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir, { qq: { protectedNames: ['测试角色'] }, persona: { roleName: '测试角色' } });
    const memoryEngine = createMemoryEngine(configStore);
    memoryEngine.addMemory({ text: '今天我们吵架了', asyncEmbed: false });
    let remote = 0;
    const cs = createContinuitySurvival({ dataDir, configStore, memoryEngine, execFileImpl: () => { remote++; throw Error('不应调用'); } });
    const tick = days => cs.evaluateAndRun({ nowMs: Date.UTC(2026, 0, 1) + days * 86400000 });
    await tick(0);
    await tick(26);
    assert.equal((await tick(31)).action, 'safety_blocked');
    assert.equal(remote, 0);
    const file = path.join(dataDir, 'legacy-emergency-archive', 'memories-legacy.json');
    assert.match(fs.readFileSync(file, 'utf8'), /我们吵架了/);
  });

  await test('v164 后台读写与重复渲染保持安静，只发送首图和完成通知', async () => {
    const root = makeTempDir();
    const sent = [];
    const desk = { resolveSafePath: file => path.join(root, file) };
    const worker = createBackgroundTaskManager({ desk,
      agentToolbox: { async runToolLoop({ onToolResult }) {
        for (const file of ['a.py', 'one.png', 'two.png']) {
          fs.writeFileSync(desk.resolveSafePath(file), 'mock');
          fs.utimesSync(desk.resolveSafePath(file), new Date(), new Date(Date.now() + 1000));
          await onToolResult({ ok: true, name: file === 'a.py' ? 'desk_write' : 'blender_run', files: [file] });
          await onToolResult({ ok: true, name: 'desk_read' });
        }
        return { text: '做好了' };
      } },
      qqService: { async sendOwnerMessage(text, opts) { sent.push(opts.imagePath || text); return { ok: true }; } },
    });
    await new Promise(onDone => worker.submitTask({ convKey: 'a', systemPrompt: '', onDone }));
    assert.deepEqual(sent, ['one.png', '做好了']);
  });
}
