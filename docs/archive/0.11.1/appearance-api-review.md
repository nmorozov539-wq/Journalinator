# Journalinator — Review of the `appearance-api` Branch

**Repository:** `/home/Riv/Projects/fvtt-journalinator`  
**Branch:** `appearance-api`  
**Reviewed commit:** `ab144f1` (“Require a registered creation type when saving note presets”)  
**Review date:** 2026-12-01  
**Mode:** read-only review. No repository files were changed. This document is the only output.

**Baseline checks**

```text
npm test     1192 tests passed, 0 failed
npm run check All module scripts passed syntax checks
```

The suite is a jsdom/fake-Foundry regression suite, not a multiplayer or pixel-verification pass. Several high-impact bugs below are not covered by it.

### How to use this document (instructions for the next agent)

This is a **review and implementation brief**, not a ready-made patch set. A competent agent can start from it, but it should not be pointed at it and told “fix everything” without constraints. Use these rules:

1. **Do correctness before cleanup.** C1–C3 and the tests in §7 are the first delivery. Do not start the god-file split before the data-integrity/security bugs are fixed.
2. **Re-verify every line reference before editing.** The document was written against `ab144f1`; line numbers will drift. Search for the symbol/function name, not just the line.
3. **Line ranges in the split tables are approximate and intentionally overlap.** Extract one cohesive cluster per change, not a whole table at once.
4. **Do not delete dormant features.** In particular, **statistics is deferred, not cancelled**: `scripts/stats.mjs`, its CSS, and `tests/stats.test.mjs` must be preserved until the statistics UI is intentionally revived. See §6.1a.
5. **Preserve visual behaviour.** The performance work is cache/diff/batch work. Do not remove live drag rendering, thread previews, texture panning, torn edges, tilt or selection glow.
6. **Separate refactor from behaviour change.** Moving code and changing protocol semantics should not share a commit unless the change is required to make the move safe.
7. **Run the real checks:** `npm test` and `npm run check` after every batch; for anything involving leases, locks, private workspaces or appearance, also exercise a real Foundry v14 multiplayer session. The jsdom suite cannot prove those.
8. **Ask before product decisions.** The review flags possibilities (for example, whether undo should restore pins, or whether private label editing should exist) that need an owner decision; do not silently choose one.

With those constraints, the document is a strong starting point. Without them, an agent is likely to over-delete dormant code or attempt a risky big-bang refactor.

---

## 1. Executive summary

This branch is functionally rich but has accumulated a large amount of **centralized, multi-purpose code**. The three biggest structural problems are:

1. `scripts/app/canvas.mjs` is a **7,607-line, ~300-method god class** that owns rendering, sizing, pin/link/stamp appearance, input routing, viewport, selection, route authoring, popovers, and persistence callbacks.
2. `scripts/socket.mjs` is a **4,214-line god module** whose `handleMessage` switch is roughly 1,600 lines and mixes transport, authority, validation, transactions and domain mutations.
3. `scripts/app/journal-app.mjs` is a **3,818-line ApplicationV2 subclass** that owns the shell, toolbar markup, search, creation, appearance bridging, transfer panels, editor hosting and undo.

The most important *correctness* findings are independent of refactoring:

- **Whole-note leases are not bound to the target note** in body-save, appearance-save and end-edit handlers. A lease for note A can overwrite/lock/release note B.
- **Prototype-key path injection** is possible through label IDs and appearance target IDs (`constructor`, `__proto__`).
- **Private-workspace label actions are wired to methods that do not exist.** Add-label, move-label, edit-label and stamp corner/colour will throw.
- The shared task checkbox sends `sequence: 1` with the tab's persistent `clientSessionId`, so it can be rejected as `sequenceOutOfOrder` after a normal editor autosave.
- Private delete/undo loses pins and pin-links; permanent delete leaves labels. Shared empty-trash leaves pins/pin-links.
- Several hot paths re-render far more than they need to: every remote typing preview triggers a full app render, every canvas update re-parses every card, and every pan/zoom rebuilds the selection bar's appearance DOM.

### Highest-value fixes first

| Priority | Fix | Why |
|---|---|---|
| 1 | Bind every whole-note command to `lease.noteId`, not just a valid lease | Prevents cross-note writes and false lock releases |
| 2 | Validate object keys/IDs and use `Object.hasOwn` in label/appearance paths | Prevents prototype pollution and phantom “found” targets |
| 3 | Implement or disable private label/stamp callbacks | Private label UI is currently broken at runtime |
| 4 | Make `canvas.update()` and `journalinatorEditStateChanged` incremental | Largest CPU/focus win without visual change |
| 5 | Fix shared task-toggle sequence seeding | Silent failed saves after any editor autosave |
| 6 | Add tests for the above | The current suite does not catch any of them |

---

## 2. Critical and high-severity findings

### C1 — A lease is not bound to the note it is used on

**Severity:** critical (data integrity, authorization)  
**Files:**

- `scripts/socket.mjs:3517-3533` (`performBodySave` lease check), write at `:3627-3633`
- `scripts/socket.mjs:3918-3936` (`handleAppearanceSave` lease check), write at `:3940-3944`
- `scripts/socket.mjs:3958-3981` (`handleEndNoteEdit` lease check), release/broadcast at `:3997-4005`

`isLeaseValid(lease)` only checks that the lease token is valid for **its own** note. It does not compare `lease.noteId` with `message.noteId`.

Failure scenario:

1. Player holds a valid lease on note **A**.
2. They send `saveNoteBody` with `noteId: B` and A's lease.
3. `isLeaseValid(A-lease)` succeeds; B's body, revision and `lastSave` are overwritten even when B is leased by another player.
4. The same trick works for `saveNoteAppearance` (layout/skin).
5. `endNoteEdit` releases A but broadcasts `noteEditRevoked` / `noteEditLeaseChanged` for B, clearing B's lock mirror while B's authority lease still exists.

**Fix:** centralize the check:

```js
function leaseOwnsTarget(lease, noteId, senderUserId) {
  return isLeaseValid(lease)
    && senderOwnsLease(lease, senderUserId)
    && lease.noteId === noteId;
}
```

Use it in every whole-note command. In `handleEndNoteEdit`, derive all release/broadcast/hook IDs from `lease.noteId` and reject if it differs from `message.noteId`.

**Tests:** cross-note save body, cross-note appearance save, cross-note end-edit; assert rejection, no mutation of B, and B's lease still present.

---

### C2 — Prototype-key path injection in label and appearance-target paths

**Severity:** high (security / data corruption)  
**Files:**

- `scripts/socket.mjs:1935`, `:1977` — `updateLabel` / `removeLabel` only test `typeof message.labelId === "string"` and truthiness.
- `scripts/appearance/schema.mjs:921-959` — `validateTarget` accepts any non-empty string up to 200 chars for `noteId`, `linkId`, `pinId`, `anchorId`.
- `scripts/socket.mjs:3697-3775` — `appearanceSource` and `persistAppearanceEnvelope` index `system.pins`, `system.pinLinks`, `system.cards` directly.

Failure scenario:

- `updateLabel` with `labelId: "constructor"` resolves `Object.prototype.constructor`, passes the existence check, then writes a dotted path under `system.labels.constructor.*`.
- A `board-pin` target with `pinId: "__proto__"` resolves the prototype object, so the “missing” checks can pass; persistence then assigns through the prototype key.
- Private adapter paths also index `workspace.notes[target.noteId]` directly (`scripts/appearance/adapters/private.mjs:122-192`), so `__proto__` can reach `Object.prototype`.

**Fix:**

- Add one shared `isSafeObjectKey(value)` that rejects `__proto__`, `prototype`, `constructor` and dotted/slashed keys.
- Validate label IDs with the same 16-char document-ID rule used for note IDs, or with `validAnchorId` plus `Object.hasOwn`.
- Validate every target ID with a per-kind pattern, not just length.
- Use `Object.hasOwn(map, key)` before every indexed lookup; prefer `Map` for user-keyed collections.
- Never interpolate an unvalidated key into a Foundry dotted update path.

**Tests:** label IDs `constructor` / `__proto__`; board-pin and pin-link targets with prototype keys; assert rejected and no layout mutation.

---

### C3 — Private-workspace label actions call undefined methods

**Severity:** high (feature-breaking)  
**File:** `scripts/app/private-workspace.mjs:95-101` (wiring), `:630` (only `removeLabel` exists)

The `JournalCanvas` callbacks are wired to:

- `this.addLabel(...)`
- `this.updateLabel(...)`
- `this.editLabel(...)`
- `this.attachStamp(...)`

