# Storage, authority and compatibility

## Storage map

Keep note/layout schemaVersion 2, workspace format 3 and transferVersion 2. Optional appearance additions do not justify migrating legacy v1 data. Add nullable optional ObjectFields to Foundry models, default null, validated centrally at every new write boundary. Reads must inspect raw source where model defaults obscure absence. No startup migration or write-on-read.

| Target descriptor | Envelope location | Write gate |
| --- | --- | --- |
| `{kind:'viewer',userId}` | client setting appearancePreferences, users[userId] | current user, serialized local queue, revision |
| `{kind:'shared-background'}` | layout system.appearance | sender is GM, active GM queue, revision |
| `{kind:'shared-interface'}` | world setting appearanceSharedInterface | active GM only, serialized world-setting write, revision |
| `{kind:'private-background',workspaceId}` | workspace.layout.appearance | current active owner, page permission, workspace rev |
| `{kind:'note',board:'shared',noteId}` | note system.appearance | sender-owned whole-note lease, appearance rev |
| `{kind:'note',board:'private',workspaceId,noteId}` | private note appearance | private coordinator lease, workspace rev, appearance rev |
| `{kind:'note-link',board,...,noteId,linkId}` | source links[].appearance | existing link-update locks and shared/private gate |
| `{kind:'pin-link',board,...,linkId}` | layout pinLinks[id].appearance | existing boardPinAction endpoint lock checks |
| `{kind:'anchor-pin',board,...,noteId,anchorId}` | card anchors[id].appearance | existing attachment/anchor lock checks |
| `{kind:'board-pin',board,...,pinId}` | layout pins[id].appearance | existing board pin checks |

`board` is shared/private; private descriptors require workspaceId. Note target accepts note and stamp; viewer values below; all others accept their single corresponding category. No standalone stamp target: it is a note slot. Namespaced definition IDs are values, never dynamic update paths. Target object IDs are validated with current repository validators.

Each envelope has independent revision; absent is 0. Private applies also require expectedWorkspaceRevision. Revision of body is untouched. Layout envelope is only background; per-pin/link revisions are separate. Notes' stamp and note settings share an envelope. Appearance writes cannot change x/y, ports, anchors, endpoints, ownership or mainPinEnabled.

Viewer values are `{backgroundMode:'follow-shared'|'personal',followGM?:boolean,personalBackground:{...},interface:{...},placement:{note:{...},link:{...},pin:{...},stamp:{...}}}`. `followGM` is the master Follow-GM switch added by the UI phase: when `true`, both background and interface resolve from the shared GM appearance; when `false`, both resolve from the retained personal values regardless of `backgroundMode`; when absent, the legacy `backgroundMode` behavior is preserved. Resolution never rewrites or clears the retained personal values. Client setting appearancePreferences defaults `{version:1,users:{}}`. Each user value is a normal envelope. Use existing user ID as a property in a whole settings object, not a dotted Foundry path.

New viewers follow shared background by default. An existing non-default boardTheme projects personal mode to preserve a saved choice. Explicitly saved stylized cannot be distinguished reliably from default through current setting reads; project follow-shared, whose initial fallback is Stylized. This affects new API resolution only, not current UI. Private backgrounds fall back to viewer legacy background until explicitly configured. Toggling follow-shared never erases personalBackground. Live background/interface bindings never erase manual colors.

Add client appearanceLibrary `{version:1,users:{[id]:{revision,presets,palettes}}}`. Serialize local writes and preserve other users' sections; reads expose current user's section only. Max 100 presets, 100 palettes and 1 MiB JSON per user. These preferences are client-local, matching existing settings; cross-device synchronization is out of scope. Definitions with callbacks never persist. Add world appearanceSceneSnapshot as specified in doc 04. Add world settings appearanceSharedInterface (active-GM interface envelope) and appearanceInterfaceSnapshot (the published resolved interface snapshot). The latter is the only shared-interface source followers paint from.

Pin player association resolves explicit playerId → creator of anchor/pin → note author if applicable → neutral #8d8d97. Never substitute the viewer. Add optional createdBy to board pins on new creation, preserving old missing creators; do not relabel historical ownership. Styling player association is not editing authority.

## Mutation adapters

Create appearance/adapters/shared.mjs, private.mjs, preferences.mjs. Registry, resolver and renderers never write documents.

Add applyAppearance command and appearanceApplied/appearanceRejected replies to existing socket command/reply handling and requestEditReply. Route through enqueueWrite; validate sender transport identity, active GM and permissions again inside queue. Include requestId, target, patch, expectedRevision and lease when required. Shared notes must have valid sender-owned existing edit lease. Callers acquire/release leases through existing edit transport; appearance API never steals or automatically takes over editing. For links/pins retain existing unlocked checks on all affected notes. Shared background requires sender GM, not merely GM executor. No active GM returns no-active-gm without waiting for timeout.

