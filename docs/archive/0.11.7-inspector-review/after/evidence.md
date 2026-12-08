# 0.11.7 inspector corrections — Foundry v14 verification

Date: 2026-12-03. Host: Foundry VTT v14 build 367, `PF2e Setup World`, joined as
`Gamemaster` (GM). The module is the symlinked working tree at
`/home/Riv/foundry-v14-data/Data/modules/fvtt-journalinator`.

The client was joined from the local Electron client with a 1600 × 1000 CSS viewport
(devicePixelRatio 1.5). The Journalinator window was set to 1000 × 700 CSS for the main
captures and 720 × 560 CSS for the small-window capture. No campaign document was edited,
no note was moved or resized, and no chat message was sent.

## Captures

- `after/01-note-selected.png` — selected note; the canvas wood continues under the right
  rail, the canvas Undo/Redo pair stays at the top right, and no inspector header, collapse
  handle, or extra appearance-Undo button is present.
- `after/02-note-deselected.png` — empty selection; no right-side controls at all.
- `after/03-rendering-auto.png` — Rendering menu with the labelled `Auto rendering on`
  control, a visible `Rendering type` label over the select, the resolved `Auto → Profile`
  status, and the help text. The expansion has no outer boxed panel.
- `after/04-text-font.png` — Text menu with folded group surfaces and the four built-in
  fonts. Specimen, name and tick each occupy their own grid cell; `Serif` is selected and
  all four names are readable with no overlap or clipping.
- `after/05-effects-warning.png` — Effects menu still enabled/openable, covered by the
  diagonal `Caution, unfinished part` notice. Controls remain visible around the notice.
- `after/06-link-selected.png` — selected link; the same right-edge rail geometry replaces
  the note controls and the canvas remains visible around it.
- `after/07-link-presets.png` — link presets expansion; individual row/group surfaces, no
  outer box, selected `Double` row indicated by border and fill.
- `after/08-small-window-font.png` — 720 × 560 application window with the Text/Font menu
  open. The expansion stays inside the window and has no horizontal scrollbar.
- `after/09-stamp.png` — Stamp expansion at the app edge. The stamp grid keeps its own
  scroll region; the scrollbar, ink swatches, Size row and Remove stamp action each have a
  legible surface instead of floating directly over the note.

## Measured geometry (computed CSS in the live host)

Selected note on the shared board, measured from the first left rail action and the first
right rail action:

| Property | Left action | Right note action |
| --- | --- | --- |
| width × height | 32 × 32 px | 32 × 32 px |
| min-width / min-height | 32 / 32 px | 32 / 32 px |
| padding | `0px 7px` | `0px 7px` |
| border-radius | 7 px | 7 px |
| border-width (computed) | 0.666667 px | 0.666667 px |
| display / align-items | flex / center | flex / center |
| justify-content | flex-end | center |
| glyph box | 16 × 13 px | 16 × 13 px |
| glyph center vs button center | identical (110, 179.67) | identical (770.33, 186.67) |
| column gap | 3 px | 3 px |

Additional computed checks:

- `.jn-right-inspector` background: `rgba(0, 0, 0, 0)`.
- `.jn-canvas-viewport` inset: `0px`; no `--jn-inspector-width` reservation remains.
- Right rail width: 32 px; the note rail measured 312 px tall for nine actions.
- Rendering/Text/Effects/Link expansions are 200 px wide and stay inside the app at both
  1000 px and 720 px window widths. The Text and link-preset expansions measured
  `scrollWidth === clientWidth` (no horizontal scrollbar) at 720 px; the Effects menu keeps
  only its vertical scroll region.
- Font rows: `grid-template-areas: "sample name check"`, `height: auto`, 38 px minimum,
  with the selected row keeping its accent fill (not overwritten by the per-row surface).
- Effects warning: `pointer-events: none`; an actual pointer click through the notice on the
  covered `Tilt` group toggled that group, confirming the notice does not block the menu.
- Disabled state: the unavailable Save-as-preset control shows opacity 0.5, panel background,
  line border and `cursor: not-allowed`; hover changes background/border to the accent state.
- Deselecting a note or link hides `.jn-right-inspector` completely (zero-size, `hidden`);
  reselecting restores the correct note or link context and closes stale menus.

## Limitations

- The comparison was limited to one existing shared note and its existing pin link in this
  setup world, matching the supplied rejection references.
- The Effects algorithms and 0.11.6 ranges were not re-authored; only the warning overlay was
  added. The 15 px maximum thread-thickness support is unchanged.
