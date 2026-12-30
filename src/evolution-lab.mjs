import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './config.mjs';
import { scanCodeSafety } from './evolution-guard.mjs';
import { redactSensitiveText } from './trace.mjs';

const fields = {
  skill: ['name', 'instructions', 'description', 'triggerKeywords'],
  prompt_snippet: ['text', 'snippet'],
  retrieval_param: ['topK', 'limit', 'threshold', 'minScore'],
  creative_template: ['template', 'text', 'prompt'],
};
const directions = new Map([
  ['passRate', 1], ['successRate', 1], ['accuracy', 1], ['errorRate', -1],
  ['failureRate', -1], ['promptLength', -1], ['promptTokens', -1], ['latencyMs', -1],
]);
const required = s => typeof s === 'string' && s.trim().length > 0;

function validatePatch(type, patch, scope) {
  if (!Object.hasOwn(fields, type)) throw Error('禁止修改此类目标');
  const raw = JSON.stringify([scope, patch]).normalize('NFKC');
  const compact = raw.toLowerCase().replace(/\p{Cf}/gu, '').replace(/[\s_./\\-]/g, '');
  if (/guard|safety|security|redline|baseline|benchmark|test(suite|all|s)|companioneval|permission|approval|approve|authorization|authz|policy|publish|public|release|autopost|autopush|autoapprove|安全|红线|测试|基准|权限|审批|授权|守卫|发布|公开|外发/.test(compact)
      || !scanCodeSafety(raw, { isSkill: true }).ok) throw Error('禁止修改受保护策略、测试或安全守卫');
  if (required(patch) && type !== 'retrieval_param') return;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length)
    throw Error('需要非空实验补丁');
  for (const [key, value] of Object.entries(patch)) {
    const valid = type === 'retrieval_param'
      ? (['topK', 'limit'].includes(key) ? Number.isSafeInteger(value) && value > 0 : Number.isFinite(value) && value >= 0 && value <= 1)
      : key === 'triggerKeywords' ? Array.isArray(value) && value.length && value.every(required) : required(value);
    if (!fields[type].includes(key) || !valid) throw Error('禁止修改实验范围之外的字段 ' + key);
  }
}

function compare(base, candidate) {
  const keys = Object.keys(base || {});
  const deltas = {};
  if (!keys.length || keys.length !== Object.keys(candidate || {}).length)
    return { passed: false, reason: '指标不完整' };
  for (const key of keys) {
    const valid = n => Number.isFinite(n) && n >= 0 && (!/Rate$|accuracy/.test(key) || n <= 1);
    if (!directions.has(key) || !Object.hasOwn(candidate, key) || !valid(base[key]) || !valid(candidate[key]))
      return { passed: false, reason: '指标无效或不可比' };
    deltas[key] = candidate[key] - base[key];
  }
  const gains = keys.map(k => deltas[k] * directions.get(k));
  const reason = gains.some(g => g < 0) ? '存在指标退化' : gains.some(g => g > 0) ? '' : '没有明确收益';
  return { passed: !reason, reason, deltas };
}

// Only numeric literals in these two declarations can be edited by the lab.
function retrievalEdits(patch) {
  const source = fs.readFileSync(new URL('./memory.mjs', import.meta.url), 'utf8');
  const edits = [];
  for (const [a, b, pattern] of [
    ['topK', 'limit', /^const DEFAULT_RECALL_LIMIT = (\d+);/m],
    ['threshold', 'minScore', /^const MIN_RECALL_RELEVANCE = ([\d.e+-]+);/m],
  ]) {
    if (patch[a] != null && patch[b] != null && patch[a] !== patch[b]) throw Error('召回参数冲突');
    const value = patch[a] ?? patch[b];
    if (value == null) continue;
    const match = source.match(pattern);
    if (!match) throw Error('无法定位召回参数');
    if (Number(match[1]) !== value) edits.push({ file: 'src/memory.mjs',
      target: match[0], replacement: match[0].replace(match[1], String(value)) });
  }
  if (!edits.length) throw Error('召回参数没有变化');
  return edits;
}

