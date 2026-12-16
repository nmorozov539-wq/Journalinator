# Journalinator overnight engineering brief

## Mission and authority

Continue the existing prototype on feature/gm-independent-journal. Deliver as much working, tested functionality as possible in this run. The goal is for an ordinary player to open an initialized world, record a clue, connect it to another note, rearrange the board and recover mistakes whether the GM is present or absent. A GM logging in or out must never change the normal write path. Retain the current Markdown editor and ordinary Foundry installation.

You are the coordinator, controller and final reviewer. Use OpenCode's subagent/task tool to assign actual implementation, test writing and fixes to coding-capable workers. Start the first assignments immediately after a short preflight. An exploration-only agent does not count as a coding worker. Do not spend the night planning or writing the entire implementation yourself. You own the architecture, contracts, file assignments, integration, review, checks, commits and report. Make small integration edits yourself as needed. If parallel capacity is limited, rotate workers through the queue. If delegation is unavailable, report the exact limitation, do independent verification and preparation, and never invent worker activity.

Proceed without waiting for feedback between phases. Make reversible engineering decisions and record them. If a decision would risk existing data, widen access or change the product direction, keep that part gated, record options and keep working on other tickets. No release, upload, push, merge to main, live-world edits, destructive cleanup, changes to Foundry core or machine-wide configuration. Keep gm-relay as the default. Do not add a background client, elected player, new service or mandatory dependency. No unrelated UI redesign, new media features, authorship, stats or version bump.

## Preflight and working method

- Work in /home/Riv/Projects/fvtt-journalinator. Check branch, HEAD, status, local instructions and actual diff. Expected starting point is c742453 with implementation 3258bf8. Preserve later work. The original prompt and this brief may be untracked. Do not clean, stash or stage unrelated files. Switch to the existing feature branch only if safe. If blocked by unrelated edits, use an isolated checkout based on the feature tip. Never work on main.
- Read docs/0.14.0-gm-independent-implementation-report.md and docs/GM-OFFLINE-OPENCODE-PROMPT.md. This brief supersedes the earlier stopping point. Consult docs/UNDO-REDO.md, docs/SHORTCUTS-CLIPBOARD.md and docs/APPEARANCE-API.md for behavior. Treat reports as evidence to check. The prior 1,665 passes are a baseline.
- Create docs/GM-OFFLINE-OVERNIGHT-REPORT.md immediately. Record starting commit, assignments, file ownership, contracts, dependencies and next action. Update after every integrated batch so a fresh chat can resume after interruption. Keep a compact ledger with ticket, worker, status, commit, evidence and remaining risk.
- Use as many independent workers as available capacity allows. Give each a concrete ticket, allowed files, tests, forbidden changes and expected return. In a shared tree, assign one writer per file and reserve central dispatch, registrations, shared locales and capability flags for integration. Workers return scoped diffs and checks. No worker stages or commits in a shared tree. Isolated worktrees are fine with explicit integration by the coordinator. Keep new work based on the latest integrated contracts.
- Each worker must return actual changes, a short explanation, tests run and limitations. Review the diff, ask another worker to challenge risky changes, send defects back for correction and verify the combined behavior. Keep only one live Foundry runner. Avoid concurrent full suites. Commit coherent passing slices on the feature branch with explicit paths. Do not weaken existing tests to turn failures green.
- Keep scheduling ready work while tests run. Continue past the first round and past the first green suite. Finish when the backlog is complete or every remaining task has a concrete blocker. Reserve time for integration, verification and an accurate report. Do not idle or make busywork.

## First wave — dispatch concurrently

### A • Prevent unrelated changes from being rolled back

Own scripts/socket/direct-editor.mjs for this wave, new direct persistence helpers and focused tests. Trace geometry from the UI through editor/socket-transport.mjs. handleDirectSave currently calls commitSharedGraph, whose failure path restores large snapshots in scripts/socket/core.mjs. In a simulated two-writer test, card B moved from 2 to 99 after the snapshot. Card A's note write failed, rollback reported success and B returned to 2. This was reproduced at the helper level. Verify the reachable UI paths.

Write a failing regression first. Eliminate broad restoration from direct writes. Never undo someone else's later change, even on the same field. Prefer narrow writes, explicit partial outcomes and repair from current data. Treat missing update results, permission changes and uncertain replies distinctly. Test a failed page write after geometry succeeds, a competing movement, a save with no geometry and a failed repair. Audit creation retries and any reused handler for the same danger. Preserve relay behavior.

### B • Make switching modes reversible

Own scripts/store/direct-permissions.mjs, write-mode.mjs and permission tests. Coordinate init.mjs edits with the controller. Reproduced in tests/fake-foundry.mjs by enabling direct with Alice and an ineligible role-0 Bob, promoting Bob to role 1, synchronizing again, then returning to relay. Bob kept OWNER on both parent and layout. The backup tracks only the first player list.

