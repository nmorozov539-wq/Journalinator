# Staged implementation and coordinator assignments

Every stage ends with a coordinator gate: inspect worker diffs, independent reviewer report, resolve findings, run stage checks, record approval, then optionally commit only that stage's changes. Subagents do not commit. Preserve baseline dirty hunks even in files this task must touch. No branch except appearance-api. No live Foundry. No implementation on main.

## Stage 0 — baseline and branch

Coordinator only: read all work-order files, inspect new repository instructions, verify main/HEAD/dirty state, record baseline in doc 09, create appearance-api branch. Run existing npm test and npm run check once. Record any changed baseline; do not treat planner's result as proof current source still passes. Save pre-existing diffs/hashes outside tracked source for comparison. Keep planning documents available on implementation branch, optionally committing them alone after review. Do not commit unrelated work.

Gate: branch correct, baseline established, every dirty path classified, no UI or live-world work started.

## Stage 1 — pure contracts, registry, defaults and resolution

Files to create:

- scripts/appearance/types.mjs (JSDoc contracts and exported category/kind constants)
- schema.mjs (shared validators, patch application, size limits)
- registry.mjs (immutable Map registry, revisions and missing-ref handling)
- defaults.mjs (complete defaults)
- builtins.mjs (imports/projections of current built-in assets/styles)
- legacy.mjs (pure old-to-new projections)
- resolve.mjs (domain dispatch and dependency keys)
- events.mjs (subscriptions/coalescing)

All paths after the first are within scripts/appearance/. Split domain resolver implementations into resolve/background.mjs, interface.mjs, note.mjs, link.mjs, pin.mjs, stamp.mjs; resolve.mjs is dispatch. Registry itself has no Foundry dependency. No DOM rendering, persistence or source mutations in this stage.

Parallel assignments: worker A schema/types/patch tests; worker B registry/events; worker C built-in inventory/legacy projections after types fixed. Coordinator owns defaults/resolve integration and public contract consistency. Freeze typed payloads and test fixtures before B/C consume. Independent review checks unknown IDs, off/reset semantics and no registry-to-storage coupling.

Register every current BOARD_BACKGROUND_IDS background and texture, current paper/font-compatible materials, all PIN_STYLES (default alias maps enamel), all STAMP_IDS, linen/double link recipes and built-in renderers/effects. Namespaced built-ins use documented prefix patterns. Font remains a bounded material property, not a new registry kind. Keep legacy theme API intact. Capture exact defaults in fixtures, not brittle source string matching.

Gate tests: appearance-schema, registry, resolve and compatibility fixtures; existing registries/theme/presentation/stamps tests. Validate JSON portability, immutable copies, unknown ID retention and no writes on resolve.

## Stage 2 — additive persistence and authority

Create adapters/preferences.mjs, adapters/shared.mjs, adapters/private.mjs, storage.mjs, presets.mjs. Modify data/note-model.mjs and data/layout-model.mjs for nullable fields; socket.mjs for acknowledged commands/replies; private-store/private-session and reusable private mutation seam; private-transfer and explicit creation/copy/route/trash serializers. Keep UI callbacks and default payload behavior identical.

One worker owns shared schema/socket; another owns private adapters/normalization after shared envelope contract is stable; another owns pure preset planner and client settings adapter. Coordinator owns integration, shared-private transfer junction and any file contested by workers. Do not allow simultaneous writes to socket, models or private-store. No app paint changes. PrivateWorkspace edits may only extract/reuse persistence logic without changing rendered output or interaction behavior.

Preservation matrix must include every explicit reconstruction listed in doc 03. Add valid-but-missing provider IDs to fixtures to catch accidental normalization into defaults. Maintain old core schema guards and body history behavior. Keep geometry/endpoint IDs identical across appearance-only writes.

Gate: permission-negative tests, stale rev/lease/failover/no-GM cases, storage failure, private conflict and every copy/trash/publish path pass. Cross-target preset partial failures report accurately. Existing integration/private/transfer/note-protocol suites pass. Coordinator verifies no accidental change to old rendering or existing API persistence semantics.

