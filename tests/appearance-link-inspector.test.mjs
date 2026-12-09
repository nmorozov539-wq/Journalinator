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
  const hit = canvas.pinLinksSvg.querySelector(`[data-pin-link="${id}"] .jn-pin-link-hit`);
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

test("canonical material radio list renders registry samples and writes materialId", () => {
  const a = makeNote("InspMaterialA", "# A");
  const b = makeNote("InspMaterialB", "# B");
  a.system.links = [noteLink(b._id)];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  selectNoteLink(canvas);
  const popover = open(canvas, "material");
  assert.equal(writes.length, 0, "opening the material list writes nothing");

  const radios = [...popover.querySelectorAll('input[name="jn-ft-link-material"]')];
  assert.equal(radios.length, materialDefinitions.length);
  assert.ok(radios.every(radio => popover.querySelector(
    `[data-material-sample="${radio.value}"] .jn-ap-link-layer`)),
  "every material row carries a rendered link sample");
  assert.ok(radios.find(radio => radio.value === "journalinator:link-linen").checked);
  assert.match(radios.find(radio => radio.value === "journalinator:link-linen")
    .closest("label").textContent, /Linen/);
  assert.match(popover.querySelector(".jn-ft-pop-head b").textContent, /Link material/);

  const double = radios.find(radio => radio.value === "journalinator:link-double");
  double.checked = true;
  change(double);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].fields.materialId, "journalinator:link-double");
  assert.deepEqual(writes[0].target,
    { noteId: a._id, linkId: "l1", boardPin: false, link: writes[0].target.link });
  assert.equal(canvas.selectedLinkId, "l1", "selection survives the write");
  assert.equal(canvas.floatingToolbar.hidden, false, "the inspector stays open");
  cleanup(canvas);
});

test("a missing saved material keeps its ID and shows an unavailable row", () => {
  const a = makeNote("InspMissingA", "# A");
  const b = makeNote("InspMissingB", "# B");
  const link = noteLink(b._id, { materialId: "ext:missing-thread" });
  a.system.links = [link];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  selectNoteLink(canvas);
  const popover = open(canvas, "material");
  const diagnostic = popover.querySelector('[data-material-missing="ext:missing-thread"]');
  assert.ok(diagnostic, "the unavailable stored ID is visible");
  assert.equal(link.appearance.values.link.materialId, "ext:missing-thread",
    "the stored ID is retained until the user chooses another material");
  assert.equal(writes.length, 0);

  const double = popover.querySelector('input[value="journalinator:link-double"]');
  double.checked = true;
  change(double);
  assert.equal(writes.at(-1).fields.materialId, "journalinator:link-double");
  cleanup(canvas);
});

