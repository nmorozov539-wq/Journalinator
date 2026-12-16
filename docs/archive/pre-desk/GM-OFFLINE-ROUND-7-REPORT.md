# GM independent journal: Round 7 cooperative editing

Status: implemented on `feature/gm-independent-journal`, code commit `a2545fb` (16 December 2026). Direct mode remains experimental and opt-in. The GM relay and private journal paths were not changed.

## Implementation

- A direct shared-note edit now starts with a 500 ms peer intent and query exchange over the existing Foundry module socket. Foundry's sender ID is checked against the packet. Concurrent pending intents use a stable `(user ID, client session ID, token)` order. An established editor wins over a later intent. A late join queries the current editor; reconnecting or disconnected clients are subject to the 15 second lease expiry.
- The winning client holds an opaque session token. Heartbeats run on the editor's existing 5 second interval and renew only ephemeral client memory; no heartbeat is written to the journal database. A save, preview, appearance write or end command requires the matching live token. End releases after its save finishes. Delayed packets for released tokens are ignored.
- The shared card uses the existing localized EN/RU editor-name indicator. A blocked edit shows the editor name when known and retains the local draft. Revision checks, saved claims, local drafts and save reconciliation remain in place for delayed or lost network packets.
- Trash, batch delete, cut/source removal, private transfer controls and history restore are blocked during an active direct edit, including for the editor. Batch deletion and cut source removal preflight before their first source write. Movement and reading remain available; different notes can be edited independently. The last-move-wins policy is unchanged.

## Verification

- Focused automated tests cover one editor per note, independent notes, release and reacquisition, sender spoof rejection, delayed release and active packets, exact token checks, and batch delete preflight. Existing direct editor, claim storage, appearance, trash and write-safety tests were updated for the new session protocol and passed individually. `npm run check` passed.
- A full `npm test` run initially had 206 pass and 2 fail out of 208 files. Both failures were old expectations: counting the new peer messages as forbidden GM relays, and allowing trash during an edit. Those two files passed after updating their expectations. The full suite was not repeated, to stay within the focused test budget.
- One disposable Foundry v14.367 `jn-lab` run used a fresh copy at `/home/Riv/Projects/journalinator-gm-free-round7-data` on port 30041. The first sandboxed launch could not bind the port (`EPERM`); the authorized retry completed, and its server exited with code 0. No live port, core installation or user data was used. The module tree served to the lab matched the checkout before the run.
- Separate Chromium clients joined as Lab Alice and Lab Bob, both ordinary players, with no active GM. One simultaneous begin won and the other was denied. Both clients displayed “Lab Bob is editing” for the winning case. Delete was refused to both players while editing; the other player moved and read the card and edited a different note. Save and release succeeded, then the loser acquired the note. After the holder's browser closed abruptly, the other player acquired its note after expiry, saved, and reloaded. Both saved bodies and the moved position persisted. The run recorded no fatal or page errors.

Evidence: [results](/tmp/opencode/gm-offline-round7/results.json), [lab runner](/tmp/opencode/gm-offline-round7/check.mjs), [served-tree hash](/tmp/opencode/gm-offline-round7/module.json), [server stop](/tmp/opencode/gm-offline-round7/server-stop.json).

## Limits and decision

This is cooperative socket coordination, not a server-side lock. A packet delay longer than the 500 ms acquisition window or a network partition can briefly produce competing local grants. In that case the token check, revision rejection and local draft/save-claim recovery remain the safeguard; strict mutual exclusion cannot be guaranteed without a shared authority. The lab did not exercise a live browser reconnect, a history restore or cut through the actual UI, or delayed/partitioned networking. The existing card indicator was observed in the rendered UI, but the Markdown editor's full click/type/close path was not exercised in the lab. Keep direct mode opt-in pending more field testing.

Preexisting uncommitted changes, including `tools/lab/run-gm-free.mjs` and earlier reports, were preserved. No main-branch change, merge, push, release, Foundry core edit or live-world edit was made.
