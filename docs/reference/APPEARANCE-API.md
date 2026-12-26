# Appearance API for code contributors

This is the source map for Journalinator's appearance system. It describes the shipped
implementation in `scripts/appearance/`, the public `game.journalinator.appearance`
facade, and the rules new appearance work must preserve. It is not a user guide.

The appearance system has two layers:

- **Pure data and resolution** — schema, registry, resolvers, presets and detached renderers.
  These modules import in bare Node and never touch Foundry, the DOM or `game`.
- **Runtime and adapters** — the composition root in `runtime.mjs` wires Foundry settings,
  documents, permissions, the GM socket and the private workspace into that pure core.

Do not replace this with module-local appearance state, bypass an adapter's permission/revision
checks, or save resolved defaults back to storage. Storage holds sparse overrides; defaults and
fallbacks are computed on read.

## Data flow

```text
stored envelope
      │  adapter.read()
      ▼
effectiveInput ──► resolveAppearance() ──► frozen resolved value
(legacy fallback)      defaults → definition defaults → saved overrides → bindings
      │                                        │
      │                                        ├─► renderers.renderNote() → DOM
      │                                        ├─► renderers.renderBackground() → paint commands
      │                                        └─► interface.resolveTokens() → --jn-ap-* values
      └─ revision / diagnostics / requestedIds
```

Resolution order is fixed:

1. category defaults (`defaults.mjs`)
2. defaults from the selected definition (`registry.mjs`)
3. stored overrides / an optional draft patch
4. derived values (contrast-corrected interface tokens, resolved asset descriptors, player colour,
   geometry-dependent render data)

A missing definition, asset, swatch or palette falls back locally and reports a diagnostic. The
requested id remains in `requestedIds`; resolution never rewrites stored data.

## Public facade

The runtime installs the facade at `game.journalinator.appearance` and fires
`journalinatorRegisterAppearance(api)` after built-ins, legacy themes and sources are ready. The
facade reports `apiVersion: 1`.

```js
Hooks.on("journalinatorRegisterAppearance", api => {
  // Register session definitions here, not in a top-level game access.
  api.definitions.register({
    schemaVersion: 1,
    id: "mymod:swatch-teal",
    provider: "mymod",
    kind: "swatch",
    label: "Teal",
    defaults: { color: "#2f7f7a" }
  });
});
```

The facade is frozen. Its surface is:

| Member | Purpose |
| --- | --- |
| `definitions.register(definition)` | Validate, freeze and register one session definition; preloads its asset defaults; emits a `definition` invalidation. |
| `definitions.unregister(kind, id)` | Remove a non-built-in session definition. Built-ins cannot be removed. |
| `definitions.get(kind, id)` / `list({kind, domain})` / `revision` | Read the immutable registry. |
| `definitions.refreshAssets(kind, id)` | Re-attempt asset loading for one definition. |
| `settings.read(target)` | Synchronous snapshot: `{stored, effectiveInput, revision, diagnostics}`. |
| `settings.plan(request)` | Synchronous validation/permission/revision plan; never a write. |
| `settings.apply(request)` | Asynchronous write through the target's adapter; emits a `settings` invalidation when changed. |
| `settings.refreshAssets(target)` | Force asset retries for the target's resolved references. |
| `resolve({target, context, draft})` | Pure resolution with caching, diagnostics and dependency metadata. |
| `subscribe({target}, listener)` | Coalesced invalidation subscription; returns an unsubscribe function. |
| `renderers.renderNote/Link/Pin/Stamp/Background(input)` | Detached render helpers. |
| `interface.resolveTokens(resolvedInterface)` / `bindRoot(root, resolvedInterface)` | Emit and bind `--jn-ap-*` CSS custom properties. |
| `presets` | Personal/session appearance presets (see below). |
| `palettes` | Saved/manual personal palette library and retired status (automatic extraction is retired). |

`settings.plan`/`apply` accept `{target, patch, expectedRevision, expectedWorkspaceRevision,
lease, requestId}`. `expectedRevision: null` means "no precondition"; an integer is checked
against the stored envelope. A stale revision returns `staleRevision`.

## Targets, categories and storage

Every read/write identifies an appearance **target**. A target has a `kind`, a strict allowed
field set, and one or more categories. Unknown fields and unsafe ids are rejected before any
lookup.

