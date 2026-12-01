/**
 * Focused coverage for the shared Interface/Canvas save lifecycle extracted in
 * R5b: pending close and tab only after a clean write, a queued re-save that
 * coalesces edits made during an in-flight write, and failed-write recovery.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { AppearancePanel } from "../scripts/app/appearance-panel.mjs";
import { CanvasAppearancePanel } from "../scripts/app/canvas-appearance-panel.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document } = dom.window;

const ROLES = ["base", "panel", "raised", "control", "text", "mutedText", "border", "accent"];
const SEMANTIC = ["success", "warning", "danger", "privateWorkspace"];

const literal = value => ({ type: "literal", value });
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const hexOf = value => typeof value === "string"
  ? value.toLowerCase()
  : value?.type === "literal" ? String(value.value).toLowerCase() : null;

function interfaceValues(overrides = {}) {
  const roles = {};
  for (const role of ROLES) roles[role] = literal(overrides[role] ?? "#101010");
  const semantic = {};
  for (const role of SEMANTIC) semantic[role] = literal(overrides[role] ?? "#202020");
  return {
    definitionId: "journalinator:interface-stylized",
    mode: overrides.mode ?? "light",
    roles,
    semantic,
    live: null
  };
}

function mergeInterface(base, patch) {
  const output = clone(base);
  if (patch.definitionId) output.definitionId = patch.definitionId;
  if (patch.mode) output.mode = patch.mode;
  if (patch.roles) {
    for (const role of ROLES) {
      if (patch.roles[role] !== undefined) output.roles[role] = clone(patch.roles[role]);
    }
  }
  if (patch.semantic) {
    for (const role of SEMANTIC) {
      if (patch.semantic[role] !== undefined) output.semantic[role] = clone(patch.semantic[role]);
    }
  }
  if (Object.hasOwn(patch, "live")) output.live = patch.live ? clone(patch.live) : null;
  return output;
}

function createFacade() {
  let stored = interfaceValues();
  let revision = 3;
  const applies = [];
  const registers = [];
  const pending = [];
  const state = { failNextApply: null, failNextRegister: null, presets: [] };
  let following = false;

  function resolve({ draft = null } = {}) {
    const patch = draft?.set ?? {};
    if (typeof patch.followGM === "boolean") following = patch.followGM;
    const values = mergeInterface(stored, patch.interface ?? {});
    const roles = {};
    for (const role of ROLES) roles[role] = hexOf(values.roles[role]) ?? "#000000";
    const semantic = {};
    for (const role of SEMANTIC) semantic[role] = hexOf(values.semantic[role]) ?? "#000000";
    return {
      value: {
        definitionId: values.definitionId,
        mode: values.mode,
        roles,
        semantic,
        live: values.live ?? null,
        tokens: { ...roles, semantic: { ...semantic } }
      },
      diagnostics: []
    };
  }

  const api = {
    settings: {
      read: () => ({ revision, effectiveInput: {}, diagnostics: [] }),
      apply: request => {
        applies.push(clone(request));
        if (state.failNextApply) {
          const error = state.failNextApply;
          state.failNextApply = null;
          return Promise.resolve({ ok: false, changed: false, revision, error: clone(error) });
        }
        return new Promise(resolveApply => {
          pending.push(() => {
            const patch = request.patch?.set ?? {};
            if (typeof patch.followGM === "boolean") following = patch.followGM;
            if (patch.interface) stored = mergeInterface(stored, patch.interface);
            revision += 1;
            resolveApply({ ok: true, changed: true, revision, diagnostics: [] });
          });
        });
      }
    },
    resolve,
    definitions: {
      list: () => [],
      get: () => null
    },
    presets: {
      list: () => clone(state.presets),
      register: async (preset, options) => {
        if (state.failNextRegister) {
          const error = state.failNextRegister;
          state.failNextRegister = null;
          throw Object.assign(new Error(error.message), error);
        }
        registers.push({ preset: clone(preset), options: clone(options) });
        state.presets = [...state.presets.filter(entry => entry.id !== preset.id), clone(preset)];
        return clone(preset);
      },
      remove: async id => {
        state.presets = state.presets.filter(entry => entry.id !== id);
        return true;
      }
    },
    subscribe: () => () => {}
  };

  return {
    api,
    state,
    pending,
    applies,
    registers,
    resolveNext() {
      const next = pending.shift();
      if (!next) throw new Error("no pending appearance write");
      next();
    }
  };
}

function mountPanel(facade) {
  const host = document.createElement("div");
  document.body.append(host);
  const closes = [];
  const previewErrors = [];
  let panel;
  panel = new AppearancePanel({
    appearance: facade.api,
    user: { id: "gm1", isGM: true },
    t: key => key,
    onPreview: () => previewErrors.push(panel.error),
    onRequestClose: () => closes.push(true)
  });
  panel.mount(host);
  return { panel, host, closes, previewErrors };
}

function canvasValues() {
  return {
    definitionId: "journalinator:background-stylized",
    color: literal("#101010"),
    live: null,
    texture: { enabled: false, definitionId: null, scale: 1, strength: 1 },
    picture: {
      enabled: false,
      asset: null,
      mode: "cover",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      tint: null,
      brightness: 1,
      textureOverlay: false
    },
    frame: { enabled: false, definitionId: null, edges: {}, cornerOwner: "horizontal", corners: {} },
    lighting: {
      enabled: false,
      vignette: { color: literal("#080400"), strength: 0.55, start: 0.38, end: 1 },
      highlight: false
    }
  };
}

function createCanvasFacade() {
  let stored = canvasValues();
  let revision = 5;
  const applies = [];
  const pending = [];
  const state = { failNextApply: null };

  const api = {
    settings: {
      read: () => ({ revision, stored: clone(stored), effectiveInput: {}, diagnostics: [] }),
      apply: request => {
        applies.push(clone(request));
        if (state.failNextApply) {
          const error = state.failNextApply;
          state.failNextApply = null;
          return Promise.resolve({ ok: false, changed: false, revision, error: clone(error) });
        }
        return new Promise(resolveApply => {
          pending.push(() => {
            if (request.patch?.set?.background) stored = clone(request.patch.set.background);
            revision += 1;
            resolveApply({ ok: true, changed: true, revision, diagnostics: [] });
          });
        });
      }
    },
    resolve: ({ draft = null } = {}) => ({
      value: clone(draft?.set?.background ?? stored),
      diagnostics: []
    }),
    definitions: {
      list: () => [],
      get: () => null
    },
    presets: {
      list: () => [],
      register: async preset => clone(preset),
      remove: async () => true
    }
  };

  return {
    api,
    state,
    pending,
    applies,
    resolveNext() {
      const next = pending.shift();
      if (!next) throw new Error("no pending canvas write");
      next();
    }
  };
}

function mountCanvas(facade) {
  const host = document.createElement("div");
  document.body.append(host);
  const previewErrors = [];
  let child;
  child = new CanvasAppearancePanel({
    appearance: facade.api,
    user: { id: "gm1", isGM: true },
    t: key => key,
    target: { kind: "shared-background" },
    root: "background",
    onPreview: () => previewErrors.push(child.error)
  });
  child.mount(host);
  return { child, host, previewErrors };
}

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition was not reached");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("a pending close waits for the in-flight write and only fires after a clean save", async () => {
  const facade = createFacade();
  const { panel, closes } = mountPanel(facade);

  panel.newLook();
  assert.equal(panel.saving, true);
  assert.equal(facade.pending.length, 1);

  panel.requestClose();
  assert.equal(panel.pendingClose, true);
  assert.equal(closes.length, 0, "the panel stays open while the write is running");

  facade.resolveNext();
  await panel.save();

  assert.equal(closes.length, 1);
  assert.equal(panel.pendingClose, false);
});

test("a pending tab switch waits for the write; a rejected write keeps the tab and the draft", async () => {
  const facade = createFacade();
  const { panel, host, previewErrors } = mountPanel(facade);

  panel.newLook();
  panel.requestTab("canvas");
  assert.equal(panel.pendingTab, "canvas");
  assert.equal(panel.activeTab, "interface");

  facade.resolveNext();
  await panel.save();
  assert.equal(panel.activeTab, "canvas", "the clean write releases the queued tab");
  assert.equal(panel.pendingTab, null);

  panel.requestTab("interface");
  facade.state.failNextApply = { code: "conflict", message: "denied" };
  panel.applyColor("accent", "#abcdef");
  await panel.save();

  assert.equal(panel.error.includes("conflict"), true);
  assert.equal(panel.activeTab, "interface", "a failed write does not switch tabs");
  assert.equal(panel.draft.values.roles.accent.value, "#101010", "the last persisted draft is recovered");
  assert.ok(host.querySelector('.jn-ap-error [data-ap-action="retry"]'));
  assert.equal(previewErrors.at(-2), "", "Interface previews the recovered draft before assigning the error");
  assert.match(previewErrors.at(-1), /conflict/, "the post-write preview sees the retained error");
});

test("a rejected preset registration keeps the user's draft and Retry re-registers it", async () => {
  const facade = createFacade();
  const { panel, host } = mountPanel(facade);

  panel.newLook();
  facade.resolveNext();
  await panel.save();
  const id = panel.selectedPresetId;

  facade.state.failNextRegister = { code: "presetDenied", message: "not saved" };
  panel.applyColor("accent", "#abcdef");
  facade.resolveNext();
  await panel.save();

  assert.match(panel.error, /presetDenied/);
  assert.equal(panel.draft.values.roles.accent.value, "#abcdef", "the rejected draft stays editable");
  assert.ok(host.querySelector('.jn-ap-error [data-ap-action="retry"]'));

  panel.retryFailed();
  await waitFor(() => panel.error === "");
  assert.equal(panel.draft.values.roles.accent.value, "#abcdef");
  assert.equal(facade.registers.at(-1).preset.id, id);
  assert.equal(facade.registers.at(-1).preset.values.interface.roles.accent.value, "#abcdef");
});

test("a rejected Canvas write recovers the persisted look, previews after the error and Retry reapplies", async () => {
  const facade = createCanvasFacade();
  const { child, host, previewErrors } = mountCanvas(facade);

  child.newLook();
  facade.resolveNext();
  await child.save();
  const persistedColor = hexOf(child.draft.values.color);
  assert.equal(persistedColor, "#101010");

  facade.state.failNextApply = { code: "conflict", message: "denied" };
  child.draft.values.color = literal("#abcdef");
  child.markChanged();
  await child.save();

  assert.match(child.error, /conflict/);
  assert.equal(hexOf(child.draft.values.color), persistedColor, "the last persisted value is restored");
  assert.ok(host.querySelector('.jn-ap-canvas-error [data-ap-canvas-action="retry"]'));
  assert.match(previewErrors.at(-2), /conflict/, "Canvas assigns the error before previewing the recovered look");

  child.retryFailed();
  assert.equal(facade.pending.length, 1);
  facade.resolveNext();
  await child.save();

  assert.equal(child.error, "");
  assert.equal(hexOf(child.draft.values.color), "#abcdef");
});

test("edits made during an in-flight write coalesce into one queued re-save with the latest values", async () => {
  const facade = createFacade();
  const { panel } = mountPanel(facade);

  panel.newLook();
  facade.resolveNext();
  await panel.save();
  assert.match(panel.selectedPresetId, /^user-gm1:look-/);
  const appliesBefore = facade.applies.length;

  panel.applyColor("accent", "#123456");
  assert.equal(facade.pending.length, 1);
  panel.applyColor("accent", "#abcdef");
  assert.equal(facade.pending.length, 1, "the second edit queues instead of starting a second write");

  facade.resolveNext();
  await waitFor(() => facade.pending.length === 1);
  facade.resolveNext();
  await panel.save();

  assert.equal(facade.applies.length, appliesBefore + 2);
  assert.equal(facade.applies.at(-1).patch.set.interface.roles.accent.value, "#abcdef");
  assert.equal(panel.draft.values.roles.accent.value, "#abcdef");
  assert.equal(panel.isDirty(), false);
});
