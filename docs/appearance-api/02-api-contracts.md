# API and data contracts: version 1

Use ESM JavaScript and JSDoc. Pure modules must import without Foundry, DOM or game globals. Runtime adapters inject dependencies. No new runtime packages, TypeScript conversion or schema framework.

## Public facade

Augment `game.journalinator` at init, preserving `.themes`:

```js
game.journalinator.appearance = {
  apiVersion: 1,
  definitions: { register, unregister, get, list, refreshAssets },
  settings: { read, plan, apply, refreshAssets },
  presets: { register, get, list, remove, plan, apply },
  palettes: { extract, save, get, list, remove, refresh, status },
  resolve, subscribe,
  renderers: { renderNote, renderLink, renderPin, renderStamp, renderBackground },
  interface: { resolveTokens, bindRoot }
};
```

- `definitions.register(definition)` is synchronous; returns a defensive, deeply frozen definition. Reject duplicate (kind,id). `unregister(kind,id)` returns boolean, cannot remove built-ins. `get(kind,id)` returns definition or null, never a substitute. `list({kind,domain}={})` sorts by ID. Definitions are session registrations, not settings. Companions re-register each session. No hot replacement: unregister/register explicitly. Runtime revision increments only on successful registry changes.
- `settings.read(target)` returns `{stored,effectiveInput,revision,diagnostics}` synchronously from cached/document snapshots. Stored null means absent. effectiveInput includes legacy projection. Never writes.
- `settings.plan({target,patch,expectedRevision,expectedWorkspaceRevision?,lease?})` returns a serializable, synchronous validation/permission plan. Does not acquire a lease. `settings.apply(sameArguments)` returns a Promise and re-plans inside the authoritative mutation boundary. Never trusts a supplied plan as authorization. Result `{ok,changed,revision,diagnostics,error?}` only after confirmed persistence.
- `resolve({target,context?,draft?})` is synchronous; facade reads snapshots and calls pure `resolveAppearance({target,settings,registry,palettes,assets,context})`. draft is an unsaved patch. Result `{domain,value,diagnostics,dependencies,key}` is immutable, JSON-safe and complete. No DOM, HTML, functions, promises, image fetches, extraction or writes. Rendering adapters look up callbacks separately. key is canonical JSON of relevant settings/context plus referenced definition/palette/asset revisions (sorted object keys, array order preserved), not wall-clock time; use this collision-free string directly for caches.
- `subscribe({target?},listener)` returns unsubscribe. Event `{type,targets,registryRevision,paletteRevision}`; types settings/definition/palette/asset. Coalesce same-microtask invalidations; isolate listener exceptions; suppress no-op writes. A subscriber re-resolves. Never automatically re-render JournalApp in this delivery. Runtime disposal removes hooks/listeners/jobs.
- Preset `register(preset,{persist:false}={})` always returns Promise; persist true writes the personal library, false registers session-only. get/list are synchronous. remove returns Promise. Built-ins protected. Personal IDs use `user-<lowercase-user-id>:<local-id>`; validate through the same ID rules. If a Foundry user ID contains uppercase, lowercase only the namespace, not the actual user identity.
- `palettes.extract({source,signal?})` returns Promise of `{palette,diagnostics}`; `save({id,label,palette})` copies actual colors to personal library and returns Promise; get/list synchronous, remove/refresh asynchronous. refresh requests service work, not work inside resolve. `palettes.status()` is a synchronous, read-only UI status: `{viewer:null|{status,hasPalette},world:null|{status,hasPalette}}`; it exposes no URLs, pixels, palette contents, diagnostics or private data.
- Renderer methods receive resolved appearance plus category input, return detached output described in doc 05. They do not mount in the current app.
- `interface.bindRoot(root,resolvedInterface)` writes owned tokens to the explicitly supplied root and returns `{update,dispose}`. No discovery of app roots, no document/body styling. See doc 04 for cleanup semantics.

Fire `journalinatorRegisterAppearance` once at ready after built-ins, saved libraries and legacy themes load. Keep existing theme hook. Mirror service changes through `journalinatorAppearanceChanged` and `journalinatorAppearanceDefinitionChanged`; registration hook receives facade, changed hooks receive event objects.

## Definitions

