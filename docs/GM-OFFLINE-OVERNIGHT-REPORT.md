# GM-independent overnight run — live report

**Status:** COMPLETE — morning handoff
**Branch:** `feature/gm-independent-journal`
**Starting commit:** `c742453` (implementation `3258bf8`)
**Final commit:** this report commit (code at `7aafdf8`, live matrix at `ffb8deb`)
**Foundry target:** 14.367, disposable lab `jn-lab` on port 30019
**Last updated:** 2026-12-13 (overnight run complete)

This file is the resume point. If a fresh chat opens this repository, read this file first, then
`docs/GM-OFFLINE-OVERNIGHT.md`, then `docs/0.14.0-gm-independent-implementation-report.md`.

## 0. Morning assessment (plain language)

The dangerous parts are in much better shape. A failed direct save can no longer roll another
player's card or note back to an older snapshot. Permission rollback now remembers exactly what it
changed, removes later-added players' grants, and survives an interrupted restore. Markdown from a
losing simultaneous save is preserved per attempt and can be reviewed and restored in the editor
instead of being silently lost.

Working board features now include creation, movement, resize, layers, keyed labels, reversible
trash/restore and per-note appearance. Links, pins, routes, clipboard, undo/redo, history/activity
and sub-boards are still deliberately disabled in direct mode: their storage rewrites whole arrays
and needs a different design before it is safe without a GM.

The remaining work is real but bounded: live-confirm the replaced Foundry permission markers,
add a per-note serialization contract before enabling links, and run the same matrix on the target
game system. Full automated suite is 1762/1762; live two-player evidence is in section 7.

## 1. Starting state (preflight)

- Branch and HEAD verified: `feature/gm-independent-journal` at `c742453`; implementation
  `3258bf8` is its parent. No unexpected tracked modifications.
- Untracked before work: `docs/GM-OFFLINE-OVERNIGHT.md`, `docs/GM-OFFLINE-OPENCODE-PROMPT.md`,
  `docs/GM-OFFLINE-OVERNIGHT-START.txt` (the brief and prompt). Not cleaned or staged.
- Baseline checks before any change:
  - `npm run check` — all module scripts passed syntax checks.
  - `npm test` — tests 1665, pass 1665, fail 0, duration ~68 s.
- No Foundry process and no listener on port 30019 at start. Lab data at
  `/home/Riv/Projects/journalinator-gm-free-lab/data`; prior evidence preserved in
  `first-pass-evidence/`.
- Existing release/campaign data and `main` were not touched.

## 2. Decisions and shared contracts

These are the controller decisions workers must follow. Changing one requires updating this
section first.

### 2.1 Write path

- Keep `gm-relay` as the default and unchanged.
- Direct writes are narrow. No direct-mode write may call the broad snapshot rollback in
  `commitSharedGraph`. A failed direct write reports an explicit partial outcome and repairs from
  current data; it never restores an older whole-document snapshot over another writer.
- Direct save order is page write first, then optional geometry write. A geometry failure after a
  successful body write is reported as `partial` and repaired with a narrow geometry retry; the
  body is not rolled back.
- Creation stays idempotent by request ID; a retry repairs a missing card without allocating a
  second page or reverting a newer card position.

### 2.2 Markdown recovery format (`system.saveClaims`)

- `system.saveClaims` remains the durable shared recovery field. It is an object keyed by a
  stable, path-safe claim id, not by client session alone. A later save from the same session must
  not overwrite the only copy of an earlier losing body.
- Claim record:
  `{ id, requestId, clientSessionId, sequence, baseRevision, revision, bodyHash, body, authorId, at, outcome: "saved"|"stale", recoveredAt? }`.
- Bounded retention: at most 32 claims per page, newest first, 14-day TTL. A claim explicitly
  marked unresolved by the recovery UI is protected from pruning until resolved or expired.
- `begin`/`state` replies expose a normalized `saveClaims` array; the recovery UI only reads it.
  Private drafts stay in local storage and are never published.
- Recovery UI must show current saved text plus each recoverable claim with author/time, and offer
  copy, save-as-new-note, or explicit restore after review. It never silently replaces a dirty
  editor.

### 2.3 Permission backup and rollback

- Backup format v2 records, per document: prior ownership map plus a presence-aware record of every
  user key **we actually granted**, captured before the first grant (first write wins across
  reconnects and repeated setup).
