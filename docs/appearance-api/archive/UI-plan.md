# Appearance UI implementation plan

Status: first implementation complete through UI Stage 7 on `appearance-api`.
Execution evidence and remaining limitations are recorded in `09-execution-record.md`
and `11-handoff.md`.

This document is the authoritative design and cutover plan for the UI phase that
follows the appearance API delivery. It records the agreed interaction model,
per-domain controls, API gaps, and the implementation order. Where this document
and `08-ui-map.md` disagree, this document records the newer decision.
`08-ui-map.md` remains the inventory of required controls.

## Scope and constraints

- **Full cutover.** The new controls write canonical appearance settings and the
  live surfaces paint from the new resolver. There is no parallel legacy paint
  path once a domain cuts over.
- **No legacy data migration.** No existing journal needs preserving. Compatibility
  fields do not need reconciliation logic; they may be removed as each consumer
  moves to canonical appearance. Do not design timestamp guesses or migration
  passes.
- **Branch:** `appearance-api` only.
- **No live Foundry.** Design and verification use Node, jsdom and the existing
  fake Foundry harness. No Foundry process, world, socket client or macro.
- **Private parity.** Shared and private canvases cut over together and use the
  same adapters/renderers; only the storage target differs.
- **Visual language:** Foundry-native and compact. Exact spacing, iconography and
  localization copy remain implementation details.

## Global model

### Entry point and ownership

- The existing toolbar theme/palette button becomes the **Appearance** button.
- Appearance has **two tabs at the very top**: **Interface** and **Canvas**.
- Appearance is the home only for things without another home:
  - **Interface** - general application colors.
  - **Canvas** - board background, picture, texture, frame and lighting.
- Everything with a natural home stays there:
  - Note appearance, note material, note effects and note stamp: note controls.
  - Link material and per-link appearance: link inspector and pen.
  - Pin style and per-pin appearance: pin controls.
  - Stamp artwork/ink/size: stamp picker.
  - Creation defaults: creation menus and per-type tool menus.
- Presets live inside the menu/section of the thing they style. There is no
  global preset library screen.

### Panel form

- Anchored dropdown panel opened from the Appearance toolbar button.
- Both tabs share one layout: **editor on the left, preset rail on the right**.
- Footer actions are per tab. Switching tabs with unsaved edits prompts.
- Dismissing with unsaved edits is blocked: outside click does nothing, Escape asks
  "Discard changes?" with **Discard** / **Keep editing**.
- **Revert** restores the active copy to its last saved state. A separate
  **Reset defaults** restores the shipped default composition.

### Follow GM

- Players see one compact **Follow GM appearance** switch, with a tooltip only.
- While following, the Interface and Canvas tabs are fully hidden. The switch is
  the whole panel.
- GMs never see the Follow switch and see no "shared" badge. They see Interface
  and Canvas controls only.
- Turning Follow off restores the player's retained personal choices. It never
  resets them.
- API gap: the current API publishes a GM shared **background** but has no shared
  **interface** target or snapshot. The single Follow switch requires a
  GM-published shared interface snapshot analogous to `appearanceSceneSnapshot`,
  plus a viewer-level follow flag.

## Interface section

### Player-facing scope

- Players do not freely edit interface colors.
- Base state exposes two things:
  1. A named theme dropdown (Dark/Light; names are player-facing).
  2. A toggle to use the palette extracted from the current scene/background.
- Theme selection is primarily code-facing so definitions can change later.
- Built-in Light and Dark themes are sealed and cannot be edited.

### Scene palette state

- When the scene-palette toggle is on:
  - the theme dropdown is hidden;
  - the section shows the toggle-off control, the preset rail and the extracted
    role colors;
  - **Scene** is a temporary source shown above **My looks**;
  - roles driven by the scene are read-only.
- Turning it off returns to the last selected look.
- Palette status sits inline next to the toggle:
  `Scene: Harbor · ready`, `Loading…`, `Last good palette`,
  `Scene colors unavailable — using fallback`.

### Saved looks

- **New** always copies the currently effective look:
  - the scene-derived look when scene hookup is on;
  - otherwise a copy of the selected Dark/Light/preset.
