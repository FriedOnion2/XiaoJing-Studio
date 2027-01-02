import { readJsonBody, sendJson } from './http.mjs';

export function createEvolutionRoutes({
  selfSkills, selfEvolution,
}) {
  return [
    ['GET /api/evolution/overview', async (_req, res) => {
      sendJson(res, 200, { ok: true, ...selfEvolution.overview() });
    }],
    ['POST /api/evolution/reflect', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await selfEvolution.runCognitiveReflection({
        focus: body.focus || '',
        useLlm: body.useLlm !== false,
      }));
    }],
    ['POST /api/evolution/propose-code', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await selfEvolution.proposeCodeUpgrade({
        goal: body.goal || '',
        targetFiles: Array.isArray(body.targetFiles) ? body.targetFiles : [],
        runSandboxTests: false,
      }));
    }],
    ['POST /api/evolution/self-heal', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await selfEvolution.runSelfHeal({
        goal: body.goal || '',
        targetFiles: Array.isArray(body.targetFiles) ? body.targetFiles : [],
        autoApply: body.autoApply !== false,
        runSandboxTests: body.runSandboxTests !== false,
        trigger: body.trigger || 'api',
      }));
    }],
    ['POST /api/evolution/approve', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await selfEvolution.approveProposal(body.id, { runSandboxTests: body.runSandboxTests !== false }));
    }],
    ['POST /api/evolution/reject', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, proposal: selfEvolution.rejectProposal(body.id, body.reason || '') });
    }],
    ['POST /api/evolution/rollback', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, selfEvolution.rollbackSnapshot(body.snapshotId || '', { force: body.force === true }));
    }],
    ['POST /api/skills/propose', async (req, res) => {
      const body = await readJsonBody(req);
      if (body.goal) {
        sendJson(res, 200, await selfEvolution.proposeSkillFromGoal({ goal: body.goal }));
      } else {
        sendJson(res, 200, { ok: true, skill: selfSkills.proposeSkill(body) });
      }
    }],
    ['POST /api/skills/status', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, skill: selfSkills.setSkillStatus(body.id, body.status) });
    }],
    ['POST /api/skills/delete', async (req, res) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, selfSkills.deleteSkill(body.id));
    }],
  ];
}
