# GM-independent Round 2 — living implementation report

**Status:** ROUND 2 REVIEW READY WITH ONE LIVE PERMISSION LIMITATION

**Branch:** `feature/gm-independent-journal`

**Starting commit:** `dd88eab`

**Current HEAD:** the local report commit following `036f559`; see `git log -2` for exact IDs

**Date:** 2026-12-14

The implementation batches through `de3ec78` are listed in §8; resumed lab and warning changes
are documented in §13. The branch remains local for review.

This is the resume point for Round 2. Read this file, then
`docs/GM-OFFLINE-OVERNIGHT-REPORT.md`, then the original briefs. Update this report after every
integrated batch so a fresh chat can continue safely.

## 0. Plain-language status

Round 1 made direct writes narrow and reversible, but left links/pins/routes/clipboard/undo
disabled because they rewrote whole arrays or maps. Round 2 replaces that storage with **keyed
objects plus tombstones**, wires every shared reader/writer through one adapter, and restores the
board features that depend on it.

What now works without a GM:

- permission reconciliation preserves a deliberate GM downgrade across reconnects;
- recovery storage keeps one routine claim per session, unique unresolved conflicts, a byte budget
  and durable resolved state;
- links, threads, routes, minor anchors, loose pins, pin connections, sub-boards, attachments,
  per-note/link/pin appearance, labels, trash/restore and copy/paste;
- per-user direct undo/redo for confirmed card, label, trash and link writes, with conflict
  refusal instead of overwriting a peer;
- mixed keyed/legacy worlds are read and normalized through the same adapter.

What remains intentionally gated:

- Cut/remove and shared↔private transfers in direct mode (paste/copy is enabled);
- main-pin disable/redistribution, pin merge/conversion, pin undo in direct mode;
- body version-history UI in direct mode (claims provide recovery, not a history browser);
- world/shared background and interface publication (GM-only);
- permanent trash deletion (GM-only).

## 1. Phase 1 — reliability outcomes

### 1.1 Permission reconciliation — fixed

The reproduced defect (Alice OBSERVER → direct OWNER → GM restores OBSERVER → reconcile turns
OWNER again) is fixed with a durable `written` marker per grant:

| State | Action |
|---|---|
| no grant | record prior, write, mark after verification |
| written, current == applied | our state; allow desired change |
| written, current != applied | deliberate GM change; preserve forever |
| not written, current == applied | adopt interrupted write, do not re-grant |
| not written, current == prior | retry interrupted first write |
| not written, current neither | preserve observed value and settle |

A second live-discovered gap: notes created in direct mode carry an explicit OWNER for every
then-participant, but those pages are not in the setup backup. Reconcile now prunes module-granted
OWNER entries for deleted or demoted users on unrecorded note pages, while preserving GMs,
`default`/inherit, note data and deliberate lower-level entries (`3d71c1d`).

A third live-discovered issue was scale: reconciliation updated every note page one at a time, so a
114-note journal took long enough for a promotion and a setup retry to time out. Note-page
ownership changes now go through one `updateEmbeddedDocuments` transaction and are verified
afterwards; user-change hooks are installed before the slower appearance startup, with one
catch-up reconcile for changes that raced boot (`dc23a39`).

Evidence: `tests/direct-permissions.test.mjs` 25/25, including the exact regression, crash-after-
write, interrupted first write, v1 upgrade, new-page revocation and one-batch grant cases.

### 1.2 Recovery storage — redesigned

- successful save: one replaceable routine claim per editor session;
- stale/rejected save: unique claim with `unresolved:true`;
- budgets: 32 claims, 14 days, **1 MiB per note** (test override);
- prune order: resolved → routine → old saved; unresolved claims are protected;
- unresolved overflow is retained and reported, not deleted;
- durable resolution (`resolvedAt`, `resolvedBy`, `resolution`) via `resolveSaveClaim`;
- only the claim author or a GM may resolve; resolved claims disappear from default recovery;
- old claim records normalize; exact Markdown/non-Latin text preserved.

Evidence: `tests/save-claims-storage.test.mjs` 9/9; 32 × 12 KB routine saves now stay under
~20 KB instead of ~406 KB.

### 1.3 Concurrent editing — hardened

