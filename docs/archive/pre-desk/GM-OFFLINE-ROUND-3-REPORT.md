# GM-independent shared journal: Round 3 implementation record

Status: integrated implementation tested on `feature/gm-independent-journal`; one real
private-data confidentiality failure remains open. This branch is locally testable, not ready
to claim confidential private storage.
Only the disposable `journalinator-gm-free-lab` world is used. No main merge, push, publication,
live campaign edit, or Foundry core change has been made.

## Local implementation commits

| Commit | Change |
|---|---|
| `f97cf06` | Per-note bounded Markdown version trail on the visible note page; direct-mode history dialog and restore checkpoint; save attribution. |
| `f8c958a` | Direct same-canvas Cut, durable shared paste receipts, and confirmed note-only shared Cut cleanup with narrow, retryable trash writes. |
| `d327805` | Private-page destination receipts for shared-to-private Cut; uncertain direct paste retains operation evidence and never removes its source. |
| `89f0946` | Unreferenced main-pin toggle via the attachment command, plus conflict-safe direct pin and anchor undo/redo. |
| `28729c3` | Normalizes a GM-created private page to exactly its player owner, allowing direct private saves after the GM leaves. |
| `e0f5717` | Recovers an applied direct clipboard move from its durable receipt after a late server acknowledgement. |
| `55a7559` | Adds real-browser Round 3 checks for Cut, confirmed transfer, Markdown history, pin undo, and a strict private-data visibility probe. |
| `501bf4f` | Retries the same live GM-presence assertion after a late Foundry disconnect event in the lab harness. |
| `c5f2bf6` | Documents direct mode and the confirmed plaintext private-data visibility boundary in the README. |

The shared transfer receipt and private destination check preserve the source on an uncertain
destination or stale source. Free-pin Cut cleanup remains gated because it can affect external
pin links and note routes.

## Verification so far

- `npm run check`: passed at the current implementation HEAD.
- `npm test`: **208/208 test files passed** at `e0f5717` with the Round 3 browser harness.
  The first implementation pass had one stale schema field-list expectation; it was updated
  and the complete suite passed. No shipping code changed after this run.
- Focused direct clipboard test: 8/8 cases passed, including move replay, confirmed shared Cut,
  interrupted source cleanup repair, private destination proof, and a late server acknowledgement.
- Focused direct attachment, pins and undo suites: 18/18, 13/13 and 16/16 cases passed.
- Private store focused suite: 15/15 cases passed, including an injected extra GM owner grant.
- The integrated matrix's separate-card concurrent writes, same-card convergence, multitab
  stale-save claim and reload/restart checks found no lost saved Markdown. Focused clipboard
  tests exercised interrupted source cleanup and retry. Cross-canvas Cut through the actual
  keyboard/controller UI, especially private-to-shared, was not exercised in the live matrix;
  its handlers and model have unit coverage and remain a manual test item.
- First Round 3 real-browser run at `89f0946`: 4/5 passed. The private destination case failed
  because the lab had no owner workspace. A retry exposed an extra OWNER grant on a GM-created
  private page; the owner could not save with the GM offline. `28729c3` fixes creation and the
  private transfer browser check is being rerun. The third run stopped at the same permission
  defect before that fix was in the served build; its later history timeout followed the failed
  fixture leaving a GM connected. The scenario now closes that GM in a `finally` block.
- Focused Round 3 browser run at `e0f5717` on Foundry 14.367: four feature checks passed
  (same-canvas Cut/replay, confirmed shared Cut, history dialog/restore, pin toggle undo/redo).
  The fifth, a strict raw private-data isolation check, **failed**: Bob's client received
  Alice's private workspace flag (930 bytes, including the transfer marker), although Bob
  was not page owner and his update was denied. Evidence:
  `/tmp/opencode/gm-offline-round3/run-head-e0f5717-round3-privacy-3/run.json`.
  This is a pre-existing architectural property of Foundry journal delivery, explicitly
  documented in `scripts/store/containers.mjs`: ownership hides UI and blocks writes, but
  does not prevent other clients from receiving the page data. Existing private workspaces
  have this same boundary. Do not describe the current private store as confidential.
