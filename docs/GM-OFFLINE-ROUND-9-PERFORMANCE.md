# Round 9 performance audit and fixes

16 December 2026 · `feature/gm-independent-journal` · implementation commit `3e5aed7` · disposable synthetic lab only

## Result

The main verified waste from Round 8 is gone. A decorative sub-board artwork load no longer invalidates all card sizes. The normal artwork path now keeps the composed pixels in a byte-bounded `ImageBitmap` cache and paints them to a canvas, avoiding PNG export, blob URL creation and image decoding. The existing PNG path remains a fallback if bitmap snapshotting fails. Selection changes now touch only cards whose selection state changed. Board visibility uses dimensions delivered by the existing root `ResizeObserver` after its first observation, avoiding repeated viewport layout reads on view changes.

The 360-note first visits reached complete artwork in 0.82–1.04 s across the two after runs, compared with Round 8 medians of 4.44 s (main to A) and 6.25 s (A to B). There were **zero** card sizing passes and **zero** `convertToBlob` calls on all measured jumps. Cached navigation improved against the Round 8 0.85 s median, but still missed the 0.2 s aspiration (0.26–0.43 s in the final 360-note run). Opening remained above 2 s at 360 notes and varied substantially with host load. These are paint opportunity timings, not guaranteed displayed frames.

## Comparable measurements

Milliseconds. Round 8 values are medians from three fresh clients per size for first visits and ten warm jumps; Round 9 values are single fresh-client runs with two cycles and nine visible cards on every jump. “Open” is the first overview's second artwork-ready frame; “cards” is the second selected, mounted and center-hittable frame. Round 9 `largefinal` includes the selection and viewport-size fixes. Final small run was not repeated after those minor fixes. A later repeat of `largefinal` was deliberately avoided to limit host load and lab time.

| Notes | Scenario | Round 8 | Round 9 first run | Round 9 final run |
|---:|---|---:|---:|---:|
| 27 | Open, overview art | 1,876 | 1,836 | — |
| 27 | Open, first hittable card | 470 | 395 | — |
| 27 | Main → A, first art | 2,820 | 707 | — |
| 27 | A → B, first art | 3,853 | 811 | — |
| 27 | A ↔ B, warm art | 138 | 153–162 | — |
| 360 | Open, overview art | 6,068 | 3,852 | 6,807 |
| 360 | Open, first hittable card | 2,744 | 2,359 | 3,390 |
| 360 | Main → A, first art | 4,436 | 985 | 943 |
| 360 | A → B, first art | 6,253 | 819 | 1,039 |
| 360 | A ↔ B, warm art | 845 | 305–396 | 339–429 |

Round 8 PNG export medians for the 360-note first A and B visits were 2,908 and 4,742 ms. Round 9 measured zero PNG exports in 27 jump/overview samples across the three runs; the fallback was covered by a unit test. Round 8 recorded sizing on every framed visit, including 526 ms median on warm A ↔ B jumps. Round 9 recorded **zero** `applyGeometry` calls on all 21 post-open jumps. Opening still called `applyGeometry` three times, with 283 ms in the first 360-note run. `JournalCanvas.update` consumed 1,993 ms on that opening, mostly the 360 required `renderCard` calls; the final run had a 3,339 ms opening long task. The first run's 360-note A and B card-hit times were 363 and 218 ms; the final run's were 179 and 246 ms.

The cached-navigation profile after the selection fix still found `VisualBoardLayer.refreshVisibility` taking 74–94 ms per view change while `releaseArt` itself took 0–2 ms. This pointed to viewport layout reads rather than resource release. The root size cache removes those reads after `ResizeObserver` delivers dimensions, and a resize regression test confirms off-screen artwork is requested when the viewport grows. The final elapsed navigation range did not improve consistently; browser style, paint and compositing on the 360 mounted cards remain plausible costs. No stronger claim is warranted.

Two-cycle post-GC snapshots stayed stable: at 360 notes, live elements were 6,513→6,513 and listeners 1,978→1,978 in the first run; the final run was 6,509→6,509 and 1,978→1,978. Artwork accounting stayed 23.4 MB across four keys, below the 128 MB limit. JS heap rose 28.04→28.15 MB in the first run and 28.06→28.16 MB in the final run. This short run does not measure native GPU memory or many-size eviction pressure.

## Changes and invalidation scope

- `scripts/board-raster.mjs`: `composeBoard` can return an `ImageBitmap` from the exact existing draw plan, freeing the temporary canvas afterward. The resource cache counts RGBA bytes, closes evicted bitmaps, preserves ref counts/cancellation, and falls back to the original PNG path when snapshotting fails. The cache's serial render queue and source cleanup remain in place.
- `scripts/app/visual-board-layer.mjs`, `styles/visual-boards.css`: the display canvas paints the bitmap at its raster resolution and CSS board size. Existing URL-based injected caches still decode into the image element. Ready/fallback leases survive rapid size changes until replacement is painted; disconnect clears the display canvas and releases leases. Both forms remain decorative and pointer transparent. The same board draw plan preserves frame, backing, crop and shadow geometry. A fresh 360-note B screenshot in `/tmp/opencode/gm-offline-round9/beta.png` was inspected for visible artwork and note presentation; no pixel-level reference capture was available.
- `scripts/app/canvas/sizing.mjs`: only media inside `.jn-card` invalidates that card's size. Non-card image load/error events are ignored, while font readiness still invalidates all cards. The card-media owner test covers the actual event path.
- `scripts/app/canvas/selection.mjs`: selection class updates use the union of previous and new selected IDs and skip unchanged membership; a duplicate floating-toolbar call was removed. Link, pin, label and selection callbacks remain.
- `scripts/app/canvas.mjs`, `scripts/app/visual-board-layer.mjs`: the root `ResizeObserver` supplies viewport dimensions to artwork culling. First display retains the direct-size fallback; resizing refreshes visibility. Cache lifetime stays tied to the canvas.

