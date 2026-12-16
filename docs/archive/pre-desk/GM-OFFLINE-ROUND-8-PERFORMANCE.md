# Round 8 performance investigation

16 December 2026 · feature/gm-independent-journal · f1bce14 · measurements only

**Verdict.** The delay is reproducible. On the 360-note board, a first visit to B made the selected card hittable in about 0.27 s but took 6.25 s to finish the artwork. Waiting for the browser to export a PNG accounted for 4.74 s. Even cached A ↔ B switches took 0.85 s because loading the decorative image made the journal resize all 360 cards. Start with the PNG path. General Foundry performance on a real PF2e scene remains unmeasured.

## Click timings

Milliseconds, median (min–max). Each jump starts with an actual Find result click. “Cards” is the second animation frame with the target selected and mounted, with a successful center hit test on all 66 jumps. “Art” is the second frame with the destination image ready, complete and nonempty, or no board artwork on main. These are paint opportunities, not a display capture or a guarantee of uninterrupted input. Overview uses mounted cards and both images. Its first card hit test can lag the mount. Successful overview hit tests were 558–586 ms (2 recorded at 27, first run sampled only once too early) and 3550 ms (3414–3701, n=3 at 360).

PNG measures elapsed convertToBlob time including any pending drawing and scheduling. Sizing sums applyGeometry calls, including work observed just after the art frame. Stall is the longest browser long task overlapping click through art, with zero if none ≥50 ms. Phases overlap and should not be added.

| Notes | Route | n | Cards | Art | PNG | Sizing | Stall |
|---:|---|---:|---:|---:|---:|---:|---:|
| 27 | Overview | 3 | 470 (354–477) | 1876 (1819–1897) | 328 (261–423) | 111 (90–159) | 441 (328–444) |
| 27 | Main → A, first | 3 | 140 (134–149) | 2820 (2776–3087) | 1993 (1980–2298) | 20 (14–30) | 155 (147–189) |
| 27 | A → B, first | 3 | 143 (73–155) | 3853 (3296–4157) | 3119 (2595–3312) | 31 (30–38) | 145 (138–186) |
| 27 | A ↔ B, warm | 10 | 99 (61–121) | 138 (115–354) | – | 31 (23–50) | 0 (0–74) |
| 27 | A/B → main | 10 | 135 (74–149) | 135 (74–149) | – | – | 0 (0–77) |
| 27 | Main → A, warm | 7 | 130 (110–184) | 148 (110–364) | – | 35 (18–41) | 0 (0–86) |
| 360 | Overview | 3 | 2744 (2646–2876) | 6068 (5726–6433) | 194 (170–242) | 1728 (1715–2137) | 2653 (2573–2815) |
| 360 | Main → A, first | 3 | 304 (223–427) | 4436 (3067–5376) | 2908 (1907–3696) | 360 (358–368) | 391 (391–397) |
| 360 | A → B, first | 3 | 273 (218–336) | 6253 (5461–6691) | 4742 (4080–5086) | 389 (306–639) | 423 (333–683) |
| 360 | A ↔ B, warm | 10 | 269 (159–371) | 845 (269–1161) | – | 526 (345–656) | 555 (134–711) |
| 360 | A/B → main | 10 | 240 (181–391) | 240 (181–391) | – | – | 155 (112–258) |
| 360 | Main → A, warm | 7 | 206 (191–489) | 651 (271–1822) | – | 451 (339–855) | 438 (156–915) |

## What the traces show

1. **First visits wait on image production.** In scripts/board-raster.mjs:191–280, each new size acquires textures, blends the backing, draws to a temporary canvas, exports PNG and creates a blob URL. Jobs run serially and clear unused source images. scripts/app/visual-board-layer.mjs:174–218 decodes the URL before swapping the image. In a separate profiled 360-note A visit the three texture requests finished in 121, 24 and 5 ms respectively. The PNG promise took 3891 ms for 3.94 MB. The CPU profile shows substantial idle time during the visit. This is elapsed waiting, not a four-second synchronous JS task. The warmed A trace had no board texture requests or PNG export. Pixel count and machine load varied, so the first-visit differences between datasets cannot all be attributed to note count.
2. **The decorative image invalidates off-screen cards.** In the warm A trace, image load at +213 ms reached mediaChanged → invalidateAll in scripts/app/canvas/sizing.mjs:48–87. At +315 ms all 360 cards were dirty. The pass at lines 339–352 took 592 ms, with a 651 ms long task. All 23 framed visits per size included sizing, versus zero on the ten returns to main. Warm A ↔ B sizing rose from 31 to 526 ms. In the profiled A miss and hit, respectively, timeline events from result click through trace end totaled 255/152 ms of style updates, 9/9 ms layout and 18/11 ms Paint. These exclude GPU presentation and can overlap JS.
3. **Opening builds the whole journal.** Initial canvas update rose from 244 ms (186–261) to 2331 ms (2250–2447), n=3 each. The profiled opening called renderCard 360 times for 2213 ms combined (scripts/app/canvas.mjs:620–645). Font readiness and both artwork loads scheduled further sizing. At 360 notes, getAllNotes and getLayout together took only a few milliseconds. No measured result click called either read or canvas.update. Find focuses an existing card and reapplies dimming across notes (scripts/app/journal-app/search.mjs:256–266 and scripts/app/canvas.mjs:866–873,1417–1430). These observations cover already-loaded local documents, not initial world transfer.

## Secondary observations at 360 notes