None of these methods exist on `PrivateWorkspace`. They are also called without optional chaining by the canvas (`canvas.mjs:6681-6686`, `:7422`, `:7427`, `:7550`).

Result in the private workspace:

- Add Label button → `TypeError: this.addLabel is not a function`.
- Dragging a label → `this.updateLabel` throws.
- Double-clicking a label → `this.editLabel` throws.
- Stamp corner/colour controls → `this.updateLabel` throws.
- Legacy stamp attach → `this.attachStamp` throws.

Also `this.onStamp` is stored (`:59`) but never forwarded to the canvas, so it is dead.

**Fix:** extract label/stamp operations into a shared module used by both boards, for example:

```text
scripts/board/labels.mjs
  addLabel(data, input)
  updateLabel(data, labelId, fields)
  removeLabel(data, labelId)
  attachStamp(data, noteId, stamp, color, corner)
```

Shared and private persist through their own transport. If private label editing is intentionally unsupported, wire the callbacks to a safe no-op and disable the controls with a reason instead of throwing.

**Tests:** click Add Label, drag a label, edit a label, change stamp corner/colour, attach a stamp in the private workspace.

---

### C4 — Every remote preview / document hook can trigger a full app render

**Severity:** high (performance, focus/IME correctness)  
**Files:**

- `scripts/app/journal-app.mjs:1924-1947` — `rerender` registers on `createJournalEntryPage`, `updateJournalEntryPage`, `deleteJournalEntryPage`, `updateJournalEntry` and every user hook, plus `journalinatorEditStateChanged`.
- `scripts/app/journal-app.mjs:1947` — `appearance.subscribe({}, rerender)` means every appearance event renders the whole window.
- `scripts/edit-session.mjs:337-345`, `:438-460` — every preview update calls `emitState`, which fires `journalinatorEditStateChanged`.

Failure scenario:

- A player types in a shared note; previews are sent every 150 ms.
- Every other client receives each preview and runs `JournalApp.render()`: `_prepareContext()` re-reads all notes, `_renderHTML()` rebuilds the whole topbar, and `canvas.update()` re-parses/re-renders every card.
- The guard at `:1924` only protects the shared editor. A private editor is still moved by a full render caused by its own workspace write or a remote event.
- Bulk operations (paste N notes, transfer import, pin normalization) emit N document hooks and can queue N full renders.

**Fix:**

1. Split event handling:
   - Preview/lease change → `canvas.updateNote(noteId)` or a lock-badge update only.
   - Note page create/update/delete → filter by container/page type and pass changed IDs to the canvas.
   - Appearance event → update the affected canvas/selection-bar target, not the whole app.
2. Coalesce renders through one microtask or `requestAnimationFrame` one-shot.
3. Apply the private-editor guard: if `#view === "private"` and `#private.editor.isEditing()`, call `#private.refreshCanvas()` and `#syncSelectionControls()`.
4. Ignore journal changes outside this module's shared/private containers.

**Expected result:** typing previews and autosaves stop rebuilding the app shell; the open textarea is never moved.

---

### C5 — `canvas.update()` re-renders every card and thrashes layout

**Severity:** high (performance)  
**Files:**

- `scripts/app/canvas.mjs:967-1070` — `update()` loops every note and calls `#renderCard`.
- `scripts/app/canvas.mjs:1232-1373` — `#renderCard` always calls `createCardView`, which parses Markdown and renders HTML.
- `scripts/app/canvas.mjs:1336` — body `innerHTML` is replaced even when the note did not change.
- `scripts/app/canvas.mjs:1307` — `cardSizes.delete(note._id)` runs on every render.
- `scripts/app/canvas.mjs:1551-1645` — `#applyCardSizing` writes width/min-height, then reads `offsetWidth` / `offsetHeight` inside the same per-card loop.
- `scripts/app/canvas.mjs:1238`, `:1549` — `this.root.clientWidth` is read per card.

Cost on a 100-note board for any document update:

- 100 × Markdown parse + render + sanitize.
- 100 × body DOM replacement, resetting image decode, text selection, checkbox state and focus inside non-edited cards.
- 100 × forced synchronous layout read after style writes → layout thrashing.

**Fix:**

1. Add a per-card render key:
   ```text
   noteId | body | revision | layout | skin | template | appearanceKey |
   readOnly | locked | preview.sequence | editing
   ```
   Store it in `cardViews` or a parallel map. Skip `createCardView` and body replacement when the key is unchanged; still update position, selection classes, lock badge and dim state.
2. Move `#viewForAutoSize` inside the automatic branch (it is currently called even for manual sizing).
3. Split sizing into phases: apply all style changes, then read all boxes. Read viewport width once.
4. Reuse card DOM and body nodes. Only replace `innerHTML` when the rendered HTML actually changed.
5. Add a dev-only timing instrumentation around `update`, `createCardView` and `resolve` on a generated 100-note fixture.

---

### C6 — Selection bar rebuilds appearance DOM on every pan/zoom

**Severity:** high (performance)  
**Files:**

- `scripts/app/canvas.mjs:5332-5345` — `#applyTransform()` calls `#syncSelectionBar()`.
- `scripts/app/canvas.mjs:4285-4313` — `#syncSelectionBar()` calls `selectionBar.update(...)`.
- `scripts/app/selection-bar.mjs:1187-1207` — `update()` computes a signature and then always calls `renderCanonical()` and `renderDisabled()`.
- `scripts/app/selection-bar.mjs:582-592` — `renderCanonical()` calls `resolvedNotes()` per note.
- `scripts/app/selection-bar.mjs:725-742` — `syncOptions()` scans `select.options` inside a loop.

While a note is selected, panning or wheel-zooming resolves canonical appearance for that note and rebuilds material/font/effect DOM every animation frame.

**Fix:**

- Early-return from `selectionBar.update()` when `signature === current.signature` and no popover is open. Position/no-op work only.
- Include an appearance revision/hash in the signature; skin alone is not enough.
- Do not call `#syncSelectionBar()` from pure viewport transforms. Call it on selection, lock, read-only, editing, and appearance changes.
- Hoist definition lists and build `Map` indexes once per render.

This preserves the visual result: selection and hover still update; only redundant rebuilds disappear.

---

### C7 — Appearance LRU does the expensive work before checking the cache

**Severity:** high (performance)  
**File:** `scripts/appearance/api.mjs:152-186`

`resolve()` calls `read(target)`, clones effective input, runs the full `resolveAppearance()` (deep merges, recursive color resolution, `deepFreeze`, `cloneJson`, `stableStringify`), and only then does:

```js
const cached = cache.get(result.key);
if (cached && !snapshot.diagnostics?.length) return cached;
```

The cache therefore saves object identity, not CPU. Every card render resolves every note fully. Combined with C5 this is a major hot path.

**Fix:** cache before resolving.

- Build a cheap lookup key from:
  - canonical target
  - stored envelope revision (`read(target).revision`)
  - draft patch hash
  - context signature (theme, layout, seed, viewport, shared snapshots)
  - registry/palette/asset revisions
- Return the deep-frozen cached result immediately on hit.
- Invalidate on the existing appearance event hub (`settings`, `definition`, `palette`, `asset`).
- Keep the existing `result.key` as a secondary structural key for correctness checks.

Also avoid `deepFreeze(cloneJson(...))` on every cache miss where the input is already frozen and owned by the resolver.

---

### C8 — Background is rebuilt and repainted on every pan/zoom frame

**Severity:** medium-high (performance)  
**Files:**

- `scripts/app/canvas.mjs:5338-5343` — `#applyTransform()` writes board CSS vars and calls `#paintBackground()`.
- `scripts/app/canvas.mjs:556-569` — `#paintBackground()` calls `appearance.renderers.renderBackground(...)` every time.
- `scripts/appearance/render/background.mjs:155-230` — `backgroundGeometry()` deep-freezes/clones the whole geometry, and `renderBackground()` clones/freezes again.
- `scripts/app/background-painter.mjs` — the painter already updates DOM nodes in place, so the visual layer is capable of cheap updates.

**Fix:** split background into static geometry + viewport offsets:

- Recompute material texture/picture/frame geometry only on resize, appearance change or asset load.
- On pan/zoom, update only:
  - texture/picture offsets,
  - zoom-dependent sizes,
  - frame boxes if the viewport size changed.
- Avoid deep clone/freeze per frame; return a mutable paint description or a stable cached one.
- Keep the current painter output for identical style inputs.

This preserves the visual pan/zoom behaviour exactly while removing full-viewport background/mask repaints.

---

### C9 — Private delete/undo loses pins; permanent delete leaves orphans

**Severity:** high (data consistency)  
**Files:**

