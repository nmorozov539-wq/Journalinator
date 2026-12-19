# Journalinator roadmap

19 December 2026 · Round 13 camera and navigation reviewed · Next up is **Round 14, rendering and responsiveness**.

Read the [design concept](DESIGN-CONCEPT.md) for product decisions. The [archived Round 11–12 handoff](archive/2026-12-18-round-12-roadmap.md) preserves implementation notes and superseded plans. This page tracks what remains before design work with Riv.

## What we have

| Area | Integrated result | Limits |
|---|---|---|
| 11–12A · Boards | Named boards, stable membership, cork and main-pin geometry, movement, resize, empty-only deletion and grouped drops | Keep global placement enforcement off pending recovery checks. |
| 12B · Creation and exchange | Placement, copy, paste, retry, private workspaces, GM-provisioned sender outboxes, offline delivery and recovery through 499db0b | Private workspaces stay owner-only. Sent copies have interface-level privacy and eligible outbox readers may inspect them through Foundry. |
| 12C–D · Recovery | Trash, chosen-board restore, guarded undo, competing moves, paste, publication and Cut through fba3620 | Clients cooperate through reservations and fresh reads. Foundry provides no atomic operation covering multiple documents. |
| 12E · Performance | Selective page construction, fewer clipboard reads, reduced metadata refreshes and faster conflict rechecks through 83bab55 | A single page read can still return siblings. Retain the editor's competing-save check. |
| 12F · Desk prototype | Separate layout journal behind an explicit binding, page permissions and rollback, targeted movement redraw and batched undo reads at 27210ce | The original storage format remains the default. No automatic split, converter or grouped note storage. |

The integrated 12F suite passed 240 test files. On one local machine, two headless clients with the journal UI closed measured 60 warm moves per format at 500 notes. Median confirmation fell from 2,898 ms to 524 ms with the separate desk. In two open windows with 100 mounted cards each, the optimized canvas update took 28 ms median. The next frame after a drag still took 392 ms at the 95th percentile. These measure different stages. Actual laptop interaction and hardware-accelerated PF2e play remain unverified.

## Round 12 audit and outstanding checks

- **13 · Opening and creation checked.** The earlier shared toolbar failure did not recur on a fresh 12F board with the GM offline. In Round 13 a second player saw the saved text, the visible pin stayed attached after zoom and reopen, and deleting the last board left the board tool available to draw a new one.
- **14 · Storage decision.** Test the normal format first. Before considering a different default, prove fresh setup, interrupted setup and rollback, safe rejection of incompatible sessions, late join and revocation. Test real private transfers, publication, Cut, undo and reconnect with the split. A manually provisioned lab binding is insufficient for rollout. Keep the existing default if the gains do not justify the setup burden.
- **15 · Placement and recovery.** Trace every creation, transfer, restore, detach and replay path. Check for items without valid board membership. Keep them discoverable and repairable. Cover delayed saves, missing destinations, incoming links, interrupted source cleanup, lost replies and independent sessions of the same user. Test both orderings of conflicting operations. Require no lost text, duplicates, broken links or stranded items before considering strict enforcement.
- **15 · Collaboration.** Repeat with independent profiles, a GM absent during play, reconnects and an actual game system. Verify owner boundaries and access changes. Leave GM relay selectable and frozen. Decide on its removal separately after multiplayer and recovery evidence is sufficient. Preserve one-time GM setup.

## 13 · Camera and navigation

Give each player one continuous camera per workspace. Reuse the [viewport controller](../scripts/app/canvas/viewport.mjs), existing pan and zoom, search and note focus. Keep ordinary cross-board work free of forced camera jumps.

1. Fit a new named board inside the measured window with a narrow margin. Support empty boards and distinguish an intentionally empty desk from initial setup.
2. Store position and zoom locally by world, player and workspace. Keep shared and private views independent. Camera motion must never write journal data, consume undo, change note revisions or move a peer's view.
3. Restore a useful saved view across close, reopen and workspace switches. Recover from corrupt data, removed boards, changed windows and unavailable storage. Respect zoom limits and preserve an intentional pan through empty space while working.
4. Offer plain controls for a named board and the entire desk. List by stable ID with duplicate names disambiguated. Include empty boards and overhanging paper. Preserve Fit selection and note search. A distant search result must be reachable.

Checked in disposable Foundry with two users across multiple window sizes and both workspaces. Shared and private views survived switching, with no observed page updates during navigation. Tested reload, resize, keyboard focus, distant boards, peer deletion and delayed board artwork. Clicking Fit desk while editing closed the editor and saved the text. Revisit that behavior with Riv. Keep the minimap, animation and final layout for Round 16.

## 14 · Rendering and responsiveness

Profile opening, rapid pan and zoom, distant search, overview and repeat visits. Separate input delay, paint, write confirmation and peer display. Preserve the 12F targeted redraw. Prototype skipping distant work only where measurements justify it. Keep geometry, overhang, off-screen endpoints, crossing threads, editors, selections and unseen updates correct. Compare with the existing path and check memory after repeated visits. Avoid visual quality changes.

## 15 · Engineering sign-off

Use 15–30 visible notes, 100–300 total, one dense investigation board and several distant boards. Cap stress tests at 500 notes. Use images, links, fonts and real edit histories. Compare synthetic runs with a disposable hardware-accelerated PF2e session. Record sample counts, median, range, slowest frames, mounted cards, memory and recovery outcomes. Distinguish usable content from finished artwork. See the [earlier performance baseline](archive/pre-desk/GM-OFFLINE-ROUND-9-PERFORMANCE.md).

Resolve the audit items above or document remaining limitations and keep unsafe features gated. Pass syntax and full tests, plus actual user flows. Keep private and common code supported. Develop shared editing in GM-less mode only. Use disposable worlds and fresh data. Never exercise destructive tests against a live world.

## 16 · UI and UX with Riv

Review the desk, frames, nameplates, navigation map, camera gestures, placement feedback, first launch, toolbar, editor, sharing and error recovery. Agree on interactions and mockups before visual implementation. Cover Fantasy and Standard, English and Russian, small windows and keyboard access. Repeat performance and recovery checks after visual work.

Defer board customization and note segmentation. Revisit smaller note groups only if realistic workloads show enough benefit to justify their extra permission and recovery work. No further 5,000-note trials.

Reference guides cover [appearance](reference/APPEARANCE-API.md), [shortcuts and clipboard](reference/SHORTCUTS-CLIPBOARD.md) and [undo](reference/UNDO-REDO.md).
