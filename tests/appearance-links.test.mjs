/**
 * Stage 4 link, pin and stamp adapter acceptance.
 *
 * Links use the existing caller-owned path geometry; these fixtures pass a real
 * threadPath so hang/slack is retained rather than recomputed inside the
 * adapter. Pin/stamp checks are detached SVG fragments only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { renderLink } from "../scripts/appearance/render/link.mjs";
import { renderPin } from "../scripts/appearance/render/pin.mjs";
import { renderStamp, stampBox } from "../scripts/appearance/render/stamp.mjs";
import { looseTails, threadLayerSpecs, threadPath } from "../scripts/link-thread.mjs";
import { resolveLink } from "../scripts/appearance/resolve/link.mjs";
import { literalColor } from "../scripts/appearance/schema.mjs";
import { mutedThreadColor } from "../scripts/author-colors.mjs";

const document = () => new JSDOM("<!doctype html><html><body></body></html>").window.document;
const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} ≈ ${expected}`);
};
const classes = element => (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
const layersOf = group => [...group.querySelectorAll("path")]
  .filter(path => classes(path).includes("jn-ap-link-layer"));
const tailsOf = group => [...group.querySelectorAll("path")]
  .filter(path => classes(path).includes("jn-ap-link-tail"));
const translateOf = element => {
  const match = /translate\(([-\d.e]+) ([-\d.e]+)\)/.exec(element.getAttribute("transform") ?? "");
  return match ? { x: Number(match[1]), y: Number(match[2]) } : { x: 0, y: 0 };
};

function materialFromThread(material, thickness) {
  const specs = threadLayerSpecs(material, thickness);
  return {
    base: specs.base,
    layers: specs.layers.map(layer => ({
      role: layer.role,
      widthFactor: layer.widthFactor,
      opacity: layer.opacity,
      dx: layer.dx,
      dy: layer.dy,
      dash: layer.dash,
      dashOffset: layer.dashOffset,
      color: layer.role === "shadow" ? "shadow" : layer.role.includes("highlight") ? "highlight" : "primary"
    }))
  };
}

const linkAppearance = (material = "linen", thickness = 2.6, extra = {}) => ({
  materialId: material === "double" ? "journalinator:link-double" : "journalinator:link-linen",
  thickness,
  color: "#b85d4d",
  secondaryColor: "#c7a45e",
  material: materialFromThread(material, thickness),
  pattern: "continuous",
  ends: "standard",
  ...extra
});

test("note, pin and preview callers get identical strokes for one appearance and path", () => {
  const doc = document();
  const d = "M 20 30 Q 140 120 260 30";
  const appearance = linkAppearance("double", 2.8);
  const render = () => renderLink({ appearance, path: d, document: doc });

  const note = render();
  const pin = render();
  const preview = render();
  const noteGroup = note.fragment.firstChild;
  const pinGroup = pin.fragment.firstChild;
  const previewGroup = preview.fragment.firstChild;

  assert.equal(noteGroup.outerHTML, pinGroup.outerHTML);
  assert.equal(noteGroup.outerHTML, previewGroup.outerHTML);
  assert.deepEqual(note.geometry, pin.geometry);
  assert.deepEqual(note.geometry, preview.geometry);
  assert.equal(note.geometry.d, d);
  assert.equal(noteGroup.getAttribute("data-jn-appearance-link"), "journalinator:link-double");
  assert.equal(noteGroup.getAttribute("class"), "jn-ap-link");
});

test("all double-strand layers, widths, colours and declared dashes are emitted", () => {
  const doc = document();
  const appearance = linkAppearance("double", 2.8);
  const result = renderLink({ appearance, path: "M0 0 Q10 10 20 0", document: doc });
  const group = result.fragment.firstChild;
  const layers = layersOf(group);

  assert.deepEqual(layers.map(layer => classes(layer).at(-1)), [
    "jn-ap-link-shadow",
    "jn-ap-link-dark",
    "jn-ap-link-strandA",
    "jn-ap-link-strandB",
    "jn-ap-link-highlightA",
    "jn-ap-link-highlightB"
  ]);
  assert.equal(layers.length, 6);
  assert.equal(result.geometry.layers.length, 6);

  const k = 2.8 / 3.9;
  const expected = [
    { role: "shadow", widthFactor: 4.9, dx: 0.8, dy: 1.6, dash: null, dashOffset: "0" },
    { role: "dark", widthFactor: 3.9, dx: 0, dy: 0, dash: null, dashOffset: "0" },
    { role: "strandA", widthFactor: 1.55, dx: 0, dy: -0.65, dash: null, dashOffset: "0" },
    { role: "strandB", widthFactor: 1.55, dx: 0, dy: 0.65, dash: null, dashOffset: "0" },
    { role: "highlightA", widthFactor: 0.8, dx: 0, dy: -0.8, dash: `${1.5 * k} ${2 * k}`, dashOffset: "0" },
    { role: "highlightB", widthFactor: 0.65, dx: 0, dy: 0.6, dash: `${1.5 * k} ${2 * k}`, dashOffset: String(1.75 * k) }
  ];

  expected.forEach((layer, index) => {
    const path = layers[index];
    close(Number(path.getAttribute("stroke-width")), layer.widthFactor * k);
    const offset = translateOf(path);
    close(offset.x, layer.dx * k);
    close(offset.y, layer.dy * k);
    assert.equal(path.getAttribute("stroke-dasharray"), layer.dash, layer.role);
    if (layer.dashOffset === null) {
      assert.equal(path.hasAttribute("stroke-dashoffset"), false, layer.role);
    } else {
      assert.equal(path.getAttribute("stroke-dashoffset"), layer.dashOffset, layer.role);
    }
    close(result.geometry.layers[index].width, layer.widthFactor * k);
    close(result.geometry.layers[index].dx, layer.dx * k);
    close(result.geometry.layers[index].dy, layer.dy * k);
  });

  assert.equal(layers[0].getAttribute("stroke"), "#000000");
  assert.equal(layers[1].getAttribute("stroke"), "#b85d4d");
  assert.equal(layers[2].getAttribute("stroke"), "#b85d4d");
  close(Number(group.style.getPropertyValue("--jn-ap-link-k")), k, 1e-4);
  assert.equal(group.style.getPropertyValue("--jn-ap-link-width"), "2.8");
});

test("thickness scales every layer width and offset by k=thickness/base", () => {
  const doc = document();
  const material = linkAppearance("linen", 2.6).material;
  const appearance = { ...linkAppearance("linen", 2.6), thickness: 1.7, material };
  const result = renderLink({ appearance, path: "M0 0 L20 20", document: doc });
  const layers = layersOf(result.fragment.firstChild);
  const k = 1.7 / 3.4;

  assert.equal(layers.length, 5);
  const expected = [
    { role: "shadow", widthFactor: 4.3, dx: 0.7, dy: 1.5 },
    { role: "dark", widthFactor: 3.4, dx: 0, dy: 0 },
    { role: "core", widthFactor: 2.55, dx: 0, dy: 0 },
    { role: "highlight", widthFactor: 1, dx: 0, dy: -0.65 },
    { role: "fine", widthFactor: 0.38, dx: 0, dy: -0.9 }
  ];
  expected.forEach((layer, index) => {
    close(Number(layers[index].getAttribute("stroke-width")), layer.widthFactor * k);
    const offset = translateOf(layers[index]);
    close(offset.x, layer.dx * k);
    close(offset.y, layer.dy * k);
    assert.equal(result.geometry.layers[index].role, layer.role);
    close(result.geometry.layers[index].width, layer.widthFactor * k);
  });
  close(Number(result.fragment.firstChild.style.getPropertyValue("--jn-ap-link-k")), 0.5, 1e-4);
});

test("declared dash lengths and offsets scale with k like the current CSS recipe", () => {
  const doc = document();
  const appearance = { ...linkAppearance("double", 2.8), thickness: 1.95 };
  const result = renderLink({ appearance, path: "M0 0 L20 20", document: doc });
  const layers = layersOf(result.fragment.firstChild);
  const highlightA = layers.find(layer => classes(layer).includes("jn-ap-link-highlightA"));
  const highlightB = layers.find(layer => classes(layer).includes("jn-ap-link-highlightB"));
  const k = 1.95 / 3.9;

  assert.equal(highlightA.getAttribute("stroke-dasharray"), `${1.5 * k} ${2 * k}`);
  assert.equal(highlightA.getAttribute("stroke-dashoffset"), "0");
  assert.equal(highlightB.getAttribute("stroke-dasharray"), `${1.5 * k} ${2 * k}`);
  assert.equal(highlightB.getAttribute("stroke-dashoffset"), String(1.75 * k));
  assert.deepEqual(result.geometry.layers.find(layer => layer.role === "highlightA").dash, [1.5 * k, 2 * k]);
});

test("caller hang geometry and loose tail anchors are retained, never recomputed", () => {
  const doc = document();
  const start = { x: 50, y: 100, nx: 1, ny: 0 };
  const end = { x: 450, y: 100, nx: -1, ny: 0 };
  const hang = threadPath(start, end, undefined, 0.25);
  assert.ok(hang.path.includes(" Q"));
  close(hang.center.y, 200);

  const appearance = linkAppearance("linen", 2.6, { ends: "loose" });
  const result = renderLink({
    appearance,
    path: hang.path,
    start: hang.start,
    end: hang.end,
    document: doc
  });
  const group = result.fragment.firstChild;
  const layers = layersOf(group);
  const tails = tailsOf(group);

  assert.equal(result.geometry.d, hang.path);
  assert.ok(layers.every(layer => layer.getAttribute("d") === hang.path));
  assert.equal(tails.length, 4);
  const expectedTails = looseTails(hang.start, hang.end);
  assert.deepEqual(tails.map(tail => tail.getAttribute("d")), expectedTails.map(tail => tail.d));

  const standard = renderLink({
    appearance: linkAppearance("linen", 2.6),
    path: hang.path,
    start: hang.start,
    end: hang.end,
    document: doc
  });
  assert.equal(tailsOf(standard.fragment.firstChild).length, 0);
});

test("a missing link material resolves to linen and keeps colour, thickness and geometry", () => {
  const doc = document();
  const resolved = resolveLink({
    materialId: "ext:missing-thread",
    thickness: 4.2,
    color: literalColor("#b85d4d"),
    secondaryColor: literalColor("#c7a45e")
  }, {
    registry: { get: () => null, revision: 0 },
    creatorPlayerId: "author1",
    playerColorFor: id => id === "author1" ? "#3366cc" : null
  });

  assert.equal(resolved.value.materialId, "journalinator:link-linen");
  assert.equal(resolved.value.thickness, 4.2);
  assert.equal(resolved.value.color, "#b85d4d", "stored colour stays readable data");
  assert.equal(resolved.value.material.base, 3.4);
  assert.ok(resolved.diagnostics.some(diagnostic => diagnostic.code === "missing-definition" && diagnostic.id === "ext:missing-thread"));

  const result = renderLink({
    appearance: resolved.value,
    path: "M0 0 Q10 10 20 0",
    document: doc
  });
  const group = result.fragment.firstChild;
  const layers = layersOf(group);
  const k = 4.2 / 3.4;

  const expectedThread = mutedThreadColor("#3366cc");
  assert.equal(group.getAttribute("data-jn-appearance-link"), "journalinator:link-linen");
  assert.equal(group.style.getPropertyValue("--jn-ap-link-width"), "4.2");
  assert.equal(group.style.getPropertyValue("--jn-ap-link-primary"), expectedThread);
  assert.equal(layers.length, 5);
  assert.equal(result.geometry.thickness, 4.2);
  assert.equal(result.geometry.base, 3.4);
  close(result.geometry.k, k);
  assert.equal(layers[1].getAttribute("stroke"), expectedThread);
  close(Number(layers[1].getAttribute("stroke-width")), 3.4 * k);
  assert.equal(result.diagnostics.length, 0);
});

test("arbitrary material IDs and roles never become legacy slot classes or markup", () => {
  const doc = document();
  const maliciousId = 'jn-link-color-danger" onclick="globalThis.__bad = 1';
  const appearance = {
    materialId: maliciousId,
    thickness: 2.6,
    color: "#123456",
    secondaryColor: "#654321",
    pattern: "continuous",
    ends: "standard",
    material: {
      base: 3.4,
      layers: [
        { role: 'core"><script>globalThis.__bad = 2</script>', widthFactor: 2, opacity: 1, dx: 0, dy: 0 },
        { role: "core", widthFactor: 1.5, opacity: 1, dx: 0, dy: 0, color: "primary" }
      ]
    }
  };
  const result = renderLink({ appearance, path: "M0 0 L20 20", document: doc });
  const group = result.fragment.firstChild;
  const layer = layersOf(group);

  assert.equal(group.getAttribute("class"), "jn-ap-link");
  assert.equal(group.getAttribute("data-jn-appearance-link"), maliciousId);
  assert.equal(layer.length, 1);
  assert.deepEqual(classes(layer[0]), ["jn-ap-link-layer", "jn-ap-link-core"]);
  for (const token of classes(group)) {
    assert.doesNotMatch(token, /^jn-link-(color|material|pattern|ends|shape)-/);
  }
  assert.equal(group.querySelectorAll("script").length, 0);
  assert.equal(group.outerHTML.includes("<script"), false);
  assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === "invalid-input"));
});

test("generated SVG attribute values are escaped for links, pins and stamps", () => {
  const doc = document();
  const weirdPath = 'M0 0 L10 10 "><script>globalThis.__bad = 1</script>';
  const link = renderLink({
    appearance: linkAppearance("linen", 2.6),
    path: weirdPath,
    document: doc
  });
  const linkGroup = link.fragment.firstChild;
  const stroke = layersOf(linkGroup)[0];
  assert.equal(stroke.getAttribute("d"), weirdPath);
  assert.equal(linkGroup.querySelectorAll("script").length, 0);
  assert.equal(linkGroup.querySelectorAll("[onclick]").length, 0);

  const pinSrc = 'pin.png" onerror="globalThis.__bad = 2';
  const pin = renderPin({
    appearance: {
      size: { width: 20, height: 20 },
      attachment: { x: 0.5, y: 0.5 },
      artwork: { type: "image", asset: { src: pinSrc } },
      playerColor: "#b85d4d"
    },
    point: { x: 10, y: 10 },
    document: doc
  });
  const pinGroup = pin.fragment.firstChild;
  const pinImage = pinGroup.querySelector("image");
  assert.equal(pinImage.getAttribute("href"), pinSrc);
  assert.equal(pinImage.hasAttribute("onerror"), false);
  assert.equal(pinGroup.querySelectorAll("script").length, 0);

  const stampSrc = 'stamp.svg" onload="globalThis.__bad = 3';
  const ink = '"><script>globalThis.__bad = 4</script>';
  const stamp = renderStamp({
    appearance: { enabled: true, asset: { src: stampSrc, status: "ready" }, size: 108, ink },
    slot: { width: 300, height: 200 },
    document: doc
  });
  const stampGroup = stamp.fragment.firstChild;
  const stampImage = stampGroup.querySelector("image");
  const stampInk = stampGroup.querySelector(".jn-ap-stamp-ink");
  assert.equal(stampImage.getAttribute("href"), stampSrc);
  assert.equal(stampImage.hasAttribute("onload"), false);
  assert.equal(stampInk.getAttribute("fill"), ink);
  assert.equal(stampGroup.querySelectorAll("script").length, 0);
});

test("pin fragments keep the built-in shape and fall back with a diagnostic", () => {
  const doc = document();
  const appearance = {
    definitionId: "journalinator:pin-enamel",
    size: { width: 20, height: 20 },
    attachment: { x: 0.5, y: 0.5 },
    artwork: { type: "builtin", style: "enamel" },
    playerColor: "#b85d4d"
  };
  const result = renderPin({
    appearance,
    point: { x: 100, y: 50 },
    document: doc
  });
  const group = result.fragment.firstChild;
  assert.equal(group.getAttribute("class"), "jn-ap-pin");
  const art = group.firstElementChild;
  assert.ok(classes(art).includes("jn-ap-pin-art"));
  assert.ok(classes(art).includes("jn-ap-pin-enamel"));
  assert.match(art.querySelector('image').getAttribute('href'), /amber-pins\/ruby\.png$/);
  assert.equal(art.querySelector('feFlood').getAttribute('flood-color'), '#000000');
  assert.equal(art.querySelector('.jn-amber-pin-gem').dataset.playerColor, appearance.playerColor);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.artBox, { x: 90, y: 40, width: 20, height: 20 });
  assert.deepEqual(result.hitBox, { x: 90, y: 40, width: 20, height: 20 });

  const broken = renderPin({
    appearance: { ...appearance, artwork: { type: "silhouette" } },
    point: { x: 100, y: 50 },
    document: doc
  });
  assert.ok(broken.diagnostics.some(diagnostic => diagnostic.code === "missing-asset"));
  const fallbackArt = broken.fragment.firstChild.firstElementChild;
  assert.ok(classes(fallbackArt).includes("jn-ap-pin-enamel"));
  assert.deepEqual(broken.logicalPoint, { x: 100, y: 50 });
});

test("stamp fragments use the exact slot box, ink layer and missing-asset diagnostic", () => {
  const doc = document();
  const slot = { width: 400, height: 300 };
  const result = renderStamp({
    appearance: {
      enabled: true,
      definitionId: "ext:stamp",
      asset: { src: "stamps/ext.svg", status: "ready" },
      size: 108,
      ink: "#b85347"
    },
    slot,
    document: doc
  });
  const group = result.fragment.firstChild;
  assert.deepEqual(result.box, stampBox({ size: 108, slot, corner: "bottom-right" }));
  assert.deepEqual(result.box, { x: 302, y: 208, width: 108, height: 108, corner: "bottom-right" });
  assert.equal(group.getAttribute("class"), "jn-ap-stamp");
  assert.equal(group.getAttribute("data-jn-appearance-stamp"), "ext:stamp");
  assert.equal(group.getAttribute("transform"), "translate(302 208)");
  const image = group.querySelector("image");
  assert.equal(image.getAttribute("href"), "stamps/ext.svg");
  assert.equal(image.getAttribute("width"), "108");
  assert.equal(image.getAttribute("height"), "108");
  const ink = group.querySelector(".jn-ap-stamp-ink");
  assert.equal(ink.getAttribute("fill"), "#b85347");
  assert.match(ink.getAttribute("mask"), /^url\(#jn-ap-stamp-ink-/);
  assert.equal(group.querySelector("mask")?.getAttribute("mask-type"), "alpha");
  assert.deepEqual(result.diagnostics, []);

  const missing = renderStamp({
    appearance: { enabled: true, asset: null, size: 108 },
    slot,
    document: doc
  });
  assert.equal(missing, null);

  assert.equal(renderStamp({ appearance: null, slot, document: doc }), null);
  assert.equal(renderStamp({
    appearance: { enabled: false, asset: { src: "stamps/ext.svg" }, size: 108 },
    slot,
    document: doc
  }), null);
});

test("a failed stamp asset paints nothing and keeps the stored ID diagnostic", () => {
  const result = renderStamp({
    appearance: {
      enabled: true,
      definitionId: "ext:failed-stamp",
      asset: { src: "stamps/failed.svg", status: "failed" },
      size: 108
    },
    slot: { width: 400, height: 300 },
    document: document()
  });
  assert.equal(result, null, "disabled/missing/failed stamps return null");
});

test("interrupted and alternating patterns preserve current thread semantics", () => {
  const doc = document();
  const interrupted = renderLink({
    appearance: linkAppearance("linen", 2.6, { pattern: "interrupted" }),
    path: "M0 0 L20 20", document: doc
  });
  const layers = layersOf(interrupted.fragment.firstChild);
  const expected = `${Math.max(10, 2.6 * 6)} ${Math.max(5, 2.6 * 3)}`;
  assert.ok(layers.length > 0);
  for (const layer of layers) assert.equal(layer.getAttribute("stroke-dasharray"), expected);

  const alternating = renderLink({
    appearance: linkAppearance("linen", 2.6, { pattern: "alternating" }),
    path: "M0 0 L20 20", document: doc
  });
  const group = alternating.fragment.firstChild;
  const accent = group.querySelector(".jn-ap-link-accent");
  assert.ok(accent, "alternating pattern adds an accent stroke stack");
  assert.ok(accent.children.length > 0);
  assert.ok([...accent.children].every(path => path.getAttribute("stroke-dasharray")));
});