- accepted-save checkpoint (`lastAccepted`), supersession retention, lost-ack reconciliation;
- close-with-save-in-flight, lease death, two tabs, reconnect/sequence reseed;
- stale/uncertain saves keep exact local body and durable shared claim;
- client-side resolution retry/suppression, durable page resolution authoritative across browsers.

Evidence: `tests/editor-concurrency.test.mjs` 10/10, `tests/claim-resolution.test.mjs` 9/9,
`tests/editor-claim-lifecycle.test.mjs` 3/3.

## 2. Phase 2 — keyed graph architecture (primary objective)

### 2.1 Storage contract

Per note page:

```
system.links                 legacy array (v0 authoritative; retained as dormant backup)
system.linkStorageVersion    0 = legacy, 1 = keyed
system.linkMap.<linkId>      one complete link, stable id
system.linkTombstones.<id>   { at, by, reason }
system.linkMigration         { version, from, at, by, count, ids[] }
```

Reads use `scripts/board/link-store.mjs`. Version 0/missing reads the array; version 1 reads the
keyed map in migration order. Unknown/future versions are read-only via `schema-guard`.
Migration is per-link (never a whole map), idempotent, and reversible with
`materializeToLegacy`.

### 2.2 Concurrency semantics

- different link ids: Foundry merges keys; both survive;
- different fields of one link: dotted field writes merge;
- same field: last-write-wins, explicitly documented;
- delete: tombstone first, then `linkMap.-=<id>`; late add/update is refused; no resurrection;
- migration concurrent with an add: per-key writes preserve the different id;
- no CAS claim: same-field racing is not serializable.

Evidence: `tests/link-store.test.mjs` 21/21, `tests/link-write.test.mjs` 4/4,
`tests/link-anchors.test.mjs` 2/2.

### 2.3 Reader/writer wiring

All shared readers/writers now use the adapter:

- link handlers: create/update/delete, anchor adds/removals, keyed anchor cleanup;
- pins: merge/undo/conversion/delete/anchor move/main-pin redistribution use per-key link and
  layout changes; mixed v0/keyed normalization promotes/merges/canonicalizes through projections;
- routes: insert/split/undo/detach/clear-pins use per-link fields/tombstones and scoped repair;
- trash/delete/restore/empty-trash: keyed route cleanup, per-key rollback, no whole-map restore;
- canvas links/pins, appearance adapters/preload, stats and transfer packing read keyed links;
- relay canvas history snapshots `linkStorageVersion/linkMap/linkTombstones/linkMigration`;
- core graph snapshots skip the dormant array on keyed pages, so a failed relay transaction cannot
  write a stale array over keyed data.

Evidence: `graph-links` 14, `graph-pins` 16, `graph-routes` 8, `graph-cleanup` 12,
`graph-transfer` 4; full suite green.

## 3. Phase 3 — restored board functionality

| Feature | Direct mode | Notes |
|---|---|---|
| Links/threads create/edit/delete | **enabled** | keyed; tombstone delete |
| Link label/style/color/endpoint | **enabled** | field patches |
| Minor anchors add/move/remove | **enabled** | keyed anchors |
| Loose board pins add/move/delete/connect | **enabled** | keyed pins/pinLinks |
| Batch pin/anchor deletion | **enabled** | keyed handler |
| Pin normalization | **enabled** | mixed keyed/legacy promotion/merge |
| Routes/waypoints/detach/clear pins | **enabled** | per-link fields |
| Attachments (radii/style, enable main pin) | **enabled** | per-field / per-anchor |
| Main-pin disable/redistribution | **refused** | requires cross-note transaction |
| Pin merge/conversion/undo | **refused** | relay-only |
| Sub-boards create/move/resize/delete | **enabled** | keyed board/card paths |
| Note/link/anchor/board-pin appearance | **enabled** | per-target envelopes |
| World/shared background/interface | GM-only | unchanged |
| Labels/stamps | **enabled** | free labels now render |
| Trash/restore | **enabled** | route cleanup keyed; no broad rollback |
| Permanent empty trash | GM-only | unchanged |

