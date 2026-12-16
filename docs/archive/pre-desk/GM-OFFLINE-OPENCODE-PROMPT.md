# Journalinator GM-offline prototype for DeepSeek in OpenCode

Work in fvtt-journalinator. Read docs/breaking-things-once-again.md and inspect the current checkout before changing code. Build a reviewable prototype in an isolated checkout and disposable world. Keep the existing release and campaign data intact.

## Goal

After one GM setup, ordinary players can join, create and edit shared notes and move cards with zero GMs online. Use the same path when a GM is present. No player browser should take over the GM queue. Leave setup, permissions, repair, migrations and world settings with the GM. Keep ordinary module installation.

## Evidence from 13 December 2026

Foundry 14.367, Journalinator 0.13.2, two independent Chromium contexts with player accounts. A minimal system replaced PF2e after startup errors. Scene rendering was disabled. The probes called Foundry directly against module pages, bypassing the existing UI and GM transport. See /home/Riv/Projects/journalinator-gm-free-lab/ and the corresponding scripts and JSON below.

- experiment.cjs and results.json. Observer creation was denied. Explicit owner grants on the shared parent let both players create note pages and write layout entries after the GM closed. Separate note edits and different card positions coexisted. Same-note whole-body writes both completed at revision 1 and only one body survived reload. Two moves of one card produced one observed position. Hard deletion rejected a stale update and left a dangling layout card. This differs from Journalinator's normal trash action.
- Native collaborative editing of an HTML seed in system.body merged both players' insertions. Server autosave after 60 seconds wrote HTML without advancing the module revision. The merged text survived reload and a server restart with no GM login.
- recovery.cjs and recovery-results.json. Delaying the sender's acknowledgement and reloading after the peer saw the create left exactly one page matching the operation marker. No retry was attempted. Closing the bare editor after collaboration acknowledged the edit but before autosave lost the change.
- close.cjs and close-results.json. Explicitly saving before closing preserved a solo edit. Feeding raw Markdown through the default editor collapsed a heading and a separate paragraph into one HTML paragraph with literal Markdown markers. Concurrent close safety remains unproven.

## Implementation order

1. Map activeGM checks across scripts/init.mjs, socket/transport.mjs, socket/router.mjs, edit-session.mjs, editor/socket-transport.mjs, UI and stores. Inventory permissions, history, activity and private dependencies. Add an opt-in experimental world mode with a single shared write path per world. Reject mixed writers, unsupported schemas and missing setup with a clear reason. Never switch modes on GM presence.
2. In store/containers.mjs, test explicit grants to selected editors on a dedicated shared journal. Parent ownership also permits destructive changes outside module controls. Document that trust change and require deliberate GM opt-in before enabling it. Preserve observers, private and history permissions. Record prior grants for rollback. Never grant default OWNER automatically.
3. Build the first working UI slice for creation and movement. Reuse validation and data construction in socket/handlers/notes.mjs. Persist a stable operation ID before sending. Reconcile uncertain results against saved pages before retrying. Recover a created page whose layout write failed. Use narrow card updates, including related geometry together. For competing moves, show the final saved position on all clients. Avoid broad snapshot restoration in socket/core.mjs.
4. Keep Markdown intact. Prototype independent recoverable drafts or versions per editing session. Demonstrate that two stale saves cannot silently destroy either author's work. A revision read followed by a write is insufficient. Offer recovery of both versions on conflict. Keep local drafts until persistence is confirmed, including reload and disconnect. Evaluate native collaboration separately only with lossless format tests, coordinated final saves, version history and recovery. Never pass existing Markdown directly through the default HTML editor.
5. Exercise the real UI with two players and no GM, with GM present, during GM departure and after fresh login. Repeat on the target game system once compatible. Include same-account tabs, simultaneous moves, trash during editing, rejected writes, lost replies and server restart. Verify both clients and durable data. Measure GM-directed commands and GM browser work against the existing release for the same actions. Run npm run check and npm test. Report observed results and unresolved risks.
6. Before expanding beyond the prototype, specify safe handling for links, pins, appearance, trash/restore, undo, activity, history and clipboard transfers. Disable unsupported mutations explicitly in experimental mode. Preserve originals until destination writes are confirmed. Keep private content out of shared traffic. Provide a reversible migration plan and identify which data would need conversion before rollback.

Deliver the working slice, tests, permission tradeoffs, failure cases and a recommendation for the remaining features. Do not publish or migrate a live world.
