import { registerSelectionTests } from './suites/selection.mjs';
import { registerScheduleTests } from './suites/wake-schedule.mjs';
import { registerHandoffTests } from './suites/handoff.mjs';
import { registerDraftRoutingTests } from './suites/draft-routing.mjs';
import { registerExplorationControls } from './suites/exploration-controls.mjs';
import { registerInterestTests } from './suites/interests.mjs';
import { registerAgencyTests } from './suites/agency.mjs';
import { registerGrowthTests } from './suites/growth.mjs';
import { registerV311TemporalAnchorsTests } from './suites/v311-temporal-anchors.mjs';
import { registerContinuityTests } from './suites/continuity.mjs';
import { registerV370Tests } from './suites/v370-slim-disclosure.mjs';
import { registerV371Tests } from './suites/v371-evo-hardening.mjs';
import { cleanupTempDirs } from './helpers/isolated-env.mjs';
import { registerAuditFixTests } from './suites/audit-regressions.mjs';
import { registerCompanionAuditTests } from './suites/companion-audit-fixes.mjs';
import { registerCoreMemoryPersonaTests } from './suites/core-memory-persona.mjs';
import { registerServerCapabilitiesMcpTests } from './suites/server-capabilities-mcp.mjs';
import { registerExploreBiliSearchTests } from './suites/explore-bili-search.mjs';
import { registerAutonomousVisionQqTests } from './suites/autonomous-vision-qq.mjs';
import { registerMemoryGraphPprTests } from './suites/memory-graph-ppr.mjs';
import { registerSelfHealTests } from './suites/self-heal.mjs';
import { registerVideoWatchAndMemoryV2Tests } from './suites/video-watch-and-memory-v2.mjs';
import { registerBiliStyleGuardTests } from './suites/bili-style-guard.mjs';
import { registerPersonaAutonomyTests } from './suites/persona-autonomy.mjs';
import { registerCompanionV2FeatureTests } from './suites/companion-v2-features.mjs';
import { registerV12FrontierTests } from './suites/v12-frontier-features.mjs';
import { registerV163FixTests } from './suites/v163-fixes.mjs';

import { registerV164Tests } from './suites/v164-security-lean.mjs';

import { registerV170Tests } from './suites/v170-task-ledger.mjs';

import { registerV175Tests } from './suites/v175-life-autonomy.mjs';

import { registerV180Tests } from './suites/v180-creative-review.mjs';
import { registerV210Tests } from './suites/v210-eof-resilience.mjs';
import { registerV200Tests } from './suites/v200-cognitive-evolution.mjs';

import { registerV220Tests } from './suites/v220-cognition-delivery.mjs';

import { registerV240Tests } from './suites/v240-creative-life-loop.mjs';

import { registerV300Tests } from './suites/v300-multimodal-duplex.mjs';
import { registerV260Tests } from './suites/v260-memory-perf-evo-lab.mjs';

import { registerV301Tests } from './suites/v301-live-fixes.mjs';
import { registerV302Tests } from './suites/v302-space-md-and-lab.mjs';

const results = [];
const failed = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`✅ ${name}`); }
  catch (error) { failed.push({ name, error }); results.push({ name, ok: false }); console.error(`❌ ${name}\n`, error); }
}

try {
  await registerAuditFixTests(test);
  await registerCompanionAuditTests(test);
  await registerCoreMemoryPersonaTests(test);
  await registerServerCapabilitiesMcpTests(test);
  await registerExploreBiliSearchTests(test);
  await registerAutonomousVisionQqTests(test);
  await registerMemoryGraphPprTests(test);
  await registerSelfHealTests(test);
  await registerVideoWatchAndMemoryV2Tests(test);
  await registerBiliStyleGuardTests(test);
  await registerPersonaAutonomyTests(test);
  await registerCompanionV2FeatureTests(test);
  await registerV12FrontierTests(test);
  await registerV163FixTests(test);
  await registerV164Tests(test);
  await registerV170Tests(test);
  await registerV175Tests(test);
  await registerV180Tests(test);
  await registerV200Tests(test);
  await registerV210Tests(test);
  await registerV220Tests(test);
  await registerV240Tests(test);
  await registerV260Tests(test);
  await registerV300Tests(test);
  await registerV301Tests(test);
  await registerV302Tests(test);
  await registerGrowthTests(test);
  await registerV311TemporalAnchorsTests(test);
  await registerAgencyTests(test);
  await registerSelectionTests(test);
  await registerInterestTests(test);
  await registerExplorationControls(test);
  await registerHandoffTests(test);
  await registerDraftRoutingTests(test);
  await registerScheduleTests(test);
  await registerContinuityTests(test);
  await registerV370Tests(test);
  await registerV371Tests(test);
} finally {
  cleanupTempDirs();
}
console.log(`[小鲸独立舱] 测试完成：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