test("thread main color and shape accent write literal colors through their own controls", () => {
  const a = makeNote("InspColorA", "# A");
  const b = makeNote("InspColorB", "# B");
  a.system.links = [noteLink(b._id)];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  selectNoteLink(canvas);
  const popover = open(canvas, "thread");
  assert.equal(writes.length, 0);
  assert.equal(popover.querySelector(".jn-ft-swatch-link1"), null,
    "fixed link slots are replaced by the shared literal color control");
  assert.ok(popover.querySelector('[data-jn-link-color-field="color"]'));
  assert.equal(popover.querySelectorAll('[data-jn-link-color-field="color"] [data-jn-link-color-swatch]').length,
    swatchDefinitions.length, "only built-in registry swatches are offered");

  click(popover.querySelector("[data-jn-link-color-open]"));
  const native = popover.querySelector("[data-jn-link-color-native]");
  const hex = popover.querySelector("[data-jn-link-color-hex]");
  assert.ok(native);
  assert.ok(hex);

  native.value = "#123456";
  input(native);
  change(native);
  assert.equal(writes.length, 1, "input and change commit one literal write");
  assert.deepEqual(writes[0].fields.color, { type: "literal", value: "#123456" });

  hex.value = "#654321";
  change(hex);
  assert.deepEqual(writes.at(-1).fields.color, { type: "literal", value: "#654321" });
  assert.equal(writes.length, 2, "a distinct hex commits once");

  hex.value = "#zzzzzz";
  input(hex);
  assert.match(popover.querySelector("[data-jn-link-color-error]").textContent, /hex/i);
  const count = writes.length;
  change(hex);
  assert.equal(writes.length, count, "an invalid hex never saves");
  assert.equal(hex.value, "#zzzzzz", "the focused invalid input is not rewritten");

  const shape = open(canvas, "shape");
  const accent = shape.querySelector('[data-jn-link-color-field="secondaryColor"]');
  assert.ok(accent, "accent lives in Shape");
  assert.equal(accent.closest(".jn-ft-accent").hidden, true);
  const pattern = shape.querySelector(".jn-ft-pattern");
  pattern.value = "alternating";
  change(pattern);
  assert.equal(shape.querySelector(".jn-ft-accent").hidden, false);
  const accentSwatch = accent.querySelector('[data-jn-link-color-swatch="journalinator:swatch-accent"]');
  assert.ok(accentSwatch);
  click(accentSwatch);
  const swatchDefinition = definitions.find(definition => definition.id === "journalinator:swatch-accent");
  const expected = typeof swatchDefinition.defaults.color === "string"
    ? swatchDefinition.defaults.color : swatchDefinition.defaults.color.value;
  assert.deepEqual(writes.at(-1).fields.secondaryColor, { type: "literal", value: expected });
  cleanup(canvas);
});

test("a first canonical write carries every resolved legacy field", () => {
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
    click(popover.querySelector("[data-jn-link-color-open]"));
    const native = popover.querySelector("[data-jn-link-color-native]");
    native.value = "#ff0000";
    change(native);

    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].fields, {
      materialId: "journalinator:link-double",
      thickness: 4,
      hang: 0.2,
      color: literal("#ff0000"),
      secondaryColor: literal("#d6a45c"),
      pattern: "alternating",
      ends: "loose"
    });
  } finally {
    cleanup(canvas);
  }
});

