import { cleanupTempDirs } from './helpers/isolated-env.mjs';
import { registerAuditFixTests } from './suites/audit-regressions.mjs';
import { registerCoreMemoryPersonaTests } from './suites/core-memory-persona.mjs';
import { registerServerCapabilitiesMcpTests } from './suites/server-capabilities-mcp.mjs';
import { registerExploreBiliSearchTests } from './suites/explore-bili-search.mjs';
import { registerAutonomousVisionQqTests } from './suites/autonomous-vision-qq.mjs';

const results = [];
const failed = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`✅ ${name}`); }
  catch (error) { failed.push({ name, error }); results.push({ name, ok: false }); console.error(`❌ ${name}\n`, error); }
}

try {
  await registerAuditFixTests(test);
  await registerCoreMemoryPersonaTests(test);
  await registerServerCapabilitiesMcpTests(test);
  await registerExploreBiliSearchTests(test);
  await registerAutonomousVisionQqTests(test);
} finally {
  cleanupTempDirs();
}
console.log(`[小鲸独立舱] 测试完成：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