## Stage 3 — palette service and interface tokens

Create color.mjs, palettes.mjs, scene-service.mjs, assets.mjs and interface.mjs. Refactor/re-export existing scene-palette pure functions without changing sceneTheme behavior. Implement world snapshot publisher in adapter code; service lifecycle wired only in Stage 5. No automatic token binding to current roots.

Workers: color/extraction; scene lifecycle/snapshot with fake scheduler; interface tokens/bindRoot. Asset manager single owner shared with rendering stage. Coordinator reviews generation/authority checks and final fallback chain.

Gate: image failure/CORS/timeout, A→B→A stale completions, failed cache retry, saved palette independence, two viewers/different scenes, active-GM switch and no-publisher behavior. Color contrast and token cleanup fixtures pass. Existing scene-palette/theme tests pass. No test uses network or real image load timeout.

## Stage 4 — detached renderer machinery

Create render/background.mjs, note.mjs, link.mjs, pin.mjs, stamp.mjs, silhouette.mjs, measurement.mjs. Reuse current pure parser/Markdown/tear/thread/anchor helpers. Host owns sanitization/measurement and cleanup. No modifications to current CSS, card DOM, canvas rendering, picker guards or options.

Workers can own background+frame geometry, note host+effects/measurement, and link+pin+stamp adapters in parallel after asset/resolver contracts pass. Coordinator integrates returned shapes/API and verifies all helpers remain detached. Tests render with jsdom and injected measuring/asset services.

Gate: built-in Auto fixtures match existing parser/render behavior; custom renderer failure returns body; stable pin attachment; stamp corner under resize; shared polygon for paper/outline/fade; world tile/viewport cover/four frame edges; link parity for note/pin/preview. Registering a provider alone changes no current note or existing UI.

## Stage 5 — runtime facade and lifecycle

Create api.mjs and runtime.mjs; init.mjs installs facade and hidden settings, registers built-ins, loads libraries, bridges legacy themes, subscribes runtime source changes, emits ready hook. Use Object.assign/augment existing game.journalinator instead of replacing other APIs. Runtime adapters own all Foundry/global access; pure modules stay importable offline.

Bridge late legacy theme registrations into new compatibility definitions using explicit conversion. Alias each original legacy theme ID as `journalinator:legacy-<64hex>`, where suffix is SHA-256 of its UTF-8 ID, retaining case and storing the original ID as provenance. Register separate background/interface kinds with this same ID. Compute with injected crypto; bridge asynchronously, leaving legacy themes.register synchronous and its original return/persistence/hooks unchanged. Do not invent a second palette extraction path or replace current themes. A failed bridge emits diagnostic without breaking the old registration.

Facade is usable from console/companion code after init; methods needing ready documents return unavailable until ready, no hidden side effects. Set up source services after startEditResync initializes epoch. Subscribe to definition, palette, player color, scene and document/setting updates; maintain target dependency invalidation and disposal. Ensure updating private state does not broadcast values to public subscribers or hooks; expose only authorized target IDs/events per local viewer.

Gate: fake init/ready smoke verifies themes coexistence, hook order, registration once, unavailable pre-ready state, idempotent runtime initialization/disposal, late definitions restore appearance, subscriber cleanup. Current JournalApp offline smoke output/actions remain unchanged. No new stylesheet/manifest entries.

## Stage 6 — acceptance, examples and final handoff

Coordinator runs one full npm test and npm run check after all fixes, checks diff against baseline, checks no UI/public API regressions, and obtains independent final review. Update doc 09 with real files, commands/results, commit approval records and limitations. Update this directory's examples only if signatures were corrected consistently across all specifications; do not silently redesign contracts. Add contributor-facing docs under this directory, not an unrelated documentation rewrite.

Final gate: all rows in doc 07 pass; remaining visual/browser verification is explicitly outside scope and not a failure requiring live Foundry. Commit approved implementation chunks on appearance-api only. Do not merge/push. Report branch, commits, tests and the location of the future UI map. No claims that current app surfaces already render the new settings.
