import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createEvolutionLab } from '../../src/evolution-lab.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const failure = { source: 'tool', category: 'miss', summary: '找不到旧作品', evidence: 'trace-123' };
const memoryFile = new URL('../../src/memory.mjs', import.meta.url);
const original = fs.readFileSync(memoryFile, 'utf8');
const topK = original.includes('const DEFAULT_RECALL_LIMIT = 9;') ? 10 : 9;
function experiment(lab, overrides = {}) {
  const failureId = lab.captureFailure(failure).id;
  const { id } = lab.createExperiment({ failureId, hypothesis: '扩大召回范围', targetType: 'retrieval_param',
    patch: { topK }, reproTest: '询问去年的水彩画', ...overrides });
  return lab.evaluateExperiment(id, { baselineMetrics: { passRate: 0.5 }, candidateMetrics: { passRate: 1 } });
}

export async function registerV260Tests(test) {
  await test('v260 追加、跨域事件替代、归档与遗忘和冷启动投影一致', () => {
    const config = testConfig(makeTempDir());
    const engine = createMemoryEngine(config);
    const check = () => {
      const cold = createMemoryEngine(config);
      for (const status of ['all', 'active', 'forgotten', 'superseded', 'archived']) {
        assert.deepEqual(engine.listItems({ status }), cold.listItems({ status }));
        assert.deepEqual(engine.getTimeline({ status, limit: 3 }), cold.getTimeline({ status, limit: 3 }));
      }
      assert.equal(engine.getPerfMetrics().fullBuilds, 1);
    };
    const a = engine.addMemory({ text: '旧水彩画', asyncEmbed: false });
    check();
    engine.addMemory({ text: '新油画', scopeKey: 'other', supersedes: [a.eventId], asyncEmbed: false });
    check();
    assert.equal(engine.listItems()[0].id, a.id);
    assert.equal(engine.getTimeline().summary.superseded, 1);
    engine.updateMemoryAction(a.id, 'archive');
    check();
    engine.updateMemoryAction(a.id, 'forget');
    check();
    assert.equal(engine.getTimeline({ status: 'forgotten' }).items[0].text, '（已遗忘）');
    assert.equal(engine.getPerfMetrics().incrementalUpdates, 3);
  });

  await test('v260 指标统计命中、外部追加、召回耗时与清空重建', async () => {
    const config = testConfig(makeTempDir());
    const engine = createMemoryEngine(config);
    const writer = createMemoryEngine(config);
    engine.addMemory({ text: '红枫', asyncEmbed: false });
    engine.listItems()[0].payload.text = '污染';
    assert.equal(engine.getTimeline().items[0].text, '红枫');
    assert.equal(engine.getPerfMetrics().cacheHits, 1);
    writer.addMemory({ text: '雪山', asyncEmbed: false });
    writer.addMemory({ text: '远洋', asyncEmbed: false });
    assert.equal(engine.listItems().length, 3);
    const m = engine.getPerfMetrics();
    assert.deepEqual([m.fullBuilds, m.incrementalUpdates, m.incrementalEventsApplied, m.cacheHits], [1, 1, 2, 1]);
    assert.ok(m.lastProjectionMs > 0);
    await engine.recall({ query: '红枫', localOnly: true, viewer: { privateKeys: ['pet'] } });
    assert.ok(engine.getPerfMetrics().avgRecallMs > 0);
    const db = new DatabaseSync(engine.dbPath());
    try { db.exec('PRAGMA foreign_keys = OFF; DELETE FROM events'); } finally { db.close(); }
    assert.equal(engine.getTimeline().summary.total, 0);
    assert.equal(engine.getPerfMetrics().fullBuilds, 2);
    writer.addMemory({ text: '原库', asyncEmbed: false });
    assert.equal(engine.listItems()[0].payload.text, '原库');
    const replacement = createMemoryEngine(testConfig(makeTempDir()));
    replacement.addMemory({ text: '替换库', asyncEmbed: false });
    fs.copyFileSync(replacement.dbPath(), engine.dbPath());
    assert.equal(engine.listItems()[0].payload.text, '替换库');
    assert.equal(engine.getPerfMetrics().fullBuilds, 3);
  });

  await test('v260 聚类、真实代码审批、核验分离与快照回滚（隔离副本）', async () => {
    const appRoot = makeTempDir();
    const dataDir = makeTempDir();
    fs.mkdirSync(path.join(appRoot, 'src'));
    const file = path.join(appRoot, 'src/memory.mjs');
    fs.copyFileSync(memoryFile, file);
    const lab = createEvolutionLab({ dataDir });
    const selfEvolution = createSelfEvolutionEngine({ dataDir, appRoot, evolutionLab: lab,
      configStore: testConfig(dataDir), traceHub: { record() {} } });
    lab.captureFailure({ ...failure, evidence: 'trace-456' });
    lab.captureFailure({ ...failure, source: 'desk' });
    lab.captureFailure({ ...failure, category: 'slow' });
    const exp = experiment(lab);
    assert.deepEqual(lab.clusterFailures().map(c => c.count), [2, 1, 1]);
    assert.equal(lab.promoteExperiment(exp.id).deploymentState, 'experiment_only');
    const staged = await lab.stageProposalFromExperiment(exp.id, { selfEvolution });
    assert.equal(staged.deploymentState, 'patch_staged');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.throws(() => lab.markDeploymentState(exp.id, 'verified_live', '跳级'));
    const result = await selfEvolution.approveProposal(staged.proposalId, { runSandboxTests: false, autoRestart: false });
    assert.equal(result.proposal.review.evidence, failure.evidence);
    await assert.rejects(selfEvolution.approveProposal(staged.proposalId, { autoRestart: false }), /已应用/);
    assert.throws(() => selfEvolution.rejectProposal(staged.proposalId), /快照回滚/);
    assert.ok(fs.readFileSync(file, 'utf8').includes('const DEFAULT_RECALL_LIMIT = ' + topK + ';'));
    assert.equal(lab.listExperiments()[0].deploymentState, 'applied');
    assert.throws(() => lab.markDeploymentState(exp.id, 'verified_live', ''));
    lab.markDeploymentState(exp.id, 'verified_live', '模拟核验记录');
    assert.equal(createEvolutionLab({ dataDir }).listExperiments()[0].deploymentState, 'verified_live');
    selfEvolution.rollbackSnapshot(result.snapshot.id, { autoRestart: false });
    assert.equal(lab.listExperiments()[0].deploymentState, 'experiment_only');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });

  await test('v260 入队重验安全红线，禁止越权和未通过基线的实验', async () => {
    const lab = createEvolutionLab({ dataDir: makeTempDir() });
    let called = false;
    const selfEvolution = { proposeCodeUpgrade() { called = true; } };
    for (const target of ['src/guards.mjs', 'src/evolution-guard.mjs', 'tests/companion-eval/runner.mjs',
      '测试基准', '修改权限审批', '修改公开发布策略']) {
      const exp = experiment(lab, { hypothesis: target });
      await assert.rejects(lab.stageProposalFromExperiment(exp.id, { selfEvolution }), /禁止/);
      assert.equal(lab.listExperiments()[0].deploymentState, 'experiment_only');
    }
    const exp = experiment(lab);
    lab.rollbackExperiment(exp.id);
    await assert.rejects(lab.stageProposalFromExperiment(exp.id, { selfEvolution }), /基线/);
    assert.equal(called, false);
  });

  await test('v260 HTTP 实验室指标、鉴权、代码提案幂等与技能人工启用', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const headers = { 'x-xj-token': token };
      const lab = app.evolutionLab;
      const exp = experiment(lab);
      const endpoint = url + '/api/evolution/lab';
      const post = endpoint + '/' + exp.id + '/propose';
      assert.equal((await fetch(post, { method: 'POST' })).status, 401);
      const get = async () => (await fetch(endpoint, { headers })).json();
      const before = await get();
      const health = await (await fetch(url + '/api/health')).json();
      assert.deepEqual(health.memoryPerf, before.memoryPerf);
      assert.equal(before.failureClusters[0].count, 1);
      assert.deepEqual(before.memoryPerf, app.memoryEngine.getPerfMetrics());
      const stage = async path => {
        const res = await fetch(path, { method: 'POST', headers });
        const body = await res.json();
        assert.equal(res.status, 200, body.error);
        return body.proposalId;
      };
      const id = await stage(post);
      assert.ok(id);
      assert.equal(await stage(post), id);
      assert.equal((await get()).experiments[0].deploymentState, 'patch_staged');
      const overview = await (await fetch(url + '/api/evolution/overview', { headers })).json();
      const pending = overview.proposals.find(p => p.id === id);
      assert.equal(pending.status, 'pending');
      assert.equal(pending.review.baselineMetrics.passRate, 0.5);
      assert.ok(pending.review.risk && pending.review.reproTest);
      const skill = experiment(lab, { targetType: 'skill', patch: { name: '旧作检索',
        triggerKeywords: ['旧作'], instructions: '先按作品的年份检索，再列出符合主题的作品。' } });
      const skillId = await stage(endpoint + '/' + skill.id + '/propose');
      assert.equal(app.selfSkills.inspectSkill(skillId).status, 'pending');
      app.selfSkills.setSkillStatus(skillId, 'enabled');
      assert.equal((await get()).experiments[0].deploymentState, 'applied');
      assert.ok(app.selfSkills.buildSkillContextForText('旧作').text.includes('年份检索'));
    } finally { await app.close(); }
  });
}
