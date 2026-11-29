import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DOCUMENT_SEED,
  PROFILE_SEED,
  TEMPLATES,
  createNoteFromTemplate,
  getTemplate,
  normalizeTemplateMeta,
  recomputeTemplateMeta,
  sanitizeTemplateMeta,
  templateMetadataFor,
  templateSeedBody,
  templateSlotRanges
} from "../scripts/templates.mjs";

const profileMeta = {
  id: "profile",
  slots: { title: true, image: true, annotation: true }
};

test("Document and Profile seeds are exactly the R2 starting content", () => {
  assert.equal(DOCUMENT_SEED, "# Your cool title");
  assert.equal(getTemplate("blank").body, "");
  assert.equal(getTemplate("document").body, DOCUMENT_SEED);
  assert.equal(getTemplate("profile").body, PROFILE_SEED);
  assert.equal(PROFILE_SEED, [
    "# Your cool title",
    "",
    "![](image-link-here)",
    "",
    "## Your cool annotation"
  ].join("\n"));
  assert.deepEqual(TEMPLATES.map(template => template.body), ["", DOCUMENT_SEED, PROFILE_SEED]);
  assert.equal(templateSeedBody("document"), DOCUMENT_SEED);
  assert.equal(templateSeedBody("profile"), PROFILE_SEED);
  assert.equal(templateSeedBody("blank"), "");
});

test("creation still allows a supplied title without a placeholder marker", () => {
  const document = createNoteFromTemplate("document", { title: "  Session 4  " });
  assert.equal(document.body, "# Session 4");
  assert.equal(document.layout, "plain");

  const profile = createNoteFromTemplate("profile", { title: "Aria" });
  assert.equal(profile.body, "# Aria\n\n![](image-link-here)\n\n## Your cool annotation");
  assert.equal(profile.layout, "profile");

  assert.equal(createNoteFromTemplate("blank", { title: "Ignored" }).body, "");
});

test("templateMetadataFor marks only seeded slots", () => {
  assert.equal(templateMetadataFor("blank"), null);
  assert.deepEqual(templateMetadataFor("document"), {
    id: "document",
    slots: { title: true, image: false, annotation: false }
  });
  assert.deepEqual(templateMetadataFor("profile"), profileMeta);
  assert.deepEqual(templateMetadataFor("document", { title: "Typed" }), {
    id: "document",
    slots: { title: false, image: false, annotation: false }
  });
  assert.deepEqual(templateMetadataFor("profile", { title: "Typed" }), {
    id: "profile",
    slots: { title: false, image: true, annotation: true }
  });
});

test("normalize/sanitize drop invalid or unknown metadata", () => {
  assert.equal(normalizeTemplateMeta(null), null);
  assert.equal(normalizeTemplateMeta(undefined), null);
  assert.equal(normalizeTemplateMeta("profile"), null);
  assert.equal(normalizeTemplateMeta({ id: "blank", slots: {} }), null);
  assert.equal(normalizeTemplateMeta({ id: "other", slots: {} }), null);

  const input = {
    id: "profile",
    slots: { title: true, image: 1, annotation: true, extra: true },
    extra: "dropped"
  };
  assert.deepEqual(normalizeTemplateMeta(input), {
    id: "profile",
    slots: { title: true, image: false, annotation: true }
  });
  assert.deepEqual(sanitizeTemplateMeta(input), normalizeTemplateMeta(input));
  assert.equal(Object.hasOwn(normalizeTemplateMeta(input), "extra"), false);
});

test("templateSlotRanges returns exact seed ranges and selectable text", () => {
  assert.deepEqual(templateSlotRanges(PROFILE_SEED, null), {
    title: null, image: null, annotation: null
  });

  const ranges = templateSlotRanges(PROFILE_SEED, profileMeta);
  for (const [slot, markup, text] of [
    ["title", "# Your cool title", "Your cool title"],
    ["image", "![](image-link-here)", "image-link-here"],
    ["annotation", "## Your cool annotation", "Your cool annotation"]
  ]) {
    assert.ok(ranges[slot], slot);
    assert.equal(PROFILE_SEED.slice(ranges[slot].start, ranges[slot].end), markup, slot);
    assert.equal(PROFILE_SEED.slice(ranges[slot].textStart, ranges[slot].textEnd), text, slot);
    assert.equal(ranges[slot].source, markup, slot);
    assert.equal(ranges[slot].untouched, true, slot);
  }

  const edited = PROFILE_SEED.replace("Your cool title", "Real title");
  assert.equal(templateSlotRanges(edited, profileMeta).title, null);
  assert.equal(templateSlotRanges(edited, profileMeta).image.untouched, true);
});

test("recomputeTemplateMeta clears only edited slot markers", () => {
  assert.deepEqual(recomputeTemplateMeta(PROFILE_SEED, profileMeta), profileMeta);

  const titleChanged = PROFILE_SEED.replace("# Your cool title", "# Real title");
  assert.deepEqual(recomputeTemplateMeta(titleChanged, profileMeta), {
    id: "profile",
    slots: { title: false, image: true, annotation: true }
  });

  const imageRemoved = "# Your cool title\n\n## Your cool annotation";
  assert.deepEqual(recomputeTemplateMeta(imageRemoved, profileMeta), {
    id: "profile",
    slots: { title: true, image: false, annotation: true }
  });

  const annotationChanged = PROFILE_SEED.replace("## Your cool annotation", "## Real annotation");
  assert.deepEqual(recomputeTemplateMeta(annotationChanged, profileMeta), {
    id: "profile",
    slots: { title: true, image: true, annotation: false }
  });

  const alreadyCleared = {
    id: "profile",
    slots: { title: false, image: true, annotation: false }
  };
  assert.deepEqual(recomputeTemplateMeta(PROFILE_SEED, alreadyCleared), alreadyCleared);
  assert.equal(recomputeTemplateMeta(PROFILE_SEED, { id: "missing" }), null);
});

test("helpers normalise CRLF before reporting slot ranges", () => {
  const crlf = PROFILE_SEED.replace(/\n/g, "\r\n");
  const ranges = templateSlotRanges(crlf, profileMeta);
  assert.equal(crlf.slice(ranges.title.start, ranges.title.end), "# Your cool title");
  assert.deepEqual(recomputeTemplateMeta(crlf, profileMeta), profileMeta);
});
