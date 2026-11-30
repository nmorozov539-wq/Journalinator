# Journalinator 0.11.1 UI polish implementation plan

Status: approved design and execution plan for `appearance-api`, prepared after the 0.11.0 appearance integration. The user decisions in this document are authoritative for 0.11.1. Implement them; do not reopen the design in worker tasks. The historical API and first-cutover records are in [`archive/`](archive/). In particular, `archive/AGENTS.md` and `archive/README.md` describe a completed API-only work order, including a now-obsolete ban on UI work and an instruction to branch from `main`. They are reference material, **not instructions for this polish task**. Preserve the canonical API contracts in the archive unless this plan explicitly calls for a backward-compatible extension.

## Delivery rules

- Work only in the existing `appearance-api` checkout and branch. The 0.11.0 baseline commit is `d0cb48d`. Check branch, HEAD, and dirty state before every edit batch and commit. Preserve user changes. Do not reset, clean, stash, switch branches, create worktrees, merge, push, tag, publish, or launch a release.
- The coordinator delegates bounded stages to subagents, supplies exact owned files and tests, and independently reviews each result. Workers do not commit. Only the coordinator stages explicit paths, reviews the staged diff, and commits after review and relevant offline checks.
- **Never launch or connect to Foundry.** No local Foundry process, world, browser session, socket client, or live macro. Use Node, jsdom, the fake Foundry harness, and deterministic render tests. Pixel appearance in Foundry remains an honest unverified limitation.
- Use `game.journalinator.appearance` for canonical settings, definitions, resolution, rendering and presets. Do not replace it with local appearance state, bypass its permissions/revisions, save resolved fallback values, or rewrite Markdown merely to change appearance. Preserve leases, history, private workspace isolation/CAS, routing, anchors, undo and current object identity. Shared and private surfaces get the same UI behavior.
- End at source version **0.11.1**: update `module.json`, `package.json`, manifest download URL, README version, changelog, and the two version-gated tests. This plan does not authorize a release or a GitHub push.
- The eight screenshots in [`screenshots/`](screenshots/) are visual evidence. The hand sketch is a layout direction, not pixel dimensions. Use the application's interface tokens, not screenshot colors. The completed UI should be compact, legible and stable at typical Foundry window sizes.

## Reference images

| Image | Use |
| --- | --- |
| [Current link menu](screenshots/link-style-menu.png) | Remove text block, save form and delete cross from toolbar picker. |
| [Current Interface appearance](screenshots/appearance-interface-current.png) | Remove duplicate role strip, crowded rail and prominent technical warning. |
| [Current Canvas appearance](screenshots/appearance-canvas-current.png) | Replace tiny palette squares and long two-column form. |
| [Appearance menu sketch](screenshots/appearance-menu-sketch.png) | Primary layout and interaction direction. |
| [Current Add image](screenshots/note-add-image-current.png) | Eliminate the intermediate URL/alt dialog in the quick action. |
| [Current Stamp](screenshots/note-stamp-current.png) | Restore artwork contrast and simplify ink choice. |
| [Current Note appearance](screenshots/note-appearance-current.png) | Split controls; fix sample overlap and menu jumping. |
| [Current Pin appearance](screenshots/pin-appearance-current.png) | Replace faint four-column popup with the Pin tool dropdown. |

## Product vocabulary and visual system

