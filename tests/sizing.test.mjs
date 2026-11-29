import { test } from "node:test";
import assert from "node:assert/strict";

import { parseDocument } from "../scripts/document/parse.mjs";
import {
  DOCUMENT_SEED,
  PROFILE_SEED,
  templateMetadataFor
} from "../scripts/templates.mjs";
import {
  AUTO_MIN_HEIGHT,
  AUTO_MIN_HEIGHT_DOCUMENT,
  AUTO_MIN_HEIGHT_PROFILE,
  AUTO_WIDTH_STEPS,
  AUTO_WIDTH_STEPS_BY_PRESENTATION,
  autoSizeCacheKey,
  autoSizing,
  clampManualSizing,
  clampSizingMinHeight,
  clampSizingWidth,
  computeAutoSize,
  measureIntrinsic,
  resolvePresentation,
  validateManualSizing
} from "../scripts/sizing/measure.mjs";

/**
 * Deterministic test measurement. Every glyph is 8 px; height grows with wrapped source
 * lines. It exercises the pure sizing contract without requiring fonts or a real layout.
 */
function stubMeasure({ kind, text, parsed, width }) {
  if (kind === "text") return String(text ?? "").length * 8;
  if (kind === "height") {
    const inner = Math.max(60, Number(width) - 40);
    let lines = 0;
    for (const line of String(parsed?.body ?? "").split("\n")) {
      lines += Math.max(1, Math.ceil((line.length * 8) / inner));
    }
    return 40 + lines * 24;
  }
  return null;
}

function parsedFor(body, { layout = "plain", presentation } = {}) {
  const parsed = parseDocument(body, { selectedLayout: layout });
  return presentation ? { ...parsed, presentation } : parsed;
}

function size(body, {
  layout = "plain", presentation, measure = stubMeasure, availableWidth, skin
} = {}) {
  const parsed = parsedFor(body, { layout, presentation });
  return computeAutoSize({
    parsed,
    layout: parsed.effectiveLayout,
    measure,
    availableWidth,
    skin: skin ?? { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 }
  });
}

function intrinsic(body, options = {}) {
  const parsed = parsedFor(body, options);
  return measureIntrinsic({
    parsed,
    layout: parsed.effectiveLayout,
    measure: options.measure ?? stubMeasure,
    availableWidth: options.availableWidth
  });
}

test("automatic width steps come from the layout registry and presentation", () => {
  assert.deepEqual(AUTO_WIDTH_STEPS.plain, [220, 300, 380]);
  assert.deepEqual(AUTO_WIDTH_STEPS.profile, [300, 380]);
  assert.deepEqual(AUTO_WIDTH_STEPS_BY_PRESENTATION.blank, [220, 300, 380]);
  assert.deepEqual(AUTO_WIDTH_STEPS_BY_PRESENTATION.document, [300, 380]);
  assert.deepEqual(AUTO_WIDTH_STEPS_BY_PRESENTATION.profile, [300, 380]);
});

test("presentation inference follows the agreed parser contract", () => {
  assert.equal(resolvePresentation({ presentation: "blank" }), "blank");
  assert.equal(resolvePresentation({ presentation: "document" }), "document");
  assert.equal(resolvePresentation({ presentation: "profile" }), "profile");
  assert.equal(resolvePresentation({ effectiveLayout: "profile" }), "profile");
  assert.equal(resolvePresentation(parseDocument("# Hi")), "document");
  assert.equal(resolvePresentation(parseDocument("")), "blank");
  assert.equal(
    resolvePresentation({ title: { present: true, empty: true } }),
    "blank",
    "an empty H1 is not Document structure"
  );
});

test("Document starts at 300 and never uses the compact Blank step", () => {
  assert.equal(intrinsic("# Hi\n\nshort prose"), 300);
  assert.equal(intrinsic("# Hi\n\n" + "x".repeat(20)), 300);
  assert.equal(intrinsic("# Hi\n\n" + "x".repeat(30)), 300);
  assert.equal(intrinsic("# Hi\n\n" + "x".repeat(40)), 380);
  assert.equal(intrinsic("# Hi\n\n" + "https://example.com/a/very/long/path/that/keeps/going"), 380);
  for (const length of [1, 10, 20, 28, 29, 30, 40, 80]) {
    const width = intrinsic(`# Title\n\n${"x".repeat(length)}`);
    assert.ok(width >= 300, `document width ${width} for ${length} chars`);
  }
});

