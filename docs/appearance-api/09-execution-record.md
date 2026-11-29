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
