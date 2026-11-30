# Coordinator execution record

## Planner record

- Date: 2026-11-29.
- Actual checkout: /home/Riv/Projects/fvtt-journalinator.
- Audited branch: main.
- Audited HEAD: 554de2dc13babd54c39da97f4b1ed6563d977eb1.
- Existing dirty work: recorded in 01-code-audit.md; preserved.
- Existing offline suite: 704/704 pass, zero skips/failures, about 12.9 seconds.
- Existing syntax check: pass.
- No Foundry session launched or connected.
- Document verification: 12 expected Markdown files present; UTF-8, code fences, internal document references, final newlines and whitespace checked.
- Plan delivered as uncommitted docs/appearance-api files; no implementation branch created by planner, no code edited, no commits.

## Executor startup

- Actual starting HEAD/branch: `6851559b3b1212a404b6bc07c9c0e76de2779cea` on `main`; working tree clean. The planner-audited HEAD `554de2d` has since been followed by release commit `6851559`, which already contains the previously dirty user work and the approved work-order documents. No uncommitted user changes remained to exclude.
- New/changed repository instructions: `docs/appearance-api/AGENTS.md` is the only applicable AGENTS.md at checkout or ancestor levels. `docs/README.md` and `docs/STYLING-GUIDE.md` were inspected for conventions; neither changes the work order.
- Existing dirty paths and saved comparison reference: none at startup. Baseline HEAD and index saved at `/tmp/opencode/appearance-baseline.txt` and `/tmp/opencode/appearance-index-baseline.txt`. The audit's dirty-path list is preserved in `01-code-audit.md` as historical evidence only.
- Branch appearance-api created from: `6851559b3b1212a404b6bc07c9c0e76de2779cea` (current `main`) with `git switch -c appearance-api`; no existing local or remote `appearance-api` branch existed.
- Baseline commands/results: `npm test` → 704 tests, 704 pass, 0 fail, 0 skipped, about 14.6 s. `npm run check` → all module scripts passed syntax checks. Run after reading all work-order documents and before implementation.
- Coordinator and worker availability: coordinator session; bounded implementation workers and independent reviewers used. All work stayed on branch `appearance-api`; no worker worktrees or other branches.

## Stage progress

| Stage | Assigned files / worker | Status | Evidence | Independent review | Coordinator approval | Commit |
| --- | --- | --- | --- | --- | --- | --- |
| 0 baseline/branch | coordinator | complete | Clean HEAD recorded; branch created; baseline 704/704 + syntax pass; `/tmp/opencode` comparison files | n/a | yes | n/a |
| 1 contracts/registry | coordinator + Stage 1 test worker | complete | `scripts/appearance/{types,schema,registry,defaults,builtins,legacy,events,color}.mjs`, `resolve.mjs`, `resolve/*`; 63 focused tests pass including events/inventory/schema | Reviewer found stamp order, false stamp diagnostic, key selectivity/collision, effective-ID, nested patch, encoded separator and event-test gaps. All resolved; re-review approved. | yes | `60c491f` |
| 2 persistence/presets | coordinator + three bounded workers | complete | `storage.mjs`, `presets.mjs`, `adapters/*`; models, private store/transfer/session/workspace, socket, anchors, presentation, route split and clipboard preservation; 85 focused tests pass | Reviewer found viewer retry ordering, pin/anchor envelope loss, link locks, lease binding, reply mapping, incoming-envelope validation, private background fallback and atomic private groups. All resolved; re-review approved. | yes | `b7f6b7a` |
| 3 palettes/interface | coordinator + Stage 3 worker | complete | `palettes.mjs`, `scene-service.mjs`, `assets.mjs`, `interface.mjs`; 37 focused tests plus added world-publication/interface tests | Reviewer found world cache-hit publication, duplicate publication, gamut mapping, live mode metric, focus ring, stale failed write and retry gaps. All resolved; re-review approved. | yes | `d87f1c4` |
| 4 detached renderers | coordinator + Stage 4 test worker | complete | `render/*`; 36 worker tests plus added sizing/pattern/asset tests | Reviewer found link patterns, stamp null/mask/tilt, pin fallback/rim, renderer sizing and legacy stamp ink. All resolved; re-review approved. | yes | `9f795ee` |
| 5 runtime | coordinator | complete | `api.mjs`, `runtime.mjs`, `init.mjs`; runtime tests for hook order, coexistence, subscriptions, invalidation, late theme bridge | Reviewer found frozen-result mutation, dead cache, missing invalidation/hooks, hook order, facade surface. All resolved; re-review approved. | yes | `da52819` |
| 6 final acceptance | coordinator | complete | `npm test` 901/901 pass; `npm run check` pass; `node --test tests/appearance-*.test.mjs` 197/197 pass; `git diff --check` clean | Final independent re-review approved Stages 1–5 and final Stage 6 code acceptance with no remaining High/Medium/Low contract findings. | yes | final doc commit after this record |

### Reviewed diff and approval evidence

- Exact committed code range: `6851559..da52819` on `appearance-api` (5 implementation commits, no main commits, no merges).
- Committed code diff digest: `96c33ba060fe3685f6a296db85da418e7afeab9c7813b8f636720c74268c1238` (`git diff --binary 6851559..da52819 | sha256sum`).
- Final independent review: read-only reviewer ran `npm test` (901 pass), `npm run check` (pass), `node --test tests/appearance-*.test.mjs` (197 pass), inspected the exact working-tree diff, reproduced the world failed-write race and renderer-sizing probes, and approved every stage. Remaining notes were informational only (no High/Medium/Low findings).
- Approval is scoped to the code diff above. This execution-record commit changes documentation only.

## Deviations / blockers

- No architectural blocker stopped a stage.
- Existing shared UI still paints legacy theme/layout/skin fields; this delivery intentionally does not mount new renderers or bind application roots. The future integration map is `08-ui-map.md`.
- Missing note-effect definitions preserve the requested effect ID and render the safe rectangle/paper fallback, following doc 05's “preserves ID” wording. This is the documented interpretation of the doc 02 effective-ID line.
- Private appearance revisions remain optimistic application-level CAS over the existing private workspace revision; they are not server-side multi-device transactions.
- Private preset groups with several targets in one workspace are written as one private workspace save. Each included private note still requires its already-held local edit coordinator lease; the API never acquires or steals one.
- Legacy stamp ink deepening uses deterministic OKLab interpolation toward `#1b0f08` before the alpha-multiply layer; this satisfies the contract without adding a CSS parser.
- Detached/offline tests do not certify browser pixel appearance, CORS readability, real font metrics or Foundry DataModel internals. No live Foundry test was performed or required.