| Target kind | Required fields | Categories | Stored in |
| --- | --- | --- | --- |
| `viewer` | `userId` (current user only) | background, interface, placement | Client setting `appearancePreferences`, per-user envelope |
| `shared-background` | — | background | Shared layout page `system.appearance` |
| `shared-interface` | — | interface | World setting `appearanceSharedInterface`; GM publishes `appearanceInterfaceSnapshot` |
| `private-background` | `workspaceId` | background | Private workspace `layout.appearance` |
| `note` | `board`, `noteId`, `workspaceId` when private | note, stamp | Shared note page `system.appearance`, or private note `appearance` |
| `note-link` | `board`, `noteId`, `linkId`, `workspaceId` when private | link | Source note link appearance (legacy `system.links[].appearance`; keyed `system.linkMap.<id>.appearance` in direct writes) |
| `pin-link` | `board`, `linkId`, `workspaceId` when private | link | Layout `system.pinLinks[id].appearance` |
| `anchor-pin` | `board`, `noteId`, `anchorId`, `workspaceId` when private | pin | Layout card `anchors[id].appearance` |
| `board-pin` | `board`, `pinId`, `workspaceId` when private | pin | Layout `system.pins[id].appearance` |

Shared targets must not carry `workspaceId`; private targets must carry it. The target is the
permission and revision boundary: a lease on note A cannot update note B. The pure constructors
in `scripts/appearance/target-builders.mjs` are shared by runtime preload, creation defaults and
the app customization engine; validation and ownership checks stay in the schema and adapters.

The viewer target also carries placement defaults under
`placement: {note, link, pin, stamp}`. A preset applied to a viewer with `placement: true`
writes there; a preset applied to a viewer without it is rejected for placement categories.

## Envelopes and patches

Each stored target holds one versioned envelope:

```json
{
  "version": 1,
  "revision": 3,
  "values": {
    "note": { "material": { "definitionId": "journalinator:paper-cream" } },
    "stamp": { "enabled": true, "definitionId": "journalinator:stamp-compass" }
  },
  "lastWrite": { "requestId": "abc123", "actorId": "user-id" }
}
```

- `values` is keyed by singular category: `background`, `interface`, `note`, `link`, `pin`,
  `stamp`.
- An absent envelope means defaults. A read returns `stored: null` and empty overrides.
- Unknown and future envelope versions are preserved on read, ignored for rendering with an
  `unsupported-version` diagnostic, and rejected on write. A read never migrates or rewrites
  storage.
- Corrupt stored values for the target's own categories are ignored with `invalid-input`; other
  unrelated categories are not allowed to crash the board.
- Envelopes are size-limited (32 KiB) and validated against the target's categories.

Writes use a JSON-patch-like object:

```js
{
  patch: {
    set: { note: { material: { color: { type: "literal", value: "#eee7d8" } } } },
    unset: ["/note/effects/tilt/amplitude"]
  },
  expectedRevision: 3
}
```

`set` paths and values are validated against the category shape. `unset` accepts JSON pointers
only, cannot overlap a set path, cannot contain prototype/dangerous segments, and may only remove
keys within the target's allowed roots. A no-op patch returns `changed: false` without bumping
the revision.

## Category value reference

All colors use a **ColorValue**, never raw CSS strings:

```js
{ type: "literal", value: "#5c437f" }
{ type: "swatch", id: "journalinator:swatch-ink", fallback: "#2f261c" }
{ type: "palette", paletteId: "user-abc:palette-1", swatchId: "s2", fallback: "#8a7a62" }
```

Swatch/palette fallbacks are stored opaquely and only used when the referenced entry is missing.
Colors are normalized to six-digit lowercase hex; arbitrary CSS is never accepted.

Asset references are `{src}`. `src` must be a relative path or an `https:` URL, at most 2,048
characters, with no leading slash, traversal segment, encoded separator, encoded `%25`, control
character or CSS fragment. Bundled assets use a path such as
`modules/fvtt-journalinator/assets/stylized/cork.svg`.

### Background (`background`)