```js
{schemaVersion:1,id:'provider:local-id',provider:'provider',kind:'texture',
 label:'Display name',labelKey:null,preview:null,defaults:{/* typed data */}}
```

ID regex `^[a-z][a-z0-9-]{0,47}:[a-z0-9][a-z0-9._-]{0,79}$`; provider equals prefix. Built-ins `journalinator:`. IDs are Map keys or values, never Foundry dotted update paths, CSS classes/selectors or HTML IDs. Existing target object IDs retain their current validators. label <=120 chars, labelKey <=160. preview null or `{asset:AssetRef,alt:string}` with alt <=240. No definition inheritance.

| Kind | Domain | Contract |
| --- | --- | --- |
| texture | backgrounds, notes | asset, tintable, tileSize `{width,height}`, scale, strength |
| background | backgrounds | BackgroundSettings defaults |
| frame | backgrounds | FrameSettings defaults |
| interface | interface | InterfaceSettings defaults |
| note-renderer | notes | Sizing defaults and runtime renderer contract from doc 05 |
| note-material | notes | NoteMaterialSettings defaults |
| note-effect | notes | type edge/shadow/tilt and bounded recipe from doc 05 |
| link-material | links | Declarative layer recipe from doc 05 |
| pin | pins | Artwork, size, attachment from doc 05 |
| stamp | stamps | asset, ink, size |
| swatch | backgrounds, interface, notes, links, stamps | literal color |

Cross-definition references may be registered before dependencies. Validate ID syntax and expected kind, defer missing-reference diagnostics to resolution. Cycle detection uses visited (kind,id), depth cap 16; use category fallback without modifying stored data. Registration is common across built-ins and extensions; built-in protection is a registry policy. Unknown kind rejects registration. Only note-renderer may carry executable callbacks. No arbitrary CSS/HTML in declarative definitions.

## Primitive values

`AssetRef = {src:string}`. Accept safe Foundry relative data paths and HTTPS URLs, max 2048 characters. Reject leading slash, backslash, credentials, control chars, traversal segments including percent-decoded traversal, javascript/data/blob/file schemes, CSS fragments. Bundled SVG allowed as an external image, never inline markup. Extend/reuse image-url helpers in the new asset module without broadening old theme validation. Route only relative paths through Foundry getRoute. CORS/readability is asynchronous and never implied by a valid URL.

`ColorValue`:

```js
{type:'literal',value:'#rrggbb'}
{type:'swatch',id:'provider:swatch',fallback:'#rrggbb'}
{type:'palette',paletteId:'provider:palette',swatchId:'s0',fallback:'#rrggbb'}
```

Normalize #rgb/#rrggbb input to lowercase #rrggbb. Store opaque sRGB; opacity is separate. No CSS var/function strings. UI can convert other formats later. Saved palettes contain actual colors and stable swatch IDs. Missing palette/swatch uses stored fallback but keeps reference. Live values use bindings below, never recursive color aliases.

## Settings shapes

Persist partial settings in envelope `{version:1,revision:0,values:{...},lastWrite:null}`; lastWrite is `{requestId,actorId}`. Keys within values are singular `background`, `interface`, `note`, `link`, `pin`, `stamp`. Each target allows only assigned keys (doc 03). Viewer aggregate uses its own values shape. Revision counts material appearance changes, not body edits.

The following notation defines schema shape, not executable defaults:

```text
BackgroundSettings:
  definitionId
  color: ColorValue
  live: null | {source: viewer|world, role: canvas}
  texture: {enabled, definitionId|null, scale, strength}
  picture: {enabled, asset|null, mode: tile|cover, scale,
            crop:{x,y}, tint:ColorValue|null, brightness, textureOverlay}
  frame: {enabled, definitionId|null, edges:{top:Edge,right:Edge,bottom:Edge,left:Edge},
          cornerOwner:horizontal|vertical, corners:{tl:AssetRef|null,tr:...,bl:...,br:...}}
  lighting: {enabled, vignette:{color:ColorValue,strength,start,end}, highlight}
Edge: {type:empty|solid|image, thickness, color:ColorValue, asset|null, fit:stretch|repeat|fit}
InterfaceSettings:
  definitionId; mode:light|dark
  roles:{base,panel,raised,control,text,mutedText,border,accent} all ColorValue
  semantic:{success,warning,danger,privateWorkspace} all ColorValue
  live:null | {source:viewer,surfaceRole:surface,accentRole:accent}
NoteSettings:
  rendererId; autoRenderers:[definition ID]
  material:{definitionId,color:ColorValue,
            texture:{enabled,definitionId|null,scale,strength},
            image:{enabled,asset|null,strength},ink:ColorValue,font}
  effects:{edge:{definitionId,amount},tilt:{enabled,seed,amplitude},
           shadow:{definitionId}}
LinkSettings:
  materialId; thickness; hang; color:ColorValue; secondaryColor:ColorValue;
  pattern:continuous|interrupted|alternating; ends:standard|loose
PinSettings: {definitionId,playerId:null|string}
StampSettings: {enabled,definitionId:null|string,ink:ColorValue,size}
```

