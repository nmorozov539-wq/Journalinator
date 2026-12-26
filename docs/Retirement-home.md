# Retirement home

A register of features that were retired from the visible UI, hidden behind the hood, or left
dormant in code. This is an inventory, not an instruction to delete: some entries still have
storage, hooks, APIs, tests, or partial UI paths that other parts of Journalinator depend on.

When reviving, hiding, or actually cutting one of these, update this file.

## Fit view / Fit button

- **What was retired:** The shared and private Fit buttons in the left rail (Dec 2026).
- **Why:** The board-map circle already handles the overview / fit-all role, and Fit's remaining
  selection-only behavior had lost a distinct identity.
- **Still in the code:**
  - `view.fit` action in `scripts/app/journal-app/actions.mjs`
  - `bindFit` in `scripts/app/journal-app/topbar.mjs`
  - selection-label synchronization in `scripts/app/journal-app/transfers.mjs`
  - `fitNotes`, `fitDesk`, `fitBoard` and navigation methods on the canvas
  - `JN.TopBar.FitAll`, `JN.TopBar.FitSelection`, `JN.Actions.Fit` strings
- **Notes:** The action still fits selected notes when present, otherwise all notes. It is just
  no longer rendered or bound to a toolbar control.

## Free labels and label editing UI

- **What was retired:** The toolbar/context-menu path for creating and editing free labels, and
  ordinary canvas right-click menus.
- **Still in the code:**
  - Label storage in `layout.labels`, `scripts/board/labels.mjs`
  - Socket/direct handlers for `addLabel`, `updateLabel`, `removeLabel`
  - `scripts/app/journal-app/actions.mjs`: `label.add`
  - `scripts/app/canvas/cards.mjs`: `renderLabel` and stamp artwork on labels
  - `scripts/app/canvas/input.mjs`: label drag, selection and double-click edit path
  - `scripts/app/canvas/context-menu.mjs`: legacy label menu branches
  - `scripts/app/canvas.mjs`: `addLabelButton`, `labelEls`, `selectedLabelIds`
  - private-workspace label APIs in `scripts/app/private-workspace/layout.mjs`
- **Notes:** Stored free labels still render and can be dragged/selected when they already exist.
  Attached stamp labels remain an active feature. The old label creation/edit UI and legacy
  context menu are what stay dormant; label API/data support was not cut.

## Find author/layout filters and quick-create row

- **What was retired:** Find panel author chips, layout (Plain/Profile) filter, count/clear footer
  and the in-panel quick-create row, including Enter/empty-query creation from Find (Phase 4,
  Dec 2026). Find now only searches the current desk: empty query shows no list, typing shows up
  to five matches plus a "more" line, and Enter/click jumps.
- **Still in the code:**
  - `scripts/app/note-search.mjs`: `noteFilterKey`, `noteLayoutLabelKey`, `noteMatchesFilters`
  - `scripts/app/journal-app.mjs`: `_filterAuthors`, `_layoutFilter`, `_findStates`,
    `_saveFindState` / `_applyFindState` (stored authors/layout fields are kept but retired
    filters are never restored into the active predicate)
  - `scripts/app/journal-app/search.mjs`: `matchesFilters` compatibility hook,
    `createFromSwitcher` and `createSharedNoteFromQuery` quick-create APIs
  - `scripts/app/journal-app/creation.mjs`: `quickCreateModel`, `createSharedNoteFromQuery`,
    `canQuickCreate`, stored `noteCreation` settings; private `createFromQuery`
  - `scripts/app/journal-app/topbar.mjs`: accepted `filterAuthors` / `layoutFilter` render
    options and the dormant `NOTE_LAYOUT_FILTERS` constant
  - `styles/toolrail.css`: unused chip/label/section/footer/clear/create CSS (`.jn-find-chips`,
    `.jn-find-chip`, `.jn-find-author-dot`, `.jn-find-section`, `.jn-find-footer`,
    `.jn-find-clear`, `.jn-switcher-create`)
  - old `JN.Find.*`, `JN.Filter.*`, `JN.Switcher.Create*` strings (`.jn-find-label` is still
    used by the link pen panel)
- **Notes:** Retired filter values remain in data and APIs, but cannot hide search results,
  dim board notes, or light the rail dot; Escape and outside dismissal clear the active query.
  Quick creation remains available through the Note tool and the dormant APIs.

## Note material customization

- **What was retired:** The Material popover and button in the selected-note rail (0.14.1, Dec 2026).
- **Why:** Notes already use Amber paper as the default; paper customization is parked with the
  wider customization scope reduction.
