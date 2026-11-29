# Future UI and live-rendering integration map

Planning output only. Do not implement any row below in the API work order. This map identifies the surfaces, controls and state requirements; visual layout/copy details remain a later user discussion. Current app keeps legacy rendering while the new machinery is implemented and tested detached.

| Area | Needed UI/control | API and target | Current seam / future paint work |
| --- | --- | --- | --- |
| Shared background | GM board appearance editor; personal/follow-shared choice for players; retained personal choice | settings/read/plan/apply on shared-background or viewer | journal-app theme choice + canvas background; split background from interface and attach background paint layers |
| Private background | Owner-only background controls | private-background | private-workspace canvas; read workspace background, use same paint adapter |
| Background composition | Independent base color, texture, scale/strength, picture asset, tile/cover/crop, neutral reset, frame edges/corners, lighting off | background settings; detached preview draft | Replace coupled theme control; world tile layer vs viewport cover/frame, pointer-events none |
| Scene colors | Extract/save palette; swatches; live toggle separately for background/interface; last-good/loading/fallback status | palettes extract/save/refresh; category live binding | Existing dormant scene-palette path; no legacy 'scene' picker reactivation until new controls consume service |
| Interface | Theme selection, core roles/semantic adjustments, surface/accent live choice, reset and effective-color preview | viewer.interface, resolveTokens | Current applyTheme coupling must be split; use fixed --jn-ap-* tokens and shared component rules |
| Journal-owned external roots | Consistent dialogs, menus, popovers, search, history, editor/creation/image/selection surfaces | bindRoot + subscribe + dispose | Audit app/history-dialog, image-dialog, note-dialog, selection-bar, creation-menu, private-admin, pen-presets-ui, patch-notes and document.body mounted menus; scope only owned roots, never body/Foundry globals |
| Native surfaces | Clear boundary, no Journalinator recoloring | none | Foundry FilePicker/native application remains native; own wrappers can be themed |
| Preset library | List, category summary, save/remove, destination selection, preflight/partial application report | presets plan/apply explicit destinations | Personal background+interface one aggregate; GM shared+personal requires explicit non-atomic result handling |
| Note appearance | Auto/explicit renderer; opt-in ordered Auto list; material color/texture/image/ink/font; one edge, tilt/shadow | note target, lease-aware apply | card-view + editor appearance transport + measure adapter; canonical settings become UI authority only at cutover |
| Creation defaults | Personal future-note/link/pin/stamp choices; templates stay content seeds | viewer.placement | templates/create menus and create/link/pin entry points copy defaults once; do not restyle old objects |
| Link appearance | Material, thickness, hang, primary/secondary color, pattern, ends; shared preview | note-link / pin-link | pen UI, thread-render + canvas; identical resolved style for both link kinds and preview |
| Pins | Style picker, player-color preview, future-pin default; per-placed-pin editing | anchor-pin / board-pin / viewer.placement.pin | Current note-level attachment style and hardcoded board enamel replaced by per-pin resolver; anchor refs stay unchanged |
| Stamps | Artwork picker, ink, size, remove; unavailable-definition state | note.stamp | Current attached label representation becomes compatibility input; canonical fixed slot on note; define UI cutover/legacy controls before removal |
| Diagnostics | Missing provider/asset with saved selection retained; palette fallback; adjusted effective color | resolve diagnostics | No silent replacement of stored values; missing stamps visually omitted, meaning preserved |
| Live preview | Temporary changes, apply/reset/cancel; current context stays subscribed while dialog open | resolve draft + subscribe | Preview must not mutate settings; dialog disposal unsubscribes and cancels jobs |

## Integration requirements for later UI work

- Every new picker lists registry entries, including unavailable saved selection as a diagnostic row; no hardcoded list for extensions.
- Preview and live application call the same resolver and renderer adapter. Do not maintain another preview-only renderer.
- Shared GM write permissions and private owner gates must be visible before submission, but authoritative API checks still decide.
- Follow-shared and live-follow are distinct switches. Follow-shared chooses whose background settings apply; live-follow chooses a scene binding within those settings.
- Disabling follow/live restores manual choices. No UI clears a hidden personal choice.
- Replace existing appearance save controls with canonical API mutation only during UI cutover. Until then legacy edits and new API envelopes are independent, particularly stamps in layout labels versus note slots.
- The later cutover must specify reconciliation for objects with both legacy edits and canonical values. Use explicit per-object canonical-over-legacy precedence already defined, not timestamp guesses or destructive migration.
- Current main pin author color should remain clear while art size changes. Hit targets/focus must remain separate from silhouette. Current logical endpoint never moves.
- Same silhouette drives paper, selection outline and thread fade; same rendered note content drives measurement. Manual and auto sizing retain current invariants.
- UI token consumption must distinguish hover, selected, keyboard focus and disabled. Preserve per-surface contrast variants instead of applying one foreground everywhere.
- Asset picker uses Foundry-accessible references; no uploaded base64 documents, no silently copying remote media.
- No automatic rewrite of Markdown when selecting renderer/material/preset. Missing custom renderer remains editable as Markdown.

The map is complete enough to estimate UI integration work, but is not approval to design or implement it in this task. No mockup, new control, stylesheet migration, accessibility redesign or browser/live-Foundry check is required for the present API delivery.
