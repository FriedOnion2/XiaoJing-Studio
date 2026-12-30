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
  const compact = raw.toLowerCase().replace(/[\s_./\\-]/g, '');
  if (/guard|safety|security|redline|baseline|benchmark|test(suite|all|s)|companioneval|permission|policy|publish|public|release|autopost|autopush|autoapprove|安全|红线|测试|基准|权限|守卫|发布|公开|外发/.test(compact)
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

export function createEvolutionLab({ dataDir }) {
  const file = path.join(dataDir, 'evolution-lab.json');
  let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { failures: [], experiments: [] };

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
    const row = structuredClone({ id: randomUUID(), failureId, hypothesis, targetType, patch, reproTest, history: [] });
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
  return { captureFailure, createExperiment, evaluateExperiment,
    promoteExperiment: id => change(id, ['canary_active'], row => step(row, 'promoted')),
    rollbackExperiment: (id, reason) => change(id, ['repro_defined', 'canary_active', 'promoted'], row => rollback(row, reason)),
    listExperiments: () => structuredClone(state.experiments),
    listFailures: () => structuredClone(state.failures) };
}