- Rollback restores a key only while the current value still equals the value we applied. A manual
  change made after setup is preserved. Keys absent from the prior map are deleted, not set to 0.
  Foundry v14 rejects legacy `ownership.-=<id>` keys inside its ownership ObjectField, so the
  implementation replaces the whole ownership map with a non-recursive `document.update`.
- Users added after setup are captured on the next reconcile before being granted. Removed users
  are not revived.
- New pages created during direct mode have no prior map: on rollback they keep data, become
  readable (`default: OBSERVER`), and lose explicit player write grants.
- Backup stores document identity (world, shared journal, layout, history). A mismatched identity
  refuses the operation and keeps the backup. An interrupted rollback stays recorded and is
  retried before direct mode can be re-enabled.
- Parent ownership remains a real trust boundary; the opt-in warning must say players can edit or
  delete the entire shared journal, not just notes.

### 2.4 Board graph (Wave 2, gated)

- Existing `system.links` arrays remain the source of truth until a proven replacement exists.
- New pure helpers model operations with stable operation IDs and per-link IDs. Any new
  representation must round-trip on a fixture and stay readable by relay, reload, search and
  export before it is enabled. Old writers must not silently drop it.
- Nothing graph-related is enabled in direct mode until its focused tests pass and this report's
  ledger marks it enabled.

## 3. File ownership (Wave 1)

| Worker | Owns | May read | Must not touch |
|---|---|---|---|
| A | `scripts/socket/direct-editor.mjs`, new `scripts/socket/direct-persistence.mjs`, new `tests/direct-write-safety.test.mjs` | `core.mjs`, `handlers/notes.mjs`, `editor/socket-transport.mjs` | `core.mjs`, `init.mjs`, locales, permission files, editor session/drafts |
| B | `scripts/store/direct-permissions.mjs`, `scripts/store/write-mode.mjs`, new `tests/direct-permissions.test.mjs` (may extend `tests/direct-mode.test.mjs`) | `init.mjs`, locales | `init.mjs`, locales, direct-editor, editor files |
| C | `scripts/editor/session.mjs`, `scripts/editor/drafts.mjs`, `scripts/editor/recovery.mjs`, `scripts/app/editor/draft-recovery.mjs`, new recovery helper/UI files, new focused tests | `direct-editor.mjs`, `socket-transport.mjs`, locales | `direct-editor.mjs`, `direct.mjs`, permission files, `init.mjs` |
| D | new lab runner/integration files under `tools/lab/` or `tests/live/`, new evidence under `/tmp/opencode/gm-offline-<run>/` | all | shipping runtime files, previous evidence |
| E | new `scripts/board/graph-ops.mjs` (pure), new fixtures/tests | links/pins/labels/routes files | existing runtime handlers, `direct.mjs`, `core.mjs` |

Central integration reserved to the controller: `scripts/init.mjs`, `scripts/socket.mjs`,
`scripts/socket/transport.mjs`, `scripts/socket/direct.mjs`, `lang/en.json`, `lang/ru.json`,
capability gates and this report.

Workers do not stage or commit. They run focused tests only (`node --test tests/<file>`), never a
competing full suite or a second Foundry instance.

## 4. Ticket ledger