- Full real Foundry 14.367 two-player matrix against integrated `55a7559`: **74 checks:
  72 passed, 1 failed, 1 blocked**. Evidence:
  `/tmp/opencode/gm-offline-round3/run-head-55a7559-all/run.json`. The sole failure is the
  strict raw private-data probe above, reproduced at 927 workspace bytes. The one blocked
  GM-disconnect diagnostic was a lab race: its captured state already had `activeGM: null`.
  The harness retry was committed as `501bf4f`; a focused rollback rerun then passed **4/4**
  without a presence blocker. Evidence:
  `/tmp/opencode/gm-offline-round3/run-head-501bf4f-rollback/run.json`. All
  actual access downgrade and denied-write assertions passed. The matrix covered real UI
  creation, peer rendering, concurrent cards, links/routes/pins, rollback, permission setup
  failure and clean retry, fresh reload, restart, private UI access and reassignment, user
  changes, tabs, claim recovery, label removal, undo, GM transitions, performance and Round 3.
- Earlier full matrix at `f8c958a`: **68/68 passed**, 0 failed, 0 blocked. Evidence:
  `/tmp/opencode/gm-offline-round3/run-head-f8c958a-full-escalated/run.json`.
- Isolated PF2e fixture (`jn-pf2e-lab`, Foundry 14.367) at `501bf4f`: **9/9 passed**
  for real UI creation, peer visibility, concurrent writes and moves. Evidence:
  `/tmp/opencode/gm-offline-round3/run-head-501bf4f-pf2e/run.json`.

The integrated `55a7559` browser run (over 280 notes in the reused disposable world) measured
app open and first render at **7,874.8 ms**, Markdown save round-trip at **6,192.6 ms**
including the settle window, move-to-peer-render at **1,952.5 ms**, and one 57-byte-body note
system at **1,523 bytes** with one claim. This is one local sample, not a same-size baseline.
The earlier `f8c958a` run at 257 notes measured 4,902.2, 4,432.3 and 1,233.9 ms respectively.
Round 2's near-matched one-sample browser comparison to released 0.13.2 found app open
2,593.3 ms (relay) versus 2,891.6 ms (direct), and peer move 970.6 versus 1,302.6 ms;
no overall browser speedup is claimed. See the Round 2 report and its raw evidence.

The Round 3 synthetic 200-note/500-link fake-Foundry probe is
`/tmp/opencode/gm-offline-round3/synthetic-200x500.json`. For 16 modeled operations,
released 0.13.2 relay used 16 GM commands, 27 relay messages and 15,583 bytes; Round 3 direct
with GM absent used 0 GM commands/relay messages and six peer preview messages (2,436 bytes).
Both used four document updates and one create. These are operation and patch counts, not
browser or network timing. Its stale-claim growth probe still models the older claim shape;
the 32-claim/1 MiB contract is verified by focused tests instead.

## Known boundaries under review

- Main-pin redistribution and pin merge/conversion remain gated in direct mode because the relay
  implementation can roll back multiple documents over later player writes. Ordinary pin/anchor
  writes and unreferenced main-pin toggles have conflict-checked direct undo/redo.
- A player who loses all parent-journal visibility during a failed setup may need a Foundry
  reload after the GM regrants access. Round 2 reproduced the reload recovery; the connected
  no-reload retry failed after 30 seconds. The direct write gate checks actual local ownership.
- The pre-existing GM-only hidden history page is not exposed to players. New direct-mode
  checkpoints live on the note page with that note's existing permissions.
- Private journals are UI-private and deny other players' writes, but their plaintext flags
  are delivered to other clients by Foundry. A true confidentiality guarantee needs a new
  storage/key design and migration; page ownership alone cannot provide it.
- Direct free-pin Cut and referenced main-pin redistribution, merge and conversion remain
  gated until their multi-document conflict and retry contracts can be made safe. Note-only
  shared Cut, same-canvas Cut, shared-to-private Cut and ordinary pin/anchor undo are enabled.

## Local test handoff

Use the local `feature/gm-independent-journal` checkout as a manual module installation in a
**disposable** Foundry v14 world; Foundry loads the source directly and needs no build step.
Keep the released `gm-relay` setting as the baseline. As the active GM, open Configure Settings,
choose Journalinator's shared write mode `direct`, and wait for its permissions-ready notice.
Open the shared canvas as two ordinary players, close the GM session, then create/edit Markdown,
move cards, Cut and paste notes, restore a history version, use pin undo/redo, and reload both
players. After a deliberately failed permission setup, reload a player who lost parent-journal
visibility after the GM fixes grants. Test private work only with non-secret disposable text:
its current storage is not confidential from technically inspecting peer clients.
