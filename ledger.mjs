import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const incidentId = 'INC-017';
const amounts = [34900, 89900, 27900, 112000, 64900, 119900, 55900, 79900, 59900, 39900, 44900, 99900];
const faultDefaults = { dropAfterCommit: false, providerLookupUnavailable: false };

export class DemoError extends Error {}

export function openLedger(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, payment_ref TEXT NOT NULL UNIQUE, amount_paise INTEGER NOT NULL,
      dispatch_state TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipts (
      case_id TEXT PRIMARY KEY, receipt_ref TEXT NOT NULL UNIQUE,
      refund_key TEXT NOT NULL UNIQUE, amount_paise INTEGER NOT NULL,
      in_settlement_export INTEGER NOT NULL, in_live_index INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY, incident_generation TEXT NOT NULL, payload TEXT NOT NULL, execution TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, message TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox_observations (
      case_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipt_observations (
      case_id TEXT PRIMARY KEY, payment_ref TEXT NOT NULL, amount_paise INTEGER NOT NULL,
      receipt_ref TEXT NOT NULL, source TEXT NOT NULL
    );
  `);

  const allCases = db.prepare('SELECT * FROM cases ORDER BY id');
  const caseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const receiptByCase = db.prepare('SELECT * FROM receipts WHERE case_id = ?');
  const addReceipt = db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)');
  const readSetting = db.prepare('SELECT value FROM settings WHERE name = ?');
  const writeSetting = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
  const recordEvent = db.prepare('INSERT INTO events (message) VALUES (?)');
  const latestPlan = db.prepare('SELECT * FROM plans ORDER BY rowid DESC LIMIT 1');
  const observeOutbox = db.prepare('INSERT OR REPLACE INTO outbox_observations VALUES (?, ?)');
  const observeReceipt = db.prepare('INSERT OR IGNORE INTO receipt_observations VALUES (?, ?, ?, ?, ?)');

  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function getSetting(name) {
    return JSON.parse(readSetting.get(name).value);
  }

  function setSetting(name, value) {
    writeSetting.run(name, JSON.stringify(value));
  }

  function reset() {
    transaction(() => {
      db.exec(`
        DELETE FROM receipt_observations; DELETE FROM outbox_observations;
        DELETE FROM receipts; DELETE FROM cases; DELETE FROM plans; DELETE FROM events;
      `);
      setSetting('generation', randomUUID());
      setSetting('faults', faultDefaults);
      const insertCase = db.prepare('INSERT INTO cases VALUES (?, ?, ?, ?, ?)');
      for (const [index, amount] of amounts.entries()) {
        const number = String(index + 1).padStart(2, '0');
        const id = `RF-${number}`;
        const state = index >= 7 && index <= 9 ? 'never_dispatched' : 'dispatch_uncertain';
        insertCase.run(id, `PAY-74${number}`, amount, state, 1);
        if (index < 7) {
          addReceipt.run(id, `RCPT-74${number}`, `refund:${id}`, amount, index >= 5 ? 1 : 0, index < 5 ? 1 : 0);
        }
      }
      recordEvent.run('Incident opened. Twelve internal jobs appear unfinished.');
    });
  }

  if (!readSetting.get('generation')) reset();

  function casesFor(caseIds) {
    if (!Array.isArray(caseIds) || caseIds.length < 1 || caseIds.length > 12 || new Set(caseIds).size !== caseIds.length) {
      throw new DemoError('Supply between one and twelve distinct case IDs.');
    }
    return caseIds.map((caseId) => {
      const row = typeof caseId === 'string' && caseById.get(caseId);
      if (!row) throw new DemoError(`Unknown refund case: ${String(caseId)}`);
      return row;
    });
  }

  function compactCase(row) {
    return {
      caseId: row.id,
      paymentRef: row.payment_ref,
      amountPaise: row.amount_paise,
      dispatchState: row.dispatch_state,
      evidenceId: `OUTBOX-${row.id}-V${row.revision}`,
    };
  }

  function evidence(row, receipt, source) {
    return {
      caseId: row.id,
      paymentRef: row.payment_ref,
      status: 'confirmed',
      source,
      receiptRef: receipt.receipt_ref,
      amountPaise: receipt.amount_paise,
    };
  }

  function returnReceipt(row, receipt, source, observationSource = source) {
    observeReceipt.run(row.id, row.payment_ref, receipt.amount_paise, receipt.receipt_ref, observationSource);
    return evidence(row, receipt, source);
  }

  function readQueue() {
    return { incidentId, currency: 'INR', cases: allCases.all().map(compactCase) };
  }

  function readEvidence(caseIds, source) {
    const cases = casesFor(caseIds);
    if (source === 'gateway' && getSetting('faults').providerLookupUnavailable) {
      recordEvent.run('Gateway lookup unavailable. The agent can check the settlement export.');
      return { source, status: 'unavailable', code: 'GATEWAY_LOOKUP_UNAVAILABLE' };
    }
    const field = source === 'gateway' ? 'in_live_index' : 'in_settlement_export';
    return transaction(() => {
      const results = cases.map((row) => {
        const receipt = receiptByCase.get(row.id);
        if (receipt?.[field]) return returnReceipt(row, receipt, source);
        return { caseId: row.id, status: 'no_record', meaning: 'This source provides no confirmation.' };
      });
      const found = results.filter((result) => result.status === 'confirmed').length;
      const label = source === 'gateway' ? 'Gateway lookup' : 'Settlement export';
      recordEvent.run(`${label} returned ${found} verified receipt(s) for ${cases.length} case(s).`);
      return { source, status: 'available', cases: results };
    });
  }

  function inspectOutbox(caseIds) {
    return transaction(() => {
      const cases = casesFor(caseIds);
      recordEvent.run(`Outbox inspected for ${cases.length} case(s).`);
      return cases.map((row) => {
        observeOutbox.run(row.id, row.revision);
        return {
          ...compactCase(row),
          event: {
            never_dispatched: 'An exclusive outbox never leased or sent this version of the job.',
            dispatch_uncertain: 'Worker stopped before recording a dependable dispatch outcome.',
            dispatched: 'Simulator recorded a dispatch. Read provider evidence for the payment outcome.',
          }[row.dispatch_state],
        };
      });
    });
  }

  function eligible(row) {
    return row.dispatch_state === 'never_dispatched' && !receiptByCase.get(row.id);
  }

  function payment(row) {
    return { caseId: row.id, paymentRef: row.payment_ref, amountPaise: row.amount_paise };
  }

  function prepareRetry(caseIds) {
    return transaction(() => {
      const rows = casesFor(caseIds);
      if (rows.some((row) => !eligible(row))) {
        throw new DemoError('Every planned refund must have affirmative proof that its outbox job was never dispatched.');
      }
      const planId = `PLAN-${randomUUID()}`;
      const entries = rows.map(payment);
      const revisions = rows.map((row) => row.revision);
      db.prepare('INSERT INTO plans (id, incident_generation, payload) VALUES (?, ?, ?)')
        .run(planId, getSetting('generation'), JSON.stringify({ entries, revisions }));
      recordEvent.run(`Prepared retry plan for ${entries.map((entry) => entry.caseId).join(', ')}.`);
      return { planId, currency: 'INR', entries, totalPaise: sumAmounts(entries) };
    });
  }

  function executeRetry(planId, submittedEntries) {
    return transaction(() => {
      const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan || plan.incident_generation !== getSetting('generation')) {
        throw new DemoError('This approval plan is missing or expired. Run the investigation again.');
      }
      const { entries, revisions } = JSON.parse(plan.payload);
      const exactMatch = Array.isArray(submittedEntries) && submittedEntries.length === entries.length &&
        entries.every((entry, index) => {
          const received = submittedEntries[index];
          return received?.caseId === entry.caseId && received.paymentRef === entry.paymentRef &&
            received.amountPaise === entry.amountPaise;
        });
      if (!exactMatch) throw new DemoError('Execution arguments differ from the prepared approval plan.');
      if (plan.execution) return { ...JSON.parse(plan.execution), replayed: true };

      const rows = casesFor(entries.map((entry) => entry.caseId));
      const valid = rows.every((row, index) => row.revision === revisions[index] && eligible(row));
      if (!valid) throw new DemoError('Approval is stale. A case changed while you were waiting. No refunds were sent.');

      const faults = getSetting('faults');
      const outcomes = rows.map((row, index) => {
        const refundKey = `refund:${row.id}`;
        const receiptRef = `RCPT-${row.payment_ref.slice(4)}`;
        addReceipt.run(row.id, receiptRef, refundKey, row.amount_paise, 0, 1);
        db.prepare("UPDATE cases SET dispatch_state = 'dispatched', revision = revision + 1 WHERE id = ?").run(row.id);
        recordEvent.run(`Mock provider committed ${row.id}.`);
        if (index === 0 && faults.dropAfterCommit) {
          recordEvent.run(`The response for ${row.id} was lost after commit.`);
          return { caseId: row.id, refundKey, status: 'outcome_unknown', code: 'PROVIDER_RESPONSE_LOST' };
        }
        const receipt = { receipt_ref: receiptRef, amount_paise: row.amount_paise };
        return { ...returnReceipt(row, receipt, 'gateway', 'execution_response'), refundKey };
      });
      if (faults.dropAfterCommit) setSetting('faults', { ...faults, dropAfterCommit: false });
      const result = { planId, status: 'executed', outcomes };
      db.prepare('UPDATE plans SET execution = ? WHERE id = ?').run(JSON.stringify(result), planId);
      return result;
    });
  }

  function changeAmount() {
    transaction(() => {
      const change = db.prepare(`
        UPDATE cases SET amount_paise = amount_paise + 10000, revision = revision + 1
        WHERE id = 'RF-08' AND dispatch_state = 'never_dispatched'
      `).run();
      if (!change.changes) throw new DemoError('Reset the demo to change the pending amount for RF-08.');
      recordEvent.run('Operator changed RF-08 by ₹100. Any existing approval plan is now stale.');
    });
  }

  function updateFault(name, enabled) {
    if (!Object.hasOwn(faultDefaults, name) || typeof enabled !== 'boolean') {
      throw new DemoError('Invalid demo switch.');
    }
    setSetting('faults', { ...getSetting('faults'), [name]: enabled });
  }

  function sumAmounts(entries) {
    return entries.reduce((sum, entry) => sum + entry.amountPaise, 0);
  }

  function buildReport() {
    const plan = latestPlan.get();
    const outbox = new Map(db.prepare('SELECT * FROM outbox_observations').all().map((row) => [row.case_id, row.revision]));
    const receipts = new Map(db.prepare('SELECT * FROM receipt_observations').all().map((row) => [row.case_id, row]));
    const rows = allCases.all();
    let batch = null;
    if (plan) {
      const { entries, revisions } = JSON.parse(plan.payload);
      const valid = entries.every((entry, index) => caseById.get(entry.caseId)?.revision === revisions[index]);
      batch = { planId: plan.id, entries, totalPaise: sumAmounts(entries), status: plan.execution ? 'executed' : valid ? 'prepared' : 'stale' };
    }

    const cases = rows.map((row) => {
      const observed = receipts.get(row.id);
      const receipt = observed && observed.amount_paise === row.amount_paise && observed.payment_ref === row.payment_ref ? observed : null;
      const outboxRef = outbox.get(row.id) === row.revision ? compactCase(row).evidenceId : null;
      const item = { ...payment(row), evidenceId: outboxRef };
      if (receipt) return {
        ...item,
        status: row.dispatch_state === 'dispatched' ? 'confirmed_retry' : 'confirmed_prior',
        receiptRef: receipt.receipt_ref,
        source: receipt.source,
        owner: null,
        nextAction: null,
      };
      if (row.dispatch_state === 'dispatched') return {
        ...item,
        status: 'confirmation_pending',
        owner: 'Refund operations',
        nextAction: 'Check the original provider reference or settlement report before closing this case.',
      };
      if (!outboxRef) return { ...item, status: 'unreviewed', owner: 'Investigator', nextAction: 'Read the latest outbox evidence.' };
      if (row.dispatch_state === 'never_dispatched') return {
        ...item,
        status: 'eligible',
        owner: 'Refund approver',
        nextAction: 'Review this amount and payment reference in TrueForge before dispatch.',
      };
      return {
        ...item,
        status: 'unresolved',
        owner: 'Refund operations',
        nextAction: 'Verify the original dispatch with the provider before considering another refund.',
      };
    });
    const count = (status) => cases.filter((item) => item.status === status).length;

    return {
      incidentId,
      currency: 'INR',
      simulated: true,
      summary: {
        total: cases.length,
        confirmed: count('confirmed_prior') + count('confirmed_retry'),
        confirmedPrior: count('confirmed_prior'),
        confirmedRetry: count('confirmed_retry'),
        needsReview: count('unresolved') + count('confirmation_pending'),
        awaitingReceipt: count('confirmation_pending'),
        eligible: count('eligible'),
        unreviewed: count('unreviewed'),
      },
      batch,
      cases,
    };
  }

  function dashboard() {
    return {
      ...readQueue(),
      faults: getSetting('faults'),
      receipts: db.prepare('SELECT case_id AS caseId, receipt_ref AS receiptRef, amount_paise AS amountPaise FROM receipts ORDER BY case_id').all(),
      report: buildReport(),
      events: db.prepare('SELECT message FROM events ORDER BY id DESC LIMIT 15').all().reverse(),
    };
  }

  return { reset, readQueue, inspectOutbox, readEvidence, prepareRetry, executeRetry, changeAmount, updateFault, buildReport, dashboard, close: () => db.close() };
}