- The new copy is auto-named, selected immediately and editable. Names can be
  renamed inline.
- The preset rail is a vertical list on the right. Each entry shows its title and
  **two rows of role color squares**; the selected entry is highlighted.
- Base Light/Dark entries are pinned and visibly sealed.
- Editing colors paints live in the interface but requires explicit **Save** /
  **Cancel**. The panel does not close until one is pressed.
- A saved look stores a complete interface preset: effective roles, semantic
  colors and mode.

### Role layout

- Grouped two-column wells:
  - Surfaces: Base, Panel, Raised, Control.
  - Text and edges: Text, Muted, Border, Accent.
  - Semantic: Success, Warning, Danger, Private workspace.
- Effective preview is a **token strip only**: effective swatches with labels.
  No component mock, no contrast table.
- Contrast warnings appear in the tab's inline warning strip, naming the role and
  surface.

## Canvas section

### Structure

- Canvas is the second top-level tab.
- Same two-column layout as Interface: editor left, preset rail right.
- Canvas has its own preset rail with the same **New** semantics: built-in looks
  are sealed, New copies the current canvas look into an editable personal preset,
  and edits paint live until Save/Cancel.
- Canvas rail entries show a title and **one row** of representative squares
  (base color, texture, picture, frame/lighting cue).
- No accordions. All groups are open.
- The live board is the preview.

### Editor contents

- **Scene hookup toggle.** Binding replaces only the effective **base color** with
  the extracted `canvas` role. Texture, picture, frame and lighting stay as
  configured.
- **Base color** using the shared color control.
- **Texture**:
  - dropdown with thumbnail preview, listing all registered textures;
  - an unavailable saved selection is a retained diagnostic row;
  - Scale and Strength sliders inline under the picker;
  - disabling keeps the selection but paints nothing.
- **Picture**:
  - enable switch; loading/loaded icon and preview;
  - two modes: **Tiles** and **Full coverage**;
  - clicking the preview opens Foundry FilePicker; a small remove action clears it;
  - disabling clears the asset reference;
  - scale, crop, brightness, tint and texture overlay are **deliberately omitted
    in v1**.
- **Frame** (placed after Lighting):
  - enable switch and a dropdown of registered frame definitions plus **Custom**;
  - mini frame diagram with selectable Top/Right/Bottom/Left sides;
  - one shared edge editor for the selected side: Type (Empty/Solid/Image),
    Thickness, Color, Image and Fit (Stretch/Repeat/Fit);
  - four corner thumbnail slots (TL/TR/BL/BR), click to pick, x to clear;
  - Corner ownership segmented control: Horizontal / Vertical.
- **Lighting**:
  - enable;
  - vignette color well;
  - Strength, Start and End as separate sliders;
  - "Warm highlight" checkbox row;
  - disabling keeps all values and paints neither layer.
- Section **Reset** and **Reset defaults** follow the global panel commit rules.

## Note appearance section

Home: the existing note appearance popover in the selected-note control column.

- This is **not** a note editor and does not set up note types or presets.
- Every change is immediately visible on the selected note(s).
- No note look presets.
- Multi-note selection edits all selected notes using common/mixed values. Rows
  show a mixed state when values differ; changing a row applies to every selected
  note.
- Controls:
  - **Type**: a button that extends to the left and opens a structural preview of
    all registered note types (renderers).
    - Each card shows a structural wireframe, name and one-line description.
    - An unavailable saved renderer appears as a diagnostic card.
    - Auto expands to a reorderable list of enabled auto renderers with
      checkboxes and up/down controls.
    - Selection applies immediately on click.
  - **Material**: paper swatch cards only (Cream, Amber, Parchment and registered
    note materials), with names.
  - **Ink**: a small shared color well under Material.
  - **Font**: vertical radio-style list, each row rendering a sample sentence in
    that font.
  - Material and Font are independent: choosing a paper writes explicit color
    overrides and does not reset the chosen font; choosing a font does not reset
    the paper.
  - **Effects**: a nested popover opening to the left, with its own Done.
    - Texture: enable, thumbnail dropdown, Scale and Strength.
    - Torn edge: enable + Amount. Torn is the only edge shape exposed for now;
      no torn means the rectangle edge.
    - Tilt: enable + Amplitude; the seed is shown and can be re-rolled.
    - Shadow: enable + definition dropdown (Paper or any registered shadow).
    - All changes apply to the note immediately.
  - **Image**: omitted. Notes do not get a background-image control.