## Final handoff

- Branch and task commits: `appearance-api`; `60c491f` contracts/registry/resolution, `b7f6b7a` persistence/authority/presets, `d87f1c4` palettes/assets/interface, `9f795ee` detached renderers/geometry, `da52819` runtime/facade/lifecycle, plus the documentation commit containing this record.
- Full test result and syntax result: `npm test` → 901 tests, 901 pass, 0 fail, 0 skipped; `npm run check` → all module scripts passed syntax checks; focused appearance suite → 197 pass.
- Pre-existing changes excluded from commits: none remained at executor startup; the previously dirty user work was already part of `main` commit `6851559`. No unrelated path was staged or committed.
- Public API examples verified: `game.journalinator.appearance` facade, definitions/settings/presets/palettes/resolve/subscribe/renderers/interface methods, schema/patch/envelope behaviour, legacy projections, publication, assets, detached renderers and runtime lifecycle are covered by the appearance test suite and the exact commands above.
- Current-UI boundary verified: no changes under `styles/`, no localization or manifest changes, no product controls/markup/DOM changes, no automatic token binding and no mounting of new renderers into JournalApp. Private-workspace persistence refactor preserves existing rendered output and interactions.
- UI map location: `docs/appearance-api/08-ui-map.md`.
- Remaining limitations: offline-only host coverage; current app surfaces do not yet render API settings; private revision semantics are optimistic; browser pixel/CORS/font-metric quality and real Foundry internals are not certified.
- No live Foundry confirmation: no Foundry process, world, socket client, macro or browser-to-world connection was used.
- No push/merge confirmation: nothing was pushed, merged into main, released, version-bumped or deployed.

## Post-review repair (2026-11-29, reviewed HEAD d5887b7)

An independent defect review reproduced nine public-boundary failures despite the original green suite. Regression tests were added first at the boundary where each failure occurred:

- `tests/appearance-facade-regressions.test.mjs`
- `tests/appearance-board-pin-regression.test.mjs`
- `tests/appearance-render-regressions.test.mjs`
- added failed-publication case in `tests/appearance-publication.test.mjs`
- corrected successful-asset invalidation expectation in `tests/appearance-assets.test.mjs`

| Finding | Reproduced failure | Regression boundary | Repair evidence |
| --- | --- | --- | --- |
| 1 private workspace ID fallback | missing workspace ID silently modified active workspace | public facade read/plan/apply + preset group | fixed: exact `findById` only; private adapter verifies page identity; missing returns `missing-target` with zero writes |
| 2 saved palette references | saved palette swatch resolved to fallback | public facade save → reference → resolve → update/remove/restore | fixed: colour resolver unwraps library `{id,label,palette}`; update/remove/restore verified |
| 3 player world palette | player world state stayed idle; failed publish exposed unpublished palette | public runtime follower + scene publication | fixed: all clients refresh world stream; followers read snapshot only; failed/rejected publish keeps last authoritative snapshot; new publication test |
| 4 free board pins | free pin appearance rejected as missing | socket `applyAppearance` boundary | fixed: pin existence checked separately; note locks only for attached notes; free/attached/missing cases tested |
| 5 pin player colours | explicit/creator pin colour stayed neutral | public resolve shared/private/placement | fixed: explicit → creator → note author → neutral, user updates and deleted fallback tested; private target context gated by owner/active state |
| 6 asset readiness/retry | success emitted no invalidation; refresh reused cached failure | public facade subscription + refresh | fixed: success invalidates; target subscribers receive; startup/apply preload resolved direct and definition assets; explicit refresh forces attempts; tests cover pending→ready, failed→refresh→ready and startup preload |
| 7 note material/effects | detached fragment changed only body Markdown | detached renderer output | fixed: host paper wraps sanitized body with colour/ink/font, texture/image, shared silhouette, tilt, shadow and paper decoration; body markup unchanged; tests assert observable differences |
| 8 pin/stamp masks | player mask ignored colour; stamp painted source image; mask collisions | detached SVG instances | fixed: layered/silhouette pins paint player colour through alpha masks; stamps paint only ink, rotate the impression, use size/instance-safe mask ids; repeated-instance tests pass |
| 9 muted contrast | shared muted text failed per-surface while diagnostic claimed success | interface resolver/tokens | fixed: per-surface muted variants and `--jn-ap-surface-muted-*`; impossible shared correction no longer claimed; ratios tested per surface |

### Repair verification and approval

- Repair commit: `9e28608` (`d5887b7..9e28608`), branch `appearance-api` only.
- Exact repair diff digest: `24363b215a4d03ea7e1f5bb6e0f743e11a4482f33457f815e41af4f6f6636192` (`git diff --binary d5887b7..9e28608 | sha256sum`).
- Regression tests added before fixes: `tests/appearance-facade-regressions.test.mjs` (7), `tests/appearance-board-pin-regression.test.mjs` (1), `tests/appearance-render-regressions.test.mjs` (5), plus failed-publication and successful-invalidation cases in existing suites.
- Verification: targeted regression suites 35/35 pass; appearance suite 211/211 pass; full `npm test` 915/915 pass; `npm run check` passes; `git diff --check` clean.
- Independent review rejected the first repair diff for a private-workspace context leak and incomplete startup/definition preload. Both were fixed with owner/active gating, unavailable-private resolve suppression, resolved-dependency preloading, and new regression coverage. A follow-up review approved the changed portion and the final exact diff.
- No live Foundry process, world, macro or socket client was used. No UI/CSS/localization/manifest changes were made. No merge, push, release or deployment occurred.

## Post-review repair 2 (2026-11-29, reviewed HEAD 8f09c2c)

A second independent review reproduced four remaining defects. Failing regressions were added before fixes in `tests/appearance-render-regressions.test.mjs` and `tests/appearance-facade-regressions.test.mjs`.

| Finding | Reproduced failure | Fix and evidence |
| --- | --- | --- |
| 1 unmeasured long notes clipped | 4,500-word note returned `measurement.height=120`, fixed height and clip-path | `measurement.measured` is explicit; unmeasured output uses `min-height`, no fixed height and no clip. Injected measurement still produces fixed height + clip. Long-body and delayed/null-measure tests assert final content and readable fallback. |
| 2 texture/image strength ignored | strength 0 still painted both background URLs | Independent `[data-jn-appearance-texture]` and `[data-jn-appearance-image]` layers use actual opacity; strength 0 omits the layer, intermediate/full values become exact opacity. Paper and body text remain undimmed; tests inspect each layer independently. |
| 3 painted padding mismatch | registered padding 60 measured as 60 but painted 20 | Paper reads `measurement.policy.padding`; registered renderer test passes padding 60 through registry, resolution and rendering and asserts painted `60px`. |
| 4 preload misses reloads | private background and post-startup viewer/shared references stayed `unknown` | Runtime enumerates authorized persisted shared/private appearance targets at startup and schedules preload on settings/document/user updates. Private targets require current owner + active state. Preloading stays outside synchronous resolution and uses the bounded/deduplicating asset service. Tests cover private background and private note startup assets, viewer-setting updates, viewer-placement assets, remote shared-document and placed-note updates, and unauthorized-private no-load. |

