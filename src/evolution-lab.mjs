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
const MAX_FAILURES = 200;
const DEDUP_WINDOW_MS = 60_000;
const DUPLICATE_FLUSH_MS = 1_000;
const draftTemplates = {
  rate_limit_429: {
    name: '工具限流反馈',
    triggerKeywords: ['限流', '429', '配额', 'RESOURCE_EXHAUSTED'],
    instructions: '遇到工具限流时说明本轮调用受限和仍待完成的工作。有明确等待时长就如实告知，避免在同轮反复调用。',
    reproTest: '回放记录中的限流情景，对比限制说明准确率和同轮重复调用次数。',
  },
  tool_error: {
    name: '工具故障反馈',
    triggerKeywords: ['工具故障', '工具出错', '工具失败'],
    instructions: '工具报错时按已知证据说明失败环节，保留已经查证的结果。没有成功结果时明确指出仍缺少什么信息。',
    reproTest: '回放记录中的工具失败情景，对比故障说明准确率和错误宣称完成的比例。',
  },
};

function classifyFailure(category, summary, httpStatus) {
  if (['policy_blocked', 'rate_limit_429', 'forbidden_403'].includes(category)) return category;
  if (category !== 'tool_error') return category;
  if (/\b(?:SSRF|policy[_ -]blocked)\b|内网|登录墙|人机校验|策略(?:拦截|拒绝|禁止)|(?:未授权|未经授权).{0,8}(?:策略|拒绝|禁止|拦截)|(?:blocked|denied) by (?:the )?(?:security )?policy|(?:login|authentication) required/i.test(summary)) return 'policy_blocked';
  if (Number(httpStatus) === 429 || /\b(?:429|quota|RESOURCE_EXHAUSTED|too many requests|rate[ _-]?limit(?:ed|ing)?)\b|限流|配额耗尽/i.test(summary)) return 'rate_limit_429';
  if (Number(httpStatus) === 403 || /\b(?:403|forbidden)\b/i.test(summary)) return 'forbidden_403';
  return 'tool_error';
}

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

  state.failures = state.failures.map(row => ({ occurrences: 1, lastSeenAt: row.createdAt, ...row,
    category: classifyFailure(row.category, row.summary) }));
  for (const row of state.experiments) {
    row.deploymentState ??= 'experiment_only';
    row.failureEvidence ??= state.failures.find(f => f.id === row.failureId);
  }
  state.failures = state.failures.slice(0, MAX_FAILURES);
  const staging = new Set();
  let duplicateFlush;

  function commit(next, row) {
    next = { ...next, failures: next.failures.slice(0, MAX_FAILURES) };
    fs.mkdirSync(dataDir, { recursive: true });
    atomicWriteFile(file, JSON.stringify(next));
    state = next;
    clearTimeout(duplicateFlush);
    duplicateFlush = undefined;
    return structuredClone(row);
  }

  function flush() {
    if (duplicateFlush) commit(state);
  }

  function failure({ source, category, summary, evidence, targetScope = '', httpStatus }) {
    if (![source, category, summary].every(required) || !evidence) throw Error('失败记录缺少来源或证据');
    const now = Date.now();
    return structuredClone({ id: randomUUID(), source, category: classifyFailure(category, summary, httpStatus),
      summary: redactSensitiveText(summary), evidence, targetScope, status: 'captured_failure',
      createdAt: now, lastSeenAt: now, occurrences: 1 });
  }
  function captureFailure(input) {
    const row = failure(input);
    const same = state.failures.find(f => f.source === row.source && f.category === row.category &&
      f.targetScope === row.targetScope && f.evidence?.replyKind === row.evidence?.replyKind &&
      row.lastSeenAt - f.lastSeenAt <= DEDUP_WINDOW_MS &&
      (['policy_blocked', 'rate_limit_429', 'forbidden_403'].includes(row.category) || f.summary === row.summary));
    if (same) {
      const merged = { ...row, id: same.id, createdAt: same.createdAt, occurrences: same.occurrences + 1 };
      state = { ...state, failures: [merged, ...state.failures.filter(f => f.id !== same.id)].slice(0, MAX_FAILURES) };
      duplicateFlush ??= setTimeout(() => {
        try { flush(); } catch { duplicateFlush = undefined; }
      }, DUPLICATE_FLUSH_MS).unref();
      return structuredClone(merged);
    }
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
    const row = structuredClone({ id: randomUUID(), failureId, failureEvidence: origin,
      hypothesis, targetType, patch, reproTest, deploymentState: 'experiment_only', history: [] });
    step(row, 'captured_failure', origin.createdAt);
    step(row, 'hypothesis');
    step(row, 'repro_defined');
    return commit({ ...state, experiments: [row, ...state.experiments] }, row);
  }

  function autoDraftExperimentFromClusters({ minOccurrences = 3 } = {}) {
    if (!Number.isSafeInteger(minOccurrences) || minOccurrences < 1) throw Error('故障次数阈值必须为正整数');
    const groups = new Map();
    for (const origin of state.failures) {
      if (!Object.hasOwn(draftTemplates, origin.category)) continue;
      const key = JSON.stringify([origin.source, origin.category, origin.targetScope,
        origin.category === 'tool_error' ? origin.summary : '']);
      if (!groups.has(key)) groups.set(key, { origin, count: 0 });
      groups.get(key).count += origin.occurrences;
    }
    const drafts = [];
    for (const [clusterKey, { origin, count }] of groups) {
      if (count < minOccurrences || state.experiments.some(e => e.clusterKey === clusterKey &&
        (e.status !== 'rolled_back' || e.failureEvidence?.lastSeenAt >= origin.lastSeenAt))) continue;
      const { name, triggerKeywords, instructions, reproTest } = draftTemplates[origin.category];
      const patch = { name, triggerKeywords, instructions };
      try { validatePatch('skill', patch, origin.targetScope); } catch { continue; }
      const row = { id: randomUUID(), failureId: origin.id, failureEvidence: origin, clusterKey, occurrences: count,
        hypothesis: `${name}能提高故障反馈的准确性`, targetType: 'skill', patch, reproTest,
        deploymentState: 'experiment_only', history: [] };
      step(row, 'captured_failure', origin.createdAt);
      step(row, 'hypothesis');
      drafts.push(row);
    }
    return drafts.length ? commit({ ...state, experiments: [...drafts, ...state.experiments] }, drafts) : [];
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
    return change(id, ['hypothesis', 'repro_defined'], row => {
      if (row.status === 'hypothesis') {
        if (!metrics?.baselineMetrics || !metrics?.candidateMetrics) throw Error('请提供实际离线回放的基线与候选指标');
        step(row, 'repro_defined');
      }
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
    for (const { source, category, id, summary, lastSeenAt, occurrences } of state.failures) {
      const key = JSON.stringify([source, category]);
      if (!groups.has(key)) groups.set(key, { source, category, count: 0, failureIds: [],
        latestSummary: summary, lastSeenAt });
      const group = groups.get(key);
      group.failureIds.push(id);
      group.count += occurrences;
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
    const origin = row.failureEvidence ?? state.failures.find(f => f.id === row.failureId);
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

  return { captureFailure, flush, createExperiment, autoDraftExperimentFromClusters, evaluateExperiment,
    clusterFailures, stageProposalFromExperiment, markDeploymentState, syncProposal,
    promoteExperiment: id => change(id, ['canary_active'], row => step(row, 'promoted')),
    rollbackExperiment: (id, reason) => change(id, ['hypothesis', 'repro_defined', 'canary_active', 'promoted'], row => rollback(row, reason)),
    listExperiments: () => structuredClone(state.experiments),
    listFailures: () => structuredClone(state.failures) };
}
