/**
 * Stage 4 note-host acceptance: built-in renderer parity with the current
 * parser/renderer, explicit selection, extension safety, read-only tasks,
 * measurement cache keys and disposal.
 *
 * The extension renderers here are plain objects. They exercise the host
 * boundary only; they are not a security sandbox claim.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import showdown from "showdown";
import { JSDOM } from "jsdom";

import { parseDocument } from "../scripts/document/parse.mjs";
import { renderDocument } from "../scripts/document/render.mjs";
import { renderNote } from "../scripts/appearance/render/note.mjs";
import {
  createMeasurementCache,
  measureNote,
  measurementCacheKey
} from "../scripts/appearance/render/measurement.mjs";

globalThis.showdown = showdown;
globalThis.foundry = {
  utils: {
    escapeHTML: value => String(value).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
    cleanHTML: html => html
  }
};

const identity = html => html;
const document = () => new JSDOM("<!doctype html><html><body></body></html>").window.document;

/** The exact current parse then render path Auto must reproduce. */
function renderCurrent(body, { selectedLayout = "plain", template = null, readOnly = false } = {}) {
  const parsed = parseDocument(body, { selectedLayout, template });
  return renderDocument(parsed, { sanitizer: identity, interactiveTasks: !readOnly });
}

function rendererEntry(callbacks) {
  return {
    callbacks,
    definition: { apiVersion: 1, defaults: { sizing: { widths: [220, 300], minHeight: 120, padding: 20 } } }
  };
}

function registryWith(entries = {}) {
  const renderers = new Map(Object.entries(entries));
  return {
    revision: 11,
    getRenderer(id) {
      return renderers.get(id)?.callbacks ?? null;
    },
    get(kind, id) {
      return kind === "note-renderer" ? renderers.get(id)?.definition ?? null : null;
    }
  };
}

const plainBody = [
  "Opening paragraph with *emphasis* and `code`.",
  "",
  "- [ ] one task",
  "- [x] another task",
  "",
  "| A | B |",
  "| --- | --- |",
  "| 1 | 2 |"
].join("\n");
const documentBody = "# Journal entry\n\nA paragraph.\n\n## Section\n\n- [x] done";
const profileBody = "# Ada\n---\n![Portrait](https://example.test/p.png)\n\n## Caption\n\nBody text";
const malformedProfileBody = "# Ada\n\nVisible text\n\n![Late portrait](https://example.test/late.png)";

test("Auto matches current parse and render output for plain and document bodies", () => {
  for (const [body, selectedLayout] of [[plainBody, "plain"], [documentBody, "plain"]]) {
    const result = renderNote({
      appearance: { rendererId: "journalinator:auto" },
      body,
      legacySelectedLayout: selectedLayout,
      document: document(),
      sanitizer: identity
    });
    assert.equal(result.html, renderCurrent(body, { selectedLayout }));
    assert.equal(result.effectiveRendererId, body === plainBody ? "journalinator:plain" : "journalinator:document");
    assert.equal(result.diagnostics.length, 0);
  }

  const documentResult = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: documentBody,
    document: document(),
    sanitizer: identity
  });
  assert.match(documentResult.html, /<h1 class="jn-note-title">Journal entry<\/h1>/);
  assert.match(documentResult.html, /<h2>Section<\/h2>/);
});

test("Auto matches current Profile output and current malformed-profile fallback", () => {
  const profile = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: profileBody,
    legacySelectedLayout: "profile",
    document: document(),
    sanitizer: identity
  });
  assert.equal(
    profile.html,
    renderCurrent(profileBody, { selectedLayout: "profile" }),
    "valid profile keeps current promotion"
  );
  assert.match(profile.html, /jn-profile-caption/);
  assert.match(profile.html, /jn-note-title/);
  assert.equal(profile.effectiveRendererId, "journalinator:profile");

  const malformed = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: malformedProfileBody,
    legacySelectedLayout: "profile",
    document: document(),
    sanitizer: identity
  });
  assert.equal(
    malformed.html,
    renderCurrent(malformedProfileBody, { selectedLayout: "profile" }),
    "malformed slots keep the current readable fallback"
  );
  assert.match(malformed.html, /Visible text/);
  assert.match(malformed.html, /Late portrait/);
  assert.doesNotMatch(malformed.html, /jn-profile-caption/);
});