| Field | Shape |
| --- | --- |
| `definitionId` | definition id |
| `color` | ColorValue |
| `live` | `null` or `{source: "viewer" \| "world", role: "canvas"}` |
| `texture` | `{enabled, definitionId, scale: 0.05..20, strength: 0..1}` |
| `picture` | `{enabled, asset, mode: "tile" \| "cover", scale: 0.05..20, crop: {x,y: 0..1}, tint: ColorValue \| null, brightness: 0..2, textureOverlay}` |
| `frame` | `{enabled, definitionId, cornerOwner: "horizontal" \| "vertical", edges: {top,right,bottom,left}, corners: {tl,tr,bl,br}}` |
| edge | `{type: "empty" \| "solid" \| "image", thickness: 0..256, color, asset, fit: "stretch" \| "repeat" \| "fit"}` |
| `lighting` | `{enabled, highlight, vignette: {color, strength: 0..1, start, end}}` |

A stored `live` binding is read-compatible. Automatic scene-colour extraction is retired, so
the runtime supplies no live viewer/world palette; the stored manual color remains in effect
and a present binding reports `live-fallback`.

> **Retired in 0.11.4:** the Frame UI is gone and new backgrounds do not write a `frame` value.
> The stored `frame` shape and the `frame` definition kind remain read-compatible so old presets
> do not lose data and previously saved frames still render. Do not add a new Frame editor or use
> this setting as the storage for another feature.

### Interface (`interface`)

| Field | Shape |
| --- | --- |
| `definitionId` | definition id |
| `mode` | `"light"` or `"dark"` |
| `roles` | `base`, `panel`, `raised`, `control`, `text`, `mutedText`, `border`, `accent` — each a ColorValue |
| `semantic` | `success`, `warning`, `danger`, `privateWorkspace` — each a ColorValue |
| `live` | `null` or `{source: "viewer", surfaceRole: "surface", accentRole: "accent"}` |

The resolver derives readable `on*` colors, hover/pressed/selected/focus/disabled states,
per-surface text variants and semantic on-colors. Adjustments are reported with
`contrast-adjusted` diagnostics; the requested role values remain visible in the resolved value.
A stored `live` binding is read-compatible; scene-derived palette extraction is retired, so the
runtime supplies no live palette and falls back to the stored manual roles.

### Note (`note`) and stamp (`stamp`)

| Field | Shape |
| --- | --- |
| `rendererId` | note-renderer definition id |
| `autoRenderers` | array of up to 32 unique renderer ids |
| `material.definitionId` | note-material definition id |
| `material.color` / `material.ink` | ColorValue |
| `material.texture` | `{enabled, definitionId, scale, strength}` |
| `material.image` | `{enabled, asset, strength: 0..1}` |
| `material.font` | `"default"`, `"serif"`, `"handwritten"` or `"display"` |
| `effects.edge` | `{definitionId, amount: 0..0.2}` |
| `effects.tilt` | `{enabled, seed: 0..0xffffffff, amplitude: 0..15}` |
| `effects.shadow` | `{definitionId}` |
| `stamp.enabled` | boolean |
| `stamp.definitionId` | stamp definition id or `null` |
| `stamp.ink` | ColorValue |
| `stamp.size` | `8..512` |

The renderer definition supplies sizing (`widths`, `minHeight`, `padding`). Renderer selection is
data; content detection (Blank/Document/Profile) happens in the detached note host, not the
resolver.

### Link (`link`)

| Field | Shape |
| --- | --- |
| `materialId` | link-material definition id |
| `thickness` | `0.8..5` |
| `hang` | `0..0.25` |
| `color` / `secondaryColor` | ColorValue (stored compatibility only; ignored for paint) |
| `pattern` | `"continuous"`, `"interrupted"` or `"alternating"` |
| `ends` | `"standard"` or `"loose"` |

Materials are declarative layer recipes (`base` plus `layers` with role, width factor, opacity,
offset, dash and one of the color roles `primary`, `secondary`, `highlight`, `shadow`). Geometry,
endpoint identity, hit paths and routes remain host-owned.

Runtime resolution adds `authorId`, `authorColor` and `threadColor`. The creator's current
Foundry user colour is used first, then the source note author, then the neutral
`#8d8d97` fallback. Threads paint with a slightly muted version of that colour (OKLCH chroma
reduced to 78%). Stored `color`/`secondaryColor` overrides remain readable and are preserved
in data, but never drive thread paint; colour controls are retired.