Record each grant's prior state before applying it, including later additions, role changes, inherited and absent keys. Restore exact prior access without reviving obsolete users or clobbering unrelated manual changes. Handle newly created pages, missing or replaced containers, repeated setup, failure halfway through, reconnect and interrupted rollback. Check backup identity and keep recovery data until restoration is verified. Refuse unsafe writes while switching. Test a second GM tab. Confirm Foundry merge and deletion behavior in the lab.

Today every eligible player gets parent ownership. Make the opt-in warning explicit about who can edit or delete the entire shared journal. Preserve existing observer restrictions unless explicitly included by the GM. Provide deliberate editor selection if needed. No default OWNER, no private grants. Verify access after rollback with a real rejected player write.

### C • Preserve and recover Markdown

Own scripts/editor/session.mjs, scripts/editor/drafts.mjs, scripts/app/editor/draft-recovery.mjs, new recovery UI/helpers and tests. Agree with A on the persisted format before changing it. The controller schedules changes to direct-editor.mjs after A hands it over. Current saveClaims uses one slot per session, up to 20 entries, with seven-day expiry on later saves. Another save from that session can replace the only recovery copy. Waiting 600 ms is not proof of exclusive success.

Build a visible recovery flow. Show the current saved text and recoverable versions, author and time. Let users copy, save as a separate note, or deliberately restore after reviewing the current version. Preserve both sides when another edit arrives during recovery. Never silently replace a dirty editor. Preserve Markdown, links, line breaks, templates and non-Latin text. Keep drafts through uncertain saves, refresh, failed close and lost access. Separate tabs and worlds. Keep private drafts local. Avoid storing every keystroke or an unbounded copy of each body. Explain retention and protect unresolved conflicts from silent pruning.

Test simultaneous saves from the same base, delayed arrivals beyond 600 ms, stale replies after a newer save, the same author editing again, closing during a save, and recovery after reload. Demonstrate both texts are actually recoverable through the UI. If the storage design cannot guarantee that, document and gate the unsafe case.

### D • Build repeatable real-world verification

Own the lab runner and integration tests. Start while A–C code. Preserve the previous scripts and results. Write repeatable assertions with fresh IDs, bounded waits, failure screenshots/logs and machine-readable outcomes. Record the loaded build and test-world ID before mutations. See the lab section below. Reproduce the two review defects, then retest integrated fixes. Check the exact card by note ID on the second client. The old UI probe checked the first card and reported renderedText=false. The peer received data, but its visible update was never established.

### E • Prepare the board implementation in parallel

Own new pure graph helpers, fixtures and tests only until the controller accepts the storage contract. Inventory whole-object and array rewrites in links, routes, pins, labels, visual boards, attachment cleanup and history. Implement a small executable proof using two stale clients changing different links on the same source note. Show both survive in either order. Include simultaneous update versus delete and deterministic reload. Return working code, size costs, migration and rollback behavior. Coordinate with D for live proof. Do not turn on the old handlers wholesale.

## Second wave — restore useful board features

Start independent implementation as soon as the relevant contract is ready. Do not wait for every first-wave task before assigning more work. Integrate and enable a feature only after its prerequisites and tests pass. Keep incomplete work behind explicit capability checks. A blocked feature must not hold up unrelated ones.

**Shared contract.** Define the source of truth for each object, stable IDs, operation identity, replay, delete semantics, ordering of concurrent changes, error reporting, bounded storage and migration. Prefer small independent writes where possible. Foundry merges keyed fields, but a client revision check plus update is not an atomic lock. Prove behavior on actual module data. If adding a new representation, ensure all readers including relay mode, reload, search and export see the same data. Prevent old writers from silently discarding it. Prove round-trip conversion on a fixture before enabling it. An irreversible migration requires a separate decision. Keep unrelated work moving.

1. **Links and threads first.** Assign a worker to connect two real notes, edit a label/style, remove a thread and persist all three across reload. Preserve different players' simultaneous additions on one note. Handle duplicates, crossed edits, endpoint deletion and anchor cleanup. Check both players' actual canvases. This is the highest-value board feature.
2. **Labels, pins and routes.** Split across workers by file ownership. Support add, move, edit, detach and delete. Cover attached and loose pins, main pin changes, routing through another note, deletion of referenced objects and coincident edits. Preserve unrelated paths. No orphaned references or stale resurrection.
3. **Trash and restore.** Implement reversible soft deletion, preserving original card placement and relationships. Define edit versus trash, move versus trash and restore versus duplicate restore. Keep an editor's unsaved text recoverable. Prevent a late edit from reviving a deleted note. Keep permanent deletion administrative and gated until separately proven safe.
4. **Appearance, layers and sub-boards.** Audit which inspector controls actually persist. Restore narrow per-target edits and inherited defaults without replacing unrelated properties. Test simultaneous movement and styling, grouped movement, resize, reload and partial failure. Preserve GM-only world appearance publication.
5. **Command and UI consistency.** Cover toolbar, keyboard shortcuts, context menus, inspector, drag/drop and programmatic entry points. Disabled operations must explain why immediately. Never return a timeout for a known unsupported command. A refused write cannot produce a success notice or undo entry. Check that direct mode does not silently swallow privateCreate, privateAccept or privateDecline when a GM is available. Preserve existing private editing and distinguish administrative setup from everyday shared work.

