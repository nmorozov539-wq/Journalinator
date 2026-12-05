/**
 * Regression coverage for detached paint/mask/material defects.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

import { renderNote } from "../scripts/appearance/render/note.mjs";
import { renderPin } from "../scripts/appearance/render/pin.mjs";
import { renderStamp } from "../scripts/appearance/render/stamp.mjs";
import { resolveInterface } from "../scripts/appearance/resolve/interface.mjs";
import { contrastRatio } from "../scripts/appearance/color.mjs";
import { createRegistry } from "../scripts/appearance/registry.mjs";
import { installGeneratedBuiltins } from "../scripts/appearance/builtins.mjs";
import { parseDocument } from "../scripts/document/parse.mjs";

const identity = value => String(value ?? "");
const document = () => new JSDOM("<!doctype html><html><body></body></html>").window.document;
const literal = value => ({ type: "literal", value });

function noteAppearance(overrides = {}) {
  return {
    rendererId: "journalinator:plain",
    renderer: { definitionId: "journalinator:plain", sizing: { widths: [220, 300, 380], minHeight: 120, padding: 20 } },
    autoRenderers: [],
    material: {
      definitionId: "journalinator:paper-amber",
      color: "#ead9b4",
      ink: "#3c2b19",
      font: "default",
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1, asset: null },
      image: { enabled: false, asset: null, strength: 1 }
    },
    effects: {
      edge: { definitionId: "journalinator:edge-rectangle", shape: "rectangle", amount: 0 },
      tilt: { enabled: false, seed: 0, amplitude: 0 },
      shadow: {
        definitionId: "journalinator:shadow-paper",
        layers: [{ x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 }]
      }
    },
    ...overrides
  };
}

test("detached notes render material and effect differences around an unchanged body", () => {
  const doc = document();
  const first = renderNote({
    appearance: noteAppearance(), body: "Hello", document: doc, sanitizer: identity,
    measure: () => 180
  });
  const second = renderNote({
    appearance: noteAppearance({
      material: {
        definitionId: "journalinator:paper-parchment",
        color: "#112233",
        ink: "#f0ead0",
        font: "serif",
        texture: { enabled: true, definitionId: "journalinator:texture-grain", scale: 1, strength: 0.4, asset: { src: "grain.svg", status: "ready", width: 256, height: 256 }, tintable: true, tileSize: { width: 256, height: 256 } },
        image: { enabled: false, asset: null, strength: 1 }
      },
      effects: {
        edge: { definitionId: "journalinator:edge-torn", shape: "torn", amount: 0.08 },
        tilt: { enabled: true, seed: 777, amplitude: 6 },
        shadow: {
          definitionId: "journalinator:shadow-paper",
          layers: [{ x: 12, y: 18, blur: 20, spread: 2, color: "#000000", opacity: 0.5 }]
        }
      }
    }),
    body: "Hello", document: doc, sanitizer: identity,
    measure: () => 180
  });

  assert.match(first.fragment.textContent, /Hello/);
  assert.match(second.fragment.textContent, /Hello/);
  assert.equal(
    first.fragment.querySelector('[data-jn-appearance-body]').innerHTML,
    second.fragment.querySelector('[data-jn-appearance-body]').innerHTML,
    "the sanitized body markup is unchanged by material/effect settings"
  );
  assert.notEqual(first.fragment.firstChild.outerHTML, second.fragment.firstChild.outerHTML,
    "paper colour, ink, font, edge, tilt and shadow must be observable in detached output");

  const paper = second.fragment.querySelector('[data-jn-appearance-paper]');
  assert.ok(paper);
  assert.match(paper.getAttribute("style"), /background-color:\s*(#112233|rgb\(17, 34, 51\))/i);
  assert.match(paper.getAttribute("style"), /clip-path:\s*polygon/i);
  assert.match(paper.getAttribute("style"), /transform:\s*rotate/i);
  assert.match(paper.getAttribute("style"), /box-shadow/i);
  const textureLayer = second.fragment.querySelector('[data-jn-appearance-texture]');
  assert.ok(textureLayer);
  assert.match(textureLayer.style.backgroundImage, /grain\.svg/);
  const body = second.fragment.querySelector('[data-jn-appearance-body]');
  assert.equal(body.textContent.trim(), "Hello");
  assert.equal(body.parentElement, paper, "the body subtree stays inside the host paper");
});

test("layered and silhouette pins paint player colour through a mask, with instance-safe ids", () => {
  const doc = document();
  const layered = color => renderPin({
    appearance: {
      definitionId: "ext:layered-pin",
      playerColor: color,
      size: { width: 40, height: 40 },
      attachment: { x: 0.5, y: 0.5 },
      artwork: {
        type: "layered",
        layers: [{ src: "base.svg", status: "ready" }],
        playerMask: { src: "mask.svg", status: "ready" }
      }
    },
    point: { x: 100, y: 100 },
    zoom: 1,
    document: doc
  });
  const red = layered("#ff0000");
  const blue = layered("#0000ff");
  assert.notEqual(red.fragment.firstChild.outerHTML, blue.fragment.firstChild.outerHTML,
    "player colour changes layered pin paint");
  const redRect = red.fragment.querySelector("rect");
  assert.equal(redRect.getAttribute("fill"), "#ff0000");
  assert.match(redRect.getAttribute("mask"), /^url\(#/);
  const redMask = red.fragment.querySelector("mask");
  const blueMask = blue.fragment.querySelector("mask");
  assert.notEqual(redMask.getAttribute("id"), blueMask.getAttribute("id"),
    "mask ids are collision-safe across colours");
  const redAgain = layered("#ff0000");
  assert.notEqual(redMask.getAttribute("id"),
    redAgain.fragment.querySelector("mask").getAttribute("id"),
    "identical pin inputs rendered twice still receive distinct instance ids");
  assert.equal(redMask.getAttribute("mask-type"), "alpha");

  const silhouette = renderPin({
    appearance: {
      definitionId: "ext:silhouette-pin",
      playerColor: "#00ff00",
      size: { width: 30, height: 30 },
      attachment: { x: 0.5, y: 0.5 },
      artwork: { type: "silhouette", asset: { src: "silhouette.png", status: "ready" } }
    },
    point: { x: 10, y: 10 }, zoom: 1, document: doc
  });
  const silhouetteRect = silhouette.fragment.querySelector("rect");
  assert.equal(silhouetteRect.getAttribute("fill"), "#00ff00");
  assert.equal(silhouette.fragment.querySelector("clipPath"), null,
    "silhouette alpha is painted through a mask, not a rectangular clipPath");
});

test("stamps paint only ink through the asset alpha, rotate the impression and isolate masks", () => {
  const doc = document();
  const stamp = (size, legacyLabelId = "legacy") => renderStamp({
    appearance: {
      enabled: true,
      definitionId: "journalinator:stamp-compass",
      ink: "#b85347",
      size,
      legacyLabelId,
      asset: { src: "stamps/compass.webp", status: "ready" }
    },
    slot: { width: 400, height: 300 },
    document: doc
  });

  const small = stamp(108);
  const large = stamp(200);
  assert.ok(small && large);
  const smallGroup = small.fragment.firstChild;
  const largeGroup = large.fragment.firstChild;
  assert.equal([...smallGroup.children].filter(node => node.tagName.toLowerCase() === "image").length, 0,
    "the source image is not painted beneath the ink");
  const smallInk = smallGroup.querySelector(".jn-ap-stamp-ink");
  assert.equal(smallInk.getAttribute("fill"), "#b85347");
  assert.match(smallInk.getAttribute("mask"), /^url\(#/);
  const smallMask = smallGroup.querySelector("mask").getAttribute("id");
  const largeMask = largeGroup.querySelector("mask").getAttribute("id");
  assert.notEqual(smallMask, largeMask, "same asset at different sizes cannot share a mask id");
  const repeated = stamp(108).fragment.firstChild.querySelector("mask").getAttribute("id");
  assert.notEqual(smallMask, repeated, "identical stamp instances cannot share a mask id");
  const impression = smallGroup.querySelector("[data-jn-stamp-impression]");
  assert.ok(impression, "the complete ink impression is the rotated element");
  assert.match(impression.getAttribute("transform"), /rotate\(-?\d/);
  const plain = stamp(108);
  const plainImpression = plain.fragment.firstChild.querySelector("[data-jn-stamp-impression]");
  assert.ok(plainImpression);
  assert.match(plainImpression.getAttribute("transform"), /rotate\(-?\d/);
});

test("muted text gets per-surface variants and honest diagnostics", () => {
  const requested = {
    base: literal("#000000"),
    panel: literal("#ffffff"),
    raised: literal("#ffffff"),
    control: literal("#000000"),
    text: literal("#000000"),
    mutedText: literal("#ffffff"),
    border: literal("#000000"),
    accent: literal("#3366cc")
  };
  const result = resolveInterface({ mode: "dark", roles: requested }, { registry: null }, {});
  const tokens = result.value.tokens;
  assert.ok(tokens.surfaceMuted, "resolved muted variants are emitted");
  for (const surface of ["base", "panel", "raised", "control"]) {
    assert.ok(contrastRatio(tokens.surfaceMuted[surface], tokens[surface]) >= 4.5, surface);
  }
  assert.ok(contrastRatio(tokens.mutedText, tokens.base) >= 4.5);
  const misleading = result.diagnostics.filter(entry =>
    entry.path === "/roles/mutedText" && /reach 4\.5/.test(entry.message ?? ""));
  assert.equal(misleading.length, 0,
    "a failed shared foreground must not be reported as successfully corrected");
});

test("built-in registry stays importable for renderer fixtures", () => {
  const registry = createRegistry();
  installGeneratedBuiltins(registry);
  assert.ok(registry.list({ kind: "note-material" }).length >= 3);
});

test("long notes without measurement stay readable instead of clipped to a guessed height", () => {
  const doc = document();
  const body = Array.from({ length: 4500 }, (_, index) => `word${index}`).join(" ");
  const result = renderNote({
    appearance: noteAppearance(),
    body,
    document: doc,
    sanitizer: identity
  });
  const paper = result.fragment.querySelector('[data-jn-appearance-paper]');
  assert.equal(result.measurement.measured, false);
  assert.equal(paper.style.height, "", "an unmeasured note must not lock a guessed height");
  assert.equal(paper.style.clipPath ?? "", "");
  assert.ok(paper.style.minHeight, "the minimum readable floor remains");
  assert.ok(result.fragment.textContent.includes("word4499"));
  assert.ok(result.fragment.textContent.split(/\s+/).length >= 4500);

  const delayed = renderNote({
    appearance: noteAppearance(),
    body: `${body}\n\n![pending](pending.webp)`,
    document: doc,
    sanitizer: identity,
    measure: () => null
  });
  const delayedPaper = delayed.fragment.querySelector('[data-jn-appearance-paper]');
  assert.equal(delayed.measurement.measured, false);
  assert.equal(delayedPaper.style.height, "");
  assert.equal(delayedPaper.style.clipPath ?? "", "",
    "delayed dimensions keep the readable unclipped fallback without polling");
});

test("texture and decorative image strengths control independent paint layers", () => {
  const doc = document();
  const material = (textureStrength, imageStrength) => ({
    definitionId: "journalinator:paper-amber",
    color: "#ead9b4",
    ink: "#3c2b19",
    font: "default",
    texture: {
      enabled: true,
      definitionId: "journalinator:texture-grain",
      scale: 1,
      strength: textureStrength,
      asset: { src: "grain.svg", status: "ready", width: 256, height: 256 },
      tintable: true,
      tileSize: { width: 256, height: 256 }
    },
    image: {
      enabled: true,
      strength: imageStrength,
      asset: { src: "decor.webp", status: "ready", width: 320, height: 180 }
    }
  });

  const zero = renderNote({
    appearance: noteAppearance({ material: material(0, 0) }),
    body: "Hello", document: doc, sanitizer: identity
  }).fragment;
  assert.equal(zero.querySelector("[data-jn-appearance-texture]"), null,
    "zero-strength texture contributes no paint layer");
  assert.equal(zero.querySelector("[data-jn-appearance-image]"), null,
    "zero-strength decorative image contributes no paint layer");
  assert.equal(zero.querySelector("[data-jn-appearance-body]").style.opacity, "",
    "body text is not dimmed by material layers");
  assert.equal(zero.querySelector("[data-jn-appearance-paper]").style.opacity, "",
    "the paper itself is not dimmed");
  assert.equal(zero.querySelector("[data-jn-appearance-paper]").style.backgroundImage, "",
    "material images live on their own layers, not on the paper");

  const half = renderNote({
    appearance: noteAppearance({ material: material(0.35, 0.6) }),
    body: "Hello", document: doc, sanitizer: identity
  }).fragment;
  const texture = half.querySelector("[data-jn-appearance-texture]");
  const image = half.querySelector("[data-jn-appearance-image]");
  assert.ok(texture && image);
  assert.equal(texture.style.opacity, "0.35");
  assert.equal(image.style.opacity, "0.6");
  assert.match(texture.style.backgroundImage, /grain\.svg/);
  assert.match(image.style.backgroundImage, /decor\.webp/);
  assert.equal(half.querySelector("[data-jn-appearance-body]").style.opacity, "");

  const full = renderNote({
    appearance: noteAppearance({ material: material(1, 1) }),
    body: "Hello", document: doc, sanitizer: identity
  }).fragment;
  assert.equal(full.querySelector("[data-jn-appearance-texture]").style.opacity, "1");
  assert.equal(full.querySelector("[data-jn-appearance-image]").style.opacity, "1");
});

test("painted padding follows the registered renderer sizing policy", () => {
  const doc = document();
  const registry = createRegistry();
  installGeneratedBuiltins(registry);
  registry.register({
    schemaVersion: 1,
    id: "ext:padded",
    provider: "ext",
    kind: "note-renderer",
    label: "Padded",
    labelKey: null,
    preview: null,
    defaults: { sizing: { widths: [260, 420], minHeight: 140, padding: 60 } },
    renderer: {
      apiVersion: 1,
      supports: () => true,
      detect: () => true,
      render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "padded" })
    }
  });
  const result = renderNote({
    appearance: {
      ...noteAppearance(),
      rendererId: "journalinator:auto",
      autoRenderers: ["ext:padded"]
    },
    body: "Padded body",
    document: doc,
    sanitizer: identity,
    registry
  });
  assert.equal(result.measurement.policy.padding, 60);
  const paper = result.fragment.querySelector('[data-jn-appearance-paper]');
  assert.equal(paper.style.padding, "60px");
});

test("renderNote reuses only a parse that matches body, selected layout and template", () => {
  const doc = document();
  const previousShowdown = globalThis.showdown;
  globalThis.showdown = showdown;
  try {
    const body = "# Title\n\nBody";
    const parsed = parseDocument(body, { selectedLayout: "plain", template: null });
    const supplied = {
      ...parsed,
      blocks: parsed.blocks.map(block => block.type === "title"
        ? { ...block, text: "SUPPLIED TITLE" } : block)
    };
    const reused = renderNote({
      appearance: noteAppearance(), body, parsed: supplied, document: doc, sanitizer: identity,
      measure: () => 180
    });
    assert.match(reused.html, /SUPPLIED TITLE/,
      "the validated caller parse is used rather than parsed a second time");

    const stale = renderNote({
      appearance: noteAppearance(), body, parsed: { ...supplied, body: "different" },
      document: doc, sanitizer: identity, measure: () => 180
    });
    assert.match(stale.html, /Title/);
    assert.doesNotMatch(stale.html, /SUPPLIED TITLE/,
      "a stale body parse is discarded and reparsed");

    const templateStale = renderNote({
      appearance: noteAppearance(), body,
      parsed: { ...supplied, template: { id: "profile", slots: { title: true } } },
      document: doc, sanitizer: identity, measure: () => 180
    });
    assert.doesNotMatch(templateStale.html, /SUPPLIED TITLE/);
  } finally {
    globalThis.showdown = previousShowdown;
  }
});
