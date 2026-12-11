import assert from 'node:assert/strict';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHarness } from '../scripts/harness.mjs';
import { createMcpClient } from '../scripts/mcp-client.mjs';

async function fixture(t) {
  const app = await startHarness();
  t.after(() => app.close());
  const client = createMcpClient(app.url, app.send);
  await client.connect();
  return { app, client };
}

const retryable = ['RF-08', 'RF-09', 'RF-10'];
const all = Array.from({ length: 12 }, (_, index) => `RF-${String(index + 1).padStart(2, '0')}`);
const argsFor = ({ planId, entries }) => ({ planId, entries });
const dashboard = async (app) => (await app.send(`${app.url}/api/demo`)).json();

test('discovers seven tools, two evidence sources find seven existing refunds, and uncertainty does not qualify as failure', async (t) => {
  const { app, client } = await fixture(t);
  const discovered = (await client.list()).tools;
  assert.equal(discovered.length, 7);
  assert.equal(discovered.find(({ name }) => name === 'execute_retry_plan').annotations.destructiveHint, true);
  assert.equal((await client.call('read_refund_queue')).cases.length, 12);
  const gateway = await client.call('lookup_gateway', { caseIds: all });
  const settlement = await client.call('lookup_settlement_export', { caseIds: all });
  assert.equal(gateway.cases.filter(({ status }) => status === 'confirmed').length, 5);
  assert.equal(settlement.cases.filter(({ status }) => status === 'confirmed').length, 2);
  await assert.rejects(client.call('prepare_retry_plan', { caseIds: ['RF-11'] }), /affirmative proof/);
  assert.equal((await dashboard(app)).receipts.length, 7);
  assert.match(await (await app.send(`${app.url}/`)).text(), /Failure controls/);
});

test('drops a response after commit, finds the real receipt, and keeps replay idempotent', async (t) => {
  const { app, client } = await fixture(t);
  const plan = await client.call('prepare_retry_plan', { caseIds: retryable });
  assert.equal(plan.totalPaise, 179700);
  await client.control({ action: 'fault', name: 'dropAfterCommit', enabled: true });
  const outcomes = await client.call('execute_retry_plan', argsFor(plan));
  assert.equal(outcomes.outcomes[0].status, 'outcome_unknown');
  assert.equal(outcomes.outcomes[0].receiptRef, undefined);
  const recovery = await client.call('lookup_gateway', { caseIds: ['RF-08'] });
  assert.equal(recovery.cases[0].receiptRef, 'RCPT-7408');
  assert.equal((await client.call('execute_retry_plan', argsFor(plan))).replayed, true);
  await assert.rejects(client.call('prepare_retry_plan', { caseIds: ['RF-08'] }), /affirmative proof/);
  assert.equal((await dashboard(app)).receipts.length, 10);
});

test('lookup outage and settlement silence leave a lost response unresolved', async (t) => {
  const { client } = await fixture(t);
  const plan = await client.call('prepare_retry_plan', { caseIds: retryable });
  await client.control({ action: 'fault', name: 'dropAfterCommit', enabled: true });
  await client.control({ action: 'fault', name: 'providerLookupUnavailable', enabled: true });
  const result = await client.call('execute_retry_plan', argsFor(plan));
  assert.equal(result.outcomes[0].status, 'outcome_unknown');
  const gateway = await client.call('lookup_gateway', { caseIds: ['RF-08'] });
  assert.equal(gateway.status, 'unavailable');
  const fallback = await client.call('lookup_settlement_export', { caseIds: ['RF-08'] });
  assert.equal(fallback.cases[0].status, 'no_record');
  const report = await client.call('get_incident_report');
  assert.equal(report.summary.awaitingReceipt, 1);
  assert.equal(report.cases.find(({ caseId }) => caseId === 'RF-08').receiptRef, undefined);
  await assert.rejects(client.call('prepare_retry_plan', { caseIds: ['RF-08'] }), /affirmative proof/);
});

test('the report only confirms evidence actually returned and exports the same totals', async (t) => {
  const { app, client } = await fixture(t);
  const initial = await client.call('get_incident_report');
  assert.equal(initial.summary.confirmed, 0);
  assert.equal(initial.summary.unreviewed, 12);
  assert.equal(initial.cases.some(({ receiptRef }) => receiptRef), false);
  await client.call('inspect_outbox', { caseIds: all });
  await client.call('lookup_gateway', { caseIds: all });
  await client.call('lookup_settlement_export', { caseIds: ['RF-06', 'RF-07'] });
  const plan = await client.call('prepare_retry_plan', { caseIds: retryable });
  const prepared = await client.call('get_incident_report');
  assert.equal(prepared.summary.confirmed, 7);
  assert.equal(prepared.summary.eligible, 3);
  assert.equal(prepared.batch.status, 'prepared');
  assert.equal((await dashboard(app)).receipts.length, 7);

  await client.control({ action: 'fault', name: 'dropAfterCommit', enabled: true });
  await client.call('execute_retry_plan', argsFor(plan));
  const beforeLookup = await client.call('get_incident_report');
  assert.equal(beforeLookup.summary.confirmed, 9);
  assert.equal(beforeLookup.summary.awaitingReceipt, 1);
  assert.equal(beforeLookup.cases.find(({ caseId }) => caseId === 'RF-08').receiptRef, undefined);
  await client.call('lookup_gateway', { caseIds: ['RF-08'] });
  const reconciled = await client.call('get_incident_report');
  assert.equal(reconciled.summary.confirmed, 10);
  assert.equal(reconciled.summary.needsReview, 2);
  assert.equal(reconciled.summary.eligible, 0);
  assert.equal(reconciled.batch.status, 'executed');
  const reportDownload = await app.send(`${app.url}/api/report`);
  assert.match(reportDownload.headers.get('content-disposition'), /INC-017\.json/);
  assert.deepEqual(await reportDownload.json(), reconciled);
});

test('rejects altered arguments and a stale approval without partially sending the batch', async (t) => {
  const { app, client } = await fixture(t);
  const plan = await client.call('prepare_retry_plan', { caseIds: retryable });
  const modified = { ...plan, entries: plan.entries.map((entry) => ({ ...entry, amountPaise: entry.amountPaise + 10 })) };
  await assert.rejects(client.call('execute_retry_plan', argsFor(modified)), /differ from/);
  await client.control({ action: 'change_amount' });
  await assert.rejects(client.call('execute_retry_plan', argsFor(plan)), /stale/);
  assert.equal((await client.call('get_incident_report')).batch.status, 'stale');
  assert.equal((await dashboard(app)).receipts.length, 7);
});

test('a restarted simulator retains commits and replay history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ghost-refunds-test-'));
  const databasePath = join(directory, 'ledger.sqlite');
  let app;
  try {
    app = await startHarness(databasePath);
    let client = createMcpClient(app.url, app.send);
    await client.connect();
    const plan = await client.call('prepare_retry_plan', { caseIds: ['RF-08'] });
    await client.call('execute_retry_plan', argsFor(plan));
    await app.close();
    app = null;
    app = await startHarness(databasePath);
    client = createMcpClient(app.url, app.send);
    await client.connect();
    assert.equal((await client.call('execute_retry_plan', argsFor(plan))).replayed, true);
    assert.equal((await dashboard(app)).receipts.length, 8);
  } finally {
    if (app) await app.close();
    await rm(databasePath, { force: true });
    await rmdir(directory);
  }
});