## Link appearance section

Home: the selected-link right-edge icon column and its popovers, plus the pen
menu for future-link defaults.

- Keep the per-group icon column: Presets, Color, Thickness, Hang, Material,
  Pattern, Ends, Actions.
- Selected threads repaint immediately; the pen previews while drawing.
- **Material**: radio list with a small rendered thread sample per registered
  material, plus an unavailable diagnostic row.
- **Thickness** and **Hang**: separate group popovers with sliders and numeric
  readouts. Thickness `0.8–5`; Hang `0–0.25` shown as a percentage.
- **Colors**: primary and secondary use the shared color control, not fixed
  link1/link2/link3 slots.
- **Pattern** and **Ends** keep their current segmented/select behavior.
- **Presets**: built-ins (Fine, Standard, Double) are sealed. **New** copies the
  current thread look into a personal preset. Rail rows show a small thread
  sample in that preset's material and colors.
- The same controls drive note links, pin links and the pen.

## Pin appearance section

Home: per-pin controls on the selected pin, plus a future-pin default on the pin
tool.

- Selecting a pin opens a small popover anchored to it.
- **Style**: a grid of live pin previews for every registered pin definition,
  with names as tooltips and an unavailable diagnostic entry.
- **Color**: a row of player color swatches plus **Use creator color**; the pin
  preview updates live. Choosing a player writes `playerId`.
- The future-pin default lives in the pin tool menu: default Style and Color.
  New pins copy those once and then remain independently editable.
- Artwork size/attachment come from the pin definition, not a per-pin stored
  field. Anchor identity never changes.

## Stamp appearance section

Home: the stamp button inside note editing, as today.

- Artwork picker stays the current grid of stamp thumbnails; no new browse
  surface.
- Ink uses the shared color well/popover with built-in swatches.
- Size is an `8–512` slider with numeric readout, default `108`.
- The corner picker is removed for new stamps: canonical stamps use the fixed
  bottom-right slot. Legacy stamps keep their stored corner visually until
  edited, with no corner control shown.
- **Remove stamp** is available in the picker.
- A saved-but-missing stamp definition shows a warning tile and is not painted;
  the stored ID is retained.

## Creation defaults

Home: the creation menu and the per-type tool menus.

- **Links**: the pen menu is the future-link default.
- **Pins**: the pin tool menu is the future-pin default.
- **Stamps**: a **Set as default** action in the stamp picker stores the current
  artwork/ink/size as the future-stamp default; new stamps copy it once.
- **Notes**: a default *appearance* (paper, ink, font, effects) exists separately
  from the Blank/Document/Profile *content* templates.
  - The top-panel **New note** button is a split control: the main button opens
    the creation menu, a small dropdown arrow opens the default appearance editor.
  - Editing reuses the compact note controls on a sample card.

## Shared color control

Used by Interface, Canvas, notes, links, pins and stamps.

- Compact labeled color well; clicking opens a small popover.
- Popover contains:
  - native color picker;
  - editable hex field;
  - one row of built-in registry swatches.
- Only built-in registry swatches are offered; no scene or saved-look swatches in
  this control.
- Contrast failures are warned at pick time, but the selection is still allowed.
  The resolver's effective color remains authoritative.

## Diagnostics and live state

- Section-level warnings appear as an inline strip at the top of the affected tab,
  naming the affected control. Pickers also keep their unavailable-row marker.
- Commit model:
  - **Interface and Canvas**: drafts with per-tab Save/Cancel.
  - **Notes, links, pins and stamps**: immediate writes, because the object is the
    preview.
- If a remote/shared change arrives while a draft is open, the draft is kept and
  a `Shared look updated — Reload` action appears. Reload discards the draft only
  after confirmation.