- **Idle.** Three approximately 2 s windows per condition. Browser main-thread task ms per second were 25.2 (24.9–26.4) disabled, 25.3 (24.6–27.0) enabled and closed, 21.9 (21.1–22.0) open and settled on main. Animation callbacks per window were 64 (59–67), 65 (63–66), 29 (28–31). The open UI delivered fewer callbacks despite low main-thread task time. Compositing is a candidate for investigation. The disabled client loaded zero module resources but rejected 363 custom pages at startup. Only settled idle was compared, in separate browsers. No convincing closed-module penalty here.
- **Interaction.** Three real right-button pans and three wheel sequences at main, 20 Playwright steps out and back per sequence. Longest observed main-thread task per sequence was 204 ms (181–286) for pan and 419 ms (393–720) for zoom. Input delivery is browser-paced. Ignore the diagnostic frame arrays because callback loops overlapped across gestures.
- **Writes.** Five sequential moves and five saves via Independent request APIs on one main card. Request to acknowledgment was 1011 ms (850–2873) and 958 ms (889–1106), respectively. All values verified in local documents. Edit lease acquisition, typing and drag preview excluded. The first move included a 2522 ms canvas update, later updates 561–865 ms. This includes client work and does not isolate database latency.
- **Accumulation.** After cycles one and six, post-GC JS heap went from 28.17 to 28.50 MB. Live elements stayed at 6507, listeners at 1978, artwork accounting at 23.4 MB across four keys. At 27 notes JS heap went from 24.32 to 24.65 MB with stable elements, listeners and cache. No obvious runaway growth in this short run. Native texture memory and eviction under many sizes remain untested.

## Ranked next work

1. **Avoid PNG export on the display path.** Largest proven wait on new sizes, 2.9–4.7 s median at 360 notes. Prototype displaying a composed bitmap directly, keeping the bounded cache and cancellation. Medium to high risk from bitmap lifetime, memory peaks and visual fidelity. Repeat both sizes, check the export disappears from first-display traces, compare image quality and memory, then test zoom, resizing and rapid cancellation. Moving the same export to a worker alone may still leave the wait.
2. **Exclude decorative board images from card sizing.** Strong evidence for a narrower, lower-risk change. Verify zero card invalidations from board artwork and rerun cached jumps. Retest genuine card image loads, errors, fonts, pins and threads. The measured sizing intervals are potential savings, not guaranteed improvements.
3. **Reduce opening work.** Profile card creation and repeated geometry before considering incremental rendering. Higher risk to fit, off-screen links, selection and editing. Verify time to first hittable card, longest task and full overview at both sizes. Separately profile the first move and zoom on a compatible hardware-rendered PF2e fixture before assigning broader blame.

## What was measured

- 16 Dec 2026, local Ryzen 5 3500U, 5.7 GiB RAM visible, native speed, no tuning. Foundry 14.367 on checked port 30048, synthetic jn-lab-system 1.0.0, one Lab Alice player, Independent (direct), no GM during measurements. Local server and one headless Chromium 156 client at a time, 1440 × 950, DPR 1. Synthetic plain manual cards, short text, no threads or portraits. No WAN, real campaign or other active modules.
- One failed sandbox bind, one PF2e lab and one synthetic lab. PF2e 7.4.3 failed init, i18n and sidebar hooks and reported incomplete permissions. The synthetic scene-on pilot used SwiftShader and saw repeated 1–1.35 s long tasks even between artwork steps. Both images still hadn't settled at the 12 s cutoff. Excluded that run. All table runs disable Foundry's scene in a fresh temporary browser context. Journalinator's own canvas, textures and DOM remain active. These are local CPU and software-rendering observations. They cannot establish hardware GPU performance, actual play FPS or the cause of general PF2e slowness.
- This build has spatial frames on one canvas. With scene controls inactive the harness wired the scene button to the real JournalApp.render on a preconstructed instance. Opening fits all notes. For navigation the harness sets the view once to 1× on main, opens Find through the app controller, fills the query and clicks the actual result with Playwright. Timing starts at capture of click, excluding search preparation. Nine cards intersect the journal viewport on every jump. The 333 extra cards are off-screen, still mounted, not deleted or permission-hidden. A is 1600 × 1200, B is 2400 × 1600. Initial fit uses smaller raster keys, so first native-size visits miss the artwork cache even though the browser has seen the sources.
- Three fresh clients per size in sequence, small first. Each starts on main after the overview. The longer run alternates A → B → A → main and A → B → main for six cycles. Two shorter runs each repeat A → B → main twice. Memory snapshots force GC only between cycles 1 and 2 and after cycle 6 of the longer run. No CPU or network throttling. Small samples and changing host load limit precision.

## Evidence

Temporary directory /tmp/opencode/gm-offline-round8. The disposable lab copy was removed after shutdown. The report retains the findings if temporary files expire.

- module.json records matching source and served tree hashes. server.log, server2.log, server3.log, info.log and trial.json cover launch attempts, PF2e errors, final shutdown and the excluded scene-on pilot.
- small.json, small2.json, small3.json and corresponding large files hold unprofiled runs with timing wrappers. Run `node tables.cjs` there to regenerate the table. The raw field usable is the second-frame proxy. interactive records the later successful overview hit when sampled. Resource Timing arrays can be empty, so use the CDP traces for requests.
- diagnostic.json contains event stacks, dirty counts, gestures and writes. diagnostic-{open,art,warm}.json.gz and corresponding -cpu.json files are separate instrumented traces, excluded from the timing table. Run `node events.cjs` for click-onward timeline totals and `node cpu.cjs` for sampled CPU breakdowns. idle.json and idle.log hold the closed and disabled controls. The open idle sample is in large2.json.
- Temporary harness fragments are base, seed, lib, suite, more, trace, probe, secondary and baseline. They require a separate fresh disposable lab. The final baseline disables the module only in that copy.