### Repair verification and approval

- Repair commit: `08edc6d` (`8f09c2c..08edc6d`), branch `appearance-api` only.
- Exact repair diff digest: `1ef54e6e4693998e03563f6dbde9130bec73f943ae1715e3967fcfa28a04466f` placeholder-to-be-replaced.
- Verification after fixes: full `npm test` 921/921 pass; `npm run check` pass; appearance suite 217/217 pass; focused regressions 18/18 pass; `git diff --check` clean.
- Independent review approved the exact final five-file diff after test-only strengthening for real private/shared placed objects and clearer unmeasured/paper-dim assertions.
- No UI/CSS/localization/manifest changes, no live Foundry use, no merge/push/release/deployment.

## UI phase authorization (2026-11-29)

- Branch checked before this entry: `appearance-api`. Pre-existing work preserved: modified `docs/appearance-api/08-ui-map.md` (user formatting) and untracked `docs/appearance-api/UI-plan.md`. Neither is reset, reverted, cleaned, overwritten or staged by the appearance API commits.
- `docs/appearance-api/UI-plan.md` supersedes the API-only "no UI changes" boundary for exactly the scope and stages it records. This authorization covers: the Appearance panel and its Interface/Canvas tabs, Follow-GM switch, interface and canvas paint cutover, note appearance controls, link appearance controls, pin appearance controls, stamp controls, creation defaults, diagnostics and the `--jn-ap-*` CSS cutover, including the private-canvas parity required by that plan.
- Nothing outside that scope is authorized. Body saves, leases, private isolation, history, routing, anchors and undo behavior remain unchanged. No live Foundry process, world, socket session, browser-to-world connection or live macro is authorized at any stage.
- Implementation order is the Stage 0-7 order in `UI-plan.md`. Each stage requires an independently reviewed exact diff and a coordinator commit before the next stage starts. `docs/appearance-api/08-ui-map.md` remains the requirements inventory; where it and `UI-plan.md` disagree, `UI-plan.md` is authoritative.
- Stage 0 scope recorded before code edits: shared interface publication snapshot, shared interface target/permissions, viewer-level Follow-GM flag, schema/adapters/resolver/runtime hooks/subscriptions, and offline tests for GM authority, follower resolution, no-GM retention and permission denial. No visual change.

## UI phase Stage 0 - contracts and shared publication (2026-11-29)

Status: complete, independently reviewed, committed. No visual change.

- Commit: `74c7ad3` (`b432312..74c7ad3`) on `appearance-api` only.
- Exact committed diff digest: `817440d65f162caf961a2735799dcf568093aac2ec1d30445a5af188e3110efc` (`git diff --binary b432312..74c7ad3 | sha256sum`).
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

### Implemented

- New `shared-interface` target, interface-only, backed by hidden world setting `appearanceSharedInterface`. Only the active GM may plan/apply; players and connected non-active GMs are denied and write nothing. The serialized adapter rechecks authority and validates the complete envelope.
- New world setting `appearanceInterfaceSnapshot` published as `{version:1,revision,source:{kind:"shared-interface"},publisherId,authorityEpoch,status,interface,interfaceKey}`. The active GM resolves against the world palette, never the viewed canvas scene. Revisions are serialized and monotonic; a valid identical result does not write; malformed metadata is repaired; `interfaceKey` is a 16-hex FNV-1a hash, not raw context.
- Viewer `followGM` master flag: `true` uses shared background + published shared interface; `false` uses retained personal background/interface regardless of `backgroundMode`; absent preserves legacy behavior. Resolution never rewrites stored choices.
- Followers consume only the durable snapshot. Malformed/incomplete snapshots fall back with `invalid-input`/`live-fallback` diagnostics; a thrown snapshot read is diagnosed and cannot break viewer resolution. Missing interface definitions/assets or unreadable/incompatible envelopes skip publication and retain the last good snapshot; definition recovery republishes. Missing swatch/palette references resolve to their stored per-reference fallback and still publish.
- Publication triggers are coalesced: startup after the initial source refresh, palette/definition/asset changes, shared-interface setting changes, active-GM/user changes and adapter applies. `sourcesReady` prevents pre-refresh publication frames. A new snapshot broadcasts a settings invalidation so viewer subscribers re-resolve.
- Preset planner accepts interface presets for the shared-interface target with a distinct aggregate; the real-adapter `noop` plan shape is honored alongside fake-transport `changed`.
- Contract docs 03, 04 and 07 updated for the new target, settings, follower semantics and verification row.

### Files