| # | Ticket | Worker | Status | Commit | Evidence | Remaining risk |
|---|---|---|---|---|---|---|
| A | No broad rollback on direct writes; partial outcomes; creation retry audit | A | COMPLETE, committed | `7afb296` | `tests/direct-write-safety.test.mjs` 12/12; `direct-editor` 6/6 | relay handlers still use broad rollback; direct creation card-failure orphan-card edge to fix |
| B | Reversible permission grants/rollback v2, later users, interrupted restore | B + controller | COMPLETE, committed | `61ecf03`,`c8983ac` | `tests/direct-permissions.test.mjs` 16/16 + `direct-mode` 7/7; live rollback 20/20 | v1 inference cannot distinguish a manual OWNER; private-store still has the old deletion-key pattern |
| C | Durable Markdown claims + visible recovery flow | C + controller | COMPLETE, committed — claim dialog, local history, editor wiring | `e1486ea` | `tests/direct-recovery.test.mjs` 10/10, `draft-claims` + editor suites 73/73 | save-as-new-note uses live socket fallback; tags not live-tested |
| D | Repeatable lab runner / two-client verification | D | COMPLETE, committed | `2fe04d1` | live `c8983ac` 20/20; baseline 17/18 with broad-rollback reproduced | labels/trash/claims/appearance still automated-only live |
| E | Pure graph operations proof (two stale clients) | E | COMPLETE, committed — contract proof only, NOT wired | `1cda70b` | `tests/board-graph-ops.test.mjs` 16/16 | links still need per-note serialization; existing writers rewrite whole arrays |
| F | Relay vs direct performance instrumentation/comparison | F | DISPATCHED | — | — | — |
| G | Direct appearance/layers audit and narrow persistence | G | DISPATCHED | — | — | — |
| W2-1 | Links/threads direct write | — | BLOCKED on E/contract | — | — | — |
| W2-2 | Labels/pins/routes | controller (labels only) | PARTIAL — keyed label add/edit/remove enabled; pins/routes still gated | — | `tests/direct-labels.test.mjs` 4/4 | same-label field collision still last-write-wins |
| W2-3 | Trash/restore | H + controller | COMPLETE, committed — narrow delete/restore, UI ungated for trash only | `1cda70b` | `tests/direct-trash.test.mjs` 12/12 + integration 4/4 | no route cleanup; late move vs delete race can leave a partial card key |
| W2-4 | Appearance, layers, sub-boards | G | COMPLETE, committed — narrow per-note envelope, layers/resize/group move | `e2e7ee7` | `tests/direct-appearance-layers.test.mjs` 9/9 + 40 existing | same-note category races last-write-wins; stamp/link/pin/world/sub-board stay disabled |
| W2-5 | Command/UI consistency | controller | COMPLETE — typed refusals, private setup relay, graph-tool gates, trash UI/partial notices, schema gate | `7afb296`,`1cda70b`,`e2e7ee7`,`f828622`,`ffb8deb` | `tests/direct-dispatch.test.mjs` 4/4; live 20/20 | same-account multi-tab still unproven live |
| W3-1 | Undo/redo | — | BLOCKED | — | — | — |
| W3-2 | Clipboard/transfers | — | BLOCKED | — | — | — |
| W3-3 | History/activity recovery | — | BLOCKED | — | — | — |
| W3-4 | Performance comparison | F | COMPLETE, committed — synthetic instrumentation + isolated 0.13.2 baseline | `53180e1` | `/tmp/opencode/perf-gm-free/results.json`, `table.txt` | synthetic only; live browser/network profiling still needed |
| W3-5 | Fresh regression review | reviewer | COMPLETE — findings fixed and retested | `b41909c`…`7aafdf8` | full suite 1767/1767; live 20/20 | target-system and same-account live checks remain |

## 5. Integrated batches

### Batch 1 — `7afb296` — narrow direct writes, typed refusals, labels

- Worker A: `direct-persistence.mjs`, `handleDirectSave` partial-outcome rewrite, unique claim keys,
  `saveClaims` on begin/state, 12 focused regressions. No direct path calls `commitSharedGraph`.
- Controller: typed `*Rejected` replies for known-unsupported commands; private workspace setup
  (`privateCreate/accept/decline`) relays to the active GM in direct mode; keyed label
  add/update/remove enabled; `NoteModel.saveClaims` gained optional id/sequence/outcome/
  recoveredAt/unresolved fields.
- Focused evidence: 47/47 across `direct-write-safety`, `direct-editor`, `direct-mode`,
  `direct-dispatch`, `direct-labels`, `schema`, `direct-ui`; syntax check clean.

### Batch 2 — `61ecf03` — reversible permissions and explicit opt-in warning

- Worker B: backup v2 with document identity, presence-aware per-user grants, first-write-wins,
  role-change/removal handling, verified resumable rollback, v1 upgrade including inferred old
  owner grants, setup-status helper. 16 focused tests + existing `direct-mode` rollback test.
- Controller: setting hint now concatenates the explicit "players can edit or delete the ENTIRE
  shared journal" warning and participant count; en/ru keys added.
- Evidence: `node --test tests/direct-permissions.test.mjs tests/direct-mode.test.mjs` 23/23.

### Batch 3 — `1cda70b` — narrow direct trash/restore + gated graph contract

- Worker H: `direct-notes.mjs`, 12 focused tests. Narrow page marker + card key delete; restore
  card first then clear marker; explicit applied/partial/rejected outcomes; batches never roll
  back successful notes; permanent delete stays unsupported.
- Controller: dispatcher wiring, trash dialog available without a GM, undo/redo still disabled,
  empty-trash hidden in direct mode, 4 integration tests through the socket façade.
- Worker E: pure `graph-ops.mjs` operation planner, fixtures, 16 tests and a full whole-array
  lost-update inventory. NOT imported by runtime code; links remain disabled.
