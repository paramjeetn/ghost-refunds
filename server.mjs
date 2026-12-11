import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DemoError, openLedger } from './ledger.mjs';

const objectSchema = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const caseIdsSchema = {
  type: 'array', minItems: 1, maxItems: 12, uniqueItems: true,
  items: { type: 'string', pattern: '^RF-[0-9]{2}$' },
};
const selectedCases = objectSchema({ caseIds: caseIdsSchema });
const entrySchema = objectSchema({
  caseId: { type: 'string' }, paymentRef: { type: 'string' }, amountPaise: { type: 'integer', minimum: 1 },
});
const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];

function listTools(ledger) {
  function tool(name, description, inputSchema, handler, readOnlyHint = true, destructiveHint = false) {
    return { name, description, inputSchema, annotations: { readOnlyHint, destructiveHint, openWorldHint: false }, handler };
  }

  return [
    tool('read_refund_queue', 'Get the incident ID, currency and compact queue records for the twelve synthetic refund cases.',
      objectSchema({}), ledger.readQueue),
    tool('inspect_outbox', 'Get the authoritative dispatch event for each case. Only never_dispatched is affirmative proof a retry is eligible.',
      selectedCases, ({ caseIds }) => ledger.inspectOutbox(caseIds)),
    tool('lookup_gateway', 'Look for a confirmed mock-provider refund receipt. A missing record or unavailable gateway does not prove a refund failed.',
      selectedCases, ({ caseIds }) => ledger.readEvidence(caseIds, 'gateway')),
    tool('lookup_settlement_export', 'Find receipts in the dated synthetic settlement export where the live index has gaps. Absence is inconclusive.',
      selectedCases, ({ caseIds }) => ledger.readEvidence(caseIds, 'settlement_export')),
    tool('prepare_retry_plan', 'Create an exact approval payload for never-dispatched cases. This prepares a plan and makes no payment.',
      selectedCases, ({ caseIds }) => ledger.prepareRetry(caseIds), false),
    tool('execute_retry_plan', 'HUMAN APPROVAL REQUIRED. Execute one saved plan in the payment simulator with the exact entries from prepare_retry_plan. An unknown outcome requires a receipt lookup, never a new refund.',
      objectSchema({ planId: { type: 'string' }, entries: { type: 'array', items: entrySchema, minItems: 1, maxItems: 12 } }),
      ({ planId, entries }) => {
        if (typeof planId !== 'string') throw new DemoError('A prepared plan ID is required.');
        return ledger.executeRetry(planId, entries);
      }, false, true),
    tool('get_incident_report', 'Build the operator report from evidence the tools actually returned. Use it before the final response. The report includes counts, receipt references, planned amounts and an owner for every open case.',
      objectSchema({}), ledger.buildReport),
  ];
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function rpcError(response, status, id, code, message) {
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } });
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32 * 1024) throw new DemoError('Request body exceeds 32 KB.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function mcp(availableTools, response, message) {
  const { id, method, params } = message ?? {};
  if (message?.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && typeof id !== 'string' && !Number.isInteger(id))) {
    return rpcError(response, 400, null, -32600, 'Invalid JSON-RPC request.');
  }
  if (id === undefined) {
    response.writeHead(202).end();
    return;
  }
  let result;
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      result = {
        protocolVersion: supportedVersions.includes(requested) ? requested : supportedVersions[0],
        serverInfo: { name: 'ghost-refunds-simulator', version: '0.1.0' },
        capabilities: { tools: {} },
      };
      break;
    }
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: availableTools.map(({ handler, ...definition }) => definition) };
      break;
    case 'tools/call': {
      const selected = availableTools.find((candidate) => candidate.name === params?.name);
      if (!selected) return rpcError(response, 200, id, -32602, 'Unknown tool.');
      try {
        const data = selected.handler(params.arguments ?? {});
        result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
      } catch (error) {
        if (!(error instanceof DemoError)) throw error;
        result = { isError: true, content: [{ type: 'text', text: error.message }] };
      }
      break;
    }
    default:
      return rpcError(response, 200, id, -32601, 'Method not found.');
  }
  json(response, 200, { jsonrpc: '2.0', id, result });
}

const staticFiles = new Map([
  ['/', ['dashboard.html', 'text/html']],
  ['/dashboard.css', ['dashboard.css', 'text/css']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
]);

export function createDemoApp(databasePath = ':memory:') {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const ledger = openLedger(databasePath);
  const availableTools = listTools(ledger);
  async function handle(request, response, port) {
    const localHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!localHosts.includes(request.headers.host) || (request.headers.origin && !localHosts.includes(request.headers.origin.replace(/^http:\/\//, '')))) {
      return json(response, 403, { error: 'This endpoint is local to the simulator.' });
    }
    const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;
    try {
      if (pathname === '/mcp') {
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end();
          return;
        }
        if (request.headers['mcp-protocol-version'] && !supportedVersions.includes(request.headers['mcp-protocol-version'])) {
          return rpcError(response, 400, null, -32600, 'Unsupported MCP protocol version.');
        }
        return mcp(availableTools, response, await readJson(request));
      }
      const asset = staticFiles.get(pathname);
      if (request.method === 'GET' && asset) {
        const [filename, mime] = asset;
        response.writeHead(200, {
          'Content-Type': `${mime}; charset=utf-8`,
          'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
          'Cache-Control': 'no-store',
        });
        response.end(readFileSync(new URL(`./public/${filename}`, import.meta.url)));
        return;
      }
      if (request.method === 'GET' && pathname === '/api/demo') return json(response, 200, ledger.dashboard());
      if (request.method === 'GET' && pathname === '/api/report') {
        response.setHeader('Content-Disposition', 'attachment; filename="Ghost_Refunds_INC-017.json"');
        return json(response, 200, ledger.buildReport());
      }
      if (request.method === 'POST' && pathname === '/api/demo') {
        const body = await readJson(request);
        if (body?.action === 'reset') ledger.reset();
        else if (body?.action === 'change_amount') ledger.changeAmount();
        else if (body?.action === 'fault') ledger.updateFault(body.name, body.enabled);
        else throw new DemoError('Unknown demo action.');
        return json(response, 200, ledger.dashboard());
      }
      return json(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof SyntaxError && pathname === '/mcp') return rpcError(response, 400, null, -32700, 'Invalid JSON.');
      if (error instanceof DemoError || error instanceof SyntaxError) return json(response, 400, { error: error.message });
      console.error(error);
      return json(response, 500, { error: 'Simulator error.' });
    }
  }
  return { handle, close: ledger.close };
}

export async function startServer({ databasePath = ':memory:', port = 0 } = {}) {
  const app = createDemoApp(databasePath);
  const server = createServer((request, response) => app.handle(request, response, server.address().port));
  try {
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolveListen);
    });
  } catch (error) {
    app.close();
    throw error;
  }
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolveClose, reject) => server.close((error) => {
      app.close();
      if (error) reject(error);
      else resolveClose();
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await startServer({
    port: Number(process.env.GHOST_REFUNDS_PORT ?? 8791),
    databasePath: resolve(process.env.GHOST_REFUNDS_DB ?? '.ghost-refunds/ledger.sqlite'),
  });
  console.log(`Ghost Refunds dashboard: ${app.url}\nTrueForge MCP endpoint: ${app.url}/mcp`);
}
