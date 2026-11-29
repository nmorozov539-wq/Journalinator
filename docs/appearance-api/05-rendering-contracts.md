# Rendering and geometry contracts

These adapters produce detached output and paint descriptions, not changes to current UI. Put them under scripts/appearance/render/. Existing card-view, canvas, styles and menus keep current behavior. Refactor pure helpers only where existing consumers retain identical outputs. Explicit API invocation may render to a caller-provided detached root; automatic app activation is deferred.

## Shared asset service

appearance/assets.mjs validates AssetRef and resolves relative URLs through injected getRoute. It owns status cache `{status:unknown|loading|ready|failed,width,height,revision}` keyed by normalized URL. Image loading uses injected Image factory, concurrency four, eight-second timeout, in-flight deduplication and max 64 completed LRU entries. Never store blobs/base64 in settings. Error emits invalidation without rewriting reference. Cache failed results until explicit refresh, URL change or provider re-registration. A known definition with unknown/loading asset may supply its normal render description and pending diagnostic; failure switches to documented category fallback. Destroy pending handlers/timers on disposal. No cross-origin pixel reading except scene extraction; a displayable image may still be unreadable to extraction.

Built-in SVG/image resources are treated as external image URLs, never copied into innerHTML. Escape all attribute values. Never interpolate labels, IDs or paths into CSS selector/class fragments. New declarative recipe values are validated numerics/enums/colors, not raw HTML/CSS. Keep note Markdown sanitizer boundary.

## Coordinates

| Quantity | Unit / invariant |
| --- | --- |
| Board texture tile size and pan phase | board units, follows zoom/pan |
| Tiled picture scale | multiplier of natural pixel dimensions treated as board units |
| Cover picture crop | normalized viewport x/y, independent of pan/zoom; scale multiplies cover zoom, minimum effective cover scale 1 |
| Frame thickness | CSS screen px, outside world transform; no subtraction from board geometry |
| Note material texture | note-local board units; follows note rotation/zoom |
| Note edge polygon | normalized local points [0,1], transformed through same card geometry for consumers |
| Pin artwork size/attachment | board-unit width/height, normalized art attachment [0,1] |
| Pin hit target | existing minimum 20 screen px, independent from art size |
| Link thickness | existing thread renderer's visual width semantics, preserving zoom compensation; .8–5 input |
| Stamp size | board units, anchored at note slot independent of size |
| Rotation | degrees, existing card rotation overrides material tilt |

## Background render description

renderBackground({appearance,viewport:{width,height,panX,panY,zoom},assets}) returns JSON paint commands in fixed order: color → texture → picture → optional picture texture overlay → lighting → frame. No root mutation. Pure `backgroundGeometry` computes all rectangles/UVs; adapter can create an explicitly requested detached DOM root for fixtures, but product mounting is deferred.

Tintable texture uses alpha/luminance mask with chosen background color and strength; non-tintable uses original pixels with opacity strength. Native tile width/height from texture definition (1–4096 each), scaled and zoomed. Translate by world pan with stable modulo phase. No texture when disabled/missing. Picture tile repeats using natural dimensions; missing dimensions yields pending and no picture until loaded. Cover base factor max(viewWidth/imageWidth,viewHeight/imageHeight), multiplied by max(1,scale); offset is (viewSize-paintedSize)*crop on each axis. Cover ignores board pan. Picture brightness 1/tint null/overlay false is neutral. Vignette belongs only to lighting; no competing picture vignette control. Turning lighting off removes highlight and vignette.

Frame edges: top/bottom thickness consume screen height, left/right screen width. Horizontal owner gives top/bottom full width and shortens verticals by top/bottom thickness; vertical ownership does the inverse. Empty edge still has no painted thickness regardless of stored value. Image stretch fills edge box; repeat preserves aspect based on edge thickness and tiles along long axis; fit contains one image centered. Solid uses effective color. Optional corner artwork occupies corner intersections above strips, clipped to corresponding thickness rectangle; it replaces overlap only, never changes board coordinates. Frame never blocks input (pointer-events none in future adapter).

## Note renderer extension

A note-renderer definition adds nonserializable runtime `renderer`:

