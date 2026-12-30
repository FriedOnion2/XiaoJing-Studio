import assert from 'node:assert/strict';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createCreativeReview } from '../../src/creative-review.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createLifeDecisionHistory, decideLifeActivity } from '../../src/life-decision.mjs';
import { createLifeGoals } from '../../src/life-goals.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const nowMs = Date.parse('2026-12-30T06:00:00Z');
const day = 86400000;
function fixture() {
  const dataDir = makeTempDir();
  testConfig(dataDir, { qq: { enabled: false, ownerQQ: '12345' },
    autonomous: { enabled: false, quietHoursStart: 0, quietHoursEnd: 0 },
    explore: { enabled: false } });
  return createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
}
function version(r, projectId, artifactPath, score, verified = true) {
  const entry = r.recordVersion({ projectId, artifactPath, kind: 'code', verified });
  return r.recordReview({ projectId, version: entry.version, score,
    visualCritique: '界面检查', flaws: ['按键重叠'], nextFix: '增加按键间距' });
}

export async function registerV240Tests(test) {
  await test('v240 跨上海午夜复评沿用最后一次自评，空 nextFix 不沿用旧建议', () => {
    const dataDir = makeTempDir();
    const r = createCreativeReview({ dataDir, clock: () => nowMs });
    assert.equal(r.buildRevisionBrief('p'), '');
    version(r, 'p', 'a.js', 9);
    r.recordVersion({ projectId: 'p', artifactPath: 'b.js', verified: true });
    assert.match(r.buildRevisionBrief('p'), /最新 v2.*最佳 v1.*按键重叠.*增加按键间距.*剩余 1 轮/);
    const tomorrow = createCreativeReview({ dataDir, clock: () => nowMs + day });
    assert.match(tomorrow.buildRevisionBrief('p'), /剩余 3 轮/);
    tomorrow.recordReview({ projectId: 'p', version: 'v2', visualCritique: '已修复', score: 10 });
    assert.equal(tomorrow.buildRevisionBrief('p'), '');
  });

  await test('v240 最佳版本排除未验收高分，重启后尊重主人手选', () => {
    const dataDir = makeTempDir();
    const r = createCreativeReview({ dataDir });
    version(r, 'p', 'a.js', 9);
    version(r, 'p', 'b.js', 6);
    version(r, 'p', 'c.js', 10, false);
    assert.deepEqual(r.getBestArtifact('p'), { version: 'v1', artifactPath: 'a.js', score: 9, manualSelected: false });
    r.selectBestVersion({ projectId: 'p', version: 'v2' });
    assert.deepEqual(createCreativeReview({ dataDir }).getBestArtifact('p'),
      { version: 'v2', artifactPath: 'b.js', score: 6, manualSelected: true });
  });

  await test('v240 后台续做注入复评，发送失败时草稿保留高分旧版', async () => {
    const app = fixture();
    try {
      const { id } = app.taskLedger.createTask({ status: 'checkpointed', goal: '写代码', userId: '12345' });
      app.xiaojingDesk.writeFile('old.js', 'let a = 1');
      version(app.creativeReview, id, 'old.js', 9);
      let context, sent;
      app.agentToolbox.runToolLoop = async opts => {
        context = opts.messages[0].content;
        app.xiaojingDesk.writeFile('new.js', 'let a = 2');
        version(app.creativeReview, opts.creativeProjectId, 'new.js', 5);
        return { text: '好了', files: ['new.js'] };
      };
      app.outboxDrafts.isQuiet = () => false;
      app.qqService.sendOwnerMessage = async (_, opts) => { sent = opts.artifactPath; return { ok: false }; };
      await new Promise(onDone => assert.ok(app.backgroundWorker.resumeTask(id, { onDone }).ok));
      assert.match(context, /按键重叠.*增加按键间距/);
      assert.equal(sent, 'old.js');
      assert.equal(app.outboxDrafts.listDrafts()[0].artifactPath, 'old.js');
      app.creativeReview.selectBestVersion({ projectId: id, version: 'v2' });
      app.qqService.sendOwnerMessage = async (_, opts) => { sent = opts.artifactPath; return { ok: true }; };
      const retry = await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(retry.mode, 'artifact_retry');
      assert.equal(sent, 'new.js');
      assert.equal(app.outboxDrafts.listDrafts()[0].bestVersion, 'v2');
    } finally { await app.close(); }
  });

  await test('v240 私聊最终图片指令选优，只替换本次创作的附件', async () => {
    const creativeReview = createCreativeReview({ dataDir: makeTempDir() });
    creativeReview.recordVersion({ projectId: 'p', kind: 'illustration', artifactPath: 'first.png', verified: true });
    creativeReview.recordReview({ projectId: 'p', version: 'v1', score: 9, visualCritique: '清晰' });
    const box = createAgentToolbox({ creativeReview, taskLedger: { verify: () => ({ ok: true }) } });
    const replies = [
      '[[TOOL:{"name":"creative_review","args":{"action":"record_version","projectId":"p","artifactPath":"second.png","verified":true}}]]',
      '[[TOOL:{"name":"creative_review","args":{"action":"record_review","version":"v2","visualCritique":"模糊","score":5}}]]',
      '看这张 [[SEND_IMAGE: second.png]] [[SEND_IMAGE: other.png]]',
    ];
    const result = await box.runToolLoop({ scope: 'owner', llmChat: async () => replies.shift() });
    assert.ok(result.results.every(row => row.ok));
    assert.equal(result.text, '看这张 [[SEND_IMAGE: first.png]] [[SEND_IMAGE: other.png]]');
  });

  await test('v240 Blender 和 Godot 自动记版后提示复评，第三轮停止提示', async () => {
    const creativeReview = createCreativeReview({ dataDir: makeTempDir() });
    const run = ({ path }) => ({ path, verified: true, ok: true });
    const box = createAgentToolbox({ creativeReview, creativeStudio: { runBlender: run, runGodot: run } });
    for (const name of ['blender_run', 'godot_run']) {
      for (let i = 1; i <= 3; i++) {
        const call = { name, args: { path: i + (name === 'blender_run' ? '.png' : '/project.godot') } };
        const result = await box.runToolLoop({ scope: 'autonomous', creativeProjectId: name,
          llmChat: async ({ messages }) => messages.length ? '好了' : '[[TOOL:' + JSON.stringify(call) + ']]' });
        const row = result.results[0];
        assert.ok(row.ok, row.error);
        if (i < 3) assert.match(row.result.reviewHint, /creative_review.*nextFix/);
        else assert.equal(row.result.reviewHint, undefined);
      }
    }
  });

  await test('v240 连败换方向，高满意度小幅加分，保留新鲜度和未回复退避', () => {
    const dir = makeTempDir();
    const history = createLifeDecisionHistory(dir);
    const activity = 'explore_interest';
    const input = { nowMs, personaState: { energy: 0.75 } };
    const baseline = decideLifeActivity(input);
    assert.equal(baseline.activity, activity);
    for (let i = 0; i < 2; i++) history.recordOutcome({ activity, outcome: 'failed', nowMs: nowMs - day });
    const changed = createLifeDecisionHistory(dir).decide(input);
    assert.notEqual(changed.activity, activity);
    assert.match(changed.reason, /连续失败/);
    const good = { activity, outcome: 'completed', selfSatisfaction: 7, note: '主人没回复', nowMs: nowMs - day };
    history.recordOutcome(good);
    const recentActivities = [history.list().at(-1)];
    const bonus = decideLifeActivity({ ...input, recentActivities }).scoreBreakdown[activity] - baseline.scoreBreakdown[activity];
    assert.ok(bonus > 0 && bonus <= 6);
    const immediate = decideLifeActivity({ ...input, recentActivities: [good] });
    assert.notEqual(immediate.activity, activity);
    assert.ok(!('share_with_owner' in immediate.scoreBreakdown));
    const social = { nowMs, canPushOwner: true, personaState: { social: 1 } };
    const share = { activity: 'share_with_owner', outcome: 'completed', at: new Date(nowMs - day).toISOString() };
    assert.deepEqual(decideLifeActivity({ ...social, recentActivities: [{ ...share, note: '主人没回复' }] }),
      decideLifeActivity({ ...social, recentActivities: [share] }));
    for (let i = 0; i < 41; i++) history.recordOutcome({ ...good, energySpent: i });
    assert.equal(history.list().length, 40);
    assert.equal(history.list()[0].energySpent, 1);
  });

  await test('v240 异常、预算耗尽、休息和停止唤醒各记录一次真实结果', async () => {
    const app = fixture();
    try {
      const loop = app.autonomousLoop;
      const wake = () => loop.runWakeOnce({ withLlm: true });
      app.agentToolbox.runToolLoop = async () => { throw Error('offline'); };
      await assert.rejects(wake(), /offline/);
      app.agentToolbox.runToolLoop = async () => ({ text: '下次继续', budgetExhausted: true });
      await wake();
      const decide = loop.decisions.decide;
      loop.decisions.decide = () => ({ activity: 'rest_quietly', reason: '休息' });
      assert.equal((await loop.runWakeOnce({ withLlm: true, fromTimer: true })).mode, 'idle_rest_skip');
      loop.decisions.decide = decide;
      app.agentToolbox.runToolLoop = async () => { loop.stop(); return {}; };
      await wake();
      assert.deepEqual(loop.decisions.list().map(r => r.outcome), ['failed', 'interrupted', 'skipped', 'interrupted']);
    } finally { await app.close(); }
  });

  await test('v240 自动避开上次失败的首项目，执行第二个到期目标并回填同一条决策', async () => {
    const app = fixture();
    try {
      const dataDir = app.configStore.dataDir;
      const goals = createLifeGoals({ dataDir, taskLedger: app.taskLedger });
      const a = goals.createGoal({ title: '整理笔记', priority: 5, kind: 'ongoing' });
      const b = goals.createGoal({ title: '写代码', priority: 2, kind: 'ongoing' });
      app.xiaojingDesk.writeFile('ui.js', 'let gap = 8');
      version(app.creativeReview, b.id, 'ui.js', 8);
      const { decisions } = app.autonomousLoop;
      decisions.recordOutcome({ activity: 'continue_project', outcome: 'failed', targetTaskId: a.id, nowMs: Date.now() - day });
      let selected, context;
      app.agentToolbox.runToolLoop = async opts => {
        selected = opts.creativeProjectId;
        context = opts.messages[0].content;
        return { text: '完成了', files: ['ui.js'], results: [{ name: 'desk_read', ok: true }] };
      };
      assert.equal(goals.pickDueGoals()[0].id, a.id);
      const result = await app.autonomousLoop.runWakeOnce({ withLlm: true });
      assert.equal(result.lifeDecision.targetTaskId, b.id);
      assert.equal(selected, b.id);
      assert.match(context, /按键重叠.*增加按键间距/);
      const rows = createLifeDecisionHistory(dataDir).list();
      assert.equal(rows.length, 2);
      assert.equal(rows.at(-1).targetTaskId, b.id);
      assert.equal(rows.at(-1).outcome, 'completed');
      assert.equal(app.taskLedger.getTask(a.id).status, 'queued');
    } finally { await app.close(); }
  });
}