- Missing definitions or assets never silently replace the stored selection.
- Palettes keep the last-good result while loading; a terminal failure falls back
  through scene color to configured/manual values with a visible status.

## API gaps and contract changes

1. **Shared interface publication.** Add a world snapshot analogous to
   `appearanceSceneSnapshot`: version, revision, source, publisher, authority
   epoch, status and resolved interface palette/roles. Only the active GM
   publishes. Players consume the persisted snapshot and retain the last good one.
2. **Shared interface target.** Extend targets/permissions so the GM can edit the
   shared interface and players can resolve it when following.
3. **Viewer follow flag.** The single Follow switch needs a viewer-level flag that
   covers both shared background and shared interface. The existing
   `backgroundMode` is background-only; add a master follow setting or expand the
   viewer values shape.
4. **Preset storage.** Saved interface and canvas looks use the existing preset
   library scoped to the personal viewer or shared target.
5. **No-legacy cleanup.** With no journals to preserve, legacy appearance fields
   (`boardTheme`, custom theme picker path, note skin/layout cosmetic fields,
   link slot colors, pin attachment style, stamp label corners) can be retired
   domain by domain after their canonical consumer lands. Do not add
   reconciliation code.

## Implementation stages

Each stage is independently reviewable and must keep existing body saves, leases,
private isolation, history, routing, anchors and undo behavior.

### Stage 0 - Contracts and shared publication

- Add the shared interface snapshot/target and viewer follow flag.
- Extend schema, adapters, resolver, runtime hooks and subscriptions.
- Add offline tests for GM authority, follower resolution, no-GM retention and
  permission denial.
- No visual change yet.

### Stage 1 - Interface paint and Appearance shell

- Build the anchored Appearance panel with tabs, Follow switch, draft state,
  preset rail, role wells, color control and token strip.
- Bind `--jn-ap-*` tokens to the JournalApp root and every Journalinator-owned
  dialog/popover root. Never bind `document.body` or Foundry-native surfaces.
- CSS strategy: make `--jn-ap-*` the single source; define a compatibility block
  mapping legacy `--jn-*` consumers to the new tokens while component rules are
  migrated. Remove the compatibility block once all consumers move.
- Split `applyTheme` so it no longer owns interface colors. Keep any remaining
  structural flags until their consumers are migrated.
- Tests: token emission, contrast diagnostics, follow switch, draft Save/Cancel,
  blocked close, remote-change hold, dialog root binding/disposal.

### Stage 2 - Canvas paint and Canvas tab

- Replace the canvas background CSS layers with the background resolver and
  `renderBackground` commands: base color, texture, picture, lighting, frame.
- Preserve world-anchored tile phase and pan/zoom behavior; frame is screen-space
  and `pointer-events: none`; cover ignores pan.
- Apply the same adapter to the private workspace canvas.
- Add scene-color binding and palette status.
- Build the Canvas tab, preset rail and all editor groups.
- Tests: layer order, texture phase, cover geometry, frame edge/corner ownership,
  input transparency, private parity, draft behavior.

### Stage 3 - Links

- Replace the shared thread renderer with `renderLink` for note links, pin links
  and the draw preview.
- Preserve hit paths, selection, masks, fade, route waypoints, endpoints and undo.
- Replace the link inspector's fixed materials/colors with registry choices and
  the shared color control; add full-look presets and the pen default.
- Tests: identical style for both link kinds and preview, patterns/ends, missing
  material fallback, hit geometry unchanged.

### Stage 4 - Pins

- Resolve and render pins per pinned definition, with player color.
- Keep anchor references and saved coordinates unchanged; hit target stays at
  least 20 screen px and independent of artwork size.
- Add the anchored pin popover and pin tool default menu.
- Tests: player color precedence, deleted/unknown player fallback, missing
  definition fallback, free and attached pins.

### Stage 5 - Stamps

- Introduce the canonical note stamp slot and renderer; preserve legacy visual
  corner until edited.
- Replace the fixed color/corner picker with ink well, size slider, remove and
  unavailable state; remove corner control.