- **Still in the code:**
  - `scripts/app/selection-bar/render.mjs`: `material` popover builder, `renderMaterial`,
    `bindMaterial` and material state/button updates
  - `scripts/app/selection-bar/popover.mjs`: material-card focus token
  - `scripts/app/selection-bar/index.mjs` / `render.mjs`: `buttons.material` references and
    `updateNote({ material: ... })` paths
  - note-material definitions, defaults, resolvers and stored material values
  - `JN.NoteControls.Material` strings and material CSS classes
- **Notes:** `material.wrap` is still built and wired under the hood but is not mounted in the
  column; Text (ink/font), Layer and actions remain visible. Note material defaults to
  `journalinator:paper-amber`, and stored material values still resolve and render.

## Note Effects customization

- **What was retired:** The Effects popover in the selected-note rail.
- **Why:** Marked as unfinished/experimental (“Caution, unfinished part”); hibernated while note
  customization is revisited.
- **Still in the code:**
  - Effects builder, controls, handlers and warning in `scripts/app/selection-bar/render.mjs`
  - `updateNote` effect patches in `scripts/app/selection-bar/index.mjs`
  - Resolved/stored `effects` values in the appearance schema and resolvers
  - `JN.NoteControls.Effects*` strings and `effects` button references
- **Notes:** The controls are still constructed and wired in tests, but their wrappers are not
  appended to the visible rail. Stored effect values still render and participate in undo.

## Save note as preset

- **What was retired:** The selected-note **Save as preset** action and its inline preset-name /
  include-content panel.
- **Still in the code:**
  - `presetPanel` / `presetSave` wiring in `scripts/app/selection-bar/render.mjs` and `index.mjs`
  - `onSaveNotePreset` callback plumbing through `scripts/app/canvas.mjs` and
    `scripts/app/journal-app/appearance-bridge.mjs`
  - `saveNotePreset` and the general `appearance.presets` API
  - `JN.NoteControls.SavePreset*`, `PresetName`, `PresetSaved`, `PresetFailed` strings
- **Notes:** All visible preset pickers are now dormant, including the Link pen flyout and
  selected-link preset group. This retirement is specifically the selected-note personal preset
  saver.

## Creation presets, type chooser and stored default chooser

- **What was retired:** The Note toolbar chevron/menu, creation type/preset picker flow and
  stored-default chooser UI.
- **Still in the code:**
  - `scripts/app/journal-app/creation.mjs`: `openPicker`, `openSelectionMenu`,
    `selectionData`, stored `noteCreation` state and preset resolution
  - `scripts/app/creation-menu.mjs`, `scripts/app/creation-registry.mjs`,
    `scripts/appearance/creation-defaults.mjs`
  - private creation context plumbing in `scripts/app/private-workspace.mjs`
  - old `JN.Creation.*` strings
- **Notes:** The visible Note button now arms an ordinary-note placement path; `toolbarChoice()`
  resolves the ordinary entry. The old chooser and preset menus remain available to internal
  APIs/tests but are not mounted.

## Pin customization, dropdown and context menus

- **What was retired:** Ordinary canvas right-click menus, including right-click pin appearance
  editing, the direct “tap a pin to edit it” path, and the Pin tool's chevron/dropdown appearance
  menu (0.14.1, Dec 2026).
- **Still in the code:**
  - `scripts/app/canvas/pin-popover.mjs`: pin style/color/default editors, native color picker,
    saved color lists and preset-related copy
  - `JournalCanvas.openPinAppearance()` / `openPinDefaults()` /
    `openPinSelectionAppearance()` in `scripts/app/canvas.mjs`
  - dormant Pin button chevron/menu markup and click binding in
    `scripts/app/journal-app/topbar.mjs`
  - `scripts/app/canvas/context-menu.mjs`: legacy note/label/pin branches; now reached in
    practice for the stamp picker flow
  - pin appearance fields in `layout.pins` / `layout.pinLinks` and the appearance API
  - `styles/journal/interface-0113.css`: unused `.jn-pin-split` rail-split styles
  - `JN.Pin.OptionsHint`, `JN.Pin.Appearance` and pin-popover strings
- **Notes:** The Pin tool is one direct placement button; pins use the creator's live Foundry
  colour and default pin artwork. The popover controller, default/selected-pin styling and
  preset handlers remain available to host APIs/tests, and the menu click binding stays dormant,
  but no visible control opens them. Preserve the data and API even if a pin appearance editor is
  revisited.

## Selected-link Shape, Material and Presets controls

