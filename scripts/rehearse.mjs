import { startHarness } from './harness.mjs';
import { createMcpClient } from './mcp-client.mjs';

const app = await startHarness();
try {
  const client = createMcpClient(app.url, app.send);
  await client.connect();
  const { cases } = await client.call('read_refund_queue');
  const caseIds = cases.map(({ caseId }) => caseId);
  const dispatch = await client.call('inspect_outbox', { caseIds });
  const gateway = await client.call('lookup_gateway', { caseIds });
  const absentFromGateway = gateway.cases.filter(({ status }) => status === 'no_record').map(({ caseId }) => caseId);
  const settlement = await client.call('lookup_settlement_export', { caseIds: absentFromGateway });
  const confirmed = [...gateway.cases, ...settlement.cases].filter(({ status }) => status === 'confirmed');
  const qualified = dispatch.filter(({ dispatchState }) => dispatchState === 'never_dispatched').map(({ caseId }) => caseId);
  const plan = await client.call('prepare_retry_plan', { caseIds: qualified });

  console.log(`Queue: ${cases.length} jobs look unfinished.`);
  console.log(`Evidence: ${confirmed.length} already refunded; ${qualified.length} eligible for approval.`);
  console.log('Approval step simulated here. Record the actual approval in TrueForge.');
  await client.control({ action: 'fault', name: 'dropAfterCommit', enabled: true });
  const result = await client.call('execute_retry_plan', { planId: plan.planId, entries: plan.entries });
  confirmed.push(...result.outcomes.filter(({ status }) => status === 'confirmed'));
  const ambiguous = result.outcomes.filter(({ status }) => status === 'outcome_unknown').map(({ caseId }) => caseId);
  if (ambiguous.length) {
    const recovery = await client.call('lookup_gateway', { caseIds: ambiguous });
    confirmed.push(...recovery.cases.filter(({ status }) => status === 'confirmed'));
    console.log(`Recovery: response lost for ${ambiguous.join(', ')}; provider receipt ${recovery.cases[0].receiptRef} recovered.`);
  }
  const unresolved = caseIds.filter((caseId) => !confirmed.some((receipt) => receipt.caseId === caseId));
  const report = await client.call('get_incident_report');
  const ledger = await (await app.send(`${app.url}/api/demo`)).json();
  const duplicates = ledger.receipts.length - new Set(ledger.receipts.map(({ caseId }) => caseId)).size;
  console.log(`Final report: ${report.summary.confirmed} confirmed, ${report.summary.needsReview} unresolved (${unresolved.join(', ')}), ${duplicates} duplicates.`);
} finally {
  await app.close();
}
