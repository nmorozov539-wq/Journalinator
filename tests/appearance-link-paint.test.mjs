/**
 * Stage 3 canonical link paint.
 *
 * Note links, pin links and the draw preview all paint through the same
 * `appearance.renderers.renderLink` adapter when the host supplies resolver
 * callbacks and the facade. The legacy thread renderer must remain byte-for-byte
 * authoritative when they are absent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const user = makeUser("PaintGM0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderLink } = await import("../scripts/appearance/render/link.mjs");
const { resolveLink } = await import("../scripts/appearance/resolve/link.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const definitions = builtinDefinitions();
const registry = {
  revision: 0,
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const facade = {
  renderers: { renderLink: input => renderLink(input) },
  definitions: {
    list({ kind } = {}) {
      return definitions
        .filter(definition => !kind || definition.kind === kind)
        .map(definition => ({ ...definition }));
    },
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    }
  },
  presets: { list: () => [], register: async () => ({}) }
};

const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });
const event = (target, type, x = 0, y = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));

const literal = value => ({ type: "literal", value });
const linkSettings = (overrides = {}) => ({
  version: 1,
  values: {
    link: {
      materialId: "journalinator:link-linen",
      thickness: 2.6,
      hang: 0.09,
      color: literal("#b85d4d"),
      secondaryColor: literal("#c7a45e"),
      pattern: "continuous",
      ends: "standard",
      ...overrides
    }
  }
});
const resolveAppearance = (link, boardPin = false) => {
  const raw = link?.appearance?.values?.link;
  if (!raw) return null;
  return resolveLink(raw, { registry }).value;
};

const makeNote = (id, body, extra = {}) => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body, layout: "plain", skin: SKIN, authorId: user.id, links: [], ...extra }
});
const card = (x, y, anchors = { main: { kind: "main", x: 0.5, y: 0 } }) => ({
  x, y, rotation: 0, anchors
});
const layoutFor = (notes, extra = {}) => ({
  cards: Object.fromEntries(notes.map((note, index) => [note._id, card(10 + index * 340, 20)])),
  labels: {}, pins: {}, pinLinks: {}, ...extra
});
const noteLink = (targetId, settings, extra = {}) => ({
  id: "l1", targetId, color: "", secondaryColor: "", material: "linen",
  thickness: settings.thickness ?? 2.6, slack: settings.hang ?? 0.09,
  pattern: "continuous", ends: "standard",
  appearance: linkSettings(settings), ...extra
});
const pinLink = (source, target, settings = {}) => ({
  source: `n:${source}:main`, target: `n:${target}:main`,
  color: "", secondaryColor: "", material: "linen", thickness: 2.6, slack: 0.09,
  pattern: "continuous", ends: "standard", appearance: linkSettings(settings)
});

function makeCanvas({ canonical = true, extra = {}, pen = null } = {}) {
  const resolvedPen = pen ?? linkSettings().values.link;
  const callbacks = {
    onSelectNote() {},
    onBoardPinAction() {},
    ...(canonical ? {
      resolveLinkAppearance: ({ link, boardPin }) => resolveAppearance(link, boardPin),
      resolvePenAppearance: () => resolveAppearance({ appearance: { values: { link: resolvedPen } } }),
      getLinkPen: () => ({
        current: {
          material: resolvedPen.materialId.endsWith("double") ? "double" : "linen",
          thickness: resolvedPen.thickness, slack: resolvedPen.hang,
          pattern: resolvedPen.pattern, ends: resolvedPen.ends, color: "", secondaryColor: ""
        }
      })
    } : {}),
    ...extra
  };
  const canvas = new JournalCanvas(callbacks);
  if (canonical) canvas.setAppearance(facade, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  return canvas;
}

const noteGroup = canvas => canvas.root.querySelector('.jn-links g[data-id="l1"]');
const pinGroup = canvas => canvas.pinLinksSvg.querySelector('g[data-pin-link="p1"]');
const canonicalGroup = host => host?.querySelector(":scope > .jn-link-strokes > .jn-ap-link")
  ?? host?.querySelector(".jn-ap-link");

function shapeOf(group) {
  return [...group.querySelectorAll("path")].map(path => ({
    classes: path.getAttribute("class"),
    d: path.getAttribute("d"),
    stroke: path.getAttribute("stroke"),
    width: path.getAttribute("stroke-width"),
    opacity: path.getAttribute("stroke-opacity"),
    dash: path.getAttribute("stroke-dasharray"),
    dashOffset: path.getAttribute("stroke-dashoffset"),
    transform: path.getAttribute("transform")
  })).map(({ d, ...rest }) => rest);
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

test("note links, pin links and the draw preview all use renderLink when canonical callbacks exist", () => {
  const a = makeNote("PaintNoteA", "# A");
  const b = makeNote("PaintNoteB", "# B");
  a.system.links = [noteLink(b._id, {})];
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const canonical = makeCanvas();
  canonical.update(notes, layout);
  assert.ok(noteGroup(canonical).querySelector(".jn-ap-link"), "note link uses the canonical renderer");
  assert.equal(noteGroup(canonical).querySelectorAll(".jn-thread-layer").length, 0);
  assert.ok(pinGroup(canonical).querySelector(".jn-ap-link"), "pin link uses the same renderer");
  assert.equal(pinGroup(canonical).querySelectorAll(".jn-thread-layer").length, 0);

  const sourcePin = canonical.root.querySelector(`[data-pin-ref="n:${a._id}:main"]`);
  assert.ok(sourcePin, "source pin is rendered");
  event(sourcePin, "pointerdown", 200, 100);
  assert.ok(canonical.root.querySelector(".jn-link-preview .jn-ap-link"),
    "the live draw preview uses the canonical renderer");
  event(canonical.root, "pointerup", 200, 100);
  cleanup(canonical);

  const legacy = makeCanvas({ canonical: false });
  legacy.update(notes, layout);
  assert.ok(!noteGroup(legacy).querySelector(".jn-ap-link"));
  assert.ok(noteGroup(legacy).querySelector(".jn-thread-layer"));
  assert.ok(!pinGroup(legacy).querySelector(".jn-ap-link"));
  assert.ok(pinGroup(legacy).querySelector(".jn-thread-layer"));
  const legacyPin = legacy.root.querySelector(`[data-pin-ref="n:${a._id}:main"]`);
  event(legacyPin, "pointerdown", 200, 100);
  assert.ok(legacy.root.querySelector(".jn-link-preview .jn-thread-layer"));
  assert.ok(!legacy.root.querySelector(".jn-link-preview .jn-ap-link"));
  event(legacy.root, "pointerup", 200, 100);
  cleanup(legacy);
});

test("one appearance produces identical stroke layers for note links, pin links and preview", () => {
  const a = makeNote("ShapeNoteA", "# A");
  const b = makeNote("ShapeNoteB", "# B");
  const settings = { materialId: "journalinator:link-double", thickness: 2.8, pattern: "alternating" };
  a.system.links = [noteLink(b._id, settings)];
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id, settings) } });
  const canvas = makeCanvas({ pen: linkSettings(settings).values.link });
  canvas.update(notes, layout);

  const noteShape = shapeOf(canonicalGroup(noteGroup(canvas)));
  const pinShape = shapeOf(canonicalGroup(pinGroup(canvas)));
  assert.ok(noteShape.length > 0);
  assert.deepEqual(pinShape, noteShape, "pin links paint the same layer stack");

  const sourcePin = canvas.root.querySelector(`[data-pin-ref="n:${a._id}:main"]`);
  event(sourcePin, "pointerdown", 200, 100);
  const previewShape = shapeOf(canvas.root.querySelector(".jn-link-preview .jn-ap-link"));
  assert.deepEqual(previewShape, noteShape, "the preview paints the same layer stack");
  event(canvas.root, "pointerup", 200, 100);
  cleanup(canvas);
});

test("patterns, loose ends, material fallback and thickness stay canonical", () => {
  const a = makeNote("PatternNoteA", "# A");
  const b = makeNote("PatternNoteB", "# B");
  const notes = [a, b];
  const layout = layoutFor(notes);
  const canvas = makeCanvas();
  const update = settings => {
    a.system.links = [noteLink(b._id, settings)];
    canvas.update(notes, layout);
    return canonicalGroup(noteGroup(canvas));
  };

  let group = update({ pattern: "interrupted", thickness: 2.6 });
  let layers = [...group.querySelectorAll(".jn-ap-link-layer")];
  assert.ok(layers.length > 0);
  for (const layer of layers) {
    assert.equal(layer.getAttribute("stroke-dasharray"),
      `${Math.max(10, 2.6 * 6)} ${Math.max(5, 2.6 * 3)}`);
  }

  group = update({ pattern: "alternating", thickness: 2.6 });
  const accent = group.querySelector(".jn-ap-link-accent");
  assert.ok(accent);
  assert.ok([...accent.querySelectorAll("path")].every(path => path.getAttribute("stroke-dasharray")));

  group = update({ ends: "loose", thickness: 2.6 });
  assert.equal(group.querySelectorAll(".jn-ap-link-tail").length, 4);

  const thin = update({ thickness: 1.7 });
  const thinWidth = Number(thin.querySelector(".jn-ap-link-core").getAttribute("stroke-width"));
  const thick = update({ thickness: 5 });
  const thickWidth = Number(thick.querySelector(".jn-ap-link-core").getAttribute("stroke-width"));
  assert.ok(thickWidth > thinWidth, "thickness scales the canonical layer widths");
  assert.equal(Number(thick.style.getPropertyValue("--jn-ap-link-k")),
    Math.round((5 / 3.4) * 10000) / 10000);

  group = update({
    materialId: "ext:missing-thread", thickness: 4.2,
    color: literal("#123456"), secondaryColor: literal("#654321")
  });
  assert.equal(group.getAttribute("data-jn-appearance-link"), "journalinator:link-linen",
    "missing materials fall back inside the renderer");
  assert.equal(group.style.getPropertyValue("--jn-ap-link-width"), "4.2");
  assert.equal(group.style.getPropertyValue("--jn-ap-link-primary"), "#123456");
  assert.equal(group.querySelector(".jn-ap-link-core").getAttribute("stroke"), "#123456");
  cleanup(canvas);
});

test("hit paths, pins, classes and routes are unchanged by the canonical renderer", () => {
  const a = makeNote("HostNoteA", "# A");
  const b = makeNote("HostNoteB", "# B");
  const c = makeNote("HostNoteC", "# C");
  const routed = {
    id: "l1", targetId: b._id, color: "", secondaryColor: "", material: "linen",
    thickness: 2.6, slack: 0.09, pattern: "continuous", ends: "standard",
    pins: [{ x: 260, y: 180 }],
    routeAnchors: [{ noteId: c._id, anchorId: "main" }],
    appearance: linkSettings({})
  };
  a.system.links = [routed];
  const notes = [a, b, c];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });

  const canonical = makeCanvas();
  canonical.update(notes, layout);
  const legacy = makeCanvas({ canonical: false });
  legacy.update(notes, layout);

  const canonicalHost = noteGroup(canonical);
  const legacyHost = noteGroup(legacy);
  const canonicalHit = canonical.linkHits.querySelector('[data-id="l1"]');
  const legacyHit = legacy.linkHits.querySelector('[data-id="l1"]');
  assert.equal(canonicalHit.getAttribute("d"), legacyHit.getAttribute("d"), "hit geometry is identical");

  const endpoints = host => [...host.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")]
    .map(pin => [pin.getAttribute("cx"), pin.getAttribute("cy"), pin.getAttribute("class")]);
  assert.deepEqual(endpoints(canonicalHost), endpoints(legacyHost));

  const markers = host => [...host.querySelectorAll("[data-pin-index]")]
    .map(pin => [pin.getAttribute("cx"), pin.getAttribute("cy")]);
  assert.deepEqual(markers(canonicalHost), markers(legacyHost), "board-pin markers are unchanged");

  for (const canvas of [canonical, legacy]) {
    const mask = canvas.svg.querySelector("mask");
    assert.ok(mask, "shared fade mask is present for canonical and legacy strokes");
    assert.equal(mask.id, canvas.threadMaskId);
    const group = canvas.linkGroupEls.get("l1");
    const strokes = group.querySelector(".jn-link-strokes");
    assert.equal(strokes.getAttribute("mask"), null, "inactive threads stay unmasked");
    canvas.cardEls.get(a._id).dispatchEvent(new Event("focusin", { bubbles: true }));
    assert.equal(strokes.getAttribute("mask"), `url(#${mask.id})`,
      "focused crossing threads use the shared fade mask");
    assert.equal(canvas.pinLinkEls.get("p1").group.querySelector(".jn-link-strokes").getAttribute("mask"),
      `url(#${mask.id})`, "crossing pin links use the same shared fade mask");
    canvas.cardEls.get(a._id).dispatchEvent(new Event("focusout", { bubbles: true }));
    assert.equal(strokes.getAttribute("mask"), null);
    assert.equal(canvas.linkHits.querySelector("[mask]"), null, "hit targets are never masked");
  }

  assert.equal(canonicalHost.getAttribute("data-id"), "l1");
  assert.equal(pinGroup(canonical).getAttribute("data-pin-link"), "p1");

  // Selection and dim are class-only host state; canonical strokes do not consume them.
  event(canonicalHit, "pointerdown", 200, 100);
  event(canonicalHit, "pointerup", 200, 100);
  assert.ok(canonicalHost.classList.contains("jn-link-selected"));
  canonical.setDimMatch(() => false);
  const dimmedHost = noteGroup(canonical);
  assert.ok(dimmedHost.classList.contains("jn-link-dimmed"));
  assert.equal(dimmedHost.querySelector(".jn-ap-link").classList.contains("jn-link-selected"), false);

  cleanup(canonical);
  cleanup(legacy);
});

test("a pure geometry drag updates canonical strokes and tails without rebuilding", () => {
  const a = makeNote("FastNoteA", "# A");
  const b = makeNote("FastNoteB", "# B");
  a.system.links = [noteLink(b._id, { ends: "loose" })];
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const canvas = makeCanvas();
  canvas.update(notes, layout);

  const host = noteGroup(canvas);
  const canonical = canonicalGroup(host);
  const down = [...canonical.querySelectorAll(".jn-ap-link-layer")].map(path => path.getAttribute("d"));
  const tails = [...canonical.querySelectorAll(".jn-ap-link-tail")].map(path => path.getAttribute("d"));
  const hit = canvas.linkHits.querySelector('[data-id="l1"]').getAttribute("d");
  const endpoint = host.querySelector(".jn-thread-pin").getAttribute("cx");

  const moved = structuredClone(layout);
  moved.cards[b._id].x += 140;
  // Move the live card box without re-rendering it; this is the geometry-only path a drag uses.
  const targetCard = canvas.cardEls.get(b._id);
  targetCard.style.left = `${(Number.parseFloat(targetCard.style.left) || moved.cards[b._id].x) + 140}px`;
  canvas.setDimMatch(() => true);

  assert.equal(noteGroup(canvas), host, "the host group is reused");
  assert.equal(canonicalGroup(noteGroup(canvas)), canonical, "the renderer group is reused");
  const next = [...canonical.querySelectorAll(".jn-ap-link-layer")].map(path => path.getAttribute("d"));
  assert.notDeepEqual(next, down, "every canonical stroke path receives the new d");
  assert.notDeepEqual([...canonical.querySelectorAll(".jn-ap-link-tail")].map(path => path.getAttribute("d")),
    tails, "canonical loose tails are re-aimed");
  assert.notEqual(canvas.linkHits.querySelector('[data-id="l1"]').getAttribute("d"), hit);
  assert.notEqual(noteGroup(canvas).querySelector(".jn-thread-pin").getAttribute("cx"), endpoint);
  assert.equal(canonical.querySelector('.jn-amber-rope').dataset.path,next[0],
    'Amber paint follows the live note-link path during geometry-only drags');
  cleanup(canvas);
});

test('Amber texture follows pin-link movement and the live drawing preview',()=>{
  const a=makeNote('AmberNoteA','# A'),b=makeNote('AmberNoteB','# B');
  const canvas=makeCanvas();
  const layout=layoutFor([a,b],{pinLinks:{p1:pinLink(a._id,b._id)}});
  canvas.update([a,b],layout);
  try {
    const ref=`n:${a._id}:main`;
    const rope=pinGroup(canvas).querySelector('.jn-amber-rope');
    const initial=rope.dataset.path;
    canvas.pinOverride={ref,point:{x:400,y:260}};
    canvas.pins.updatePinLinkGeometry(ref);
    assert.notEqual(rope.dataset.path,initial);
    assert.equal(rope.dataset.path,pinGroup(canvas).querySelector('.jn-ap-link-layer').getAttribute('d'));
    canvas.pinOverride=null;
    const pin=canvas.root.querySelector(`[data-pin-ref="${ref}"]`);
    event(pin,'pointerdown',200,100);
    const preview=canvas.root.querySelector('.jn-link-preview');
    event(canvas.root,'pointermove',550,420);
    assert.equal(preview.querySelector('.jn-amber-rope').dataset.path,
      preview.querySelector('.jn-ap-link-layer').getAttribute('d'));
    event(canvas.root,'pointercancel',550,420);
  } finally {cleanup(canvas);}
});

test('compact zoom keeps the latest deferred Amber paths and flushes links, pin links and previews on exit',async()=>{
  const a=makeNote('CompactNoteA','# A'),b=makeNote('CompactNoteB','# B'),c=makeNote('CompactNoteC','# C');
  a.system.links=[{id:'l1',targetId:b._id,color:'',secondaryColor:'',material:'linen',thickness:2.6,
    slack:.09,pattern:'continuous',ends:'standard',pins:[{x:260,y:180}],
    routeAnchors:[{noteId:c._id,anchorId:'main'}],appearance:linkSettings({})}];
  const notes=[a,b,c];
  const layout=layoutFor(notes,{pinLinks:{p1:pinLink(a._id,b._id)}});
  const canvas=makeCanvas();
  canvas.update(notes,layout);
  const ropePath=group=>group.querySelector('.jn-amber-rope').dataset.path;
  const layerPath=group=>group.querySelector('.jn-ap-link-layer').getAttribute('d');
  try {
    canvas.setView({x:0,y:0,k:.738});
    assert.equal(canvas.root.classList.contains('jn-compact-zoom'),false);
    canvas.setView({x:0,y:0,k:.165});
    assert.equal(canvas.root.classList.contains('jn-compact-zoom'),true);
    const card=canvas.cardEls.get(c._id);
    const initial=ropePath(noteGroup(canvas));
    const beforeLeft=card.style.left;
    event(card,'pointerdown',0,0);
    for(const x of [60,90,130]) {
      event(canvas.root,'pointermove',x,0);
      await new Promise(resolve=>dom.window.requestAnimationFrame(resolve));
    }
    assert.notEqual(card.style.left,beforeLeft,'the dragged route note moved');
    event(canvas.root,'pointerup',130,0);
    await Promise.resolve();
    assert.equal(ropePath(noteGroup(canvas)),initial,
      'compact zoom defers heavy Amber texture updates while the hit geometry moves');
    const hit=canvas.linkHits.querySelector('[data-id="l1"]').getAttribute('d');
    assert.notEqual(layerPath(noteGroup(canvas)),initial,'the authoritative path moved while compact');
    assert.notEqual(ropePath(noteGroup(canvas)),hit,'the deferred paint is genuinely stale while compact');
    const sourcePin=canvas.root.querySelector(`[data-pin-ref="n:${a._id}:main"]`);
    event(sourcePin,'pointerdown',200,100);
    event(canvas.root,'pointermove',420,310);
    const preview=canvas.root.querySelector('.jn-link-preview');
    assert.ok(preview.querySelector('.jn-amber-rope'));
    canvas.setView({x:0,y:0,k:.738});
    assert.equal(canvas.root.classList.contains('jn-compact-zoom'),false);
    assert.equal(layerPath(noteGroup(canvas)),hit);
    assert.equal(ropePath(noteGroup(canvas)),hit,
      'ordinary routed link texture catches up immediately on compact exit');
    assert.equal(layerPath(pinGroup(canvas)),
      canvas.pinLinkHits.querySelector('[data-id="p1"]').getAttribute('d'));
    assert.equal(ropePath(pinGroup(canvas)),layerPath(pinGroup(canvas)),
      'pin link texture catches up immediately on compact exit');
    assert.equal(preview.querySelector('.jn-amber-rope').dataset.path,
      preview.querySelector('.jn-ap-link-layer').getAttribute('d'),
      'an active drawing preview flushes its latest deferred path on compact exit');
    event(canvas.root,'pointercancel',420,310);
  } finally {cleanup(canvas);}
});
