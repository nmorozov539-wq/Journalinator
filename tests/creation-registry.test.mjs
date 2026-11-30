import { test } from "node:test";
import assert from "node:assert/strict";

import {
  builtinCreationEntries, createBuiltinCreationRegistry, createCreationEntryRegistry,
  creationTypeForNote, creationTypeIdForTemplate
} from "../scripts/app/creation-registry.mjs";
import {
  CREATION_TYPE_ID_PATTERN, isCreationTypeId, normalizeCreationTypeId
} from "../scripts/creation-provenance.mjs";
import { DOCUMENT_SEED, PROFILE_SEED, templateMetadataFor } from "../scripts/templates.mjs";

const BUILTIN_RENDERER_IDS = [
  "journalinator:auto", "journalinator:document", "journalinator:profile"
];

function fakeAppearance(rendererIds = BUILTIN_RENDERER_IDS) {
  const registered = new Set(rendererIds);
  return {
    definitions: {
      get(kind, id) {
        return kind === "note-renderer" && registered.has(id) ? { kind, id } : null;
      }
    }
  };
}

function customEntry(overrides = {}) {
  return {
    id: "custom-doc",
    label: "Custom document",
    description: "A provider-owned starting point",
    rendererId: "journalinator:document",
    seed: { body: "# Custom", layout: "plain", template: null },
    preview: { variant: "custom", heading: true, lines: 2, image: false },
    ...overrides
  };
}

test("creation type ids use lowercase slugs and reject unsafe shapes", () => {
  assert.match("blank", CREATION_TYPE_ID_PATTERN);
  for (const value of [
    "blank", "document", "custom-doc", "a_b.c-d", "0start", "a".repeat(80)
  ]) {
    assert.equal(normalizeCreationTypeId(value), value);
    assert.equal(isCreationTypeId(value), true);
  }
  for (const value of [
    null, undefined, 42, "", "   ", " Blank", "BLANK", "bad id", "bad/id", "../bad",
    "<script>", "a".repeat(81), "a/b", "a\\b", "a#b"
  ]) {
    assert.equal(normalizeCreationTypeId(value), null, JSON.stringify(value));
    assert.equal(isCreationTypeId(value), false, JSON.stringify(value));
  }
  assert.equal(normalizeCreationTypeId(" blank "), "blank");
});

test("built-in entries keep the exact template bodies, layouts, templates and renderer ids", () => {
  const entries = builtinCreationEntries();
  assert.equal(Object.isFrozen(entries), true);
  assert.deepEqual(entries.map(entry => entry.id), ["blank", "document", "profile"]);

  const [blank, document, profile] = entries;
  assert.equal(blank.label, "Blank");
  assert.equal(blank.rendererId, "journalinator:auto");
  assert.deepEqual(blank.seed, { body: "", layout: "plain", template: null });

  assert.equal(document.label, "Document");
  assert.equal(document.rendererId, "journalinator:document");
  assert.deepEqual(document.seed, {
    body: DOCUMENT_SEED,
    layout: "plain",
    template: templateMetadataFor("document")
  });

  assert.equal(profile.label, "Profile");
  assert.equal(profile.rendererId, "journalinator:profile");
  assert.deepEqual(profile.seed, {
    body: PROFILE_SEED,
    layout: "profile",
    template: templateMetadataFor("profile")
  });

  assert.deepEqual(blank.preview, { variant: "blank", heading: false, lines: 0, image: false });
  assert.equal(document.preview.variant, "document");
  assert.equal(document.preview.heading, true);
  assert.equal(profile.preview.variant, "profile");
  assert.equal(profile.preview.image, true);
});

test("built-in registry installs three protected entries through the register seam", () => {
  const registry = createBuiltinCreationRegistry({ appearance: fakeAppearance() });
  assert.equal(registry.revision, 3);
  assert.deepEqual(registry.list().map(entry => entry.id), ["blank", "document", "profile"]);
  for (const id of ["blank", "document", "profile"]) {
    assert.equal(registry.has(id), true);
    assert.equal(registry.isBuiltin(id), true);
    assert.equal(registry.unregister(id), false, "built-ins are protected");
    assert.equal(registry.has(id), true);
  }
  assert.equal(registry.unregister("unknown"), false);

  assert.throws(
    () => registry.register(builtinCreationEntries()[0]),
    error => error.code === "invalid" && /already registered/.test(error.message)
  );
});

test("duplicate custom ids reject until explicitly unregistered", () => {
  const registry = createCreationEntryRegistry({ hasRenderer: () => true });
  const entry = customEntry();
  registry.register(entry);
  assert.equal(registry.has("custom-doc"), true);
  assert.throws(
    () => registry.register(entry),
    error => error.code === "invalid" && /already registered/.test(error.message)
  );
  assert.equal(registry.unregister("custom-doc"), true);
  assert.equal(registry.has("custom-doc"), false);
  assert.equal(registry.revision, 2);
  assert.doesNotThrow(() => registry.register(entry));
});

