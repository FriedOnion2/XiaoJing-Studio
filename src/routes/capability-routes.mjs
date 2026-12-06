import http from 'node:http';
import { exportCapabilityConfig, importCapabilityConfig, resetCapabilityConfig, testCapabilityConnection } from '../capability-import.mjs';
import { CAPABILITY_ROLES, resolveRoleTarget } from '../capability-router.mjs';
import { bootstrapWorkspace, getOnboardingStatus } from '../onboarding.mjs';
import { readJsonBody, sendJson } from './http.mjs';

export function createCapabilityRoutes({
  configStore, traceHub, memoryEngine, llmEngine, visionEngine, mcpClient,
}) {
  return [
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
      const item = {
        id,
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
