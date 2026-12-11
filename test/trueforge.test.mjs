import assert from 'node:assert/strict';
import test from 'node:test';
import { agentName, clientForTrueForge, configureTrueForge, connectorName, executionTool, selectGeminiModel } from '../scripts/trueforge.mjs';

const modelName = 'google-demo/gemini-3.8-flash';
const endpoint = 'http://127.0.0.1:8791/mcp';
const toolNames = [
  'read_refund_queue', 'inspect_outbox', 'lookup_gateway', 'lookup_settlement_export',
  'prepare_retry_plan', 'execute_retry_plan', 'get_incident_report',
];

function fixture({ announcedTools = toolNames, initialConnector = null } = {}) {
  const writes = [];
  let connector = initialConnector;
  let agent = null;
  const reply = (data, status = 200) => Response.json({ data }, { status });

  const client = clientForTrueForge({ send: async (url, { method, body }) => {
    const { pathname } = new URL(url);
    const req = body ? JSON.parse(body) : undefined;
    if (method !== 'GET') writes.push({ pathname, method, req });

    if (pathname === '/api/v1/models') return reply([{ name: modelName, model_id: 'gemini-3.8-flash' }]);
    if (pathname === `/api/v1/settings/mcp-servers/${connectorName}`) return reply(connector, connector ? 200 : 404);
    if (pathname === '/api/v1/settings/mcp-servers' && ['POST', 'PUT'].includes(method)) {
      connector = { name: req.manifest.name, manifest: req.manifest };
      return reply(connector, method === 'POST' ? 201 : 200);
    }
    if (pathname === `/api/v1/mcp-servers/${connectorName}/tools`) return reply(announcedTools.map((name) => ({ name })));
    if (pathname === '/api/v1/agents' && method === 'GET') return reply(agent ? [agent] : []);
    if (pathname === '/api/v1/agents' && method === 'POST') {
      agent = { id: 'agent-demo', ...req };
      return reply(agent, 201);
    }
    if (pathname === '/api/v1/agents/agent-demo' && method === 'PUT') {
      agent = { ...agent, ...req };
      return reply(agent);
    }
    if (pathname === '/api/v1/agents/agent-demo') return reply(agent);
    return reply(null, 404);
  } });
  return { client, writes };
}

test('the launcher selects the configured Gemini FQN instead of assuming a provider name', async () => {
  const { client } = fixture();
  const available = await client.models();
  assert.equal(selectGeminiModel(available).name, modelName);
  assert.equal(selectGeminiModel(available, 'google/gemini-3.8-flash'), undefined);
});

test('provisions a named agent and checks the exact approval policy after saving', async () => {
  const { client, writes } = fixture();
  const args = { client, mcpUrl: endpoint, modelName };
  const agent = await configureTrueForge(args);
  assert.equal(agent.name, agentName);
  assert.deepEqual(agent.manifest.mcp_servers[0].require_approval_for_tools, [executionTool]);
  assert.equal(agent.manifest.config.dynamic_sub_agents.enabled, true);
  assert.equal(agent.manifest.config.context_management.compaction.enabled, true);
  assert.deepEqual(writes.map(({ method }) => method), ['POST', 'POST']);
  assert.equal((await configureTrueForge(args)).id, agent.id);
  assert.equal(writes.length, 2);
});

test('a connector pointed at the old simulator cannot create an agent without the report tool', async () => {
  const { client, writes } = fixture({ announcedTools: toolNames.filter((name) => name !== 'get_incident_report') });
  await assert.rejects(configureTrueForge({ client, mcpUrl: endpoint, modelName }), /lacks the current tools/);
  assert.equal(writes.some(({ pathname }) => pathname === '/api/v1/agents'), false);
});

test('does not overwrite another connector with the same name and a different endpoint', async () => {
  const { client, writes } = fixture({ initialConnector: { manifest: { url: 'http://local.example/mcp' } } });
  await assert.rejects(configureTrueForge({ client, mcpUrl: endpoint, modelName }), /belongs to another configuration/);
  assert.equal(writes.length, 0);
});