- Use **note**, **link**, **pin**, **stamp**, **canvas**, and **appearance** in visible labels. A link is the saved object, including note links and pin links. **Link style** describes its paint; **Link presets** are saved styles. Use *thread* only when describing a literal visual/material property. Rename `Thread presets`, `Thread actions`, and misleading tips in both `lang/en.json` and `lang/ru.json`. Internal symbols can retain `thread` where they represent stroke geometry.
- All icon-only controls need a concise visible tooltip and accessible name. Distinguish action (Add image, Delete) from state (Auto on, Pins only, selected preset). Show active state by fill/border and `aria-pressed`/`aria-checked`, not color alone. Keyboard focus gets its own visible ring. Disabled controls retain a readable label and reason.
- Popovers use `--jn-ap-panel`, `--jn-ap-text`, `--jn-ap-muted-text`, `--jn-ap-border`, `--jn-ap-accent`, `--jn-ap-control`, and semantic tokens inherited from their explicitly bound Journalinator root. Body-mounted owned surfaces must call `bindOwnedAppearanceRoot` or equivalent; no `document.body` recoloring. Give previews an explicit contrasting tile/background so dark pin/stamp assets stay visible in dark themes. Do not use a theme-dependent `var()` without a fallback on a detached root.
- Minimum usable pointer target: 32 px for small toolbar controls; menu option rows about 36–44 px. Menu text 12–13 px minimum, no clipped preset names. Prefer one vertical reading column for choices and controls; use a second column only for a real large editor. A selected style is visible immediately on the actual note/link/pin or canvas.
- One menu open at a time within a toolbar. Escape closes a clean menu and restores focus to its trigger. Outside click closes it; a pending write keeps visible progress and error feedback. Avoid a popup that traps the user because an implicit draft is dirty. Rerenders preserve open menu, focused control, scroll offset and pointer anchor where possible; a write failure keeps values visible and retryable.
- Responsive rule: menus fit inside the app viewport with an 8 px margin and a bounded height. Their scroll area is the content list, not the header or footer. At narrow widths, stack fields vertically. Prevent horizontal overflow and clipped translated menus. Do not silently compress a four-column grid to unreadable labels.

## 1. Top panel and canvas picker

### Keep

Player indicator, Search, Label, Filters, Send, and Fit keep their existing behavior. Fit may display its existing All/Selection contextual label. Review their labels and icons at the final terminology pass, without changing their semantics.

### Private canvas rename

The current view picker renders Rename only when `privatePage` is truthy and the user reports losing the action. Make Rename available for an existing owned private workspace in its picker regardless of transient page loading/rerender state. Keep the owner/admin permission checks and `privateStore.rename` path. If no workspace exists, show Create rather than a dead Rename. Preserve focus and the current view after rename. Test shared/private switching and a rerender while the picker is open.

### New note split control

One visually joined control: main action about two thirds of the width; chevron/picker about one third. The main action immediately creates the currently chosen creation entry at the existing viewport-centered placement point, using the existing atomic shared/private creation paths and edit lease. The chevron only chooses the default for future notes. No sample-card editor, Save, or Delete in this dropdown.

Picker order: **Registered types** first, then **My appearance presets**, grouped under their registered creation type. Each row shows a schematic structural preview, title and selected marker. The built-ins are Blank, Document and Profile. Show third-party creation entries only when they provide an explicit creation seed/contract; a `note-renderer` definition alone describes paint and does not generate valid content. Add a small app-level creation-entry registry (separate from the canonical appearance registry) with immutable validated metadata: stable id, label/description, renderer id, seed body/layout/template metadata, and schematic preview descriptor. Built-ins register through the same seam. Third-party entries must be registered before the menu opens; reject duplicates, invalid IDs, oversized seeds and renderer IDs absent from `appearance.definitions`. Do not execute arbitrary HTML from providers. Do not create an empty Profile merely by selecting its renderer.

A personal note preset stores appearance only, attached to one creation-entry id. Extend the version-1 preset envelope backward-compatibly with an optional, validated **top-level** `creationTypeId` string, permitted only when `values.note` exists. Keep `values.note` a canonical NoteSettings object and keep existing `{version:1,id,label,values,unset}` presets valid. A new preset's creation type must resolve to a registered creation entry when saved; a missing entry in an older saved preset remains readable with a diagnostic. Do **not** put content, layout geometry or executable callbacks in a preset. Existing presets without `creationTypeId` remain readable but do not appear in a template-specific creation group until associated explicitly. Applying a preset copies its NoteSettings into the new note's initial appearance payload once, without post-create writes; it must not overwrite the template's seed content or slot metadata. The selected creation entry/preset is a viewer preference; retain it across app rerenders and shared/private switches. If its provider disappears, show an unavailable selected row and block creation with a clear notice rather than silently making a different type.

Record the originating creation-entry id on new shared and private notes as optional, validated note metadata outside the appearance envelope (for example `system.creationTypeId`). It is provenance for grouping future appearance presets, not a renderer selector or content field. Keep the existing built-in `system.template` slot markers unchanged; they do not support arbitrary third-party IDs, and Blank currently has no template metadata. For an older note without creation provenance, use its valid built-in `template.id`; otherwise associate its saved appearance with Blank. Never guess a type from current Auto output. Extend shared/private create, copy and serialization paths together, accepting old notes with no new field and keeping the field through later edits.