### Pin (`pin`)

| Field | Shape |
| --- | --- |
| `definitionId` | pin definition id |
| `playerId` | user id or `null` |
| `color` | ColorValue (stored compatibility only; ignored for paint) |

Pin definitions provide `size`, `attachment` and one of four artwork forms: `builtin`, `image`,
`silhouette` (alpha mask tinted by player color) or `layered` (layer images plus an optional
player mask). Appearance never rewrites pin coordinates or link endpoints.

Runtime resolution adds `authorId`, `authorColor` and `playerColor`, using the same
creator → source-note author → neutral fallback precedence as links. Pins use the author
colour as-is. Stored pin colour overrides and saved colour swatches remain read-compatible
but never drive paint.

## Definitions

A definition is validated session data, not a setting. It is cloned, deeply frozen and stored in
the runtime registry. Register it on every load from the `journalinatorRegisterAppearance` hook.

```js
{
  schemaVersion: 1,
  id: "provider:local-id",          // ID_PATTERN, provider must equal the id prefix
  provider: "provider",
  kind: "note-material",            // see table below
  label: "Muted paper",
  labelKey: null,                   // optional localization key
  preview: null,                    // optional {asset, alt}
  defaults: { /* kind-specific, validated */ }
}
```

| Kind | Domain(s) | Defaults contract |
| --- | --- | --- |
| `texture` | backgrounds, notes | `{asset, tintable, tileSize: {width,height}, scale, strength}` |
| `background` | backgrounds | background value without `definitionId` |
| `frame` | backgrounds | frame value (edges/corners); legacy read-compatible, no UI |
| `interface` | interface | interface value without `definitionId` |
| `note-renderer` | notes | `{sizing: {widths: 1..8 increasing, minHeight, padding}}`; optional runtime callbacks |
| `note-material` | notes | note material value without `definitionId` |
| `note-effect` | notes | edge, shadow or tilt recipe |
| `link-material` | links | `{base, layers}` |
| `pin` | pins | `{size, attachment, artwork}` |
| `stamp` | stamps | `{asset, ink, size}` |
| `swatch` | backgrounds, interface, notes, links, stamps | `{color}` |

Built-ins use the `journalinator:` provider and cannot be unregistered or replaced. Names include
`journalinator:background-stylized`, `journalinator:interface-stylized`,
`journalinator:paper-cream|amber|parchment`, `journalinator:edge-rectangle|clipped|torn`,
`journalinator:link-linen|double`, `journalinator:pin-*`, `journalinator:stamp-*` and
`journalinator:auto|plain|document|profile` renderers. See `builtins.mjs` for the complete list.

A `note-renderer` may carry runtime-only callbacks:

```js
{
  apiVersion: 1,
  supports(parsed) { return true; },
  detect(parsed) { return false; },             // optional
  render({ renderMarkdown, parsed }) {
    return { html: renderMarkdown(parsed.body), measureKey: "custom-v1" };
  }
}
```

Callbacks are never serialized. The host still owns parsing, sanitization, measurement, fallback
and the paper shell; a custom renderer owns only the body output. If it throws or returns
unusable output, the host falls back to readable Markdown with a `renderer-error` diagnostic.

### Inspector rendering and Auto priority

The selected-note inspector edits the selected note's `rendererId`; Blank maps to
`journalinator:plain`. Blank, Document and Profile remain switchable visual renderers.
Choosing a manual renderer turns Auto off without changing a single Markdown character.
The source editor remains plain Markdown; its rendered body returns after editing closes.

Auto resolves deterministically in this order:

1. `autoRenderers`, in their stored array order, using the existing synchronous
   `supports` and optional `detect` contract. The first matching candidate wins.
2. Other registered extension renderers, sorted by definition ID (ascending code-point
   order), requiring both `supports(parsed) === true` and `detect(parsed) === true`.
   Registration order does not affect the result. Built-in IDs are excluded here.
3. Built-in Profile when its title/portrait Markdown pattern is complete; otherwise
   Document when there is a nonempty title; otherwise Blank.

Missing candidates and failed detectors are skipped with diagnostics. A selected renderer
that fails to render retains the existing readable Markdown fallback. Auto reports its
resolved ID, including Blank fallback; switching Auto off freezes that resolved type.
Explicit manual types retain their stored selection even when incomplete content needs a
readable fallback. The inspector uses the current editor draft when resolving Auto.

