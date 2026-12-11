# Ghost Refunds

**An approval-gated TrueForge agent for reconciling refunds after an interrupted batch.**

Neural Ninjazz · Code Relay 5.0 · Agentic AI & Automation

A refund worker loses its connection mid-batch. All 12 jobs look unfinished, but seven customers already received a refund. Ghost Refunds checks the dispatch records, payment provider and settlement export before asking an operator to retry anything.

| Evidence in the synthetic incident | Decision |
| --- | --- |
| **7 refunds** have matching receipts | Mark them as already refunded |
| **3 refunds** have proof that the original job was never sent | Prepare an approval for RF-08, RF-09 and RF-10, totaling **₹1,797** |
| **2 refunds** have an uncertain dispatch and no matching receipt | Assign operator follow-up |

> The credential-free rehearsal ends with **10 confirmed refunds, 2 unresolved cases and 0 duplicates**. It injects a lost response after the simulator commits RF-08 and recovers the receipt through a separate lookup.

## Quick start

Clone or download this repository. The simulator needs Node.js **22.14+** and uses local SQLite and synthetic records. No dependency install is needed for the rehearsal.

| Task | npm | With `just` installed |
| --- | --- | --- |
| Rehearse the incident without a model key | `npm run rehearse` | `just rehearse` |
| Launch the TrueForge demo | `npm run demo` | `just demo` |
| Run the tests | `npm test` | `just test` |
| Serve the simulator and dashboard | `npm start` | `just start` |

`just check` runs the tests and the offline rehearsal. If PowerShell blocks `npm.ps1`, use `npm.cmd` in the npm commands. Windows users can also double-click [`Start_Ghost_Refunds.cmd`](Start_Ghost_Refunds.cmd) to launch the demo.

## Run the live TrueForge demo

1. Run `npm run demo` or `just demo`. The first TrueForge launch may need npm registry access.
2. In [local TrueForge](http://localhost:8790), configure a Google Gemini Flash model under **Settings → Models** and enter the key there. The launcher reads the configured model name from TrueForge. Keep the launcher open.
3. Wait for `Ready: ghost-refunds-demo`. The launcher registers the MCP connector, discovers its tools, saves the agent and checks that `execute_retry_plan` requires approval.
4. Go to **Agents → ghost-refunds-demo → Try** and send the prompt below. Keep the [operator report](http://127.0.0.1:8791) open in a second tab.

```text
Investigate INC-017, recover the evidence, and prepare only the refunds proven unsent for approval.
```

TrueForge makes the model calls for the live agent. To select a specific configured model, set `GHOST_REFUNDS_TRUEFORGE_MODEL` to its full `provider/model` name before launch.

### Rehearse the approval

1. Reset the synthetic incident from **Failure controls**, then start a fresh TrueForge chat.
2. At the approval prompt, verify the three case IDs, payment references and amounts. The tool represents amounts in paise. **179700 paise = ₹1,797**.
3. Turn on **Drop the next refund response after commit** in the simulator, then grant **one-time approval** in TrueForge.
4. Watch the agent recover `RCPT-7408` for RF-08. The report also assigns RF-11 and RF-12 to refund operations for follow-up.

For the denial drill, reset and repeat through the approval prompt, then select **Deny**. The simulator should still have seven receipts.

## Architecture

```mermaid
flowchart TB
    Operator["Refund operator"] --> TrueForge["TrueForge agent with Gemini"]
    TrueForge -->|"Investigate and request approval"| Operator
    TrueForge -->|"MCP tools"| Service["Node.js simulator"]
    Service --> Evidence["SQLite outbox, gateway and settlement records"]
    Service --> Report["Operator report and JSON export"]
```

1. The agent reads the queue, then delegates dispatch and payment evidence to two investigators.
2. It matches receipt evidence to the case ID, payment reference and amount. The outbox identifies jobs that were never dispatched.
3. It prepares a retry plan. TrueForge pauses before `execute_retry_plan` and presents the exact payload to the operator.
4. The simulator checks the plan arguments and case revisions in SQLite before writing. Replaying a completed plan returns the saved result.
5. If the provider response is lost, the agent looks up the original case and checks settlement if necessary. The report includes only verified receipts and gives each open case a follow-up owner.

### TrueForge capabilities

| Capability | Use |
| --- | --- |
| **Tool Approval** | Requires a human decision before executing the exact refund batch |
| **Sub-agents** | Splits outbox inspection from provider and settlement investigation |
| **Context engineering** | Uses case IDs and compact evidence records. The agent enables TrueForge context compaction. |
| **MCP tools** | Reads three evidence sources, prepares a plan, executes it after approval and builds the final report |

### Failure drills

| Injected failure | Expected result |
| --- | --- |
| Commit succeeds and the response disappears | The case stays pending until the original provider lookup returns a matching receipt. |
| Provider lookup is unavailable and the export has no receipt | The report keeps the case open and identifies the next check. |
| The pending amount changes while the approval is open | SQLite rejects the stale batch before dispatch. The revised plan requires fresh approval. |

## Verification

The **10 automated tests** cover evidence handling, stale approvals, restart-safe replay and the TrueForge setup client against a mocked API. The offline rehearsal calls the simulator tools and simulates approval. Run the live demo to verify Gemini responses, the investigators and the native approval prompt in TrueForge.

To exercise the MCP handlers over loopback HTTP, set `GHOST_REFUNDS_TEST_HTTP=1` before running the tests.

## Source map

| Path | Purpose |
| --- | --- |
| [`AGENT.md`](AGENT.md) | Agent instructions, approval policy and recovery playbook |
| [`ledger.mjs`](ledger.mjs) | Fixture, evidence observations, plan validation and persisted report |
| [`server.mjs`](server.mjs) | MCP tools, simulator controls and report routes |
| [`scripts/demo.mjs`](scripts/demo.mjs) | Starts the local services and waits for a configured model |
| [`scripts/trueforge.mjs`](scripts/trueforge.mjs) | Connector and agent provisioning with approval-binding verification |
| [`scripts/rehearse.mjs`](scripts/rehearse.mjs) | Credential-free incident walkthrough using the simulator tools |
| [`public/`](public/) | Incident dashboard and failure controls |
| [`test/`](test/) | Workflow and bootstrap regression tests |

[TrueForge quickstart](https://trueforge.dev/quickstart) · [MCP connector setup](https://trueforge.dev/mcp-servers)