Tracked: `scripts/appearance/{types,schema,defaults,storage,resolve,resolve/shared,interface,presets,api,runtime}.mjs`; `docs/appearance-api/{03-storage-and-compatibility,04-palettes-and-interface,07-verification,09-execution-record}.md`.
New: `scripts/appearance/shared-interface.mjs`, `scripts/appearance/adapters/shared-interface.mjs`, `tests/appearance-shared-interface-pure.test.mjs`, `tests/appearance-shared-interface-runtime.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting (17/17) and untracked `docs/appearance-api/UI-plan.md`; neither was staged or committed.

### Verification

- `node --test tests/appearance-shared-interface-pure.test.mjs tests/appearance-shared-interface-runtime.test.mjs` -> 47 pass, 0 fail.
- `node --test tests/appearance-schema.test.mjs tests/appearance-resolve.test.mjs tests/appearance-storage.test.mjs tests/appearance-preferences.test.mjs tests/appearance-presets.test.mjs tests/appearance-runtime.test.mjs tests/appearance-facade-regressions.test.mjs` -> 85 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 264 pass, 0 fail.
- `npm run check` -> all module scripts passed syntax checks.
- `git diff --check` -> clean.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: unreadable envelope replaced the last snapshot; missing definitions replaced it and never republished; shared target used the viewed scene while publication used the world palette; ready snapshots were not shape-validated. Fixed with blocking diagnostics, definition/asset republish, world-palette context and full resolved-interface validation.
- Second review rejected: token validation covered only 13 of the 25 core tokens plus omitted semantic/surface/alpha metadata; missing swatch/palette fallbacks were wrongly blocked. Fixed with the exported shared token contract, complete snapshot/metadata validation and path-aware blocking that allows color fallbacks.
- Third review approved with Low metadata/startup edges; those were also closed: ready snapshots require a hashed key, malformed current metadata is repaired, `sourcesReady` gates direct publication, and fallback diagnostics participate in the viewer key.
- Final delta review approved. Remaining limitations: no live/browser certification; in-flight async writes cannot be aborted once inside storage; cross-tab/world-setting writes are last-write-wins; unknown future snapshot versions are not preserved by the derived-cache publisher; both docs and UI-plan are outside this stage's code verification.

## UI phase Stage 1 - interface paint and Appearance shell (2026-11-29)

Status: complete, independently reviewed, committed. No canvas/note/link/pin/stamp cutover.

### Implemented

- The toolbar palette button is now the anchored Appearance panel when the facade is available; the legacy board picker remains only as a fallback when the facade is absent and as the temporary Canvas-tab board bridge until Stage 2.
- Two tabs (Interface / Canvas), editor-left and preset-rail-right, player-only compact Follow-GM switch, GMs without a switch, per-tab Save/Cancel, Revert, Reset defaults, blocked outside/Escape/tab close with Discard / Keep editing, and remote-change hold with Reload confirmation.
- Players get the named Dark/Light base state and scene toggle by default; New copies the effective look into an editable personal draft. Built-in Dark/Light are sealed: players see no colour wells, GMs see them disabled, and the mode selector switches the named look rather than mutating a sealed one. Personal preset IDs use `user-<lowercase id>:look-<n>` and persist only on Save.
- Role wells (Surfaces / Text and edges / Semantic), shared colour popover (native picker, hex, built-in registry swatches only), token strip, contrast diagnostics, scene status (Ready / Loading / Last good / Fallback), inline rename and selected preset highlighting.
- `applyTheme(root, theme, {interfaceColors:false})` leaves interface colours to the resolver while retaining structural/background/material tokens. JournalApp binds `--jn-ap-*` to its root; history, image, creation, and private-admin roots bind explicitly; no `document.body` or Foundry-native window binding. A temporary selector-scoped compatibility block maps legacy `--jn-*` consumers to `--jn-ap-*`.
- `palettes.status()` added as a slim read-only `{viewer,world}` → `{status,hasPalette}` UI service; no pixels, URLs, palette internals or private data.
- Panel draft previews are repainted after app re-renders, clean panels refresh on a stale revision, dirty drafts show Reload, and panels are destroyed/removed on close (one panel per open; no duplicate subscriptions). A hidden popover is cleared on state reload.

### Files

Tracked: `scripts/app/journal-app.mjs`, `scripts/app/history-dialog.mjs`, `scripts/app/image-dialog.mjs`, `scripts/app/creation-menu.mjs`, `scripts/app/private-admin.mjs`, `scripts/appearance/api.mjs`, `scripts/appearance/runtime.mjs`, `scripts/styles/themes.mjs`, `module.json`, `lang/en.json`, `lang/ru.json`, `docs/appearance-api/{02-api-contracts,09-execution-record}.md`.
New: `scripts/app/appearance-panel.mjs`, `scripts/app/appearance-roots.mjs`, `styles/appearance-panel.css`, `tests/appearance-panel.test.mjs`, `tests/appearance-ui-shell.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-panel.test.mjs tests/appearance-ui-shell.test.mjs` -> 40 pass, 0 fail.
- `node --test tests/theme.test.mjs tests/ui-smoke.test.mjs tests/app-history.test.mjs tests/image-dialog.test.mjs tests/creation-ui.test.mjs tests/appearance-interface.test.mjs tests/appearance-runtime.test.mjs` -> 68 pass, 0 fail (108 combined with the 40 above).
- `node --test tests/appearance-*.test.mjs` -> 304 pass, 0 fail.
- `npm test` -> 1008 pass, 0 fail (reviewer-run on the approved diff before the final popover-clear and docs-only edits; focused suites re-run after).
- `npm run check` -> pass; `git diff --check` -> clean; both language files have identical key sets.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: Reset defaults was a no-op; a dirty draft could hide its discard prompt behind Follow; private-admin was unbound; clean remote reopen was stale; player base state exposed free colour editing and sealed built-ins were editable.
- Fixes: `unset:["/interface"]` reset/save; confirm/remote strips outside the hidden editor; private-admin binds its owned `.jn-pa-root`; clean panels refresh stale revisions and reopen fresh; players get the named base/New gate, sealed wells and mode-switch behavior; open popovers are cleared/gated; board bridge carries the saved selection; scene status has Loading/Last good; panel destroy removes DOM and uses current details.
- Second review rejected: destroy-on-close left the old panel DOM and a stale `<details>` closure, duplicating panels; native private-admin root was bound; an open popover bypassed sealed gating; mode selector mutated sealed looks.
- Fixes above plus direct same-dropdown/post-redraw Cancel tests, history-dialog dispose, slim palette status, and Last good status. Final review approved with no High/Medium findings. Remaining limitation: private-admin has no direct fake-DialogV2 harness test; offline tests cannot certify native `<details>` timing or browser pixels.

- Commit: `f398406` (`2904934..f398406`) on `appearance-api` only.
- Exact committed diff digest: `245d1e2865474da410b27a5e3ba63e9d2d0b125172f854d77184b863b32e3655` (`git diff --binary 2904934..f398406 | sha256sum`).
- Review identity before the final popover-clear/docs edit: working tree vs `2904934`, combined tracked diff SHA-256 `71ba1df62625f0f0ee9164fc1f296277f2c192e0d6a071f189e389f81828c9cd`; new files `appearance-panel.mjs` `c7338b44…`, `appearance-roots.mjs` `4e78d8f5…`, `appearance-panel.css` `250fd58f…`, panel test `3851ac74…`, shell test `cbd925e1…`. The final popover-clear (`popoverRole=null` in `loadState`) and `02-api-contracts` status documentation are covered by the same approval scope and focused re-run; the committed diff digest above includes them.
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

## UI phase Stage 2 - canvas paint and Canvas tab (2026-11-29)

Status: complete, independently reviewed, committed. No note/link/pin/stamp cutover.

### Implemented

- New `BackgroundPainter` mounts the detached renderer's commands in fixed order (color → texture → picture → overlay → lighting → frame). Layers are screen-space, input-transparent, keyed/reused across pan-zoom-resize, and disposed cleanly. Tintable textures use a mask; non-tintable textures keep pixels; picture tile/cover, brightness/tint, lighting vignette/highlight, frame solid/image edges and corners, and side-aware repeat fit are painted.
- `JournalCanvas` has a dedicated `.jn-background` layer outside `.jn-world`; `setAppearance(facade, resolvedBackground)` activates the resolver path, `setAppearance(null)` restores the legacy CSS board, and pan/zoom uses world pan (`view.x/zoom`) so texture phase matches the legacy screen phase. Cover ignores pan. Window/root resize repaints cover/frame geometry. The private workspace uses the same class and is covered by a real PrivateWorkspace paint/restore test.
- JournalApp resolves the paint target by view: GM shared board → `shared-background`; player shared board → viewer follow/personal semantics; private → the active `private-background` workspace. It repaints on appearance events, including during in-place editing via a targeted refresh helper, and reuses the panel across target changes without losing an unrelated Interface draft.
- Canvas tab: all groups open, editor-left/rail-right. Scene hookup uses `world` for the shared board and `viewer` for personal/private, with inline Ready/Loading/Last good/Fallback status. Base color; texture dropdown with thumbnails, retained missing selection, scale/strength; picture enable, Tiles/Cover only, picker/remove/disable-clears; frame definition/Custom, side diagram, shared edge type/thickness/color/image/fit editor, four corner slots, ownership; lighting color/strength/start/end/highlight with off-keeps-values. Canvas preset rail has sealed built-ins and personal New/persist-on-Save. Draft preview writes nothing; Save uses `background` or `personalBackground` + `backgroundMode:"personal"`; Reset sends the proper unset; Revert/Cancel/remote Reload work.
- The temporary Stage 1 board bridge was removed. Missing native FilePicker cancels resolve null instead of leaving the picture picker busy. Localization and `styles/appearance-panel.css` include the Canvas controls; legacy `::before/::after` board layers are hidden only while `data-jn-appearance="on"`.

### Files

Tracked: `scripts/app/{appearance-panel,canvas,journal-app}.mjs`, `styles/appearance-panel.css`, `lang/en.json`, `lang/ru.json`, `tests/appearance-panel.test.mjs`, `tests/appearance-ui-shell.test.mjs`, `docs/appearance-api/09-execution-record.md`.
New: `scripts/app/background-painter.mjs`, `scripts/app/canvas-appearance-panel.mjs`, `tests/appearance-background-paint.test.mjs`, `tests/appearance-canvas-panel.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-background-paint.test.mjs tests/appearance-canvas-panel.test.mjs tests/appearance-panel.test.mjs tests/appearance-ui-shell.test.mjs` -> 76 pass, 0 fail.
- `node --test tests/canvas-geometry.test.mjs tests/canvas-ui.test.mjs tests/private-ui.test.mjs tests/appearance-interface.test.mjs tests/appearance-runtime.test.mjs` -> 56 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 340 pass, 0 fail.
- `npm test` -> 1044 pass, 0 fail (reviewer-run on the approved diff before the final L3 warning-visibility fix; focused suites re-run after).
- `npm run check` -> pass; `git diff --check` -> clean; both languages valid and 502 keys each.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: shared Canvas scene binding used `viewer` instead of `world`; texture phase passed screen pan and moved at the wrong rate; resize did not repaint cover/frame; picture picker cancel left Loading; frame repeat used natural size instead of edge-thickness aspect; private parity was untested; a stale private target could survive workspace removal.
- Fixes: world/viewer live source and matching status; world pan; resize repaint; FilePicker callback+close+throw resolution; side-aware repeat fit; private target save + PrivateWorkspace paint tests; `setBackgroundContext` retarget of only the Canvas child; Canvas Revert clears the parent Reload strip; editing-time background refresh.
- Second review rejected only M5: the stale-target rebuild destroyed the whole panel and an unrelated dirty Interface draft. Fixed by `setBackgroundContext` retaining Interface state, rebuilding only the Canvas child, and rebinding the background subscription; regression test added. Final review approved with no High/Medium findings. Low limitations: a dirty Canvas draft is discarded when its target disappears (contextually invalidated); native FilePicker close semantics and editing-time repaint are offline/inspection-limited.

- Commit: `af7486c` (`79da796..af7486c`) on `appearance-api` only.
- Exact committed diff digest: `3762b9053252b9e4fec75a89b22aefffa776b45541a91d331b366263afa8d211` (`git diff --binary 79da796..af7486c | sha256sum`).
- Review identity before the final L3 warning-visibility fix: base `79da796`, tracked Stage 2 diff SHA-256 `d102a03fc01ca31edfb742543bae37fe3319608e4fa66cbf9981ee9f1abcf29f`; combined tracked+new SHA-256 `e44282611be7f074fc71f2f80134fbc8126ddae17596329a48367bd39c9b990c`. New files: `background-painter.mjs` `47ea50b5…`, `canvas-appearance-panel.mjs` `f2eb5460…`, background test `d8949ef4…`, canvas panel test `88456616…`. The final L3 guard (`if (!this.dirty) this.remoteStale=false`) is covered by the same approval scope and focused re-run; the committed diff digest above includes it.
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

## UI phase Stage 3 - links (2026-11-29/30)

Status: complete, independently reviewed, committed. No pin/stamp/note cutover.

### Implemented

- One canonical `renderLink` path now paints note links, pin links and the live draw preview when the host supplies resolved LinkSettings; the legacy layered renderer remains the exact fallback when no facade/callback exists. Hit paths, endpoint pins, board-pin markers, masks/fade, selection/dim/hidden classes, routes, link IDs and undo stay host-owned. Geometry fast-path updates canonical strokes, accent strokes, tails, endpoints and hits without rebuilding; the structure signature includes the resolved look.
- `JournalApp` supplies resolve/apply callbacks for shared/private note links and pin links. Canonical writes send the **complete** `{materialId,thickness,hang,color,secondaryColor,pattern,ends}` snapshot, preserving the other legacy-resolved fields on the first write and retaining a stored missing material ID when material is not being changed. Shared writes use the shared target/revision; private writes include the active workspace revision.
- The wheel shortcut writes canonical thickness/hang with a complete snapshot on canonical links; legacy links keep the legacy write.
- Inspector: registry `link-material` radio list with renderer samples and unavailable-ID diagnostics; primary/secondary shared color wells with native picker, hex and built-in registry swatches; thickness/hang sliders; pattern/ends; full-look presets with sealed Fine/Standard/Double, personal list and New (`user-<lowercase>:link-<n>`). Built-ins cannot be overwritten. Selected-link inspector stays open through writes.
- Pen preview uses the canonical renderer when available; empty slots map to `link1`/`link2` to match `projectLegacyLink`; the pen material list is limited to the two structural recipes the legacy pen store can represent. Pen writes remain in the legacy pen store until the creation-defaults cutover.
- Color input previews do not leak into another well's full-snapshot write; commits are deduped on `change`/blur/swatch so rapid picker frames cannot race `expectedRevision`.

### Files

Tracked: `scripts/app/canvas.mjs`, `scripts/app/journal-app.mjs`, `styles/appearance-panel.css`, `docs/appearance-api/09-execution-record.md`.
New: `tests/appearance-link-paint.test.mjs`, `tests/appearance-link-inspector.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-link-paint.test.mjs tests/appearance-link-inspector.test.mjs tests/link-inspector-ux.test.mjs tests/link-pen-canvas.test.mjs tests/link-thread.test.mjs tests/appearance-links.test.mjs tests/link-colors.test.mjs` -> 52 pass, 0 fail.
- `node --test tests/appearance-panel.test.mjs tests/appearance-ui-shell.test.mjs tests/canvas-geometry.test.mjs tests/canvas-ui.test.mjs tests/private-ui.test.mjs tests/appearance-runtime.test.mjs` -> 88 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 356 pass, 0 fail.
- `npm test` -> 1060 pass, 0 fail (reviewer-run on the approved diff before the final Low color-dedup/preview fix; focused suites re-run after).
- `npm run check` -> pass; `git diff --check` -> clean; both languages unchanged at 502 keys.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: single-field canonical writes reset the rest of a legacy link's look; wheel wrote ignored legacy fields; rapid color inputs raced `expectedRevision`; pen preview colors did not match `projectLegacyLink`; pen material list downgraded extension materials.
- Fixes: full-snapshot writes retaining stored missing material IDs; canonical wheel path; preview-only color input with change/blur commit and dedupe; link1/link2 preview mapping; pen material filter; CSS state selectors corrected. Regression tests added for first-write completeness, rapid color commits and canonical wheel writes.
- Re-review approved with no High/Medium findings. A final Low delta removed an uncommitted-preview leak into another well's commit, deduped hex blur/no-op writes, and removed a double selection glow; delta review approved.
- Remaining Low/visual limitations: wheel trailing flush is throttled but not serialized; an unchanged swatch/palette ColorValue reference is literalized on a full-snapshot edit; canonical hidden opacity is intentional; legacy selection width/zoom compensation is not reproduced; link color control has no contrast warning; pen preset application can still downgrade an extension material; failed color writes remain optimistic in the local well; full-snapshot writes are last-write-wins and freeze theme-slot colors after canonicalization. Offline tests cannot certify browser pixels, native color-picker timing or Foundry internals.

- Commit: `39a7e31` (`173cbb4..39a7e31`) on `appearance-api` only.
- Exact committed diff digest: `42b6ec84b2fd50bf6804d0b4a1bd5198f0d2c6de8631d5617a95692f24e60cdb` (`git diff --binary 173cbb4..39a7e31 | sha256sum`).
- Review identity before the final Low color-dedup/preview fix: base `173cbb4`, tracked Stage 3 diff SHA-256 `6eda532e92d814c650b5e4304c4b179726b65718cbd831569f4648d7db420f7c`; new tests `appearance-link-paint` `2d44556f…`, `appearance-link-inspector` `53364c12…`. Final Low delta tracked diff SHA-256 `c75d343754b45dad4c27fdd38de102ae054b07060f67a389b4872deefc9d9535`; delta review approved. The committed diff digest above includes both.
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

## UI phase Stage 4 - pins (2026-11-30)

Status: complete, independently reviewed, committed. No stamp/note cutover.

### Implemented

- Attached anchors and free/note-owned board pins resolve canonical PinSettings per pin and paint through `renderPin` when the facade/callback exists. Legacy CSS pins remain exact otherwise. The logical point, saved coordinates, anchor/pin references, link endpoints, drag/link-creation/delete and undo stay unchanged.
- Canonical buttons keep all pin data attributes/classes and selection/snap/hover states. Artwork size/attachment come from the definition; the button remains centered on the logical point and the hit target is at least 20 screen px (`max(20/zoom, art extent)`) independent of art size.
- Player colors use the resolver's explicit → creator → note author → neutral precedence. Player swatches and **Use creator color** write `playerId` only; no literal user color or geometry is stored. Stored explicit `playerId:null`/absence is preserved through style writes and Set as default, so creator-follow never freezes to the effective creator ID.
- A plain pin click opens a screen-space anchored popover with every registered pin definition/live preview, an unavailable saved-definition entry, player swatches, Use creator, and Set as default. Drags/connections do not open it; outside/Escape/different-pin/view-switch/pin disappearance close it.
- `openPinDefaults(anchor)` edits `viewer.placement.pin` without a selected pin and respects read-only. The toolbar slider menu opens/closes it on both canvases; closing the popover closes the owning `<details>`.
- Stage 2's anchor-pin legacy projection was corrected to read the owning note's `attachment.pinStyle`; board pins stay legacy enamel. This prevents the Stage 4 cutover from silently restyling existing note pins or canonicalizing the wrong definition on first write.
- Localization keys for the pin appearance/default menu were added in English and Russian.

### Files

Tracked: `scripts/app/canvas.mjs`, `scripts/app/journal-app.mjs`, `scripts/appearance/adapters/shared.mjs`, `scripts/appearance/adapters/private.mjs`, `lang/en.json`, `lang/ru.json`, `docs/appearance-api/09-execution-record.md`.
New: `tests/appearance-pin-legacy.test.mjs`, `tests/appearance-pin-paint.test.mjs`, `tests/appearance-pin-popover.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-pin-legacy.test.mjs tests/appearance-pin-paint.test.mjs tests/appearance-pin-popover.test.mjs tests/pin-gestures.test.mjs tests/pin-delete.test.mjs tests/pin-routing.test.mjs tests/pin-transfer.test.mjs tests/pin-transition.test.mjs tests/appearance-board-pin-regression.test.mjs` -> 47 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 369 pass, 0 fail.
- `node --test tests/canvas-ui.test.mjs tests/private-ui.test.mjs tests/appearance-ui-shell.test.mjs tests/ui-smoke.test.mjs` -> 44 pass, 0 fail.
- `npm test` -> 1073 pass, 0 fail (reviewer-run on the approved diff; focused suites re-run after).
- `npm run check` -> pass; `git diff --check` -> clean; both languages valid and 510 keys each.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: attached pins projected enamel because adapters read the anchor instead of the owning note's `attachment.pinStyle`; creator-follow round-tripped to the effective creator ID on the next style/default write; the toolbar defaults `<details>` stayed open after outside dismissal; tests missed both boundaries.
- Fixes: adapters read the note pin style for anchor pins (board pins remain enamel); JournalApp preserves stored explicit `playerId`/definition ID through resolve and complete writes; default popover close callback closes the toolbar details; added shared-adapter projection tests and an attached creator-follow popover test.
- Re-review approved with no High/Medium findings. Remaining limitations: private-adapter projection and JournalApp stored-player preservation were manually probed but not committed as dedicated tests; toolbar-details sync has no committed regression test; copying viewer pin defaults into newly created pins is correctly deferred to Stage 7; offline tests cannot certify pixels/native pointer geometry/Foundry internals.

- Commit: `6b37fb3` (`79ce2dd..6b37fb3`) on `appearance-api` only.
- Exact committed diff digest: `6999d7fb6aee0d34c6d6c9031144e894c45edcbdaed300436eefa57be8f2d2ed` (`git diff --binary 79ce2dd..6b37fb3 | sha256sum`).
- Review identity: base `79ce2dd`, tracked Stage 4 diff SHA-256 `643a8213e72d0012add1301de5662b02b8da820fd573448fd0b4ffc8de5d92b0`; new tests `appearance-pin-legacy` `f7160e7e…`, `appearance-pin-paint` `43b205a9…`, `appearance-pin-popover` `7198d258…`; combined tracked+new SHA-256 `55fe421062e6054fc27489b444e53d12227a362327f518772fd16a7f8f053a2f`. The committed diff digest above includes both.
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

## UI phase Stage 5 - stamps (2026-11-30)

Status: complete, independently reviewed, committed. No note-appearance cutover.

### Implemented

- Canonical note stamps are stored in the note appearance envelope and painted by `renderStamp` in a dedicated card-level SVG slot outside `.jn-note-body`/paper. New stamps use the fixed bottom-right slot with the contract's 10/16 outward offsets; size changes keep that slot and only shift the inward origin. Stamps never participate in measurement, auto sizing, hit testing, selection/resize or pins.
- Legacy attached stamp labels keep their existing image and stored visual corner until edited. A projected `legacyLabelId` suppresses canonical paint; after the first successful canonical write the host removes the legacy label and canonical art takes over.
- The canonical picker replaces the legacy color/corner picker: current artwork grid, shared ink well (native picker + built-in registry swatches), 8–512 size slider with readout (default 108), Remove, and an unavailable saved-definition warning that retains the ID and paints nothing. No corner control or corner write is offered.
- Writes are complete `{enabled,definitionId,ink,size}` snapshots. Shared writes use the note target through the existing short whole-note lease; private writes run inside the private workspace's local coordinator/workspace-revision path and reload the workspace after success. The board is captured before async cleanup, and legacy labels are removed only after a successful canonical write.
- `PrivateWorkspace.removeLabel()` now implements real private legacy-stamp cleanup through the existing private save/CAS path, removing every attached stamp for that note while keeping unrelated labels.
- Added the missing stamp warning key in English and Russian; canonical stamp/picker CSS lives in `appearance-panel.css`.

### Files

Tracked: `scripts/app/canvas.mjs`, `scripts/app/journal-app.mjs`, `scripts/app/private-workspace.mjs`, `styles/appearance-panel.css`, `lang/en.json`, `lang/ru.json`, `docs/appearance-api/09-execution-record.md`.
New: `tests/appearance-stamp-paint.test.mjs`, `tests/appearance-stamp-picker.test.mjs`, `tests/appearance-stamp-private.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-stamp-private.test.mjs tests/appearance-stamp-paint.test.mjs tests/appearance-stamp-picker.test.mjs tests/note-geometry.test.mjs tests/paper-geometry.test.mjs tests/canvas-ui.test.mjs tests/editor-ui.test.mjs tests/private-ui.test.mjs` -> 77 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 382 pass, 0 fail.
- `node --test tests/appearance-ui-shell.test.mjs tests/ui-smoke.test.mjs tests/private.test.mjs tests/note-protocol.test.mjs` -> 47 pass, 0 fail.
- `npm test` -> 1086 pass, 0 fail (reviewer-run on the approved diff).
- `npm run check` -> pass; `git diff --check` -> clean; both languages valid and 511 keys each.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: private legacy-stamp removal called a nonexistent `PrivateWorkspace.removeLabel`, so successful private canonical writes threw and left the legacy visual; cleanup used mutable `#view`; full App stamp-write coverage was absent.
- Fixes: implemented private `removeLabel` through the private save/CAS path; awaited cleanup using the captured board; added the private cleanup regression test. Reviewer verified the full private path with a probe and approved with no High/Medium findings.
- Remaining Low limitations: no committed full JournalApp shared/private stamp-write integration test (private cleanup regression plus an offline probe cover it); failed label cleanup remains silent and can leave canonical settings with a visible legacy label; shared player cleanup cannot await a remote GM acknowledgement; the write target still derives from `#view` inside the async lease action, a narrow race validated away by target/lease checks.