Suggested split control and picker geometry (structural example, with localized labels and schematic art supplied by the registry):

```html
<div class="jn-split-tool" role="group" aria-label="New note">
  <button type="button" class="jn-split-main" aria-label="Create Document note">New note</button>
  <button type="button" class="jn-split-more" aria-haspopup="menu"
          aria-expanded="false" aria-label="Choose note type">▾</button>
</div>
<div class="jn-creation-menu" role="menu" aria-label="Choose note type">
  <div class="jn-menu-heading">Registered types</div>
  <button type="button" role="menuitemradio" aria-checked="true" class="jn-preview-row">
    <span class="jn-type-scheme" aria-hidden="true">… heading, ruled lines …</span>
    <span class="jn-preview-title">Document</span><span class="jn-check" aria-hidden="true">✓</span>
  </button>
  <div class="jn-menu-heading">My appearance presets</div>
  <div class="jn-menu-subheading">Document</div>
  <button type="button" role="menuitemradio" aria-checked="false" class="jn-preview-row">…</button>
</div>
```

```css
.jn-split-tool { display: grid; grid-template-columns: minmax(0, 2fr) minmax(32px, 1fr); }
.jn-split-main { border-radius: 6px 0 0 6px; }
.jn-split-more { border-radius: 0 6px 6px 0; border-inline-start: 1px solid var(--jn-ap-border); }
.jn-creation-menu { width: clamp(280px, 27vw, 360px); max-height: min(70vh, 560px); overflow-y: auto; }
.jn-preview-row { display: grid; grid-template-columns: 56px minmax(0, 1fr) 18px;
  align-items: center; gap: 10px; min-height: 52px; width: 100%; text-align: start; }
.jn-type-scheme { width: 56px; height: 38px; overflow: hidden; }
```

These classes express proportion and reading order, not a requirement to copy literal DOM. Render schematic art in owned DOM/SVG with safe text; let theme tokens supply actual colors.

### Pin split control

Use the same joined 2:1 geometry. Main area toggles pin placement with the chosen future style. The chevron opens one Pin appearance dropdown. Registered pin types with large legible previews appear first, personal saved pin appearances second. Selecting an appearance with no pin selected sets the viewer's `placement.pin` default. With selected pins it applies to those pins, preserving the future default. Show a small context label: **For new pins** or **For N selected pins**. No separate Default pin appearance toolbar button.

Under the appearance list, use a separate **Color** row with player swatches and **Use creator color**. Color follows the same context rule as appearance. Highlight selection using ring plus check/pressed state; keep readable player name tooltips. Beneath it, show **Save selected pin as preset** only for exactly one selected pin; a compact name prompt persists a personal `{values:{pin:...}}` preset. Custom rows have an overflow action for Rename/Delete, never a bare unexplained cross. Removing a preset never restyles existing pins. Missing registered art remains a diagnostic row and retains the saved ID.

### Link style picker

Top-panel Link style is selection-only. Each built-in and personal preset row shows a miniature link rendered with the same `renderLink` adapter used by the board plus its name. Include material, primary/accent colors, thickness, pattern and ends in the preview; constrain Hang in a short sample curve. Highlight the current future-link look. Selecting copies that style to viewer placement/pen once. Remove save form, delete cross, and long usage tip from the picker. Do not duplicate the link editor here.

### Selection mode

Add a compact selection-mode control near Filters: **All** and **Pins only**. In Pins only, show a nested **Exclude main pins** toggle (off by default). The filter applies to click and box selection, including attached note anchors and note-owned board pins. A pin selection item is its stable pin ref; selecting it must not select its owning note or open that note's editor. Main pins are selectable and styleable but cannot be directly deleted or disabled. Preserve additive selection and a clear selected count. Switching mode clears incompatible selected object kinds and any armed link/pin gesture. Pin tool placement/link gesture and selection mode have explicit precedence: activating placement ends Pins-only mode; selecting Pins-only ends placement and its preview. A click never both selects and starts a link.

Dragging an attached pin moves its owning note, keeping the pin's normalized position relative to that note. This applies to main and removable attached pins. A free pin moves independently. A group drag deduplicates owners: two selected pins on one note move that note once; selected free pins move by the same world delta. Reject a whole group move if any affected note is locked/read-only or changes revision; do not move the allowed subset. Connected links follow their endpoints; do not convert an attached pin to a free pin merely because its handle was dragged. Shared and private paths must agree.

