# Offline validation and acceptance

No live Foundry, browser-to-world connection, live macro, socket client to a real world or Foundry process. Existing fake Foundry/jsdom tests are explicitly allowed. All pixel/asset tests inject inputs. Avoid network, actual CORS servers and real eight-second timeout waits.

## Commands

Repository root, Node 22 compatible:

```sh
npm test
npm run check
node --test tests/appearance-schema.test.mjs tests/appearance-registry.test.mjs tests/appearance-resolve.test.mjs
```

Place new tests directly under tests/ as `appearance-*.test.mjs` so existing npm test glob runs them. Helpers/fixtures may be under tests/appearance/. No new test runner. Relevant existing focused tests are named in stage gates; run the actual file names from the repository. Do not execute an empty glob or weaken old tests to conceal regressions.

New tests below may be grouped into fewer files when fixtures overlap, but every acceptance row needs a real behavioral assertion. New suite timeout target 60 seconds on a normal development machine; full-suite budget 120 seconds. If exceeded, diagnose leaked handles/unbounded waits instead of launching Foundry or repeatedly waiting. Use injected timers, deferred promises and explicit microtask flushing; no new arbitrary sleep-based tests. These budgets are engineering checks, not a hard cross-machine benchmark.

## Test matrix

| Suggested file | Required behavior |
| --- | --- |
| appearance-schema | Full kind/settings validation; invalid vs missing reference; duplicate IDs; limits; prototype pollution; reset/unset, false/null, array replacement; unknown versions preserved; illegal category/target rejected |
| appearance-registry | Built-ins protected; defensive freeze; deterministic list; unregister/register restores unknown reference; no persisted callback; extension Auto opt-in only; event listener exception isolation |
| appearance-resolve | Defaults/definition/overrides order; literal/swatch/saved/live reference; cycles/depth; no writes/fetches; immutable output; selective dependency key changes; readable fallback keeps saved ID |
| appearance-storage | Shared sender GM gate for background, no-active-GM, actor identity, stale lease/revision, trashed/missing/incompatible target, authority switch mid-operation, latest request dedupe, failed write gives no success; body/revision/hash unchanged |
| appearance-private | Active owner/page access required, wrong user denied even if GM, coordinator lease loss, stale workspace, simultaneous local API queues, no unguarded expectedRev null, no private data in public events |
| appearance-presets | Omitted fields preserved, later preset edits don't affect objects, named targets required, one-aggregate atomic update, preflight denial zero writes, explicit partial receipt, cross-aggregate atomic-scope rejection, injected second-write failure correct applied/notAttempted |
| appearance-preservation | Shared/private normalization, transfer both ways, clipboard/paste, publish, route splitting/copy, trash/restore, unknown future version; unavailable provider IDs and all valid override values survive; source body/geometry/endpoint IDs byte-for-byte unchanged where identity is not intentionally remapped |
| appearance-palettes | Duplicate merging stable; all-transparent image; cache dedupe/LRU; stale A→B→A rejection; timeout/failure/scene-color fallback; saved colors after source deletion; manual restoration; independent interface/background bindings |
| appearance-publication | GM viewed scene differs from active; followers on different scenes receive same world result; no client image read; publisher failover/revision checks; previous snapshot while loading; no GM last-good behavior; no URLs in publication |
| appearance-shared-interface | active-GM-only shared interface writes; player/non-active-GM denial writes nothing; `followGM` true/false/absent semantics; followers use the durable snapshot only; no-GM retention; malformed/corrupt snapshot fallback including incomplete token sets; missing interface-definition retention and recovery republish; missing swatch/palette references resolve to their stored fallbacks and still publish; no personal values or URLs in the snapshot |
| appearance-interface | Light/dark pathological color pairs, per-surface corrected text, on-accent/semantic ratios, selection distinct from focus/hover, requested values preserved, no false passing diagnostics, bindRoot restores only owned unchanged properties |
| appearance-assets | Safe paths/HTTPS, traversal/scheme/credentials rejection, external SVG only, load status/invalidation, timeout cleanup, failed→refresh→ready, unavailable image fallback, concurrency and LRU limits |
| appearance-renderers | Auto legacy fixtures for plain/document/profile/malformed slots, explicit renderer selection, sanitized output, thrown/async/missing support fallback, readOnly task behavior, no Markdown mutation, cache invalidation for font/image/renderer changes, observer disposal |
| appearance-geometry | Tile pan/zoom, cover crop, four independent edges and corner ownership, frame screen thickness, silhouette identity through transforms, deterministic tear, stable pin point when art dimensions change, stamp corner fixed as size changes |
| appearance-links | Note/pin/preview same stroke output, all material layers/dashes, hang geometry retained, missing material preserves color/thickness, hit paths and anchors unchanged |
| appearance-runtime | init/ready order, old themes API coexistence, saved library isolation, unavailable before ready, late registration, document invalidation, missing provider recovery, one listener set/dispose, no automatic current-root binding |
| Existing tests | All previously passing tests still pass, particularly theme, scene-palette, sizing, geometry, pin routing/transfer/gestures, private/transfer, note protocol, editor, UI smoke and removals |

## Preservation and security assertions

Do not only test normalizer output against another invocation of that normalizer. Use explicit fixtures and negative writes. Socket tests must inspect stored documents and acknowledgements. A spy proving a helper was called is insufficient evidence of authorization. Private tests must exercise serialization round trips, not just input object equality. Definition absence and missing image are different cases.

Current jsdom smoke replaces cleanHTML with identity in some tests; the new sanitizer tests must inject a real bounded sanitizer stub that removes dangerous nodes/attributes and assert the host calls it after extension output. This proves the boundary, not Foundry sanitizer internals. Use input such as event-handler attributes and script nodes. No assertion of a JavaScript sandbox for trusted companion code.

Real CSS pixel quality and actual Foundry DataModel internals cannot be certified by offline mocks. Validate new optional fields through tests/schema and fake models and state the remaining integration limitation. Do not work around that limitation by launching Foundry. No screenshot requirement for this API-only delivery.

## Final completion checklist

- [ ] All seven stages (0–6) recorded with independent review gates.
- [ ] Registry and facade documented with runnable-in-test examples.
- [ ] No global/write side effects from pure imports/resolution.
- [ ] Every target has strict write validation, permissions and revisions.
- [ ] IDs survive unavailable definitions, assets and serialization.
- [ ] Background and interface have independent settings/bindings.
- [ ] New API operations accurately describe deferred current-UI painting.
- [ ] No existing UI/CSS/controls/manifest/localization changes introduced.
- [ ] Placement defaults stored, future creation integration explicitly deferred.
- [ ] Runtime, subscriptions and async resources dispose cleanly.
- [ ] Full offline suite + syntax check passed after final code changes.
- [ ] Independent reviewer findings resolved and coordinator approval precedes each commit.
- [ ] Existing user changes excluded from task commits; branch appearance-api; no push/merge.
