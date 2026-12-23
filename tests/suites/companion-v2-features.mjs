import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { parseMemoDirectives, createPersonaAutonomy } from '../../src/persona-autonomy.mjs';
import { parseProactiveDirectives, executeProactiveLookup } from '../../src/proactive-search.mjs';
import { createAgentWatcher } from '../../src/agent-watcher.mjs';
import { exportCharacterPack, importCharacterPack } from '../../src/character-pack.mjs';

export async function registerCompanionV2FeatureTests(test) {
  await test('RECALL directive: 私域提取关键词并回灌候选，QQ群严格拦截', async () => {
    const directive = parseProactiveDirectives('[[RECALL: 显卡降压]]')[0];
    assert.equal(directive.kind, 'recall_memory');
    const calls = [];
    const memoryEngine = { recall: async (options) => { calls.push(options); return { text: '旧回答：显卡核心 -80mV', items: [{ id: 'm1' }] }; } };
    const direct = await executeProactiveLookup({ directive, memoryEngine, memoryViewer: { includeGlobal: true, privateKeys: ['direct'] }, channel: 'direct' });
    assert.match(direct.text, /旧回答：显卡核心 -80mV/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].viewer.privateKeys, ['direct']);
    const group = await executeProactiveLookup({ directive, memoryEngine, channel: 'qq_group' });
    assert.equal(group.text, '');
    assert.equal(calls.length, 1);
  });

  await test('MEMO directive: 剥离回复标记并写入高信任私域记忆', () => {
    const dir = makeTempDir('xj-memo-');
    const writes = [];
    const autonomy = createPersonaAutonomy({ dataDir: dir, memoryEngine: { addMemory: (item) => (writes.push(item), item) } });
    const parsed = parseMemoDirectives('已记下。[[MEMO: 显卡设置 | 老爹的显卡降压稳定值为 -80mV]]');
    assert.equal(parsed.cleanedText, '已记下。');
    assert.equal(parsed.memos[0].title, '显卡设置');
    assert.equal(autonomy.pinSelfMemo({ ...parsed.memos[0], source: 'test' }).importance, 82);
    assert.equal(writes[0].visibility, 'private');
    assert.equal(writes[0].sourceKind, 'self_memo');
  });

  await test('agent-watcher: 活跃计时、短任务过滤与长任务完成回调', () => {
    const finished = [];
    const watcher = createAgentWatcher({ minFinishDurationMs: 15000, onAgentFinished: (event) => finished.push(event) });
    watcher.applySnapshot([{ id: 'codex', label: 'Codex', count: 2 }], 100000);
    assert.equal(watcher.getStatus(102000).active[0].elapsedSec, 2);
    watcher.applySnapshot([], 114999);
    assert.equal(watcher.getStatus().recentFinished.length, 0);
    watcher.applySnapshot([{ id: 'claude', label: 'Claude Code', count: 1 }], 200000);
    watcher.applySnapshot([], 215001);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].id, 'claude');
    assert.equal(finished[0].elapsedSec, 15);
    assert.equal(watcher.getStatus().recentFinished[0].id, 'claude');
  });

  await test('角色包: 导出导入往返、敏感字段过滤与旧身份自动备份', () => {
    const dir = makeTempDir('xj-pack-');
    const configStore = testConfig(dir, { persona: { roleName: '小鲸', ownerTitle: '老爹' }, tts: { voice: 'zh-CN-XiaoyiNeural' } });
    const identityFile = configStore.load().paths.identityFile;
    fs.writeFileSync(identityFile, '# 小鲸\n温柔又独立。', 'utf8');
    configStore.save({ secrets: { apiKey: 'SECRET-API-KEY' }, token: 'SECRET-TOKEN', qq: { ownerQQ: '123456789' } });
    const pack = exportCharacterPack({ configStore });
    const serialized = JSON.stringify(pack);
    assert.equal(pack.format, 'xiaojing-character-pack');
    assert.ok(!serialized.includes('SECRET-API-KEY'));
    assert.ok(!serialized.includes('SECRET-TOKEN'));
    assert.ok(!serialized.includes('123456789'));
    assert.ok(!/apiKey|token|ownerQQ|secret/i.test(serialized));

    fs.writeFileSync(identityFile, '# 旧身份\n旧内容', 'utf8');
    const imported = importCharacterPack(pack, { configStore, dataDir: dir });
    assert.equal(imported.identityUpdated, true);
    assert.equal(fs.readFileSync(identityFile, 'utf8'), '# 小鲸\n温柔又独立。');
    assert.ok(imported.backupFile && fs.existsSync(imported.backupFile));
    assert.equal(fs.readFileSync(imported.backupFile, 'utf8'), '# 旧身份\n旧内容');
    assert.equal(configStore.load().persona.roleName, '小鲸');
  });
}