- Keep stamps out of note measurement.
- Tests: fixed slot offsets, ink mask, size anchoring, missing definition,
  remove, legacy corner display.

### Stage 6 - Notes

- Host `renderNote` in the card: renderer selection, material, texture, ink, font,
  edge, tilt and shadow.
- Keep the in-place Markdown editor and its mirrored source surface; renderer
  changes must not rewrite Markdown.
- Preserve measurement invariants: rendered content drives measurement; auto and
  manual sizing; main pin fixed; paper, hit area, selection outline and resize
  handle share one rectangle.
- Add the Type/Font/Material/Ink/Effects popover and Auto order list.
- Tests: editing/caret alignment, unsupported renderer fallback, auto-size,
  long-note readability, multi-select mixed values, missing assets.

### Stage 7 - Creation defaults, diagnostics and cleanup

- Split the New note button; add the default appearance editor.
- Apply `viewer.placement` defaults once at creation for note, link, pin and
  stamp; never restyle existing objects.
- Add the stamp default action and warning strips.
- Remove superseded legacy controls, settings and CSS consumers.
- Run the full offline suite and syntax check.

## Verification policy

- Node test runner, jsdom, fake Foundry harness and injected image/measurement
  fakes only.
- No live Foundry and no claim that offline tests certify browser pixels, CORS
  readability, real font metrics or native Foundry internals.
- Each stage needs focused tests plus the existing relevant suites before
  approval. Final acceptance runs the full suite and syntax check.
- Record any remaining visual uncertainty in the execution record instead of
  launching Foundry.

## Deferred implementation details

These do not block design and are chosen during implementation:

- Exact panel width, spacing and responsive fallback.
- Icon choice, labels and localization keys.
- Whether the Interface rail needs a scrollbar at small window heights.
- Focus-order and screen-reader details for the color popover, preset rail and
  frame diagram.
- Performance budgets for live preview during slider drags.

## Element tracker

| Element | Status | Decision |
| --- | --- | --- |
| Appearance entry point | decided | Replaces the theme button |
| Panel form | decided | Anchored dropdown, top tabs, two columns |
| Follow GM switch | decided | Compact + tooltip; hidden sections; GM sees none |
| Interface base state | decided | Named Dark/Light + scene palette toggle |
| Interface preset rail | decided | Right rail; New copies current; two color rows |
| Interface role layout | decided | Grouped two-column wells |
| Interface preview | decided | Token strip only |
| Shared color control | decided | Well + popover; built-in swatches only |
| Canvas structure | decided | Editor left / rail right; no accordions |
| Canvas picture | decided | Enable + Tiles/Cover; adjustments omitted; disable clears |
| Canvas texture | decided | Thumbnail dropdown; scale + strength; off keeps |
| Canvas frame | decided | Diagram + shared edge editor; corners; owner |
| Canvas lighting | decided | Color + three sliders + highlight; off keeps |
| Canvas scene binding | decided | Base color only |
| Panel commit state | decided | Per-tab Save/Cancel; blocked close; revert/defaults |
| GM shared badge | decided | None |
| Note appearance | decided | Type / Material / Ink / Font / Effects; no presets |
| Note type picker | decided | Wireframe cards; Auto order; immediate |
| Note effects | decided | Nested popover; texture/torn/tilt/shadow; immediate |
| Link appearance | decided | Icon groups; full-look presets; shared color wells |
| Link controls | decided | Material samples; sliders; live thread preview |
| Pin appearance | decided | Anchored popover; preview grid; player swatches |
| Stamp appearance | decided | Current grid; ink well + size; fixed corner; remove |
| Creation defaults | decided | Split New note arrow; pen/pin/stamp defaults |
| Diagnostics | decided | Inline tab strip; palette status inline |
| Live preview/commit | decided | Draft for Interface/Canvas; immediate for objects |
| Cutover order | decided | Foundation, links, pins, stamps, notes |
| Legacy data | decided | No migration; compatibility not required |
| CSS strategy | decided | `--jn-ap-*` authority with temporary legacy aliases |
| Private parity | decided | Same cutover as shared |