## Third wave — complete as much as the validated foundation permits

- **Undo and redo.** Reuse the current per-requester behavior and one-gesture grouping. Record confirmed actions only. Undoing Alice's move must preserve Bob's unrelated change and refuse a conflicting later change. Test mixed selections, multi-card moves, a large batch and editor-native text undo. Keep shared and private stacks separate.
- **Clipboard and transfers.** Implement copy/paste before Cut. Test duplicate requests, lost acknowledgements, partial creation, destination reload, permission loss and interrupted cleanup. A timed-out create may already exist. Reconcile by stable operation ID before any retry. Preserve originals unless destination and source identity are both verified. Never relay private content or publish it without deliberate user action. Keep cross-workspace Cut gated if these guarantees cannot be shown.
- **History and activity.** Make recoverable note versions useful first. Keep hidden pages protected. Test bounded retention, attribution, deduplication and recovery after restart. Never expose private drafts or silently start player statistics. Do not give players ownership of administrative records to make a test pass.
- **Performance.** Compare 0.13.2 relay and feature direct on identical disposable fixtures, using an isolated baseline checkout. Measure GM-directed commands, preview traffic and bytes, document updates, save latency, GM browser work and stored size. Include GM present with journal closed and open, and direct with GM absent. Inspect saveClaims growth on long notes. Distinguish fewer relayed writes from reduced total browser work. Report raw counts and test conditions. If live profiling is unavailable, ship repeatable instrumentation and clearly label synthetic results.
- **Regression review.** Assign a fresh reviewer to inspect integrated changes for silent loss, unexpected grants, privacy, mixed modes, stale sessions and regression of relay/private behavior. Route findings back to coding agents and retest. Spend remaining time resolving reproducible defects before cosmetic work.

## Lab and evidence

Use /home/Riv/Projects/journalinator-gm-free-lab only for disposable world data. Foundry 14.367 is at /home/Riv/foundry-v14/resources/app/main.mjs. World jn-lab, port 30019, users Gamemaster, Lab Alice and Lab Bob. Playwright is under /home/Riv/Projects/pt-harness/node_modules/playwright. Set core.noCanvas=true before joining to reduce scene rendering load. The journal canvas is still required.

The prior live scripts and JSON are archived in the lab's first-pass-evidence directory. They assume /tmp/opencode for output. Copy and adapt them to a new run directory. Keep original results. The lab root experiment.cjs, recovery.cjs and close.cjs are platform probes that bypass the production UI. Do not count those as end-to-end feature coverage.

Inspect paths and symlinks before updating the disposable module copy. Verify the loaded scripts match the integrated checkout. Back up the stopped lab before conversion tests. Never use /home/Riv/foundry-v14-data for test writes. Do not run competing instances against a data directory. Use a local-only test environment. Stop only processes you started. If the browser or server cannot run, continue offline implementation, fault injection, tests, review and documentation. Record the exact blocker. The installed PF2e previously threw startup errors. Test the minimal system first, then a compatible isolated PF2e fixture if available. Do not change the user's installed system.

Minimum live matrix, with assertions against both players and saved state after reload

- GM enables direct, both players join, GM leaves mid-edit, returns and leaves again. Fresh player login after a server restart with no GM. Verify ordinary commands never resume GM routing.
- Concurrent writes to separate objects, same object and same note. Delay beyond the old 600 ms window. Reload after the server saves but before the sender gets confirmation. Test two tabs of one account and separate browser contexts.
- Add an editor after initial setup, revoke access during editing, interrupt setup and rollback, then return to relay. Check actual allowed and denied writes, inherited permissions and existing notes.
- Start from a populated older board. Verify data, references and appearance in both modes. Confirm private workspace isolation. Exercise restored features using the UI, including a peer's visible rendering and a reconnect. Check disabled features leave data untouched.

## Completion and morning handoff

Run targeted tests per batch. At integrated HEAD run npm run check, npm test and git diff --check against the starting commit. Record actual counts, failures, skipped checks and their reasons. Check branch, final status, untracked files and any worker worktrees. Keep identifiable run artifacts outside the shipping module. Commit the report on the feature branch.

Open the report with a short plain-language assessment for Riv. Include a feature table separating verified in Foundry, automated only, partial, disabled and blocked. Describe what can still lose work, who has ownership, how to enable and roll back safely, and any remaining conversion limits. Include the commit list, worker contributions, exact test commands, evidence paths, performance comparison and prioritized next steps. End the chat with what Riv can try, what remains risky, and your merge recommendation. Do not merge.