- **What was retired:** The Shape, Material and Presets groups in the selected-link right-edge
  rail (0.14.1, Dec 2026). The rail retains Thread (thickness/hang), More actions when
  applicable and Delete.
- **Why:** Part of the customization scope reduction; links keep their default structural look
  while thread thickness and hang stay directly adjustable.
- **Still in the code:**
  - `scripts/app/canvas/inspector.mjs`: full `LINK_TOOL_GROUPS`,
    `VISIBLE_LINK_TOOL_GROUPS` (Thread only), `shapePopover`, `materialPopover`,
    `materialDefinitions`, `presetsPopover`, `canonicalPresetsPopover` and preset
    save/rename/delete handlers
  - stored link shape/material/preset fields and canonical link writers
  - `JN.Link.Shape`, `JN.Link.Material`, `JN.Link.Presets*` strings and matching CSS
- **Notes:** The Link tool chevron/flyout is also retired, so saved presets have no visible
  trigger; see the Link tool section below. Shape, Material and Presets popovers stay built and
  wired under the hood but no rail button mounts them. Thread edits keep stored colour and shape
  fields intact in canonical snapshots.

## Link tool chevron, pen flyout and preset picker

- **What was retired:** The Link tool's toolbar chevron and default-link-style flyout, including
  the built-in/saved style picker and its live preview, plus the flyout's fine-tune
  sliders/segments, Save current preset, inline rename and delete controls (Phase 3, Dec 2026;
  chevron/flyout and preset picker 0.14.1).
- **Why:** The Link tool is now one direct placement button; creating links in the current
  default look is sufficient, so the chevron and preset picker are parked with the wider
  customization scope reduction.
- **Still in the code:**
  - `scripts/app/journal-app/topbar.mjs`: dormant `penMenuMarkup`, `bindPenMenu` and
    `mountLinkPenPanel` wiring (the rail no longer renders `.jn-pen-menu`)
  - `scripts/link-pen.mjs`: `savePenPreset`, `renamePenPreset`, `removePenPreset`,
    `MAX_PEN_PRESETS` and stored personal preset data
  - `scripts/app/link-pen-panel.mjs`: panel controller, dormant action/input handlers, styles
    and rejected legacy markup paths
  - `scripts/app/pen-presets-ui.mjs`: legacy right-panel preset list helpers with overflow
    rename/delete actions
  - stored `linkPen` setting/preset data, `JN.Pen.*` strings and dormant `.jn-pen-panel`,
    `.jn-pen-body`, `.jn-pen-menu` and `.jn-link-pen-preview` CSS
- **Notes:** Clicking the single Link button arms placement with the current/default link look.
  The pen panel and preset binder stay available to dormant topbar paths and tests but no
  visible control opens them. Applying a preset (built-in or saved) keeps the current colour
  slots; new saved presets store no colour fields, while old stored preset colours remain
  untouched in data.

## Pin and thread colour controls

- **What was retired:** Visible colour editing for pins and threads (Phase 2, Dec 2026). Pins and
  threads now take the current Foundry colour of their recorded creator; old stored colour
  overrides are ignored when drawing but kept untouched.
- **Still in the code:**
  - Pin colour controls and saved swatch rendering in `scripts/app/canvas/pin-popover.mjs`
    (the colour row/editor functions and `savedPinColors` flag in `scripts/app/pin-colors.mjs`
    remain available to APIs/tests)
  - Stored pin colour fields (`appearance.values.pin.color` / `playerId`), viewer placement pin
    defaults and saved swatches (`scripts/appearance/adapters/preferences.mjs`)
  - Link colour wells and legacy slot swatches in `scripts/app/canvas/inspector.mjs`
  - Link pen colour swatches in `scripts/app/link-pen-panel.mjs` and colour fields in the legacy
    `linkPen` setting / personal presets
  - Stored `color` / `secondaryColor` fields on note links and pin links, theme link slots
    (`scripts/link-colors.mjs`, `scripts/styles/themes.mjs`) and legacy slot CSS classes
    (`styles/stylized.css`)
  - Appearance API colour fields and renderer colour hooks (`scripts/appearance/resolve/*.mjs`)
- **Notes:** Creation payloads for new links/pins no longer write colour overrides; author
  identity is stored instead (`createdBy` on links/pins/anchors and pin links). Existing stored
  colours are never migrated or deleted.

## Hidden stats / activity tracking