Delete on a selection containing removable and main pins prompts: **Delete N removable pins? M main pins will stay. K connected links will also be removed.** Confirm removes all removable pins and their affected links once; Cancel makes no write. A main-only selection leaves Delete disabled/no-op with a clear reason. Never fall through to deleting the owning note or a hovered pin. Check all affected ownership/leases and revisions before a bulk write; reject the whole transaction on conflict. Preserve existing undo semantics, or add one grouped undo entry for the full operation; never claim partial success as complete.

The note's main pin is no longer disableable. Remove the visible toggle/command and do not offer disabling through another UI path. Keep compatibility reading of saved `mainPinEnabled:false` values, with a safe non-destructive projection; do not rewrite old notes automatically. Keep API permission and link endpoint invariants. Retire the public disable command only if no existing internal caller requires it, after targeted tests. **Do not convert a main-pin Delete into a disable action.**

### Appearance menu

Keep an anchored toolbar menu, sized to fit contents (roughly 380–480 px preferred, bounded by viewport), not a full-screen app or the current 680 px editor with a fixed 220 px rail. Tabs **Interface** and **Canvas** stay at top. Under tabs, a thin utility row contains the tab's own scene-color toggle, **New preset**, and a notification button with a count/dot only when needed. The active preset row is highlighted. Built-ins have a lock icon and can be selected but not edited. Personal edits save and apply immediately. Remove the duplicate effective-token strip and the Revert/Reset defaults/Cancel/Save footer. Use last persisted value for recovery on rejected writes and an inline retry/error state. New copies the effective active look; if scene color is on, copy the scene-derived effective look. New does not mutate the built-in. Double-click (or explicit Rename action for touch/keyboard) renames a personal preset. Custom row overflow holds Delete with confirmation. No invisible gesture-only action.

**Interface tab.** List Dark, Light and personal looks in one vertical column. Each row: name left, compact palette squares right, using labeled role tooltips with effective hex. A custom square click opens a small anchored color editor (native picker + hex field, role title, Done/close) within viewport; changed colors paint live and autosave to the personal preset and selected viewer interface via `settings.apply` with expected revision. Undo/Redo controls for color edits live with that editor, bounded to the open editing session; undo also writes the restored value. Scene-color toggle is an icon/switch with tooltip; while active, other looks are dimmed but readable, and a click turns scene color off before selecting the clicked look. Contrast adjustment and missing palette information live behind the notification button, with short human-readable messages; do not show a full-width technical banner. Keep source diagnostics available, never hide failures. Players following GM see the existing compact Follow GM switch and no personal editor; GMs keep shared publication behavior.

**Canvas tab.** List built-in backgrounds and personal looks with name and a roughly 48×32 preview tile of the effective color or image, not four tiny role squares. Scroll only the preset list/content, not tabs. Clicking a custom row expands controls below that row; only one row expanded. Sections in order: Picture (pick Foundry asset, Clear, Tiles/Full coverage), Texture (registered texture thumbnail/name picker, import/select retained asset where supported, Scale and Strength with numeric readouts), Lighting (color well, Enable, Strength, Inner radius, Outer radius). Keep existing canonical background settings and bounds: picture mode maps to tile/cover; texture scale .05–20/strength 0–1; vignette strength/start/end 0–1 with start < end. Preserve disabled values unless existing API contract requires clearing (picture clear is explicit). The live board is the preview. **Frame** is a visible disabled section labeled “Coming soon”; no new Frame editor or writes from this menu in 0.11.1. Existing saved frame data remains intact and continues to render. Scene color replaces only the effective base color, preserving picture/texture/lighting. Personal changes autosave and apply. GM shared and private background targets retain their existing authority rules; following GM must not erase personal choices.

Sketch markup for the compact structure (illustrative; use owned DOM and localization):

