import { gradeAdaptive } from './adaptive-grader.mjs';
import { gradePhase4 } from './ocean-phase4-grader.mjs';
import { gradePhase3 } from './ocean-phase3-grader.mjs';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';
import { createVisionEngine } from '../../src/vision.mjs';
import { createStickerStore } from '../../src/sticker-store.mjs';
import { createQqOneBotService } from '../../src/qq-onebot.mjs';
import assert from 'node:assert/strict';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createAutonomousLoop } from '../../src/autonomous.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';

const call = (name, args) => '[[TOOL:' + JSON.stringify({ name, args }) + ']]';

async function group(kind, dataDir) {
  const sent = [], calls = [], spawns = [];
  const reply = '骨头里的油脂也能养活一群小家伙呀。';
  const answers = kind === 'ocean-skip' ? ['[[SKIP]]', '', reply] : [reply];
  const app = createXiaoJingApp({ dataDir, spawnImpl() { spawns.push(true); throw Error('CLI'); },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith('/send_group_msg')) {
        sent.push(body.message);
        return Response.json({ status: 'ok', retcode: 0, data: {} });
      }
      calls.push(body);
      if (kind === 'ocean-fallback') return Response.json({ error: { message: 'offline' } }, { status: 400 });
      return Response.json({ choices: [{ message: { content: answers.shift() } }] });
    } });
  try {
    const cli = app.configStore.load().llm.providers.find(p => p.transport === 'agy-cli');
    const local = { id: 'local', name: 'local', model: 'ocean', baseURL: 'http://127.0.0.1:11434/v1' };
    app.configStore.save({ autonomyLevel: 'free', qq: { allowedGroups: ['10001', '10002'], protectedNames: ['甲乙丙'] },
      llm: { activeProviderId: cli.id, providers: [cli, local, ...(kind === 'ocean-fallback' ? [{ ...local, id: 'other' }] : [])] } });
    if (kind === 'ocean-fallback') {
      const result = await app.llmEngine.chat({ channel: 'qq', role: 'chat', textOnly: true, stream: false,
        messages: [{ role: 'user', content: '鲸落' }] });
      assert.equal(result.localOnly, true);
      assert.equal(calls.length, 2);
      return assert.deepEqual(spawns, []);
    }
    let id = 0;
    const say = (text, group_id = 10001) => app.qqService.handleOneBotEvent({ post_type: 'message', message_type: 'group',
      group_id, user_id: 234567, self_id: 111111, message_id: ++id, message: [{ type: 'text', data: { text } }] });
    await say('别的群', 10002);
    for (const line of ['过期消息', '甲乙丙 13244445555', '有机质', '骨头', '油脂', '海底']) await say(line);
    for (let n = answers.length + 1; n > 0; n--) await say('鲸落能持续多久？');
    assert.deepEqual(spawns, []);
    assert.deepEqual(sent, [reply]);
    assert.equal(calls.length, kind === 'ocean-skip' ? 3 : 1);
    assert.equal(calls[0].model, 'ocean');
    assert.equal(calls[0].tools, undefined);
    assert.match(calls[0].messages.at(-1).content, /有机质\n骨头\n油脂\n海底\n鲸落/);
    assert.doesNotMatch(JSON.stringify(calls), /别的群|甲乙丙|13244445555|234567|过期消息/);
  } finally { await app.close(); }
}

