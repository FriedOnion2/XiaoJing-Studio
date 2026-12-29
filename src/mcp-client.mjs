import { readResponseTextLimited } from './http-utils.mjs';
/**
 * 零依赖 MCP (Model Context Protocol) 客户端：
 *   - 支持 Stdio (JSON-RPC 2.0 over stdin/stdout) 与 Streamable HTTP (JSON / SSE) 两种传输；
 *   - 默认私聊专属（allowInGroup: false），防止 QQ 群友越权驱动本机 MCP 工具；
 *   - 结果自动裁切（≤1400字）防上下文膨胀，全链路可观测。
 */
import { spawn } from 'node:child_process';
import { redactSensitiveText } from './trace.mjs';

// Templates are inert until an owner reviews and configures a server.
export const MCP_RECOMMENDED_CATALOG = Object.freeze([
  ['filesystem', 'Filesystem 沙盒', '只读挂载专用目录，使用本地审核过的镜像', 'docker',
    ['run', '--pull=never', '--rm', '-i', '--network=none', '--mount', 'type=bind,src=<sandbox-directory>,dst=/projects,readonly',
      'mcp/filesystem', '/projects'], ['list_directory', 'read_text_file']],
  ['fetch', 'Fetch', '使用预装模块，配置出站网络限制后再启用', 'python', ['-I', '-m', 'mcp_server_fetch'], ['fetch']],
  ['github', 'GitHub', '在该服务 env 单独配置限仓库只读 GITHUB_PERSONAL_ACCESS_TOKEN', 'github-mcp-server',
    ['stdio', '--read-only', '--toolsets', 'repos,issues'], ['get_file_contents', 'list_issues']],
  ['time', 'Time / Calendar', '使用预装模块查询时间和时区', 'python', ['-I', '-m', 'mcp_server_time'],
    ['get_current_time', 'convert_time']],
  ['sqlite', 'SQLite 只读分析', '使用 0xOmarA/mcp-server-sqlite 和只读数据库副本', 'mcp-server-sqlite',
    ['--database', '<readonly-database>', '--preset', 'read-only'], ['list_tables', 'describe_table']],
].map(([id, name, guidance, command, args, tools]) => Object.freeze({
  id, name, guidance, transport: 'stdio', command,
  args: Object.freeze(args), enabled: false, allowInGroup: false, allowAutonomous: false,
  tools: Object.freeze(tools.map(name => Object.freeze({ name }))),
})));

const readOnlyTools = new Set(['get_current_time', 'convert_time', 'list_directory', 'read_text_file',
  'read_file', 'list_files', 'get_file_info', 'get_file_contents', 'list_issues', 'get_issue',
  'list_tables', 'describe_table', 'search', 'get_weather']);

export function canCallAutonomously(server, name) {
  if (server.allowAutonomous !== undefined) return server.allowAutonomous === true;
  return readOnlyTools.has(name) && Boolean(server.tools?.some(t => t.name === name && t.readOnlyHint !== false));
}

function normalizeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  return args;
}

const MAX_MCP_HTTP_BYTES = 1024 * 1024;

function parseSseOrJson(text, expectId = null) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && expectId != null) {
        return parsed.find((p) => p?.id === expectId) || null;
      }
      if (expectId != null && parsed?.id != null && parsed.id !== expectId) return null;
      return parsed;
    } catch {}
  }
  const payloads = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const s = line.slice(5).trim();
      if (s && s !== '[DONE]') {
        try { payloads.push(JSON.parse(s)); } catch {}
      }
    }
  }
  if (!payloads.length) return null;
  if (expectId != null) {
    return payloads.find((p) => p?.id === expectId) || null;
  }
  return payloads[payloads.length - 1];
}

const readTextLimited = readResponseTextLimited;

function flattenToolResult(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) {
    return result.content.map((c) => {
      if (c?.type === 'text') return String(c.text || '');
      if (c?.text) return String(c.text);
      return JSON.stringify(c);
    }).filter(Boolean).join('\n');
  }
  if (result?.structuredContent) return JSON.stringify(result.structuredContent);
  return JSON.stringify(result ?? {});
}