- `scripts/app/private-workspace.mjs:904-928` — delete stores only `{ note, card }` in trash.
- `scripts/store/private-store.mjs:425-465` — normalization drops pins whose `noteId` has no card, and drops unresolved pin-links.
- `scripts/app/private-workspace.mjs:977-1005` — undo/restore puts back only note + card.
- `scripts/app/private-workspace.mjs:1007-1017` — `emptyTrash()` clears trash/history but not attached labels.
- `scripts/socket.mjs:3257-3272` — shared `emptyTrash` removes pages and labels but not pins/pin-links that reference the deleted notes.

Result:

- Private delete → undo loses every pin and pin-link attached to the note.
- Private permanent delete leaves labels referencing a missing note.
- Shared permanent delete leaves board pins with `noteId` pointing at a deleted page; these consume the 2,000-pin cap and can resurrect on transfer/ID reuse.

**Fix:**

- When deleting a note, decide explicitly whether pins are part of the trash payload. If undo should restore them, store `{ pins, pinLinks, labels }` in the trash entry.
- On permanent delete, garbage-collect:
  - board pins with `noteId` in the deleted set,
  - pin-links referencing those pins or anchors,
  - attached stamp labels.
- Do it in the same transaction/layout update as the page deletion.
- Add delete → undo → restore tests that assert pins and labels survive.

---

### C10 — Shared task toggle can be rejected after any editor autosave

**Severity:** high (silent data loss)  
**Files:**

- `scripts/app/journal-app.mjs:1648-1657` — sends `sequence: 1`.
- `scripts/socket.mjs:3591-3594` — rejects when `sequence < last.sequence` for the same `clientSessionId`.
- `scripts/edit-session.mjs` seeds sequence from the last save; a normal editor session can advance it past 1.

Failure: open a note, type (autosave sequences 1..N), close, then click a task checkbox. The toggle sends sequence 1, the GM rejects `sequenceOutOfOrder`, and `#toggleTask` only renders on `noteSaveAck`, so the user sees nothing.

**Fix:** seed and increment:

```js
sequence: Number.isInteger(grant?.lastSave?.sequence)
  ? grant.lastSave.sequence + 1
  : 1
```

Apply the same rule to every short-lease body write. Consider making the server reject a reused sequence with a different body (`<=` after replay matching) so the monotonic contract is real, not just `>=`.

---

### C11 — Private clipboard is gated by the shared clipboard

**Severity:** high (feature-breaking)  
**Files:**

- `scripts/app/journal-app.mjs:2044-2048` — Ctrl/Cmd+V checks `this.#clipboard.length` before calling `#pasteClipboard()`.
- `scripts/app/journal-app.mjs:1868-1873` — private paste reads `this.#private.clipboard`.
- `scripts/app/private-workspace.mjs:1105-1146` — private copy/paste drops `template` metadata.

Failure:

- Shared clipboard empty, private clipboard populated → Ctrl+V returns early and native paste is suppressed: nothing happens.
- Shared clipboard populated, private clipboard empty → key is consumed, paste does nothing.
- Private pasted notes lose title/image/annotation template slots.

**Fix:**

- Select the active clipboard by `#view` in the key handler.
- Prefer one clipboard model with a scope field.
- Include `template: normalizeTemplateMeta(note.template)` in private copies and forward it to `makeNote`.

---

### C12 — `moveCardAnchor` rewrites locked notes

**Severity:** high (lock invariant)  
**Files:** `scripts/socket.mjs:2299-2340`

The handler checks only the anchor-owning note, then rewrites `system.links` on every page that references the moved anchor. A target note can be actively leased by another user and still have its link array rewritten.

**Fix:**

```js
if (!unlockedOrReject([page.id, ...pageUpdates.keys()], senderUserId)) return;
```

More generally, every multi-document mutation should collect the complete write set before the first write. This also applies to `setNoteAttachment` (`:1787-1797`), `deletePins` (`:2257-2260`), `boardPinAction` delete/conversion paths, and `moveCardAnchor` rollback. Where Foundry supports it, use one batch update; otherwise snapshot and restore on failure.

---

### C13 — Private editor coordinator is not registered, so appearance/stamp/history writes fail while editing

**Severity:** high (feature-breaking while editing)  
**Files:**

- `scripts/app/private-editor.mjs:98-111` — creates a `PrivateEditCoordinator` but never calls `registerPrivateCoordinator`.
- `scripts/app/private-workspace.mjs:545-580` — every short-lease write creates a **new** coordinator and acquires a fresh localStorage lock.
- `scripts/private/private-session.mjs:37-48` — `findPrivateCoordinator` is the seam the appearance adapter uses.
- `scripts/appearance/runtime.mjs:454` — private appearance adapter resolves the coordinator through that seam.

Result while a private note is open in the editor:

- The editor owns the localStorage lock under session X.
- A selection-bar appearance/stamp/history action creates coordinator Y, fails `acquire()` because X holds the lock, and reports “locked”.
- The appearance adapter cannot find the editor coordinator because it was never registered.

**Fix:**

- Register the editor coordinator on open and unregister/dispose it on close.
- In `#withLease`, reuse `findPrivateCoordinator(workspaceId, noteId)` when present instead of minting a new one.
- Dispose coordinators in every `finally`; `release()` does not remove storage/BroadcastChannel listeners (only `dispose()` does), and nothing currently calls `dispose()`, so each short lease leaks listeners.

---

### C14 — Markdown links are unreadable on every paper

**Severity:** high (visual/accessibility)  
**Files:**

- `styles/journal.css:1732` — `.jn-note-body a { color: var(--jn-acc); }`
- `styles/appearance-panel.css:908-911` — canonical ink rules deliberately exclude links.
- `styles/stylized.css:437-444` — the parchment-safe link colour exists only for the removed `.jn-card-block-body` DOM.
- `tests/paper-contrast.test.mjs:59-67` — asserts the dead selector, so the test provides false assurance.

Calculated contrast for `#a393f2` on the paper tokens: **1.53:1–2.12:1**. The intended dark purple `#5c437f` gives **4.77:1–6.62:1**.

**Fix:** apply the dark-purple link colour to `.jn-note-body a` inside the canonical paper scope, keep hover state, and update the contrast test to read the live selector. This is a small, high-value accessibility fix.

---

## 3. Additional correctness and robustness findings

### P1 — Shared appearance adapter lacks read/plan permission filtering

`scripts/appearance/adapters/shared.mjs:115-122` reads note/layout appearance without `testUserPermission`/`canUserModify`; `:134-161` plans link/pin writes without an ownership check. The facade contract says reads are permission-filtered. A player can read appearance data for a document that is only locally visible, and get an `ok` plan for a link/pin they cannot edit.

**Fix:** gate `read` and `plan` on page/entry permission; return `forbidden` diagnostics. Add restricted-ownership tests.

### P1 — Missing shared appearance targets resolve as defaults

`scripts/appearance/adapters/shared.mjs:51-84` returns `raw: null` when a note/link/pin is missing, and `read` then merges legacy projections and reports success. A caller gets a plausible note appearance for a deleted or nonexistent target, and `plan` can report `noop:false` for a target the GM later rejects.

**Fix:** separate `not-found` from `absent envelope`; emit `missing-target`; fail `plan` early.

### P1 — Stored appearance values are not schema-validated on read

`scripts/appearance/storage.mjs:67-95` only calls `readEnvelope` (version/revision), then feeds `values` into resolvers. Corrupt values such as `frame: null`, `roles: null`, or `tilt: null` can throw in `resolve/background.mjs`, `resolve/interface.mjs`, or `resolve/note.mjs`. Unknown-version envelopes are also applied instead of ignored.

**Fix:** validate the selected category with `validateCategoryValues` / `validateEnvelopeForWrite`; return an empty input plus a diagnostic on failure; ignore unknown versions. Wrap `resolveAppearance` so one bad document cannot break a caller.

### P1 — Runtime refreshes scene on unrelated setting changes and registers `updateUser` twice

`scripts/appearance/runtime.mjs:787-797` calls `refreshSources()` for every `updateSetting`, regardless of namespace. `:784` and `:806` both register `updateUser` hooks. Scene refreshes reload images and can republish palettes; snapshot writes can feed back through `updateSetting`.

**Fix:** filter by this module's setting keys; remove the duplicate hook; debounce/coalesce refreshes. On `dispose()`, delete/restore `game.journalinator.appearance` (`:825-834` vs `:872-875`).

### P1 — Private note-link assets are never preloaded

`scripts/appearance/runtime.mjs:626-685` enumerates private notes, cards, anchors, pins and pin-links but never `workspace.notes[noteId].links` (private note-link storage). Private note links always cold-load assets on first paint. Add the link loop mirroring the shared branch.