- Evidence: `node --test tests/direct-trash.test.mjs tests/direct-trash-integration.test.mjs
  tests/direct-mode.test.mjs tests/direct-dispatch.test.mjs tests/direct-labels.test.mjs
  tests/board-graph-ops.test.mjs` 30/30 in the integration check, 16/16 trash, 16/16 graph.

### Batch 4 — `e2e7ee7` — direct note appearance, graph tools gated

- Worker G: canonical per-note appearance writes in direct mode (single `system.appearance` +
  `system.updatedAt` update, revision check + stored-envelope verification, one stale retry).
  Link/pin/sub-board actions refuse in shared direct mode; private workspaces unchanged.
- Evidence: `tests/direct-appearance-layers.test.mjs` 9/9; appearance/sizing suites 40/40.

### Batch 5 — `e1486ea` — visible Markdown recovery

- Worker C: unique-claim normalization, bounded local body history, claim dialog (current saved
  text + author/time + copy/save-as-note/restore/discard), re-read before restore, competing-edit
  refresh, unverifiable state disables overwrite.
- Controller: direct-mode editor opens now surface shared claims even without a local draft;
  locale keys added; per-editor dismissal set.
- Evidence: `tests/direct-recovery.test.mjs` 10/10; draft/editor/session suites 73/73.

### Batch 6 — `53180e1` — synthetic performance instrumentation

- Worker F: repeatable relay-vs-direct benchmark with isolated 0.13.2 baseline (git archive
  `62d79a1`), command/message/byte counts, GM work proxy, save latency and saveClaims growth.
- Measured snapshot (50 notes/75 links): relay 16 commands / 27 messages / 15,556 B vs direct
  GM-absent 0 commands and 6 peer preview messages / 2,436 B; direct save median 602.6 ms with
  the 600 ms settle (module-side ~2.6 ms). Claims capped at 32; observed up to 406 KB of claims.
- Caveat: synthetic fake-Foundry/Node only; no live browser, socket or frame-rate claim.

### Batch 7 — `c8983ac` — real Foundry ownership rollback fix

- The integrated live run exposed Foundry v14 rejecting `ownership.-=<id>` inside its ownership
  ObjectField. Replaced it with a non-recursive whole-map update; the fake document now mirrors
  `recursive:false`.
- Evidence: permission suites 23/23, full suite 1762/1762, and live `c8983ac` run 20/20 including
  exact rollback, denied player write and re-enable direct.

### Batch 9 — fresh-review fixes — `0bcdc56`…`ffb8deb`

- `0bcdc56` rebuilds a partial trashed card after a late move.
- `f828622` makes the trash toolbar available in direct mode.
- `b41909c` replaces private-workspace ownership with a full non-recursive map; the fake now
  rejects `ownership.-=` so this class of Foundry-only failure cannot hide again.
- `c024601` protects hidden pages before the parent grant, rolls back a partly failed setup, and
  reconciles on user create/update/delete.
- `a9b3f3a` keeps a resolved local draft when a shared claim is chosen.
- `ffb8deb` reports partial trash/restore outcomes, gates direct layout writes on schema
  compatibility, and updates the lab trash assertion; direct previews were kept off in
  `7aafdf8` because they lack a clear-on-end signal.
- Evidence: full suite 1767/1767; private/permissions/recovery/trash focused suites 60/60.

### Batch 8 — `2fe04d1` — repeatable live lab runner

- Worker D: exact-note two-client checks, bounded waits, failure screenshots/console logs,
  machine-readable JSON, module-copy hash verification, baseline defect reproduction and
  integrated 20/20 run. Test tooling only; disposable lab.
- Evidence: `/tmp/opencode/gm-offline-run2/run-head-c8983ac-final/`.

## 6. Test log

