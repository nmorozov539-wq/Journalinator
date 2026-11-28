# Journalinator 0.10.1 progress ledger

Evidence ledger for WORK-ORDER-0.10.1.md. Not a specification. Work order wins on any conflict.

## Baseline (recorded before changes)

- Checkout: `/home/Riv/Documents/ChatGPT/Journalinator/mental-health`
- Branch: `mental-health`
- Baseline commit: `985a72e` (version 0.10.0)
- Working tree at start: dirty only with the intentional preparation changes already present:
  deleted `HANDOFF.md` and `handoff/note-system-update/`; modified `README.md`,
  `STYLIZED-CANVAS.md`; untracked `WORK-ORDER-0.10.1.md`. Preserved.
- Tooling: Node v26.13.0; `npm install --no-audit --no-fund` completed (65 packages).
- Baseline checks: `npm test` = 610 pass / 0 fail (~15 s); `npm run check` = pass.
- No Foundry launch/join/automation; no full-product/multiplayer/disposable-world testing.

## Fixed interface agreed for parallel work

- Content/presentation (`A`): `parseDocument(body, { selectedLayout, template })` returns
  `presentation` as `"blank" | "document" | "profile"` and `effectiveLayout` as
  `"plain" | "profile"` (profile only for a valid first-line-H1 + optional-H2 image pattern).
  `parsed.template` is the normalized minimal template metadata; `parsed.placeholderSlots`
  identifies untouched title/image/annotation slots. Text/search helpers omit untouched
  placeholder content.
- Template metadata shape (A defines exact helpers): `{ id, slots: { title, image, annotation } }`
  stored as optional `system.template`; existing notes without it get no placeholders.
- Sizing (`B`): may use `parsed.presentation`; `blank` alone may stay 220 px; `document` and
  `profile` start at 300 px and use a 190 px paper-height floor. Width cap stays 380.
- Geometry/CSS (`D`) contract with `C`: keep `.jn-card` (root, inline width/min-height) >
  `.jn-card-paper` (painted paper, fills root) and root `b.jn-card-resize`; no new wrapper.
- Interaction (`C`) owns editor/canvas/app integration and the minimal socket/private-store
  writes needed to persist template metadata. `B`/`D` do not edit app files; `A` does not edit
  app or CSS files.

## Tasks

| Task | Owner | Exclusive/allowed files | Status | Evidence |
|---|---|---|---|---|
| A content/templates | subagent A | `scripts/templates.mjs`, `scripts/document/*`, `scripts/data/note-model.mjs`, focused tests for those modules | complete | 106 focused pass; seeds exact; presentation inference; placeholders/search; template metadata/schema |
| B sizing | subagent B | `scripts/layouts/registry.mjs`, `scripts/sizing/*`, `tests/sizing.test.mjs`, focused geometry tests | complete (review fix) | 41 focused pass; Document/Profile 300/190, Blank 120, 380 cap, long untitled no compact; all-rotation pin invariance |
| C interaction integration | subagent C | `scripts/app/{editor,private-editor,canvas,journal-app,private-workspace,selection-bar,creation-menu,image-dialog,card-view,note-search}.mjs`, `scripts/editor/{toolbar,source-surface,session,socket-transport}.mjs`, minimal `scripts/socket.mjs`/`scripts/store/private-store.mjs`/`scripts/private/private-session.mjs`/`scripts/private-transfer.mjs` edits for template persistence only, `lang/{en,ru}.json`, R4/placeholder-only CSS after D, focused app/editor tests | complete (search correction applied) | 214 focused + 82 related pass; R1/A2/A5/A6/A7/A9 tests; structure-aware metadata; shared/private camera+; right-edge controls; no paper toolbar |
| D paper/geometry CSS | subagent D | `styles/*`, focused style/theme tests | complete | 46 focused pass; no note-skin grain; static Chrome fixture 300×190 / 220×120 paper==root; handle 9 px inset; board cork preserved |
| E independent review | subagent E (read-only) | none | complete | 304 focused tests pass; found private placeholder slot drop, native FilePicker outside-close, and note/pin column overlap; all three returned to C and fixed with tests |
| Coordinator finish | coordinator | version metadata, patch notes, changelog, packaging, ledger, small integration fixes | complete | 0.10.1 versions/URL; changelog; README corrected; 672/672 tests + check pass; local ZIP built and inspected |