### P1 — Asset maps grow without bound

`scripts/appearance/assets.mjs:59-62` keeps `statuses`/`revisions` forever; `fail()` (`:177-189`) leaves failed entries permanently. Long sessions with changing scene textures leak memory. Prune revisions with an LRU, cap failed entries, clear on dispose.

### P1 — Failed texture/frame assets are still painted

`scripts/appearance/render/background.mjs:23` treats only `loading`/`unknown` as pending, so a `failed` texture is `enabled:true` and gets a paint command. Frame image edges/corners do not check asset status at all. Match `render/note.mjs:paintLayers` and disable failed assets with a `missing-asset` diagnostic.

### P1 — Renderer sanitizer fails open

`scripts/appearance/render/note.mjs:199-202` returns `identity` when `foundry.utils.cleanHTML` is unavailable. Custom renderer output and raw Markdown HTML are then inserted unsanitized. Fail closed or require a real sanitizer; a test should assert the fallback does not silently pass HTML through.

### P1 — Measurement bugs

- `scripts/appearance/render/measurement.mjs:71` checks `appearance?.effectLayout === "profile"`; no resolver sets `effectLayout`. Use `effectiveLayout`.
- `:102-106` falls back to `sizing.widths[0]` when every configured width exceeds `availableWidth`, so the card still overflows. Clamp to `availableWidth` or add a smaller fallback width.
- `measurementCacheKey` omits template/layout/title and renderer `sizing`; two profile/blank notes with the same body can collide.

### P1 — `renderNote` parses the body up to three times

`scripts/appearance/render/note.mjs:323` parses; `builtinRender` reparses for auto/plain (`:254-279`); each fallback parses again (`:298`). `measureNote` then measures one line at a time (`measurement.mjs:25-49`) without a body-size cap. Parse once and reuse the AST; cap input size/lines; cache text widths.

### P1 — Source editor parses on every keystroke, and canvas parses again

`scripts/app/editor.mjs:686-695` calls `parseDocument` on every input. Then the canvas `#viewForAutoSize` (`canvas.mjs:1421-1447`) builds a second full card view (another parse/render) to measure. On a long note, typing triggers two parses plus DOM/layout work per keystroke.

**Fix:** share the editor's parsed result with the sizing path; debounce structural re-parse/mirror styling for rapid typing while keeping the textarea value immediate; only re-measure when the line structure changes.

### P1 — Private workspace CAS uses a potentially stale snapshot

`scripts/app/private-workspace.mjs:278-291` reads `expectedRev` from the page but passes `this.workspace`, which can be older than the page rev (another tab, or a hook that has not refreshed the app yet). `privateStore.save` accepts the stale payload against the new rev, silently clobbering the concurrent write.

**Fix:** inside `persistWorkspace`, do one `privateStore.read(page)` + `inspectWorkspace(page)` and derive both data and `expectedRev` from the same snapshot; keep `workspaceRev` next to `workspace` and reject on mismatch.

### P1 — Private pin/anchor reference scans ignore pin-links

`scripts/app/private-workspace.mjs:1189-1221` scans only `note.links`. `removeCardAnchor` and `setMainPinEnabled` therefore allow removing an anchor or main pin that is still referenced by `layout.pinLinks` or `link.sourcePinRef/targetPinRef`. The next workspace normalization silently drops the dangling link.

**Fix:** include pin-links and pin refs in the reference scan, mirroring `pinRefNoteIds` in `socket.mjs`.

### P1 — Private `boardPinAction` trusts IDs and skips pin policy

`scripts/app/private-workspace.mjs:1389-1391` uses `layout.pinLinks[action.linkId]` without `validAnchorId`, unlike the shared handler. `boardPinAction`, `addCardAnchor` and `moveCardAnchor` do not check `#pinsEnabled()`, and `add` has no 2,000-pin cap. Add the same validation/caps as the shared path.

### P1 — Private `deletePins` lock check uses the shared lease mirror

`scripts/app/private-workspace.mjs:1318-1319` calls `canvas.isNoteLocked`, which reads the shared lease mirror (`canvas.mjs:1216-1230`), not the private localStorage coordinator. Private notes are therefore never reported locked. It also checks only pin owners while rewriting links in every note.

**Fix:** consult the private coordinator (`state()/isHeldBy`) and include every link owner in the check.

### P1 — Multi-document shared mutations lack rollback

`setNoteAttachment` (`socket.mjs:1787-1797`) writes pages sequentially with no rollback. `deletePins`, `boardPinAction` delete/conversion and `moveCardAnchor` update layout first and pages second; a later failure leaves dangling references. Use `updateDocuments` batches where possible; otherwise capture and restore pre-state in `catch`, as `setMainPinEnabled` already does.

### P1 — `objectRestoreChanges` is not generic

`socket.mjs:230-237` only emits deletion markers for keys accepted by `validAnchorId`. Used by `attachmentRestoreChanges`, an unknown attachment key added after the snapshot is never removed, so “exact restore” is false. Pass a key predicate or delete every own key absent from the target.

### P1 — Pin undo is not requester-scoped and can partially apply

`socket.mjs:2550-2604` lets any user spend another user's undo ID and does not restore pre-state if the loop fails halfway. Store `requesterId` and capture/restore on failure, like route undo (`:2812`).

### P1 — `normalizePins` rejects whenever any note is leased

`socket.mjs:2270-2272` requires every live note unlocked, even though `pruneSharedAnchors` already skips individually locked notes. Any open editor disables normalization for everyone. Drop the all-notes gate and rely on per-note cleanup checks.

### P1 — Card coordinates are unbounded in `moveCard`/`moveCards`

`socket.mjs:1802-1846` accepts any finite `x/y`, unlike `cleanGeometry`'s `clampCoordinate`. Values near `1e308` overflow `origin.x + dx` to `Infinity`, producing non-finite `autoSizeOrigin`. Run both paths through `cleanGeometry` and verify the resulting origin is finite.

### P1 — `updateLink` parses unbounded client route anchors

`socket.mjs:3044-3048` copies `message.fields.routeAnchors` into the lock set before any cap/shape validation, although `sanitizeLinkFields` does not accept route anchors. A huge array causes extra work and can make a cosmetic edit fail because an unrelated note is leased. Ignore client route anchors in `updateLink`, or sanitize/cap first.

### P1 — Private undo discards the entry on failure

`private-workspace.mjs:977-990` pops the history entry before awaiting `#save`; on conflict/failure the entry is lost. Rapid double Ctrl+Z also starts concurrent saves. Push the entry back on failure and serialize undo behind a write queue.

### P1 — Private `setPage` mutates state before a read that can throw

`private-workspace.mjs:137-148` assigns `this.page` and then calls `privateStore.read(page)`, which can throw `JN.Private.IncompatibleFormat`. The caller catches, leaving `page` and `workspace` mismatched. Read into locals first, then assign both atomically.

### P1 — Async teardown is not awaited

`journal-app.mjs:3399-3401` calls `#private.editor.close()` without awaiting; `private-workspace.mjs:1159-1164` calls `void this.editor.destroy()` then removes DOM; `_onClose` does not await editor deactivation or workspace destruction. A failed close can leave a private localStorage lock/heartbeat alive. Make teardown async and await it.

### P1 — Transfer/inbox popovers are lost on re-render and leak listeners

`journal-app.mjs:2983-2987` recreates hidden panels on every render; a render does not restore an open panel. `#showTransferPanel` (`:2363-2389`) installs document `pointerdown`/`keydown` listeners, but `_replaceHTML` does not run `#transferDismiss`. Close/cleanup panels in `_replaceHTML`, or preserve them across renders.

### P2 — Appearance presets omit `expectedRevisions` but adapters coerce `null` to `0`

`appearance/presets.mjs:630-643` passes `expectedRevision:null` (“no expectation”), while shared/private adapters use `?? 0`. A second preset apply to the same target can be rejected as `staleRevision`. Preserve `null` as “unconditional” through plan/apply or resolve the current revision at apply time.

### P2 — Presets applied to a viewer while following the GM are invisible

`appearance/presets.mjs:232-247` sets `backgroundMode:"personal"` but leaves `followGM:true`, and `resolve.mjs:108-111` ignores personal values while following. Emit `followGM:false` for viewer background/interface preset fragments, or reject the destination.

### P2 — Auto-renderer dependencies are missing from the resolve cache key

`appearance/resolve/note.mjs:117-129` validates `autoRenderers` but never collects them as definition dependencies. Registering a previously missing auto renderer later keeps the same cache key and returns stale `missing-definition` diagnostics. Collect each auto-renderer ID as a dependency.