test("explicit document, profile and plain selections use the requested current path", () => {
  const documentResult = renderNote({
    appearance: { rendererId: "journalinator:document" },
    body: documentBody,
    document: document(),
    sanitizer: identity
  });
  assert.equal(documentResult.html, renderCurrent(documentBody, { selectedLayout: "plain" }));
  assert.equal(documentResult.effectiveRendererId, "journalinator:document");

  const profileResult = renderNote({
    appearance: { rendererId: "journalinator:profile" },
    body: profileBody,
    document: document(),
    sanitizer: identity
  });
  assert.equal(profileResult.html, renderCurrent(profileBody, { selectedLayout: "profile" }),
    "explicit legacy Profile keeps its readable centered portrait/caption path");
  assert.equal(profileResult.effectiveRendererId, "journalinator:profile");
  assert.match(profileResult.html, /jn-profile-caption/);

  const plainResult = renderNote({
    appearance: { rendererId: "journalinator:plain" },
    body: profileBody,
    legacySelectedLayout: "profile",
    document: document(),
    sanitizer: identity
  });
  // Explicit plain is ordinary Markdown: it deliberately does not promote the
  // title/portrait/caption structure the current Auto path would render.
  assert.doesNotMatch(plainResult.html, /jn-profile-caption|jn-note-title/);
  assert.equal(plainResult.effectiveRendererId, "journalinator:plain");
});

test("explicit plain renders body as Markdown without Profile promotion", () => {
  const result = renderNote({
    appearance: { rendererId: "journalinator:plain" },
    body: profileBody,
    legacySelectedLayout: "profile",
    document: document(),
    sanitizer: identity
  });
  assert.doesNotMatch(result.html, /jn-profile-caption/);
  assert.match(result.html, /<h2>Caption<\/h2>/);
  assert.equal((result.html.match(/Ada/g) ?? []).length, 1);
  assert.equal((result.html.match(/Body text/g) ?? []).length, 1);
});

test("custom renderer output is sanitised after the extension returns it", () => {
  const extensionHtml = [
    "<p>Extension body</p>",
    "<script>globalThis.__jnBad = 1</script>",
    '<img src="ext.png" onerror="globalThis.__jnBad = 2">',
    '<button onclick="globalThis.__jnBad = 3">go</button>'
  ].join("");
  const calls = [];
  const sanitizer = html => {
    calls.push(html);
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
    const body = dom.window.document.body;
    for (const node of body.querySelectorAll("script")) node.remove();
    for (const element of body.querySelectorAll("*")) {
      for (const attribute of [...element.attributes]) {
        if (/^on/i.test(attribute.name)) element.removeAttribute(attribute.name);
      }
    }
    return body.innerHTML;
  };
  const registry = registryWith({
    "ext:safe": rendererEntry({
      supports: () => true,
      render: () => ({ html: extensionHtml, measureKey: "ext-safe:v1" })
    })
  });

  const result = renderNote({
    appearance: { rendererId: "ext:safe" },
    body: "# Still the source body\n\nSource paragraph",
    document: document(),
    sanitizer,
    registry,
    registryRevision: 1
  });

  assert.equal(calls.length, 1, "host sanitises final output once");
  assert.equal(calls[0], extensionHtml, "sanitizer receives the extension output, not the body");
  assert.equal(result.effectiveRendererId, "ext:safe");
  assert.equal(result.fragment.querySelector("script"), null);
  const image = result.fragment.querySelector("img");
  assert.ok(image);
  assert.equal(image.hasAttribute("onerror"), false);
  assert.equal(image.getAttribute("src"), "ext.png");
  const button = result.fragment.querySelector("button");
  assert.ok(button);
  assert.equal(button.hasAttribute("onclick"), false);
  assert.match(result.fragment.textContent, /Extension body/);
});

