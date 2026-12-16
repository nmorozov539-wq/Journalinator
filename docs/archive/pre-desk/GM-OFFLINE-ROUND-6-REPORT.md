# GM independent journal: Round 6 multiplayer races

Status: completed on `feature/gm-independent-journal` at `e53d090` (16 December 2026). Test tooling and raw evidence are in `/tmp/opencode/gm-offline-round6`. No product files, defaults, live worlds, or user sessions were changed.

## Decision

**Do not make direct mode the default yet.** The two-player test found no peer divergence, unrelated-note disappearance, or deleted-card resurrection in 19 short races. It did find misleading outcomes for simultaneous actions on one note. In three edit/edit races, Alice received `noteSaveRejected: staleRevision` even though her full body had been written as a routine `outcome: saved` claim before Bob's body became current. In three delete/edit races, Bob received `noteSaveRejected: trashed`, yet his body became the durable body of the trashed note. Two competing moves each returned success, although only one coordinate could persist. These are bounded observations, not proof of data loss; both competing edit bodies remained in save claims. The current reply and recovery semantics need review before defaulting all worlds to direct writes.

## Method and scope

- One copied disposable `jn-lab` Foundry v14.367 data directory at `/home/Riv/Projects/journalinator-gm-free-round6-data`; local port 30039; synthetic notes only. The served shipping tree was synced to and hashed against this checkout. The first launch ended before testing because the harness readiness predicate referenced `game` before it existed. The corrected second launch completed the matrix. Both server processes were started and stopped by the harness. No further launch was made.
- The GM joined only to set `sharedWriteMode=direct` and run the existing permission reconciliation. The GM context was then closed. Separate Chromium contexts joined as `Lab Alice` and `Lab Bob`; their Foundry user IDs differed, neither was a GM, and both saw no active GM. The Journalinator app was rendered. Actions used the module's actual `requestEditReply` and `requestWrite` operations, not database writes or simulated handlers.
- Each pair waited for a shared wall-clock barrier. Recorded dispatch skew was 0–1 ms. The harness captured each reply and duration, read both players' state, reloaded both clients, and compared the persisted note body, revision, deleted flag, card, claims and links. Every operation had a 20–30 second request timeout; startup and page waits were bounded. Total second-launch matrix: 19 cases.

| Race | Cases | Result |
|---|---:|---|
| Different notes: edit/edit, move/move, delete/delete | 1 each | Pass: both operations persisted on their respective notes; no unrelated note disappeared. |
| Same note: edit/edit | 3 | Conflict reported, both bodies retained as save claims; winner's body persisted. **Outcome concern:** rejected writer's claim says routine `saved`, `unresolved: false`. |
| Same note: move/move | 3 | Both replies `true`; final position was one writer's target and both players agreed. **Outcome concern:** the other successful move was superseded without a conflict indication. |
| Same note: edit/move | 2 | Pass: edit and target position both persisted. |
| Same note: delete/edit | 3 | Delete applied; save rejected as `trashed`; no card returned. **Outcome concern:** rejected writer's body became the persisted, hidden trashed-note body, with a routine saved claim. |
| Same note: delete/move | 3 | Delete applied, move returned `true`; note stayed trashed and card absent after reload. Move success does not communicate that its visible result was discarded. |
| Same note: delete/delete | 2 | Both deletes reported applied; note stayed trashed, card absent. Duplicate delete is idempotent. |

All 19 cases had identical state on both clients after reload. The captured page and console error list was empty. These checks do **not** establish that the board UI remains responsive after reload: the harness did not reopen the app after each reload, so its post-reload DOM card field is expected to be false and must not be read as a missing card. Linked-note and free-pin behavior under races was not exercised; only per-note link arrays and existing card anchor data were captured. Longer races, network delay, and a production system such as PF2e remain untested.

## Reproducible outcome concerns

1. **Rejected edit with durable hidden body (moderate):** create one shared note, obtain Bob's `beginNoteEdit` grant, then dispatch Alice's `deleteNote` and Bob's `saveNoteBody` at the barrier. In all 3 runs, Alice received `noteDeleteApplied`, Bob received `noteSaveRejected` with reason `trashed`, and both clients reloaded a trashed note whose body was Bob's attempted text. The card was absent. Example note `iFV7Tv5qXsyYDd0w`: before body `# ROUND6 delete-edit-0-A ...`; after body `# ROUND6 delete-edit-0 BOB`; Bob's claim was `outcome: saved`, `routine: true`, `unresolved: false`. Expected: a rejected save should either leave the old body unchanged or clearly report that the write was stored in trash and available for recovery.
2. **Rejected edit claim not marked unresolved (moderate):** obtain two edit grants at the same revision, dispatch both `saveNoteBody` calls together. All 3 runs ended with Bob's body current and Alice's `noteSaveRejected: staleRevision`. Alice's full body survived in `saveClaims`, but its claim metadata read `outcome: saved`, `routine: true`, `unresolved: false`. Example note `IwN8daJbgs0xujOz`. Expected: the losing draft should be distinctly marked for conflict recovery, or the successful intermediate write and subsequent overwrite should be communicated accurately. This harness did not test the editor's visual recovery flow.
3. **Superseded move reported successful (low to moderate):** simultaneously move one note to Alice's x=350 and Bob's x=650. Both `requestWrite` calls returned `true`; one target survived after reload. Across 3 repeats the winner varied. This is a last-writer-wins result, but neither caller learned its move was superseded. The same issue appears when a move races with delete: move returned `true` while the card was subsequently removed.

The first two concerns involve semantics of rejected saves, not disappearance of the draft text: the raw claims contain the attempted bodies. We did not perform a restore of the trashed note, so the user-visible consequence after restore remains untested.

## Evidence

- [`results.json`](/tmp/opencode/gm-offline-round6/results.json): all actions, dispatch times, replies, live states, post-reload states and claims.
- [`analysis.json`](/tmp/opencode/gm-offline-round6/analysis.json): per-case agreement, barrier skew and invariant review (zero peer disagreements or checked invariant failures).
- [`identity.json`](/tmp/opencode/gm-offline-round6/identity.json), [`setup.json`](/tmp/opencode/gm-offline-round6/setup.json), [`module.json`](/tmp/opencode/gm-offline-round6/module.json): players, no-GM state, direct-mode setup and served-tree hash.
- [`race.mjs`](/tmp/opencode/gm-offline-round6/race.mjs), [`server.log`](/tmp/opencode/gm-offline-round6/server.log), [`server-stop.json`](/tmp/opencode/gm-offline-round6/server-stop.json): bounded runner, Foundry log and process cleanup.

The repo's preexisting uncommitted changes were preserved. The sole repository edit from this round is this report.