### P2 — Private note resolution uses the shared note's legacy layout

`appearance/runtime.mjs:597-600` reads `legacySelectedLayout` from the shared note page even for `board:"private"` targets. A private note can render with a shared note's layout, or `plain` if absent. Branch on `target.board` and read the private workspace note.

### P2 — Disabled pictures/images/frames still resolve and preload assets

`appearance/resolve/background.mjs:77-80`, `:98-109`, and `resolve/note.mjs:56-59` resolve assets even when the owning feature is disabled. This triggers loads, failed-asset diagnostics and preload work for unused images. Check `enabled` before resolving.

### P2 — Asset path traversal check is decode-once

`appearance/schema.mjs:163-170` decodes once, checks for traversal, then passes the original `src`. `%252e%252e/...` decodes to `%2e%2e/...` and can be decoded again downstream. Decode until stable, reject encoded separators/dot segments and `%25`.

### P2 — `selection-bar` write queue is unbounded and recursive

`selection-bar.mjs:456-494` drains recursively for synchronous callbacks; bursts of slider input create deep recursion and many queued full-batch writes. Make the pump iterative, coalesce identical field jobs, cap queue length, and surface failures.

### P2 — Range/colour controls write on every `input` event

`selection-bar.mjs:1009-1014`, `:1039-1046`, `:1059-1062`, `:1078-1081` call `updateNote()` on every `input`. A colour picker/slider drag produces dozens of document writes/leases per second. Preview locally during `input`, commit on `change`, or use a 100–150 ms trailing debounce (the canvas wheel path already does this).

### P2 — `applyNoteAppearanceMany` always returns true

`private-workspace.mjs:640-645` ignores per-note results and returns `true`. It also triggers N workspace reloads and N `onChange()` renders. Aggregate results and reload/notify once.

### P2 — Private copy/paste drops template metadata

`private-workspace.mjs:1105-1146` copies body/layout/skin/creationTypeId/appearance but not `template`; `pasteNotes` never passes it. Pasted private notes lose title/image/annotation slots and template skin behaviour.

### P2 — Private trash dialog duplicates the shared row model with different output

`private-workspace.mjs:1019-1102` reimplements `trashRowModel` (`journal-app.mjs:309-333`) and always prints “Deleted by you at”, even for another author's deletion. Share one row-model builder.

### P2 — Renderer measurement width can exceed available width

`appearance/render/measurement.mjs:102-106`: if `availableWidth` is smaller than every configured width, `fitting` is empty and `steps` falls back to the first (too-wide) width. Clamp or add a fallback width.

### P2 — `#paintThread` drops canonical slack during spring animation

`canvas.mjs:4040-4042` calls `pinnedThreadPath(..., thread.motion)` without `thread.slack`, while draw/rebuild paths pass slack. Canonical-hang threads snap to the default sag during animation and snap back when it ends. Pass `thread.slack`.

### P2 — `#paintThread` assumes `linksById` still contains the thread

`canvas.mjs:4057-4059` does `this.linksById.get(id).mx = ...` unguarded. A remote delete/update during animation can leave a moving thread with no link entry, throwing inside the rAF loop every frame. Guard the lookup and remove missing IDs from `movingThreads`.

### P2 — `canvas.update()` does not prune selection

`canvas.mjs:1007-1047` prunes labels/cards but never `selectedNoteIds`/`selectedNoteId`. After a remote deletion, a stale ID survives; the bar hides because `notesById` misses it, but `getSelectedNoteIds()` and Enter-to-edit can still target a deleted note. Remove missing IDs and null the primary.

### P2 — Canonical stamp is repainted on every auto-size pass

`canvas.mjs:1658` calls `#paintCanonicalStamp(note, el)` without the `legacyStamp` flag used by `#renderCard` (`:1364`). If a projected legacy stamp exists but the resolved appearance does not carry `legacyLabelId`, a second canonical stamp can be painted. Persist the legacy flag on the card view/element and pass it in every paint path.

### P2 — Pin popover rebuilds and resets scroll/focus on every write

`canvas.mjs:2172`, `:2425-2428`, `:2461-2473` rebuild `innerHTML` after each style/colour change, resetting `.jn-pin-menu-scroll` and dropping keyboard focus. Update the affected rows/swatches in place, or capture/restore scroll and focus key.

### P2 — Card/pin/label/stamp DOM is recreated on every update

`canvas.mjs:2618-2725` removes and recreates every attached pin and board pin on each render; `:1358-1361`/`:3272-3292` recreate stamps; `:3295-3313` updates labels. Reuse keyed nodes and update only changed attributes/styles. This removes hover/focus churn and image decode work.

### P2 — `#linkSignature` is expensive per draw

`canvas.mjs:3801-3834` recomputes `resolveLinkCosmetics()` for every link (already computed in `#drawLinks`) and `JSON.stringify`s canonical appearances. On every drag frame this allocates for every link. Use stored structural fields plus an appearance revision; skip signature computation on geometry-only updates.

### P2 — Route hit testing reparses SVG paths on every pointermove

`canvas.mjs:100-156`, `:3674-3680` parse and sample every quadratic/cubic segment for every thread on every pointermove. Cache a flattened polyline/bounding capsule per thread when geometry is drawn, throttle to one rAF, and use a spatial bucket.

### P2 — Image load inside the canvas invalidates all auto sizes

`canvas.mjs:1388-1397` treats any `<img>` load/error in the canvas (including stamps and paper textures) as a global auto-size invalidation. Scope invalidation to the owning card and coalesce.

---

## 4. God-file decomposition

The goal is not “fewer lines” but **one reason to change per module**. Keep `JournalCanvas` and `JournalApp` as public façades so tests and the rest of the app keep working during extraction.

### 4.1 `scripts/app/canvas.mjs` — 7,607 lines

Current shape: one class, ~300 methods, many private helpers, and several appearance adapters mixed together. The class is the board, the renderer, the input system, the popover host and the persistence callback collector.

Suggested split (approximate ranges; extract incrementally behind the façade):

| New module | Current lines (approx.) | Responsibility |
|---|---|---|
| `canvas/index.mjs` | `185-403`, `967-1209`, `7546-7607` | `JournalCanvas` façade: lifecycle, `update`, `refreshGeometry`, dispose, public selection/card API |
| `canvas/dom.mjs` | `302-403` | Root/world/SVG/overlay skeleton, style injection |
| `canvas/viewport.mjs` | `5270-5407`, `5692-5729` | View state, transform, zoom, fit, centering, edge pan, world conversion |
| `canvas/background.mjs` | `531-575` | Background viewport + painter lifecycle |
| `canvas/cards.mjs` | `1232-1412`, `3295-3364` | Card creation/render, labels, card boxes |
| `canvas/sizing.mjs` | `1414-1678` | Dirty set, auto/manual sizing, measurement, auto origin |
| `canvas/links.mjs` | `3366-3491`, `3801-4060` | Link structure, draw, signature, in-place geometry, mask, spring animation |
| `canvas/routes.mjs` | `3493-3612`, `3621-3799`, `4096-4146` | Route resolve/preview, drop target, chooser |
| `canvas/pins.mjs` | `1680-1811`, `2618-3197`, `5731-5997` | Pin projection, selection, group drag, pin-links, pin tool |
| `canvas/pin-popover.mjs` | `1813-2616` | Pin appearance/default popover, presets, writes |
| `canvas/link-inspector.mjs` | `4244-5267` | Floating toolbar shell, link/pen inspector, presets |
| `canvas/link-tool.mjs` | `5409-5492`, `5597-5666`, `5999-6273` | Draw preview, wheel style, link placement/hit testing |
| `canvas/selection.mjs` | `4236-4242`, `5494-5588` | Note/label/pin/link selection, box selection, highlight sync |
| `canvas/stamps.mjs` | `3272-3293`, `6275-6543` | Stamp projection, canonical slot/picker |
| `canvas/context-menu.mjs` | `5590-5593`, `6551-6707` | Context menu open/close/actions |
| `canvas/input.mjs` | `5793-5812`, `6036-6137`, `6709-7544` | `InputController` + drag strategies (pan, card, resize, label, link, pin, selection) and hit testing |
| `canvas/appearance-bridge.mjs` | `577-966` | Note/link/pin/stamp resolution and canonical mount helpers |

**Extraction order:**

1. `viewport`, `background`, `cards`, `sizing` (few cross-dependencies).
2. `links`, `routes` (use the same box map; pass a `geometry` snapshot).
3. `pins`, `pin-popover` (largest cluster; extract only after a characterization test suite exists).
4. `link-inspector`, `link-tool`, `selection`, `stamps`, `context-menu`.
5. `input` last: it is the integration point, and moving it is mostly mechanical once the controllers exist.