```html
<details class="jn-toolbar-dropdown journalinator-appearance">
  <summary class="jn-toolbar-icon" aria-label="Appearance">…</summary>
  <section class="jn-ap-menu" aria-label="Appearance">
    <div class="jn-ap-tabs" role="tablist">… Interface … Canvas …</div>
    <div class="jn-ap-utilities">
      <button type="button" aria-pressed="false" aria-label="Use scene colors">◉</button>
      <button type="button">New preset</button>
      <button type="button" aria-label="Appearance notices">!</button>
    </div>
    <div class="jn-ap-list" role="group">
      <button type="button" class="jn-ap-choice is-selected" aria-pressed="true">
        <span class="jn-ap-choice-title">Dark <span aria-label="Built-in, locked">🔒</span></span>
        <span class="jn-ap-choice-preview" aria-hidden="true">… role swatches …</span>
      </button>
      <div class="jn-ap-custom is-expanded">… name, preview, inline editor …</div>
    </div>
  </section>
</details>
```

Keep title and preview in distinct grid tracks (`minmax(0,1fr) auto`); never position a swatch over text. A choice row's full area is clickable. `aria-pressed` lives on the actual button, not a decorative wrapper. Focus and active look are separate states.

### Trash

Add one search field at the top of shared and private Trash. Reuse `noteMatchesQuery` and the same derived-title/body behavior as main Search, excluding untouched template placeholders. Filter rows as typed, without mutating Trash. Show “No deleted notes match” when the query has no results and “Trash is empty” only when there are no deleted notes at all. Restore and Empty Trash retain their existing permission, confirmation and revision behavior. Search focus stays in the field while results rerender.

## 2. Selected-note right panel

The note itself is the live appearance preview. Remove Edit (double-click already edits), the combined Appearance popup, and More. Send and Copy remain available through existing top-panel/keyboard routes, not this column. Replace the old top-panel future-note studio; there is no detached sample card. Direct button order:

1. **Auto** toggle. With Auto on, renderers follow syntax continuously: Blank/Plain becomes Document on a heading; a title, portrait image link and second heading form Profile; removing qualifying syntax chooses the currently fitting renderer. With Auto off, persist/freeze the last renderer Auto selected. Turning Auto back on re-evaluates current content. Do not rewrite body text. The current explicit Profile renderer requires valid title/portrait structure: when fixed Profile content becomes incomplete, keep its stored renderer selection and show the canonical readable full-Markdown fallback plus a concise incomplete-Profile notice. Never fetch a broken placeholder image. Registered third-party renderers keep the same stored selection and receive the existing readable fallback and diagnostic on failure. This changes the selected type state, not the appearance API's explicit-renderer failure contract.
2. **Material** picker with preview cards for all registered note materials, including unavailable saved selection. Use one card per row on narrow panels; show the paper color/texture and name, selected border/check. Preserve independent font and ink.
3. **Text** popover with font samples in separate full-width rows and ink color/hex well. Each font row uses its own font, enough height for two lines and a non-overlapping name. The sample sentence must not run into neighboring rows. Selection is border/check plus `aria-checked`. No horizontal compression.
4. **Effects** button with its own popover. Retain Texture, Torn edge, Tilt and Shadow settings, including Scale/Strength and seed reroll. Present groups vertically with labels, numbers and controls. Give it a bounded 300–380 px width and content scroll. Updating a value must not reset scroll to the top, close the popover, move focus, or lose the active slider drag. Use keyed DOM patching or capture/restore state around a rerender; do not rebuild the whole control column on each `input` event.
5. **Add image** opens Foundry FilePicker directly. Its upload path can take a PC file where the user's Foundry permissions allow; store only the resulting Foundry-accessible asset reference. On selection, append an image paragraph or replace the untouched Profile image slot through the existing lease/save path. Cancel does nothing. Do not show the current intermediate URL/Alt text/Insert dialog for this quick action. Alt text means a screen-reader and missing-image description; retain editable Markdown source so a user can add a meaningful description later. Never persist an OS-local path or base64 image.
6. **Stamp** picker: show artwork on a contrasting tile, large enough to recognize. Preview each stamp using the current selected ink, not a dark untinted glyph. Show color choices as circles with selected ring/check; remove the redundant rectangle color field and Set as default. Keep size and Remove stamp. A missing definition gets a readable diagnostic tile. The stamp remains a fixed bottom-right note slot and no content rewrite occurs.
7. **History** direct button, single note only.
8. **Delete** direct button, existing safeguards and confirmation.
9. **Save as preset** last, single note only. Open a small name field/prompt and persist `{values:{note:storedNoteAppearance}, creationTypeId}` through `appearance.presets.register({persist:true})`; use stored inputs, not resolved fallback colors or object geometry. List the new preset under its creation type in New note picker. If the note originated Blank and Auto later renders as Profile, it remains associated with Blank, because the preset copies appearance, not content. Duplicate names may exist; IDs are unique. Show save success/failure without closing the note selection.

