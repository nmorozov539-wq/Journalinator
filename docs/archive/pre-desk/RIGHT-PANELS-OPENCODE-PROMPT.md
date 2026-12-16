# OpenCode execution prompt: right-hand panels

Implement the Journalinator right-hand panel groundwork in:

`/home/Riv/Projects/fvtt-journalinator`

Use the existing `ui-slop` branch. Read applicable AGENTS.md instructions, inspect `git status`
and existing diffs, then read these files in order:

1. `docs/RIGHT-PANELS-IMPLEMENTATION.md` — the implementation specification and resolved decisions.
2. `docs/reference/journalinator-right-panels-reference.html` — the full interactive visual and
   behavioral reference; inspect annotations, states, Dark and Light.
3. `docs/UNDO-REDO.md` and the current source/tests mapped by the specification.

The specification wins over the HTML's open questions, placeholders and old code mappings.
Implement the work through completion; do not return another plan. Use the actual current
renderers, definitions, stores, controllers, write queues and shared/private history. Demo JS
and placeholder palettes must not be ported.

The main outcomes are:

- Shared right-side popovers: max 230px wide, max min(450px, half the canvas content height),
  inside the 300px right-edge band; left-opening, clamped, internally scrolling. One open at a
  time; Esc/outside/same-trigger dismissal; no close crosses or inspector-induced canvas panning.
- Preserve our settled 32px buttons and 13px icons. The reference does not authorize making the
  columns large again. The native application title bar is outside the inspector content area.
- Separate note Auto and Type, preserve per-note Auto freezing, mixed/blocked states and extension
  renderers. Reorder the eleven controls and integrate the existing Layer controller.
- Compact note Material/Text/Save-as-preset panels; preserve Effects content.
- Real 19-stamp, four-column picker; focus/hover names; keep open while choosing art/ink/size and
  removing; use real registry swatches, real wax tinting and existing Undo. No new custom stamp
  colors or size model.
- Selected-link Thread owns thickness/hang/main dye. Shape retains pattern/ends/accent. Preserve
  Material/Presets content. Separate Delete and conditional More actions. Canonical free colors
  and legacy theme slots retain their real respective capabilities. The left link pen remains
  the only visible creation-default editor; selection edits must not change its defaults.

Read the full specification for exact Auto, Layer, history, size-preview, geometry, exception and
compatibility decisions. Do not invent a second Layer store, Markdown detector, undo system,
color model or popover positioning authority. Preserve permissions, locks, failed-write feedback,
acknowledgements, local-preview cancellation and focused input state across updates.

Work locally on this branch. Existing uncommitted work includes
`scripts/app/appearance-panel.mjs` and `tests/appearance-ui-shell.test.mjs`; preserve it and any
newer user changes. Do not reset, switch branches, create a worktree, stage, commit, bump release
versions, build a release, merge, push or publish. Do not follow the older optimization prompt's
commit/release instructions. Do not modify real live-world content to manufacture test cases.

Follow the implementation sequence in the specification. Extend relevant behavioral regressions,
run targeted suites, then `npm test` and `npm run check`. Check whitespace while respecting the
repository's existing line endings. Use real browser measurements for layout; jsdom does not
establish rendered dimensions. Exercise reference states and shared/Private differences where
an authorized test fixture is available. If live testing is unavailable, state exactly what
remains unverified; never claim it was done.

Maintain `docs/RIGHT-PANELS-IMPLEMENTATION-REPORT.md` with the final behavior, changed files,
validation commands/results, screenshots/measured bounds, deviations and remaining checks.
Before finishing, inspect the diff for accidental feature loss, stale selection writes, duplicate
controls, canvas movement, hard-coded interface colors and unrelated edits.

Leave the working tree ready for Codex and the maintainer to review and visually polish. Report
completion, test results, limitations, report path and git status. No commit or publication.