test("thrown, async, missing-support and missing renderer callbacks fall back to full Markdown", () => {
  const body = "# Readable title\n\nFirst paragraph stays.\n\nSecond paragraph stays.\n\nFinal line stays.";
  const expected = renderCurrent(body, { selectedLayout: "plain" });
  const cases = [
    {
      id: "ext:throws",
      callbacks: {
        supports: () => true,
        render: () => { throw new Error("boom"); }
      },
      code: "renderer-error"
    },
    {
      id: "ext:async",
      callbacks: {
        supports: () => true,
        render: async () => ({ html: "<p>async output</p>", measureKey: "async" })
      },
      code: "renderer-error"
    },
    {
      id: "ext:no-supports",
      callbacks: {
        render: () => ({ html: "<p>should not run</p>", measureKey: "never" })
      },
      code: "renderer-error"
    },
    {
      id: "ext:missing",
      callbacks: null,
      code: "missing-definition"
    }
  ];

  for (const entry of cases) {
    const registry = entry.callbacks
      ? registryWith({ [entry.id]: rendererEntry(entry.callbacks) })
      : registryWith({});
    const result = renderNote({
      appearance: { rendererId: entry.id },
      body,
      document: document(),
      sanitizer: identity,
      registry
    });
    assert.equal(result.html, expected, `${entry.id} keeps the full underlying body`);
    assert.match(result.html, /First paragraph stays\./);
    assert.match(result.html, /Second paragraph stays\./);
    assert.match(result.html, /Final line stays\./);
    assert.equal(result.effectiveRendererId, "journalinator:plain");
    assert.equal(result.measurement.measureKey, "fallback-markdown:v1");
    assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === entry.code), entry.id);
  }
});

test("Auto selects the first registered support+detect match and skips missing entries", () => {
  const registry = registryWith({
    "ext:first": rendererEntry({
      supports: () => true,
      detect: () => false,
      render: () => ({ html: "<p>first</p>", measureKey: "first" })
    }),
    "ext:second": rendererEntry({
      supports: () => true,
      detect: parsed => parsed.title?.text === "Auto",
      render: () => ({ html: '<p data-extension="second">second</p>', measureKey: "second" })
    })
  });
  const result = renderNote({
    appearance: { rendererId: "journalinator:auto", autoRenderers: ["ext:missing", "ext:first", "ext:second"] },
    body: "# Auto\n\nbody",
    document: document(),
    sanitizer: identity,
    registry
  });

  assert.equal(result.effectiveRendererId, "ext:second");
  assert.match(result.html, /data-extension="second"/);
  assert.equal(result.measurement.measureKey, "second");
  assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === "missing-definition" && diagnostic.id === "ext:missing"));
});

test("registering a provider alone cannot change the current Auto renderer", () => {
  const registry = registryWith({
    "ext:present": rendererEntry({
      supports: () => true,
      detect: () => true,
      render: () => ({ html: "<p>provider output</p>", measureKey: "provider" })
    })
  });
  const result = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: documentBody,
    document: document(),
    sanitizer: identity,
    registry
  });
  assert.equal(result.html, renderCurrent(documentBody, { selectedLayout: "plain" }));
  assert.equal(result.effectiveRendererId, "journalinator:document");
  assert.doesNotMatch(result.html, /provider output/);
});

test("readOnly disables task checkboxes while an interactive render keeps them enabled", () => {
  const body = "# Tasks\n\n- [ ] first\n- [x] second";
  const readOnly = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body,
    readOnly: true,
    document: document(),
    sanitizer: identity
  });
  const disabled = [...readOnly.fragment.querySelectorAll('input[type="checkbox"]')];
  assert.equal(disabled.length, 2);
  assert.ok(disabled.every(input => input.disabled), "read-only task boxes are disabled");

  const interactive = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body,
    readOnly: false,
    document: document(),
    sanitizer: identity
  });
  const enabled = [...interactive.fragment.querySelectorAll('input[type="checkbox"]')];
  assert.equal(enabled.length, 2);
  assert.ok(enabled.every(input => !input.disabled), "interactive task boxes stay enabled");
});

test("rendering does not mutate the body, template metadata or resolved appearance", () => {
  const body = "# Stable title\n\nParagraph with *emphasis*.\n\n- [ ] task";
  const template = { id: "document", slots: { title: true, image: false, annotation: false } };
  const appearance = Object.freeze({
    rendererId: "journalinator:auto",
    material: Object.freeze({ ink: "#111111", font: "serif" }),
    effects: Object.freeze({ edge: Object.freeze({ shape: "rectangle" }) })
  });
  const bodyBefore = body;
  const templateBefore = JSON.stringify(template);
  const appearanceBefore = JSON.stringify(appearance);

  const result = renderNote({
    appearance,
    body,
    template,
    document: document(),
    sanitizer: identity
  });

  assert.equal(body, bodyBefore);
  assert.equal(JSON.stringify(template), templateBefore);
  assert.equal(JSON.stringify(appearance), appearanceBefore);
  assert.match(result.html, /Paragraph with <em>emphasis<\/em>/);
  assert.match(result.html, /Stable title/);
});

