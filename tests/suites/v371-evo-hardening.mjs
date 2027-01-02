import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { assertAllowedCodeTarget, verifyCodeProposalInSandbox } from '../../src/evolution-guard.mjs';
import { createEvolutionStore } from '../../src/evolution-store.mjs';
import { createEvolutionLab } from '../../src/evolution-lab.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import { AUTO_HEAL_MAX_CHANGED_LINES } from '../../src/self-heal.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';
import { createTraceHub } from '../../src/trace.mjs';

const realAppRoot = fileURLToPath(new URL('../../', import.meta.url));

function fixtureSource(root, file, content) {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

function assertTestsSkipped(check) {
  assert.equal(check.testsExecuted, false);
  assert.equal(check.testsSkipped, true);
  assert.equal(check.testsOk, null);
}

export async function registerV371Tests(test) {
  await test('v371 硬红线、JS 语法检查与未执行全测状态', async () => {
    const appRoot = makeTempDir();
    for (const file of ['src/server.mjs', 'src/self-evolution.mjs', 'src/evolution-store.mjs',
      'src/autonomous.mjs', 'src/routes/evolution-routes.mjs', 'src/guards.mjs', 'src/evolution-guard.mjs']) {
      assert.throws(() => assertAllowedCodeTarget(appRoot, file), /硬安全红线/);
    }
    for (const file of ['src/web-explore.mjs', 'src/interest-loop.mjs', 'src/bili-explore.mjs']) {
      assert.equal(assertAllowedCodeTarget(appRoot, file).norm, file);
    }
    const file = 'ui/sample.js';
    const target = 'const sample = 1;';
    fixtureSource(appRoot, file, target);
    const edits = [{ file, target, replacement: 'const sample = 2;' }];
    const missingRunner = await verifyCodeProposalInSandbox({ appRoot, edits });
    assert.equal(missingRunner.ok, true);
    assertTestsSkipped(missingRunner);
    fixtureSource(appRoot, 'tests/test-all.mjs', 'throw Error("此测试入口应被跳过");');
    const staticOnly = await verifyCodeProposalInSandbox({ appRoot, edits, runTests: false });
    assert.equal(staticOnly.ok, true);
    assertTestsSkipped(staticOnly);
    const invalid = await verifyCodeProposalInSandbox({ appRoot, edits: [{ file, target, replacement: 'const = ;' }] });
    assert.equal(invalid.syntaxOk, false);
    assert.match(invalid.error, /sample\.js/);
    assertTestsSkipped(invalid);
    const failedTests = await verifyCodeProposalInSandbox({ appRoot, edits });
    assert.equal(failedTests.ok, false);
    assert.equal(failedTests.testsExecuted, true);
    assert.equal(failedTests.testsSkipped, false);
    assert.equal(failedTests.testsOk, false);
  });

  await test('v371 回滚检查每个文件的合入版本，显式 force 才覆盖后续修改', async () => {
    const appRoot = makeTempDir();
    const dataDir = makeTempDir();
    const store = createEvolutionStore({ appRoot, dataDir });
    const paths = ['src/interest-loop.mjs', 'src/web-explore.mjs'];
    const target = 'export const value = 1;';
    const replacement = 'export const value = 2;';
    const files = paths.map(file => fixtureSource(appRoot, file, target));
    const proposal = store.addProposal({ kind: 'code', edits: paths.map(file => ({ file, target, replacement })) });
    const { snapshot } = await store.approveProposal(proposal.id, { runSandboxTests: false });
    assert.equal(snapshot.files.length, 2);
    for (const file of snapshot.files) {
      assert.equal(file.appliedSha256, createHash('sha256').update(replacement).digest('hex'));
    }
    fs.writeFileSync(files[1], 'export const value = 3;');
    assert.throws(() => store.rollbackSnapshot(snapshot.id), /web-explore.*force: true/);
    assert.equal(fs.readFileSync(files[0], 'utf8'), replacement);
    assert.equal(store.listProposals()[0].status, 'applied');
    assert.equal(store.rollbackSnapshot(snapshot.id, { force: true }).ok, true);
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), target);
  });

  await test('v371 超出改动量的自愈只做静态检查', async () => {
    const appRoot = makeTempDir();
    const dataDir = makeTempDir();
    const file = 'src/web-explore.mjs';
    const target = 'export const value = 1;';
    fixtureSource(appRoot, file, target);
    fixtureSource(appRoot, 'tests/test-all.mjs', 'throw Error("超限补丁不应运行这个入口");');
    const engine = createSelfEvolutionEngine({ appRoot, dataDir, configStore: testConfig(dataDir),
      traceHub: createTraceHub({ dataDir }) });
    const result = await engine.runSelfHeal({ manualEdits: [{ file, target,
      replacement: Array.from({ length: AUTO_HEAL_MAX_CHANGED_LINES + 1 }, (_, i) => `const value${i} = 2;`).join('\n') }] });
    assert.equal(result.ok, true);
    assert.equal(result.autoApplied, false);
    assert.match(result.eligibility.reasons[0], /超出自动合入上限/);
    assertTestsSkipped(result.verification);
  });

  await test('v371 复盘返回经验、优先处理最新告警并核销已核验待办', async () => {
    const dataDir = makeTempDir();
    const traceHub = createTraceHub({ dataDir });
    for (let i = 0; i < 30; i++) traceHub.record({ channel: 'system', stage: 'info', level: 'warn', summary: `诊断样本告警 ${i} 号` });
    const resolved = [];
    const engine = createSelfEvolutionEngine({ appRoot: realAppRoot, dataDir, configStore: testConfig(dataDir), traceHub,
      memoryLifecycle: { listOpenLoops: () => [{ id: 'zero', text: '排查零结果冷却' }, { id: 'backoff', text: '核验未回复退避' }],
        resolveOpenLoop: id => resolved.push(id) },
    });
    const result = await engine.runCognitiveReflection({ useLlm: false });
    assert.equal(result.learningsAdded, result.learnings.length);
    assert.match(result.learnings[0], /诊断样本告警 29 号/);
    assert.deepEqual(resolved, ['zero', 'backoff']);
  });

  await test('v371 未绑定私域证据的网页复盘经验保持低信任，主人事实继续有效', async () => {
    const appRoot = makeTempDir();
    const dataDir = makeTempDir();
    const configStore = testConfig(dataDir);
    const memoryEngine = createMemoryEngine(configStore);
    const old = memoryEngine.addMemory({ text: '老爹一向喜欢冰美式咖啡。', scopeKey: 'pet', asyncEmbed: false });
    const external = '老爹现在改喝热乌龙茶了';
    fixtureSource(dataDir, 'proactive-outbox.json', JSON.stringify([{ text: external }]));
    fixtureSource(dataDir, 'direct-chat-history.json', JSON.stringify([{ role: 'user', content: '网页那句话是错的。' }]));
    const engine = createSelfEvolutionEngine({ appRoot, dataDir, configStore, memoryEngine,
      traceHub: createTraceHub({ dataDir }), llmEngine: { chat: async () => ({ text: JSON.stringify({
        learnings: [external], supersededFacts: [{ oldQuery: '冰美式咖啡', newFact: external }],
      }) }) } });
    const result = await engine.runCognitiveReflection();
    assert.equal(result.supersededCount, 0);
    const memories = memoryEngine.listItems({ status: 'active' });
    assert.ok(memories.some(m => m.id === old.id && m.trustLevel === 'high'));
    assert.ok(memories.some(m => m.id === result.memorySaved.id && m.trustLevel === 'low'));
  });

  await test('v371 提示词技能只在预算内实际注入时计数，重开后可读', () => {
    const dataDir = makeTempDir();
    const store = createSelfSkillsStore({ dataDir });
    const draft = { instructions: '先列出已经核实的事实，再说明仍然缺少哪些信息。', triggerKeywords: ['命中样本'], autoEnable: true };
    const second = store.proposeSkill({ ...draft, name: '超出预算的技能' });
    const first = store.proposeSkill({ ...draft, name: '第一个技能' });
    assert.equal(store.buildSkillContextForText('无关请求').text, '');
    assert.equal(store.buildSkillContextForText('命中样本', { maxChars: 1 }).text, '');
    const result = store.buildSkillContextForText('命中样本', { maxChars: 40 });
    assert.match(result.text, /先列出/);
    assert.deepEqual(result.matched.map(s => s.id), [first.id]);
    const reopened = createSelfSkillsStore({ dataDir });
    const stats = reopened.inspectSkill(first.id);
    assert.equal(stats.hitCount, 1);
    assert.ok(Date.parse(stats.lastHitAt));
    assert.equal(stats.useCount, 0);
    assert.equal(reopened.inspectSkill(second.id).hitCount, 0);
  });

  await test('v371 Lab 分层、短窗去重、失败上限与证据保留', () => {
    const dataDir = makeTempDir();
    const lab = createEvolutionLab({ dataDir });
    const capture = (summary, evidence = summary) => lab.captureFailure({ source: 'tool', category: 'tool_error',
      targetScope: 'read_url', summary, evidence });
    for (let i = 0; i < 3; i++) assert.equal(capture('SSRF 防护：禁止访问内网', 'policy-' + i).category, 'policy_blocked');
    assert.deepEqual(lab.autoDraftExperimentFromClusters(), []);
    assert.equal(capture('403 Forbidden').category, 'forbidden_403');
    assert.equal(capture('连接超时').category, 'tool_error');
    const first = capture('HTTP 429', 'rate-1');
    assert.equal(first.category, 'rate_limit_429');
    capture('quota reached', 'rate-2');
    const third = capture('RESOURCE_EXHAUSTED', 'rate-3');
    assert.equal(third.id, first.id);
    assert.equal(third.occurrences, 3);
    assert.equal(lab.clusterFailures().find(c => c.category === 'rate_limit_429').count, 3);
    const drafts = lab.autoDraftExperimentFromClusters();
    assert.deepEqual(drafts.map(e => [e.failureEvidence.category, e.status]), [['rate_limit_429', 'hypothesis']]);
    assert.deepEqual(lab.autoDraftExperimentFromClusters(), []);
    for (let i = 0; i < 210; i++) capture('设备故障 ' + i);
    const reopened = createEvolutionLab({ dataDir });
    assert.equal(reopened.listFailures().length, 200);
    assert.equal(reopened.listExperiments()[0].failureEvidence.evidence, 'rate-3');
  });

  await test('v371 鉴权 HTTP 入口生成实验，提交离线指标后可进入技能审批', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const endpoint = url + '/api/evolution/lab';
      for (let i = 0; i < 3; i++) app.traceHub.record({ channel: 'system', stage: 'info', level: 'warn',
        summary: '网页读取失败', meta: { toolFailed: true, tool: 'read_url', error: 'HTTP 429' } });
      assert.equal((await fetch(endpoint + '/auto-draft', { method: 'POST' })).status, 401);
      const post = async (suffix, body = {}, status = 200) => {
        const res = await fetch(endpoint + suffix, { method: 'POST',
          headers: { 'x-xj-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const result = await res.json();
        assert.equal(res.status, status, result.error);
        return result;
      };
      const { experiments: [draft] } = await post('/auto-draft');
      assert.equal(draft.status, 'hypothesis');
      await post('/' + draft.id + '/propose', {}, 400);
      await post('/' + draft.id + '/evaluate', { baselineMetrics: { passRate: 0.5 }, candidateMetrics: { passRate: 1 } });
      const staged = await post('/' + draft.id + '/propose');
      assert.equal(app.selfSkills.inspectSkill(staged.proposalId).status, 'pending');
    } finally { await app.close(); }
  });
}
