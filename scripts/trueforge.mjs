import { readFile } from 'node:fs/promises';

export const trueForgeUrl = 'http://localhost:8790';
export const agentName = 'ghost-refunds-demo';
export const connectorName = 'ghost-refunds-simulator';
export const executionTool = 'execute_retry_plan';
export const investigationPrompt = 'Investigate INC-017, recover the evidence, and prepare only the refunds proven unsent for approval.';

const apiPrefix = '/api/v1';
const agentDescription = 'Neural Ninjazz local Ghost Refunds demo managed by the project launcher.';
const connectorDescription = 'Ghost Refunds synthetic outbox, provider, settlement and report tools.';
const tools = [
  'read_refund_queue', 'inspect_outbox', 'lookup_gateway', 'lookup_settlement_export',
  'prepare_retry_plan', executionTool, 'get_incident_report',
];

export class TrueForgeRequestError extends Error {
  constructor(method, path, status) {
    super(`TrueForge returned HTTP ${status} for ${method} ${path}.`);
    this.status = status;
  }
}

export function clientForTrueForge({ baseUrl = trueForgeUrl, send = fetch, signal } = {}) {
  async function request(path, { method = 'GET', body, allowMissing = false } = {}) {
    const timeout = AbortSignal.timeout(7000);
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await send(`${baseUrl}${apiPrefix}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (response.status === 404 && allowMissing) return null;
    if (!response.ok) throw new TrueForgeRequestError(method, path, response.status);
    return (await response.json()).data;
  }

  return { request, async models() { return request('/models'); } };
}

export function selectGeminiModel(models, requestedName) {
  if (requestedName) {
    return models.find((model) => model.name === requestedName);
  }
  const aliases = (model) => [model.model_id, model.canonical_model, model.name]
    .filter(Boolean).map((alias) => alias.toLowerCase().split('/').at(-1));
  const gemini = models.filter((model) => aliases(model).some((alias) => /^gemini-.*flash/.test(alias)));
  return gemini.find((model) => aliases(model).includes('gemini-3.8-flash')) ?? gemini[0];
}

function includesSettings(saved, expected) {
  if (Array.isArray(expected)) {
    return Array.isArray(saved) && saved.length === expected.length && expected.every((value, i) => includesSettings(saved[i], value));
  }
  if (expected && typeof expected === 'object') {
    return Boolean(saved && Object.entries(expected).every(([key, value]) => includesSettings(saved[key], value)));
  }
  return saved === expected;
}

export async function configureTrueForge({ client, mcpUrl, modelName }) {
  const settingsPath = '/settings/mcp-servers';
  const connector = await client.request(`${settingsPath}/${connectorName}`, { allowMissing: true });
  if (connector?.manifest?.url !== mcpUrl) {
    if (connector && connector.manifest?.description !== connectorDescription) {
      throw new Error(`A connector called ${connectorName} already belongs to another configuration.`);
    }
    const manifest = { type: 'remote', name: connectorName, url: mcpUrl, description: connectorDescription };
    await client.request(settingsPath, { method: connector ? 'PUT' : 'POST', body: { manifest } });
  }

  const discovered = await client.request(`/mcp-servers/${connectorName}/tools`);
  const names = new Set(discovered.map((tool) => tool.name));
  if (tools.some((name) => !names.has(name))) {
    throw new Error('TrueForge reached the connector, but the running simulator lacks the current tools. Run this project version on port 8791.');
  }

  const instructions = await readFile(new URL('../AGENT.md', import.meta.url), 'utf8');
  const manifest = {
    instructions,
    model: { type: 'fixed', name: modelName },
    mcp_servers: [{ name: connectorName, enable_tools: tools, require_approval_for_tools: [executionTool], preload: true }],
    config: {
      dynamic_sub_agents: { enabled: true },
      ask_user_questions: { enabled: false },
      context_management: { compaction: { enabled: true }, large_tool_response: { enabled: true } },
      sandbox: { enabled: false },
      web_search: { enabled: false },
      iteration_limit: 48,
    },
  };

  const candidates = await client.request(`/agents?agent_name=${agentName}&limit=100`);
  const existing = candidates.find((agent) => agent.name === agentName);
  let saved = existing;
  if (!existing) {
    saved = await client.request('/agents', { method: 'POST', body: { name: agentName, description: agentDescription, manifest } });
  } else if (!includesSettings(existing.manifest, manifest)) {
    if (existing.description !== agentDescription) throw new Error(`The agent ${agentName} already exists and has a different configuration.`);
    saved = await client.request(`/agents/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: { description: agentDescription, manifest } });
  }

  const confirmed = await client.request(`/agents/${encodeURIComponent(saved.id)}`);
  if (!includesSettings(confirmed.manifest, manifest)) throw new Error('TrueForge did not retain the intended model, tools and approval policy.');
  return confirmed;
}