test("rapid colour inputs commit only the final value on change", async () => {
  const a = makeNote("ColorRaceNote000001", "# One");
  const b = makeNote("ColorRaceNote000002", "# Two");
  a.system.links = [noteLink(b._id)];
  const { canvas, writes } = setup({ notes: [a, b], layout: layoutFor([a, b]) });
  try {
    selectNoteLink(canvas);
    const popover = open(canvas, "thread");
    click(popover.querySelector("[data-jn-link-color-open]"));
    const native = popover.querySelector("[data-jn-link-color-native]");
    native.value = "#111111";
    input(native);
    native.value = "#222222";
    input(native);
    assert.equal(writes.length, 0, "dragging the native picker does not race revisions");
    change(native);
    await flush();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].fields.color, literal("#222222"));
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

test("thickness, hang, pattern and ends map to canonical fields without init writes", () => {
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

  popover = open(canvas, "pattern");
  const pattern = popover.querySelector(".jn-ft-pattern");
  pattern.value = "interrupted";
  change(pattern);
  assert.equal(writes.at(-1).fields.pattern, "interrupted");

  popover = open(canvas, "ends");
  const ends = popover.querySelector(".jn-ft-ends");
  ends.value = "loose";
  change(ends);
  assert.equal(writes.at(-1).fields.ends, "loose");
  cleanup(canvas);
});

test("full-look presets are sealed, sampled, applied whole and saved from the selected link", async () => {
  const personal = {
    version: 1,
    id: `user-${user.id.toLowerCase()}:link-7`,
    label: "Mine",
    values: {
      link: {
        materialId: "journalinator:link-double", thickness: 3.1, hang: 0.12,
        color: literal("#223344"), secondaryColor: literal("#556677"),
        pattern: "alternating", ends: "loose"
      }
    }
  };
  const a = makeNote("InspPresetA", "# A");
  const b = makeNote("InspPresetB", "# B");
  a.system.links = [noteLink(b._id)];
  const notes = [a, b];
  const { canvas, writes, registered } = setup({
    notes, layout: layoutFor(notes), presets: [personal]
  });
  selectNoteLink(canvas);
  let popover = open(canvas, "presets");
  assert.equal(writes.length, 0, "opening presets writes nothing");
  assert.match(popover.querySelector(".jn-ft-pop-head b").textContent, /Link presets/);

  for (const id of ["journalinator:link-fine", "journalinator:link-standard", "journalinator:link-double"]) {
    const row = popover.querySelector(`[data-jn-link-preset="${id}"]`);
    assert.ok(row, `${id} built-in row`);
    assert.equal(row.dataset.sealed, "true");
    assert.ok(row.querySelector(".jn-ap-link-layer"), `${id} has a link sample`);
    assert.equal(row.closest(".jn-link-preset-row").querySelector(".jn-link-preset-more"), null,
      "built-ins have no overflow actions");
  }
  const personalRow = popover.querySelector(`[data-jn-link-preset="${personal.id}"]`);
  assert.ok(personalRow);
  assert.equal(personalRow.dataset.sealed, undefined);
  assert.equal(popover.querySelector("[data-jn-link-preset-new]"), null,
    "the preset list has no New button");
  const save = popover.querySelector("[data-jn-link-save-preset]");
  assert.ok(save, "a separate Save as preset action is present");
  assert.equal(save.disabled, false, "exactly one selected link enables saving");
  assert.equal(save.textContent.trim(), "Save");

  click(popover.querySelector('[data-jn-link-preset="journalinator:link-standard"]'));
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0].fields).sort(),
    ["color", "ends", "hang", "materialId", "pattern", "secondaryColor", "thickness"]);
  assert.equal(writes[0].fields.materialId, "journalinator:link-linen");
  assert.equal(writes[0].fields.thickness, 7);
  assert.equal(writes[0].fields.hang, 0.09);
  assert.deepEqual(writes[0].fields.color, { type: "literal", value: "#b85d4d" });
  assert.deepEqual(writes[0].fields.secondaryColor, { type: "literal", value: "#c7a45e" });

  promptValue = "Saved link look";
  canvas.floatingPopover.querySelector(".jn-link-preset-name").value = "Saved link look";
  click(popover.querySelector("[data-jn-link-save-preset]"));
  await flush();
  assert.equal(promptCalls.length, 0, "saving uses the inline name field");
  assert.equal(registered.length, 1);
  assert.equal(registered[0].preset.id, `user-${user.id.toLowerCase()}:link-1`);
  assert.equal(registered[0].preset.label, "Saved link look");
  assert.equal(registered[0].preset.version, 1);
  assert.deepEqual(registered[0].preset.unset, []);
  assert.equal(registered[0].options.persist, true);
  assert.deepEqual(registered[0].preset.values.link, {
    materialId: "journalinator:link-linen",
    thickness: 7,
    hang: 0.09,
    color: literal("#b85d4d"),
    secondaryColor: literal("#c7a45e"),
    pattern: "continuous",
    ends: "standard"
  });
  assert.deepEqual(Object.keys(registered[0].preset.values.link).sort(),
    ["color", "ends", "hang", "materialId", "pattern", "secondaryColor", "thickness"]);
  for (const key of ["sourceId", "targetId", "x", "y", "owner", "authority", "pins", "routeAnchors"]) {
    assert.equal(Object.hasOwn(registered[0].preset.values.link, key), false,
      `${key} is never copied into a link preset`);
  }
  popover = canvas.floatingPopover;
  assert.equal(popover.hidden, false, "saving keeps the inspector open");
  assert.ok(popover.querySelector(`[data-jn-link-preset="user-${user.id.toLowerCase()}:link-1"]`),
    "the new personal preset appears after registration");
  assert.match(popover.querySelector(".jn-link-preset-status").textContent, /Link preset saved/);
  assert.equal(registered.some(entry => entry.preset.id.startsWith("journalinator:")), false,
    "built-ins are never overwritten");
  promptValue = null;
  cleanup(canvas);
});

