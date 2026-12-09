# Right-hand panels: implementation work order

Prepared 2026-12-09 for `ui-slop`, against inspected HEAD `8409773`.
This is the second UI pass: establish complete behavior and bounded, reusable surfaces;
Codex and the maintainer will polish the result afterward. Do not start a new design system.

## Authority and scope

Read the [reference snapshot](reference/journalinator-right-panels-reference.html), including
its annotations and interactive states. It is an unchanged copy of
`/home/Riv/Downloads/journalinator-right-panels-reference.html` (SHA-256
`b33ebe4654a923e4138e128c50bcad2ea916e4e938d6b329a8edaae18dc3845b`).
This work order resolves its open questions and conflicts. Where they differ, this work order
wins. Demo JavaScript, sample data, schematic previews and placeholder palettes are not production
implementations. The HTML's code map is based on 0.11.9, not this branch.

Deliver:

- A selected-note column with separate Auto and Type, organized controls and a real Layer popover.
- Compact note Material, Text and Save as preset popovers using existing definitions and writers.
- The four-column stamp picker, staying open for live adjustment.
- A selected-link Thread popover, separate Delete, and conditional More actions.
- One bounded positioning/dismissal policy for all module-owned right inspector popovers.
- Behavioral regressions and an implementation handoff for a subsequent visual review.

Do not redesign the left rail, Find, creation pickers, pin defaults, left link pen, Appearance,
Private Journals, canvas art, note layouts, or unrelated dialogs. Preserve the earlier compact
scale: **32 × 32px column buttons, 13px icons**, 12px ordinary controls and at least 11px labels.
Do not increase these sizes to match the mock's presentation frame. Keep current appearance
roles, localization, stores, renderers, permissions, locks, history and write queues.

Note Effects, link Material and link Presets retain their existing content and behavior.
Link Shape changes only by moving thickness/hang into Thread; pattern, ends and accent keep
existing implementations. Shared shell constraints, keyboard fixes and internal scrolling may
apply to all of these surfaces. Never replace a real panel with the mock's placeholder.

## Starting checkout and preservation

Work locally in `/home/Riv/Projects/fvtt-journalinator`, on `ui-slop`.
At preparation, unrelated uncommitted changes already existed in:

- `scripts/app/appearance-panel.mjs`
- `tests/appearance-ui-shell.test.mjs`

Inspect current `git status` and relevant diffs before editing. Preserve all pre-existing work,
including any changes added after this document. Do not reset the branch, switch branches,
create a worktree, stage, commit, merge, push, tag, bump the version or build a release.
The earlier optimization work order is historical and does not authorize those actions here.

## Current implementation findings

These findings guide investigation, not a requirement to preserve obsolete markup.

| Area | Verified current behavior and implementation seam |
| --- | --- |
| Note controls | `scripts/app/selection-bar/{render,index,model,popover,write-queue}.mjs`; Auto currently sits inside Rendering. Its handler already supports per-note effective-renderer freezing and an all-or-nothing batch. |
| Note renderer registry | The choices include Auto, Blank (`journalinator:plain`), Document, Profile, additional registered renderers and a saved unavailable renderer. Do not silently drop extension choices. |
| Right host | `scripts/app/canvas/right-inspector.mjs` currently caps panels at 200px, permits nearly full-height panels, and calls `ensureVisible()` to pan the canvas on selection. That panning conflicts with this reference. |
| Layer | `scripts/app/canvas/layers.mjs` already owns pending previews, acknowledged writes, rejection recovery, `current`, `set` and `adjust`. `scripts/card-layers.mjs` defines integer −5…+5 and batches of at most 50 unique notes. The existing UI is a separate details/select control. |
| Stacking | Equal-layer order uses note creation time, with later-created notes later in DOM order. Card layer is persisted; this is not just a CSS picker. |
| Stamp | `scripts/app/canvas/stamps.mjs` uses real art/definitions; `context-menu.mjs` currently closes after choosing art or Remove. Size updates its number on input and persists on change. |
| Link | `scripts/app/canvas/inspector.mjs` currently has Presets, Color, Shape, Material and Actions. Shape composes thickness, slack, pattern and ends. Canonical and legacy target/writer paths coexist. |
| History | `docs/UNDO-REDO.md`, `scripts/app/journal-app/undo.mjs` and existing shared/private history machinery own recovery and grouping. Do not add a separate inspector history. |

## Resolved decisions

### Shared right-side shell

1. Treat the **300px band as a hard budget measured from the Journalinator canvas content area's
   right edge**, excluding its native title bar. All module-owned right inspector popovers and
   their inline notices must fit within that band, not within the whole desktop.