Free labels were stored but never rendered by `JournalCanvas.update`; fixed in `cf07292`. They also
needed a stacking order above cards (`b499124`) and a gesture to open the existing label context
menu (`de3ec78`), so add/edit/remove now work through the real UI.

## 4. Phase 4 — advanced features

### 4.1 Direct undo/redo — enabled

`scripts/direct-history.mjs` keeps a per-world/user/shared-container stack. It records only
confirmed narrow writes: moves/group moves, sizing, layers, labels, trash/restore, link
create/update/delete. Undo verifies every affected key still equals the after-state; one mismatch
refuses the whole gesture. Link delete undo re-adds the exact link and clears its tombstone; redo
re-deletes. Local stack, no coordinator, lost on reload. Relay canvas history now also restores
keyed link state.

Evidence: `tests/direct-undo.test.mjs` 13/13, `tests/canvas-history.test.mjs` 14/14,
`tests/pin-selection-mode.test.mjs` 16/16.

### 4.2 Clipboard — copy/paste enabled, Cut gated

- copy/paste creates ordinary shared notes/cards with explicit direct-mode ownership;
- source validation/status enabled;
- Cut/remove remains refused before destination content is created, because source cleanup is a
  broader multi-document operation not yet two-phase safe;
- expectation hashes and transfer packing read keyed links.

Evidence: `tests/direct-clipboard.test.mjs` 2/2, `tests/graph-transfer.test.mjs` 4/4.

### 4.3 History/versions — recovery, not a history browser

Claims provide durable recovery of conflicting/saved bodies. The full note-version history dialog
remains unavailable in direct mode; hidden history pages stay GM-only. This is deliberately gated
rather than giving players ownership of administrative records.

## 5. Phase 5 — performance

Synthetic Round 1 benchmark remains at `/tmp/opencode/perf-gm-free/`: 50 notes/75 links, relay 16
commands/27 messages/15,556 B vs direct GM-absent 0 relay commands/6 preview messages/2,436 B;
direct save median ~602 ms with the 600 ms settle (~2.4 ms module-side). Round 2 adds keyed storage
(migration doubles active link bytes until materialised) and per-attempt recovery budgets.

Real browser measurements from the `91f7bd1` lab run (Playwright Chromium against local Foundry;
timings include UI work and the local socket/scene path, not a network benchmark):

| Case | Observed |
|---|---:|
| App open + first render | 3238.6 ms |
| Markdown save round-trip (includes 600 ms settle) | 2742 ms |
| Move-to-peer-render | 1011.5 ms |
| Stored note bytes (57-byte body, one claim) | 1262 bytes |

Synthetic and browser numbers are labeled separately; no synthetic count is claimed as CPU
savings. Permission reconciliation no longer performs one socket round trip per note page: note
grants are one verified embedded-document batch (`dc23a39`). Final `de3ec78` numbers replace these
if the definitive run differs.

## 6. Ledger

| # | Work | Worker | Status | Commit | Evidence |
|---|---|---|---|---|---|
| P1 | Permission reconcile defect | P | COMPLETE | `90fed5f` (batch) | permissions 25/25 |
| P2 | Revocation on pages created in direct mode | controller | COMPLETE | `3d71c1d` | permissions 25/25 |
| P3 | Batch page grants + boot user hooks | controller | COMPLETE | `dc23a39` | permissions 25/25 |
| U1 | Free-label context menu gesture | controller | COMPLETE | `de3ec78` | pin-gestures 22/22 |
| R1 | Recovery budget/lifecycle | R | COMPLETE | `90fed5f` | save-claims 9/9 |
| S1 | Concurrent edit/tabs | S | COMPLETE | `90fed5f` | 22 focused |
| G1 | Keyed link core/migration | G | COMPLETE | `90fed5f` | link-store 21/21 |
| I1 | Reader/writer inventory | I | COMPLETE | — | `/tmp/opencode/round2/graph-inventory.md` |
| G3 | Links handlers/readers | W3 | COMPLETE | `8c2ed79` | graph-links 14 |
| G4a | Pins/anchors | W2 | COMPLETE | `b749303`,`4a659c7` | graph-pins 16 |
| G4b | Routes | W4 | COMPLETE | `6635ec4` | graph-routes 8 |
| G5 | Sub-boards | V | COMPLETE | `90fed5f` | direct-visual 12 |
| G6 | Trash/reference cleanup | W5 | COMPLETE | `8708fb3` | graph-cleanup 12 |
| A2R | Clipboard/transfer reads | W6 | COMPLETE | `17cdba1` | graph-transfer 4 |
| A1 | Direct undo/redo | A1 | COMPLETE | `007939e` | direct-undo 13 |
| A4 | Link/pin appearance | A4 | COMPLETE | `0fa8af3` | 7 new + 39 existing |
| T8 | Legacy test migration | T8 | COMPLETE | `e09b0b6` | 6 files |
| L1 | Extended live matrix | controller | COMPLETE WITH LIMITATION | `036f559` and follow-up | 65/67 integrated, focused rechecks in §13 |
| F1 | Browser + synthetic performance | controller | COMPLETE WITH LIMITS | — | local baseline/feature browser create+move, feature save, synthetic scale; no real network timing |