test("Save as preset also copies a pin link and applies back through its board-pin target", async () => {
  const a = makeNote("InspPinPresetA", "# A");
  const b = makeNote("InspPinPresetB", "# B");
  const notes = [a, b];
  const { canvas, writes, registered } = setup({
    notes, layout: layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } })
  });
  try {
    selectPinLink(canvas);
    const popover = open(canvas, "presets");
    const save = popover.querySelector("[data-jn-link-save-preset]");
    assert.equal(save.disabled, false, "a selected pin link can be saved");
    promptValue = "Pin link look";
  canvas.floatingPopover.querySelector(".jn-link-preset-name").value = "Pin link look";
    click(save);
    await flush();
    assert.equal(registered.length, 1);
    assert.equal(registered[0].preset.id, `user-${user.id.toLowerCase()}:link-1`);
    assert.deepEqual(registered[0].preset.values.link, {
      materialId: "journalinator:link-linen",
      thickness: 2.6,
      hang: 0.09,
      color: literal("#b85d4d"),
      secondaryColor: literal("#c7a45e"),
      pattern: "continuous",
      ends: "standard"
    });
    assert.deepEqual(Object.keys(registered[0].preset.values.link).sort(),
      ["color", "ends", "hang", "materialId", "pattern", "secondaryColor", "thickness"]);

    const saved = canvas.floatingPopover.querySelector(
      `[data-jn-link-preset="user-${user.id.toLowerCase()}:link-1"]`);
    assert.ok(saved, "the pin-link preset is listed");
    click(saved);
    assert.equal(writes.length, 1, "applying the saved preset uses the existing commit path");
    assert.equal(writes[0].target.boardPin, true);
    assert.equal(writes[0].target.linkId, "p1");
    assert.equal(writes[0].fields.materialId, "journalinator:link-linen");
  } finally {
    promptValue = null;
    cleanup(canvas);
  }
});

test("a failed register reports inline without closing the inspector", async () => {
  const a = makeNote("InspSaveFailA", "# A");
  const b = makeNote("InspSaveFailB", "# B");
  a.system.links = [noteLink(b._id)];
  const { canvas, registered } = setup({
    notes: [a, b], layout: layoutFor([a, b]), registerError: new Error("library offline")
  });
  try {
    selectNoteLink(canvas);
    const popover = open(canvas, "presets");
    promptValue = "Cannot save";
  canvas.floatingPopover.querySelector(".jn-link-preset-name").value = "Cannot save";
    click(popover.querySelector("[data-jn-link-save-preset]"));
    await flush();
    assert.equal(registered.length, 0);
    assert.equal(canvas.floatingPopover.hidden, false, "the inspector stays open");
    const status = canvas.floatingPopover.querySelector(".jn-link-preset-status");
    assert.ok(status);
    assert.equal(status.dataset.error, "true");
    assert.match(status.textContent, /Could not save the link preset/);
    assert.equal(canvas.selectedLinkId, "l1");
  } finally {
    promptValue = null;
    cleanup(canvas);
  }
});