2. Preferred popover width is 230px. Maximum height is
   `min(450px, floor(canvasContentHeight / 2), availableContentHeight - 16px)`.
   Shrink width when necessary. Use border-box sizing and internal vertical scrolling;
   never horizontal scrolling, clipping controls, or reducing labels below 11px.
3. Top-align to the trigger, open to its left with a 6px gap, then clamp inside the content area
   with an 8px margin. Keep the existing 32px column and right inset. Do not cover the column.
   Measure actual geometry, including padding/borders; nominal CSS width alone is insufficient.
4. All limits are viewport CSS pixels, not device pixels in screenshots. Handle Foundry
   application transforms by converting coordinates/constraints consistently. Browser zoom must
   not prompt a global UI-scale override. Reflow/wrap and scroll instead of shrinking fonts.
5. The stamp grid fits without grid scrolling at the normal 230 × 450 budget. At reduced heights,
   extensions/extra swatches, warnings or localization may require scrolling inside the panel;
   the size/band cap takes priority over the reference's ideal no-scroll stamp demo.
6. One popover open across note, Layer, stamp and link surfaces. Esc, outside pointer-down or the
   owning trigger closes it. No close cross. Esc restores trigger focus; outside dismissal lets
   focus follow the clicked target. Opening another closes the old one. Selection replacement,
   canvas switch and teardown close stale surfaces and discard stale callbacks.
7. Reposition when open content changes, fonts/art settle, the window resizes, or its column
   scrolls. Observe only necessary nodes; disconnect observers/listeners on teardown. Avoid
   repeating geometry reads during unchanged selection/canvas sync.
8. Remove inspector-owned automatic panning/note avoidance, including `ensureVisible()` calls
   caused by selecting/opening controls. Keep the public seam harmless if callers still need it.
   Preserve explicit search-jump/Fit commands, normal pan/zoom and unrelated navigation behavior.
9. Existing Send and History flows may open their established Foundry dialogs; those dialogs
   are not inspector popovers and are exempt from the 230/300px limits. Do not redesign them.

### Selected-note column and Auto/Type

Order and groups:

1. Auto, Type.
2. Material, Text, Effects, Layer.
3. Save as preset, Stamp, Send, History.
4. Divider, Delete.

Keep all eleven controls; do not fold note actions into a new menu in this phase. Integrate the
existing Layer controller at the stated position rather than leaving a duplicate control.
Use shipped Font Awesome glyphs: bolt; note-sticky/file-lines/id-card for the current Type;
scroll; font; wand-magic-sparkles; layer-group; bookmark; stamp; paper-plane;
clock-rotate-left; trash. Unknown/extension types get a sensible generic file glyph and their
real localized label. Use existing equivalent assets if the installed icon set differs.

Auto is a direct toggle, not another popover. Type is the compact renderer chooser:

- Choosing a concrete type writes that renderer and switches Auto off; never rewrites Markdown.
- Turning Auto on writes `journalinator:auto` and forgets the manual override.
- Turning Auto off freezes **each selected note's currently resolved renderer**, using the
  existing per-note batch path. Do not apply the first note's renderer to all notes. If any
  effective renderer is unresolved, fail the whole operation with feedback and no partial writes.
- A mixed Auto selection toggles to Auto on for all eligible selected notes.
- Type displays the common effective type while Auto is on, and the common manual type otherwise;
  use the resolver, not a second Markdown detector. Differing displayed types show Mixed with no
  selected choice. Auto retains its own independent mixed state.
- Stock concrete types are Blank, Document and Profile. Keep registered extension renderers and
  saved unavailable identities visible; unavailable entries are explanatory and cannot be newly
  selected. Auto itself is controlled only by the Auto button, not duplicated in the Type list.

Material uses actual registered materials and their existing rendering. Text uses actual ink
swatches, existing custom hex/native input and font choices. Preserve current appearance reset/
inheritance semantics and presets with unknown definitions. Save as preset keeps existing
name validation, optional note-text inclusion, callback, persistence and creation-picker entry.

Mixed values use a dashed trigger outline, an accessible localized Mixed label and no invented
selected value. Do not use a check and an accent outline to mark the same selected option.
Read-only, locks, editing state and callback availability retain the existing guards; disabled
controls stay visible with a tooltip reason plus a compact notice. Stamp, History and Save as
preset remain single-note-only. Preserve Send's existing selection rules.

### Layer

The collaborator's real model wins over the mock's guesses:

- Only note-card stacking changes. Keep integer −5…+5; higher is in front. Keep existing same-layer
  creation-time ordering. Do not rewrite timestamps or reorder by selection/edit activity.
- Do not give stamps, pins, routes, board frames or links a new layer model. Preserve their current
  attachment/rendering behavior and required `pins.syncPositions()` updates.