## 7. Test log

| When | Command | Result |
|---|---|---|
| Round 2 preflight | `npm test` | 1767 / 1767 |
| after reliability+foundation | `npm test` | 1868 / 1868 |
| after graph wiring | `npm test` | 1950 / 1950 |
| after canvas labels + copy/paste | `npm test` | 1952 / 1952 |
| after revocation fix | `npm run check && npm test` | 1953 / 1953 |
| after batch grants, boot hooks and label menu | `npm run check && npm test` | **1954 / 1954** |
| live helper metadata | `node --test tests/live/round2-matrix.test.mjs` | 4 / 4 |
| live run `91f7bd1` | full matrix | 63/70 checks, 7 blocked/failed; older-HEAD graph UI/label failures and a revoked-user timeout |
| live run `b499124` | full matrix | links and graph controls pass; aborted by a `/tmp` quota error after `restart`; reload/restart had stale pin-disabled lab expectations |
| focused `b5481c2` | rollback + users | **8/8** |
| final `b5481c2` | full matrix | **57/63**, 7 blocked: exposed the real label-menu wiring gap, unbatched reconcile timeouts and overlapping lab fixtures |
| focused `de3ec78` | six failing scenarios | 20 pass, 4 fail, 5 blocked; diagnosed in §13 |
| final `036f559` | full matrix | 65 pass, 2 fail; both diagnosed and retested in §13 |
| final focused | recovery, graph UI, performance | 15/15 |
| PF2e fixture | UI and core | 9/9 |
| final local checks | `npm run check && npm test` | syntax pass, 207/207 test files |

## 8. Commits in this round (`dd88eab..HEAD`)

`90fed5f`, `f19993b`, `8c2ed79`, `8708fb3`, `6635ec4`, `b749303`, `17cdba1`, `b49725c`, `e09b0b6`,
`0fa8af3`, `e0d1430`, `007939e`, `b4c2e72`, `4a659c7`, `ab65b9e`, `cf07292`, `7378071`,
`77ac6f6`, `8761d8d`, `88105ad`, `7a0031d`, `269aad4`, `91f7bd1`, `b499124`, `3d71c1d`,
`b5481c2`, `dc23a39`, `de3ec78`.

## 9. Live evidence

Round 1 evidence: `/tmp/opencode/gm-offline-run2/` (20/20).
Round 2 pre-integration matrix: `/tmp/opencode/gm-offline-round2/run-preint-*` —
private, users, multitab, recovery and GM-flap passed; board UI exposed the free-label render bug
(fixed); setup-failure exposed a contaminated lab baseline, not a repeatable code defect.

Focused `b5481c2` evidence: `/tmp/opencode/gm-offline-round2/run-head-b5481c2-focused/`.
The resumed evidence is listed in §13. Evidence directories for superseded pre-integration and
aborted runs were removed after `/tmp` hit its quota.

## 10. Unresolved risks

1. **No CAS.** Same-link/same-field concurrent writes are last-write-wins; delete wins via
   tombstones, but a stale field write can land in the tiny check-to-write window.
2. **Migration doubles link storage** until the legacy array is materialised/cleared; no automatic
   compaction yet.
3. **Tombstones are bounded by count/bytes but not automatically aged out.** A long-lived world
   should get an explicit maintenance/prune policy.