test("only an empty or short untitled Blank uses the compact 220 width", () => {
  assert.equal(intrinsic(""), 220);
  assert.equal(intrinsic("short untitled"), 220);
  assert.equal(intrinsic("x".repeat(20)), 220);
  assert.equal(intrinsic("x".repeat(30)), 300, "long unbroken Blank content widens");
  assert.equal(intrinsic("x".repeat(40)), 380);
  assert.equal(size("").width, 220);
});

test("long untitled prose uses the 300 step instead of the compact Blank width", () => {
  const prose = "word ".repeat(120).trim();
  assert.equal(intrinsic(`# Title\n\n${prose}`), 300);
  assert.equal(size(`# Title\n\n${prose}`).width, 300);
  assert.equal(intrinsic(prose), 300, "long untitled prose is not compact");
  assert.equal(size(prose).width, 300);
  assert.equal(intrinsic("short untitled"), 220, "short untitled prose stays compact");
});

test("extended Blank keeps the 120 height floor while leaving the compact step", () => {
  // 101 words exceeds COMPACT_LIMITS.maxWords; measurement returns no rendered height.
  const body = "a ".repeat(101).trim();
  const noHeightMeasure = payload => payload.kind === "height" ? 0 : stubMeasure(payload);
  const result = size(body, { measure: noHeightMeasure });
  assert.equal(result.width, 300);
  assert.equal(result.height, AUTO_MIN_HEIGHT);
  const manyLines = Array.from({ length: 15 }, (_, index) => `line ${index}`).join("\n");
  assert.equal(intrinsic(manyLines), 300, "more than 14 visible lines leaves the compact step");
});

test("Profile starts at 300, caps at 380 and keeps the 190 floor", () => {
  const short = "# Ada\n\n![](https://example.test/a.png)";
  const shortSize = size(short, { layout: "profile" });
  assert.equal(shortSize.width, 300);
  assert.ok(shortSize.height >= AUTO_MIN_HEIGHT_PROFILE, `${shortSize.height} >= 190`);
  const long = `# ${"W".repeat(60)}\n\n![](https://example.test/a.png)`;
  assert.equal(size(long, { layout: "profile" }).width, 380);
});