Multi-note selection: Auto, Material, Text and Effects show mixed state when values differ and apply a chosen value to all selected writable notes using existing batch/lease rules. Add image, Stamp, History and Save as preset require one note. Delete keeps its multi-note confirmation. A locked note blocks the whole cosmetic batch; do not partially style an unlocked subset.

Suggested layout for the hardest popovers:

```html
<div class="jn-note-controls" role="toolbar" aria-orientation="vertical">
  <button aria-label="Auto rendering" aria-pressed="true">A</button>
  <button aria-label="Material" aria-haspopup="dialog">▧</button>
  <button aria-label="Text" aria-haspopup="dialog">T</button>
  <button aria-label="Effects" aria-haspopup="dialog">✦</button>
  <button aria-label="Add image">▣</button>
  <button aria-label="Stamp" aria-haspopup="dialog">✉</button>
  <button aria-label="History">↶</button>
  <button aria-label="Delete">⌫</button>
  <button aria-label="Save as preset">＋</button>
</div>
<div class="jn-note-popover jn-note-text-panel" role="dialog" aria-label="Text">
  <div class="jn-font-options" role="radiogroup" aria-label="Font">
    <button class="jn-font-option is-selected" role="radio" aria-checked="true">
      <span class="jn-font-sample">The quick brown fox jumps over the lazy dog.</span>
      <span class="jn-font-name">Serif</span>
    </button>
  </div>
  <label>Ink <input type="text" inputmode="text" value="#3c2b19"></label>
</div>
```

This is structural markup, not an icon prescription. Use Font Awesome assets already loaded by Foundry. Position popovers to the left of the right-edge button column when space permits, then flip/clamp into the viewport.

## 3. Selected-link and selected-pin behavior

### Link right panel

Keep existing Link presets, Color, Thickness, Hang, Material, Pattern, Ends, Actions group structure. Rename visible `Thread` nouns to `Link`. Under Link presets, add a separate **Save as preset** button for exactly one selected link. It asks for a name and persists that link's stored complete LinkSettings as a personal preset; no endpoint IDs, geometry or owner are stored. Remove New/save from inside the preset list. Keep editing/renaming/deleting personal presets in this right panel with a labeled overflow action and confirmation for Delete. Built-ins are sealed. The top Link style menu is only a picker. A link selected on either note-link or pin-link layer uses the same render and persistence path. When the Pin tool is active and no link is selected, existing pen editing can remain, but Save as preset must be disabled until a real link is selected.

### Pins

Tapping a pin only selects it; do not open the on-pin appearance popup. Selecting one or several pins and then choosing an appearance/color in the Pin tool dropdown applies it to that selection. The single-pin Save as preset action is in that dropdown. If a main pin is selected, style changes remain allowed; move drags its note; Delete stays protected. The selected-pin state must remain visible while the dropdown is open. A shared/private pin appearance write uses canonical pin target and keeps each pin reference/owner. If a batch includes a locked owner, reject all. Keep main pin author/player color semantics legible across art variants. Do not move the logical pin endpoint when switching art or changing head size.

## 4. Implementation stages and ownership

The coordinator assigns one writer per shared file at a time. A worker task names owned files, archived contract references, tests to add/update, and a completion report. A separate reviewer reads the worker diff and test evidence. Resolve findings, review the exact final diff, then coordinator commits. The below order is deliberate; do not ask workers to edit `scripts/app/journal-app.mjs`, `scripts/app/canvas.mjs`, `scripts/app/selection-bar.mjs`, `scripts/socket.mjs`, or `styles/appearance-panel.css` concurrently.