### Selected-note and selected-link inspector interaction

The compact right-edge rail appears while a note or link is selected. It reserves a clipped
canvas viewport and scrolls inside the application. Selecting a note or link, or opening one
of its controls, never pans the canvas. Its sections/popovers start closed, close on Escape or
an outside pointer-down, and reset when the selection changes. Only one bounded panel is open
at a time.

Note sections expose Text, Layer and direct actions (Stamp, Send, History, Delete); Auto and
Type appear only when a registered custom renderer is available. Material, Effects and Save as
preset remain implemented under the hood but are hibernated from the rail. Add image lives on
the card itself. Link sections expose Thread (thickness, hang) and the existing link actions;
Shape (pattern, ends), Material and Presets remain implemented under the hood but are
hibernated from the rail. Colour wells and saved colour swatches are retired; threads take a
muted version of their creator's live Foundry colour, and presets carry no colour fields. The
Link tool is one direct placement button; its default-style chevron/flyout and preset picker
are dormant. Preset selection against the complete stored look still drives the dormant
selected-link preset panel; deviations there show Custom.

Appearance changes are immediate and join the relevant canvas's chronological Undo/Redo
history, including restoration of inherited settings. There is no separate appearance Undo
stack. Canvas history never changes Markdown or native text-editor history. Slider input
frames share one history group through the native change event; queued frames retain their
original selection. Note frames are serialized with rendering changes; canonical link frames
are serialized and coalesced while writes are pending. A conflicting later change refuses the
replay instead of overwriting it. See [Undo and Redo](UNDO-REDO.md) for scopes and limitations.

An appearance write during shared editing borrows the active editor lease. It must not
begin or end a short lease for the same note: releasing that lease can terminate editing.
Private writes continue to borrow their existing editor coordinator. Draft recovery and
forced/lost-lease handling remain owned by the editor session.

Each registration bumps `registry.revision`; unregistration bumps it again. Consumers can use
`revisionFor(kind, id)` internally or simply subscribe to invalidations.

## Resolution results

`api.resolve()` returns a frozen object:

```js
{
  domain: "notes",
  value: { note, stamp },
  diagnostics: [{ code, path, message, ... }],
  dependencies: { definitions: [], assets: [], palettes: [], players: [] },
  requestedIds: { "/material/definitionId": "mymod:paper" },
  key: "stable cache key"
}
```

- The result is cached (up to 128 entries). The key covers the target, effective input, merged
  context, stored revision, registry revision, palette revision and asset revision. Any
  appearance/definition/palette/asset event clears the cache.
- `context` is merged over the runtime context and participates in the key. Callbacks and other
  non-JSON values are stripped from the key; key failures degrade to uncached resolution.
- `draft` is an optional patch used for previews. It is validated against the target's roots and
  never persisted.
- A missing or forbidden **shared** target returns `value: null` and key `unavailable` rather than
  a plausible default look. Private denied targets behave the same way.
- A stored diagnostic makes that resolution uncached so a corrupt result cannot shadow a later
  clean read.
- `dependencies` drives asset preloading and precise invalidation. Add new dependencies when a
  resolver starts reading definitions, assets, palettes or player colours.

Diagnostic codes: `missing-definition`, `missing-asset`, `renderer-error`, `invalid-input`,
`contrast-adjusted`, `live-fallback`, `unsupported-version`.

## Rendering contracts

Render helpers are detached: they build DOM or JSON but do not mutate the application. Hosts
apply the result.

| Helper | Output |
| --- | --- |
| `renderNote` | A `.jn-ap-note-paper` element with `data-jn-appearance-paper`, paint layers (`data-jn-appearance-texture` / `-image`), a `data-jn-appearance-body` child, `--jn-note-ink` and `--jn-note-font`. |
| `renderLink` | SVG `g.jn-ap-link` with `data-jn-appearance-link`, `--jn-ap-link-primary`, `--jn-ap-link-secondary`, `--jn-ap-link-k`, `--jn-ap-link-width`; layer classes `jn-ap-link-*`. |
| `renderPin` | SVG `g.jn-ap-pin` with `data-jn-appearance-pin`; artwork classes and a screen-space hit box independent of art size. |
| `renderStamp` | SVG `g.jn-ap-stamp` with `data-jn-appearance-stamp`; the asset is used as an alpha ink mask. Returns `null` when disabled or unavailable. |
| `renderBackground` | Frozen `{commands, geometry, diagnostics}` in fixed order: fill, texture, picture, picture-texture overlay, lighting, legacy frame edges/corners. |