- Commit: `ce30e71` (`dbc32b2..ce30e71`) on `appearance-api` only.
- Exact committed diff digest: `c4e7d0c74f5bcc5a65a690125358944dcd55956e6836c1935f2d58a046dbfb60` (`git diff --binary dbc32b2..ce30e71 | sha256sum`).
- Review identity: base `dbc32b2`, tracked Stage 5 diff SHA-256 `3242aedab7850e206700f30d233edb23bcb4084a66a25e16b35271377bb7cab5`; new tests paint `b48b5a1b…`, picker `314a0d7b…`, private `2befdde1…`. The committed diff digest above includes them.
- Approval is scoped to that diff. The follow-up execution-record commit changes documentation only.

## UI phase Stage 6 - notes (2026-11-30)

Status: complete, independently reviewed, committed.

### Implemented

- `createCardView` accepts resolved NoteSettings and hosts `renderNote` for renderer selection, sanitized body output, diagnostics, effective renderer and measurement. The host card keeps one `.jn-card-paper`/`.jn-note-body` rectangle, the in-place Markdown source/editor, pins, stamps, selection and resize handle. Renderer/material changes never rewrite Markdown.
- Canonical paper material/effects are folded onto the existing paper: material color/ink/font, texture/image wash, torn edge, tilt and shadow. Missing renderers fall back to full readable Markdown with the requested ID retained; missing material IDs are merged back from resolver `requestedIds`.
- Measurement feeds the existing sizing seam; auto/manual sizing, origins, main pin, long-note readability and paper/hit/selection/resize rectangle are preserved. Stamps remain outside measurement. Canonical tilt rotates the card root (paper stays axis-aligned); a manual card rotation overrides material tilt.
- Note Appearance popover now exposes Type (registered renderer wireframes, unavailable row, Auto priority list), Material paper cards, Ink well (native/hex/registry swatches), Font sample list, and nested Effects (texture, torn amount, tilt seed/amplitude/reroll, shadow). Changes are immediate; multi-select shows mixed state and writes every selected note; material selection preserves ink/font only when common.
- Canonical note writes wrap the category patch into `{set,unset}` and use the note target with a short shared lease or private coordinator/workspace revision. Immediate slider/color writes are queued to avoid lease/revision races. Shadow disable uses built-in `journalinator:shadow-none`; shadow can be re-enabled normally.
- Legacy paper/font/torn/background controls remain only when canonical callbacks are absent; hidden legacy rows are actually hidden. Added the note-control localization keys and styles.