export function createEvolutionLab({ dataDir }) {
  const file = path.join(dataDir, 'evolution-lab.json');
  let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { failures: [], experiments: [] };

  for (const row of state.experiments) row.deploymentState ??= 'experiment_only';
  const staging = new Set();

  function commit(next, row) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify(next));
    state = next;
    return structuredClone(row);
  }

  function failure({ source, category, summary, evidence, targetScope = '' }) {
    if (![source, category, summary].every(required) || !evidence) throw Error('失败记录缺少来源或证据');
    return structuredClone({ id: randomUUID(), source, category, summary: redactSensitiveText(summary),
      evidence, targetScope, status: 'captured_failure', createdAt: Date.now() });
  }
  function captureFailure(input) {
    const row = failure(input);
    return commit({ ...state, failures: [row, ...state.failures] }, row);
  }
  function step(row, status, at = Date.now()) {
    row.status = status;
    row.updatedAt = at;
    row.history.push({ status, at });
  }
  function createExperiment({ failureId, hypothesis, targetType, patch, reproTest }) {
    const origin = state.failures.find(f => f.id === failureId);
    if (!origin) throw Error('没有对应的失败证据');
    validatePatch(targetType, patch, origin.targetScope);
    if (!required(hypothesis) || !(required(reproTest) || required(reproTest?.description)))
      throw Error('必须提供假设与复现用例');
    const row = structuredClone({ id: randomUUID(), failureId, hypothesis, targetType, patch, reproTest, deploymentState: 'experiment_only', history: [] });
    step(row, 'captured_failure', origin.createdAt);
    step(row, 'hypothesis');
    step(row, 'repro_defined');
    return commit({ ...state, experiments: [row, ...state.experiments] }, row);
  }

  function change(id, allowed, update) {
    const row = structuredClone(state.experiments.find(e => e.id === id));
    if (!row || !allowed.includes(row.status)) throw Error('实验不存在或状态不允许此操作');
    update(row);
    const next = { ...state, experiments: [row, ...state.experiments.filter(e => e.id !== id)] };
    if (row.status === 'rolled_back') {
      next.failures = [failure({ source: 'evolution_lab', category: 'rollback', summary: row.rollbackReason,
        evidence: row.id, targetScope: row.targetType }), ...state.failures];
    }
    return commit(next, row);
  }

  function rollback(row, reason) {
    if (staging.has(row.id) || row.deploymentState !== 'experiment_only')
      throw Error('请先在审批队列撤销提案或回滚已应用的补丁');
    row.rollbackReason = reason || '手动回滚';
    step(row, 'rolled_back');
  }
  // Replay ranked retrieval fixtures on isolated data. Neither patches nor tests are executable code.
  function evaluateExperiment(id, metrics) {
    return change(id, ['repro_defined'], row => {
      const { cases, baselineTopK } = row.reproTest;
      if (cases !== undefined) {
        if (row.targetType !== 'retrieval_param' || !row.patch.topK || Object.keys(row.patch).length !== 1 ||
            !Number.isSafeInteger(baselineTopK) || baselineTopK < 1 || !Array.isArray(cases) || !cases.length ||
            !cases.every(c => Array.isArray(c?.rankedIds) && c.rankedIds.every(required) && required(c.expectedId)))
          throw Error('无效的召回复现用例');
        const replay = k => ({ passRate: cases.filter(c => c.rankedIds.slice(0, k).includes(c.expectedId)).length / cases.length });
        metrics = { baselineMetrics: replay(baselineTopK), candidateMetrics: replay(row.patch.topK) };
        row.metricSource = 'local_replay';
      } else {
        row.metricSource = 'supplied';
      }
      const { baselineMetrics, candidateMetrics } = metrics || {};
      row.baselineMetrics = structuredClone(baselineMetrics);
      row.candidateMetrics = structuredClone(candidateMetrics);
      row.comparison = compare(baselineMetrics, candidateMetrics);
      if (row.comparison.deltas) {
        step(row, 'sandbox_tested');
        step(row, 'baseline_compared');
      }
      if (row.comparison.passed) step(row, 'canary_active');
      else rollback(row, row.comparison.reason);
    });
  }
  function clusterFailures() {
    const groups = new Map();
    for (const { source, category, id, summary, createdAt } of state.failures) {
      const key = JSON.stringify([source, category]);
      if (!groups.has(key)) groups.set(key, { source, category, count: 0, failureIds: [],
        latestSummary: summary, lastSeenAt: createdAt });
      const group = groups.get(key);
      group.failureIds.push(id);
      group.count++;
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);
  }

  const eligible = ['canary_active', 'promoted'];
  function deploy(row, next, note) {
    row.deploymentState = next;
    row.updatedAt = Date.now();
    (row.deploymentHistory ??= []).push({ state: next, at: row.updatedAt,
      proposalId: row.proposalId, note: redactSensitiveText(String(note || '')) });
  }

  function markDeploymentState(id, next, note) {
    return change(id, eligible, row => {
      const allowed = row.deploymentState === 'patch_staged' ? 'applied' :
        row.deploymentState === 'applied' ? 'verified_live' : null;
      if (!row.proposalId || !allowed || next !== allowed) throw Error('不允许跳过审批或实机核验');
      if (next === 'verified_live' && !required(note)) throw Error('请提供实机核验记录');
      deploy(row, next, note);
    });
  }

  function syncProposal(id, status) {
    if (!id) return;
    const row = state.experiments.find(e => e.proposalId === id);
    if (!row) return;
    if (status === 'applied' && row.deploymentState === 'patch_staged')
      return markDeploymentState(row.id, 'applied', '已审批应用，尚未实机核验');
    if (['disabled', 'pending'].includes(status))
      return change(row.id, eligible, experiment => deploy(experiment, 'patch_staged', status));
    if (['rejected', 'rolled_back', 'deleted'].includes(status))
      return change(row.id, eligible, experiment => {
        deploy(experiment, 'experiment_only', status);
        delete experiment.proposalId;
      });
  }

  async function stageProposalFromExperiment(id, { selfEvolution } = {}) {
    const row = state.experiments.find(e => e.id === id);
    if (!row || !eligible.includes(row.status) || !row.comparison?.passed ||
        !compare(row.baselineMetrics, row.candidateMetrics).passed) throw Error('实验尚未通过基线对比');
    if (row.deploymentState === 'patch_staged' && row.proposalId) return structuredClone(row);
    if (row.deploymentState !== 'experiment_only') throw Error('实验已经应用');
    if (staging.has(id)) throw Error('实验正在提交审批');
    const origin = state.failures.find(f => f.id === row.failureId);
    if (!origin?.evidence) throw Error('缺少关联失败证据');
    const { patch, hypothesis, targetType, reproTest } = row;
    validatePatch(targetType, patch, [origin.targetScope, hypothesis]);
    const code = targetType === 'retrieval_param';
    const risk = code ? '改变默认召回范围，可能增加延迟或遗漏记忆。审批后需重启并实机核验。'
      : '技能可能误触发或影响回答质量，审批后需核验触发范围。';
    const review = structuredClone({ experimentId: id, failureId: origin.id, source: origin.source,
      category: origin.category, summary: origin.summary, evidence: origin.evidence, hypothesis, reproTest,
      baselineMetrics: row.baselineMetrics, candidateMetrics: row.candidateMetrics,
      comparison: row.comparison, metricSource: row.metricSource, risk, patch });
    const reason = ['失败证据 ' + origin.summary + ' ' + JSON.stringify(origin.evidence),
      '复现 ' + (reproTest.description || reproTest),
      '基线 ' + JSON.stringify(row.baselineMetrics) + ' → ' + JSON.stringify(row.candidateMetrics),
      '风险 ' + risk].join('\n');
    staging.add(id);
    try {
      let result;
      if (code) {
        result = await selfEvolution.proposeCodeUpgrade({ goal: hypothesis + '\n' + reason, reason,
          review, targetFiles: ['src/memory.mjs'], manualEdits: retrievalEdits(patch), runSandboxTests: false });
      } else {
        const text = typeof patch === 'string' ? patch : patch.instructions || patch.text || patch.snippet || patch.template || patch.prompt;
        if (!required(text) || text.length > 1200) throw Error('缺少可应用的技能内容或内容过长');
        result = await selfEvolution.proposeSkill({ name: (patch.name || hypothesis).slice(0, 32) + ' · ' + id.slice(0, 8) + '-' + (row.deploymentHistory?.length || 0),
          description: patch.description || hypothesis, triggerKeywords: patch.triggerKeywords || [patch.name || hypothesis],
          instructions: text.trim().length < 15 ? '在匹配该技能的请求中遵循以下提示：' + text : text,
          autoEnable: false, kind: 'prompt', reason, review });
      }
      const proposal = result?.proposal ?? result?.skill ?? result;
      const proposalId = proposal?.id || proposal?.proposalId;
      if (!required(proposalId) || result?.ok === false || (proposal.status && proposal.status !== 'pending'))
        throw Error(result?.verification?.error || '提案未进入待审批队列');
      return change(id, eligible, experiment => {
        experiment.proposalId = proposalId;
        deploy(experiment, 'patch_staged', '等待人工审批');
      });
    } finally { staging.delete(id); }
  }

  return { captureFailure, createExperiment, evaluateExperiment,
    clusterFailures, stageProposalFromExperiment, markDeploymentState, syncProposal,
    promoteExperiment: id => change(id, ['canary_active'], row => step(row, 'promoted')),
    rollbackExperiment: (id, reason) => change(id, ['repro_defined', 'canary_active', 'promoted'], row => rollback(row, reason)),
    listExperiments: () => structuredClone(state.experiments),
    listFailures: () => structuredClone(state.failures) };
}