```js
{apiVersion:1,
 supports: parsed => true,
 detect: parsed => false, // optional
 render: ({parsed,readOnly,renderMarkdown}) => ({html:'...',measureKey:'stable-string'})}
```

Sizing is stored only in the definition defaults.sizing metadata, not duplicated in renderer callbacks. Functions synchronous, no I/O, no DOM ownership, no persistence. They are trusted companion module code, not a security sandbox. Runtime catches exceptions; callbacks must not return promises. Renderer owns only the note-body subtree; Journalinator owns root, paper, controls, measurements, editing, saving, pin positioning and event delegation. Sanitizer runs over final output regardless of renderer. renderMarkdown is a host function using the existing parser/Showdown/cleanHTML pipeline and correct readOnly task behavior. Reject output >1 MiB and measureKey >256 chars. No mount/update hooks in v1: rerender host output and dispose host observers; do not create a second component lifecycle.

Inputs use existing parseDocument result, including normalized source offsets and template metadata. Host passes body unchanged except existing newline normalization. Required-slot logic belongs in supports(parsed), with false falling back to readable Markdown. Missing renderer, thrown detect/support/render, rejected promise or unusable output produces fallback with diagnostic. Preserve full underlying body, do not manufacture title/portrait data or mutate template markers. Unsupported custom markup is not fed back into editing.

Built-ins: journalinator:auto, plain, document, profile. Auto reproduces current parseDocument/renderDocument behavior exactly when no extensions are enabled, including legacy selectedLayout fallback. Explicit plain renders all body as ordinary Markdown without profile promotion; explicit document retains document rendering and requires a parsed title; explicit profile requires current valid title/portrait structure. Failure falls back to full readable Markdown. Creation templates are unchanged and separate.

Auto selection: evaluate only note.autoRenderers in stored array order; first registered supports+detect match wins. Ignore missing/throwing entries with diagnostic, then run built-in current Auto behavior. Registration alone cannot enable detection. The array order is priority; no second numeric-priority mechanism. Deduplicate IDs preserving first occurrence. Built-in IDs need not be listed. Unknown callbacks cannot change parser/search/title derivation globally.

Host renderNote returns `{fragment,measurement,diagnostics,dispose}`. Fragment is a detached DocumentFragment; host owns sanitizer and document factory. measurement contains sizing policy, rendered HTML hash and measureKey. No implicit canvas rendering. Existing sizing adapter accepts injected measuring functions; new host wrapper chooses declared widths (1–8 increasing values within 160–800), minHeight 80–1600 and padding 0–80. Built-ins retain current Blank 120 and Document/Profile 190 floors and width policies. Custom renderers use declared sizing, default Plain policy. Measurement cache includes normalized body, renderer ID+registry revision, measureKey, material/effects values, available width, font/image revision. Image/font completion invalidates once; coalesce in animation frame and do not loop on identical measurements. Preserve autoSizeOrigin and manual dimensions when later integrating; host currently returns measured proposal only, never writes geometry.

## Materials and effects

Materials are independent of renderer: base color, texture/image wash, font and ink. Emit fixed CSS variables/paint data to detached output. Clip paper only; root/pins/resize handles remain separate. No remote font loading. Note image is decoration, never Markdown portrait content.

Edge definition recipe is `{shape:'rectangle'|'clipped'|'torn'}`; clipped uses amount of shortest side, torn reuses existing tearPoints seed/shape, rectangle is four corners. Shadow recipe `{layers:[{x,y,blur,spread,color,opacity}]}` with max four layers; bounds x/y -32..32, blur 0..64, spread -16..16, opacity 0..1. Tilt recipe `{amplitude}` with saved seed; reuse seeded deterministic hash. No plugin geometry callback in v1. One edge; shadow and tilt compose. Default paper shadow has two black layers: `{x:2,y:5,blur:4,spread:0,color:"#000000",opacity:.35}` and `{x:7,y:12,blur:12,spread:0,color:"#000000",opacity:.18}`, from styles/stylized.css:1399. Default paper padding 20, border 1, corner radii 2/2/6/2 remain compatibility decoration; canonical silhouette rectangle preserves the existing mask convention. Torn default amount .024 maps to tearPoints depth 2.4 and points 9; convert returned 0–100 coordinates to 0–1. New torn amount sets depth = amount*100. Clipped uses shortest-side depth.