**Guardrails:**

- Keep the captured local `drag` closure in `input.mjs`; do not turn every gesture into a new object per pointermove.
- Pass one `boxes` map / geometry snapshot per frame instead of rebuilding it in `#drawLinks`, `#drawPinLinks`, `#syncPinPositions`, `#pinPoint`.
- Keep DOM structure and class names identical during the split; this is not the time to redesign visuals.

### 4.2 `scripts/socket.mjs` — 4,214 lines

`handleMessage` (`1692-3286`) is a ~1,600-line switch. Split by protocol domain, with a thin router:

| New module | Current lines (approx.) | Responsibility |
|---|---|---|
| `socket/transport.mjs` | `104-210`, `909-963`, `4096-4214` | Queue, notify, ack, `requestEditReply`, `requestWrite` |
| `socket/router.mjs` | `1692-1783`, `4080-4096` | Message dispatch and read-only/private gates |
| `socket/notes.mjs` | `1054-1285`, `3325-3392` | Create body/template validation, page naming |
| `socket/transfers.mjs` | `1285-1692` | Private/shared transfer, accept/decline, publish |
| `socket/trash.mjs` | `3098-3279` | Delete, restore, empty trash, permanent cleanup |
| `socket/labels.mjs` | `1883-1985` | Label/stamp CRUD |
| `socket/pins.mjs` | `1986-2361`, `2186-2274` | Board pin actions, anchor add/move/remove, pin delete |
| `socket/pins-main.mjs` | `2362-2607` | Main-pin enable/disable + undo |
| `socket/routes.mjs` | `2608-2928` | Route insert/split/detach/undo |
| `socket/links.mjs` | `2929-3097` | Create/update/delete note links |
| `socket/edit-session.mjs` | `3284-3661`, `3958-4096` | Begin/heartbeat/preview/body save/end/force/state |
| `socket/appearance.mjs` | `3664-3956` | Appearance target/source/persist/apply/save |
| `socket/undo.mjs` | `589-628`, `2550-2607`, `2812-2849` | Pin/route undo registries and validation |

Extract pure model helpers first:

```text
scripts/board/geometry.mjs       cardBox, cardSize, clampSizing, movedAutoSizeOrigin, findFreeSpot
scripts/board/link-endpoints.mjs planAnchorEndpoint, applyAnchorEndpoint, sanitizeLinkFields
scripts/board/label-ops.mjs      add/update/remove label, attached stamp helpers
scripts/board/pin-ops.mjs        validate refs, plan pin add/move/convert/delete, prune pin-links
scripts/board/normalize.mjs      promote/merge/canonicalize/prune anchors and links
```

These let `socket.mjs` and `private-workspace.mjs` share one mutation model instead of drifting.

### 4.3 `scripts/app/journal-app.mjs` — 3,818 lines

Suggested split:

| New module | Responsibility |
|---|---|
| `journal-app.mjs` (~450 lines) | ApplicationV2 subclass only: options, lifecycle, context/render composition, view switching |
| `shell/topbar.mjs` | `toolbarButton`, `tooltipAttrs`, pen menu, shared/private toolbars, view switch, selection-mode markup |
| `shell/search-switcher.mjs` | Query/author/layout filters, switcher list/render/keyboard, filter indicator |
| `shell/creation.mjs` | Creation selection, presets, create-from-template/entry/query, edit plan |
| `appearance/bridge.mjs` | All `#*Target`/`#resolve*`/`#apply*`/`#update*` appearance methods and callback maps |
| `shared/editor-host.mjs` | `#beginEditing`, editor chrome, close, add-image, choose-background, resize/auto-size, short lease |
| `shell/transfers.mjs` | Incoming/pending transfers, send/inbox panels, drop warnings |
| `shell/undo-keys.mjs` | Undo stack, delete acks, global keydown, delete confirmations |
| `shell/trash-dialog.mjs` | `trashRowModel` + trash dialog |

The constructor callback object is ~200 lines and duplicates private-workspace wiring. Extract shared callback factories where the semantics match; keep the shared/private transport difference explicit.

### 4.4 `scripts/app/private-workspace.mjs` — 1,624 lines

Split into:

| New module | Responsibility |
|---|---|
| `private-workspace.mjs` (~250 lines) | State, page/workspace lifecycle, selection, editor mounting |
| `private-workspace/persistence.mjs` | `persistWorkspace`, `#save`, revision/CAS handling |
| `private-workspace/notes.mjs` | Create/update/delete/trash/undo/restore, task toggle, image insert, clipboard |
| `private-workspace/layout.mjs` | Move/resize/auto-size, labels, stamps |
| `private-workspace/links.mjs` | Link endpoints, create/update/delete, anchor references |
| `private-workspace/pins.mjs` | Pin actions, anchor add/move/remove, main-pin policy |
| `private-workspace/appearance.mjs` | Lease/coordinator reuse, note/stamp appearance |
| `private-workspace/history.mjs` | History session and dialog adapters |

Then replace private-specific duplicate planners with the shared `scripts/board/*` modules. That is where the real bugs are: private label methods missing, `convertedAppearance` out of scope, weak pin validation, stale CAS.

### 4.5 Appearance panels — 1,718 + 1,365 lines

`scripts/app/appearance-panel.mjs` and `scripts/app/canvas-appearance-panel.mjs` duplicate:

- `clone`, `normalizeHex`, `literal`, colour parsing
- `loadState`, `buildBuiltins`, `personalPresets`, `personalPreset`
- `selectPreset`, `matchPresetId`, `sameBackground`, `labelForPreset`
- `queueSave`/`runSave`/`persistSnapshot`/`failWrite`/`retryWrite`/`waitForIdle`
- focus capture/restore, deferred focus
- `render`, utility/notice/error markup

**Fix:** create:

```text
scripts/app/appearance-panel/shared.mjs     color, preset selection, save queue, retry, focus
scripts/app/appearance-panel/interface.mjs  current interface tab
scripts/app/appearance-panel/canvas.mjs     current canvas tab
scripts/app/appearance-panel/index.mjs      shell + tab routing
```

This removes several hundred duplicated lines and makes a fix to the save/retry state machine apply to both tabs.

### 4.6 Other large modules

| File | Lines | Split proposal |
|---|---:|---|
| `scripts/appearance/schema.mjs` | 1,288 | `schema/targets.mjs`, `schema/values.mjs`, `schema/envelopes.mjs`, `schema/patches.mjs`, `schema/definitions.mjs`, `schema/colors.mjs` |
| `scripts/store/private-store.mjs` | 1,334 | `private-store/normalize.mjs`, `private-store/transfers.mjs`, `private-store/workspace.mjs`, `private-store/notes.mjs`, `private-store/history.mjs` |
| `scripts/private/private-session.mjs` | 1,135 | `private-lock.mjs`, `private-transport.mjs`, `private-history-adapter.mjs` |
| `scripts/editor/session.mjs` | 1,336 | `editor/autosave.mjs`, `editor/heartbeat.mjs`, `editor/drafts.mjs`, `editor/reconcile.mjs` |
| `scripts/app/editor.mjs` | 1,276 | `editor/lifecycle.mjs`, `editor/dom.mjs`, `editor/status.mjs`, `editor/recovery.mjs` |
| `scripts/app/selection-bar.mjs` | 1,266 | `selection-bar/dom.mjs`, `selection-bar/model.mjs`, `selection-bar/render.mjs`, `selection-bar/popover.mjs`, `selection-bar/write-queue.mjs`, `selection-bar/index.mjs` |
| `scripts/appearance/runtime.mjs` | 891 | `runtime/hooks.mjs`, `runtime/targets.mjs`, `runtime/preload.mjs`, `runtime/bridge.mjs` |

### 4.7 CSS split

`styles/journal.css` is 3,786 lines and contains removed features. `styles/stylized.css` is 1,486 and overrides large parts of it. The current `module.json` order is meaningful:

```text
journal.css -> fonts.css -> stylized.css -> appearance-panel.css
```

`stylized.css` must stay after `journal.css`; `appearance-panel.css` must stay last because it remaps `--jn-*` tokens.

Recommended order after cleanup:

```text
fonts.css
core.css          (tokens, topbar, search, transfer/trash shell)
menus.css         (split tools, pen/pin menus, creation menu)
private.css       (private gate/workspace/admin)
canvas.css        (canvas/world/layers/stamps/labels/selection/link base)
cards.css         (paper typography, lock, resize)
editor.css        (in-place source editor; remove old chrome)
dialogs.css       (history, recovery, image)
controls.css      (note-control column, popovers)
patches.css       (patch notes)
stylized.css      (board, paper materials, threads, pins, toolbar, stamps)
appearance.css    (tokens + panel + canonical overrides)
```

