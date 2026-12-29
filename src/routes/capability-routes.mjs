import { createCapabilityRequests } from '../capability-requests.mjs';
import { MCP_RECOMMENDED_CATALOG } from '../mcp-client.mjs';
import http from 'node:http';
import { probeAgyModels, resolveAgyBinary } from '../agy-cli.mjs';
import { exportCapabilityConfig, importCapabilityConfig, resetCapabilityConfig, testCapabilityConnection } from '../capability-import.mjs';
import { CAPABILITY_ROLES, resolveRoleTarget } from '../capability-router.mjs';
import { bootstrapWorkspace, getOnboardingStatus } from '../onboarding.mjs';
import { readJsonBody, sendJson } from './http.mjs';

export function createCapabilityRoutes({
  configStore, traceHub, memoryEngine, llmEngine, visionEngine, mcpClient,
}) {
  let liveModelsCache = null;
  let liveModelsInFlight = null;
  const LIVE_MODELS_TTL_MS = 45_000;

  const requests = createCapabilityRequests(configStore.dataDir);
  async function queryLiveModels({ force = false } = {}) {
    if (!force && liveModelsCache && (Date.now() - liveModelsCache.at) < LIVE_MODELS_TTL_MS) {
      return liveModelsCache.data;
    }
    if (!force && liveModelsInFlight) return liveModelsInFlight;
    const run = (async () => {
      const cfg = configStore.load();
      const configured = Array.isArray(cfg.llm?.providers) ? cfg.llm.providers : [];
      let agyOk = false;
      let agyModels = [];
      let agyError = '';
      if (resolveAgyBinary().found) {
        try {
          const probe = await probeAgyModels({});
          agyOk = Boolean(probe?.ok);
          if (Array.isArray(probe?.sampleModels)) agyModels = probe.sampleModels.filter(Boolean);
          if (!agyOk) agyError = String(probe?.errorMessage || '');
        } catch (err) {
          agyError = String(err?.message || err).slice(0, 120);
        }
      }
      const existingAgyModels = new Set(
        configured
          .filter((p) => (p.transport === 'agy-cli' || p.protocol === 'agy-cli' || String(p.baseURL || '').startsWith('agy-cli://')))
          .map((p) => String(p.model || '').trim())
          .filter(Boolean),
      );
      const extraProviders = agyModels
        .filter((m) => !existingAgyModels.has(m))
        .map((m) => ({
          id: `agy:${m}`,
          name: `Antigravity 实时 (${m})`,
          model: m,
          transport: 'agy-cli',
          protocol: 'agy-cli',
          live: true,
        }));
      const models = [...new Set([
        ...agyModels,
        ...configured.map((p) => String(p.model || '').trim()),
      ].filter(Boolean))];
      const data = {
        ok: true,
        probedAt: new Date().toISOString(),
        agyOk,
        ...(agyError ? { agyError } : {}),
        agyModels,
        models,
        extraProviders,
      };
      liveModelsCache = { at: Date.now(), data };
      return data;
    })().finally(() => { liveModelsInFlight = null; });
    liveModelsInFlight = run;
    return run;
  }

  return [
    ['GET /api/llm/live-models', async (_req, res, urlObj) => {
      const force = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('force') === '1';
      sendJson(res, 200, await queryLiveModels({ force }));
    }],
    ['GET /api/capabilities/overview', async (_req, res) => {
      const secrets = configStore.getMaskedSecretsSummary();
      const slots = {};
      for (const role of CAPABILITY_ROLES) {
        const resolved = resolveRoleTarget(configStore, role);
        const p = resolved.provider || resolved;
        slots[role] = {
          mode: resolved.mode,
          protocol: p.protocol || 'openai-chat',
          baseURL: p.baseURL || '',
          model: p.model || '',
          ...(p.dimensions != null ? { dimensions: Number(p.dimensions || 0) } : {}),
          hasKey: Boolean(secrets.roles?.[role]?.configured || resolved.apiKey),
          maskedKey: secrets.roles?.[role]?.masked || '',
        };
      }
      sendJson(res, 200, { ok: true, slots });
    }],
    ['POST /api/capabilities/import', async (req, res) => {
      const body = await readJsonBody(req);
      const result = importCapabilityConfig(configStore, body);
      traceHub.record({ channel: 'system', stage: 'info', summary: `能力槽位「${result.role}」已分开导入（${result.imported.protocol} · ${result.imported.model || result.imported.baseURL}）` });
      sendJson(res, 200, { ...result, secrets: configStore.getMaskedSecretsSummary(result.config) });
    }],
    ['POST /api/capabilities/reset', async (req, res) => {
      const body = await readJsonBody(req);
      const result = resetCapabilityConfig(configStore, body.role);
      traceHub.record({ channel: 'system', stage: 'info', summary: `能力槽位「${result.role}」已重置为默认方式` });
      sendJson(res, 200, { ...result, secrets: configStore.getMaskedSecretsSummary(result.config) });
    }],
    ['POST /api/capabilities/test', async (req, res) => {
      const body = await readJsonBody(req);
      const probe = await testCapabilityConnection({
        configStore, llmEngine, visionEngine, memoryEngine, role: body.role || 'thinking', livePing: Boolean(body.livePing),
      });
      sendJson(res, 200, { ok: true, probe });
    }],
    ['GET /api/capabilities/export', async (_req, res, urlObj) => {
      const role = urlObj.searchParams.get('role') || 'thinking';
      sendJson(res, 200, { ok: true, template: exportCapabilityConfig(configStore, role) });
    }],
    ['GET /api/onboarding/status', async (_req, res) => {
      sendJson(res, 200, { ok: true, ...getOnboardingStatus(configStore) });
    }],
    ['POST /api/onboarding/bootstrap', async (req, res) => {
      const body = await readJsonBody(req);
      const out = bootstrapWorkspace(configStore, body);
      traceHub.record({ channel: 'system', stage: 'info', summary: `完成新手引导初始化（创建 ${out.createdFiles.length} 个基础文件）` });
      sendJson(res, 200, out);
    }],
    ['POST /api/onboarding/quick-setup', async (req, res) => {
      const body = await readJsonBody(req);
      const out = bootstrapWorkspace(configStore, body);
      traceHub.record({ channel: 'system', stage: 'info', summary: '完成云端极简开箱引导配置' });
      sendJson(res, 200, out);
    }],
    ['GET /api/mcp/catalog', async (_req, res) => {
      sendJson(res, 200, { ok: true, catalog: MCP_RECOMMENDED_CATALOG });
    }],
    ['GET /api/capabilities/requests', async (_req, res) => {
      sendJson(res, 200, { ok: true, requests: requests.list() });
    }],
    ['POST /api/capabilities/requests/resolve', async (req, res) => {
      const body = await readJsonBody(req);
      try { sendJson(res, 200, { ok: true, request: requests.resolve(body) }); }
      catch (err) { sendJson(res, 400, { ok: false, error: err.message }); }
    }],
    ['GET /api/mcp/servers', async (_req, res) => {
      sendJson(res, 200, { ok: true, servers: mcpClient.getServers({ includeDisabled: true }) });
    }],
    ['POST /api/mcp/servers', async (req, res) => {
      const body = await readJsonBody(req);
      const cur = [...(configStore.load()?.mcp?.servers || [])];
      if (body.action === 'remove' && body.id) {
        const next = cur.filter((s) => s.id !== body.id);
        configStore.save({ mcp: { servers: next } });
        sendJson(res, 200, { ok: true, servers: next });
        return;
      }
      const id = String(body.id || `mcp-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '-');
      const previous = cur.find(s => s.id === id);
      const item = {
        id,
        env: body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? body.env : previous?.env,
        allowAutonomous: typeof body.allowAutonomous === 'boolean' ? body.allowAutonomous : previous?.allowAutonomous,
        name: String(body.name || id).slice(0, 48),
        transport: body.transport === 'http' ? 'http' : 'stdio',
        command: String(body.command || '').trim(),
        args: Array.isArray(body.args) ? body.args.map(String) : String(body.args || '').split(/\s+/).filter(Boolean),
        url: String(body.url || '').trim(),
        headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
        enabled: body.enabled !== false,
        allowInGroup: Boolean(body.allowInGroup),
        tools: Array.isArray(body.tools) ? body.tools : (cur.find((x) => x.id === id)?.tools || []),
      };
      const idx = cur.findIndex((s) => s.id === id);
      if (idx >= 0) cur[idx] = item;
      else cur.push(item);
      configStore.save({ mcp: { servers: cur } });
      sendJson(res, 200, { ok: true, server: item, servers: cur });
    }],
    ['POST /api/mcp/test', async (req, res) => {
      const body = await readJsonBody(req);
      const probed = await mcpClient.testServer(body.server || body.id);
      sendJson(res, 200, probed);
    }],
    ['POST /api/llm/test', async (req, res) => {
      const body = await readJsonBody(req);
      const probe = await llmEngine.testProviderConnection(body.providerId || '');
      sendJson(res, 200, { ok: true, probe });
    }],
  ];
}