4. **Same-field appearance race** is last-write-wins; different targets merge.
5. **Direct Cut/transfers/history remain gated.** Copy/paste works; Cut is refused before writes.
6. **Main-pin disable/merge/conversion direct writes remain gated.** Relay handles them.
7. **Direct undo is in memory**, per client; reload clears it. Multi-document undo can partially
   land and is reported/retried, not transactional.
8. **Private workspace reassignment** is fixed to full ownership maps but still needs final live
   confirmation on this commit.
9. **Target system/PF2e** still unverified; lab uses the minimal system.
10. **Parent journal ownership** remains a real trust boundary; direct mode stays opt-in.
11. **Revocation on unrecorded pages prunes OWNER entries only.** A GM deliberately granting a
    non-participant a lower level (OBSERVER) on a note created in direct mode is preserved. Live
    confirmation of the deletion/demotion path is part of the final run.

## 11. Handoff after interruption

The interrupted work was resumed. The final evidence and remaining limitation are in §13. Do not
merge or push until the connected-player permission visibility limitation has an accepted product
answer.

## 12. Final acceptance checklist

- [x] Phase 1 permission regression and revocation fixes covered by unit tests.
- [x] Recovery claim budget, resolution and concurrency covered by unit tests.
- [x] Keyed link storage, migration, tombstones and readers/writers covered.
- [x] Restored graph features have focused suites and are enabled only where safe.
- [x] Direct undo/redo and copy/paste have focused suites; Cut stays gated.
- [x] Full automated suite green at the integration commit (`1953/1953`).
- [x] Focused live rollback + users matrix green (`8/8`).
- [ ] Definitive full live matrix green at the final HEAD: 65/67 in one run; §13 explains both
  failures and their focused rechecks.
- [x] Final feature browser timing and stored-byte numbers recorded.
- [x] Report finalized; no merge, push or live-world changes.

## 13. Resumed Round 2 result (2026-12-14)

### 13.1 What changed after the interruption

The focused `de3ec78` run had **20 passed, 4 failed, 5 blocked**. Its screenshots showed old
cards covering the new label and link fixtures. The live harness now frames each exact fixture,
puts graph and undo fixtures in separate board regions, clicks inside the paper for link endpoints,
and waits for the exact link in storage. Its async wait helper previously accepted a pending
Promise as success; it now polls the settled boolean. The graph follow-ups use the actual canonical
appearance field and the supported **loose** board-pin shape. The label removal test waits for the
visible action on the exact label. These are assertion and gesture corrections, not weaker
verdicts. `036f559` commits that harness batch. A follow-up batch adds a bounded player-permission
wait, a fresh-session recovery check, and a client-actionable warning when direct ownership is
absent.

### 13.2 Real two-player evidence

Foundry 14.367, local Chromium, disposable `jn-lab` only. The served module tree hash was
`297ff6a1de6c12068bdfe2e4090ba4206a71112f25228c282c9eb73dd29c53f6` at each run;
the shipping files were identical at `de3ec78` and `036f559`.

| Run | Result | Main evidence |
|---|---:|---|
| `run-head-036f559-final` | **65/67** | UI creation/peer render, concurrent cards, links, rollback, reload/restart, private isolation and reassignment, user promotion/revocation, tabs, recovery, graph UI, undo, GM transitions, performance all passed. Label remove and immediate connected-player permission retry failed. |
| `run-head-de3ec78-final-focused` | **15/15** | Claim review/copy/save-as-note/restore/resolution; link UI, appearance, route, loose pin appearance, delete; browser timings and storage. |
| `run-head-036f559-two-failures` | **10/11** | Exact-label remove passed; the connected client still did not observe a retried grant within 30 seconds. |
| `run-head-036f559-retry-reload` | **5/6** | Interrupted setup rolled back; a newly reloaded Alice wrote successfully after clean retry; failed rollback kept the backup; retry cleared it. The no-reload check remained failed. |
| `run-head-de3ec78-pf2e` | **9/9** | UI create and exact peer render, two-player direct creation/movement/concurrent edits in copied `jn-pf2e-lab` with installed PF2e 7.4.3. |