| When | Command | Result |
|---|---|---|
| preflight | `npm run check` | pass |
| preflight | `npm test` | 1665 pass / 0 fail |
| batch 1 | `node --test tests/direct-write-safety.test.mjs tests/direct-editor.test.mjs tests/direct-mode.test.mjs tests/direct-dispatch.test.mjs tests/direct-labels.test.mjs tests/schema.test.mjs tests/direct-ui.test.mjs` | 47 pass / 0 fail |
| batch 1 | `node tests/check-syntax.mjs` | pass |
| batch 2 | `node --test tests/direct-permissions.test.mjs tests/direct-mode.test.mjs` | 23 pass / 0 fail |
| batch 3 | `node --test tests/direct-trash.test.mjs tests/direct-trash-integration.test.mjs` | 16 pass / 0 fail |
| batch 3 | `node --test tests/direct-mode.test.mjs tests/direct-dispatch.test.mjs tests/direct-labels.test.mjs tests/board-graph-ops.test.mjs` | 30 pass / 0 fail |
| batch 4 | `node --test tests/direct-appearance-layers.test.mjs tests/appearance-note-controls.test.mjs tests/appearance-panel.test.mjs tests/canvas-cards-sizing.test.mjs` | 49 pass / 0 fail |
| batch 5 | `node --test tests/direct-recovery.test.mjs tests/draft-claims.test.mjs tests/editor-drafts.test.mjs tests/editor-recovery.test.mjs tests/editor-session.test.mjs tests/r8-dead-code.test.mjs` | 88 pass / 0 fail |
| integrated HEAD `14e7074` | `npm run check` | pass |
| integrated HEAD `14e7074` | `npm test` | **1762 pass / 0 fail** (1665 baseline + 97 new) |
| settled HEAD | `node tools/benchmark-gm-free.mjs` | completed; JSON/table under `/tmp/opencode/perf-gm-free/` |
| `c8983ac` | `node --test tests/direct-permissions.test.mjs tests/direct-mode.test.mjs` | 23 pass / 0 fail |
| `c8983ac` | `npm test` | **1762 pass / 0 fail** |
| final HEAD before review fixes | `npm run check && npm test` | syntax pass; **1764 pass / 0 fail** |
| review-fixed HEAD `ffb8deb` | `npm run check && npm test` | syntax pass; **1767 pass / 0 fail** (1665 baseline + 102 new) |
| final HEAD `7aafdf8` | `npm run check && npm test` | syntax pass; **1767 pass / 0 fail** |
| live `ffb8deb` | `node tools/lab/run-gm-free.mjs --module-ref=HEAD --sync-module --start-server --restart-server --scenario=all` | **20/20 checks passed**; broad-rollback and old peer-render defect not reproduced |
| `0bcdc56` | `node --test tests/direct-trash.test.mjs tests/direct-trash-integration.test.mjs` | 17 pass / 0 fail |

## 7. Live lab evidence

Disposable lab only: `/home/Riv/Projects/journalinator-gm-free-lab`, Foundry 14.367, world
`jn-lab`, port 30019, minimal `jn-lab-system`, Playwright Chromium contexts for Gamemaster,
Lab Alice and Lab Bob. No production/campaign data was used. The previous evidence folder was
left untouched; this run's artifacts are under `/tmp/opencode/gm-offline-run2/`.

### 7.1 Baseline `c742453` (pre-overnight code)

`run-c742453-final/` — 17/18 checks passed. The broad-rollback defect was **reproduced**: after
Bob's unrelated card moved to `x=860`, Alice's failed save restored it to `x=480`. The old
first-card UI probe did not reproduce the reported `renderedText=false`; the new exact-ID probe
passed. This confirms the old probe was testing the wrong card rather than proving a missing peer
update. `run-head-14e7074/` then exposed the Foundry ownership-deletion blocker described below.

### 7.2 Integrated `ffb8deb` (this run)

`run-head-ffb8deb-final/` — **20/20 checks passed**, module copy verified against the checkout
hash before mutation, notes 28. This rerun includes the review fixes (private ownership, setup
ordering, user hooks, trash toolbar). Final HEAD `7aafdf8` differs only by disabling unused direct
preview rendering; the live evidence above still covers the shared write/permission paths. The run
included:

- real UI creation and peer-visible exact card by note ID, with screenshot evidence
  (`screenshots/01-peer-visible-exact-card.png`); the legacy first-card probe false-negative is
  recorded separately;
- both clients creating notes and seeing notes/cards without a GM;
- a moved card visible on the peer with matching stored geometry;
- concurrent separate-card writes and concurrent moves of one card converging;
- link command refused with graph data untouched and graph controls disabled;
- the broad-rollback defect **not reproduced** after the direct narrow-write change;
- exact prior access restored on rollback, player access downgraded on both clients, a real
  player write rejected after rollback, and direct re-enabled afterwards;
- fresh player reload with the exact note/body;
- server restart, fresh login and ordinary writes without GM routing resuming.

This run also caught and fixed a real Foundry-only defect: v14 rejects legacy
`ownership.-=<id>` deletion keys inside the ownership ObjectField. The permission helper now
replaces the whole map with a non-recursive update (`c8983ac`); the live rollback checks above
passed after that fix.

