/**
 * Repeatable local text/search/measurement benchmark.
 *
 * Usage: node tools/benchmark-text.mjs
 *
 * Diagnostic only. jsdom millisecond timings are microbenchmarks, not browser frame rates.
 */
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;
globalThis.game = { i18n: { lang: "en" } };

const { parseDocument } = await import("../scripts/document/parse.mjs");
const { noteSearchLabel, noteSearchExcerpt, noteMatchesQuery } = await import("../scripts/app/note-search.mjs");
const { computeAutoSize, createDomMeasure } = await import("../scripts/sizing/measure.mjs");

const SKIN = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const NOTE = body => ({ _id: "BenchNote000001", system: { body, layout: "plain", skin: SKIN } });
const shortBody = "# Short\n\nOne short line.";
const longBody = `# Long\n\n${Array.from({ length: 400 }, (_, index) =>
  `Line ${index + 1}: a reasonably long paragraph of campaign notes with **bold** and a [link](https://example.com/${index}).`).join("\n")}`;

function time(fn, iterations, samples = 6) {
  fn(); // warm-up
  const values = [];
  let value = null;
  for (let sample = 0; sample < samples; sample += 1) {
    const start = process.hrtime.bigint();
    for (let index = 0; index < iterations; index += 1) value = fn();
    values.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  values.sort((a, b) => a - b);
  return { ms: values[Math.floor(values.length / 2)], values };
}

function measurementCounts(body) {
  let rectCalls = 0;
  const original = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = function patched() {
    rectCalls += 1;
    return original.call(this);
  };
  const parsed = parseDocument(body, { selectedLayout: "plain" });
  const measure = createDomMeasure({ document: dom.window.document });
  try {
    const size = () => computeAutoSize({ parsed, layout: "plain", skin: SKIN, measure });
    const firstStart = rectCalls;
    const first = size();
    const firstCalls = rectCalls - firstStart;
    const secondStart = rectCalls;
    const second = size();
    const secondCalls = rectCalls - secondStart;
    return { firstCalls, secondCalls, width: first.width, height: first.height,
      stable: first.width === second.width && first.height === second.height };
  } finally {
    measure.dispose();
    dom.window.Element.prototype.getBoundingClientRect = original;
  }
}

const short = NOTE(shortBody);
const long = NOTE(longBody);
noteSearchLabel(short); noteSearchExcerpt(short); noteMatchesQuery(short, "short");
noteSearchLabel(long); noteSearchExcerpt(long); noteMatchesQuery(long, "campaign");

const shortSearch = time(() => [
  noteSearchLabel(short), noteSearchExcerpt(short), noteMatchesQuery(short, "short")
], 1000);
const longSearch = time(() => [
  noteSearchLabel(long), noteSearchExcerpt(long), noteMatchesQuery(long, "campaign")
], 200);

console.log(`Node ${process.version} ${process.platform}; jsdom microbenchmarks (not browser timing)`);
console.log(`short body: ${shortBody.length} chars; long body: ${longBody.length} chars / 401 lines`);
console.log(`search+label median of 6 samples (1000 short / 200 long repeats): `
  + `short ${shortSearch.ms.toFixed(1)} ms, long ${longSearch.ms.toFixed(1)} ms`);
const shortMeasure = measurementCounts(shortBody);
const longMeasure = measurementCounts(longBody);
console.log("auto-size two consecutive passes (DOM metric calls):");
console.log(`  short: first ${shortMeasure.firstCalls}, second ${shortMeasure.secondCalls}, `
  + `${shortMeasure.width}x${shortMeasure.height}, stable=${shortMeasure.stable}`);
console.log(`  long:  first ${longMeasure.firstCalls}, second ${longMeasure.secondCalls}, `
  + `${longMeasure.width}x${longMeasure.height}, stable=${longMeasure.stable}`);
