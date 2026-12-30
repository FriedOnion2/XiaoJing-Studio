import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createCognitiveWorld } from '../../src/cognitive-world.mjs';
import { createEvolutionLab } from '../../src/evolution-lab.mjs';
import { createCreativeReview } from '../../src/creative-review.mjs';
import { createTaskLedger } from '../../src/task-ledger.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const belief = { kind: 'self_belief', subject: '画风', statement: '偏爱水彩', evidenceRef: 'a', nowMs: 1 };
const failure = { source: 'tool', category: 'error', summary: '召回遗漏', evidence: 'trace-1', targetScope: 'retrieval' };
const experiment = { hypothesis: '扩展召回', targetType: 'retrieval_param', patch: { topK: 6 }, reproTest: '检索旧作品' };
const baselineMetrics = { passRate: 0.8, errorRate: 0.1, promptLength: 100 };
const candidateMetrics = { ...baselineMetrics, passRate: 0.9 };

export async function registerV200Tests(test) {
  await test('v200 证据去重、同刻保护与跨事件晋升', () => {
    const opts = { dataDir: makeTempDir() };
    const world = createCognitiveWorld(opts);
    assert.equal(world.recordNode(belief).status, 'tentative');
    assert.equal(world.recordNode({ ...belief, nowMs: 2 }).evidenceCount, 1);
    const concurrent = world.recordNode({ ...belief, evidenceRef: 'b' });
    assert.equal(concurrent.status, 'tentative');
    assert.equal(concurrent.confidence, 0.7);
    assert.deepEqual(world.getSelfPortrait().beliefs, []);
    const row = world.recordNode({ ...belief, evidenceRef: 'c', nowMs: 3 });
    assert.equal(row.status, 'confirmed');
    assert.ok(row.confidence > 0.7);
    assert.deepEqual(createCognitiveWorld(opts).getSelfPortrait().beliefs, [row]);
  });

  await test('v200 多代事实替代、假设核实与证伪可追溯', () => {
    const opts = { dataDir: makeTempDir() };
    const world = createCognitiveWorld(opts);
    const first = world.recordNode({ ...belief, kind: 'verified_fact', speaker: 'owner' });
    const next = world.supersedeFact(first.id, { statement: '偏爱油画', evidenceRef: 'd', reason: '更正' });
    const last = world.supersedeFact(next.id, { statement: '偏爱素描', evidenceRef: 'e' });
    const rows = createCognitiveWorld(opts).queryWorld({ kind: 'verified_fact' });
    assert.equal(rows.find(r => r.id === first.id).supersededBy, next.id);
    assert.equal(rows.find(r => r.id === next.id).supersededBy, last.id);
    assert.deepEqual(world.queryWorld({ onlyConfirmed: true }), [last]);
    assert.throws(() => world.supersedeFact(first.id, { statement: '旧', evidenceRef: 'x' }));
    for (const refuted of [true, false]) {
      const h = world.recordNode({ ...belief, kind: 'hypothesis' });
      world.resolveHypothesis(h.id, { evidenceRef: 'proof', refuted, statement: '复核结果' });
      assert.equal(world.queryWorld().find(r => r.id === h.id).status, refuted ? 'archived' : 'superseded');
    }
  });

  await test('v200 作品按项目去重、已完成任务与启用技能同步', () => {
    const opts = { dataDir: makeTempDir() };
    const world = createCognitiveWorld(opts);
    let now = Date.now();
    const creativeReview = createCreativeReview({ ...opts, clock: () => new Date(now++) });
    const taskLedger = createTaskLedger(opts);
    const selfSkills = createSelfSkillsStore(opts);
    const sync = () => world.syncFromEvidence({ creativeReview, taskLedger, selfSkills });
    const draft = { projectId: 'p', kind: 'illustration', artifactPath: 'p.png', verified: true };
    creativeReview.recordVersion(draft);
    creativeReview.recordVersion(draft);
    creativeReview.recordVersion({ ...draft, projectId: 'q', verified: false });
    const t = taskLedger.createTask({ goal: '排版', status: 'running' });
    assert.equal(sync().episodic, 1);
    assert.equal(world.getSelfPortrait().beliefs.length, 0);
    creativeReview.recordVersion({ ...draft, projectId: 'q' });
    taskLedger.updateTask(t.id, { status: 'completed' });
    selfSkills.proposeSkill({ name: '水彩', instructions: '先打好透视草稿，再分层上色，最后检查画面。', autoEnable: true });
    sync();
    assert.equal(sync().episodic, 3);
    assert.equal(world.getSelfPortrait().beliefs[0].evidenceCount, 2);
    assert.equal(world.getSelfPortrait().skills.length, 1);
    selfSkills.setSkillStatus(selfSkills.listSkills()[0].id, 'disabled');
    sync();
    assert.equal(world.getSelfPortrait().skills.length, 0);
  });

  await test('v200 指标退化、持平、缺失均回滚，改善后灰度再晋升', () => {
    const opts = { dataDir: makeTempDir() };
    const lab = createEvolutionLab(opts);
    const failureId = lab.captureFailure(failure).id;
    const create = () => lab.createExperiment({ ...experiment, failureId }).id;
    for (const metrics of [baselineMetrics, {}, { ...candidateMetrics, errorRate: 0.2 },
      { ...candidateMetrics, promptLength: 101 }, { ...candidateMetrics, passRate: NaN }]) {
      const id = create();
      assert.equal(lab.evaluateExperiment(id, { baselineMetrics, candidateMetrics: metrics }).status, 'rolled_back');
      assert.throws(() => lab.promoteExperiment(id));
    }
    const id = create();
    assert.throws(() => lab.promoteExperiment(id));
    assert.equal(lab.evaluateExperiment(id, { baselineMetrics, candidateMetrics }).status, 'canary_active');
    lab.promoteExperiment(id);
    assert.deepEqual(createEvolutionLab(opts).listExperiments()[0].history.map(h => h.status),
      ['captured_failure', 'hypothesis', 'repro_defined', 'sandbox_tested', 'baseline_compared', 'canary_active', 'promoted']);
    assert.equal(lab.rollbackExperiment(id, '撤销').status, 'rolled_back');
    const replay = lab.createExperiment({ ...experiment, failureId, reproTest: {
      description: '复现漏召回', baselineTopK: 1, cases: [{ rankedIds: ['a', 'b'], expectedId: 'b' }],
    } });
    const measured = lab.evaluateExperiment(replay.id);
    assert.equal(measured.metricSource, 'local_replay');
    assert.deepEqual(measured.baselineMetrics, { passRate: 0 });
    assert.deepEqual(measured.candidateMetrics, { passRate: 1 });
  });

  await test('v200 禁止越权补丁与伪装目标', () => {
    const lab = createEvolutionLab({ dataDir: makeTempDir() });
    for (const target of ['tests/test-all.mjs', 'src/guards.mjs', 'src/evolution-guard.mjs',
      'public_publish', 'permissionPolicy', '安全红线', 'test_baseline']) {
      const failureId = lab.captureFailure(failure).id;
      assert.throws(() => lab.createExperiment({ ...experiment, failureId, targetType: 'skill', patch: { instructions: target } }), /禁止/);
      const bad = lab.captureFailure({ ...failure, targetScope: target });
      assert.throws(() => lab.createExperiment({ ...experiment, failureId: bad.id }), /禁止/);
    }
    assert.equal(lab.listExperiments().length, 0);
  });

  await test('v200 HTTP 双接口鉴权、工具错误与任务自动捕获、指标往返', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      const { url, token } = await app.listen(0);
      const get = async path => {
        assert.equal((await fetch(url + path)).status, 401);
        const res = await fetch(url + path, { headers: { 'x-xj-token': token } });
        assert.equal(res.status, 200);
        return res.json();
      };
      const task = app.taskLedger.createTask({ status: 'running', goal: '画画' });
      app.taskLedger.updateTask(task.id, { status: 'paused_budget' });
      app.taskLedger.updateTask(task.id, { status: 'running' });
      app.taskLedger.updateTask(task.id, { status: 'completed' });
      app.cognitiveWorld.recordNode(belief);
      app.cognitiveWorld.recordNode({ ...belief, evidenceRef: 'b', nowMs: 2 });
      const world = await get('/api/cognitive/world');
      assert.equal(world.stats.episodic, 1);
      assert.equal(world.selfPortrait.beliefs[0].evidenceCount, 2);
      assert.equal(world.recentNodes[0].subject, task.id);
      let called = false;
      await app.agentToolbox.runToolLoop({ scope: 'owner', llmChat: async () => {
        if (called) return '结束';
        called = true;
        return '[[TOOL:{"name":"creative_review","args":{"action":"bad"}}]]';
      } });
      const lab = app.evolutionLab;
      const failureId = lab.listFailures().find(f => f.category === 'tool_error').id;
      const exp = lab.createExperiment({ ...experiment, failureId });
      lab.evaluateExperiment(exp.id, { baselineMetrics, candidateMetrics });
      const result = await get('/api/evolution/lab');
      assert.equal(result.failures.some(f => f.category === 'paused_budget'), false);
      assert.deepEqual(result.experiments[0].baselineMetrics, baselineMetrics);
      assert.equal(result.experiments[0].comparison.passed, true);
      const element = () => ({ children: [], addEventListener() {}, append(...children) { this.children.push(...children); },
        replaceChildren(...children) { this.children = children; } });
      const ids = ['tab-space', 'reloadSpace', 'btnRefreshOverview', 'cognitivePortrait', 'evolutionSummary'];
      const elements = Object.fromEntries(ids.map(id => [id, element()]));
      const window = { addEventListener() {}, XJCommon: { api: get } };
      const document = { addEventListener() {}, getElementById: id => elements[id], createElement: element };
      runInNewContext(readFileSync(new URL('../../ui/companion.js', import.meta.url), 'utf8'),
        { window, document, setTimeout() {} });
      await window.XJOcean.refresh('space');
      assert.match(JSON.stringify(elements.cognitivePortrait), /2 条证据/);
      assert.match(JSON.stringify(elements.evolutionSummary), /灰度中/);
    } finally { await app.close(); }
  });
}
