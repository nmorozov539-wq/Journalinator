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
const { mutedThreadColor } = await import("../scripts/author-colors.mjs");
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
  // Isolated resolution has no author, so stored custom colors are ignored and neutral is drawn.
  const neutralThread = mutedThreadColor("#8d8d97");
  assert.equal(group.style.getPropertyValue("--jn-ap-link-primary"), neutralThread);
  assert.equal(group.querySelector(".jn-ap-link-core").getAttribute("stroke"), neutralThread);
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

test("live card drag suspends only the moved card's hover/focus fade and restores it synchronously", () => {
  const a = makeNote("FadeMoveNoteA001", "# A");
  const b = makeNote("FadeMoveNoteB001", "# B");
  const c = makeNote("FadeMoveNoteC001", "# C");
  const l1 = { ...noteLink(b._id, {}), id: "l1" };
  const l2 = { ...noteLink(c._id, {}), id: "l2" };
  a.system.links = [l1];
  b.system.links = [l2];
  const notes = [a, b, c];
  const layout = layoutFor(notes);
  const canvas = makeCanvas({ extra: { onLayoutMotion: () => true } });
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  const frames = new Map();
  let nextFrame = 0;
  const flushFrames = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(16);
  };
  try {
    canvas.update(notes, layout);
    canvas.hasCentered = true;
    canvas.setView({ x: 0, y: 0, k: 1 });
    view.requestAnimationFrame = callback => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    };
    view.cancelAnimationFrame = id => { frames.delete(id); };
    const cardA = canvas.cardEls.get(a._id);
    const cardB = canvas.cardEls.get(b._id);
    const shape = id => canvas.svg.querySelector(`.jn-thread-mask-shape[data-note-id="${id}"]`);
    const active = id => shape(id).classList.contains("jn-thread-mask-active");
    const group = id => canvas.root.querySelector(`.jn-links g[data-id="${id}"]`);
    const strokes = id => group(id).querySelector(".jn-link-strokes");
    const masked = id => strokes(id).getAttribute("mask") === `url(#${canvas.threadMaskId})`;
    const rope = id => group(id).querySelector(".jn-amber-rope");
    const path = id => group(id).querySelector(".jn-ap-link-layer, .jn-thread-layer").getAttribute("d");

    assert.ok(shape(a._id) && shape(b._id) && shape(c._id));
    canvas.hoverNoteId = b._id;
    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    assert.equal(canvas.focusedNoteId, a._id);
    canvas.links.syncMaskState();
    const path2Before = path("l2");
    assert.equal(active(a._id), true, "the stationary focused card is faded");
    assert.equal(active(b._id), true, "the dragged hovered card starts faded");
    assert.equal(active(c._id), false);
    assert.equal(masked("l1"), true);
    assert.equal(masked("l2"), true);
    const originLeft = Number.parseFloat(cardB.style.left);
    const originTop = Number.parseFloat(cardB.style.top);

    event(cardB, "pointerdown", 30, 30);
    // Native Chrome focuses the pressed card; the synthetic pointerdown's root.focus event
    // otherwise clears it. Keep the stationary focus target active for the drag.
    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    event(canvas.root, "pointermove", 100, 30);
    assert.equal(canvas.hoverNoteId, b._id, "drag does not change hover state");
    assert.equal(canvas.focusedNoteId, a._id, "drag does not change focus state");
    assert.equal(active(b._id), false, "the moved hovered card's fade is suspended");
    assert.equal(active(a._id), true, "the stationary focused card keeps its fade");
    assert.equal(masked("l2"), false, "a thread crossing only the moved card loses the mask");
    assert.equal(masked("l1"), true, "a thread still crossing the stationary focused card stays masked");
    assert.equal(group("l2").style.display, "", "live strokes remain visible");

    flushFrames();
    assert.notEqual(path("l2"), path2Before, "the visible thread still follows the moved card");
    assert.equal(masked("l2"), false);
    assert.equal(active(a._id), true);
    const path2DuringDrag = path("l2");
    const startDuringDrag = { ...canvas.threads.get("l2").start };
    assert.equal(rope("l2").style.display, "none", "live drag Amber suppression remains intact");

    event(canvas.root, "pointerup", 160, 60);
    assert.equal(frames.size, 0, "the drop cancels the queued drag frame");
    assert.equal(canvas.hoverNoteId, b._id);
    assert.equal(canvas.focusedNoteId, a._id);
    assert.equal(active(b._id), true, "drop restores the moved card's fade synchronously");
    assert.equal(masked("l2"), true, "drop restores the crossing thread mask synchronously");
    assert.equal(rope("l2").style.display, "", "drop restores full-quality Amber");
    assert.equal(cardB.style.left, `${originLeft + 130}px`);
    assert.equal(cardB.style.top, `${originTop + 30}px`);
    assert.notEqual(path("l2"), path2DuringDrag,
      "the final pointerup coordinates reach the thread before the drop flush");
    const thread = canvas.threads.get("l2");
    assert.ok(Math.abs((thread.start.x - startDuringDrag.x) - 60) < 1e-6,
      "the flushed thread endpoint matches the final pointerup position");
    assert.ok(Math.abs((thread.start.y - startDuringDrag.y) - 30) < 1e-6);
    assert.equal(canvas.linkHits.querySelector('[data-id="l2"]').getAttribute("d"), path("l2"));

    // Cancel restores the same mask and Amber state synchronously without another frame.
    event(cardB, "pointerdown", 30, 30);
    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    event(canvas.root, "pointermove", 120, 30);
    flushFrames();
    assert.equal(active(b._id), false);
    assert.equal(masked("l2"), false);
    assert.equal(rope("l2").style.display, "none");
    event(canvas.root, "pointercancel", 120, 30);
    assert.equal(active(b._id), true, "cancel restores the moved card fade synchronously");
    assert.equal(masked("l2"), true, "cancel restores the crossing thread mask");
    assert.equal(rope("l2").style.display, "", "cancel leaves no stale deferred Amber");
    assert.equal(canvas.focusedNoteId, a._id);
    assert.equal(canvas.hoverNoteId, b._id);
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("group, read-only and click drags suspend only actively moved un-locked card fades", () => {
  const a = makeNote("FadeGroupNoteA001", "# A");
  const b = makeNote("FadeGroupNoteB001", "# B");
  const c = makeNote("FadeGroupNoteC001", "# C");
  const d = makeNote("FadeGroupNoteD001", "# D");
  const l1 = { ...noteLink(b._id, {}), id: "l1" };
  const l3 = { ...noteLink(d._id, {}), id: "l3" };
  a.system.links = [l1];
  c.system.links = [l3];
  const notes = [a, b, c, d];
  const layout = layoutFor(notes);
  const canvas = makeCanvas({ extra: { onLayoutMotion: () => true } });
  try {
    canvas.update(notes, layout);
    canvas.hasCentered = true;
    canvas.setView({ x: 0, y: 0, k: 1 });
    const active = id => canvas.svg
      .querySelector(`.jn-thread-mask-shape[data-note-id="${id}"]`)
      .classList.contains("jn-thread-mask-active");
    const masked = id => canvas.root.querySelector(`.jn-links g[data-id="${id}"] .jn-link-strokes`)
      .getAttribute("mask") === `url(#${canvas.threadMaskId})`;
    const cardA = canvas.cardEls.get(a._id);
    const cardC = canvas.cardEls.get(c._id);
    canvas.selectedNoteIds = new Set([a._id, b._id]);
    canvas.selectedNoteId = a._id;
    cardC.classList.add("jn-being-edited");
    canvas.hoverNoteId = b._id;
    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    canvas.links.syncMaskState();
    assert.equal(active(a._id), true);
    assert.equal(active(b._id), true);
    assert.equal(active(c._id), true, "the stationary locked/editing card is faded");
    assert.equal(masked("l3"), true);

    event(cardA, "pointerdown", 30, 30);
    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    event(canvas.root, "pointermove", 110, 30);
    assert.equal(active(a._id), false, "first moved group card fade is suspended");
    assert.equal(active(b._id), false, "second moved group card fade is suspended");
    assert.equal(active(c._id), true, "stationary editing/locked card keeps its fade");
    assert.equal(masked("l1"), false, "a thread between only moved cards is unmasked");
    assert.equal(masked("l3"), true, "the stationary editing thread stays masked");
    assert.equal(canvas.focusedNoteId, a._id);
    assert.equal(canvas.hoverNoteId, b._id);
    event(canvas.root, "pointerup", 120, 40);
    assert.equal(active(a._id), true, "group drop restores every moved card fade");
    assert.equal(active(b._id), true);
    assert.equal(masked("l1"), true);
    assert.equal(canvas.focusedNoteId, a._id);
    assert.equal(canvas.hoverNoteId, b._id);

    // Read-only and plain clicks never install the temporary suspension.
    canvas.readOnly = true;
    canvas.hoverNoteId = null;
    canvas.focusedNoteId = a._id;
    canvas.links.syncMaskState();
    assert.equal(active(a._id), true);
    assert.equal(masked("l1"), true);
    event(cardA, "pointerdown", 30, 30);
    canvas.focusedNoteId = a._id;
    canvas.links.syncMaskState();
    event(canvas.root, "pointermove", 120, 30);
    assert.equal(active(a._id), true, "read-only drag keeps the focused card fade");
    assert.equal(masked("l1"), true);
    event(canvas.root, "pointerup", 120, 30);
    assert.equal(active(a._id), true);
    canvas.readOnly = false;

    canvas.focusedNoteId = a._id;
    canvas.links.syncMaskState();
    event(cardA, "pointerdown", 30, 30);
    canvas.focusedNoteId = a._id;
    canvas.links.syncMaskState();
    assert.equal(active(a._id), true, "pointerdown alone does not suspend the fade");
    event(canvas.root, "pointerup", 31, 30);
    assert.equal(active(a._id), true, "a normal click never suspends the fade");
    assert.equal(masked("l1"), true);
    assert.equal(canvas.focusedNoteId, a._id);
  } finally {
    canvas.readOnly = false;
    cleanup(canvas);
  }
});

test("a sub-threshold card move awaiting a frame stays a click while later drags keep the full offset", () => {
  const a = makeNote("ClickCardNoteA001", "# A");
  const b = makeNote("ClickCardNoteB001", "# B");
  a.system.links = [noteLink(b._id, {})];
  const notes = [a, b];
  const layout = layoutFor(notes);
  let writes = 0;
  const onWrite = () => { writes += 1; return true; };
  const canvas = makeCanvas({
    extra: { onLayoutMotion: onWrite, onMoveCard: onWrite, onMoveCards: onWrite }
  });
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  const frames = new Map();
  let nextFrame = 0;
  const flushFrames = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(16);
  };
  try {
    canvas.update(notes, layout);
    canvas.hasCentered = true;
    canvas.setView({ x: 0, y: 0, k: 1 });
    view.requestAnimationFrame = callback => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    };
    view.cancelAnimationFrame = id => { frames.delete(id); };
    const card = canvas.cardEls.get(b._id);
    const group = noteGroup(canvas);
    const layer = group.querySelector(".jn-ap-link-layer");
    const rope = group.querySelector(".jn-amber-rope");
    const strokes = group.querySelector(".jn-link-strokes");
    const shape = canvas.svg.querySelector(`.jn-thread-mask-shape[data-note-id="${b._id}"]`);
    assert.ok(layer && rope && strokes && shape);
    const active = () => shape.classList.contains("jn-thread-mask-active");
    const masked = () => strokes.getAttribute("mask") === `url(#${canvas.threadMaskId})`;
    const left = card.style.left;
    const top = card.style.top;
    const pathD = layer.getAttribute("d");
    const ropePath = rope.dataset.path;
    assert.equal(rope.style.display, "");
    assert.equal(ropePath, pathD);

    event(card, "pointerdown", 100, 100);
    canvas.focusedNoteId = b._id;
    canvas.links.syncMaskState();
    assert.equal(active(), true, "the focused pressed card starts faded");
    assert.equal(masked(), true);
    event(canvas.root, "pointermove", 102, 100);
    assert.equal(frames.size, 0, "a sub-threshold move queues no live geometry frame");
    assert.equal(card.style.left, left, "a sub-threshold press does not move the card");
    assert.equal(card.style.top, top);
    assert.equal(active(), true, "a sub-threshold press does not suspend the fade");
    assert.equal(masked(), true);
    assert.equal(rope.style.display, "", "a sub-threshold press does not suppress Amber");
    assert.equal(rope.dataset.path, ropePath);
    flushFrames();
    assert.equal(card.style.left, left);
    assert.equal(layer.getAttribute("d"), pathD);
    assert.equal(rope.style.display, "");

    event(canvas.root, "pointerup", 102, 100);
    assert.equal(frames.size, 0);
    assert.equal(writes, 0, "a sub-threshold release is a click and writes nothing");
    assert.equal(card.style.left, left);
    assert.equal(card.style.top, top);
    assert.equal(active(), true);
    assert.equal(masked(), true);
    assert.equal(rope.style.display, "");
    assert.equal(rope.dataset.path, pathD);
    assert.equal(layer.getAttribute("d"), pathD);
    assert.equal(canvas.selectedNoteId, b._id, "the press still behaves as a normal click");

    // Once the drag threshold is crossed, the total pointer offset stays exact even when
    // the pointer returns close to its press point before the next frame.
    const originX = Number.parseFloat(left);
    event(card, "pointerdown", 100, 100);
    event(canvas.root, "pointermove", 140, 100);
    assert.equal(card.style.left, `${originX + 40}px`);
    assert.equal(frames.size, 1, "crossing the threshold queues one live frame");
    event(canvas.root, "pointermove", 103, 100);
    assert.equal(card.style.left, `${originX + 3}px`,
      "the full offset from the press point is kept after crossing the threshold");
    flushFrames();
    assert.equal(rope.style.display, "none", "the live drag suppresses Amber after the frame");
    event(canvas.root, "pointerup", 103, 100);
    assert.equal(card.style.left, `${originX + 3}px`);
    assert.equal(rope.style.display, "", "release restores Amber");
    assert.equal(writes, 1, "only the actual drag writes");
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("a live card drag hides pin-link Amber and the drop restores it even on the cached path", () => {
  const a = makeNote("PinAmberNoteA01", "# A");
  const b = makeNote("PinAmberNoteB01", "# B");
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const canvas = makeCanvas({ extra: { onLayoutMotion: () => true } });
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  const frames = [];
  try {
    canvas.update(notes, layout);
    const group = pinGroup(canvas);
    const layer = group.querySelector(".jn-ap-link-layer");
    const rope = group.querySelector(".jn-amber-rope");
    const hit = canvas.pinLinkHits.querySelector('[data-id="p1"]');
    assert.ok(layer && rope && hit);
    const originalPath = rope.dataset.path;
    const originalHit = hit.getAttribute("d");
    view.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    view.cancelAnimationFrame = () => {};
    const card = canvas.cardEls.get(b._id);
    event(card, "pointerdown", 30, 30);
    event(canvas.root, "pointermove", 170, 30);
    while (frames.length) frames.shift()(16);
    assert.notEqual(layer.getAttribute("d"), originalPath, "the pin link follows the dragged card");
    assert.notEqual(hit.getAttribute("d"), originalHit);
    assert.equal(rope.style.display, "none", "the filtered pin-link Amber is hidden during live drag");
    assert.equal(rope.dataset.path, originalPath, "its deferred path stays at the last painted value");
    event(canvas.root, "pointermove", 30, 30);
    while (frames.length) frames.shift()(16);
    assert.equal(layer.getAttribute("d"), originalPath, "the card returned to the painted path");
    assert.equal(rope.style.display, "none");
    event(canvas.root, "pointerup", 30, 30);
    assert.equal(rope.style.display, "", "drop restores the cached-path pin-link Amber");
    assert.equal(rope.dataset.path, layer.getAttribute("d"));
    assert.equal(layer.getAttribute("d"), hit.getAttribute("d"));
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("a queued geometry draw after a deferred graph edit rebuilds links and pin links", () => {
  const a = makeNote("GraphEditNoteA001", "# A");
  const b = makeNote("GraphEditNoteB001", "# B");
  const c = makeNote("GraphEditNoteC001", "# C");
  a.system.links = [noteLink(b._id, {})];
  const notes = [a, b, c];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const canvas = makeCanvas({ extra: { onLayoutMotion: () => true } });
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  const frames = [];
  try {
    canvas.selectedNoteId = b._id;
    canvas.selectedNoteIds.add(b._id);
    canvas.update(notes, layout);
    assert.ok(canvas.root.querySelector('.jn-links g[data-id="l1"]'));
    const firstPinPath = canvas.pinLinkHits.querySelector('[data-id="p1"]').getAttribute("d");
    view.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    view.cancelAnimationFrame = () => {};
    const card = canvas.cardEls.get(b._id);
    event(card, "pointerdown", 30, 30);
    event(canvas.root, "pointermove", 110, 30);
    assert.equal(frames.length, 1, "the live drag queued its geometry frame");
    const l2 = { ...noteLink(c._id, {}), id: "l2" };
    const edited = { ...a, system: { ...a.system, links: [l2] } };
    const editedNotes = [edited, b, c];
    const editedLayout = structuredClone(layout);
    editedLayout.pinLinks.p1.target = `n:${c._id}:main`;
    // Simulate the graph half of canvas.update() while its geometry pass stays deferred;
    // the pending live-drag frame is the only geometry work that runs before the drop.
    canvas.notes = editedNotes;
    canvas.notesById = new Map(editedNotes.map(note => [note._id, note]));
    canvas.layout = editedLayout;
    canvas.linkStructureDirty = true;
    assert.equal(canvas.threads.has("l1"), true);
    while (frames.length) frames.shift()(16);
    assert.equal(canvas.threads.has("l1"), false,
      "the queued frame does not keep the old thread graph");
    const group = canvas.root.querySelector('.jn-links g[data-id="l2"]');
    assert.ok(group, "the added link is mounted even when its geometry frame was queued first");
    const rope = group.querySelector(".jn-amber-rope");
    assert.equal(rope.style.display, "", "Amber is visible after the graph edit");
    assert.equal(rope.dataset.path, group.querySelector(".jn-ap-link-layer").getAttribute("d"));
    assert.equal(canvas.threads.has("l2"), true);
    assert.equal(canvas.threads.has("l1"), false);
    assert.ok(canvas.linkSignature?.includes("l2"), "the note-link signature tracks the graph edit");
    assert.equal(canvas.linkGeometryKeys?.has("l2"), true);
    const pinHit = canvas.pinLinkHits.querySelector('[data-id="p1"]');
    assert.notEqual(pinHit.getAttribute("d"), firstPinPath,
      "the pin link follows its edited endpoint");
    const pinRope = pinGroup(canvas).querySelector(".jn-amber-rope");
    assert.equal(pinRope.style.display, "");
    assert.equal(pinRope.dataset.path, pinGroup(canvas).querySelector(".jn-ap-link-layer").getAttribute("d"));
    event(canvas.root, "pointerup", 110, 30);
    assert.equal(group.querySelector(".jn-amber-rope").style.display, "",
      "the settled drop keeps full-quality Amber");
    assert.equal(pinGroup(canvas).querySelector(".jn-amber-rope").style.display, "");
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("a live card drag suppresses spring trail and Amber repaint until the drop settles", () => {
  const a = makeNote("SpringNoteA", "# A");
  const b = makeNote("SpringNoteB", "# B");
  a.system.links = [noteLink(b._id, {})];
  const notes = [a, b];
  const layout = layoutFor(notes);
  const canvas = makeCanvas();
  try {
    canvas.update(notes, layout);
    const group = noteGroup(canvas);
    const layer = group.querySelector(".jn-ap-link-layer");
    const rope = group.querySelector(".jn-amber-rope");
    assert.ok(layer && rope, "fixture uses canonical layered strokes and Amber texture");
    const originalLayer = layer.getAttribute("d");
    const originalRopePath = rope.dataset.path;
    const card = canvas.cardEls.get(b._id);
    const originalLeft = card.style.left;

    canvas.input.isDraggingCard = () => true;
    card.style.left = `${(Number.parseFloat(originalLeft) || layout.cards[b._id].x) + 160}px`;
    canvas.refreshGeometry({ geometryOnly: true });
    assert.notEqual(layer.getAttribute("d"), originalLayer, "solid thread strokes track the dragged card");
    assert.equal(rope.style.display, "none", "the filtered Amber texture is hidden during live drag");
    assert.equal(rope.dataset.path, originalRopePath, "the deferred texture keeps its last painted path");
    assert.equal(canvas.movingThreads.size, 0, "a live drag does not spring-trail behind the card");

    // Returning to the already-painted path must still restore the hidden texture on drop.
    card.style.left = originalLeft;
    canvas.refreshGeometry({ geometryOnly: true });
    assert.equal(layer.getAttribute("d"), originalLayer);
    assert.equal(rope.style.display, "none");
    canvas.input.isDraggingCard = () => false;
    canvas.links.flushLinkDraw();
    assert.equal(rope.style.display, "", "the drop flush restores the Amber texture");
    assert.equal(rope.dataset.path, layer.getAttribute("d"),
      "the restored texture is synchronized even when the path returned to its cached value");
  } finally { cleanup(canvas); }
});


test("hover fade mask covers far free-pin endpoints of pin links", () => {
  const a = makeNote("MaskFarPinNoteA", "# A");
  const layout = layoutFor([a], {
    pins: { farPin: { noteId: "", x: 1800, y: 500, isDefault: false } },
    pinLinks: {
      p1: {
        source: `n:${a._id}:main`, target: "p:farPin",
        color: "", secondaryColor: "", material: "linen", thickness: 2.6, slack: 0.09,
        pattern: "continuous", ends: "standard", appearance: linkSettings()
      }
    }
  });
  const canvas = makeCanvas();
  try {
    canvas.update([a], layout);
    canvas.hoverNoteId = a._id;
    canvas.links.syncMaskState();
    const strokes = pinGroup(canvas)?.querySelector(".jn-link-strokes");
    assert.ok(strokes, "the pin link is mounted");
    assert.equal(strokes.getAttribute("mask"), `url(#${canvas.threadMaskId})`,
      "hovering the note masks the crossing pin link");
    const mask = canvas.svg.querySelector("mask");
    const x = Number(mask.getAttribute("x")), y = Number(mask.getAttribute("y"));
    const width = Number(mask.getAttribute("width")), height = Number(mask.getAttribute("height"));
    assert.ok(x <= 1800 && x + width >= 1800 && y <= 500 && y + height >= 500,
      "the mask region includes the far free-pin end instead of cutting the thread there");
  } finally { cleanup(canvas); }
});
