/**
 * Stage 3 canonical link inspector.
 *
 * The right-edge icon column keeps its order and actions, but material, colors,
 * thickness/hang, pattern/ends and full-look presets read and write canonical
 * LinkSettings through the host callbacks. Legacy pen slots remain available
 * because Stage 3 has no canonical pen write callback yet.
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
const user = makeUser("InspGM00000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env);
let promptValue = null;
let confirmValue = true;
const promptCalls = [];
const confirmCalls = [];
foundry.applications = { api: { DialogV2: {
  prompt: async options => { promptCalls.push(options); return promptValue; },
  confirm: async options => { confirmCalls.push(options); return confirmValue; },
  wait: async () => null
} } };
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderLink } = await import("../scripts/appearance/render/link.mjs");
const { resolveLink } = await import("../scripts/appearance/resolve/link.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const definitions = builtinDefinitions();
const materialDefinitions = definitions.filter(definition => definition.kind === "link-material");
const swatchDefinitions = definitions.filter(definition => definition.kind === "swatch");
const registry = {
  revision: 0,
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const facade = presets => ({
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
  presets
});

const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });
const event = (target, type, x = 0, y = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
const click = target => target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
const change = target => target.dispatchEvent(new Event("change", { bubbles: true }));
const input = target => target.dispatchEvent(new Event("input", { bubbles: true }));
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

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
const resolveAppearance = raw => (raw ? resolveLink(raw, { registry }).value : null);

const makeNote = (id, body) => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body, layout: "plain", skin: SKIN, authorId: user.id, links: [] }
});
const layoutFor = (notes, extra = {}) => ({
  cards: Object.fromEntries(notes.map((note, index) => [note._id, {
    x: 10 + index * 340, y: 20, rotation: 0,
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  }])),
  labels: {}, pins: {}, pinLinks: {}, ...extra
});
const noteLink = (targetId, settings = {}) => ({
  id: "l1", targetId, color: "", secondaryColor: "", material: "linen",
  thickness: 2.6, slack: 0.09, pattern: "continuous", ends: "standard",
  appearance: linkSettings(settings)
});
const pinLink = (source, target, settings = {}) => ({
  source: `n:${source}:main`, target: `n:${target}:main`,
  color: "", secondaryColor: "", material: "linen", thickness: 2.6, slack: 0.09,
  pattern: "continuous", ends: "standard", appearance: linkSettings(settings)
});

function penSettings(overrides = {}) {
  return {
    materialId: "journalinator:link-linen", thickness: 2.6, hang: 0.09,
    color: literal("#b85d4d"), secondaryColor: literal("#c7a45e"),
    pattern: "continuous", ends: "standard", ...overrides
  };
}

function setup({
  notes, layout, presets = null, pen = null, resolveLinkAppearance = null, registerError = null
} = {}) {
  const writes = [];
  const registered = [];
  const removed = [];
  const presetList = presets ?? [];
  const service = {
    list: () => presetList.map(preset => structuredClone(preset)),
    register: async (preset, options = {}) => {
      if (registerError) throw registerError;
      registered.push({ preset: structuredClone(preset), options });
      const index = presetList.findIndex(entry => entry.id === preset.id);
      if (index >= 0) presetList[index] = structuredClone(preset);
      else presetList.push(structuredClone(preset));
      return structuredClone(preset);
    },
    remove: async id => {
      const index = presetList.findIndex(entry => entry.id === id);
      if (index < 0) return false;
      presetList.splice(index, 1);
      removed.push(id);
      return true;
    }
  };
  let currentPen = {
    current: {
      material: "linen", thickness: 2.6, slack: 0.09,
      pattern: "continuous", ends: "standard", color: "", secondaryColor: ""
    },
    presets: []
  };
  let canvas;
  canvas = new JournalCanvas({
    onSelectNote() {},
    onBoardPinAction() {},
    getLinkPen: () => currentPen,
    onLinkPenChange: next => { currentPen = next; },
    resolvePenAppearance: () => resolveAppearance(pen ?? penSettings()),
    resolveLinkAppearance: resolveLinkAppearance
      ?? (({ link }) => resolveAppearance(link?.appearance?.values?.link)),
    onUpdateLinkAppearance: (target, fields) => {
      writes.push({ target, fields: structuredClone(fields) });
      const raw = target.link?.appearance?.values?.link;
      if (raw) {
        for (const [key, value] of Object.entries(fields)) raw[key] = structuredClone(value);
      }
      if (notes && layout) canvas.update(notes, layout);
    }
  });
  canvas.setAppearance(facade(service), null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  if (notes && layout) canvas.update(notes, layout);
  return { canvas, writes, registered, removed, service, presetList, getPen: () => currentPen };
}

function selectNoteLink(canvas, id = "l1") {
  const hit = canvas.linkHits.querySelector(`.jn-link-hit[data-id="${id}"]`);
  assert.ok(hit, `note link hit ${id}`);
  event(hit, "pointerdown", 200, 100);
  event(hit, "pointerup", 200, 100);
  assert.equal(canvas.selectedLinkId, id);
}
function selectPinLink(canvas, id = "p1") {
  const hit = canvas.pinLinkHits.querySelector(`[data-id="${id}"]`);
  assert.ok(hit, `pin link hit ${id}`);
  event(hit, "pointerdown", 200, 100);
  event(hit, "pointerup", 200, 100);
  assert.equal(canvas.selectedLinkId, id);
}
function open(canvas, group) {
  if (["thickness", "slack", "color", "thread"].includes(group)) group = "thread";
  else if (["pattern", "ends", "shape"].includes(group)) group = "shape";
  else if (["actions", "more"].includes(group)) group = "more";
  if (!canvas.floatingPopover.hidden && canvas.floatingPopover.dataset.group === group) {
    return canvas.floatingPopover;
  }
  const button = canvas.floatingToolbar.querySelector(`.jn-ft-btn[data-group="${group}"]`);
  assert.ok(button, `group ${group}`);
  click(button);
  return canvas.floatingPopover;
}
function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

test("Shape, Material and link presets stay hibernated in the right-edge link rail", () => {
  const a = makeNote("InspHiddenA", "# A");
  const b = makeNote("InspHiddenB", "# B");
  a.system.links = [noteLink(b._id)];
  const { canvas, writes } = setup({ notes: [a, b], layout: layoutFor([a, b]) });
  try {
    selectNoteLink(canvas);
    const groups = [...canvas.floatingToolbar.querySelectorAll(".jn-ft-btn")]
      .map(button => button.dataset.group);
    assert.deepEqual(groups, ["thread", "delete"],
      "only Thread and Delete are mounted for a selected link");
    for (const group of ["shape", "material", "presets"]) {
      assert.equal(canvas.floatingToolbar.querySelector(
        `.jn-ft-btn[data-group="${group}"]`), null, `${group} is hibernated`);
    }
    assert.equal(writes.length, 0, "selecting a link writes no appearance");
  } finally {
    cleanup(canvas);
  }
});

test("Thread exposes thickness and hang without colour controls or dormant style menus", async () => {
  const a = makeNote("InspColorA", "# A");
  const b = makeNote("InspColorB", "# B");
  const link = noteLink(b._id);
  a.system.links = [link];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  selectNoteLink(canvas);
  const popover = open(canvas, "thread");
  assert.equal(writes.length, 0);
  assert.equal(popover.querySelector('[data-jn-link-color-field]'), null,
    "the thread colour well is retired");
  assert.equal(popover.querySelector("[data-jn-link-color-open]"), null);
  assert.ok(popover.querySelector(".jn-ft-thickness"));
  assert.ok(popover.querySelector(".jn-ft-slack"));

  const thickness = popover.querySelector(".jn-ft-thickness");
  thickness.value = "4.8";
  input(thickness);
  change(thickness);
  await flush();
  assert.equal(writes.length, 1);
  assert.equal(writes.at(-1).fields.thickness, 4.8);
  assert.deepEqual(writes.at(-1).fields.color, link.appearance.values.link.color,
    "stored colour data is preserved unchanged by style edits");
  assert.deepEqual(writes.at(-1).fields.secondaryColor,
    link.appearance.values.link.secondaryColor);
  cleanup(canvas);
});

test("a first canonical write carries style fields without injecting colour overrides", async () => {
  const a = makeNote("LegacyLinkNote00001", "# One");
  const b = makeNote("LegacyLinkNote00002", "# Two");
  const link = noteLink(b._id);
  delete link.appearance;
  link.material = "double";
  link.thickness = 4;
  link.slack = 0.2;
  link.pattern = "alternating";
  link.ends = "loose";
  a.system.links = [link];
  const full = {
    materialId: "journalinator:link-double", thickness: 4, hang: 0.2,
    color: "#a393f2", secondaryColor: "#d6a45c",
    pattern: "alternating", ends: "loose"
  };
  const { canvas, writes } = setup({
    notes: [a, b], layout: layoutFor([a, b]),
    resolveLinkAppearance: ({ link: current }) => current?.id === "l1" ? full : null
  });
  try {
    selectNoteLink(canvas);
    const popover = open(canvas, "thread");
    const thickness = popover.querySelector(".jn-ft-thickness");
    thickness.value = "4.4";
    input(thickness);
    change(thickness);
    await flush();

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].fields, {
      materialId: "journalinator:link-double",
      thickness: 4.4,
      hang: 0.2,
      pattern: "alternating",
      ends: "loose"
    });
    assert.equal(Object.hasOwn(writes[0].fields, "color"), false);
    assert.equal(Object.hasOwn(writes[0].fields, "secondaryColor"), false);
  } finally {
    cleanup(canvas);
  }
});

test("colour controls stay retired after rerenders and legacy colour data is untouched", async () => {
  const a = makeNote("ColorRaceNote000001", "# One");
  const b = makeNote("ColorRaceNote000002", "# Two");
  const link = noteLink(b._id);
  a.system.links = [link];
  const { canvas, writes } = setup({ notes: [a, b], layout: layoutFor([a, b]) });
  try {
    selectNoteLink(canvas);
    const popover = open(canvas, "thread");
    assert.equal(popover.querySelector("[data-jn-link-color-open]"), null);
    assert.equal(popover.querySelector("input[type='color']"), null);
    assert.deepEqual(link.appearance.values.link.color, literal("#b85d4d"));
    const thickness = popover.querySelector(".jn-ft-thickness");
    thickness.value = "3.3";
    input(thickness);
    await flush();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].fields.thickness, 3.3);
    assert.deepEqual(writes[0].fields.color, literal("#b85d4d"));
  } finally {
    cleanup(canvas);
  }
});

test("the wheel shortcut writes canonical thickness/hang instead of ignored legacy fields", async () => {
  const a = makeNote("WheelLinkNote000001", "# One");
  const b = makeNote("WheelLinkNote000002", "# Two");
  a.system.links = [noteLink(b._id)];
  const { canvas, writes } = setup({ notes: [a, b], layout: layoutFor([a, b]) });
  try {
    selectNoteLink(canvas);
    const hit = canvas.linkHits.querySelector('.jn-link-hit[data-id="l1"]');
    hit.dispatchEvent(new dom.window.WheelEvent("wheel", {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100, clientX: 200, clientY: 100
    }));
    await new Promise(resolve => setTimeout(resolve, 150));

    assert.ok(writes.length >= 1, "the wheel reaches the canonical writer");
    const fields = writes.at(-1).fields;
    assert.ok(fields.thickness > 2.6);
    assert.equal(fields.materialId, "journalinator:link-linen");
    assert.equal(fields.hang, 0.09);
    assert.ok(fields.color);
    assert.ok(fields.secondaryColor);
    assert.equal(fields.pattern, "continuous");
    assert.equal(fields.ends, "standard");
  } finally {
    cleanup(canvas);
  }
});

test("thickness and hang map to canonical fields without init writes", () => {
  const a = makeNote("InspSliderA", "# A");
  const b = makeNote("InspSliderB", "# B");
  a.system.links = [noteLink(b._id)];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  selectNoteLink(canvas);

  let popover = open(canvas, "thickness");
  assert.equal(writes.length, 0, "opening a slider does not write");
  const thickness = popover.querySelector(".jn-ft-thickness");
  thickness.value = "4.2";
  change(thickness);
  assert.equal(writes.at(-1).fields.thickness, 4.2);
  assert.equal(writes.length, 1);
  change(thickness);
  assert.equal(writes.length, 1, "an unchanged slider value is not written twice");

  popover = open(canvas, "slack");
  const hang = popover.querySelector(".jn-ft-slack");
  hang.value = "20";
  change(hang);
  assert.equal(writes.at(-1).fields.hang, 0.2);
  assert.equal(popover.querySelector(".jn-ft-slack-out").textContent, "20%");
  assert.equal(writes.at(-1).fields.pattern, "continuous",
    "thread writes keep the stored shape fields unchanged");
  assert.equal(writes.at(-1).fields.ends, "standard");
  assert.equal(canvas.floatingToolbar.querySelector('[data-group="shape"]'), null);
  cleanup(canvas);
});

test("an armed pin tool has no right inspector or preset controls without a link", () => {
  const a = makeNote("InspPenSaveA", "# A");
  const b = makeNote("InspPenSaveB", "# B");
  const { canvas, registered } = setup({ notes: [a, b], layout: layoutFor([a, b]) });
  try {
    canvas.togglePinTool();
    assert.equal(canvas.floatingToolbar.hidden, true);
    assert.equal(canvas.rightInspector.element.hidden, true);
    assert.equal(canvas.floatingToolbar.children.length, 0);
    assert.equal(canvas.floatingPopover.hidden, true);
    assert.equal(registered.length, 0);
  } finally { cleanup(canvas); }
});

test("pin links share the canonical inspector and report boardPin true", async () => {
  const a = makeNote("InspPinA", "# A");
  const b = makeNote("InspPinB", "# B");
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const { canvas, writes } = setup({ notes, layout });
  selectPinLink(canvas);
  const popover = open(canvas, "thread");
  const thickness = popover.querySelector(".jn-ft-thickness");
  thickness.value = "4.6";
  input(thickness);
  change(thickness);
  await flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].fields.thickness, 4.6);
  assert.equal(writes[0].target.noteId, null);
  assert.equal(writes[0].target.linkId, "p1");
  assert.equal(writes[0].target.boardPin, true);
  assert.equal(canvas.floatingToolbar.querySelector('[data-group="shape"]'), null);
  assert.equal(canvas.floatingToolbar.querySelector('[data-group="material"]'), null);
  assert.equal(canvas.floatingToolbar.querySelector('[data-group="presets"]'), null);
  cleanup(canvas);
});

test("stored pen defaults still drive the canonical creation preview without opening an inspector", () => {
  const a = makeNote("InspPenA", "# A");
  const b = makeNote("InspPenB", "# B");
  const notes = [a, b];
  const layout = layoutFor(notes);
  const { canvas, getPen } = setup({ notes, layout });
  canvas.inspector.setPen({ ...getPen(), current: { ...getPen().current,
    material: "double", thickness: 3.4, slack: 0.14, color: "link2" } });
  canvas.togglePinTool();
  assert.equal(canvas.floatingToolbar.hidden, true);
  assert.equal(getPen().current.material, "double");
  assert.equal(getPen().current.thickness, 3.4);
  assert.equal(getPen().current.slack, 0.14);
  assert.equal(getPen().current.color, "link2");

  // A drawn thread previews through the canonical renderer with the pen's current look.
  const source = canvas.root.querySelector(`[data-pin-ref="n:${a._id}:main"]`);
  event(source, "pointerdown", 200, 100);
  assert.ok(canvas.root.querySelector(".jn-link-preview .jn-ap-link"));
  assert.ok(!canvas.root.querySelector(".jn-link-preview .jn-thread-layer"));
  event(canvas.root, "pointerup", 200, 100);
  cleanup(canvas);
});

test("the legacy inspector remains intact when canonical callbacks are absent", () => {
  const a = makeNote("LegacyInspA", "# A");
  const b = makeNote("LegacyInspB", "# B");
  const link = { id: "l1", targetId: b._id, color: "", secondaryColor: "", material: "linen",
    thickness: 2.6, slack: 0.09, pattern: "continuous", ends: "standard" };
  a.system.links = [link];
  const notes = [a, b];
  const writes = [];
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onUpdateLink: (sourceId, linkId, fields) => writes.push({ sourceId, linkId, fields })
  });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  canvas.update(notes, layoutFor(notes));
  selectNoteLink(canvas);

  for (const group of ["shape", "material", "presets"]) {
    assert.equal(canvas.floatingToolbar.querySelector(`[data-group="${group}"]`), null,
      `${group} is hibernated in the legacy inspector too`);
  }
  const thread = open(canvas, "slack");
  assert.equal(thread.querySelector(".jn-ft-swatch-link1"), null,
    "legacy colour slots are retired from the visible inspector");
  assert.equal(thread.querySelector("[data-jn-link-color-field]"), null);
  const slack = thread.querySelector(".jn-ft-slack");
  slack.value = "20";
  change(slack);
  assert.deepEqual(writes.at(-1), { sourceId: a._id, linkId: "l1", fields: { slack: 0.2 } });
  cleanup(canvas);
});

test("Thread keeps thickness and hang while Shape, Material, Presets and colour wells stay retired", async () => {
  const a = makeNote("ThreadOwnerA", "# A");
  const b = makeNote("ThreadOwnerB", "# B");
  const link = noteLink(b._id, { pattern: "alternating" });
  a.system.links = [link];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  try {
    selectNoteLink(canvas);
    const thread = open(canvas, "thread");
    assert.ok(thread.querySelector(".jn-ft-thickness"), "Thickness lives in Thread");
    assert.ok(thread.querySelector(".jn-ft-slack"), "Hang lives in Thread");
    assert.equal(thread.querySelector('[data-jn-link-color-field="color"]'), null);
    const thickness = thread.querySelector(".jn-ft-thickness");
    thickness.value = "3.2";
    input(thickness);
    change(thickness);
    await flush();
    const fields = writes.at(-1).fields;
    assert.equal(fields.thickness, 3.2);
    assert.deepEqual(fields.color, link.appearance.values.link.color,
      "style edits keep stored colour data unchanged");
    assert.deepEqual(fields.secondaryColor, link.appearance.values.link.secondaryColor);
    assert.equal(fields.pattern, "alternating");

    for (const group of ["shape", "material", "presets"]) {
      assert.equal(canvas.floatingToolbar.querySelector(`[data-group="${group}"]`), null,
        `${group} is hibernated`);
    }
  } finally {
    cleanup(canvas);
  }
});