export function createMcpClient({ configStore, traceHub = null, fetchImpl = globalThis.fetch, spawnImpl = spawn }) {
  function getServers({ includeDisabled = false } = {}) {
    const list = configStore.load()?.mcp?.servers;
    const arr = Array.isArray(list) ? list : [];
    return includeDisabled ? arr : arr.filter((s) => s && s.enabled !== false && s.id);
  }

  async function rpcStdio(server, requests, timeoutMs = 15000) {
    if (!server?.command) throw new Error('MCP Stdio 缺少启动命令 (command)');
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    const env = Object.create(null);
    for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'COMSPEC', 'HOME', 'USERPROFILE', 'PYTHONUTF8']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    for (const [key, value] of Object.entries(normalizeArgs(server.env))) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(key)) throw Error('无效的 MCP 环境变量名称');
      if (process.platform === 'win32') {
        const old = Object.keys(env).find(k => k.toUpperCase() === key.toUpperCase());
        if (old) delete env[old];
      }
      env[key] = String(value);
    }
    const wantIds = new Set(requests.filter((r) => r.id != null).map((r) => r.id));
    const responses = new Map();

    return new Promise((resolve, reject) => {
      let settled = false;
      let buf = '';
      let errBuf = '';
      const child = spawnImpl(String(server.command), args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const finish = (err = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill(); } catch {}
        if (err) reject(err);
        else resolve(responses);
      };
      let nextIdx = 0;
      const writeNext = (req) => {
        if (!req || settled) return;
        child.stdin?.write(`${JSON.stringify(req)}\n`, 'utf8');
      };
      const flushTailRequests = () => {
        while (nextIdx < requests.length) {
          writeNext(requests[nextIdx]);
          nextIdx += 1;
        }
      };

      const timer = setTimeout(() => finish(new Error(`MCP Stdio 超时 (${timeoutMs}ms)`)), timeoutMs);
      child.stdout?.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg?.id != null) {
              responses.set(msg.id, msg);
              if (requests[0]?.id != null && msg.id === requests[0].id && nextIdx === 1) {
                flushTailRequests();
              }
              if (wantIds.size && [...wantIds].every((id) => responses.has(id))) {
                try { child.stdin?.end(); } catch {}
                finish();
              }
            }
          } catch {}
        }
      });
      child.stderr?.on('data', (c) => { errBuf = `${errBuf}${c.toString('utf8')}`.slice(-400); });
      child.on('error', (err) => finish(new Error(`启动 MCP 失败：${err.message}`)));
      child.on('close', (code) => {
        if (!settled) finish(responses.size ? null : new Error(`MCP 退出(${code})：${redactSensitiveText(errBuf)}`));
      });
      try {
        if (requests.length > 0) {
          writeNext(requests[0]);
          nextIdx = 1;
          if (requests[0].id == null || requests.length === 1) {
            flushTailRequests();
          }
        }
      } catch (e) { finish(e); }
    });
  }

  async function rpcHttp(server, requests, timeoutMs = 15000) {
    const url = String(server?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('MCP HTTP 缺少有效 URL');
    let sessionId = '';
    const responses = new Map();
    for (const req of requests) {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(server.headers && typeof server.headers === 'object' ? server.headers : {}),
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(req), signal: AbortSignal.timeout(timeoutMs) });
      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) sessionId = sid;
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
      if (req.id != null) {
        const bodyText = await readTextLimited(res, MAX_MCP_HTTP_BYTES);
        const parsed = parseSseOrJson(bodyText, req.id);
        if (parsed) responses.set(req.id, parsed);
      }
    }
    return responses;
  }

  async function runSequence(server, opReq, timeoutMs = 15000) {
    const seq = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'xiaojing-studio', version: '1.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { ...opReq, jsonrpc: '2.0', id: 2 },
    ];
    const map = server.transport === 'http'
      ? await rpcHttp(server, seq, timeoutMs)
      : await rpcStdio(server, seq, timeoutMs);
    const msg = map.get(2);
    if (!msg) throw new Error('MCP 未返回响应');
    if (msg.error) throw new Error(`MCP 错误：${msg.error.message || JSON.stringify(msg.error)}`);
    return msg.result;
  }

  async function testServer(target) {
    const srv = typeof target === 'string' ? getServers({ includeDisabled: true }).find((s) => s.id === target) : target;
    if (!srv) throw new Error('找不到指定的 MCP 服务');
    const result = await runSequence(srv, { method: 'tools/list', params: {} }, Number(srv.timeoutMs) || 15000);
    const tools = Array.isArray(result?.tools)
      ? result.tools.map((t) => ({ name: String(t.name || ''), ...(typeof t.annotations?.readOnlyHint === 'boolean' ? { readOnlyHint: t.annotations.readOnlyHint } : {}), description: String(t.description || '').slice(0, 120) })).filter((t) => t.name)
      : [];
    if (typeof target === 'string' || srv.id) {
      const cfg = configStore.load();
      const next = (cfg.mcp?.servers || []).map((s) => (s.id === srv.id ? { ...s, tools } : s));
      if (next.some((s) => s.id === srv.id)) configStore.save({ mcp: { servers: next } });
    }
    traceHub?.record({ channel: 'system', stage: 'info', summary: `MCP「${srv.name || srv.id}」探测成功（${tools.length} 个工具）` });
    return { ok: true, id: srv.id || '', tools };
  }

  async function callTool({ serverId, toolName, args = {}, isGroup = false, isOwner = true, channel = 'direct', caller = channel === 'autonomous' ? 'autonomous' : 'owner', correlationId = '' }) {
    const srv = getServers().find((s) => s.id === serverId);
    if (!srv) throw new Error(`未找到已启用的 MCP 服务「${serverId}」`);
    if (!['owner', 'autonomous'].includes(caller)) throw Error('未知 MCP 调用方');
    if ((caller === 'autonomous' || channel === 'autonomous') && !canCallAutonomously(srv, toolName)) {
      throw Error('此 MCP 工具未授权自主调用');
    }
    if (isGroup && !srv.allowInGroup) throw new Error(`安全边界：MCP「${serverId}」未开启群聊放行`);
    if (caller !== 'autonomous' && !isGroup && !isOwner && !srv.allowInGroup) throw new Error(`安全边界：MCP「${serverId}」仅限主人使用`);
    const result = await runSequence(srv, { method: 'tools/call', params: { name: toolName, arguments: normalizeArgs(args) } }, Number(srv.timeoutMs) || 15000);
    const text = flattenToolResult(result).replace(/\s+\n/g, '\n').trim().slice(0, 1400);
    if (result?.isError) {
      throw new Error(text || `MCP 工具 ${serverId}.${toolName} 返回执行错误`);
    }
    traceHub?.record({ correlationId, channel, stage: 'recall', summary: `调用 MCP ${serverId}.${toolName}（返回 ${text.length} 字）` });
    return { ok: true, text, serverId, toolName };
  }

  function buildMcpPromptSection({ isGroup = false, isOwner = true } = {}) {
    const servers = getServers().filter((s) => s.allowInGroup || (!isGroup && isOwner));
    if (!servers.length) return '';
    const lines = servers.map((s) => {
      const toolStr = (s.tools || []).length
        ? s.tools.slice(0, 10).map((t) => `${t.name}${t.description ? `(${t.description.slice(0, 32)})` : ''}`).join('、')
        : '（待探测，可在控制台测活或直接按已知工具名调用）';
      return `- ${s.id} [${s.name || s.id}]: ${toolStr}`;
    });
    return `【已挂载外部 MCP 工具（如需调用，单行输出 [[MCP: serverId.toolName {"参数":"值"}]]）】\n${lines.join('\n')}`;
  }

  return { getServers, testServer, callTool, buildMcpPromptSection };
}
