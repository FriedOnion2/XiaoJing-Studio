import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testConfig } from '../helpers/isolated-env.mjs';
import { assertAllowedCodeTarget } from '../../src/evolution-guard.mjs';
import { createMemoryEngine } from '../../src/memory.mjs';
import { createPersonaEngine } from '../../src/persona.mjs';
import { executeProactiveLookup, parseProactiveDirectives } from '../../src/proactive-search.mjs';
import { createSelfEvolutionEngine } from '../../src/self-evolution.mjs';
import {
  AUTO_HEAL_DAILY_LIMIT,
  AUTO_HEAL_MAX_CHANGED_LINES,
  evaluateAutoHealEligibility,
  locateRelevantSourceSnippets,
} from '../../src/self-heal.mjs';
import { createSelfSkillsStore } from '../../src/self-skills.mjs';
import { createTraceHub } from '../../src/trace.mjs';

export async function registerSelfHealTests(test) {
  await test('self-heal: 硬红线保护自愈模块、白名单资格评估与智能源码窗口定位', () => {
    const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    assert.throws(() => assertAllowedCodeTarget(appRoot, 'src/self-heal.mjs'), /硬安全红线/);
    assert.throws(() => assertAllowedCodeTarget(appRoot, 'src/self-heal-rollback.mjs'), /硬安全红线/);

    const okEdit = [{ file: 'src/auto-grounding.mjs', target: 'const a = 1;', replacement: 'const a = 2;' }];
    const okVerif = { ok: true, testsExecuted: true, testsOk: true };
    assert.equal(evaluateAutoHealEligibility({ appRoot, edits: okEdit, verification: okVerif, autoHealCountToday: 0 }).eligible, true);
    assert.equal(evaluateAutoHealEligibility({ appRoot, edits: okEdit, verification: okVerif, autoHealCountToday: AUTO_HEAL_DAILY_LIMIT }).eligible, false);
    assert.equal(evaluateAutoHealEligibility({ appRoot, edits: okEdit, verification: { ok: true, testsExecuted: false, testsOk: true }, autoHealCountToday: 0 }).eligible, false);

    const nonAllowEdit = [{ file: 'src/qq-onebot.mjs', target: 'const a = 1;', replacement: 'const a = 2;' }];
    const rNonAllow = evaluateAutoHealEligibility({ appRoot, edits: nonAllowEdit, verification: okVerif, autoHealCountToday: 0 });
    assert.equal(rNonAllow.eligible, false);
    assert.ok(rNonAllow.reasons.some((r) => r.includes('不在自动修复白名单')));

    const tooLargeEdit = [{ file: 'src/web-explore.mjs', target: 'x', replacement: Array.from({ length: AUTO_HEAL_MAX_CHANGED_LINES + 1 }, (_, i) => `const v${i} = ${i};`).join('\n') }];
    const rLarge = evaluateAutoHealEligibility({ appRoot, edits: tooLargeEdit, verification: okVerif, autoHealCountToday: 0 });
    assert.equal(rLarge.changedLines, AUTO_HEAL_MAX_CHANGED_LINES + 1);
    assert.equal(rLarge.eligible, false);
    assert.ok(rLarge.reasons.some((r) => r.includes('超出自动合入上限')));

    const snippets = locateRelevantSourceSnippets(appRoot, { goal: '修复 Ado_(singer) 右括号截断 URL 问题' });
    assert.ok(snippets.some((s) => s.file === 'src/auto-grounding.mjs' && s.snippet.includes('extractFirstUrl')));
  });

  await test('self-heal: 方案B白名单沙盒全测自动合入、写重启信号、日限额降级与快照回滚', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xj-selfheal-app-'));
    const dataDir = path.join(tmpRoot, 'data');
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'ui'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'src', 'auto-grounding.mjs'), 'export function sample() { return "old_v1"; }\n', 'utf8');
      fs.writeFileSync(path.join(tmpRoot, 'src', 'qq-onebot.mjs'), 'export const tag = "qq_v1";\n', 'utf8');
      fs.writeFileSync(path.join(tmpRoot, 'tests', 'test-all.mjs'), 'import { sample } from "../src/auto-grounding.mjs"; if (!sample()) process.exit(1); console.log("ok");\n', 'utf8');

      const store = testConfig(dataDir);
      const trace = createTraceHub({ dataDir });
      const persona = createPersonaEngine(store);
      const mem = createMemoryEngine(store, { fetchImpl: async () => new Response('', { status: 500 }) });
      const skills = createSelfSkillsStore({ dataDir, traceHub: trace });
      const evo = createSelfEvolutionEngine({
        appRoot: tmpRoot, dataDir, configStore: store, personaEngine: persona, memoryEngine: mem,
        llmEngine: { chat: async () => ({ text: '{}' }) }, selfSkills: skills, traceHub: trace,
      });

      const notices = [];
      // 1) 首次白名单小修：沙盒全测通过 → 自动合入 + 快照 + 重启信号 + 通知老爹
      const r1 = await evo.runSelfHeal({
        goal: '修复 auto-grounding 返回值',
        manualEdits: [{ file: 'src/auto-grounding.mjs', target: 'return "old_v1";', replacement: 'return "fixed_v2";' }],
        autoApply: true,
        runSandboxTests: true,
        onNotifyOwner: (m) => notices.push(m),
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.autoApplied, true);
      assert.equal(r1.proposal.verification.testsExecuted, true);
      assert.equal(r1.proposal.verification.testsOk, true);
      assert.ok(r1.snapshot?.id);
      assert.ok(fs.readFileSync(path.join(tmpRoot, 'src', 'auto-grounding.mjs'), 'utf8').includes('fixed_v2'));
      const sigFile = path.join(dataDir, 'evolution', 'restart-request.json');
      assert.equal(fs.existsSync(sigFile), true);
      assert.equal(JSON.parse(fs.readFileSync(sigFile, 'utf8')).snapshotId, r1.snapshot.id);
      assert.ok(notices[0]?.includes('自动合入') || notices[0]?.includes('自修'));

      // 2) 用满当日额度，下一次应降级为待审批
      let version = 'fixed_v2';
      for (let i = 1; i < AUTO_HEAL_DAILY_LIMIT; i++) {
        const next = 'fixed_v' + (i + 2);
        const step = await evo.runSelfHeal({
          goal: '微调 ' + next,
          manualEdits: [{ file: 'src/auto-grounding.mjs', target: version, replacement: next }],
          autoApply: true, runSandboxTests: true,
        });
        assert.equal(step.autoApplied, true);
        version = next;
      }
      const r2 = await evo.runSelfHeal({
        goal: '二次微调',
        manualEdits: [{ file: 'src/auto-grounding.mjs', target: version, replacement: 'over_limit' }],
        autoApply: true,
        runSandboxTests: true,
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.autoApplied, false);
      assert.equal(r2.proposal.status, 'pending');
      assert.equal(r2.verification.testsExecuted, false);
      assert.ok(fs.readFileSync(path.join(tmpRoot, 'src', 'auto-grounding.mjs'), 'utf8').includes(version));

      // 3) 非白名单文件：无论限额如何一律降级为 pending
      const r3 = await evo.runSelfHeal({
        goal: '修改 qq-onebot',
        manualEdits: [{ file: 'src/qq-onebot.mjs', target: '"qq_v1"', replacement: '"qq_v2"' }],
        autoApply: true,
        runSandboxTests: true,
      });
      assert.equal(r3.autoApplied, false);
      assert.equal(r3.proposal.status, 'pending');

      // 4) 旧快照默认受保护；确认覆盖后回到 old_v1，并生成回滚重启信号
      assert.throws(() => evo.rollbackSnapshot(r1.snapshot.id), /版本不一致/);
      const rb = evo.rollbackSnapshot(r1.snapshot.id, { force: true });
      assert.equal(rb.ok, true);
      assert.ok(fs.readFileSync(path.join(tmpRoot, 'src', 'auto-grounding.mjs'), 'utf8').includes('old_v1'));
      assert.ok(rb.restartSignal?.ok);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('self-heal: 主人私聊放行自修/审批/回滚指令，群聊与非主人严禁越权', async () => {
    const parsed = parseProactiveDirectives('[[SELF_HEAL: 维基链接截断]]\n[[APPROVE_HEAL: evo-123]]\n[[ROLLBACK_HEAL: latest]]', 5);
    assert.deepEqual(parsed.map((p) => p.kind), ['self_heal', 'approve_heal', 'rollback_heal']);

    let calls = [];
    const mockEvo = {
      runSelfHeal: async ({ goal }) => { calls.push(`heal:${goal}`); return { ok: true, autoApplied: true, proposal: { title: goal }, snapshot: { id: 'snap-1' }, eligibility: { files: ['src/auto-grounding.mjs'], changedLines: 3 } }; },
      approveProposal: async (id) => { calls.push(`approve:${id}`); return { ok: true, snapshot: { id: 'snap-2' } }; },
      rollbackSnapshot: (id) => { calls.push(`rollback:${id || 'latest'}`); return { ok: true, snapshot: { id: 'snap-1' } }; },
    };

    // 群聊与未授权访客严禁调用
    for (const d of parsed) {
      const grp = await executeProactiveLookup({ directive: d, channel: 'qq_group', allowSelfHeal: true, selfEvolution: mockEvo });
      assert.equal(grp.text, '');
      const guest = await executeProactiveLookup({ directive: d, channel: 'qq', allowSelfHeal: false, selfEvolution: mockEvo });
      assert.equal(guest.text, '');
    }
    assert.equal(calls.length, 0);

    // 主人私聊正常执行
    for (const d of parsed) {
      const ok = await executeProactiveLookup({ directive: d, channel: 'qq', allowSelfHeal: true, selfEvolution: mockEvo });
      assert.ok(ok.text.length > 10);
    }
    assert.deepEqual(calls, ['heal:维基链接截断', 'approve:evo-123', 'rollback:latest']);
  });

  await test('self-check: 主人私域放行只读自检并阻止密钥泄漏，群聊与访客严禁越权', async () => {
    const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const parsed = parseProactiveDirectives('[[SELF_CHECK: 零结果 冷却 退避]]', 2);
    assert.deepEqual(parsed, [{ kind: 'self_check', query: '零结果 冷却 退避' }]);

    const mockEvo = {
      runSelfCheck: ({ query }) => ({ ok: true, report: `【本机只读自检报告 · ${query}】未实现`, codeHits: ['src/autonomous.mjs:1'], logHits: [] }),
    };
    const grp = await executeProactiveLookup({ directive: parsed[0], channel: 'qq_group', allowSelfHeal: true, selfEvolution: mockEvo });
    assert.equal(grp.text, '');
    const guest = await executeProactiveLookup({ directive: parsed[0], channel: 'qq', allowSelfHeal: false, selfEvolution: mockEvo });
    assert.equal(guest.text, '');
    const owner = await executeProactiveLookup({ directive: parsed[0], channel: 'qq', allowSelfHeal: true, selfEvolution: mockEvo });
    assert.ok(owner.text.includes('只读真实核查结果'));

    const { runSelfCheck } = await import('../../src/self-check.mjs');
    const real = runSelfCheck({
      appRoot,
      dataDir: path.join(os.tmpdir(), 'xj-selfcheck-empty'),
      configStore: { load: () => ({ autonomous: { enabled: true, maxDailyQqPush: 15, minPushIntervalMinutes: 80 } }) },
      traceHub: { list: () => [{ level: 'warn', channel: 'llm', stage: 'err', summary: 'bad key=sk-secretvalue1234567890' }] },
      query: 'src/autonomous.mjs 退避',
    });
    assert.equal(real.ok, true);
    assert.ok(real.report.includes('主动外发未回复退避'));
    assert.ok(!real.report.includes('sk-secretvalue1234567890'));
    assert.ok(real.report.includes('[REDACTED]'));
  });
}