### Files

Tracked: `scripts/app/card-view.mjs`, `scripts/app/canvas.mjs`, `scripts/app/journal-app.mjs`, `scripts/app/private-workspace.mjs`, `scripts/app/selection-bar.mjs`, `scripts/appearance/builtins.mjs`, `styles/appearance-panel.css`, `lang/en.json`, `lang/ru.json`, `docs/appearance-api/09-execution-record.md`.
New: `tests/appearance-note-render.test.mjs`, `tests/appearance-note-controls.test.mjs`.
Excluded pre-existing work: `docs/appearance-api/08-ui-map.md` formatting and untracked `docs/appearance-api/UI-plan.md`.

### Verification

- `node --test tests/appearance-note-render.test.mjs tests/appearance-note-controls.test.mjs tests/card-render.test.mjs tests/note-geometry.test.mjs tests/paper-geometry.test.mjs tests/sizing.test.mjs tests/editor-ui.test.mjs tests/appearance-renderers.test.mjs` -> 97 pass, 0 fail.
- `node --test tests/appearance-*.test.mjs` -> 395 pass, 0 fail.
- `node --test tests/appearance-ui-shell.test.mjs tests/ui-smoke.test.mjs tests/private-ui.test.mjs tests/private.test.mjs tests/note-protocol.test.mjs` -> 58 pass, 0 fail.
- `npm test` -> 1099 pass, 0 fail (reviewer-run on the approved diff).
- `npm run check` -> pass; `git diff --check` -> clean; both languages valid and 538 keys each.
- No Foundry process, world, socket session, browser connection or live macro was used.