Export complete centrally defined DEFAULT_* objects. Use current Stylized appearance for baseline defaults and current material/pin/stamp recipes; no aesthetic redesign. Named defaults: journalinator:background-stylized, interface-stylized, auto, paper-amber, edge-rectangle, shadow-paper, link-linen, pin-enamel. Background color/texture/light defaults derive from current STYLIZED_MATERIALS; notes default amber/default font, no texture/image/torn edge, deterministic existing tilt. Default stamp disabled; configured stamp default size 108. Default picture disabled, mode cover, crop .5/.5, scale 1, brightness 1, no tint/overlay. Frame disabled, empty edges, thickness 0, horizontal corner owner. Link default thickness 2.6, hang .09. Existing board-pin links with no slack retain their legacy zero via projection. Interface/ink/link literal defaults derive from current Stylized role values. Never let a missing palette recolor an unrelated domain.

Bounds: texture/picture scale .05–20; strengths 0–1; brightness 0–2; crop 0–1; frame thickness 0–256 screen px; edge amount 0–.2 (clipped: shortest-side fraction; torn: per-axis normalized depth); tilt amplitude 0–15 degrees; seed uint32; stamp 8–512 board units. Link .8–5 thickness and 0–.25 hang. Vignette start/end 0–1 with start < end. Font remains existing FONTS keys. Invalid public mutations reject, not clamp. Legacy normalizers keep their current behavior. An explicit disabled layer stays disabled; null cannot resurrect a default asset.

## Patches, resets, limits, errors

`patch = {set:partialValues,unset:[JSON-pointer,...]}`. Whitelist paths. Deep-merge plain objects; replace arrays; preserve false and permitted null. unset deletes override, never writes null. Reject overlapping set/unset, unknown/prototype keys, nonfinite numbers and non-plain objects. Category root unset resets that category. Changing definition ID does not clear other overrides.

Resolution: built-in defaults → selected definition defaults → saved overrides → binding substitution → derived values → render-only fallbacks. Selection IDs are read before defaults merge. Resolution never persists fallback values. A preset uses these identical patch rules.

Caps: one envelope/patch 32 KiB UTF-8 JSON, preset 128 KiB, batch 50 targets, autoRenderers 32, palette 12 swatches. Unknown envelope versions survive copies unchanged under size/plain-JSON bounds, resolve with fallback diagnostics, reject edits to that envelope as unsupported-version. Do not make an otherwise valid note unreadable or block body saves.

Mutation errors `{code,path?,message}`: invalid, missing-target, forbidden, locked, leaseLost, staleRevision, incompatible, unsupported-version, no-active-gm, storage-failed, atomic-scope, unavailable. Resolution diagnostics: missing-definition, missing-asset, renderer-error, invalid-input, contrast-adjusted, live-fallback, unsupported-version. Diagnostics include relevant IDs/paths but not inaccessible private data.

## Resolved result layout and rendering inputs

Domain names in results are plural backgrounds/notes/links/pins/stamps and singular interface. Shared/private background target gives `{domain:'backgrounds',value:ResolvedBackground}`; link/pin targets return their single value. Note target gives `{domain:'notes',value:{note:ResolvedNote,stamp:ResolvedStamp|null}}`. Viewer target is an aggregate `{domain:'viewer',value:{background:ResolvedBackground,interface:ResolvedInterface,placement:{note,link,pin,stamp}}}`; placement contains complete settings inputs, not pre-rendered instances. `viewer` is an aggregate tag, not a seventh definition domain.

