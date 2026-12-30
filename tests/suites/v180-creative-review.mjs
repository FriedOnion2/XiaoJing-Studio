import assert from 'node:assert/strict';
import { makeTempDir, testConfig } from '../helpers/isolated-env.mjs';
import { createCreativeReview } from '../../src/creative-review.mjs';
import { createAgentToolbox } from '../../src/agent-toolbox.mjs';
import { createXiaojingDesk } from '../../src/xiaojing-desk.mjs';
import { createXiaoJingApp } from '../../src/server.mjs';

const projectId = '小岛';
const draft = { projectId, title: '潮汐', kind: 'illustration', artifactPath: '岛/1.png', verified: true };
const review = { projectId, version: 'v1', score: 9, visualCritique: '阴影偏硬', strengths: ['色彩'], flaws: ['阴影'], nextFix: '柔化' };

async function invoke(box, options, name, args) {
  let called = false;
  const response = await box.runToolLoop({ ...options, llmChat: async () => {
    if (called) return '完成';
    called = true;
    return '[[TOOL:' + JSON.stringify({ name, args }) + ']]';
  } });
  return response.results[0];
}

export async function registerV180Tests(test) {
  await test('界面选择与小鲸的独立偏好分开归档，重启和改选均不串改', async () => {
    const dataDir = makeTempDir();
    const creativeReview = createCreativeReview({ dataDir });
    creativeReview.recordVersion(draft);
    creativeReview.recordVersion({ ...draft, artifactPath: '岛/2.png' });
    creativeReview.selectBestVersion({ projectId, version: 'v1', reason: '色彩更好' });
    const box = createAgentToolbox({ creativeReview });
    const choose = (version, reason) => invoke(box, { scope: 'autonomous' }, 'creative_review',
      { action: 'select_best', projectId, version, reason, by: 'owner' });
    assert.ok((await choose('v2', '构图更好')).ok);
    const other = createCreativeReview({ dataDir });
    assert.equal(other.getBestArtifact(projectId).version, 'v1');
    const project = other.getProject(projectId);
    assert.equal(project.selfChoice?.version, 'v2');
    assert.equal(project.ownerChoice?.reason, '色彩更好');
    assert.match(other.buildRevisionBrief(projectId), /构图更好/);
    assert.ok((await choose('v1', '今天更喜欢留白')).ok);
    const saved = createCreativeReview({ dataDir }).getProject(projectId);
    assert.deepEqual(saved.choices.map(x => x.by), ['owner', 'self', 'self']);
    assert.equal(saved.ownerChoice.reason, '色彩更好');
    assert.equal(saved.selfChoice.reason, '今天更喜欢留白');
  });
  await test('v180 低分保留旧版、高分晋级、手选跨重启保留', () => {
    const dataDir = makeTempDir();
    const r = createCreativeReview({ dataDir });
    assert.throws(() => r.recordVersion({ ...draft, artifactPath: '../out.png' }));
    for (let i = 1; i <= 3; i++) {
      const { version } = r.recordVersion({ ...draft, artifactPath: '岛/' + i + '.png' });
      assert.equal(version, 'v' + i);
      const p = r.recordReview({ ...review, version, score: [9, 6, 10][i - 1] });
      assert.equal(p.bestVersion, i === 3 ? 'v3' : 'v1');
      if (i === 2) assert.match(p.bestReason, /v2.*v1/);
    }
    assert.throws(() => r.recordReview({ ...review, score: 11 }));
    r.selectBestVersion({ projectId, version: 'v2', reason: '喜欢配色' });
    const p = createCreativeReview({ dataDir }).recordReview(review);
    assert.equal(p.bestVersion, 'v2');
    assert.deepEqual(p.versions[0].flaws, review.flaws);
  });
  await test('v180 三轮上限跨重启生效，上海午夜恢复', () => {
    let now = '2026-12-30T15:59:00Z';
    const opts = { dataDir: makeTempDir(), clock: () => new Date(now) };
    const r = createCreativeReview(opts);
    for (let i = 0; i < 3; i++) r.recordVersion(draft);
    const next = createCreativeReview(opts);
    assert.equal(next.canIterateMore(projectId).allowed, false);
    assert.throws(() => next.recordVersion(draft), /上限/);
    now = '2026-12-30T16:00:00Z';
    assert.equal(next.recordVersion(draft).version, 'v4');
  });
  await test('v180 私域、自主可用，群聊与访客无法发现或调用', async () => {
    const creativeReview = createCreativeReview({ dataDir: makeTempDir() });
    const box = createAgentToolbox({ creativeReview });
    for (const opts of [{ scope: 'qq_private', isOwner: false }, { scope: 'owner', isGroup: true }, { scope: 'guest' }, { scope: 'qq_group' }]) {
      assert.doesNotMatch(box.buildToolboxPromptSection(opts), /creative_review/);
      assert.equal((await invoke(box, opts, 'creative_review', { action: 'record_version', ...draft })).ok, false);
    }
    assert.equal(creativeReview.listProjects().length, 0);
    assert.ok((await invoke(box, { scope: 'qq_private', isOwner: true }, 'creative_review', { action: 'record_version', ...draft })).ok);
    assert.ok((await invoke(box, { scope: 'autonomous' }, 'creative_review', { action: 'record_review', ...review })).ok);
    assert.equal(creativeReview.getProject(projectId).bestVersion, 'v1');
  });
  await test('v180 工作室自动记版、校验书桌文件并在第四次调用前拦截', async () => {
    const dataDir = makeTempDir();
    const desk = createXiaojingDesk({ dataDir });
    const creativeReview = createCreativeReview({ dataDir, desk });
    let runs = 0;
    const box = createAgentToolbox({ desk, creativeReview, creativeStudio: {
      runGodot() {
        runs++;
        const path = 'island' + runs + '/project.godot';
        desk.writeFile(path, '[application]');
        return { ok: true, path, verified: true };
      }
    } });
    for (let i = 1; i <= 4; i++) {
      const row = await invoke(box, { scope: 'autonomous', creativeProjectId: projectId }, 'godot_run', { projectDir: 'island' + i });
      assert.equal(row.ok, i <= 3, row.error);
    }
    assert.equal(runs, 3);
    assert.equal(creativeReview.getProject(projectId).versions[2].verified, true);
  });
  await test('v180 Blender 记版、图片审视、评分与旧图防覆盖', async () => {
    const dataDir = makeTempDir();
    const desk = createXiaojingDesk({ dataDir });
    const creativeReview = createCreativeReview({ dataDir, desk });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const box = createAgentToolbox({ desk, creativeReview,
      visionEngine: { describeImages({ dataUrls }) {
        assert.equal(dataUrls[0], 'data:image/png;base64,' + png.toString('base64'));
        return { ok: true, analysis: '画面只有一个像素' };
      } },
      creativeStudio: { runBlender({ outputImage }) {
        desk.writeBinaryFile(outputImage, png);
        return { ok: true, path: outputImage, verified: true };
      } }
    });
    const opts = { scope: 'owner' };
    const args = { projectId, scriptPath: '岛/build.py', outputImage: draft.artifactPath };
    const render = await invoke(box, opts, 'blender_run', args);
    assert.ok(render.result?.review?.verified, render.error);
    const inspection = await invoke(box, opts, 'desk_inspect_image', { path: render.result.path });
    assert.ok(inspection.ok, inspection.error);
    const row = await invoke(box, opts, 'creative_review', { action: 'record_review', projectId,
      version: render.result.review.version, score: 1, visualCritique: inspection.result.analysis, nextFix: '增大分辨率' });
    assert.equal(row.result.bestVersion, 'v1');
    assert.match((await invoke(box, opts, 'blender_run', args)).error, /保留旧版/);
    const status = await invoke(box, opts, 'creative_review', { action: 'status', projectId });
    assert.equal(status.result.roundsUsed, 1);
    assert.equal(status.result.project.versions[0].visualCritique, '画面只有一个像素');
  });
  await test('v180 HTTP 展柜与手选鉴权及持久化往返', async () => {
    const dataDir = makeTempDir();
    testConfig(dataDir);
    const app = createXiaoJingApp({ dataDir, fetchImpl: async () => { throw Error('offline'); } });
    try {
      app.creativeReview.recordVersion(draft);
      app.creativeReview.recordReview(review);
      app.creativeReview.recordVersion({ ...draft, artifactPath: '岛/2.png' });
      const { url, token } = await app.listen(0);
      const base = url + '/api/creative/projects';
      const select = base + '/' + encodeURIComponent(projectId) + '/select-best';
      const headers = { 'x-xj-token': token, 'content-type': 'application/json' };
      const post = { method: 'POST', body: JSON.stringify({ version: 'v2' }) };
      assert.equal((await fetch(base)).status, 401);
      assert.equal((await fetch(select, post)).status, 401);
      assert.equal((await fetch(select, { ...post, headers, body: '{}' })).status, 400);
      assert.equal((await fetch(select, { ...post, headers })).status, 200);
      const { projects } = await (await fetch(base, { headers })).json();
      assert.equal(projects[0].bestVersion, 'v2');
      assert.deepEqual(projects[0].versions[0].flaws, review.flaws);
    } finally { await app.close(); }
  });
}