### Independent review and resolution

- First review rejected: note writes used the wrong patch shape; missing renderer/material IDs were replaced before UI; ink did not reach the body; legacy rows/image control remained visible; shadow disable could not re-enable; tilt doubled/removed rotation; overlapping writes raced leases; mixed material selection flattened ink/font.
- Fixes: normalized `{set,unset}` patch; merge `requestedIds`; ink CSS on the body; force-hide legacy rows; add `shadow-none` and exclude it from selectable definitions; serialized writes; preserve only common ink/font; root-owned canonical tilt with no paper transform.
- Re-review rejected only tilt/shadow; fixed root tilt and shadow re-enable. Final delta approved with no High/Medium findings. Residual limitations: no full JournalApp shared/private note-write integration test; requested-ID merge and ink CSS inspected rather than integration-tested; nonzero-card-rotation branch and logical-pin visual nuance lack dedicated tests; offline pixels/font metrics not certified.

- Commit: `e91d588` (`1f97e64..e91d588`) on `appearance-api` only.
- Exact committed diff digest: `62a5d1defd5a0fe8763804430196b5c0614e0771de739f2f82ce79ef73cd14e0` (`git diff --binary 1f97e64..e91d588 | sha256sum`).
- Review identity: base `1f97e64`; tracked diff SHA-256 `ef1e52f0ea87ed2ca2fbe1eaca9a0651998976fe880c7e864ed97c969ce0300a`; new tests render `324ad8a7…`, controls `8701ab13…`.