### 7.3 Not covered live in this run

Labels, trash/restore, per-note appearance and the claim-recovery dialog are automated-only here.
Same-account multi-tab, a newly added editor after setup, private-workspace isolation, PF2e and
real network latency remain unverified. Treat those as the next live matrix.

## 8. Blockers / disabled features

Enabled in direct mode: create note, move/group-move, resize, layers, Markdown editing with
claims, keyed labels/stamps, reversible trash/restore, per-note appearance (canonical and legacy
skin/layout), and private workspace setup through a GM. Private saves remain owner-scoped.

Still disabled with an explicit reason: links/threads, route notes, pins and anchors, link/pin
appearance, clipboard copy/cut/paste/transfers, undo/redo, history versions, activity counters,
visual sub-boards, world/shared appearance publication, and permanent `emptyTrash`. The graph
operations proof (`scripts/board/graph-ops.mjs`) is pure and unwired because existing writers
still replace whole `system.links` arrays; enabling only the three link handlers would let route,
pin, appearance and delete paths drop the new writes.

Blocked / unverified: live same-account multi-tab, a newly added editor after setup, private
workspace isolation, PF2e, and real network/browser performance. Real Foundry was used for the
core matrix; the remaining features are automated-only.

## 9. Final handoff

### 9.1 What you can use now

All of this is behind the existing experimental world setting `Shared write mode → Direct player
writes`; `gm-relay` remains the default. A GM enables it, reloads once, and waits for the
permission-ready notice. Players can then create, move, resize, layer, label, edit Markdown,
change per-note appearance, and trash/restore shared notes without a GM online. Markdown that
loses a simultaneous save is kept as a claim and can be reviewed and restored from the editor.

### 9.2 Feature status

| Feature | Live Foundry | Automated | Status |
|---|---|---|---|
| Create note with no GM, both clients | yes | yes | enabled |
| Move/group-move/resize/layers, peer-visible exact card | yes | yes | enabled |
| Markdown editor save/revision/claims | prior run + this run restart/reload | yes | enabled |
| Visible claim recovery (copy/save-as-note/restore) | no | yes | enabled, automated-only |
| Keyed labels/stamps | no | yes | enabled, automated-only |
| Reversible trash/restore, late save rejected | no | yes | enabled, automated-only; no route cleanup |
| Per-note appearance (canonical + legacy skin/layout) | no | yes | enabled, automated-only |
| Exact permission rollback + denied player write | **yes** | yes | enabled |
| Reload, fresh login, server restart | **yes** | yes | verified |
| Link command refusal, graph controls disabled | **yes** | yes | disabled intentionally |
| Pins, routes, link/pin appearance, clipboard, undo/redo, history, activity, sub-boards, permanent delete | no | focused tests | disabled intentionally |
| Same-account tabs, added editor after setup, private isolation, PF2e | no | partial/unit only | unverified / blocked |
| Links/threads direct writes | no | pure proof only | blocked on per-note serialization |

### 9.3 What can still lose work

1. **Parent ownership is still a real trust boundary.** A player with developer tools can alter or
   delete the shared journal entry itself. Page ownership protects individual pages, not the
   parent. Enable only in a backed-up world.
2. **No server-side compare-and-set.** The 600 ms settle and per-attempt claims make ordinary
   races recoverable, not serializable. A write landing after the settle may not be reported as a
   conflict immediately; its claim still exists. Permission reconcile/rollback is also a
   read-modify-write; a manual ownership edit landing in the same instant can be overwritten by
   the whole-map replacement.
3. **Claim storage is bounded but can be large.** Up to 32 claims × a full body per note; the
   benchmark observed ~406 KB for 12 KB bodies. A worst-case 200 KB body could reach several MB
   per note. A per-page byte budget is the next hardening step.
4. **Trash does not clean route waypoints.** Links/waypoints to a trashed note remain stored and
   return on restore. A late move racing a delete can still create a partial card key, but restore
   now rebuilds the saved card from it and preserves the later position (`0bcdc56`).
5. **Same-note appearance categories still last-write-wins.** A later write can replace an earlier
   category on the same note.
6. **Private-workspace reassignment is fixed but not live-tested.** Assign/detach/accept/orphan
   now replace the ownership map non-recursively, matching the permission fix; the fake now
   rejects the old deletion-key syntax. A real Foundry assign/detach pass is still on the next
   live matrix.