test("personal link presets rename and delete only the preset after confirmation", async () => {
  const personal = {
    version: 1,
    id: `user-${user.id.toLowerCase()}:link-7`,
    label: "Mine",
    values: {
      link: {
        materialId: "journalinator:link-double", thickness: 3.1, hang: 0.12,
        color: literal("#223344"), secondaryColor: literal("#556677"),
        pattern: "alternating", ends: "loose"
      }
    },
    unset: []
  };
  const a = makeNote("InspPresetEditA", "# A");
  const b = makeNote("InspPresetEditB", "# B");
  a.system.links = [noteLink(b._id)];
  const { canvas, writes, registered, removed } = setup({
    notes: [a, b], layout: layoutFor([a, b]), presets: [personal]
  });
  try {
    selectNoteLink(canvas);
    let popover = open(canvas, "presets");
    const more = popover.querySelector(
      `.jn-link-preset-row[data-preset-id="${personal.id}"] .jn-link-preset-more`);
    assert.ok(more, "personal rows expose a labeled overflow action");
    assert.equal(more.getAttribute("aria-haspopup"), "menu");
    assert.equal(more.getAttribute("title"), "More actions");
    assert.equal(more.getAttribute("aria-expanded"), "false");
    click(more);
    let actions = popover.querySelector(
      `.jn-link-preset-row[data-preset-id="${personal.id}"] .jn-link-preset-actions`);
    assert.equal(actions.hidden, false);
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.match(actions.querySelector(".jn-link-preset-rename").textContent, /Rename/);
    assert.match(actions.querySelector(".jn-link-preset-delete").textContent, /Delete/);

    promptValue = "Renamed only";
    click(actions.querySelector(".jn-link-preset-rename"));
    await flush();
    assert.equal(registered.length, 1);
    assert.equal(registered[0].preset.id, personal.id);
    assert.equal(registered[0].preset.label, "Renamed only");
    assert.deepEqual(registered[0].preset.values, personal.values);
    assert.deepEqual(registered[0].preset.unset, []);
    assert.equal(registered[0].options.persist, true);

    popover = canvas.floatingPopover;
    assert.match(popover.querySelector(".jn-link-preset-status").textContent, /renamed/i);
    const moreAgain = popover.querySelector(
      `.jn-link-preset-row[data-preset-id="${personal.id}"] .jn-link-preset-more`);
    click(moreAgain);
    actions = popover.querySelector(
      `.jn-link-preset-row[data-preset-id="${personal.id}"] .jn-link-preset-actions`);

    confirmValue = false;
    click(actions.querySelector(".jn-link-preset-delete"));
    await flush();
    assert.equal(confirmCalls.length, 1, "Delete asks for confirmation");
    assert.equal(removed.length, 0, "Cancel keeps the preset");

    confirmValue = true;
    click(actions.querySelector(".jn-link-preset-delete"));
    await flush();
    assert.deepEqual(removed, [personal.id]);
    assert.equal(writes.length, 0, "deleting a preset never restyles existing links");
    popover = canvas.floatingPopover;
    assert.equal(popover.hidden, false, "deleting keeps the inspector open");
    assert.equal(popover.querySelector(`[data-jn-link-preset="${personal.id}"]`), null);
    assert.match(popover.querySelector(".jn-link-preset-status").textContent, /deleted/i);
  } finally {
    promptValue = null;
    confirmValue = true;
    cleanup(canvas);
  }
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

test("pin links share the canonical inspector and report boardPin true", () => {
  const a = makeNote("InspPinA", "# A");
  const b = makeNote("InspPinB", "# B");
  const notes = [a, b];
  const layout = layoutFor(notes, { pinLinks: { p1: pinLink(a._id, b._id) } });
  const { canvas, writes } = setup({ notes, layout });
  selectPinLink(canvas);
  const popover = open(canvas, "material");
  const double = popover.querySelector('input[value="journalinator:link-double"]');
  double.checked = true;
  change(double);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].fields.materialId, "journalinator:link-double");
  assert.equal(writes[0].target.noteId, null);
  assert.equal(writes[0].target.linkId, "p1");
  assert.equal(writes[0].target.boardPin, true);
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

  const material = open(canvas, "material").querySelector(".jn-ft-material");
  assert.ok(material, "legacy material select is still present");
  material.value = "double";
  change(material);
  assert.deepEqual(writes.at(-1), { sourceId: a._id, linkId: "l1", fields: { material: "double" } });

  const color = open(canvas, "color");
  assert.ok(color.querySelector(".jn-ft-swatch-link1"), "legacy color slots are still present");
  const slack = open(canvas, "slack").querySelector(".jn-ft-slack");
  slack.value = "20";
  change(slack);
  assert.deepEqual(writes.at(-1), { sourceId: a._id, linkId: "l1", fields: { slack: 0.2 } });
  cleanup(canvas);
});