The interface binder is separate from the legacy theme variables. `resolveTokens()` emits only
fixed `--jn-ap-*` names; `bindRoot(root, resolved)` writes them to an explicitly supplied element
or style declaration and restores only properties it still owns on dispose. `appearance-panel.css`
maps `--jn-ap-*` onto the older `--jn-*` names used by the panel. Do not write arbitrary custom
properties from data, and do not treat the legacy `--jn-*` variables as the canonical API.

## Writes, permissions and authority

- **Shared board (independent editing):** public API writes for `note`, `note-link`, `pin-link`,
  `anchor-pin` and `board-pin` use the same narrow keyed writers as the internal UI
  (`scripts/appearance/direct-shared.mjs`) without a GM relay or active GM. A shared note
  writes only `system.appearance` (and `system.updatedAt`) and requires an existing edit lease
  owned by the current user; link writes use the migration-aware keyed `system.linkMap.<id>`
  path (and `system.updatedAt`); pin-link, anchor-pin and board-pin writes touch only their one
  `system.pinLinks.<id>`, `system.cards.<noteId>.anchors.<id>` or `system.pins.<id>`
  appearance key. Writable state, schema currency, target visibility, locks, lease ownership,
  stale revisions and unsupported targets/versions keep their explicit error codes; public stale
  writes are not silently retried. Presets use these adapter paths where their destinations are
  supported. The direct dispatcher refuses the broad `applyAppearance` message. A GM's own
  shared background is the only direct background write (`scripts/appearance/direct-background.mjs`);
  non-GM background and shared-interface publication keep their GM/active-GM admin policy.
  Private targets keep their owner-scoped adapter behavior.
- **Private board:** writes use the owner-scoped workspace and its revision guard. The
  workspace lock coordinates independent writes within a browser profile when Web Locks are
  available. A note target also uses the active `PrivateEditCoordinator` lock and preserves
  body revisions and history.
- **Viewer preferences:** client-local, serialized per adapter instance, stored per user in
  `appearancePreferences`. Reads expose only the current user's section.
- **Shared interface:** only the active GM may write the world envelope. Followers read the last
  durable published snapshot (`appearanceInterfaceSnapshot`), never an unpublished GM draft. A
  failed or corrupt publication leaves the previous snapshot authoritative.
- **Presets:** `presets.apply` plans first, preflights every group, then writes groups through the
  adapters. A preflight failure writes nothing. Personal presets live in the client library and
  use the user's `user-<lowercase-id>:` namespace; built-ins are protected.

Never trust a local `plan` as authorization. Never write a resolved value back as stored data.
Never use the shared socket for private content or the private CAS for shared content.

## Presets

A preset is JSON data:

```js
{
  version: 1,
  id: "user-abc:my-look",
  label: "My look",
  values: { background?, interface?, note?, link?, pin?, stamp? },
  unset: ["/note/material/font"],
  creationTypeId: "note",       // optional; requires values.note
  content: "# Optional starting text" // optional; personal note presets only
}
```

The facade exposes `presets.validate`, `presets.register(raw, {persist})`, `presets.get`,
`presets.list`, `presets.remove`, `presets.plan({id|preset, destinations, allowPartial,
allowNonAtomic})` and `presets.apply(...)`. `destinations` maps a category to a target (or
`{target, placement: true}` for viewer placement). Applying copies values; it never links the
target to the preset. `content` is carried only for personal note-creation presets and is not an
appearance category.

`presets.plan`/`apply` group writes by aggregate. Applying to multiple separate documents is not
one atomic Foundry write; the receipt reports applied, failed and not-attempted groups.

## Desk surfaces

