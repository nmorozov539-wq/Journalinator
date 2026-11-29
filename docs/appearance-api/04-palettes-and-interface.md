# Scene palettes and interface resolution

## Pure extraction and asynchronous service

Retain existing OKLab/OKLCH conversion, deterministic clustering and 64x64 sampling in scene-palette.mjs. Extract reusable helpers into appearance/color.mjs and appearance/palettes.mjs; legacy exports remain available through re-exports/adapters and keep current tests passing. Existing sceneTheme/paletteToTheme remains for old callers; new service never relies on its material defaults.

New palette result:

```js
{version:1,swatches:[{id:'s0',color:'#rrggbb',weight:0.4}],
 roles:{canvas:'#rrggbb',surface:'#rrggbb',accent:'#rrggbb'},
 source:{sceneId:null,sourceKey:null}, extractionVersion:1}
```

Sampling/clustering remains six clusters, eight iterations. Sort clusters by weight descending then hex lexical order for ties. Merge clusters whose Euclidean OKLab distance is <.025 using weighted centroid; repeat in that stable order. Drop transparent pixels using existing analyzer behavior, omit empty clusters, normalize weights. Assign s0... after final sort. Reuse existing muted-surface and accent derivation for suggested roles; canvas is the derived quiet background, not necessarily s0. Do not invent randomness or depend on browser color profile for the pure analyzer. Image pixels and extraction-version fixtures are the test inputs. An all-transparent or unparseable buffer returns no palette with diagnostic.

Saved palettes copy actual colors, IDs and roles. Source metadata is informational. Removing/changing a scene does not affect saved colors. Personal palette removal leaves referring settings intact; they use their per-reference fallback. Saved palette IDs do not imply live following.

`appearance/scene-service.mjs` owns async extraction with injected source reader, loader, scheduler and snapshot publisher. Runtime source policies:

- viewer = canvas.scene, then game.scenes.active, using current initialLevel/firstLevel/background/img precedence.
- world = game.scenes.active only. Never use the GM's viewed canvas scene for shared publication.
- sourceKey = scene ID + image source + configured scene color + extractionVersion. Runtime key may contain source; published key is a deterministic hash, never raw URL.

Maintain separate generation counters for viewer and world streams. Increment on relevant scene/image/color change, binding change, disposal and authority change. Capture sourceKey and generation before work. Commit completion only if both still match and world publisher is still active GM. Cancel loader if possible; stale-result rejection is mandatory even when cancellation fails. Slow A→fast B→A completions cannot overwrite the latest A generation.

Cache completed palettes by sourceKey using LRU max eight, deduplicate in-flight loads. Decode one 64x64 buffer, reuse it across consumers. One viewer/world stream each, asset loader overall concurrency four. A load times out after eight seconds using existing timeout behavior; tests use injected timers. No polling or automatic unbounded retries. Retry on explicit refresh or source change.

While a new source is loading, retain last-good effective palette. On terminal image failure try configured scene color (parse hex, expand to synthetic constant-color buffer and run same analyzer), then resolve appearance fallback/manual values. Do not retain previous-scene colors indefinitely after a known terminal failure. State `{status:'idle'|'loading'|'ready'|'fallback',generation,sourceKey,palette,diagnostics}` distinguishes stale-while-loading from current success. Resolve never waits for this service.

Disabling live nulls the binding, preserving stored manual color/roles. Background and interface bindings are independent. One viewer palette can serve both. Definitions and palettes do not write personal settings automatically.

## Authoritative shared background publication

Use existing `game.users.activeGM` selection, not a second election protocol. Only that GM extracts/publishes a world palette when shared background has live source world. Other GMs and players consume the world snapshot. Personal/interface bindings use viewer scene independently.

Register hidden world setting appearanceSceneSnapshot with default null. Persist:

```js
{version:1,revision:1,sceneId:'...',sourceKey:'hash',
 publisherId:'...',authorityEpoch:'...',status:'ready'|'fallback',
 palette:{version:1,swatches:[...],roles:{canvas,surface,accent},extractionVersion:1}}
```

No URLs, source pixels, titles, note content or private settings. If no usable image or scene color, publish status fallback with palette null so each resolved shared background uses its own configured fallback; do not publish a player-specific fallback. Reuse the existing edit authority epoch as a token only; never modify edit authority state from palette code. Revalidate publisher, epoch, generation, active scene and source immediately before write. Increment persisted revision from current snapshot; serialize world snapshot publication. Ignore broadcasts from former GM; use Foundry setting updates as durable authority and socket identity checks for any optional invalidation messages. Do not create a new socket publication channel.

Persist one final result per source change, not loading/progress frames. Last-good snapshot remains while extraction runs. With no active GM, followers retain last persisted snapshot even if scenes change, with stale/no-publisher diagnostic. If no snapshot exists, use shared fallback. On GM activation/failover, schedule fresh world extraction and retain last-good until completion. Followers never independently derive the GM background, even if they cannot read the scene asset. Tests simulate different viewer scenes and unavailable client images.