test("entry validation rejects bad ids, labels, renderers, seeds, templates and previews", () => {
  const body = "x".repeat(16 * 1024 + 1);
  const cases = [
    ["non-object", null],
    ["unknown top-level key", { ...customEntry(), extra: true }],
    ["uppercase id", customEntry({ id: "Custom" })],
    ["id with space", customEntry({ id: "custom doc" })],
    ["path id", customEntry({ id: "../custom" })],
    ["markup id", customEntry({ id: "<script>" })],
    ["oversized id", customEntry({ id: "a".repeat(81) })],
    ["empty label", customEntry({ label: "   " })],
    ["oversized label", customEntry({ label: "x".repeat(121) })],
    ["non-string description", customEntry({ description: 42 })],
    ["oversized description", customEntry({ description: "x".repeat(241) })],
    ["bad renderer id", customEntry({ rendererId: "not-a-definition" })],
    ["non-object seed", customEntry({ seed: [] })],
    ["non-string body", customEntry({ seed: { body: 42, layout: "plain", template: null } })],
    ["oversized body", customEntry({ seed: { body, layout: "plain", template: null } })],
    ["bad layout", customEntry({ seed: { body: "", layout: "fancy", template: null } })],
    ["bad template", customEntry({ seed: { body: "", layout: "plain", template: { id: "custom", slots: {} } } })],
    ["unknown seed key", customEntry({
      seed: { body: "", layout: "plain", template: null, extra: true }
    })],
    ["unknown preview key", customEntry({
      preview: { variant: "custom", heading: true, lines: 1, image: false, extra: true }
    })],
    ["bad preview variant", customEntry({
      preview: { variant: "poster", heading: true, lines: 1, image: false }
    })],
    ["non-boolean heading", customEntry({
      preview: { variant: "custom", heading: "yes", lines: 1, image: false }
    })],
    ["fractional lines", customEntry({
      preview: { variant: "custom", heading: true, lines: 1.5, image: false }
    })],
    ["too many lines", customEntry({
      preview: { variant: "custom", heading: true, lines: 9, image: false }
    })],
    ["non-boolean image", customEntry({
      preview: { variant: "custom", heading: true, lines: 1, image: "yes" }
    })]
  ];

  for (const [name, raw] of cases) {
    const registry = createCreationEntryRegistry();
    assert.throws(
      () => registry.register(raw),
      error => error.code === "invalid",
      name
    );
    assert.equal(registry.revision, 0, name);
  }
});

test("missing preview fields and template metadata default deterministically", () => {
  const registry = createCreationEntryRegistry();
  const registered = registry.register(customEntry({
    description: undefined,
    seed: { body: "", layout: "plain" },
    preview: undefined
  }));
  assert.equal(registered.description, "");
  assert.equal(registered.seed.template, null);
  assert.deepEqual(registered.preview, {
    variant: "blank", heading: false, lines: 0, image: false
  });
});

test("registered entries are cloned and deeply frozen", () => {
  const source = customEntry();
  const registry = createCreationEntryRegistry();
  const registered = registry.register(source);
  assert.notEqual(registered, source);
  assert.equal(Object.isFrozen(registered), true);
  assert.equal(Object.isFrozen(registered.seed), true);
  assert.equal(Object.isFrozen(registered.preview), true);

  source.label = "Mutated source";
  source.seed.body = "# Changed";
  assert.equal(registry.get("custom-doc").label, "Custom document");
  assert.equal(registry.get("custom-doc").seed.body, "# Custom");

  const first = registry.get("custom-doc");
  const second = registry.get("custom-doc");
  assert.notEqual(first, second, "get returns a defensive clone");
  assert.throws(() => { first.label = "Changed"; });
  assert.equal(registry.list()[0].label, "Custom document");
});

test("renderer existence is gated only when a checker is available", () => {
  assert.throws(
    () => createCreationEntryRegistry({ appearance: fakeAppearance() })
      .register(customEntry({ rendererId: "provider:missing" })),
    error => error.code === "invalid" && /not registered/.test(error.message)
  );

  const injected = [];
  const registry = createCreationEntryRegistry({
    hasRenderer(id) {
      injected.push(id);
      return id === "journalinator:document";
    }
  });
  registry.register(customEntry());
  assert.deepEqual(injected, ["journalinator:document"]);

  assert.doesNotThrow(() => createCreationEntryRegistry().register(
    customEntry({ rendererId: "provider:unchecked" })
  ));
  assert.doesNotThrow(() => createBuiltinCreationRegistry());
});

test("creation provenance prefers explicit note metadata then built-in template ids", () => {
  assert.equal(creationTypeForNote({
    creationTypeId: "custom-doc",
    system: { creationTypeId: "document", template: { id: "profile" } }
  }), "custom-doc");
  assert.equal(creationTypeForNote({
    system: { creationTypeId: "profile", template: { id: "document" } }
  }), "profile");
  assert.equal(creationTypeForNote({ system: { template: { id: "document" } } }), "document");
  assert.equal(creationTypeForNote({ template: { id: "profile" } }), "profile");
  assert.equal(creationTypeForNote({
    creationTypeId: "Bad ID",
    system: { template: { id: "document" } }
  }), "document", "invalid direct metadata falls through");
  assert.equal(creationTypeForNote({
    system: { appearance: { values: { note: { rendererId: "journalinator:profile" } } } }
  }), "blank", "renderer output is never inferred as provenance");
  assert.equal(creationTypeForNote({}), "blank");
  assert.equal(creationTypeForNote(null), "blank");

  assert.equal(creationTypeIdForTemplate("document"), "document");
  assert.equal(creationTypeIdForTemplate("profile"), "profile");
  assert.equal(creationTypeIdForTemplate("blank"), "blank");
  assert.equal(creationTypeIdForTemplate({ id: "document" }), "document");
  assert.equal(creationTypeIdForTemplate("custom"), null);
  assert.equal(creationTypeIdForTemplate(null), null);
});