Resolved values retain the settings field names, with every ColorValue replaced by literal #rrggbb and every asset normalized to `{src,status,width,height}` (dimensions null until known). Expand effective definition defaults before return. `definitionId`/`materialId`/`rendererId` are the effective renderable IDs; add `requestedIds` in the top-level result keyed by JSON pointer whenever a fallback changed an ID. Resolution diagnostics identify original references. Missing stamp gives value null plus requestedIds; missing renderer uses journalinator:plain and the full body through host input. Do not overwrite requested IDs in settings.

`renderNote({appearance,body,noteId,readOnly=false,template=null,legacySelectedLayout='plain',document,sanitizer,measure})` receives ResolvedNote, parses body with the existing parser, evaluates explicit/Auto renderer support there, and returns the doc-05 detached output. The pure resolver cannot run content-dependent detection without body; it resolves the configured renderer and enabled candidates, while the host makes the final content-dependent selection and returns effectiveRendererId in its measurement metadata. This separation is mandatory. Missing inputs never suppress the underlying body.

`renderLink({appearance,path,start,end,document})` returns `{fragment,diagnostics}`. `renderPin({appearance,point,zoom,document})` returns `{fragment,artBox,hitBox,diagnostics}`. `renderStamp({appearance,slot,document})` returns null or `{fragment,box,diagnostics}`. Their appearances are their domain's resolved single value. `renderBackground` returns JSON commands as doc 05; it does not return a fragment. All render methods require injected document except background; runtime facade may supply its browser document, pure helpers never read it globally. Scene/color/asset dependencies are already resolved, no renderer starts loads.

Runtime facade `context` is presentation-only: legacy theme snapshot, viewport, parsed-source hints and draft dimensions. It cannot override acting user, board identity, owner/lease state or authoritative world palette. Core pure resolver may receive synthetic context for tests; permissions are enforced independently in apply, not through caller context.

## Cross-cutting implementation details

Registry cloning separates JSON data from the allowed note-renderer callback references: clone/validate/freeze data, retain callback function identities in a private runtime entry, freeze the public envelope. Do not structuredClone functions. Serialization always excludes renderer callbacks. Definition defaults must not override their own envelope ID/provider/kind.

Asset preloading is initiated by runtime service initialization, definition registration and settings changes, collecting referenced assets into the bounded asset queue. A resolver/subscriber read never starts I/O. An explicit palettes.refresh refreshes scene extraction only; `definitions.refreshAssets(kind,id)` is the definitions-facade operation for retrying failed definition images; `settings.refreshAssets(target)` handles direct picture/material asset references. Both return Promise of load completion diagnostics, preserve settings and emit asset invalidation. These are service operations, not resolver behavior.

Implement a fixed LRU derived-result cache with 128 entries keyed by the exact canonical key; no persistent cache. Use object/Map identity only for runtime definitions, never save it. Per-reference dependency collection includes creator user color, registry revision, relevant palette revision and asset status revision. Geometry-dependent output keys also include dimensions/zoom. Unrelated object updates do not invalidate all previews.

No general resolved appearance API returns private targets for another user. read/resolve/subscribe filter targets with the same visibility context as existing private store, returning forbidden/unavailable without values. This is application privacy, not encryption: existing private workspace flags retain their current Foundry transport limitations.

`settings.plan` returns `{ok,target,changes:[{path,before,after}],expectedRevision,aggregateKey,diagnostics,error?}`; omit inaccessible before/after values on denied targets. apply generates a requestId once per invocation via injected randomID; transport retry, if explicitly requested by its existing mechanism, reuses it. No new automatic retry loop. Preset plan extends this with groups/skipped and the documented atomic capability; actual write receipts include group statuses. Return data, never automatically show notifications for new API calls.

Preset register and palette save upsert the caller's existing personal entry and increment library revision; this is how editing affects future applications. Reject replacing a built-in or another provider's entry. Session preset registrations are owned by provider namespace, duplicate registration rejects unless explicitly removed first. Persisted presets/palettes must use the current user's namespace; copying a provider preset to personal storage requires a new personal ID. Removal never edits referring settings. IDs are stable within a given user's library. For concurrent browser tabs, serialize per local runtime and use revision reread before write, reporting conflicts; do not claim cross-tab transactional storage for Foundry client settings.