Validate expected appearance revision before writes. Store lastWrite requestId/actorId; a repeat of the most recent confirmed request returns current acknowledged result without increment. Older retries reject staleRevision. This is bounded idempotency, not a general transaction log. Recheck GM epoch/authority after async validation and before write. Failed persistence returns structured error and emits no success/invalidation.

Private adapter verifies ownerUserId == current user, active state, page write permission, format and expected revision. Reuse PrivateEditCoordinator for note changes; extract a non-UI private mutation primitive from PrivateWorkspace's existing save seam for other changes. Always pass expectedRev to privateStore.save. Serialize API operations per workspace and retain tab coordination. Existing private rev check is optimistic application-level protection, not server-side database CAS; do not claim multi-device serializability. Reject detected conflicts, do not blindly retry stale whole workspaces.

Appearance-only writes increment appearance revision and note updatedAt where appropriate, never body revision/hash/history. Equal/empty patches are no-ops. Await persistence before acknowledging. Unknown envelope versions reject appearance mutation but body changes and copying preserve them. Preserve existing shared schema/trash/write gates.

## Legacy projections

New API envelopes override legacy projections only for new resolution. Existing UI continues reading/writing its legacy fields in this delivery. Keep these two stores intentionally independent until UI cutover; a legacy UI edit must not erase API state. UI integration will redirect those controls to canonical API settings in its own work order. Document this limitation in contributor examples so nobody expects a new API setting to paint the current app immediately.

Pure appearance/legacy.mjs projections:

- Themes: project material board separately from interface roles. Raised/control begin at panel when no old role exists. Background changes never mutate interface, paper or thread colors. Legacy paper/font and link slot values resolve from current effective theme only when no new setting exists.
- Note: preserve current Auto parser behavior and legacy selectedLayout through context. Project skin, ink, decorative image, deterministic seed and current tilt. New explicit renderer IDs do not change enum layout. Built-in auto uses legacySelectedLayout only for legacy-derived settings.
- Links: linen/double→namespaced material IDs, slack→hang; slot and default dye/accent colors become literal resolved colors. Keep legacy color normalizer unchanged.
- Pins: per-anchor absent→note attachment.pinStyle; default→enamel; board pins→enamel. New settings never move attachment references.
- Stamps: if envelope has no stamp key, project existing attached label using current iteration precedence, actual painted size 108 (not stored label size), existing ink darkening/multiply, legacy corner in context. Explicit stamp.enabled false suppresses fallback. New canonical stamp has fixed bottom-right slot. Keep old labels and their controls; do not delete or rewrite them.

Preserve optional envelopes through every explicit object reconstruction: models, normalizeNoteV2, normalizeCurrentWorkspace, note links, anchors, pins, pinLinks, trash/restore, clipboard copy/paste, transfer packing/import, publish-to-shared, transfer acceptance and route/link split copies. No provider lookup during serialization. Missing definitions must survive absent extensions and reloads. Preserve bounded unknown-version JSON too. Body-only history intentionally stays body-only. Do not use legacy snapshots.mjs to add appearance history.

For current UI creation, leave defaults unchanged. New APIs may store placement defaults; copying them into future object creation is explicitly mapped as later integration. An API caller creating an object through an existing create command can subsequently apply appearance with the proper lease; no new content-creation API is needed now. Add optional validated envelope support to existing packing/creation helpers so copied appearance is not lost, without changing their default payloads.

## Presets

Preset `{version:1,id,label,values:{background?,interface?,note?,link?,pin?,stamp?},unset:[]}`. No content, geometry, owner IDs, endpoints, authority, snapshots or executable code. Applying copies values, not a live preset link. Omitted fields preserved, arrays replace, unset resets. Subsequent registry edits affect next application only.

`presets.plan({id|preset,destinations,expectedRevisions,expectedWorkspaceRevisions?,leases?,allowPartial:false,allowNonAtomic:false})` maps each included category to explicit target. For background destined to viewer map to personalBackground and set backgroundMode personal; interface maps to viewer interface. Placement destinations use explicit `{target:viewer,placement:true}` mapping, never inference. Reject preset categories without destination and targets incompatible with category.

Return changes, denied/skipped targets, aggregate write groups, expected revisions, atomic capability. Default rejects all before writes on permission/validation/lock failure. Cross-aggregate plans return atomic-scope unless allowNonAtomic true. Viewer background+interface is one aggregate; shared background+viewer interface is two. Several targets within one private workspace coalesce to one write, notes+stamp on one shared note to one document update. Foundry multi-document/settings writes are not a transaction.

With allowPartial true, omit invalid/forbidden targets and explicitly report skipped reasons. With allowNonAtomic true, sequentially apply groups in stable target-key order, revalidate before each write, stop on first runtime failure, report applied/failed/notAttempted. Do not undo intervening users' changes as a rollback. A preflight is never a permission bypass. Presets.apply accepts the same inputs and returns this receipt after writes, not a UI notification.