- Minus/plus are relative per note with individual clamping; a mixed selection stays mixed until
  values actually converge. Slider is absolute; Send to back sets −5, Bring to front sets +5.
- Mixed slider shows no asserted current numeric value: show Mixed until an actual keyboard or
  pointer edit chooses an absolute value. A thumb placed at zero is not a write on opening.
- Reuse the Layer controller and existing acknowledged shared/private persistence paths, including
  rollback and protection against older rejections undoing newer accepted changes.
- One stepper click or quick action is one batch/history operation. A slider drag previews locally
  and commits one batch on change/end, not a network request/history record per input event.
  Esc before commit cancels that temporary preview. No-op clamped changes create no history.
- Keep existing layer keyboard/wheel shortcuts. Do not raise or split the existing 50-note batch
  limit silently; an unsupported selection must show a disabled reason instead of partial writes.

### Stamp

- Use all 19 shipped `STAMP_IDS` and real artwork, including the four amber seals. Four columns,
  approximately 46px tiles, five rows. Use actual definitions, colors and wax ink-filter behavior.
- Names move to a stable header hint on hover **and keyboard focus**; each tile retains its full
  accessible name/tooltip. Restore the selected name or prompt when preview focus leaves.
- Choose art and ink immediately through the current writer and keep the picker open. Retint
  thumbnails and the note with real rendering. Hovering a name does not save a different stamp.
- Size stays integer 8…512, step 1. Keep the linear range for compatibility; no new nonlinear
  scale, numeric editor or custom stamp-color feature in this phase. Show its exact value.
  During a size drag, preview on the note locally; persist on change/end as one adjustment.
  Discard an uncommitted preview on cancellation without discarding acknowledged edits.
- Swatches come from the registry, not demo hex values. Do not create another saved-color store.
- Remove is an always-visible header action when a stamp exists (including an unavailable stored
  stamp), uses current remove/update semantics and keeps the picker open in its no-stamp state.
  It is recoverable through the existing canvas Undo, with no new confirmation dialog.
- Missing-definition warning occupies one compact, wrapping/truncated line with full accessible
  detail. Do not erase the unknown stored identity merely by opening the picker.
- Keep the canonical bottom-right stamp slot; do not resurrect legacy corner selection or migrate
  all legacy labels on read. Preserve compatibility paths outside this canonical picker.
- Paper-colored preview tiles are art samples, not interface surfaces: derive sample paper from
  the existing note/appearance rendering values rather than hard-coding the HTML's cream.

### Selected-link inspector and pen separation

Order: Thread, Shape, Material, Presets, conditional More actions, divider, Delete link.

- Thread contains thickness 0.8…15px, hang 0…25% (map to the existing slack/hang representation),
  and primary color. The actual board thread is the preview; add no preview strip.
- Reuse the current target adapters, canonical resolver, color well, swatch registry and write
  callbacks. Canonical links support literal hex and registry swatches. Invalid hex never saves;
  errors are inline; focused text inputs must survive live refreshes and partial typing.
- Legacy links retain theme-slot editing through their existing adapter. Do not pretend legacy
  slots are arbitrary hex, convert all links, or introduce a new color model. Explain capability
  differences in context when needed. A theme change must retain existing slot recoloring.
- Move thickness and hang out of Shape into Thread; leave pattern, ends and conditional accent
  controls there. In alternating patterns, changing Thread's primary dye must not reset accent.
- Material and Presets retain their current options, adapters, editing/saving and delete behavior;
  only constrain their shell and scroll layout. Do not replace these with the demo placeholders.
- More actions exists only when the current selected target offers at least one real existing
  non-delete action: clear board waypoints or detach routed notes. Use actual current predicates
  and callbacks, including board-pin-link differences. Do not infer this only from route count.
- Delete link is a separate button invoking the same selection-aware delete path. Read-only or
  unsupported actions are disabled with reasons; the genuinely empty More menu is the specific
  exception to the otherwise-visible-disabled-controls rule.
- Preserve supported multi-link selection behavior. Show common/mixed values truthfully and never
  silently use the first link as a stand-in for the rest. Do not expand batch editing beyond what
  existing callbacks can safely support; explain unsupported operations.
- The **left Link style popover remains the sole visible editor for new-link defaults**. Do not
  show a second right-side pen/defaults column when no link is selected. Keep compatibility pen
  adapters and external callers working; share implementation utilities only where safe. Selected
  link edits must never leak into creation defaults, and hovering a preset must never persist.

### Delete, Undo and concurrency

Note/link Delete keep the existing recoverable deletion commands and shared/private canvas Undo.
Do not introduce a new confirmation or toast/history subsystem. Route the inspector action into
the established command/callback so lock checks, grouped deletion, acknowledgements and recovery
feedback remain intact. Existing permanent-trash/pin-specific confirmations are outside scope.