## Review / verification log

- Baseline: all 610 Node tests and syntax check pass before 0.10.1 edits.
- Real Foundry interaction: prohibited. Pixel alignment will be marked UNVERIFIED unless an
  isolated geometry fixture can substantiate it.

## Final verification (coordinator)

- Final `npm test`: **672 pass / 0 fail** (~15.5 s).
- Final `npm run check`: **All module scripts passed syntax checks.**
- `git diff --check`: clean.
- Local package: `dist/Journalinator-v0.10.1.zip` (138 entries), module version
  `0.10.1`, download URL `.../v0.10.1/Journalinator-v0.10.1.zip`.
- SHA-256: `8272d0ce4facd05c45d52c20a072a14edf315d3511c58b06605a739f72aaddb5`
  (`dist/Journalinator-v0.10.1.zip.sha256`).
- Archive inspection: runtime module files, scripts, styles, language, assets and release docs;
  no tests, handover package, dependencies, package.json, source maps or nested dist.

## Acceptance rows

| ID | Result | Evidence |
|---|---|---|
| A1 | PASS | Pin-tool tests cover idle and in-progress right-click cancel, one external deactivation, no action/menu, preview/capture cleared, completed pin untouched, ordinary next right-drag. Protected-UI right-clicks are outside the canvas gesture and keep their own behavior. |
| A2 | PASS | Exact seeds; dimmed title/image/annotation placeholders; no image request/broken icon; click selects slot text (shared and private); replacements survive save/reload private and shared; placeholder title/annotation excluded from search; authored exact-seed text remains authored after marker clear; metadata persists through create/save/private/clipboard/transfer; old notes gain nothing. |
| A3 | PASS | Parser tests cover Blank → H1 → image/H2 → document/profile with no Layout action, blank-line tolerance, malformed fallback preserving source. |
| A4 | PASS for numeric/DOM contract; physical pixel alignment UNVERIFIED | Sizing tests: Blank compact eligible only when empty/short; Document/Profile 300/190, 380 cap, vertical growth, manual/Auto, pin invariance at all rotations. jsdom/CSS fixture: paper fills root, 2px/3px outline, handle at 9 px inset. Isolated static Chrome measurement: root and paper both 300×190 or 220×120, deltas 0. |
| A5 | PASS | Outside left-click saves/closes/releases; controls/popovers/image dialog/native `#file-picker` do not close; IME guard; failed save keeps editor and draft; shared/private lease paths. |
| A6 | PASS | No paper toolbar/Add title ghost/Done/Layout in editor; right-edge column has accessible Edit, Add image, Appearance, Size/Auto, More; column stays while editing; hidden while pin tool arms so pen column is not covered. |
| A7 | PASS | Captured-selection insertion, cancel restores selection, untouched profile image slot replacement, outside append, private denied save preserves body, OS/blob paths rejected; shared outside path uses short lease + save. Native picker and real upload permissions UNVERIFIED at runtime. |
| A8 | PASS | Static CSS audit: no note-skin `--jn-sc-grain`/`grain.svg`; cork board, vignette, paper colour/corners/shadows, decorative user background and stamp ink retained. |
| A9 | PASS | Shared/private persistence and lease suites pass; pin/link regression suites pass; link column/materials/hang unchanged. |
| A10 | PASS | `module.json`/`package.json` 0.10.1; download URL v0.10.1; changelog/patch notes current; ZIP inspected with checksum and no tests/handover/deps. |

## Remaining limitations (honest)

- No Foundry launch/join/control, real GM/player session, disposable world, multiplayer matrix,
  browser automation against Foundry, stress run or deployment. No real-upload permission test.
- Physical pixel alignment was checked only in an isolated static Chrome fixture with the real
  CSS/DOM, not in Foundry. Rotated/torn silhouette alignment and actual outline pixels are
  UNVERIFIED. No claim of full visual verification.
- Native Foundry FilePicker and real focus/stacking behavior are simulated with DOM fixtures.
- `README.md` in the ZIP links to the implementation work order, which the package script does
  not ship; this is a documentation-link artifact of the development branch, not a runtime defect.
- No full-product runtime/multiplayer success is claimed from mocks.