7. **v1 backup inference is heuristic.** A current explicit OWNER for a participating user absent
   from the old v1 player list is treated as an old grant. A deliberate manual OWNER set after the
   v1 backup could be removed.
8. **Direct mode does not record history or activity.** Hidden pages stay GM-only. Permanent
   deletion stays administrative.
9. **Private workspace creation still requires a GM.** Direct mode relays
   `privateCreate/privateAccept/privateDecline` to an available GM; it does not create private
   workspaces with no GM.
10. **A halfway setup is now all-or-nothing.** Hidden pages are protected before the parent
    grant; a failed setup rolls back its partial grants, clears the backup, refuses direct writes
    and alerts the GM (`c024601`). User create/update/delete triggers a debounced reconcile, but
    that automatic path is unit-level only until the next live run.
11. **Same-account private saves rely on the browser Web Locks API** for cross-tab serialization;
    different devices/browsers still have no shared lock. Unverified live.
12. **Unverified live:** adding a player after setup, private isolation/reassignment, PF2e, real
    network latency. The lab uses the minimal `jn-lab-system`.

### 9.4 Ownership, enabling and rollback

- Who owns what: participating players receive explicit OWNER on the shared journal parent,
  note pages and the layout page. Hidden activity/history pages are explicitly GM-only. Role 0
  users and GMs are excluded from player grants. The opt-in hint now states that players can
  edit or delete the **entire** shared journal.
- Enable: GM sets `Shared write mode` to direct; reload once. Permissions are recorded before
  they are applied and a hidden backup is kept until a verified rollback.
- Roll back: set the mode back to `gm-relay` with a GM online. The module restores each recorded
  prior level, deletes keys that were absent, preserves later manual changes, leaves direct-created
  notes readable as observers, and clears the backup only after verification. If interrupted, the
  backup stays `restore-incomplete`, direct writes are refused, and the next GM reconcile retries.
- Conversion: none. Data stays in the same `JournalEntryPage` documents and Markdown body; there
  is no irreversible migration. If the module is removed, the pages remain in Foundry, though
  their custom page types will not render normally without the module.

### 9.5 Performance comparison (synthetic)

Conditions: 50 notes / 75 links, 6 previews per typing operation, Node 26.15, fake Foundry in one
process; baseline is an isolated `git archive` of 0.13.2 (`62d79a1`). Measured at `1cda70b`; the
later recovery/trash fixes do not change these command/document counts. Not a browser or network
measurement.

| Measure | Relay (GM closed) | Direct (GM absent) |
|---|---:|---:|
| Logical operations in fixture | 16 commands | 0 relay commands |
| Messages / bytes | 27 messages / 15,556 B | 6 peer previews / 2,436 B |
| Document writes | 4 updates + 1 create | 4 updates + 1 create |
| GM work proxy (journal open) | 63 units | 12 units (preview only) |
| GM work proxy (journal closed) | 48 units | 0 units |
| Markdown save median | module path | 602.4 ms with 600 ms settle; ~2.4 ms module-side |
| Claims after 32 stale saves | — | 32 unique, ~406 KB for 12 KB bodies |

Fewer relayed writes did **not** reduce total document writes or stored bytes; direct saves write
a claim copy with each save. Direct preview messages are still emitted/counted but are not rendered
on peer cards until a clear-on-end signal exists, so the visible browser work is even lower than
the message count suggests. Raw JSON: `/tmp/opencode/perf-gm-free/results.json`; table:
`table.txt`.

### 9.6 Commit list (`c742453..HEAD`)

- `7afb296` — make direct writes narrow and refusals explicit
- `61ecf03` — exactly reversible direct-mode permissions
- `1cda70b` — narrow direct trash/restore + gated graph-operation proof
- `e2e7ee7` — direct note appearance, shared graph tools gated
- `53180e1` — repeatable GM-free performance instrumentation
- `e1486ea` — visible, durable Markdown recovery
- `14e7074` — claim recovery details and stale dead-code assertion
- `c8983ac` — real Foundry ownership rollback fix (non-recursive map update)
- `2fe04d1` — repeatable two-player GM-free lab runner and support tests
- `0bcdc56` — rebuild a partial trashed card on restore (late-move race)
- `f828622` — make the trash toolbar button available in direct mode
- `1342a22` — correct direct-mode availability wording and link this report from the docs index
- `b7553b3` — report partial direct-permission setup failures to the GM
- `b41909c` — full ownership replacement for private workspaces
- `c024601` — all-or-nothing permission setup and user-change reconcile
- `a9b3f3a` — keep a resolved local draft when a shared claim is chosen
- `ffb8deb` — partial trash/restore notices, direct schema gate, lab assertion
- `7aafdf8` — keep direct previews off until a clear/expiry signal exists