| Stage | Work | Primary files / checks |
| --- | --- | --- |
| 0 | Baseline audit, archive-doc precedence, screenshots, failing tests if any; no UI edits. | `git status`, `npm run check`, targeted baseline tests. |
| 1 | Backward-compatible creation-entry registration and note-preset association; no UI yet. | `scripts/app/creation-menu.mjs`, new registry module, `scripts/appearance/presets.mjs`/schema, focused registry/preset tests. |
| 2 | Top bar split Note/Pin, view rename, selection control shell, link picker, trash search. | `journal-app.mjs`, `creation-menu.mjs`, `pen-presets-ui.mjs`, `journal.css`, localization, top-bar/jsdom tests. |
| 3 | Pins-only selection, movement, deletion, main-pin rule, pin dropdown and presets. | `canvas.mjs`, `board-pins.mjs`, `journal-app.mjs`, `socket.mjs`, private workspace/store as needed; focused pin/lock/undo tests. One writer for socket/private data files. |
| 4 | Compact Appearance menu and autosave. Interface first, Canvas second; Frame placeholder. | `appearance-panel.mjs`, `canvas-appearance-panel.mjs`, `appearance-panel.css`, bind-root and preset tests. |
| 5 | Note right panel decomposition, Auto freeze/incomplete renderer, direct FilePicker, stamp contrast, stable Effects. | `selection-bar.mjs`, `journal-app.mjs`, `image-dialog.mjs`/picker, `appearance/render/note.mjs`, styles, localized copy, targeted tests. |
| 6 | Link right-panel Save as preset and terminology pass, cross-surface polish. | `canvas.mjs`, `pen-presets-ui.mjs`, localization, CSS, link tests. |
| 7 | Offline integration, visual structure snapshots, 0.11.1 version, packaging hygiene and documentation. | `npm test`, `npm run check`, `git diff --check`, manifest/package/changelog/README/version tests. Update `tools/package-stylized.sh` so a future module ZIP excludes `docs/appearance-api/archive/` and `docs/appearance-api/screenshots/`; statically inspect its copy/filter logic without building a release ZIP. |

The exact file assignments may shift after inspection, but preserve the one-writer rule. Commit per reviewed stage so failures can be localized. Do not commit a worker's unreviewed diff. Record stage result, test command, pass/fail, reviewer findings, commit SHA and limitations in a new `docs/appearance-api/implementation-record.md` created during implementation, **not** in the archived `09-execution-record.md`.

## 5. Acceptance checklist

- New note and Pin split controls function on shared and private canvases. Button semantics, chosen default and menu selection remain separate. Creation keeps one atomic appearance copy and the existing lease. A missing provider does not silently create a different object.
- Picker previews correspond to the actual renderer, including custom registered entries; no tiny unreadable color-only substitutes. Custom note presets are scoped to creation type and contain no note body. Link/pin previews use the canonical renderer. Missing definitions remain visible as diagnostics.
- Pins-only click and box selection include attached pins. Exclude main pins works in both paths. Dragging an attached pin moves its owner once, with correct links, locks and shared/private parity. Main pin disable UI is absent. Mixed deletion confirms counts and leaves mains; Cancel writes nothing; a conflict writes nothing.
- Appearance menu fits viewport without two cramped columns. Its tabs/utility row remain visible while content scrolls. Interface palette names/swatches never overlap. Canvas rows show a meaningful background preview. Custom edits autosave/apply, built-ins remain sealed, errors are visible, scene binding preserves manual choices, Frame reads “Coming soon” without losing existing saved data.
- Note right-panel button order matches Section 2. Font samples do not overlap. Effects stays open and still when a slider/color changes. Stamp artwork is visible on dark and light palettes; selected color is unambiguous. Direct Add image opens FilePicker and cancel never writes. Auto freeze keeps its last renderer and preserves content. Save as preset works only for one selected note and appears under the right creation type.
- Link right panel saves selected link appearance only; toolbar menu has no save/delete/tip. Visible copy consistently says Link. Trash search matches main Search. Private canvas Rename is reachable. Keyboard/focus behavior works in jsdom tests for menus, Escape, rerender, disabled and mixed states.
- No live Foundry used. All relevant offline tests pass; full suite passes at final version, including hard-coded version tests. Final `git status` lists only intended changes and the coordinator's reviewed commits. Report pixel/runtime uncertainty honestly. Do not claim screenshots prove the final implementation.

## Explicitly deferred

- Content presets (saving note body/starting fields). The current note presets save appearance only.
- New Frame editing UI. Keep existing saved Frame rendering, show “Coming soon” in Appearance.
- Publishing, release ZIP, tag, push, live Foundry/manual world testing.