test("changing a preset appearance shows Custom without rewriting the saved preset, including after reopening", () => {
  const saved = { version: 1, id: `user-${user.id.toLowerCase()}:link-custom-test`, label: "Saved look",
    values: { link: penSettings() }, unset: [] };
  const original = structuredClone(saved);
  const a = makeNote("CustomPresetA", "# A"), b = makeNote("CustomPresetB", "# B");
  a.system.links = [noteLink(b._id)];
  const notes = [a, b];
  const board = layoutFor(notes);
  const first = setup({ notes, layout: board, presets: [saved] });
  try {
    selectNoteLink(first.canvas);
    let popover = open(first.canvas, "presets");
    popover.querySelector(`[data-jn-link-preset="${saved.id}"]`).click();
    assert.match(popover.querySelector(".jn-link-preset-current").textContent, /Saved look|Standard/);
    popover = open(first.canvas, "thread");
    const thickness = popover.querySelector(".jn-ft-thickness");
    thickness.value = "4.9"; change(thickness);
    popover = open(first.canvas, "presets");
    assert.match(popover.querySelector(".jn-link-preset-current").textContent, /Custom/);
    assert.equal(first.registered.length, 0);
    assert.deepEqual(saved, original);
  } finally { cleanup(first.canvas); }
  const reopened = setup({ notes, layout: board, presets: [saved] });
  try {
    selectNoteLink(reopened.canvas);
    assert.match(open(reopened.canvas, "presets").querySelector(".jn-link-preset-current").textContent, /Custom/);
    assert.equal(open(reopened.canvas, "thread").querySelector(".jn-ft-thickness").value, "4.9");
    assert.deepEqual(saved, original);
  } finally { cleanup(reopened.canvas); }
});

test("Thread owns thickness, hang and main dye; Shape keeps pattern, ends and accent", () => {
  const a = makeNote("ThreadOwnerA", "# A");
  const b = makeNote("ThreadOwnerB", "# B");
  a.system.links = [noteLink(b._id, { pattern: "alternating" })];
  const notes = [a, b];
  const { canvas, writes } = setup({ notes, layout: layoutFor(notes) });
  try {
    selectNoteLink(canvas);
    const thread = open(canvas, "thread");
    assert.ok(thread.querySelector(".jn-ft-thickness"), "Thickness lives in Thread");
    assert.ok(thread.querySelector(".jn-ft-slack"), "Hang lives in Thread");
    assert.ok(thread.querySelector('[data-jn-link-color-field="color"]'), "Main dye lives in Thread");

    click(thread.querySelector("[data-jn-link-color-open]"));
    const native = thread.querySelector("[data-jn-link-color-native]");
    native.value = "#112233";
    change(native);
    const fields = writes.at(-1).fields;
    assert.deepEqual(fields.color, { type: "literal", value: "#112233" });
    assert.deepEqual(fields.secondaryColor, { type: "literal", value: "#c7a45e" },
      "changing the main dye does not reset the accent");
    assert.equal(fields.pattern, "alternating");

    const shape = open(canvas, "shape");
    assert.equal(shape.querySelector(".jn-ft-thickness"), null,
      "Shape no longer duplicates thickness");
    assert.equal(shape.querySelector(".jn-ft-slack"), null,
      "Shape no longer duplicates hang");
    assert.ok(shape.querySelector(".jn-ft-pattern"));
    assert.ok(shape.querySelector(".jn-ft-ends"));
    assert.ok(shape.querySelector('[data-jn-link-color-field="secondaryColor"]'));
    const pattern = shape.querySelector(".jn-ft-pattern");
    pattern.value = "interrupted";
    change(pattern);
    assert.equal(writes.at(-1).fields.pattern, "interrupted");
    assert.deepEqual(writes.at(-1).fields.color, { type: "literal", value: "#112233" },
      "changing Shape keeps the Thread dye");
  } finally {
    cleanup(canvas);
  }
});
