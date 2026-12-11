export function createMcpClient(baseUrl, send = fetch) {
  let sequence = 0;
  let protocol = '2025-11-25';

  async function request(method, params, notification = false) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = protocol;
    const message = { jsonrpc: '2.0', method, params };
    if (!notification) message.id = ++sequence;
    const response = await send(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(message) });
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
    if (notification) return;
    const data = await response.json();
    if (data.error) throw new Error(data.error.message);
    return data.result;
  }

  return {
    async connect() {
      const result = await request('initialize', {
        protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'ghost-refunds-rehearsal', version: '0.1.0' },
      });
      protocol = result.protocolVersion;
      await request('notifications/initialized', {}, true);
      return result;
    },
    list: () => request('tools/list', {}),
    async call(name, args = {}) {
      const result = await request('tools/call', { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    async control(action) {
      const response = await send(`${baseUrl}/api/demo`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data;
    },
  };
}