test("measurement cache keys change for renderer, material, effects and every revision", () => {
  const parsed = parseDocument(documentBody);
  const baseAppearance = {
    rendererId: "journalinator:auto",
    material: { ink: "#111111", font: "serif" },
    effects: { edge: { shape: "torn", amount: 0.024 } }
  };
  const base = measurementCacheKey({
    appearance: baseAppearance,
    parsed,
    rendererId: "journalinator:auto",
    measureKey: "auto:v1",
    availableWidth: 300,
    registryRevision: 1,
    fontRevision: 2,
    imageRevision: 3
  });

  assert.equal(base, measurementCacheKey({
    appearance: JSON.parse(JSON.stringify(baseAppearance)),
    parsed: parseDocument(documentBody),
    rendererId: "journalinator:auto",
    measureKey: "auto:v1",
    availableWidth: 300,
    registryRevision: 1,
    fontRevision: 2,
    imageRevision: 3
  }));

  const variants = {
    renderer: {
      rendererId: "ext:custom"
    },
    material: {
      appearance: { ...baseAppearance, material: { ink: "#222222", font: "serif" } }
    },
    effects: {
      appearance: { ...baseAppearance, effects: { edge: { shape: "clipped", amount: 0.024 } } }
    },
    registry: {
      registryRevision: 2
    },
    font: {
      fontRevision: 3
    },
    image: {
      imageRevision: 4
    },
    measureKey: {
      measureKey: "custom:v2"
    },
    width: {
      availableWidth: 220
    },
    body: {
      parsed: parseDocument("# Journal entry\n\nA different paragraph.")
    }
  };
  for (const [name, override] of Object.entries(variants)) {
    assert.notEqual(
      measurementCacheKey({
        appearance: baseAppearance,
        parsed,
        rendererId: "journalinator:auto",
        measureKey: "auto:v1",
        availableWidth: 300,
        registryRevision: 1,
        fontRevision: 2,
        imageRevision: 3,
        ...override
      }),
      base,
      `${name} must invalidate the measurement cache key`
    );
  }
});

test("measurement cache keeps 128 entries and evicts the least recently used", () => {
  const cache = createMeasurementCache();
  for (let index = 0; index <= 128; index += 1) cache.set(`k${index}`, index);
  assert.equal(cache.size, 128);
  assert.equal(cache.get("k0"), null, "the oldest entry was evicted");

  assert.equal(cache.get("k1"), 1);
  cache.set("k129", 129);
  assert.equal(cache.size, 128);
  assert.equal(cache.get("k2"), null, "reading k1 made k2 the least recently used");
  assert.equal(cache.get("k1"), 1);
  assert.equal(cache.get("k129"), 129);
});

test("dispose clears the detached note fragment and is idempotent", () => {
  const result = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: documentBody,
    document: document(),
    sanitizer: identity
  });
  assert.ok(result.fragment.childNodes.length > 0);
  result.dispose();
  assert.equal(result.fragment.childNodes.length, 0);
  assert.doesNotThrow(() => result.dispose());
});

test("renderer sizing follows declared custom and built-in Document/Profile floors", () => {
  const registry = registryWith({
    "ext:wide": {
      callbacks: { apiVersion: 1, supports: () => true, detect: () => true, render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "wide" }) },
      definition: { apiVersion: 1, defaults: { sizing: { widths: [250, 500], minHeight: 300, padding: 12 } } }
    }
  });
  const custom = renderNote({
    appearance: { rendererId: "journalinator:auto", autoRenderers: ["ext:wide"] },
    body: plainBody, document: document(), sanitizer: identity, registry
  });
  assert.equal(custom.effectiveRendererId, "ext:wide");
  assert.deepEqual(custom.measurement.policy, { widths: [250, 500], minHeight: 300, padding: 12 });

  const documentResult = renderNote({
    appearance: { rendererId: "journalinator:auto" },
    body: "# Title\n\nBody", document: document(), sanitizer: identity
  });
  assert.deepEqual(documentResult.measurement.policy, { widths: [300, 380], minHeight: 190, padding: 20 });
});

