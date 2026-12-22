/**
 * Stage 5a selected-note controls.
 *
 * The right-edge column offers nine direct controls in a fixed order; Add image lives on the
 * card itself. Cosmetic controls support multi-note selection with mixed state, Auto freezes
 * per note, Effects keeps its open popover and scroll/focus across writes, and Save as preset
 * is single-note only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const { createRegistry } = await import("../scripts/appearance/registry.mjs");
const { installGeneratedBuiltins } = await import("../scripts/appearance/builtins.mjs");

const t = key => key;
const literal = value => ({ type: "literal", value });

const registry = createRegistry();
installGeneratedBuiltins(registry);
registry.register({
  schemaVersion: 1,
  id: "ext:custom-renderer",
  provider: "ext",
  kind: "note-renderer",
  label: "Custom card",
  labelKey: null,
  preview: null,
  defaults: { sizing: { widths: [240, 320], minHeight: 130, padding: 20 } },
  renderer: {
    apiVersion: 1,
    supports: () => true,
    detect: () => true,
    render: ({ renderMarkdown }) => ({ html: renderMarkdown("custom"), measureKey: "custom" })
  }
});

const facade = {
  definitions: {
    list: options => registry.list(options),
    get: (kind, id) => registry.get(kind, id)
  }
};

function appearance(overrides = {}) {
  return {
    rendererId: "journalinator:auto",
    autoRenderers: ["ext:custom-renderer", "journalinator:plain"],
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
      tilt: { enabled: true, seed: 42, amplitude: 2 },
      shadow: {
        definitionId: "journalinator:shadow-paper",
        layers: [{ x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 }]
      }
    },
    ...overrides
  };
}

function note(id) {
  return { _id: id, system: { layout: "plain", skin: { paper: "amber", font: "default" } } };
}

function applyPatch(target, patch) {
  const value = patch?.note ?? {};
  if (value.rendererId !== undefined) target.rendererId = value.rendererId;
  if (value.autoRenderers !== undefined) target.autoRenderers = [...value.autoRenderers];
  if (value.material) {
    target.material = { ...target.material, ...value.material };
    for (const key of ["color", "ink"]) {
      const color = value.material[key];
      if (color?.type === "literal") target.material[key] = color.value;
    }
  }
  if (value.effects?.edge) {
    target.effects.edge = {
      ...target.effects.edge,
      ...value.effects.edge,
      shape: value.effects.edge.definitionId === "journalinator:edge-torn"
        ? "torn"
        : "rectangle"
    };
  }
  if (value.effects?.tilt) target.effects.tilt = { ...target.effects.tilt, ...value.effects.tilt };
  if (value.effects?.shadow) {
    target.effects.shadow = { ...target.effects.shadow, ...value.effects.shadow };
  }
}

function makeBar({
  notes, values, canonical = true, lockedIds = [], readOnly = false,
  effective = null, stored = true, onPreset = null, onDelete = null,
  onHistory = null, onImage = null, onStamp = null
} = {}) {
  const calls = [];
  const rendererBatches = [];
  const presets = [];
  const actions = { delete: [], history: [], image: [], stamp: [] };
  const layerButton = document.createElement("button");
  layerButton.type = "button";
  layerButton.className = "jn-note-control";
  layerButton.dataset.action = "layer";
  layerButton.dataset.label = "Layer";
  layerButton.setAttribute("aria-haspopup", "dialog");
  const layerPopover = document.createElement("div");
  layerPopover.className = "jn-note-popover jn-note-layer-panel";
  layerPopover.hidden = true;
  const layerController = {
    button: layerButton,
    element: layerPopover,
    updateControl() {
      layerButton.disabled = readOnly || lockedIds.length > 0;
      const reason = readOnly ? "Read-only: controls are disabled."
        : lockedIds.length ? "A note in this selection is being edited." : "";
      layerButton.title = reason ? `Layer — ${reason}` : "Layer";
      layerButton.setAttribute("aria-label", layerButton.title);
    },
    close() {}
  };
  const appearances = values ?? new Map(notes.map(item => [item._id, appearance()]));
  const bar = createSelectionBar({
    t,
    layerController,
    ...(canonical ? {
      appearance: facade,
      resolveNoteAppearance: id => appearances.get(id) ?? null,
      onUpdateNoteAppearance: (ids, patch, context) => {
        if (readOnly || lockedIds.length) return false;
        calls.push({ ids: [...ids], patch, context });
        for (const id of ids) {
          const value = appearances.get(id);
          if (value) applyPatch(value, patch);
        }
        return true;
      },
      resolveEffectiveRendererId: effective ?? (() => null),
      onSetNoteRenderers: entries => {
        rendererBatches.push(entries.map(entry => ({ ...entry })));
        return true;
      },
      onSaveNotePreset: async (ids, label) => {
        presets.push({ ids: [...ids], label });
        return onPreset ? onPreset(ids, label) : { ok: true };
      },
      hasStoredNoteAppearance: () => stored
    } : {}),
    onDelete: ids => { actions.delete.push([...ids]); onDelete?.(ids); },
    onHistory: id => { actions.history.push(id); onHistory?.(id); },
    onAddImage: ids => { actions.image.push([...ids]); onImage?.(ids); },
    onStamp: ids => { actions.stamp.push([...ids]); onStamp?.(ids); }
  });
  document.body.append(bar.element);
  bar.update({ notes, lockedIds, readOnly });
  return { bar, calls, appearances, rendererBatches, presets, actions };
}

const click = (node, type = "click") => node.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
const input = (node, value, type = "input") => {
  node.value = String(value);
  node.dispatchEvent(new dom.window.Event(type, { bubbles: true, cancelable: true }));
};
const change = (node, value) => input(node, value, "change");
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const q = (bar, selector) => bar.element.querySelector(selector);
const controls = bar => [...bar.element.querySelectorAll(
  ":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control"
)].map(button => button.dataset.action);

test("stock notes hide Auto/Type while keeping the direct visual control order", () => {
  const item = note("ControlsOrder");
  const { bar } = makeBar({ notes: [item] });
  assert.deepEqual(controls(bar), [
    "material", "text", "effects", "layer", "preset", "stamp", "send", "history", "delete"
  ]);
  for (const gone of ["auto", "type", "edit", "appearance", "more", "copy", "image"]) {
    assert.equal(bar.element.querySelector(`[data-action="${gone}"]`), null,
      `${gone} is not in the column`);
  }
  assert.equal(bar.element.querySelector(".jn-selection-appearance"), null);
  assert.equal(bar.element.querySelector(".jn-selection-more"), null);
  assert.equal(bar.element.querySelector(".jn-note-default-editor"), null, "no detached studio");
  assert.equal(bar.element.querySelector(".jn-ap-note-type-card"), null, "no renderer type grid");

  assert.equal(q(bar, '[data-action="layer"]').getAttribute("aria-haspopup"), "dialog");
  for (const button of bar.element.querySelectorAll(".jn-note-control")) {
    assert.ok(button.getAttribute("aria-label"), "every control has an accessible name");
    assert.ok(button.getAttribute("title"), "every control has a visible tooltip");
  }
  assert.equal(q(bar, '[data-action="material"]').getAttribute("aria-haspopup"), "dialog");
  assert.equal(q(bar, '[data-action="text"]').getAttribute("aria-haspopup"), "dialog");
  assert.equal(q(bar, '[data-action="effects"]').getAttribute("aria-haspopup"), "dialog");
  bar.element.remove();
});

test("custom renderer notes keep Auto and Type controls", () => {
  const item = note("ControlsCustomRenderer");
  const values = new Map([[item._id, appearance({ rendererId: "ext:custom-renderer" })]]);
  const { bar } = makeBar({ notes: [item], values, effective: () => "ext:custom-renderer" });
  try {
    assert.deepEqual(controls(bar), [
      "auto", "type", "material", "text", "effects", "layer", "preset",
      "stamp", "send", "history", "delete"
    ]);
    const auto = q(bar, '[data-action="auto"]');
    assert.equal(auto.getAttribute("aria-pressed"), "false", "manual custom renderer turns Auto off");
    assert.ok(auto.querySelector("i.fa-bolt"), "Auto is a bolt button in the column");
    assert.equal(q(bar, '[data-action="type"]').getAttribute("aria-haspopup"), "dialog");
    click(q(bar, '[data-action="type"]'));
    assert.ok(q(bar, '.jn-note-type-choice[data-renderer-id="ext:custom-renderer"]'));
    assert.ok(q(bar, '.jn-note-type-choice[data-renderer-id="journalinator:plain"]'));
    assert.equal(q(bar, '.jn-note-type-choice[data-renderer-id="journalinator:document"]'), null);
    assert.equal(q(bar, '.jn-note-type-choice[data-renderer-id="journalinator:profile"]'), null);
  } finally { bar.element.remove(); }
});

test("Auto on writes canonical auto for custom notes; off freezes each effective renderer per note", async () => {
  const a = note("ControlsAutoA");
  const b = note("ControlsAutoB");
  const values = new Map([
    [a._id, appearance({ rendererId: "ext:custom-renderer" })],
    [b._id, appearance({ rendererId: "ext:custom-renderer" })]
  ]);
  const { bar, rendererBatches, calls } = makeBar({
    notes: [a, b], values, effective: () => "ext:custom-renderer"
  });
  const auto = q(bar, '[data-action="auto"]');
  assert.equal(auto.getAttribute("aria-pressed"), "false", "all explicit renderers is off");
  assert.equal(auto.dataset.mixed, "false");

  click(auto);
  await tick();
  assert.deepEqual(rendererBatches.at(-1), [
    { noteId: a._id, rendererId: "journalinator:auto" },
    { noteId: b._id, rendererId: "journalinator:auto" }
  ], "Auto on writes canonical auto for every selected note");
  assert.equal(calls.length, 0, "Auto on does not rewrite note bodies or other appearance");

  values.get(a._id).rendererId = "journalinator:auto";
  values.get(b._id).rendererId = "journalinator:auto";
  bar.invalidateAppearance();
  bar.update({ notes: [a, b] });
  assert.equal(auto.getAttribute("aria-pressed"), "true");

  // Freeze is per note: each effective renderer comes from the canonical render callback.
  const frozen = new Map([[a._id, "ext:custom-renderer"], [b._id, "journalinator:plain"]]);
  const next = makeBar({
    notes: [a, b],
    values,
    effective: id => frozen.get(id)
  });
  click(q(next.bar, '[data-action="auto"]'));
  await tick();
  assert.deepEqual(next.rendererBatches.at(-1), [
    { noteId: a._id, rendererId: "ext:custom-renderer" },
    { noteId: b._id, rendererId: "journalinator:plain" }
  ], "Auto off freezes each note's current effective renderer");
  assert.equal(next.calls.length, 0);
  next.bar.element.remove();
  bar.element.remove();
});

test("mixed Auto is explicit and a mixed selection turns Auto on for all notes", async () => {
  const a = note("ControlsAutoMixedA");
  const b = note("ControlsAutoMixedB");
  const values = new Map([
    [a._id, appearance({ rendererId: "journalinator:auto" })],
    [b._id, appearance({ rendererId: "ext:custom-renderer" })]
  ]);
  const { bar, rendererBatches } = makeBar({ notes: [a, b], values });
  const auto = q(bar, '[data-action="auto"]');
  assert.equal(auto.dataset.mixed, "true");
  assert.equal(auto.classList.contains("is-mixed"), true);
  assert.equal(auto.getAttribute("aria-pressed"), "false");
  click(auto);
  await tick();
  assert.deepEqual(rendererBatches.at(-1).map(entry => entry.rendererId),
    ["journalinator:auto", "journalinator:auto"]);
  bar.element.remove();
});

test("material popover lists named choices, unavailable diagnostics and mixed state", () => {
  const a = note("ControlsMaterialA");
  const b = note("ControlsMaterialB");
  const missing = appearance({
    material: { ...appearance().material, definitionId: "ext:missing-material" }
  });
  const { bar, calls } = makeBar({
    notes: [a],
    values: new Map([[a._id, missing]])
  });
  click(q(bar, '[data-action="material"]'));
  assert.equal(q(bar, ".jn-note-material-panel").hidden, false);
  const cards = [...bar.element.querySelectorAll(".jn-ap-note-material-card")];
  assert.ok(cards.length >= 4, "registered materials plus the unavailable saved row");
  for (const card of cards.slice(0, 3)) {
    assert.equal(card.querySelector(".jn-note-material-preview"), null, "the note itself is the material preview");
    assert.ok(card.querySelector(".jn-note-material-name")?.textContent);
    assert.ok(card.querySelector(".jn-check"), "each row has a check marker");
  }
  const unavailable = bar.element.querySelector(
    '.jn-ap-note-material-unavailable[data-material-id="ext:missing-material"]');
  assert.ok(unavailable, "saved-but-unavailable material retains its ID");
  assert.match(unavailable.textContent, /unavailable/i);
  assert.equal(unavailable.disabled, true);

  const parchment = bar.element.querySelector(
    '[data-material-id="journalinator:paper-parchment"]');
  click(parchment);
  const patch = calls.at(-1).patch.note.material;
  assert.equal(patch.definitionId, "journalinator:paper-parchment");
  assert.equal(patch.color.type, "literal");
  assert.equal(patch.font, undefined, "material does not overwrite the independent font");
  assert.equal(patch.ink, undefined, "material does not overwrite the independent ink");
  bar.element.remove();

  const mixed = makeBar({
    notes: [a, b],
    values: new Map([
      [a._id, appearance()],
      [b._id, appearance({
        material: { ...appearance().material, definitionId: "journalinator:paper-parchment" }
      })]
    ])
  });
  click(q(mixed.bar, '[data-action="material"]'));
  assert.equal(q(mixed.bar, ".jn-note-material-list").dataset.mixed, "true");
  assert.equal(q(mixed.bar, ".jn-note-material-panel .jn-note-popover-mixed").hidden, false);
  assert.equal(mixed.bar.element.querySelectorAll(".jn-ap-note-material-card.is-selected").length, 0);
  click(mixed.bar.element.querySelector('[data-material-id="journalinator:paper-cream"]'));
  assert.deepEqual(mixed.calls.at(-1).ids, [a._id, b._id], "mixed material applies to all notes");
  mixed.bar.element.remove();
});

test("text popover uses full-width font samples and an ink well in the same panel", async () => {
  const item = note("ControlsText");
  const { bar, calls } = makeBar({ notes: [item] });
  click(q(bar, '[data-action="text"]'));
  assert.equal(q(bar, ".jn-note-text-panel").querySelector("details"), null,
    "dedicated Text controls are available without expanding an accordion");
  const panel = q(bar, ".jn-note-text-panel");
  assert.equal(panel.hidden, false);
  const fonts = [...bar.element.querySelectorAll(".jn-ap-note-font-choice")];
  assert.equal(fonts.length, 4);
  for (const font of fonts) {
    assert.ok(font.querySelector(".jn-note-font-sample")?.textContent === "Aa");
    assert.ok(font.querySelector(".jn-note-font-name")?.textContent);
    assert.ok(font.querySelector(".jn-check"));
  }
  const serif = bar.element.querySelector('.jn-ap-note-font-choice[data-font="serif"]');
  assert.match(serif.querySelector(".jn-note-font-sample").style.fontFamily, /--jn-sc-font/);
  assert.equal(serif.getAttribute("aria-checked"), "false");
  click(serif);
  assert.deepEqual(calls.at(-1).patch.note.material, { font: "serif" });
  bar.invalidateAppearance();
  bar.update({ notes: [item] });
  assert.equal(bar.element.querySelector(
    '.jn-ap-note-font-choice[data-font="default"]').getAttribute("aria-checked"), "false");
  assert.equal(bar.element.querySelector(
    '.jn-ap-note-font-choice[data-font="serif"]').getAttribute("aria-checked"), "true");

  const native = q(bar, ".jn-ap-note-ink-native");
  input(native, "#123456");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(calls.at(-1).patch.note.material.ink, literal("#123456"));
  assert.equal(q(bar, ".jn-note-ink-label").textContent, "Ink");
  const hex = q(bar, ".jn-ap-note-ink-hex");
  change(hex, "#abcdef");
  assert.deepEqual(calls.at(-1).patch.note.material.ink, literal("#abcdef"));
  bar.element.remove();

  const mixed = makeBar({
    notes: [note("ControlsTextA"), note("ControlsTextB")],
    values: new Map([
      ["ControlsTextA", appearance()],
      ["ControlsTextB", appearance({
        material: { ...appearance().material, font: "serif", ink: "#112233" }
      })]
    ])
  });
  click(q(mixed.bar, '[data-action="text"]'));
  assert.equal(q(mixed.bar, ".jn-note-font-list").dataset.mixed, "true");
  assert.equal(q(mixed.bar, ".jn-note-text-panel .jn-note-popover-mixed").hidden, false);
  assert.equal(q(mixed.bar, ".jn-ap-note-ink-hex").placeholder, "Mixed");
  click(mixed.bar.element.querySelector('.jn-ap-note-font-choice[data-font="handwritten"]'));
  assert.deepEqual(mixed.calls.at(-1).ids, ["ControlsTextA", "ControlsTextB"]);
  mixed.bar.element.remove();
});

test("effects popover keeps open, scroll, focus, slider identity and value across rerender", async () => {
  const item = note("ControlsEffects");
  const notes = [item];
  const { bar, calls } = makeBar({ notes });
  const button = q(bar, ".jn-ap-note-effects-button");
  const popover = q(bar, ".jn-ap-note-effects-popover");
  click(button);
  assert.equal(popover.hidden, false);
  const body = q(bar, ".jn-note-effects-body");
  body.scrollTop = 120;
  const scale = q(bar, ".jn-ap-note-texture-scale");
  scale.focus();
  assert.equal(document.activeElement, scale);
  const identity = scale;

  input(scale, "2");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(calls.at(-1).patch.note.material.texture, { scale: 2 });
  bar.update({ notes });

  assert.equal(popover.hidden, false, "Effects stays open");
  assert.equal(q(bar, ".jn-note-effects-body"), body, "the scroll container is not rebuilt");
  assert.equal(body.scrollTop, 120, "content scroll offset survives");
  assert.equal(document.activeElement, identity, "the active slider keeps focus");
  assert.equal(q(bar, ".jn-ap-note-texture-scale"), identity);
  assert.equal(identity.value, "2");
  assert.equal(q(bar, ".jn-ap-note-value").textContent, "2", "the numeric readout updates");
  assert.ok(q(bar, ".jn-ap-note-texture"));
  assert.ok(q(bar, ".jn-ap-note-torn"));
  assert.ok(q(bar, ".jn-ap-note-tilt"));
  assert.ok(q(bar, ".jn-ap-note-shadow"));

  const seedBefore = Number(q(bar, ".jn-ap-note-tilt-seed").dataset.seed);
  click(q(bar, ".jn-ap-note-tilt-reroll"));
  assert.ok(Number.isInteger(calls.at(-1).patch.note.effects.tilt.seed));
  assert.notEqual(calls.at(-1).patch.note.effects.tilt.seed, seedBefore);
  bar.element.remove();
});

test("single-note actions disable on multi-selection while Delete keeps the batch", () => {
  const a = note("ControlsSingleA");
  const b = note("ControlsSingleB");
  const { bar, actions } = makeBar({ notes: [a, b] });
  for (const action of ["stamp", "history", "preset"]) {
    assert.equal(q(bar, `[data-action="${action}"]`).disabled, true, `${action} is single-note only`);
    assert.match(q(bar, `[data-action="${action}"]`).getAttribute("title"), /Select one note/);
  }
  assert.equal(q(bar, '[data-action="delete"]').disabled, false);
  assert.equal(q(bar, '[data-action="auto"]'), null);
  assert.equal(q(bar, '[data-action="type"]'), null);
  assert.equal(q(bar, '[data-action="material"]').disabled, false);
  assert.equal(q(bar, '[data-action="text"]').disabled, false);
  assert.equal(q(bar, '[data-action="effects"]').disabled, false);
  click(q(bar, '[data-action="delete"]'));
  assert.deepEqual(actions.delete.at(-1), [a._id, b._id], "Delete keeps multi-note confirmation");
  bar.element.remove();
});

test("a locked note blocks the whole cosmetic batch and all direct actions", () => {
  const a = note("ControlsLockedA");
  const b = note("ControlsLockedB");
  const values = new Map([[a._id, appearance()], [b._id, appearance()]]);
  const { bar, calls } = makeBar({ notes: [a, b], values });
  click(q(bar, '[data-action="material"]'));
  const parchment = bar.element.querySelector(
    '[data-material-id="journalinator:paper-parchment"]');
  const before = calls.length;

  bar.update({ notes: [a, b], lockedIds: [b._id] });
  for (const action of ["text", "material", "effects", "preset", "stamp", "send", "history", "delete"]) {
    assert.equal(q(bar, `[data-action="${action}"]`).disabled, true, `${action} is blocked`);
    assert.match(q(bar, `[data-action="${action}"]`).getAttribute("title"), /being edited/);
  }
  assert.equal(q(bar, '[data-action="auto"]'), null);
  assert.equal(q(bar, '[data-action="type"]'), null);
  assert.equal(q(bar, ".jn-selection-notice").hidden, false);
  click(parchment);
  assert.equal(calls.length, before, "the unlocked note is not styled alone");
  assert.equal(bar.element.querySelectorAll(".jn-ap-note-material-card.is-selected").length, 1);
  assert.ok(bar.element.querySelector(
    '.jn-ap-note-material-card[data-material-id="journalinator:paper-amber"]').classList.contains("is-selected"));
  bar.element.remove();
});

test("Save as preset uses inline fields, calls the JournalApp callback and keeps the note selected", async () => {
  const item = note("ControlsPreset");
  const previous = globalThis.foundry;
  globalThis.foundry = {
    applications: { api: { DialogV2: { prompt: async () => "  Tavern look  " } } }
  };
  try {
    const { bar, presets } = makeBar({ notes: [item], onPreset: async () => ({ ok: true }) });
    const preset = q(bar, '[data-action="preset"]');
    assert.equal(preset.disabled, false);
    click(preset);
    assert.equal(q(bar, ".jn-note-preset-panel").hidden, false);
    q(bar, ".jn-note-preset-name").value = "  Tavern look  ";
    click(q(bar, ".jn-note-preset-save"));
    await tick();
    assert.deepEqual(presets.at(-1), { ids: [item._id], label: "Tavern look" });
    assert.equal(q(bar, ".jn-selection-feedback").hidden, false);
    assert.match(q(bar, ".jn-selection-feedback").textContent, /saved/i);
    assert.equal(bar.element.hidden, false, "selection is not closed");
    bar.element.remove();

    const unavailable = makeBar({ notes: [item], stored: false });
    assert.equal(q(unavailable.bar, '[data-action="preset"]').disabled, true);
    assert.match(q(unavailable.bar, '[data-action="preset"]').getAttribute("title"),
      /no saved appearance/i);
    unavailable.bar.element.remove();

    const failed = makeBar({ notes: [item], onPreset: async () => ({ ok: false }) });
    click(q(failed.bar, '[data-action="preset"]'));
    q(failed.bar, ".jn-note-preset-name").value = "Failed look";
    click(q(failed.bar, ".jn-note-preset-save"));
    await tick();
    assert.match(q(failed.bar, ".jn-selection-feedback").textContent, /could not be saved/i);
    failed.bar.element.remove();
  } finally {
    if (previous === undefined) delete globalThis.foundry;
    else globalThis.foundry = previous;
  }
});

test("a rerender preserves an open material popover and its content scroll", () => {
  const item = note("ControlsOpen");
  const notes = [item];
  const { bar } = makeBar({ notes });
  click(q(bar, '[data-action="material"]'));
  const popover = q(bar, ".jn-note-material-panel");
  q(bar, ".jn-note-material-list").scrollTop = 48;
  bar.update({ notes });
  assert.equal(popover.hidden, false);
  assert.equal(q(bar, ".jn-note-material-list").scrollTop, 48);
  const escape = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true });
  document.dispatchEvent(escape);
  assert.equal(popover.hidden, true);
  assert.equal(document.activeElement, q(bar, '[data-action="material"]'),
    "Escape restores focus to the trigger");
  bar.element.remove();
});

test("without canonical callbacks the cosmetic controls stay disabled with a reason", () => {
  const item = note("ControlsUnavailable");
  const bar = createSelectionBar({ t });
  document.body.append(bar.element);
  bar.update({ notes: [item] });
  assert.deepEqual(controls(bar), [
    "material", "text", "effects", "preset", "stamp", "send", "history", "delete"
  ]);
  for (const action of ["material", "text", "effects"]) {
    assert.equal(q(bar, `[data-action="${action}"]`).disabled, true);
    assert.match(q(bar, `[data-action="${action}"]`).getAttribute("title"), /Appearance is unavailable/);
  }
  assert.equal(q(bar, '[data-action="auto"]'), null);
  assert.equal(q(bar, '[data-action="type"]'), null);
  bar.element.remove();
});

test("manual custom renderer choices persist and never write Markdown", () => {
  const item = note("RenderingPersistent");
  item.system.body = "# Exact  \n\n![portrait](portrait.png)\n\n- [ ] **raw**\n";
  const original = item.system.body;
  let rendered = "ext:custom-renderer";
  const values = new Map([[item._id, appearance({ rendererId: "journalinator:auto" })]]);
  const first = makeBar({ notes: [item], values, effective: () => rendered });
  try {
    assert.match(q(first.bar, ".jn-renderer-status").textContent, /Custom card/);
    click(q(first.bar, '[data-action="type"]'));
    assert.ok(q(first.bar, ".jn-note-type-panel").hidden === false);
    assert.equal(q(first.bar, '[data-action="auto"]').querySelector("i.fa-bolt") !== null, true,
      "Auto stays a separate bolt toggle");
    click(q(first.bar, '[data-renderer-id="ext:custom-renderer"]'));
    rendered = "ext:custom-renderer";
    first.bar.invalidateAppearance().update({ notes: [item] });
    assert.equal(values.get(item._id).rendererId, "ext:custom-renderer");
    assert.equal(item.system.body, original);
    assert.equal(q(first.bar, '[data-action="auto"]').getAttribute("aria-pressed"), "false");
    assert.equal(q(first.bar, '[data-renderer-id="ext:custom-renderer"]').getAttribute("aria-checked"), "true");
    click(q(first.bar, '[data-renderer-id="journalinator:plain"]'));
    rendered = "journalinator:plain";
    first.bar.invalidateAppearance().update({ notes: [item] });
    assert.equal(values.get(item._id).rendererId, "journalinator:plain");
    assert.equal(item.system.body, original);
    assert.equal(q(first.bar, '[data-action="auto"]'), null,
      "switching back to a stock renderer retires Auto/Type");
    assert.equal(q(first.bar, '[data-action="type"]'), null);
    assert.ok(first.calls.every(call => Object.keys(call.patch.note).join() === "rendererId"));
  } finally { first.bar.element.remove(); }
  values.set(item._id, appearance({ rendererId: "ext:custom-renderer" }));
  rendered = "ext:custom-renderer";
  const reopened = makeBar({ notes: [item], values, effective: () => rendered });
  try {
    click(q(reopened.bar, '[data-action="type"]'));
    assert.equal(q(reopened.bar, '[data-renderer-id="ext:custom-renderer"]').getAttribute("aria-checked"), "true");
    assert.equal(q(reopened.bar, '[data-action="auto"]').getAttribute("aria-pressed"), "false");
    assert.equal(item.system.body, original);
  } finally { reopened.bar.element.remove(); }
});

test("disabled Effects keep their names and toggles while long enabled Effects retain all controls", () => {
  const item = note("EffectsCompact");
  const disabled = appearance({ effects: { edge: { definitionId: "journalinator:edge-rectangle", amount: 0 },
    tilt: { enabled: false, amplitude: 2, seed: 1 }, shadow: { definitionId: "journalinator:shadow-none" } } });
  const values = new Map([[item._id, disabled]]);
  const { bar } = makeBar({ notes: [item], values });
  try {
    click(q(bar, '[data-action="effects"]'));
    for (const group of bar.element.querySelectorAll(".jn-ap-note-effect")) {
      assert.equal(group.classList.contains("is-disabled"), true);
      assert.ok(group.querySelector(".jn-ap-note-effect-title").textContent);
      assert.ok(group.querySelector('input[type="checkbox"]'));
    }
    values.set(item._id, appearance({ material: { ...appearance().material, texture: {
      enabled: true, definitionId: "journalinator:noise-paper", scale: 2, strength: 1 } }, effects: {
      edge: { definitionId: "journalinator:edge-torn", shape: "torn", amount: .1 },
      tilt: { enabled: true, amplitude: 10, seed: 1 }, shadow: { definitionId: "journalinator:shadow-paper" } } }));
    bar.invalidateAppearance().update({ notes: [item] });
    assert.equal(bar.element.querySelectorAll(".jn-ap-note-effect.is-disabled").length, 0);
    assert.equal(bar.element.querySelectorAll('.jn-note-effects-body input[type="range"]').length, 4);
    assert.equal(bar.element.querySelector(".jn-ap-note-effects-done"), null);
  } finally { bar.element.remove(); }
});


test("Effects warning belongs only to its openable menu and opening changes no data", () => {
  const item = note("EffectsCaution");
  const { bar, calls } = makeBar({ notes: [item] });
  const trigger = q(bar, '[data-action="effects"]');
  assert.equal(trigger.disabled, false);
  click(trigger);
  const menu = q(bar, ".jn-note-effects-panel");
  assert.equal(menu.hidden, false);
  const warning = q(bar, ".jn-effects-warning");
  assert.equal(warning.parentElement, menu);
  assert.equal(warning.textContent, "Caution, unfinished part");
  assert.equal(bar.element.querySelectorAll(".jn-effects-warning").length, 1);
  assert.equal(calls.length, 0, "opening Effects is read-only");
  const toggle = menu.querySelector('input[type="checkbox"]');
  assert.ok(toggle);
  assert.equal(toggle.disabled, false, "the warning leaves effect settings available");
  toggle.checked = !toggle.checked;
  toggle.dispatchEvent(new Event("change", { bubbles: true }));
  assert.ok(calls.length > 0, "effect controls remain usable");
  click(q(bar, '[data-action="text"]'));
  assert.equal(menu.hidden, true);
  assert.equal(q(bar, ".jn-note-text-panel .jn-effects-warning"), null);
  bar.element.remove();
});

test("Type shows the common effective custom renderer, keeps Mixed truthful, and never duplicates Auto", () => {
  const a = note("TypeEffectiveA");
  const b = note("TypeEffectiveB");
  const values = new Map([
    [a._id, appearance({ rendererId: "journalinator:auto" })],
    [b._id, appearance({ rendererId: "journalinator:auto" })]
  ]);
  const effective = new Map([
    [a._id, "ext:custom-renderer"], [b._id, "ext:custom-renderer"]
  ]);
  const { bar } = makeBar({ notes: [a, b], values, effective: id => effective.get(id) });
  const type = q(bar, '[data-action="type"]');
  const auto = q(bar, '[data-action="auto"]');
  try {
    assert.equal(auto.getAttribute("aria-pressed"), "true");
    assert.match(type.getAttribute("aria-label"), /Custom card/);
    assert.equal(q(bar, ".jn-note-type-choice[data-renderer-id='ext:custom-renderer']")
      .getAttribute("aria-checked"), "true");
    assert.ok(q(bar, ".jn-note-type-choice[data-renderer-id='ext:custom-renderer'] .jn-note-type-auto"),
      "the effective row is tagged as Auto, not duplicated as an Auto option");
    assert.equal(q(bar, '.jn-note-type-choice[data-renderer-id="journalinator:auto"]'), null,
      "Auto is controlled only by its direct toggle");

    effective.set(b._id, "journalinator:plain");
    bar.setAppearance(facade);
    assert.match(type.getAttribute("aria-label"), /Mixed/);
    assert.equal(type.classList.contains("is-mixed"), true);
    assert.equal(bar.element.querySelectorAll(".jn-note-type-choice.is-selected").length, 0,
      "differing effective types have no asserted selection");
    assert.equal(auto.getAttribute("aria-pressed"), "true",
      "Auto keeps its own independent all-on state");
  } finally { bar.element.remove(); }
});

test("freezing Auto fails atomically when any effective renderer is unresolved", async () => {
  const a = note("AutoUnresolvedA");
  const b = note("AutoUnresolvedB");
  const values = new Map([
    [a._id, appearance({ rendererId: "journalinator:auto" })],
    [b._id, appearance({ rendererId: "journalinator:auto" })]
  ]);
  const effective = new Map([[a._id, "ext:custom-renderer"], [b._id, null]]);
  const { bar, rendererBatches, calls } = makeBar({
    notes: [a, b], values, effective: id => effective.get(id)
  });
  try {
    click(q(bar, '[data-action="auto"]'));
    await tick();
    assert.equal(rendererBatches.length, 0, "no partial renderer batch is written");
    assert.equal(calls.length, 0);
    assert.equal(q(bar, ".jn-selection-feedback").hidden, false);
    assert.match(q(bar, ".jn-selection-feedback").textContent, /could not be changed/i);
    assert.equal(q(bar, '[data-action="auto"]').getAttribute("aria-pressed"), "true",
      "the failed freeze leaves every note on Auto");
  } finally { bar.element.remove(); }
});