test("an invalid selected Profile renders as Document and still starts at 300", () => {
  const parsed = parseDocument("# Only a title", { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "plain");
  assert.equal(resolvePresentation(parsed), "document");
  assert.equal(measureIntrinsic({ parsed, layout: parsed.effectiveLayout, measure: stubMeasure }), 300);
});

test("images alone require at least the 300 step without needing a title", () => {
  const imageMeasure = payload => payload.kind === "image" ? 10 : stubMeasure(payload);
  assert.equal(intrinsic("![](https://example.test/tiny.png)", { measure: imageMeasure }), 300);
  assert.equal(size("![](https://example.test/tiny.png)", { measure: imageMeasure }).width, 300);
});

test("tables and code blocks contribute a fixed-content minimum", () => {
  assert.equal(intrinsic("| a | b |\n|---|---|\n| 1 | 2 |"), 300);
  assert.equal(intrinsic("```\nshort\n```"), 300);
  assert.equal(intrinsic("    indented code\n"), 300);
});

test("long URLs and unbroken table cells cap at 380", () => {
  assert.equal(intrinsic("| " + "y".repeat(80) + " |\n|---|"), 380);
  assert.equal(size("| " + "y".repeat(80) + " |\n|---|").width, 380);
});

test("Blank keeps 120 while Document and Profile reserve 190 for untouched placeholders", () => {
  const blank = size("tiny");
  assert.equal(blank.width, 220);
  assert.equal(blank.height, AUTO_MIN_HEIGHT);

  const document = size("# Your cool title");
  assert.equal(document.width, 300);
  assert.ok(document.height >= AUTO_MIN_HEIGHT_DOCUMENT,
    `untouched document ${document.height} >= ${AUTO_MIN_HEIGHT_DOCUMENT}`);

  const emptyDocument = size("", { presentation: "document" });
  assert.equal(emptyDocument.width, 300);
  assert.ok(emptyDocument.height >= AUTO_MIN_HEIGHT_DOCUMENT);

  const profileBody = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const profile = size(profileBody, { layout: "profile", presentation: "profile" });
  assert.equal(profile.width, 300);
  assert.ok(profile.height >= AUTO_MIN_HEIGHT_PROFILE,
    `untouched profile ${profile.height} >= ${AUTO_MIN_HEIGHT_PROFILE}`);

  const emptyProfile = size("", { presentation: "profile" });
  assert.equal(emptyProfile.width, 300);
  assert.ok(emptyProfile.height >= AUTO_MIN_HEIGHT_PROFILE);

  const long = size("# T\n\n" + Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n\n"));
  assert.ok(long.height > AUTO_MIN_HEIGHT_DOCUMENT, "tall content grows vertically");
});

test("explicit line breaks increase height without changing width", () => {
  const sameText = size("alpha beta gamma delta");
  const broken = size("alpha\n\nbeta\n\ngamma\n\ndelta");
  assert.equal(broken.width, sameText.width);
  assert.ok(broken.height > sameText.height, `${broken.height} > ${sameText.height}`);
});

test("a narrower available width caps the step without clipping the card", () => {
  const body = "# T\n\n" + "z".repeat(60);
  const full = size(body);
  const narrow = size(body, { availableWidth: 300 });
  assert.equal(full.width, 380);
  assert.equal(narrow.width, 300);
  assert.ok(narrow.height >= AUTO_MIN_HEIGHT_DOCUMENT);
});

test("the same document/layout/skin/font/image generation is deterministic", () => {
  const body = "# Ada\n\nA paragraph with ![](https://example.test/a.png) and text.";
  const first = size(body, { layout: "profile" });
  const second = size(body, { layout: "profile" });
  assert.deepEqual(first, second);
  const parsed = parseDocument(body, { selectedLayout: "profile" });
  const keyArgs = {
    parsed, layout: parsed.effectiveLayout, skin: { paper: "parchment", font: "serif" },
    availableWidth: 900, fontVersion: 2, imageVersion: 3
  };
  assert.equal(autoSizeCacheKey(keyArgs), autoSizeCacheKey({ ...keyArgs }));
  assert.notEqual(autoSizeCacheKey(keyArgs), autoSizeCacheKey({ ...keyArgs, fontVersion: 3 }));
  assert.notEqual(autoSizeCacheKey(keyArgs), autoSizeCacheKey({ ...keyArgs, imageVersion: 4 }));
});

test("sizing consumes the parser presentation and untouched template slots", () => {
  const skin = { paper: "cream", font: "default" };
  const document = parseDocument(DOCUMENT_SEED);
  assert.equal(document.presentation, "document");
  const documentSize = computeAutoSize({
    parsed: document, layout: document.effectiveLayout, measure: stubMeasure, skin
  });
  assert.equal(documentSize.width, 300);
  assert.ok(documentSize.height >= AUTO_MIN_HEIGHT_DOCUMENT);

  const template = templateMetadataFor("profile");
  const profile = parseDocument(PROFILE_SEED, { template });
  assert.equal(profile.presentation, "profile");
  assert.equal(profile.placeholderSlots.image, true);
  const profileSize = computeAutoSize({
    parsed: profile, layout: profile.effectiveLayout, measure: stubMeasure, skin
  });
  assert.equal(profileSize.width, 300);
  assert.ok(profileSize.height >= AUTO_MIN_HEIGHT_PROFILE);
});

test("cache identity includes presentation, placeholder slots and template content", () => {
  const skin = { paper: "cream", font: "default" };
  const base = { skin, availableWidth: 900 };
  const blank = parseDocument("");
  assert.notEqual(
    autoSizeCacheKey({ ...base, parsed: blank }),
    autoSizeCacheKey({
      ...base,
      parsed: { ...blank, placeholderSlots: { title: true, image: false, annotation: false } }
    }),
    "untouched template slots can render differently from authored text"
  );
  assert.notEqual(
    autoSizeCacheKey({ ...base, parsed: blank }),
    autoSizeCacheKey({ ...base, parsed: { ...blank, presentation: "document" } }),
    "the same body as Blank and Document must not share a cached size"
  );
  const document = parseDocument("# Your cool title");
  assert.notEqual(
    autoSizeCacheKey({ ...base, parsed: document }),
    autoSizeCacheKey({ ...base, parsed: { ...document, presentation: "blank" } }),
    "an explicit Blank presentation changes the cached size"
  );
  assert.notEqual(
    autoSizeCacheKey({ ...base, parsed: document }),
    autoSizeCacheKey({ ...base, parsed: parseDocument("# Replaced title") }),
    "replacing placeholder text invalidates the cached size"
  );
});

test("content edits grow and shrink Document sizing, and clearing structure returns Blank sizing", () => {
  const shortDocument = size("# Title");
  assert.equal(shortDocument.width, 300);
  assert.ok(shortDocument.height >= AUTO_MIN_HEIGHT_DOCUMENT);

  const grown = size("# Title\n\n" + "x".repeat(40));
  assert.equal(grown.width, 380);

  const shrunk = size("# Title");
  assert.deepEqual(shrunk, shortDocument, "removing content returns the same size");

  const cleared = size("");
  assert.equal(cleared.width, 220);
  assert.equal(cleared.height, AUTO_MIN_HEIGHT);

  const retitled = size("# Title");
  assert.deepEqual(retitled, shortDocument, "adding a title returns Document sizing");
});

test("Auto for titled and profile content never collapses to compact size", () => {
  assert.deepEqual(autoSizing(), { mode: "auto", width: null, minHeight: null });
  for (const body of [
    "# A",
    "# A\n\nshort",
    "# A\n\n" + "x".repeat(40),
    "# A\n\n![alt](https://example.test/a.png)"
  ]) {
    const result = size(body, { layout: "profile" });
    assert.ok(result.width >= 300, `Auto width ${result.width} for ${JSON.stringify(body)}`);
    assert.ok(result.height >= AUTO_MIN_HEIGHT_PROFILE);
  }
});

test("manual sizing validates and clamps the documented ranges", () => {
  assert.equal(validateManualSizing({ width: 160, minHeight: 80 }), true);
  assert.equal(validateManualSizing({ width: 800, minHeight: 1600 }), true);
  assert.equal(validateManualSizing({ width: 159, minHeight: 200 }), false);
  assert.equal(validateManualSizing({ width: 801, minHeight: 200 }), false);
  assert.equal(validateManualSizing({ width: 320, minHeight: 79 }), false);
  assert.equal(validateManualSizing({ width: 320, minHeight: 1601 }), false);

  assert.equal(clampSizingWidth(159), 160);
  assert.equal(clampSizingWidth(801), 800);
  assert.equal(clampSizingMinHeight(79), 80);
  assert.equal(clampSizingMinHeight(1601), 1600);
  assert.deepEqual(clampManualSizing({ width: 159, minHeight: 79 }),
    { mode: "manual", width: 160, minHeight: 80 });
  assert.deepEqual(clampManualSizing({ width: 900, minHeight: 2000 }),
    { mode: "manual", width: 800, minHeight: 1600 });
  assert.deepEqual(clampManualSizing({ width: 220, minHeight: 120 }),
    { mode: "manual", width: 220, minHeight: 120 },
    "manual sizing may still choose the compact range");
  assert.equal(clampManualSizing({ width: Number.NaN, minHeight: 200 }), null);
});

test("automatic sizing clears every manual override", () => {
  assert.deepEqual(autoSizing(), { mode: "auto", width: null, minHeight: null });
  assert.deepEqual(autoSizing(), autoSizing());
  assert.equal(autoSizing().width, null);
  assert.equal(autoSizing().minHeight, null);
});
