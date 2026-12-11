import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.mjs';
import { clientForTrueForge, configureTrueForge, investigationPrompt, selectGeminiModel, trueForgeUrl } from './trueforge.mjs';
import { createMcpClient } from './mcp-client.mjs';

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
const client = clientForTrueForge({ signal: stop.signal });
const simulatorUrl = 'http://127.0.0.1:8791';

function startTrueForge() {
  const configuredHosts = JSON.parse(process.env.OUTBOUND_URL_ALLOWED_HOSTS ?? '[]');
  if (!Array.isArray(configuredHosts)) throw new Error('OUTBOUND_URL_ALLOWED_HOSTS must be a JSON array.');
  const env = { ...process.env, HOST: 'localhost', PORT: '8790', OUTBOUND_URL_ALLOWED_HOSTS: JSON.stringify([...new Set([...configuredHosts, '127.0.0.1'])]) };
  const command = ['--yes', '@truefoundry/trueforge@latest'];
  const options = { env, stdio: 'inherit', windowsHide: true };
  return process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', 'npx.cmd', ...command], options)
    : spawn('npx', command, options);
}

function openTrueForge() {
  if (process.argv.includes('--no-browser')) return;
  // The URL and executable arguments are constants. No user input enters a shell command.
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', trueForgeUrl]]
    : process.platform === 'darwin' ? ['open', [trueForgeUrl]] : ['xdg-open', [trueForgeUrl]];
  const opener = spawn(command, args, { stdio: 'ignore', windowsHide: true });
  opener.on('error', () => console.log(`Open ${trueForgeUrl} in your browser.`));
  opener.unref();
}

async function reachableModels() {
  try {
    return await client.models();
  } catch (error) {
    if (stop.signal.aborted) throw error;
    if (error instanceof TypeError || error.name === 'TimeoutError') return null;
    throw error;
  }
}

async function holdOpen() {
  if (!stop.signal.aborted) await new Promise((resolveStop) => stop.signal.addEventListener('abort', resolveStop, { once: true }));
}

let simulator;
let trueForge;
let startupFailure;
try {
  let models = await reachableModels();
  try {
    simulator = await startServer({ port: 8791, databasePath: resolve('.ghost-refunds/ledger.sqlite') });
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const existing = createMcpClient(simulatorUrl, (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(2500) }));
    const setup = await existing.connect();
    const { tools } = await existing.list();
    if (setup.serverInfo.name !== 'ghost-refunds-simulator' || !tools.some((tool) => tool.name === 'get_incident_report')) {
      throw new Error('Port 8791 is occupied. Stop the older simulator before running this demo.');
    }
  }
  console.log(`Ghost Refunds console: ${simulatorUrl}`);

  if (!models) {
    console.log('Starting TrueForge. A first run may download the package from npm.');
    trueForge = startTrueForge();
    trueForge.once('error', (error) => { startupFailure = error; });
    trueForge.once('exit', (code) => { startupFailure = new Error(`TrueForge exited with code ${code ?? 'unknown'}. Check the startup output above.`); });
    const deadline = Date.now() + 300_000;
    while (!models && Date.now() < deadline && !stop.signal.aborted) {
      if (startupFailure) throw startupFailure;
      await delay(1200, undefined, { signal: stop.signal });
      models = await reachableModels();
    }
    if (!models && !stop.signal.aborted) throw new Error(`TrueForge did not start at ${trueForgeUrl} within five minutes.`);
  }

  if (!stop.signal.aborted) {
    openTrueForge();
    const preferred = process.env.GHOST_REFUNDS_TRUEFORGE_MODEL;
    let model = selectGeminiModel(models, preferred);
    if (!model) {
      console.log(preferred
        ? `Waiting for model ${preferred} to appear in TrueForge Settings → Models.`
        : 'In TrueForge Settings → Models, configure Google Gemini. Enter the key there. The launcher will detect the model automatically.');
    }
    while (!model && !stop.signal.aborted) {
      if (startupFailure) throw startupFailure;
      await delay(2500, undefined, { signal: stop.signal });
      const available = await reachableModels();
      if (available) model = selectGeminiModel(available, preferred);
    }

    if (model && !stop.signal.aborted) {
      const agent = await configureTrueForge({ client, mcpUrl: `${simulatorUrl}/mcp`, modelName: model.name });
      console.log(`Ready: ${agent.name} uses ${model.name}. Tool approval is enabled for execute_retry_plan.`);
      console.log(`Open Agents → ${agent.name} → Try. Send:\n${investigationPrompt}`);
      console.log(`Keep this window open. The operator report is at ${simulatorUrl}.`);
      await holdOpen();
    }
  }
} catch (error) {
  if (!stop.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  if (trueForge?.pid && trueForge.exitCode === null && trueForge.signalCode === null) {
    if (process.platform === 'win32') {
      const terminate = spawn('taskkill.exe', ['/PID', String(trueForge.pid), '/T'], { stdio: 'ignore', windowsHide: true });
      await new Promise((done) => { terminate.once('error', done); terminate.once('exit', done); });
    } else {
      trueForge.kill();
    }
  }
  if (simulator) await simulator.close();
}