test("measurement uses the effective layout, clamps narrow viewports and bounds long bodies", () => {
  const parsed = {
    body: Array.from({ length: 900 }, (_, index) => `line ${index}`).join("\n"),
    effectiveLayout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: false } },
    title: { present: true, text: "Title" },
    blocks: []
  };
  let textCalls = 0;
  const measure = payload => {
    if (payload.kind === "text") {
      textCalls += 1;
      return 120;
    }
    return 150;
  };
  const narrow = measureNote({
    appearance: { rendererId: "journalinator:auto", effectiveLayout: "profile" },
    parsed, html: "", rendererId: "journalinator:auto",
    measure, availableWidth: 150
  });
  assert.ok(narrow.width <= 150, `width ${narrow.width} must fit the available viewport`);
  assert.ok(narrow.width >= 80);
  assert.deepEqual(narrow.policy,
    { widths: [300, 380], minHeight: 190, padding: 20 },
    "profile effectiveLayout selects the profile policy, not effectLayout");
  assert.ok(textCalls <= 400, `long-body text measurement is bounded (got ${textCalls})`);
  const tiny = measureNote({
    appearance: { rendererId: "journalinator:auto" }, parsed, measure, availableWidth: 70
  });
  assert.ok(tiny.width <= 70, "a viewport below the old floor is still clamped");
  const justBelow = measureNote({
    appearance: { rendererId: "journalinator:plain" }, parsed, measure, availableWidth: 219
  });
  assert.equal(justBelow.width, 219, "the fallback uses the available outer width, not padding-reduced width");

  const base = measurementCacheKey({
    appearance: { rendererId: "journalinator:plain" }, parsed, rendererId: "journalinator:plain"
  });
  const withTemplate = measurementCacheKey({
    appearance: { rendererId: "journalinator:plain" },
    parsed: { ...parsed, template: { id: "blank", slots: {} } },
    rendererId: "journalinator:plain"
  });
  const withTitle = measurementCacheKey({
    appearance: { rendererId: "journalinator:plain" },
    parsed: { ...parsed, title: { present: false, text: "" } },
    rendererId: "journalinator:plain"
  });
  assert.notEqual(base, withTemplate, "template metadata is part of the measurement key");
  assert.notEqual(base, withTitle, "title structure is part of the measurement key");
});

test("Auto discovers registered detectors in stable priority order, then Document and Blank; explicit Profile stays readable", async () => {
  const { createRegistry } = await import("../scripts/appearance/registry.mjs");
  const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
  const registry = createRegistry();
  for (const definition of builtinDefinitions()) registry.register(definition, { builtin: true });
  const render = (body, extra = {}) => renderNote({ body, appearance: { rendererId: "journalinator:auto", ...extra },
    registry, document: document(), sanitizer: identity });
  assert.equal(render("No matching pattern").effectiveRendererId, "journalinator:plain");
  assert.equal(render(documentBody).effectiveRendererId, "journalinator:document");
  assert.equal(render(profileBody).effectiveRendererId, "journalinator:document",
    "ordinary title+image notes no longer auto-promote to Profile");
  const legacyProfile = render(profileBody, { rendererId: "journalinator:profile" });
  assert.equal(legacyProfile.effectiveRendererId, "journalinator:profile",
    "explicit legacy Profile selection remains readable");
  assert.match(legacyProfile.html, /jn-profile-caption/);
  for (const id of ["ext:z", "ext:a"]) registry.register({
    schemaVersion: 1, id, provider: "ext", kind: "note-renderer", label: id, labelKey: null, preview: null,
    defaults: { sizing: { widths: [240, 320], minHeight: 130, padding: 20 } },
    renderer: { apiVersion: 1, supports: () => true, detect: parsed => parsed.body.includes("match-me"),
      render: () => ({ html: "<p>Matched</p>", measureKey: id }) }
  });
  assert.equal(render("match-me").effectiveRendererId, "ext:a", "ID order wins when several registered patterns match");
  assert.equal(render("match-me", { autoRenderers: ["ext:z"] }).effectiveRendererId, "ext:z",
    "an explicitly configured priority takes precedence");
  assert.equal(render("still no pattern").effectiveRendererId, "journalinator:plain");
});
