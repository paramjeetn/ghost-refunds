import { Readable } from 'node:stream';
import { createDemoApp, startServer } from '../server.mjs';

export async function startHarness(databasePath = ':memory:') {
  if (process.env.GHOST_REFUNDS_TEST_HTTP === '1') {
    const server = await startServer({ databasePath });
    return { ...server, send: fetch };
  }

  // Runs the real request handler with no socket requirement. The HTTP mode above
  // exercises the same routes with a real loopback connection.
  const app = createDemoApp(databasePath);
  const port = 8791;
  const url = `http://127.0.0.1:${port}`;
  async function send(input, options = {}) {
    const target = new URL(input);
    const request = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    request.method = options.method ?? 'GET';
    request.url = `${target.pathname}${target.search}`;
    request.headers = { ...Object.fromEntries(new Headers(options.headers)), host: target.host };
    let result;
    let status;
    const headers = new Headers();
    const response = {
      setHeader(name, value) {
        headers.set(name, value);
      },
      writeHead(code, values) {
        status = code;
        for (const [name, value] of Object.entries(values ?? {})) headers.set(name, value);
        return this;
      },
      end(body) {
        result = new Response(body ?? null, { status, headers });
      },
    };
    await app.handle(request, response, port);
    return result;
  }
  return { url, send, close: app.close };
}