`resolveSilhouette({edge,seed,width,height})` returns a single immutable local polygon, max 256 points, deterministic for same inputs. Export transformations to CSS clip polygon and SVG world points using existing rotation geometry. Detached paper, selection outline and thread fade consume this same object. Existing canvas remains unchanged; future integration replaces its separate class-based silhouette branch. Unknown effect returns rectangle/default safe effect, preserves ID. Card geometry and rotation overrides always dominate decorative tilt; style changes never move the logical pin.

## Links

Link material is declarative `{base,layers:[{role,widthFactor,opacity,dx,dy,dash,dashOffset,color:'primary'|'secondary'|'highlight'|'shadow'}]}`. Max 16 layers; role bounded alphanumeric string; base .1–16; widthFactor 0–8, opacity 0–1, offsets -8..8, dash null or up to eight positive numbers <=64, dashOffset -64..64. Scale width/offset/dashes by k=thickness/base exactly as existing recipes; linen base 3.4, double base 3.9. Built-in shadow factors 4.3/4.9 must be accepted. No raw path or SVG fragment in definitions. Register linen/double recipes from current threadLayerSpecs, including existing roles, without altering old callers. New material gets same current path builder with hang mapped to slack.

renderLink accepts one resolved LinkSettings plus existing endpoint/path data, creates detached SVG stroke groups and returns geometry metadata. Note links, pin links and preview callers use this identical adapter. Pattern/loose ends reuse current behavior. Endpoint identity, hit paths, route waypoints, semantic connection and undo are host-owned. Literal colors use fixed inline custom properties in new output, never legacy slot classes derived from arbitrary input. Missing material falls back to linen while retaining thickness, color and valid geometry. No auto changes to existing thread-render output.

## Pins

Definition defaults `{artwork,size:{width,height},attachment:{x,y}}`. Standard enamel size is 20x20 and attachment .5/.5, matching STYLIZED_MATERIALS.mainSize; its detached built-in recipe is player fill, 2px #322820 rim, outer black shadow 0/1/3 at .55 and inset white 0/1/0 at .35. Width/height 1–256 board units; normalized attachment; artwork union:

- `{type:'silhouette',asset}`: alpha mask filled with player color.
- `{type:'layered',layers:[AssetRef],playerMask:AssetRef}`: max eight image layers in declared order, player mask over them.
- `{type:'image',asset,ring:true|false}`: finished art with optional player ring.
- `{type:'builtin',style:'enamel'|...}` only for built-ins, reuses current CSS recipe description; extensions cannot inject CSS.

renderPin receives logical attachment world position, resolved definition and effective player color; art origin = logical point minus normalized attachment times size. Hit target centered on logical point, minimum 20 screen px. Definition change never changes anchor/pin saved coordinates or link endpoint identity. Missing art/definition uses standard enamel at the exact same point. Unknown/deleted player uses neutral. No persisted color cache. Player color changes invalidate only dependent results.

## Stamps

Definition defaults `{asset,ink:ColorValue,size:108}`. Alpha is ink mask, no silhouette substitutes. renderStamp accepts note slot origin (bottom-right for canonical new stamps; legacy projected corner preserved), resolved size/color and asset. The selected corner is invariant while size changes: origin shifts by size on its inward axes. Current deterministic tilt and multiply/deepened ink are retained for legacy built-ins; new custom stamps use supplied ink neutral unless definition defaults explicitly specify built-in treatment. Treat ink treatment as internal built-in recipe, not a new arbitrary setting.

Output null for disabled/missing definition/failed asset; include diagnostic and keep stored ID. Decoration does not participate in note content measurement. Canonical note stamp has a fixed bottom-right slot; slot is offset outward by 10 board units horizontally and 16 vertically (current styles/stylized.css:1464). For bottom-right, fixed outer corner is `{x:width+10,y:height+16}` and art top-left is that point minus `{size,size}`. Top/left legacy corners mirror those signs. Assert these exact values in fixtures. No new selectable corner control in this work.