### 9.7 Worker contributions

- **A** — narrow direct persistence, partial outcomes, unique claims, creation-retry audit.
- **B** — permission backup v2, presence-aware rollback, interrupted restore, v1 upgrade.
- **C** — local draft history, claim normalization/UI, restore re-check and editor integration.
- **D** — repeatable two-player lab runner, baseline defect reproduction and integrated 20/20 run.
- **E** — pure per-link operation planner, whole-array lost-update inventory, gated proof.
- **F** — isolated 0.13.2 baseline and synthetic relay/direct performance comparison.
- **G** — direct note appearance persistence and graph-tool gating audit.
- **H** — narrow trash/restore helpers and failure/partial semantics.
- **Fresh reviewer** — found the private-workspace deletion-key blocker, partial-setup exposure,
  missing user-change reconcile, local-draft/claim loss, partial-outcome UI gaps, the direct
  schema gate gap, and the stale lab trash assertion. All were fixed and retested.
- Controller — contracts, integration, dispatcher/UI wiring, locales, review, tests, commits,
  real-Foundry rollback fix and this report.

### 9.8 Exact verification commands and evidence

```sh
npm run check
npm test
node --test tests/direct-write-safety.test.mjs tests/direct-editor.test.mjs \
  tests/direct-mode.test.mjs tests/direct-dispatch.test.mjs tests/direct-labels.test.mjs
node --test tests/direct-permissions.test.mjs
node --test tests/direct-trash.test.mjs tests/direct-trash-integration.test.mjs
node --test tests/direct-appearance-layers.test.mjs tests/appearance-note-controls.test.mjs \
  tests/appearance-panel.test.mjs tests/canvas-cards-sizing.test.mjs
node --test tests/direct-recovery.test.mjs tests/draft-claims.test.mjs tests/editor-drafts.test.mjs \
  tests/editor-recovery.test.mjs tests/editor-session.test.mjs
node --test tests/board-graph-ops.test.mjs
node tools/benchmark-gm-free.mjs
node tools/lab/run-gm-free.mjs --module-ref=HEAD --sync-module --start-server \
  --restart-server --scenario=all
git diff --check c742453..HEAD
```

- Full suite at `c8983ac`: **1762 pass / 0 fail**; after the fresh-review fixes at `ffb8deb`
  and the final preview revert at `7aafdf8`: **1767 pass / 0 fail** (1665 baseline + 102 new).
- Live integrated run: `/tmp/opencode/gm-offline-run2/run-head-ffb8deb-final/` — **20/20**.
- Baseline defect run: `/tmp/opencode/gm-offline-run2/run-c742453-final/` — 17/18, broad-rollback
  reproduced.
- Performance: `/tmp/opencode/perf-gm-free/`.
- `git diff --check` caveat: `scripts/app/journal-app/undo.mjs` is tracked with CRLF and any edit
  is reported as trailing whitespace by default; the diff has no real trailing whitespace.
  `git -c core.whitespace=cr-at-eol diff --check c742453..HEAD` is clean.

### 9.9 Prioritized next steps

1. Fix `private-store.mjs` ownership replacement the same way as the permission rollback and
   live-test assign/detach/accept.
2. Add a per-page claim byte budget and a durable “resolved” marker so restored claims stop
   reappearing.
3. Live-test labels, trash/restore, appearance and claim recovery with two players; then
   same-account tabs and a newly added editor.
4. Design per-note serialization for links (or migrate `links` to a keyed field), route every
   writer through it, then enable links/threads and test crossed edits/endpoint deletion.
5. Re-run the matrix on the target game system (PF2e fixture), then real network timing.
6. Only after that consider undo/redo and clipboard transfers; keep permanent delete
   administrative.

### 9.10 Merge recommendation

Keep this on `feature/gm-independent-journal` for review; **do not merge or release yet**. The
data-loss and rollback priorities are demonstrably better, the core no-GM path passes live
two-player verification, and the private-workspace ownership defect is fixed in the same way as
the permission path. Links/pins/undo/clipboard remain deliberately disabled. Merge after one more
live pass on the target game system and a live private-workspace reassignment check; no blocker
remains in the shared no-GM path.
