const element = (id) => document.getElementById(id);
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const stateLabels = {
  confirmed_prior: 'Already refunded', confirmed_retry: 'Refund confirmed', eligible: 'Eligible',
  unresolved: 'Needs review', confirmation_pending: 'Receipt pending', unreviewed: 'Awaiting evidence',
};
const sourceLabels = { gateway: 'Provider lookup', settlement_export: 'Settlement export', execution_response: 'Provider response' };
const batchLabels = { prepared: 'Prepared', stale: 'Stale', executed: 'Executed' };
let requests = Promise.resolve();
let polling = false;

function render(state) {
  const { report } = state;
  element('queue-count').textContent = report.summary.total;
  element('receipt-count').textContent = report.summary.confirmed;
  element('pending-count').textContent = report.summary.needsReview;
  element('incident').textContent = `Synthetic incident ${report.incidentId}`;
  element('batch').textContent = report.batch
    ? `${batchLabels[report.batch.status]} batch · ${report.batch.entries.length} refunds · ${currency.format(report.batch.totalPaise / 100)}`
    : report.summary.unreviewed === report.summary.total ? 'Waiting for investigation evidence.' : 'Investigation evidence is available.';
  element('drop').checked = state.faults.dropAfterCommit;
  element('outage').checked = state.faults.providerLookupUnavailable;

  const rows = report.cases.map((item) => {
    const row = document.createElement('tr');
    for (const value of [item.caseId, currency.format(item.amountPaise / 100), stateLabels[item.status]]) {
      row.insertCell().textContent = value;
    }
    row.cells[2].dataset.status = item.status;
    const evidence = row.insertCell();
    evidence.textContent = item.receiptRef ?? item.nextAction;
    const reference = document.createElement('small');
    reference.textContent = item.receiptRef ? sourceLabels[item.source] : [item.owner, item.evidenceId].filter(Boolean).join(' · ');
    evidence.append(reference);
    return row;
  });
  element('cases').replaceChildren(...rows);
  element('events').replaceChildren(...state.events.map(({ message }) => {
    const entry = document.createElement('li');
    entry.textContent = message;
    return entry;
  }));
}

async function request(action) {
  try {
    const options = action && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action) };
    const response = await fetch('/api/demo', options);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    render(body);
    if (action) element('status').textContent = '';
  } catch (error) {
    element('status').textContent = error.message;
  }
}

function refresh() {
  if (polling) return;
  polling = true;
  requests = requests.then(() => request()).finally(() => { polling = false; });
  return requests;
}

function update(action) {
  requests = requests.then(() => request(action));
}

for (const [id, name] of [['drop', 'dropAfterCommit'], ['outage', 'providerLookupUnavailable']]) {
  element(id).addEventListener('change', (event) => update({ action: 'fault', name, enabled: event.target.checked }));
}
element('change').addEventListener('click', () => update({ action: 'change_amount' }));
element('reset').addEventListener('click', () => update({ action: 'reset' }));
await refresh();
setInterval(refresh, 1500);