## Module-wide render-path audit

The table distinguishes source audit from live measurements. The fixture has plain notes, no threads or portraits, no real scene canvas, and no active GM. Paths without relevant fixture data were inspected and checked by existing tests, not benchmarked in a representative campaign.

| Path | Observed work / invalidation | Round 9 status |
|---|---|---|
| Open, close, settled idle | `JournalApp._renderHTML` mounts the reused canvas, `JournalCanvas.update` creates every card, then geometry and board artwork run. `disconnectGeometry` releases observers and artwork. Round 8 idle control found no convincing closed-module penalty. | Opening measured; full 360-card mount remains the largest task. Short memory/DOM stability measured. |
| Sub-board first, warm, rapid switch, resize | `viewport.applyTransform` calls `_afterViewTransform` and `refreshVisibility`; raster keys acquire/release artwork. | PNG round trip removed; cancellation, fallback, resource disposal and resize tested. Nine visible cards measured at both sizes. |
| Find and selection | Find builds its result DOM, dims matching cards, focuses a card and repositions the toolbar; selection previously toggled all cards and called toolbar sync twice. | Scoped selection fixed and tested; cached jumps measured. Find result creation while typing still rebuilds its limited list. |
| Pan and zoom | Input and viewport update transform/background, pin chrome and artwork visibility; links are queued to one frame. | Source audited; Round 8 gesture long tasks remain the comparable baseline. No dedicated Round 9 gesture timing. |
| Move/resize, pins/links | Input preview moves affected card/pin elements; geometry snapshots and dirty card/pin sets limit link redraw. Board move previews restore only participants. | Source and existing geometry regressions checked. Dense thread/pin scene remains unprofiled. |
| Typing, autosave, peer writes | Editor input invalidates its card; content updates can call `refreshNote`, while layout/page hooks coalesce a board refresh to a frame. Shared write echoes can still reach a full `update`; render keys skip unchanged card DOM, but geometry still scans all cards. | Source audited and existing regression suite run. Round 8's five move/save request timings remain baseline; no new peer latency comparison. |
| Locks and heartbeat | Edit-state hook refreshes the named card when mounted; unknown/unmounted state falls back to board refresh. | Scoped path audited; heartbeat traffic and multi-client frequency not timed. |
| Create/delete, undo/redo | Page and layout hooks call the frame-coalesced refresh; update compares card render keys, removes missing nodes, refreshes pins/links. Canvas history UI hook only syncs buttons. | Existing history/deletion regressions run. No large-board mutation timing. |
| Private/shared switch | Private workspace uses its own canvas and local refresh; shared hooks are ignored while private. Mounting a workspace invokes its own update. | Isolation paths audited and existing private tests run; no large private workspace timing. |
| Appearance/theme, fonts/media | Theme/background callbacks refresh paint or board; card appearance changes reach `refreshNote` or update. Font readiness intentionally invalidates all cards; real card media invalidates only its owner. | Decorative art fix tested; complex canonical media, font swaps and theme transitions not timed in lab. |

Remaining suspects: full card creation and forced size reads on opening; geometry snapshot and card render-key computation on layout updates even when only one card changed; browser style/paint after transforming a world with hundreds of mounted cards; Find DOM rebuilds and dimming scans; and the broader PF2e scene-on performance seen in the excluded Round 8 pilot. These need focused traces with pins, links, portraits, editing and a working hardware-rendered scene before larger architectural changes. No renderer rewrite or off-screen card virtualization was attempted because it could change hit testing, fit, focus and editing semantics.

## Verification and limits

- Syntax: `node tests/check-syntax.mjs` passed. Focused board raster, visual board, sizing invalidation, selection, geometry and inspector tests passed. Full `node --test tests/*.test.mjs` passed: 210 tests, zero failures.
- Disposable Foundry 14.367, synthetic `jn-lab-system` 1.0.0, Independent direct mode, Lab Alice with no active GM, port 30049. The copied Round 7 lab was seeded with the same 27/360-note layout and A/B sizes as Round 8. The live module tree was hash verified before each measurement. One sandboxed bind failed with `EPERM`; the approved retry started one server. No live world or port 30001 was touched. The lab copy and evidence are separate from the checkout. The server exited cleanly and the copied lab data was removed after testing.
- Evidence: `/tmp/opencode/gm-offline-round9/{small,large,largefinal}.json`, `module.json`, `module-final.json`, `server.log`, `beta.png`. These are temporary. Round 8 baseline evidence remains at `/tmp/opencode/gm-offline-round8` and the [Round 8 report](GM-OFFLINE-ROUND-8-PERFORMANCE.md) retains its methodology and caveats.
- Aspirations: first A/B visits were at or near 1 s; 27-note cached switches met 200 ms, 360-note cached switches and opening missed their targets. Client, browser and host load variation is material. No PF2e or hardware GPU result is claimed.
