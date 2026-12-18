/**
 * 启动器看门狗自动回滚脚本（供 XiaoJingStudio.exe 在代码自修重启失败时调用）。
 * 用法：node src/self-heal-rollback.mjs <snapshotId> [dataDir]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './config.mjs';
import { createEvolutionStore } from './evolution-store.mjs';
import { createPersonaEngine } from './persona.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const snapId = String(process.argv[2] || '').trim();
const customDataDir = String(process.argv[3] || '').trim();
const dataDir = customDataDir || path.join(appRoot, 'data');

if (!snapId) {
  console.error('[self-heal-rollback] 缺少 snapshotId 参数');
  process.exit(2);
}

try {
  const configStore = createConfigStore({ dataDir });
  const personaEngine = createPersonaEngine(configStore);
  const store = createEvolutionStore({ appRoot, dataDir, configStore, personaEngine });
  const res = store.rollbackSnapshot(snapId);
  console.log(JSON.stringify({ ok: true, snapshotId: res.snapshot?.id || snapId, files: (res.snapshot?.files || []).map((f) => f.relPath) }));
  process.exit(0);
} catch (err) {
  console.error('[self-heal-rollback] 回滚失败:', err?.message || err);
  process.exit(1);
}