Optional finer `stylized` split, in this order:

```text
stylized-board.css -> stylized-cards.css -> stylized-threads.css ->
stylized-pins.css -> stylized-toolbar.css -> stylized-paper.css
```

Update `module.json` and any tests that hardcode filenames. Add a test helper that concatenates `module.json`'s `styles` array before asserting CSS.

---

## 5. Performance backlog (visual-quality preserving)

Ordered by expected impact per unit of risk:

1. **Stop full app renders for previews and unrelated hooks** (C4). Target: type in a note and observe zero full-shell renders on other clients.
2. **Per-card render diff in `canvas.update()`** (C5). Target: updating one note re-renders one card, not N.
3. **Selection-bar signature gate** (C6). Target: pan/zoom does not touch material/font/effect DOM.
4. **Appearance resolve cache before work** (C7). Target: repeated resolve for the same target/revision returns immediately.
5. **Background static geometry + offset-only updates** (C8). Target: no deep clone/freeze per pan frame.
6. **One box map per geometry pass** (`#drawLinks`, `#drawPinLinks`, `#syncPinPositions`, `#pinPoint`). Target: one card-box construction per frame, not 4–6.
7. **Keyed DOM reconciliation** for cards, pins, labels, stamps. Target: no remove/recreate churn on selection/appearance updates.
8. **Editor/sizing parse sharing**. Target: one parse per keystroke, not two.
9. **Throttle style writes from sliders/color inputs** to `change` or a 100–150 ms trailing edge.
10. **Cheap route hit testing** with cached polylines/capsules and rAF throttling.
11. **Scope image invalidation** to the owning card.
12. **Replace expensive CSS filters** (torn-card drop-shadow, selected-link filters) with equivalent underlays or a single shadow. Verify visually; do not change the shape.
13. **Tooltip labels**: replace `gap`/`max-width`/`padding` transitions with `transform` + `opacity`; the visual is already a slide/fade.
14. **Font loading**: keep `swap` for body text; consider `font-display: optional` or `size-adjust` fallbacks for decorative faces only.

Do not remove live previews, live drag feedback, texture panning, tilt, torn edges, or selection glow. Each optimization above is a caching/diffing/batching change, not a visual simplification.

Suggested instrumentation for a dev build:

- Wrap `JournalApp._prepareContext`, `_renderHTML`, `_replaceHTML`, `JournalCanvas.update`, `#renderCard`, `#applyCardSizing`, `#drawLinks`, and `appearance.resolve` with timing counters.
- Add a debug fixture with 100 notes, 150 links, 40 pins and 20 stamps.
- Log counts: cards rendered, resolves, layout reads, DOM nodes replaced, renders per second.
- Add a jsdom test that asserts operation counts (for example, one note update renders one card), even if real layout cannot be measured there.

---

## 6. Dead code, orphaned code and illogical constructions

### 6.1 Dead exported functions

A reference scan over `scripts/**/*.mjs` and `tests/**/*.mjs` found **38 exported identifiers with no non-declaration use** (two of them, noted below, belong to deferred statistics and must be preserved):

```text
API_VERSION, AUTO_COMPACT_WIDTH, BUILTIN_PROVIDER, DOMAINS, DRAFT_WRITE_MS,
TEMPLATE_SLOT_NAMES, addSessionMarker, assertNoteUnlocked, assertNotesUnlocked,
cardStyleKey, classifyNote, collectPaletteDependency, copyPaletteForStorage,
createSourceSurface, defaultsForCategory, hasAnyLease, insertionAt,
isAutomaticSizing, isCurrentNoteSchema, isIncompatibleFormat, leaseHolder,
legacyStylePresentation, maybeSnapshot, mergeDefinitionDefaults, mergeValues,
migrateNoteSystem, noopPatch, noteCreationStyle, noteExcerpt,
noteLayoutLabelKey, paletteRolesEqual, recordActivity, sanitizeLinkRouteFields,
seedTilt, stripSearchNoise, titleTextRange, unlockedNoteIds, validateStoredEnvelope
```

Some may be intentional public API. If so, document them as such; otherwise delete them. **Exception:** `addSessionMarker` and `recordActivity` belong to the deferred statistics feature and are not cleanup candidates. The largest confirmed dead clusters:

### 6.1a Deferred feature — preserve statistics

**`scripts/stats.mjs` and the statistics UI are not cancelled.** They are intentionally put aside until the base note/board system is stable. The fact that production currently imports `activity.mjs` and not `stats.mjs` means statistics is **dormant**, not dead. Do not delete `scripts/stats.mjs`, its tests, or its CSS as part of cleanup. When the statistics UI is revived, re-evaluate its data model against `activity.mjs`; until then, keep the code and tests intact as the reference implementation.

The same rule applies to any CSS selectors that only the dormant statistics screen uses: mark them as “deferred” rather than “dead” in follow-up work.

### 6.1b Confirmed dead code

- **`scripts/presentation.mjs`** — `migrateNoteSystem`, `isCurrentNoteSchema`, `classifyNote`, `noteExcerpt`, `legacyStylePresentation`, `stripSearchNoise`, `visibleBlocks`, `analyzeMarkdown` and the presentation helpers around them are remnants of the removed block/presentation model. The file still needs its live constants (`PIN_STYLES`, link materials, anchor sanitizers) but roughly half is dead.
- **`scripts/editor/source-surface.mjs`** — `createSourceSurface` is unused; `SourceSurface` is used. Remove the wrapper.
- **`scripts/socket.mjs`** — `assertNoteUnlocked`, `assertNotesUnlocked`, `sanitizeLinkRouteFields`, and the `resizeCard` case (never emitted; `setCardSizing` replaced it).
- **`scripts/app/editor.mjs`** — `titleTextRange`, `insertionAt` are unused exports.
- **`scripts/edit-session.mjs`** — `leaseHolder`, `hasAnyLease`, `unlockedNoteIds` are unused wrappers.
- **`scripts/appearance/*`** — `validateStoredEnvelope` exists but is not used by `storage.readSettingsSnapshot` (see the validation finding above), `noopPatch`, `mergeValues`, `mergeDefinitionDefaults`, multiple `immutable`/`collectPaletteDependency` helpers.

### 6.2 Dead or dormant CSS

Approximately **1,150–1,250 lines of CSS** currently have no producer. The largest blocks:

| File/lines | Feature | Evidence / action |
|---|---|---|
| `styles/journal.css:955-1044` | stats/rankings UI | **Deferred, keep.** Statistics is paused, not cancelled. Do not delete this block until the statistics UI is intentionally removed. |
| `styles/journal.css:3134-3382` | old block/paragraph editor | no `.jn-block` producer; `editor/toolbar.mjs` says removed |
| `styles/journal.css:3623-3786` | GM vault/secret notes/hidden blocks | README and CHANGELOG say removed; only test checks `.jn-secret` is absent |
| `styles/journal.css:1872-2229` | old editor toolbar/appearance/ghost-title chrome | no producers; live editor styles are the source surface/status/hint subset |
| `styles/stylized.css:104-558` | legacy `.jn-card-main` compact/memo/document/target DOM | v2 only uses `.jn-card-paper` and `plain`/`profile` |
| `styles/journal.css:1518`, `1547-1568` | actor lock pill/status | actor linking removed; live lock is `.jn-lock-badge` |
| `styles/journal.css:2897-2935` | old selection-popover rows | live bar uses `.jn-note-controls` |
| `styles/appearance-panel.css:826-894` | old note-type grid/auto list | tests assert no `.jn-ap-note-type-card` |
| `styles/journal.css:1346-1391` | legacy board pattern/image/vignette | stylized layer supersedes it |
| `styles/journal.css:3399-3402`, `3568-3594` | `.jn-thread` selectors | actual paths use `.jn-thread-layer` |

Also:

- `.journalinator-editor` aside is rendered but ignored (`journal-app.mjs:3136`, `private-workspace.mjs:188`); remove the aside and its CSS.
- Duplicate rules: `.jn-card.jn-dimmed` (`journal.css:1655` and `:3119`), `.jn-link-gm-tag` (`:3693` and `:3782`), `.jn-card.jn-torn` filter (`stylized.css:500` and `:1423`), `.jn-ap-note-effects-done` (`journal.css:2885` and `appearance-panel.css:904`).
- `.jn-image-dialog` is declared as both fullscreen overlay and panel (`journal.css:2387-2429`); collapse to panel-only.

### 6.3 Duplicate/ignored canvas contracts