- **What was retired:** The statistics window/rankings UI and the old `statsPage` container.
- **Still in the code:**
  - `scripts/activity.mjs`: hidden activity page hooks, counter diffing, duplicate guard and
    `recordActivityEvent` / `mergeCounters`, registered from `scripts/init.mjs`
  - `scripts/data/activity-model.mjs`: hidden `fvtt-journalinator.activity` document schema
  - `containers.mjs`: creates/repairs the hidden `activityPage` on shared journals
  - `scripts/stats.mjs`: legacy aggregation/session helpers (`recordActivity`,
    `selectLiveSharedNotes`, `computeJournalStats`, `deriveSessions`) used by tests but with no
    production UI callers; `recordActivity` references the retired `statsPage` id
  - permission/snapshot handling for the hidden activity page
- **Notes:** Activity hooks keep the hidden schema and helper APIs but never write the activity
  page in independent editing: `isActiveGM()` stays false because there is no GM relay writer,
  and granting every player write access to the shared counter document would be unsafe. The
  schema stores counters only, never note text. Expect old data/helpers to stay for compatibility
  until a deliberate cleanup.

## Scene-derived palettes and scene sampling

- **What was retired:** Automatic scene-image colour extraction, scene palette snapshots and
  publication, scene-triggered palette refresh, and the live scene-palette binding as an active
  colour source (2026-12, consolidated with the ten personal desk surfaces).
- **Still in the code:**
  - `background.live` and `interface.live` schema fields, patches and resolver fallbacks
    (`scripts/appearance/schema/`, `scripts/appearance/resolve/`)
  - `scripts/appearance/palettes.mjs` saved-palette normalizer and the personal palette
    library in `scripts/appearance/runtime/palette-service.mjs`
  - `{type: "palette", paletteId, swatchId, fallback}` color references
  - `api.palettes.status()` reporting `{status: "retired", hasPalette: false}` and legacy
    `JN.Appearance.Scene*` / `JN.Canvas.SceneToggle` strings
- **Notes:** Saved/manual palette data and references remain readable, and `api.palettes` keeps
  `save`, `get`, `list` and `remove`. Automatic extraction/refresh is not part of the API.

## Appearance API surface beyond the UI

The Appearance API is intentionally broader than the current interface. Keep it available for
extensions and future UI; this is not a bug list.

- **Targets:** viewer, shared/private background, shared interface, note, note-link, pin-link,
  anchor-pin and board-pin targets can all be read/planned/written through adapters when the
  caller has authority. The UI only exposes the controls currently mounted in the Appearance
  panel, selected-note rail and selected-link rail.
- **Definitions:** swatches, interface, background/frame, note renderer, note material,
  note effect, link material, pin and stamp definitions can be registered through
  `journalinatorRegisterAppearance`. The UI does not offer a general definition browser/editor.
- **Renderers:** detached `renderNote`, `renderLink`, `renderPin`, `renderStamp` and
  `renderBackground` are available to hosts/extension code even where the corresponding visual
  customization UI is hibernated.
- **Presets:** full personal/session preset storage, preflight, group apply, rename/delete and
  placement defaults are available; the visible note-preset, creation-preset, selected-link
  preset and Link pen preset UIs are all retired.
- **Palettes:** saved palette storage and palette references are part of the API; automatic
  scene extraction and scene sampling are retired. The visible Appearance UI uses the ten fixed
  desk surfaces rather than palette extraction.
- **Retired storage:** `background.frame` / `frame` definitions remain read-compatible and can
  still render old data, but Frame has no visible editor.
- **Legacy compatibility:** `scripts/appearance/legacy.mjs`, `scripts/skins/registry.mjs` and
  theme projections remain because settings, documents and renderers still read stored legacy
  fields. Do not remove them just because a newer UI path is dormant.

## Modules kept for reference · 22 December 2026

The code-health review found no active imports of the five modules below in the
module entry points or runtime scripts. Keep the files in place so their tests and
existing import paths remain usable. Removing them would save no work during a
normal canvas redraw.

| Module | What remains |
| --- | --- |
| `scripts/markdown-edit.mjs` | Markdown autocomplete examples exercised by `markdown.test.mjs`. |
| `scripts/appearance/default-background.mjs` | Earlier one-time wood background setup. Its tests still cover the distinction between an unset background and a saved choice. |
| `scripts/snapshots.mjs` | Historical block-based snapshots. The comment in `board/graph-ops.mjs` is a reference only. |
| `scripts/app/note-dialog.mjs` | Deprecated creation helpers and re-exports. Active creation uses the menu and template registry. |
| `scripts/app/canvas-appearance-panel.mjs` | Earlier appearance panel retained for panel tests. The desk uses its own controls. |