## UI Stage 7 — creation defaults and final diagnostics (2026-11-30)

- Branch `appearance-api`; reviewed base `b417aab`. Pre-existing user paths `08-ui-map.md` and `UI-plan.md` remain unmodified by this stage and unstaged.
- Fresh notes copy stored `viewer.placement.note` into the original create payload and initial private workspace save. Shared creation retains its single editor lease; failed or invalid defaults abort creation. New links, board pins, pin links and minor anchors copy their respective validated placement defaults on creation only. The existing pen menu mirrors its current look into `viewer.placement.link` through serialized writes; creation waits for any pending write and preserves an API-written default until the pen changes.
- The New note button is split into creation and default-appearance actions on shared/private boards. The editor reuses canonical note controls on a rendered sample, keeps a draft through rerenders, and writes only on Save. The stamp picker now saves an enabled default only after acknowledgement, with failure feedback. Existing diagnostic surfaces remain in place.
- The legacy theme API, `boardTheme` setting, no-facade render fallbacks and scoped `--jn-*` CSS compatibility map are retained because active consumers and offline compatibility tests still depend on them. Removing the setting or map alone would break current behavior. No legacy data migration was added.
- Independent review initially rejected a poisoned pen-write queue, stale fresh-creation envelopes and an orphaned default-editor anchor. These were fixed and regression-tested. Re-review found no High/Medium findings. Minor residual: if a rerender has no New note arrow at all, an open default editor stays attached until Save/Cancel or app close.
- Offline final verification: `npm test` 113 test files passed, 0 failed (Node 26 file-level reporter); `npm run check` passed; `git diff --check` and `git diff --cached --check` clean. No live Foundry was used; browser pixels and native Foundry internals remain unverified.
- Coordinator approved the exact 17-path staged code/test diff after re-review. SHA-256 of `git diff --cached --binary`: `6ee34d667b5509bcbab2046d27fc514e9e6609ecc6c17bfdf309fead8050f218`. This approval is for the staged Stage 7 paths only, excluding the two pre-existing documentation paths.
- Implementation and approval record commit: `ef676ca` (`b417aab..ef676ca`). Exact committed diff SHA-256: `0b438245c73ff72ba5f4bec6003c5cad4c6b8f22940b7503adc556dfdbb56005`.

## Post-acceptance documentation correction (2026-11-30)

The user clarified that the formatting-only `08-ui-map.md` change was accidental;
it was restored to its tracked content. The authoritative `UI-plan.md` was added
to the branch and marked as implemented through Stage 7. This does not change the
reviewed implementation or its offline verification results.