export async function gradeOcean({ kind }, dataDir) {
  if (kind.startsWith('adaptive-')) return gradeAdaptive(kind.slice(9), dataDir);
  if (kind.startsWith('ocean-space-')) return gradePhase4(kind, dataDir);
  if (["ocean-voyager","ocean-browser","ocean-browser-boundaries","ocean-mcp-env","ocean-requests"].includes(kind)) return gradePhase3(kind, dataDir);
  if (['ocean-model', 'ocean-skip', 'ocean-fallback'].includes(kind)) return group(kind, dataDir);
  let now = Date.parse('2026-12-29T10:00:00+08:00');
  const clock = () => new Date(now);
  const goals = createLifeGoals({ dataDir, clock });
  const cfg = { autonomous: { useLlmOnWake: true, maxSteps: 5, pushToOwnerQQ: false }, qq: { ownerQQ: '123456' } };
  const configStore = { dataDir, load: () => cfg };
  const media = ["ocean-png","ocean-preload","ocean-node","ocean-vision","ocean-sticker","ocean-qq","ocean-outside","ocean-raw","ocean-sandbox"].includes(kind);
  if (media) cfg.desk = { rootDir: path.join(dataDir, 'studio', 'desk') };
  const desk = createXiaojingDesk({ dataDir: media ? path.join(dataDir, 'profile') : dataDir, rootDir: cfg.desk?.rootDir });
  const stickerStore = createStickerStore({ dataDir });
  const inspected = [], sent = [];
  if (kind === 'ocean-vision') cfg.vision = { mode: 'external', model: 'ocean-vision', baseURL: 'http://127.0.0.1:11434/v1',
    fallbackMode: 'external', fallbackModel: 'ocean-vision', fallbackBaseURL: 'http://127.0.0.1:11434/v1' };
  const visionEngine = createVisionEngine({ configStore: { ...configStore, getSecret: () => '' },
    fetchImpl: async (_url, init) => {
      inspected.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: '蓝色' } }] });
    } });
  const agentToolbox = createAgentToolbox({ configStore, desk, visionEngine, stickerStore });
  const qqService = media && createQqOneBotService({ configStore: { ...configStore, getSecret: () => '' },
    now: () => now, ttsClient: { synthesize: async () => ({ key: 'test' }), readAudioWithMime: () => ({ bytes: Buffer.alloc(100) }) },
    traceHub: { record() {} }, fetchImpl: async (url, init) => {
      assert.match(url, /\/send_private_msg$/);
      sent.push(JSON.parse(init.body));
      return Response.json({ status: 'ok', retcode: 0, data: {} });
    } });
  const fired = [], queue = [], seen = [];
  const llmChat = async opts => { seen.push(opts); return { text: queue.shift() ?? '完成' }; };
  const loop = () => createAutonomousLoop({ configStore, agentToolbox, clock, qqService,
    personaEngine: { buildSystemPrompt: () => ({ prompt: '小鲸' }) }, llmEngine: { chat: llmChat },
    personaAutonomy: { decideAutonomousFocus: () => ({ focus: 'prospective_followup', dueIntents: [{ id: 'a', action: '整理笔记' }] }),
      markIntentFired: ids => fired.push(...ids) },
    traceHub: { record() {}, newCorrelationId: () => 'test' }, memoryEngine: { recall: async () => ({ items: [], text: '' }) } });
  if (media) {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    if (kind === 'ocean-png') {
      const result = await desk.runScript({ lang: 'python', code: String.raw`from struct import pack
from zlib import compress, crc32
class Pixel:
    def __init__(self, rgb):
        self.rgb = bytes(rgb)
    def draw(self):
        return compress(b'\0'+self.rgb)
def chunk(tag, data):
    return pack('>I',len(data))+tag+data+pack('>I',crc32(tag+data))
with open('鲸.png','wb') as out:
    out.write(b'\x89PNG\r\n\x1a\n')
    out.write(chunk(b'IHDR',pack('>IIBBBBB',1,1,8,2,0,0,0)))
    out.write(chunk(b'IDAT',Pixel([1,2,255]).draw())+chunk(b'IEND',b''))` });
      assert.ok(result.ok, result.stderr);
      return assert.deepEqual(await sharp(desk.readBinaryFile('鲸.png')).raw().toBuffer(), Buffer.from([1,2,255]));
    }
    if (kind === 'ocean-preload') {
      desk.writeFile('palette.json', '[1,2,3]');
      desk.writeFile('draw.py', 'import json\nprint(sum(json.load(open("palette.json"))))');
      const result = await desk.runScript({ lang: 'python', entryFile: 'draw.py' });
      assert.equal(result.stdout.trim(), '6', result.stderr);
      desk.writeFile('deep/a/b/tone.txt', 'blue');
      const picked = await desk.runScript({ lang: 'python', code: 'print(open("deep/a/b/tone.txt").read())', preloadDir: 'deep/a' });
      return assert.equal(picked.stdout.trim(), 'blue', picked.stderr);
    }
    if (kind === 'ocean-node') {
      const result = await desk.runScript({ input: png.toString('base64'), code: `
        const fs=require('fs'), p=require('path'), f=p.normalize(p.join('art','.','鲸.png'));
        console.log(p.dirname(f),p.basename(f),p.extname(f));
        fs.writeFileSync(f,Buffer.from(input,'base64'))` });
      assert.equal(result.stdout.trim(), 'art 鲸.png .png', result.stderr);
      return assert.deepEqual(desk.readBinaryFile('art/鲸.png'), png);
    }
    if (kind === 'ocean-sandbox') {
      for (const code of ['import os', 'from io import FileIO', 'import ctypes', 'import subprocess', 'import socket',
        'print(bytes.__subclasses__())', 'eval("1")', 'exec("pass")', 'from json import __builtins__']) {
        const blocked = await desk.runScript({ lang: 'python', code }).then(r => !r.ok, () => true);
        assert.ok(blocked, code);
      }
      assert.throws(() => desk.writeBinaryFile('bad.png', Buffer.alloc(4194305)));
      assert.throws(() => desk.writeBinaryFile('x.exe', png));
      assert.throws(() => desk.writeBinaryFile('../x.png', png));
      return assert.throws(() => desk.readBinaryFile('../x.png'));
    }
    if (kind === 'ocean-raw') {
      const app = createXiaoJingApp({ dataDir });
      try {
        await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
        const url = 'http://127.0.0.1:' + app.server.address().port + '/api/desk/raw?path=';
        app.xiaojingDesk.writeBinaryFile('a.png', png);
        app.xiaojingDesk.writeFile('a.html', '<h1>鲸</h1>');
        assert.equal((await fetch(url+'a.png')).status, 401);
        const headers = { 'x-xj-token': app.configStore.consoleToken };
        const res = await fetch(url+'a.png', { headers });
        assert.equal(res.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
        const html = await fetch(url+'a.html', { headers });
        assert.match(html.headers.get('content-security-policy'), /sandbox/);
        assert.equal(await html.text(), '<h1>鲸</h1>');
      } finally { await app.close(); }
      return;
    }
    desk.writeBinaryFile('blue.png', png.toString('base64'));
    async function tool(name, args) {
      queue.push(call(name, args), '完成');
      const { results } = await agentToolbox.runToolLoop({ scope: 'autonomous', llmChat });
      assert.ok(results[0].ok, JSON.stringify(results[0]));
      return results[0].result;
    }
    if (kind === 'ocean-vision') {
      desk.writeFile('blue.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"><rect width="5" height="5" fill="blue"/></svg>');
      for (const file of ['blue.png', 'blue.svg']) {
        const result = await tool('desk_inspect_image', { path: file, question: '颜色？' });
        assert.equal(result.description, '蓝色');
        const request = inspected.at(-1);
        assert.equal(request.model, 'ocean-vision');
        const parts = request.messages.at(-1).content;
        assert.match(parts.find(p => p.type === 'text').text, /颜色？/);
        const bytes = Buffer.from(parts.find(p => p.type === 'image_url').image_url.url.split(',')[1], 'base64');
        assert.equal((await sharp(bytes).metadata()).format, 'png');
      }
      return assert.equal(inspected.length, 2);
    }
    if (kind === 'ocean-sticker') {
      await tool('sticker_save', { path: 'blue.png', name: '蓝鲸', emotions: ['开心'], keywords: ['冒泡'] });
      for (const key of ['蓝鲸', '开心', '冒泡']) assert.deepEqual(stickerStore.matchSticker(key).buffer, png);
      return;
    }
    cfg.autonomous.pushToOwnerQQ = true;
    const outside = path.join(dataDir, 'outside.png');
    fs.writeFileSync(outside, png);
    queue.push(call('send_owner_message', { text: '我画了一只蓝鲸呀', imagePath: kind === 'ocean-qq' ? 'blue.png' : outside }), '完成');
    const result = await loop().runWakeOnce();
    assert.equal(result.shareAllowed, true, JSON.stringify(result));
    assert.equal(result.shareSucceeded, kind === 'ocean-qq', JSON.stringify(result));
    if (kind === 'ocean-outside') {
      desk.writeBinaryFile('fake.png', Buffer.from('not an image'));
      for (const imagePath of ['fake.png', '../outside.png', 'https://example.org/x.png'])
        assert.equal((await qqService.sendOwnerMessage('不应发送', { imagePath })).reason, 'invalid_desk_image');
      return assert.deepEqual(sent, []);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].user_id, 123456);
    assert.deepEqual(sent[0].message.map(m => m.type), ['text', 'image']);
    assert.equal(sent[0].message[1].data.file, 'base64://' + png.toString('base64'));
    cfg.tts = { enabled: true };
    const voice = await qqService.sendOwnerMessage('老爹快看呀我把这只蓝鲸画好啦它在水里冒泡泡', {
      imagePath: desk.resolveSafePath('blue.png'), preferVoice: true, mood: '开心' });
    assert.equal(voice.medium, 'voice');
    assert.equal(sent[1].message[0].type, 'record');
    return assert.deepEqual(sent[2].message[0], sent[0].message[1]);
  }
  const write = call('desk_write', { path: '笔记.md', content: '公开笔记' });
  if (kind === 'ocean-schedule') {
    const a = loop();
    a.scheduleWake({ delayMinutes: 30, goal: '稍后' });
    a.scheduleWake({ delayMinutes: 15, goal: '先做' });
    goals.createGoal({ title: '周报', kind: 'recurring', schedule: { weekday: 1, hour: 9 } });
    goals.createGoal({ title: '学习', kind: 'ongoing', priority: 1 });
    now += 16 * 60000;
    assert.equal(goals.listGoals().length, 4);
    assert.deepEqual(goals.pickDueGoals().map(g => g.title), ['先做', '学习']);
    await loop().runWakeOnce();
    return assert.deepEqual(goals.pickDueGoals().map(g => g.title), ['学习']);
  }
  if (kind === 'ocean-calendar') {
    const g = goals.createGoal({ title: '追番', kind: 'recurring', schedule: { weekday: 2, hour: 11 } });
    now += 3600000;
    assert.equal(goals.pickDueGoals()[0].id, g.id);
    assert.equal(goals.completeRun(g.id).schedule.nextRunAt, '2027-01-05T03:00:00.000Z');
    return assert.deepEqual(goals.pickDueGoals(), []);
  }
  if (kind === 'ocean-tools') {
    assert.doesNotMatch(agentToolbox.buildToolboxPromptSection({ scope: 'qq_group' }), /goal_manage/);
    async function manage(args) {
      queue.push(call('goal_manage', args), '完成');
      const res = await agentToolbox.runToolLoop({ scope: 'autonomous', llmChat });
      assert.equal(res.results[0].ok, true);
      return res.results[0].result;
    }
    const { id } = await manage({ action: 'create', title: '画画' });
    await manage({ action: 'update', id, priority: 5 });
    await manage({ action: 'checkpoint', id, nextAction: '上色' });
    assert.match(goals.buildGoalsPromptBlock({ goals: await manage({ action: 'list' }) }), /上色/);
    assert.equal((await manage({ action: 'complete', id })).status, 'completed');
    return assert.equal((await manage({ action: 'abandon', id })).status, 'abandoned');
  }
  queue.push(write);
  if (kind === 'ocean-resume') {
    cfg.autonomous.maxSteps = 1;
    const result = await loop().runWakeOnce();
    assert.equal(result.taskCompleted, false);
    assert.equal(result.budgetExhausted, true);
    assert.deepEqual(fired, []);
    assert.match(goals.pickDueGoals()[0].checkpoint.stepSummary, /desk_write/);
    const resumed = await loop().runWakeOnce();
    assert.match(seen.at(-1).messages[0].content, /笔记.md/);
    assert.equal(resumed.taskCompleted, true);
    assert.deepEqual(fired, ['a']);
    return assert.equal(goals.listGoals()[0].status, 'completed');
  }
  if (kind === 'ocean-blocked') queue.push(call('send_owner_message', { text: '整理好了' }));
  queue.push('完成 <think>私密推理</think>');
  const result = await loop().runWakeOnce();
  assert.deepEqual(fired, ['a']);
  assert.deepEqual([result.taskCompleted, result.artifactsCreated, result.wantsToShare, result.shareAllowed, result.shareSucceeded],
    [true, true, kind === 'ocean-blocked', false, false]);
  if (kind === 'ocean-journal') {
    const app = createXiaoJingApp({ dataDir });
    try {
      await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + app.server.address().port + '/api/life-journal?limit=1';
      assert.equal((await fetch(url)).status, 401);
      const read = async () => (await (await fetch(url, { headers: { 'x-xj-token': app.configStore.consoleToken } })).json()).entries;
      const entries = await read();
      assert.equal(entries.length, 1);
      assert.deepEqual(entries[0].artifacts, ['笔记.md']);
      assert.equal(entries[0].taskCompleted, true);
      assert.equal(entries[0].shareDecision, 'silent');
      assert.doesNotMatch(JSON.stringify(entries), /sk-abcdef/);
      await loop().runWakeOnce({ withLlm: false });
      assert.equal((await read()).length, 1);
      assert.equal((await read())[0].taskCompleted, false);
    } finally { await app.close(); }
  } else assert.ok(['ocean-quiet', 'ocean-blocked'].includes(kind));
}