`scripts/appearance/desk-surfaces.mjs` defines ten fixed desk materials in dark-then-light
order: Night, Graphite, Ink, Ember, Wood, Chalk, Museum, Linen, Kraft and Azure. Each pairs a
desk background marker with an interface palette resolved through the real interface resolver.
Personal desk preferences select one surface and an optional vignette; the canvas paints it
locally without writing journal data or changing note materials.

## Palettes

Automatic scene-colour extraction, sampling and refresh are retired. `api.palettes` now exposes
saved/manual palette helpers: `save({id, label, palette})`, `get`, `list`, `remove` and `status`
(`viewer`/`world` both report `{status: "retired", hasPalette: false}`). Saved palettes are plain
data in the same client library as presets and are referenced by
`{type: "palette", paletteId, swatchId, fallback}` colors; stored palette references remain
read-compatible.

## Subscriptions and hooks

```js
const unsubscribe = api.subscribe({ target }, event => {
  // event: {type, types, targets, registryRevision, paletteRevision}
});
```

Invalidations are coalesced per microtask. A target-scoped subscriber only receives events whose
target list contains that target; a global subscriber receives everything. Listener errors are
isolated and logged.

Runtime hooks:

- `journalinatorRegisterAppearance(api)` — once, after built-ins and legacy themes load.
- `journalinatorAppearanceChanged(event)` — settings/palette/asset changes.
- `journalinatorAppearanceDefinitionChanged(event)` — definition changes.
- `journalinatorRegisterThemes(themes)` — the separate legacy theme API; not part of appearance v1.

## Source map

| Area | Files |
| --- | --- |
| Public facade and cache | `api.mjs`, `../author-colors.mjs` |
| Vocabulary, limits, diagnostics | `types.mjs` |
| Validation, envelopes, patches | `schema.mjs`, `schema/` |
| Defaults and built-ins | `defaults.mjs`, `builtins.mjs`, `desk-surfaces.mjs` |
| Registry | `registry.mjs` |
| Resolution | `resolve.mjs`, `resolve/` |
| Storage planning | `storage.mjs` |
| Adapters | `adapters/shared.mjs`, `adapters/private.mjs`, `adapters/preferences.mjs`, `adapters/shared-interface.mjs` |
| Direct writers | `direct-shared.mjs`, `direct-background.mjs` |
| Runtime/hooks | `runtime.mjs`, `runtime/` |
| Presets and palettes | `presets.mjs`, `palettes.mjs` |
| Interface tokens | `interface.mjs`, `render/` |
| Legacy projections | `legacy.mjs` |
| Shared target constructors | `target-builders.mjs` |
| App customization operations | `scripts/app/journal-app/appearance-engine.mjs` (non-DOM target resolution, canonical writes, renderer selection, note preset snapshots) |
| App UI wiring | `scripts/app/journal-app/appearance-bridge.mjs` (panel/dropdown lifecycle, root binding, callback forwarding) |
| CSS mapping | `styles/appearance-panel.css` |
| Tests | `tests/appearance-*.test.mjs`, `tests/pen-menu-ui.test.mjs`, `tests/patch-notes.test.mjs` |

## Extending appearance

Before changing a field, trace it through: type constant → schema validator → patch shape →
defaults → resolver → renderer/adapter → tests. A field that stops at one of those layers is not
a working appearance option.

- **New definition only:** add a validated `defaults` shape in `schema/definitions.mjs` if the
  kind is new; register at runtime or install a built-in; add asset/fallback tests.
- **New value field:** update the category validator (`schema/values.mjs`), the patch whitelist
  (`schema/patches.mjs`), defaults, resolver, renderer and tests. Keep old envelopes readable.
- **New target kind:** update `TARGET_KINDS`/`TARGET_CATEGORIES`, the target field whitelist, the
  adapter's `sourceFor`/storage mapping, preset category compatibility and permission tests.
- **New renderer output:** keep it detached, sanitize HTML, bound any input, and add the DOM/class
  hooks and dependencies needed for invalidation/preload. Do not add raw CSS/HTML from data.
- **New interface token:** add it to `CORE_TOKENS` or the relevant token group in `interface.mjs`,
  emit it from `resolve/interface.mjs`, and map it in `appearance-panel.css` if the panel needs it.

Run `npm test` and `npm run check`. The offline suite uses Node and jsdom with a fake Foundry
harness; it is regression evidence, not live pixel or multiplayer verification.