Before accepting no-confirm deletion or Remove, verify an actual Undo restores the object/graph
and appearance in the correct canvas scope. Do not report success or offer recovery before a
successful acknowledged write. Keep failed-write feedback and optimistic rollback.

For all sliders and live color changes, preserve existing gesture grouping and write queues.
Do not replace acknowledged values with stale responses, transfer an in-flight write to a new
selection, mutate locked notes, or rebuild focused inputs on every render. Closing a panel may
cancel a temporary local preview; it must not silently revert completed stored edits.

## Implementation sequence

1. Record baseline and applicable instructions; inspect current tests and DOM. Identify existing
   geometry/dismissal ownership and choose one shared right-side authority.
2. Bound the shared host; remove inspector auto-pan; unify dismissal and dynamic repositioning.
   Keep the established compact column geometry. Validate with a temporary Foundry viewport.
3. Recompose note controls and Auto/Type; integrate Layer UI over its existing controller.
   Then implement the compact note Material/Text/Preset contents.
4. Implement the real four-column stamp picker and stay-open interaction/size preview behavior.
5. Implement Thread, move Shape controls, split Delete/More, hide the duplicate pen surface.
6. Verify behavior and visual states; review the final diff and write the handoff below.

Make each step concrete and working before proceeding. No placeholder panels or deferred core
behavior. Do not refactor unrelated appearance/storage internals to make this a framework project.

## Validation and handoff

Use existing relevant suites as the baseline, especially:

- `tests/appearance-note-controls.test.mjs`, `note-controls-autosave.test.mjs`,
  `appearance-note-creation-defaults.test.mjs`, `creation-split-ui.test.mjs`.
- `tests/note-layers.test.mjs`, `right-inspector-history.test.mjs`, `selection-bar-lock.test.mjs`.
- `tests/appearance-stamp-picker.test.mjs`, `appearance-stamp-private.test.mjs`,
  `appearance-stamp-paint.test.mjs`, `canvas-inspector-selection-stamps.test.mjs`.
- `tests/appearance-link-inspector.test.mjs`, `link-inspector-ux.test.mjs`,
  `canvas-delete-history.test.mjs`, `private-history-ui.test.mjs`.

Add behavioral regressions for the changed interactions rather than tests that only match CSS
strings or duplicate implementation. Retain the existing Layer acknowledgement/rollback tests.
Cover Auto mixed/per-note freezing; selection changes during a write; stay-open stamp art/ink/
size/remove; one Undo per gesture; link/default isolation; conditional More; deletion recovery;
popover exclusivity, focus and dynamic growth. Test shared and Private paths where writes differ.

Run targeted tests, then `npm test` and `npm run check`. If host resource limits terminate the
unbounded runner, use `node --test --test-concurrency=4 tests/*.test.mjs` and disclose it.
Inspect whitespace without rewriting existing CRLF files just to satisfy a checker; use
`git -c core.whitespace=cr-at-eol diff --check` where appropriate.

Browser verification must use the real app/renderers and actual `getBoundingClientRect()`
measurements. jsdom geometry is not proof of layout. Check:

- All reference Show state cases: Auto, mixed notes, Layer, custom text ink, preset saving,
  read-only; no stamp, ink stamp, wax, unavailable stamp; plain/routed/read-only link and custom dye.
- Dark, Light, an existing user look and scene overrides; Main and Private; editing/locks.
- A 960px-tall viewport and a short viewport (e.g. 540px), browser zoom/scaled application where
  available; all edges, long localized labels and a growing validation banner/custom editor.
- Every open inspector panel: width ≤230, height ≤its computed cap, left ≥content.right−300,
  right ≤content.right, top/bottom inside content margins; no rail overlap or horizontal overflow.
- Tab/Enter/Space/Esc, visible focus, focus-based hints; opening/closing/adjusting never changes
  canvas pan/zoom; explicit navigation still works. A missing stamp warning must not break caps.
- Real shared/private Undo for note/link deletion, stamp removal and Layer/color/slider changes.

Do not alter an active live world's notes, links or ownership simply to create test cases. Use
an authorized disposable fixture/world for writes; otherwise perform safe visual checks and
report the precise missing interaction checks. Restore temporary look/viewport changes.

Create `docs/RIGHT-PANELS-IMPLEMENTATION-REPORT.md` containing changed behavior/files, resolved
code-map differences, commands/results, screenshots and measured bounds, deviations, remaining
live checks and `git status`. Distinguish measured results from assumptions. Leave the local
working tree for Codex review; do not commit, publish, merge or claim final art-direction signoff.
