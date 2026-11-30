/**
 * Stage 6 selected-note appearance controls.
 *
 * Canonical controls replace the legacy paper/font/torn/background rows only when the host
 * supplies resolve/update callbacks. Selection is immediate, multi-note writes all selected
 * IDs, mixed values stay visible and missing stored IDs are retained as diagnostics.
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

function makeBar({ notes, values, canonical = true } = {}) {
  const calls = [];
  const appearances = values ?? new Map(notes.map(item => [item._id, appearance()]));
  const bar = createSelectionBar({
    t,
    ...(canonical ? {
      appearance: facade,
      resolveNoteAppearance: id => appearances.get(id) ?? null,
      onUpdateNoteAppearance: (ids, patch, context) => {
        calls.push({ ids: [...ids], patch, context });
        for (const id of ids) {
          const value = appearances.get(id);
          if (value) applyPatch(value, patch);
        }
      }
    } : {})
  });
  document.body.append(bar.element);
  bar.update({ notes });
  return { bar, calls, appearances };
}

const click = (node, type = "click") => node.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
const input = (node, value, type = "input") => {
  node.value = String(value);
  node.dispatchEvent(new dom.window.Event(type, { bubbles: true, cancelable: true }));
};
const change = (node, value) => input(node, value, "change");

const q = (bar, selector) => bar.element.querySelector(selector);

test("type grid lists registered renderers with previews, unavailable rows and Auto ordering", () => {
  const item = note("ControlsType");
  const { bar, calls, appearances } = makeBar({ notes: [item] });

  const cards = [...bar.element.querySelectorAll(".jn-ap-note-type-card")];
  assert.ok(cards.length >= 5, "every registered renderer is listed");
  assert.ok(cards.some(card => card.dataset.rendererId === "ext:custom-renderer"));
  for (const card of cards) {
    assert.ok(card.querySelector(".jn-ap-note-type-preview"), "each card has a structural preview");
    assert.ok(card.querySelector(".jn-ap-note-type-name")?.textContent);
    assert.ok(card.querySelector(".jn-ap-note-type-description")?.textContent);
  }
  const autoCard = bar.element.querySelector('.jn-ap-note-type-card[data-renderer-id="journalinator:auto"]');
  click(autoCard);
  assert.equal(q(bar, ".jn-ap-note-type-panel").hidden, false, "Auto expands the preview panel");
  assert.equal(q(bar, ".jn-ap-note-type-button").getAttribute("aria-expanded"), "true");

  const rows = [...bar.element.querySelectorAll(".jn-ap-note-auto-row")];
  assert.equal(rows[0].dataset.rendererId, "ext:custom-renderer", "stored order is priority");
  assert.equal(rows[1].dataset.rendererId, "journalinator:plain");
  const profileRow = bar.element.querySelector('.jn-ap-note-auto-row[data-renderer-id="journalinator:profile"]');
  const profileCheck = profileRow.querySelector(".jn-ap-note-auto-check");
  profileCheck.checked = true;
  change(profileCheck);
  assert.deepEqual(calls.at(-1).patch.note.autoRenderers.at(-1), "journalinator:profile",
    "checking appends the renderer to priority order");
  assert.deepEqual(calls.at(-1).ids, [item._id]);

  const firstUp = rows[0].querySelector(".jn-ap-note-auto-up");
  const firstDown = rows[0].querySelector(".jn-ap-note-auto-down");
  assert.equal(firstUp.disabled, true, "first enabled renderer cannot move up");
  click(firstDown);
  assert.deepEqual(calls.at(-1).patch.note.autoRenderers,
    ["journalinator:plain", "ext:custom-renderer"], "down swaps priority");

  appearances.get(item._id).rendererId = "ext:missing-renderer";
  bar.update({ notes: [item] });
  const missing = bar.element.querySelector('.jn-ap-note-type-unavailable[data-renderer-id="ext:missing-renderer"]');
  assert.ok(missing, "an unavailable saved renderer keeps a diagnostic card");
  assert.match(missing.textContent, /unavailable/i);

  bar.element.remove();
});

test("material cards, ink well, independent font samples and no note image/preset controls", () => {
  const item = note("ControlsMaterial");
  const { bar, calls, appearances } = makeBar({ notes: [item] });
  const materialCards = [...bar.element.querySelectorAll(".jn-ap-note-material-card")];
  assert.ok(materialCards.length >= 3, "paper material cards are listed");
  const parchment = bar.element.querySelector('.jn-ap-note-material-card[data-material-id="journalinator:paper-parchment"]');
  assert.ok(parchment.querySelector(".jn-ap-note-material-swatch"));
  click(parchment);
  const materialPatch = calls.at(-1).patch.note.material;
  assert.equal(materialPatch.definitionId, "journalinator:paper-parchment");
  assert.equal(materialPatch.color.type, "literal");
  assert.equal(materialPatch.font, "default", "choosing paper preserves the chosen font");
  assert.equal(materialPatch.ink.type, "literal", "choosing paper preserves the chosen ink");

  const native = q(bar, ".jn-ap-note-ink-native");
  assert.equal(native.type, "color");
  input(native, "#123456");
  assert.deepEqual(calls.at(-1).patch.note.material.ink, literal("#123456"),
    "the native picker writes literal ink");
  const hex = q(bar, ".jn-ap-note-ink-hex");
  change(hex, "#abcdef");
  assert.deepEqual(calls.at(-1).patch.note.material.ink, literal("#abcdef"),
    "the hex field writes literal ink");
  const swatch = q(bar, ".jn-ap-note-ink-swatch");
  assert.ok(swatch, "built-in registry swatches are offered");
  click(swatch);
  assert.equal(calls.at(-1).patch.note.material.ink.type, "literal");

  const fonts = [...bar.element.querySelectorAll(".jn-ap-note-font-choice")];
  assert.equal(fonts.length, 4);
  const serif = bar.element.querySelector('.jn-ap-note-font-choice[data-font="serif"]');
  assert.match(serif.querySelector(".jn-ap-note-font-sample").style.fontFamily, /--jn-sc-font/);
  click(serif);
  assert.deepEqual(calls.at(-1).patch.note.material, { font: "serif" },
    "font selection does not reset material definition");

  assert.equal(bar.element.querySelector('input[type="file"]'), null, "there is no note image control");
  assert.equal(bar.element.querySelector(".jn-selection-background").hidden, true,
    "the legacy background-image row is replaced");
  assert.equal(bar.element.querySelector(".jn-selection-paper").hidden, true);
  assert.equal(bar.element.querySelector('[data-action*="preset"]'), null, "there are no note presets");
  assert.equal(appearances.get(item._id).rendererId, "journalinator:auto");
  bar.element.remove();
});

test("effects are a nested popover with texture, torn, tilt seed and shadow controls", () => {
  const item = note("ControlsEffects");
  const { bar, calls } = makeBar({ notes: [item] });
  const effectsButton = q(bar, ".jn-ap-note-effects-button");
  const popover = q(bar, ".jn-ap-note-effects-popover");
  assert.equal(popover.hidden, true);
  click(effectsButton);
  assert.equal(popover.hidden, false, "Effects opens a nested popover");
  assert.ok(q(bar, ".jn-ap-note-effects-done"), "the nested popover has its own Done");

  const textureEnable = q(bar, ".jn-ap-note-texture-enabled");
  textureEnable.checked = true;
  change(textureEnable);
  assert.equal(calls.at(-1).patch.note.material.texture.enabled, true);
  assert.ok(calls.at(-1).patch.note.material.texture.definitionId);
  assert.ok(q(bar, ".jn-ap-note-texture-thumb"), "texture selection exposes a thumbnail");

  change(q(bar, ".jn-ap-note-texture-select"), "journalinator:texture-grain");
  assert.equal(calls.at(-1).patch.note.material.texture.definitionId, "journalinator:texture-grain");
  input(q(bar, ".jn-ap-note-texture-scale"), "2");
  assert.equal(calls.at(-1).patch.note.material.texture.scale, 2);
  input(q(bar, ".jn-ap-note-texture-strength"), "0.4");
  assert.equal(calls.at(-1).patch.note.material.texture.strength, 0.4);

  const torn = q(bar, ".jn-ap-note-torn-enabled");
  torn.checked = true;
  change(torn);
  assert.equal(calls.at(-1).patch.note.effects.edge.definitionId, "journalinator:edge-torn");
  input(q(bar, ".jn-ap-note-torn-amount"), "0.09");
  assert.equal(calls.at(-1).patch.note.effects.edge.amount, 0.09);

  const beforeSeed = Number(q(bar, ".jn-ap-note-tilt-seed").dataset.seed);
  click(q(bar, ".jn-ap-note-tilt-reroll"));
  const seed = calls.at(-1).patch.note.effects.tilt.seed;
  assert.ok(Number.isInteger(seed) && seed > 0, "re-roll writes a uint32 seed");
  assert.notEqual(seed, beforeSeed);
  input(q(bar, ".jn-ap-note-tilt-amplitude"), "7");
  assert.equal(calls.at(-1).patch.note.effects.tilt.amplitude, 7);

  change(q(bar, ".jn-ap-note-shadow-select"), "journalinator:shadow-paper");
  assert.equal(calls.at(-1).patch.note.effects.shadow.definitionId, "journalinator:shadow-paper");

  click(q(bar, ".jn-ap-note-effects-done"));
  assert.equal(popover.hidden, true, "Done closes only the nested effects popover");
  bar.element.remove();
});

test("multi-select shows a mixed state and writes every selected note", () => {
  const a = note("ControlsMultiA");
  const b = note("ControlsMultiB");
  const values = new Map([
    [a._id, appearance({ rendererId: "journalinator:plain" })],
    [b._id, appearance({
      rendererId: "journalinator:document",
      autoRenderers: ["journalinator:plain"],
      material: {
        ...appearance().material,
        definitionId: "journalinator:paper-parchment",
        font: "serif",
        ink: "#112233"
      }
    })]
  ]);
  const { bar, calls } = makeBar({ notes: [a, b], values });
  assert.equal(q(bar, ".jn-ap-note-type-button").classList.contains("is-mixed"), true,
    "mixed renderer selection is visible");
  assert.equal(q(bar, ".jn-ap-note-materials").dataset.mixed, "true");
  assert.equal(q(bar, ".jn-ap-note-fonts").dataset.mixed, "true");
  assert.equal(bar.element.querySelectorAll(".jn-ap-note-font-choice.is-selected").length, 0);
  assert.equal(q(bar, ".jn-ap-note-auto-mixed").hidden, false);

  click(bar.element.querySelector('.jn-ap-note-font-choice[data-font="handwritten"]'));
  assert.deepEqual(calls.at(-1).ids, [a._id, b._id], "every selected note is written");
  assert.deepEqual(calls.at(-1).patch.note.material, { font: "handwritten" });
  assert.deepEqual(calls.at(-1).context.notes.map(entry => entry.noteId), [a._id, b._id]);
  bar.element.remove();
});

test("missing material, texture and shadow IDs stay selected with diagnostics", () => {
  const item = note("ControlsMissing");
  const value = appearance({
    material: {
      ...appearance().material,
      definitionId: "ext:missing-material",
      texture: {
        enabled: true,
        definitionId: "ext:missing-texture",
        scale: 1,
        strength: 1,
        asset: null
      }
    },
    effects: {
      ...appearance().effects,
      shadow: { definitionId: "ext:missing-shadow", layers: [] }
    }
  });
  const { bar } = makeBar({ notes: [item], values: new Map([[item._id, value]]) });
  const material = bar.element.querySelector(
    '.jn-ap-note-material-unavailable[data-material-id="ext:missing-material"]');
  assert.ok(material, "the stored material ID is retained");
  click(q(bar, ".jn-ap-note-effects-button"));
  const texture = bar.element.querySelector(
    '.jn-ap-note-texture-select option[data-missing="true"]');
  assert.equal(texture.value, "ext:missing-texture");
  assert.equal(q(bar, ".jn-ap-note-texture-select").value, "ext:missing-texture");
  const shadow = bar.element.querySelector(
    '.jn-ap-note-shadow-select option[data-missing="true"]');
  assert.equal(shadow.value, "ext:missing-shadow");
  assert.equal(q(bar, ".jn-ap-note-shadow-select").value, "ext:missing-shadow");
  bar.element.remove();
});

test("legacy paper/font/torn/background controls stay when canonical callbacks are absent", () => {
  const item = note("ControlsLegacy");
  const bar = createSelectionBar({ t });
  document.body.append(bar.element);
  bar.update({ notes: [item] });
  assert.equal(bar.element.querySelector(".jn-note-appearance-canonical"), null,
    "canonical controls are not mounted without callbacks");
  for (const selector of [
    ".jn-selection-paper", ".jn-selection-font", ".jn-selection-torn", ".jn-selection-background"
  ]) {
    assert.equal(bar.element.querySelector(selector)?.hidden, false, `${selector} stays visible`);
  }
  assert.equal(bar.element.querySelectorAll(".jn-selection-paper .jn-selection-swatch").length, 3);
  assert.equal(bar.element.querySelectorAll(".jn-selection-font .jn-selection-font-choice").length, 4);
  bar.element.remove();
});