Runtime hooks: canvasReady for viewer; updateScene for relevant active/viewed image, color or active-state changes; createUser/updateUser/deleteUser/userConnected (the same hooks as startEditResync) for active-GM/source reevaluation; updateSetting for shared binding/snapshot. Use a single refreshSource check to deduplicate hook bursts. Hook IDs are owned/disposed by runtime service. No app re-render hook changes in this delivery.

## Authoritative shared interface publication

The active GM is the single writer for the shared interface, just as for the shared background.

- Register hidden world setting `appearanceSharedInterface` for the active GM's interface envelope and `appearanceInterfaceSnapshot` for the published result.
- `{kind:'shared-interface'}` is an interface-only target. The active GM plans and applies it; a player or a connected non-active GM is denied and writes nothing. The serialized adapter re-checks authority immediately before each write.
- The active GM resolves the shared interface against the **world** palette (`game.scenes.active`), never the GM's viewed canvas scene, and publishes:
  `{version:1,revision,source:{kind:'shared-interface'},publisherId,authorityEpoch,status:'ready'|'fallback',interface,interfaceKey}`.
  `interface` is the complete resolved interface value (roles, semantic colors, tokens and mode). `interfaceKey` is a deterministic hash of the resolution key, never raw context or palette text. Revisions increment monotonically; an identical resolved interface against a valid current snapshot does not write or bump the revision. Malformed snapshot metadata is repaired on the next publication and may bump the revision.
- Only the active GM publishes. A queued or in-flight publication re-checks authority and disposal immediately before the write.
- Followers resolve `followGM:true` from the durable snapshot only. They never read or independently derive the shared-interface envelope. An absent or malformed snapshot falls back to built-in interface defaults with a visible diagnostic; a malformed `ready` snapshot is rejected as fallback rather than painting partial roles or tokens.
- The last durable snapshot remains authoritative while a new source loads, while no GM is active, and when the shared interface envelope is unreadable, incompatible or references a missing interface definition/asset. Those conditions skip publication instead of replacing the last good look with defaults. Missing swatch/palette colour references are different: they resolve to their stored per-reference fallback and still publish, preserving the reference.
- Re-evaluate publication on palette changes, definition/asset registration or recovery, shared-interface setting changes, active-GM changes and runtime start. Coalesce triggers; do not publish loading/progress frames.
- The snapshot contains no viewer IDs, personal interface values, source URLs, asset references or private data. It is world-readable because it is shared appearance, not private state.

## Interface color algorithm

Eight requested inputs: base, panel, raised, control, text, mutedText, border, accent. Additional semantic defaults: success #53936b, warning #c79848, danger #b85347, privateWorkspace from the current theme's private cue if present, otherwise #8b69a5. Preserve explicit semantic overrides. Built-in compatibility roles use current theme literals, with panel for unsupported raised/control. Manual mode is light/dark, used for deterministic adjustment direction; live binding uses extraction's existing light/dark luminance threshold .64.

Live replaces effective surface family and accent only: base from palette surface; panel/raised/control derive by OKLab L deltas (+.025,+.05,+.04 in dark; -.015,+.02,-.025 in light), clamp/gamut-map. It does not overwrite requested roles. Requested text/muted/border/semantic values remain candidate inputs to readability derivation.

Pure resolveInterface returns requested inputs plus effective tokens and adjustment diagnostics. Use sRGB relative luminance contrast calculation, existing conversion math, no browser CSS parser. Target primary and muted text ratio >=4.5 against all four surfaces; text on accent and semantic fill >=4.5; focus and meaningful control border >=3 against adjacent surfaces. These are project acceptance thresholds, not a claim of complete accessibility certification. Disabled text is exempt but never the only indication of state.

Adjustment algorithm: hold surfaces, vary candidate text L in OKLab with 24-step binary search toward black or white, select least-change passing candidate. Check both directions; if none passes against all surfaces, return per-surface text variants using best black/white and diagnostic. Core text is base variant; adapters use the surface-specific onBase/onPanel/onRaised/onControl variants. Border/focus may likewise have surface variants; never silently change requested settings or label a failing ratio as passing. Gamut-map by reducing chroma at fixed L and hue, 24 iterations, then convert to #rrggbb. Preserve hue where possible. Alpha overlays compute effective composited sRGB before checking foreground ratios.

Derived named tokens include onAccent, onSuccess/onWarning/onDanger, hover, pressed, selected, selectedText, focus, focusOuter, disabledText, disabledFill, shadow, backdrop, plus per-surface text/border/focus variants. Hover/pressed are accent composited over control at .08/.16; selected uses .20 accent over panel with selectedText corrected independently. Focus uses accent corrected for >=3 plus a contrasting outer ring; no reuse of selection as focus. Disabled text uses .45 text over control, disabledFill .5 control over base. Shadow black at .28 dark/.18 light; backdrop black .50 dark/.35 light. Store numeric alpha, not executable CSS in settings.

Token emitter uses fixed `--jn-ap-*` property names. bindRoot tracks prior values of each owned property and restores them on dispose only if still equal to its last written value (do not overwrite another owner). Updates remove obsolete owned values. This delivery does not bind JournalApp or existing dialogs, replace --jn-* legacy tokens, or change stylesheets. Future owned-dialog root plumbing is specified in doc 08; Foundry native FilePicker remains untouched.