The full run was not a single green pass. The original full run also reached 52 passed before a
browser context closed at setup; the runner stopped its own server. Moving setup earlier and
closing the spare tab let the next full run reach all 67 checks. All lab runs stopped only the
servers they started. The untracked original brief files were preserved.

### 13.3 Remaining permission limitation

The setup-failure fixture deliberately removes all prior player access to the shared parent,
injects a failed GM setup write, then retries cleanly. The GM's audit confirms OWNER grants after
retry, but a player who stayed connected can retain a stale journal view and remain unwritable
after **30 seconds**. A fresh player session immediately sees the grant and creates a note. This
is a Foundry visibility/replication boundary observed in the lab, not a successful no-reload
transition. Direct writes remain gated by actual local parent and layout ownership, preventing a
false success or an unauthorized write. The warning now tells that player to reload Foundry after
the GM completes setup. Promotion and new-user grants without a GM reload passed in the full
matrix; this defect concerns **regrant after the parent became inaccessible**.

### 13.4 Performance and storage

Feature browser run `run-head-de3ec78-final-focused`, 197-note reused world: app open plus first
render **3,744.9 ms**; Markdown save round-trip **3,368.6 ms** including the 600 ms settle;
move-to-peer-render **888.8 ms**; stored note system **1,262 bytes** for a 57-byte body and one
claim. These are local browser observations, not internet latency measurements.

The repeatable synthetic `0.13.2` comparison at 50 notes/75 links remains in
`/tmp/opencode/perf-gm-free/results.json`; the additional 200-note/500-link run is in
`/tmp/opencode/perf-gm-free/round2-scale-200x500.json`. At 200/500, 16 logical operations used
16 relay commands and 27 GM messages in 0.13.2 versus zero relay commands and six preview
messages in direct mode; both paths made four document updates and one create. Those are
fake-Foundry operation counts. The synthetic harness's stale-claim growth probe reports 48
entries and does not reflect the new 32-claim/1 MiB storage contract, so use the focused
`save-claims-storage` tests for that contract.

A separate local Chromium probe compared the released `0.13.2` relay build (GM online, 231-note
copied world) with the feature's direct build (GM absent, 230-note lab world). It cleared module
socket counters before the same create-and-move operation, used identical 51-byte Markdown, and
waited for peer data. One sample per build:

| Browser measure | 0.13.2 relay | Feature direct |
|---|---:|---:|
| App open + first render | 2,593.3 ms | 2,891.6 ms |
| Create acknowledgement | 5,588.6 ms | 5,184.6 ms |
| Peer receives created note | 5,596.3 ms | 5,191.7 ms |
| Move reaches peer | 970.6 ms | 1,302.6 ms |
| Module socket emits for create + move | 5 / 1,583 bytes | 0 / 0 bytes |
| Stored note system (51-byte body, no claims) | 490 bytes | 581 bytes |

Raw evidence: `/tmp/opencode/gm-offline-round2/baseline-browser-0132.json` and
`feature-browser-comparison.json`; the disposable probe is `/tmp/jn-baseline-browser.cjs`.
These are localhost, single-sample timings on near-matched world sizes. The socket counter covers
module emits, not Foundry's document replication or browser resource traffic. Browser load did
not improve in this sample, and direct peer move was slower; no overall speedup is claimed. Real
network timings and a matched browser Markdown-save comparison remain unmeasured.

### 13.5 Parity and recommendation

Keep relay as the default. Direct Cut and shared/private transfers still require an atomic
cross-document copy-and-remove protocol; the current gate refuses them before source cleanup.
Main-pin disable/redistribution, merge/conversion and pin undo also cross multiple notes or pin
registries, so they remain relay-only. Body version history lives in administrative hidden pages;
granting players write access to them would widen the trust boundary. Recovery claims provide the
safe direct-mode alternative for conflicting Markdown. Permanent trash deletion and world/shared
appearance publication remain GM-only. No background coordinator, external service, live-world
edit, Foundry core change, merge, or push was made.

**Recommendation:** review the feature branch as a prototype. Do not merge or release it until the
connected-player regrant behavior is resolved or the setup flow explicitly requires a player
reload. Re-run a clean one-pass matrix after that decision, then obtain a matched real-browser
Markdown-save comparison over a realistic network.