- `canvas.mjs:4154` and `:5504` call `#syncFloatingToolbar()` twice in a row. Remove one.
- `#setSelection` also calls `#syncFloatingToolbar()` twice (`:5502-5505`).
- `#queueZoomComp()` (`canvas.mjs:5362-5370`) is defined but never called; zoom compensation is synchronous on every transform. Either call it from `#applyTransform` or delete it.
- `#syncSelectionBar({ cards: this.layout.cards })` (`:4310`) passes a `cards` field that `selectionBar.update()` does not destructure.
- `selectionBar.position(...)` (`:4312`) calls a no-op (`selection-bar.mjs:1239`).
- The selection bar’s callback contract includes `onEdit`, `onLayout`, `onAppearance`, `onChooseBackground`, `onSend`, `onCopy`, `onLocked` (`canvas.mjs:370-398`), but `createSelectionBar()` never consumes them. Remove or wire them.
- `journal-app.mjs` canvas callbacks define `onAutoSize` twice (`:977` and `:1054`); the second wins. Remove one.
- `private-workspace.mjs` stores `onStamp` and `onCopy` but never forwards `onStamp` to the canvas; `onCopy` is only used by its own copy method. Clean up the contract.

### 6.4 Private workspace orphaned/stale code

- `getBacklinks` (`private-workspace.mjs:173-186`), `createNoteAt` (`:455-457`), `setNotesAttachment` (`:528-542`), `setMainPinEnabled` (`:1539-1550`) have no callers.
- Persisted private `layout.viewport` is normalized by the store (`private-store.mjs:405-412`, `:475-481`) but never read or written by `PrivateWorkspace`; pan/zoom is lost on every page switch.
- `#anchorPoint` (`:1166-1168`) is unused.
- `applyNoteAppearanceMany` (`:640-645`) always returns true and reloads/notifies once per note.
- `deleteNotes`/`undo`/`emptyTrash` do not carry pins/labels (C9).
- `setPage` mutates `this.page` before the read that can throw (P1).
- `#box` (`:254-268`) is one of four divergent card-box implementations.

### 6.5 Four card-box implementations

| Location | Defaults when unsized |
|---|---|
| `socket.mjs:434-456` (`cardBox`) | 190×90 |
| `socket.mjs:1023-1032` (`placementSize`) | 220×120 |
| `socket.mjs:3210-3217` (restore-local `cardSize`) | 220×120 |
| `private-workspace.mjs:254-268` (`#box`) | layout's widest step |
| `private-store.mjs:524-533` (`cardPlacementSize`) | layout's widest step |

These feed anchor/link projection, free-spot placement and restore. They can disagree about where a pin is. Consolidate into `scripts/board/geometry.mjs` and use it in both boards and both stores.

### 6.6 Other illogical constructions

- `socket.mjs:2550-2604` pin undo is global and not requester-scoped, unlike route undo’s intended model.
- `socket.mjs:3257-3272` shared empty-trash removes labels but not pins.
- `socket.mjs:1787-1797` batch attachment update has no rollback.
- `private-workspace.mjs:1430` declares `convertedAppearance` inside the `n:` branch and references it outside at `:1453`; `typeof` hides the scope error, so the appearance is never copied.
- `private-workspace.mjs:1389-1391` trusts `action.linkId`; shared validates it.
- `appearance/schema.mjs:921-959` validates length but not dangerous keys.
- `appearance/storage.mjs:67-95` does not validate stored category values.
- `appearance/render/measurement.mjs:71` checks the nonexistent `effectLayout` property.
- `appearance/api.mjs:152-186` checks the LRU after the expensive resolution.
- `journal-app.mjs:2044-2048` checks the shared clipboard while `#pasteClipboard` may use the private one.
- `journal-app.mjs:1924-1947` subscribes every appearance event and every journal page to a full render.
- `private-editor.mjs:98-111` creates a coordinator that is never registered; `private-workspace.mjs:548` creates another.
- `tests/paper-contrast.test.mjs:59-67` tests a selector that no longer exists, giving false assurance for the live link colour.

---

## 7. Test gaps worth closing first

The following are high-value, low-effort tests because they cover the bugs above:

1. **Lease binding:** lease on A + `saveNoteBody`/`saveNoteAppearance`/`endNoteEdit` for B → rejected; B unchanged; B lock remains.
2. **Prototype keys:** `labelId: "constructor"`, `labelId: "__proto__"`, board-pin/pin-link targets with prototype IDs → rejected; no layout/prototype mutation.
3. **Private labels:** click Add Label, drag label, edit label, stamp corner/colour in the private workspace.
4. **Shared task sequence:** editor autosave to sequence N, close, toggle task → accepted.
5. **Private clipboard:** copy/paste with only private clipboard populated; assert template metadata survives.
6. **Delete/undo:** delete a private note with pins/pin-links/labels, undo, assert they return; empty trash, assert no orphans.
7. **Shared empty trash:** delete a note with a board pin, empty trash, assert pin and pin-link are gone.
8. **Private editor appearance:** open a private editor, change material/stamp/history in the selection bar, assert success and that the editor stays open.
9. **Preview render cost:** fire `journalinatorEditStateChanged` with a preview while not editing; assert `JournalApp.render` is not called (or that a targeted update is).
10. **Canvas render diff:** update one note; assert only that card's render key changed / only one body is replaced.
11. **Contrast:** assert the live `.jn-note-body a` colour, not `.jn-card-block-body a`.
12. **Appearance cache:** resolve the same target twice; assert the resolver is called once and the second call hits the cache.

Add a `tests/perf-shape.test.mjs` that generates a fake board and asserts operation counts (cards rendered, resolves, layout reads) rather than wall-clock time. That remains deterministic in jsdom.

---

## 8. Suggested implementation sequence

### Phase 1 — correctness/security, no refactor

1. C1 lease binding (body, appearance, end).
2. C2 safe keys + `Object.hasOwn` for labels/appearance targets.
3. C3 private label/stamp methods.
4. C10 sequence seeding.
5. C11 private clipboard.
6. C9 delete/undo/trash orphan cleanup.
7. C12 lock-set expansion in `moveCardAnchor`; add batch rollback where cheap.

Ship these as small PRs with the tests from §7. They are independent of the god-file work and reduce the risk of refactoring.

### Phase 2 — private workspace integrity

1. C13 coordinator registration/reuse/dispose.
2. Private CAS snapshot consistency.
3. Pin-link/anchor reference scans.
4. Private pin policy validation and caps.
5. Await async teardown.

### Phase 3 — render pipeline

1. C4 event routing and render coalescing.
2. C5 per-card render keys and two-phase sizing.
3. C6 selection-bar signature gate.
4. C7 appearance cache.
5. C8 background static geometry.
6. Hot-path box maps, keyed DOM reconciliation, route hit cache.

Measure after each step with the debug fixture; do not bundle all render changes into one PR.

### Phase 4 — decomposition

1. Extract pure `scripts/board/*` helpers (geometry, link endpoints, labels, pins, normalization) and switch both socket and private workspace to them.
2. Extract `socket/*` handlers behind `router.mjs`.
3. Extract canvas controllers behind `JournalCanvas` façade, in the order above.
4. Extract journal-app shell modules.
5. Extract private-workspace modules.
6. Split appearance panels into a shared core + two tabs.
7. Split CSS after the JS class producers are stable; delete dead ranges in the same PR that updates tests.

### Phase 5 — cleanup

1. Delete confirmed dead exports/modules (dead `presentation.mjs` helpers, `createSourceSurface`, dead socket cases/wrappers). **Do not delete `stats.mjs`, the statistics tests, or the statistics CSS — those are deferred, not dead.**
2. Remove dead CSS and orphaned tests.
3. Fix the contrast and duplicate-outline visual defects.
4. Update `docs/STYLING-GUIDE.md` and the README file map to the new module layout.

---

## 9. Closing assessment

The branch’s feature work is substantial, and the existing tests are a useful safety net. The main risk is not “missing features”; it is **implicit coupling**:

- the lease protocol does not carry the note identity far enough;
- the canvas re-renders more than it needs because it has no per-card identity check;
- the app treats every event as a reason to rebuild the shell;
- shared and private paths reimplement the same board mutations and have already drifted;
- the private workspace wires UI to methods that only exist on the shared path.

The fix strategy is therefore straightforward: **make identity explicit (lease note, card key, target key, object key), share the pure board model, and split the god files behind stable façades.** None of that requires changing the visual design, and most of it can be landed in small, testable steps.

The single most valuable next commit is C1. The second is C2. The third is C3. Those three prevent data corruption, security issues and a fully broken private label feature before any refactoring begins.
