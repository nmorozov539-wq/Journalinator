/**
 * Focused offline coverage for the compact Canvas tab: list/preview tiles,
 * one expanded row, autosave, bounds, shared/private authority and the retired
 * Frame data that still survives a look selection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  CanvasAppearancePanel, backgroundSettingsFromResolved
} from "../scripts/app/canvas-appearance-panel.mjs";
import { AppearancePanel } from "../scripts/app/appearance-panel.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, Event, MouseEvent, KeyboardEvent } = dom.window;

const STRINGS = {
  "JN.Appearance.Title": "Appearance",
  "JN.Appearance.Interface": "Interface",
  "JN.Appearance.Canvas": "Canvas",
  "JN.Appearance.Follow": "Follow GM appearance",
  "JN.Appearance.FollowHint": "Use the shared appearance",
  "JN.Appearance.NewPreset": "New preset",
  "JN.Appearance.Notices": "Notices",
  "JN.Appearance.CloseNotices": "Close notices",
  "JN.Appearance.Presets": "Appearance looks",
  "JN.Appearance.PresetActions": "Actions for {name}",
  "JN.Appearance.Retry": "Retry",
  "JN.Appearance.Rename": "Rename",
  "JN.Appearance.SaveName": "Save name",
  "JN.Appearance.Delete": "Delete",
  "JN.Appearance.Cancel": "Cancel",
  "JN.Appearance.DeletePresetConfirm": "Delete “{name}”? Existing surfaces keep their look.",
  "JN.Appearance.Sealed": "Built-in",
  "JN.Appearance.SaveFailed": "Could not save",
  "JN.Appearance.SceneToggle": "Use scene colors",
  "JN.Appearance.SceneReady": "Scene: {scene} · ready",
  "JN.Appearance.SceneLoading": "Loading…",
  "JN.Appearance.LastGood": "Last good palette",
  "JN.Appearance.SceneFallback": "Scene colors unavailable — using fallback",
  "JN.Appearance.Role.Base": "Base",
  "JN.Appearance.Role.Panel": "Panel",
  "JN.Appearance.Role.Raised": "Raised",
  "JN.Appearance.Role.Control": "Control",
  "JN.Appearance.Role.Text": "Text",
  "JN.Appearance.Role.Muted": "Muted",
  "JN.Appearance.Role.Border": "Border",
  "JN.Appearance.Role.Accent": "Accent",
  "JN.Appearance.Role.Success": "Success",
  "JN.Appearance.Role.Warning": "Warning",
  "JN.Appearance.Role.Danger": "Danger",
  "JN.Appearance.Role.PrivateWorkspace": "Private workspace",
  "JN.Canvas.SceneToggle": "Use scene color",
  "JN.Canvas.Texture": "Texture",
  "JN.Canvas.Picture": "Picture",
  "JN.Canvas.Lighting": "Lighting",
  "JN.Canvas.TextureNone": "None",
  "JN.Canvas.UnavailableDefinition": "Unavailable: {id}",
  "JN.Canvas.MissingTexture": "Texture {id} is missing",
  "JN.Canvas.Scale": "Scale",
  "JN.Canvas.Strength": "Strength",
  "JN.Canvas.PictureLoading": "Loading",
  "JN.Canvas.PictureLoaded": "Loaded",
  "JN.Canvas.PictureNone": "No picture",
  "JN.Canvas.PicturePick": "Choose picture",
  "JN.Canvas.PictureClear": "Clear picture",
  "JN.Canvas.PictureMode": "Mode",
  "JN.Canvas.PictureTiles": "Tiles",
  "JN.Canvas.PictureCover": "Full coverage",
  "JN.Canvas.LightingEnable": "Use lighting",
  "JN.Canvas.VignetteColor": "Vignette color",
  "JN.Canvas.InnerRadius": "Inner radius",
  "JN.Canvas.OuterRadius": "Outer radius",
  "JN.Canvas.NewLook": "Canvas look",
  "JN.Canvas.Presets": "Canvas looks",
  "JN.Canvas.Unavailable": "Canvas appearance is unavailable",
  "JN.Canvas.UnavailableHint": "Open a board with an editable background"
};

const literal = value => ({ type: "literal", value });
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const hexOf = value => typeof value === "string"
  ? value.toLowerCase()
  : value?.type === "literal" ? String(value.value).toLowerCase() : null;

function merge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return clone(patch);
  const output = base && typeof base === "object" && !Array.isArray(base) ? clone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    output[key] = value && typeof value === "object" && !Array.isArray(value)
      ? merge(output[key], value)
      : clone(value);
  }
  return output;
}

const emptyEdge = color => ({ type: "empty", thickness: 0, color: literal(color), asset: null, fit: "stretch" });

function backgroundValues(overrides = {}) {
  return merge({
    definitionId: "journalinator:background-stylized",
    color: literal("#5f4230"),
    live: null,
    texture: { enabled: true, definitionId: "journalinator:texture-cork", scale: 1, strength: 1 },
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
    frame: {
      enabled: true,
      definitionId: "journalinator:frame-saved",
      edges: {
        top: { type: "solid", thickness: 4, color: literal("#3a2c20"), asset: null, fit: "stretch" },
        right: emptyEdge("#3a2c20"), bottom: emptyEdge("#3a2c20"), left: emptyEdge("#3a2c20")
      },
      cornerOwner: "horizontal",
      corners: { tl: null, tr: null, bl: null, br: null }
    },
    lighting: {
      enabled: true,
      vignette: { color: literal("#080400"), strength: 0.55, start: 0.38, end: 1 },
      highlight: true
    }
  }, overrides);
}

const DEFAULT_VALUES = backgroundValues({
  color: literal("#101010"),
  texture: { enabled: false, definitionId: null },
  frame: { enabled: false, definitionId: null },
  lighting: {
    enabled: false,
    vignette: { color: literal("#080400"), strength: 0.55, start: 0.38, end: 1 }
  }
});

const TEXTURE_DEFINITIONS = [
  {
    schemaVersion: 1, id: "journalinator:texture-cork", provider: "journalinator", kind: "texture",
    label: "Cork tile", preview: null,
    defaults: { asset: { src: "assets/cork.svg" }, tintable: true, tileSize: { width: 32, height: 32 } }
  },
  {
    schemaVersion: 1, id: "test:texture-grain", provider: "test", kind: "texture",
    label: "Grain", preview: null,
    defaults: { asset: { src: "assets/grain.svg" }, tintable: true, tileSize: { width: 16, height: 16 } }
  }
];

const BACKGROUND_DEFINITIONS = [
  {
    schemaVersion: 1, id: "journalinator:background-stylized", provider: "journalinator", kind: "background",
    label: "Stylized board", preview: null,
    defaults: (() => { const value = backgroundValues(); delete value.definitionId; return value; })()
  },
  {
    schemaVersion: 1, id: "journalinator:background-parchment", provider: "journalinator", kind: "background",
    label: "Parchment board", preview: null,
    defaults: (() => {
      const value = backgroundValues({
        color: literal("#d8c7a0"),
        texture: { enabled: false, definitionId: null },
        lighting: { vignette: { color: literal("#3a2a18") } }
      });
      delete value.definitionId;
      return value;
    })()
  }
];

const SHARED_TARGET = Object.freeze({ kind: "shared-background" });
const PRIVATE_TARGET = Object.freeze({ kind: "private-background", workspaceId: "ws1" });
const VIEWER_TARGET = Object.freeze({ kind: "viewer", userId: "p1" });

function targetKey(target) {
  if (!target) return "";
  if (target.kind === "viewer") return `viewer:${target.userId}`;
  if (target.kind === "private-background") return `private:${target.workspaceId}`;
  return target.kind;
}

function enrich(values, scenario) {
  const result = clone(values);
  const palette = scenario.palettes?.[result.live?.source] ?? null;
  if (result.live && palette?.roles?.canvas) result.color = palette.roles.canvas;
  else if (result.live) scenario.diagnostics.push({
    code: "live-fallback", path: "/live", message: "no live palette"
  });
  result.color = hexOf(result.color);
  const texture = TEXTURE_DEFINITIONS.find(entry => entry.id === result.texture.definitionId);
  result.texture = {
    ...result.texture,
    asset: result.texture.enabled && texture ? clone(texture.defaults.asset) : null,
    tintable: texture?.defaults.tintable ?? false
  };
  result.picture = {
    ...result.picture,
    asset: result.picture.asset ? clone(result.picture.asset) : null,
    tint: result.picture.tint ? hexOf(result.picture.tint) : null
  };
  for (const side of ["top", "right", "bottom", "left"]) {
    const edge = result.frame.edges[side];
    edge.color = hexOf(edge.color);
    edge.asset = edge.asset ? clone(edge.asset) : null;
  }
  for (const corner of ["tl", "tr", "bl", "br"]) {
    result.frame.corners[corner] = result.frame.corners[corner]
      ? clone(result.frame.corners[corner]) : null;
  }
  result.lighting.vignette.color = hexOf(result.lighting.vignette.color);
  return result;
}

function createFacade({
  shared = backgroundValues(), personal = backgroundValues(), privateValues = backgroundValues(),
  revision = 4, presets = [], scenario = {}
} = {}) {
  const state = {
    revision,
    shared: clone(shared),
    personal: clone(personal),
    privateValues: clone(privateValues),
    applies: [],
    registers: [],
    removed: [],
    listeners: [],
    presets: clone(presets),
    palettes: scenario.palettes ?? {},
    diagnostics: [],
    failNextApply: null,
    status: scenario.status ?? {
      viewer: { status: "ready", hasPalette: true },
      world: { status: "ready", hasPalette: true }
    }
  };

  function valuesFor(target) {
    if (target?.kind === "viewer") return state.personal;
    if (target?.kind === "private-background") return state.privateValues;
    return state.shared;
  }

  function rootFor(target) {
    return target?.kind === "viewer" ? "personalBackground" : "background";
  }

  function read(target) {
    const values = valuesFor(target);
    if (target?.kind === "shared-interface") {
      return { stored: null, effectiveInput: {}, revision: state.revision, diagnostics: [] };
    }
    return {
      stored: clone(values),
      effectiveInput: target?.kind === "viewer"
        ? { backgroundMode: "personal", personalBackground: clone(values) }
        : { background: clone(values) },
      revision: state.revision,
      diagnostics: []
    };
  }

  function resolve({ target, draft = null } = {}) {
    const root = rootFor(target);
    const patch = draft?.set ?? {};
    const unset = draft?.unset ?? [];
    let values = clone(valuesFor(target));
    if (unset.includes(`/${root}`)) values = clone(DEFAULT_VALUES);
    else if (patch[root]) values = merge(backgroundValues(), patch[root]);
    const scenarioState = { palettes: state.palettes, diagnostics: state.diagnostics };
    const resolved = enrich(values, scenarioState);
    const payload = { ...resolved };
    delete payload.definitionId;
    payload.definitionId = values.definitionId;
    return {
      domain: "backgrounds",
      value: target?.kind === "viewer" ? { background: payload } : payload,
      diagnostics: [...state.diagnostics, ...(scenario.diagnostics ?? [])],
      dependencies: {},
      requestedIds: {},
      key: "fake"
    };
  }

  async function apply(request) {
    state.applies.push(clone(request));
    if (state.failNextApply) {
      const error = state.failNextApply;
      state.failNextApply = null;
      return { ok: false, changed: false, revision: state.revision, error: clone(error) };
    }
    if (request.expectedRevision !== state.revision) {
      return {
        ok: false, changed: false, revision: state.revision,
        error: { code: "staleRevision", message: "stale" }
      };
    }
    const target = request.target;
    const root = rootFor(target);
    const patch = request.patch ?? {};
    if (patch.set?.[root]) {
      if (target?.kind === "viewer") state.personal = clone(patch.set[root]);
      else if (target?.kind === "private-background") state.privateValues = clone(patch.set[root]);
      else state.shared = clone(patch.set[root]);
    }
    if (patch.unset?.includes(`/${root}`)) {
      if (target?.kind === "viewer") state.personal = clone(DEFAULT_VALUES);
      else if (target?.kind === "private-background") state.privateValues = clone(DEFAULT_VALUES);
      else state.shared = clone(DEFAULT_VALUES);
    }
    state.revision += 1;
    return { ok: true, changed: true, revision: state.revision, diagnostics: [] };
  }

  const api = {
    settings: { read, apply },
    resolve,
    presets: {
      list: () => clone(state.presets),
      register: async (preset, options) => {
        state.registers.push({ preset: clone(preset), options: clone(options) });
        state.presets = [...state.presets.filter(entry => entry.id !== preset.id), clone(preset)];
        return clone(preset);
      },
      remove: async id => {
        state.removed.push(id);
        state.presets = state.presets.filter(entry => entry.id !== id);
        return true;
      }
    },
    definitions: {
      list: ({ kind } = {}) => {
        if (kind === "texture") return clone(TEXTURE_DEFINITIONS);
        if (kind === "background") return clone(BACKGROUND_DEFINITIONS);
        return [];
      },
      get: (kind, id) => {
        const list = kind === "texture" ? TEXTURE_DEFINITIONS
          : kind === "background" ? BACKGROUND_DEFINITIONS : [];
        return clone(list.find(entry => entry.id === id) ?? null);
      }
    },
    palettes: {
      status: () => clone(state.status)
    },
    subscribe({ target } = {}, listener) {
      const entry = { key: targetKey(target), listener };
      state.listeners.push(entry);
      return () => {
        const index = state.listeners.indexOf(entry);
        if (index >= 0) state.listeners.splice(index, 1);
      };
    }
  };

  return {
    api,
    state,
    bumpRevision() { state.revision += 1; },
    emit() { for (const entry of [...state.listeners]) entry.listener({ type: "settings" }); }
  };
}

function translate(key, data) {
  const template = STRINGS[key] ?? key;
  return data
    ? template.replace(/\{([^{}]+)\}/g, (whole, name) => (data[name] === undefined ? whole : String(data[name])))
    : template;
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[character]);
}

function click(element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function dblclick(element) {
  element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
}

function change(element) {
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function input(element) {
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function keydown(element, key) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function canvasPreset(id, label, values) {
  return { version: 1, id, label, values: { background: values }, unset: [] };
}

function mountCanvas(facade, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const child = new CanvasAppearancePanel({
    appearance: facade.api,
    user: options.user ?? { id: "gm1", isGM: true },
    t: translate,
    escape: escapeHTML,
    target: options.target ?? SHARED_TARGET,
    root: options.root ?? (options.target?.kind === "viewer" ? "personalBackground" : "background"),
    modePersonal: options.modePersonal ?? options.target?.kind === "viewer",
    pickImage: options.pickImage ?? (async () => "images/picked.png"),
    onPreview: value => previews.push(value),
    getSceneName: options.getSceneName ?? (() => "Harbor")
  });
  child.mount(host);
  return { child, host, previews };
}

function mountParent(facade, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const backgroundPreviews = [];
  const panel = new AppearancePanel({
    appearance: facade.api,
    user: options.user ?? { id: "gm1", isGM: true },
    t: translate,
    escape: escapeHTML,
    onPreview: value => previews.push(value),
    backgroundTarget: Object.hasOwn(options, "backgroundTarget") ? options.backgroundTarget : SHARED_TARGET,
    backgroundRoot: options.backgroundRoot ?? "background",
    backgroundModePersonal: options.backgroundModePersonal ?? false,
    pickImage: async () => "images/parent.png",
    onPreviewBackground: value => backgroundPreviews.push(value),
    getSceneName: () => "Harbor"
  });
  panel.mount(host);
  return { panel, host, previews, backgroundPreviews };
}

test("backgroundSettingsFromResolved keeps only writable fields", () => {
  const resolved = enrich(backgroundValues(), { palettes: {}, diagnostics: [] });
  const before = JSON.stringify(resolved);
  const settings = backgroundSettingsFromResolved(resolved);
  assert.equal(JSON.stringify(resolved), before);
  assert.equal(settings.color.value, "#5f4230");
  assert.equal(settings.texture.definitionId, "journalinator:texture-cork");
  assert.equal(settings.texture.asset, undefined, "expanded texture assets are not stored");
  assert.deepEqual(Object.keys(settings.frame.edges).sort(), ["bottom", "left", "right", "top"]);
  assert.equal(settings.picture.crop.x, 0.5);
  assert.equal(settings.lighting.vignette.color.value, "#080400");

  const noFrame = backgroundValues();
  delete noFrame.frame;
  const current = backgroundSettingsFromResolved(noFrame);
  assert.equal(Object.hasOwn(current, "frame"), false,
    "a current look without legacy frame data must not gain a frame object");
});

test("Canvas lists built-ins then personal looks with 48x32 effective preview tiles", () => {
  const presets = [canvasPreset("user-gm1:canvas-7", "Old board", backgroundValues({
    color: literal("#222222"), texture: { enabled: false, definitionId: null }
  }))];
  const facade = createFacade({ presets });
  const { host } = mountCanvas(facade);

  assert.equal(host.querySelector(".jn-ap-canvas-rail"), null);
  assert.equal(host.querySelector(".jn-ap-rail"), null);
  const rows = [...host.querySelectorAll("[data-ap-canvas-look]")].map(row => row.dataset.apCanvasLook);
  assert.deepEqual(rows, [
    "journalinator:background-stylized",
    "journalinator:background-parchment",
    "builtin:canvas-dark", "builtin:canvas-blue", "builtin:canvas-slate",
    "builtin:canvas-violet", "builtin:canvas-green",
    "user-gm1:canvas-7"
  ]);
  for (const row of host.querySelectorAll("[data-ap-canvas-look]")) {
    assert.ok(row.querySelector(".jn-ap-canvas-tile"));
  }
  const personalTile = host.querySelector('[data-ap-canvas-look="user-gm1:canvas-7"] .jn-ap-canvas-tile');
  assert.equal(personalTile.style.backgroundColor, "rgb(34, 34, 34)");
  assert.equal(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-7"] .jn-ap-lock'), null);
  assert.ok(host.querySelector('[data-ap-canvas-look="journalinator:background-stylized"] .jn-ap-lock'));
});

test("active row is highlighted and only one personal row expands", () => {
  const presets = [
    canvasPreset("user-gm1:canvas-1", "First", backgroundValues({ color: literal("#111111") })),
    canvasPreset("user-gm1:canvas-2", "Second", backgroundValues({ color: literal("#222222") }))
  ];
  const facade = createFacade({ presets });
  const { child, host } = mountCanvas(facade);

  click(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-1"]'));
  assert.ok(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-1"]').classList.contains("is-selected"));
  assert.ok(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-1"] .jn-ap-canvas-controls'));
  assert.equal(host.querySelectorAll(".jn-ap-canvas-controls").length, 1);
  assert.equal(child.expandedPresetId, "user-gm1:canvas-1");

  click(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-2"]'));
  assert.equal(host.querySelectorAll(".jn-ap-canvas-controls").length, 1);
  assert.ok(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-2"] .jn-ap-canvas-controls'));
  assert.equal(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-1"] .jn-ap-canvas-controls'), null);

  click(host.querySelector('[data-ap-canvas-preset="journalinator:background-parchment"]'));
  assert.equal(host.querySelectorAll(".jn-ap-canvas-controls").length, 0, "built-ins stay sealed");
});

test("expanded controls are Picture, Texture and Lighting; Frame is retired", () => {
  const facade = createFacade();
  const { host } = mountCanvas(facade);
  click(host.querySelector('[data-ap-canvas-preset="journalinator:background-stylized"]'));
  click(host.querySelector('[data-ap-canvas-preset="journalinator:background-stylized"]'));
  assert.equal(host.querySelector('[data-ap-canvas-look="journalinator:background-stylized"] .jn-ap-canvas-controls'), null);

  const preset = canvasPreset("user-gm1:canvas-3", "Editable", backgroundValues());
  const next = createFacade({ presets: [preset] });
  const mounted = mountCanvas(next);
  click(mounted.host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-3"]'));
  assert.deepEqual(
    [...mounted.host.querySelectorAll("[data-ap-canvas-section]")].map(section => section.dataset.apCanvasSection),
    ["picture", "texture", "lighting"]
  );
  assert.equal(mounted.host.querySelector('[data-ap-canvas-section="frame"]'), null,
    "the retired Frame placeholder is gone");
});

test("New copies the effective look, registers persist:true and selects it", async () => {
  const facade = createFacade({
    scenario: { palettes: { world: { roles: { canvas: "#336699" } } } }
  });
  const { child, host } = mountCanvas(facade);
  child.setScene(true);
  await child.save();
  click(host.querySelector('[data-ap-canvas-preset="journalinator:background-stylized"]'));
  await child.save();

  child.newLook();
  await child.save();

  assert.match(child.selectedPresetId, /^user-gm1:canvas-/);
  const registered = facade.state.registers.at(-1);
  assert.equal(registered.options.persist, true);
  assert.equal(registered.preset.id, child.selectedPresetId);
  assert.equal(registered.preset.values.background.color.value, "#5f4230");
  assert.equal(registered.preset.values.background.live, null);
  assert.ok(host.querySelector(".jn-ap-canvas-controls"), "the new look is expanded");
  assert.equal(child.isDirty(), false);
});

test("New with scene colour freezes the effective canvas colour and preserves other layers", async () => {
  const facade = createFacade({
    scenario: { palettes: { world: { roles: { canvas: "#336699" } } } }
  });
  const { child } = mountCanvas(facade);
  child.setScene(true);
  await child.save();
  const layers = clone(child.draft.values);
  child.newLook();
  await child.save();

  const registered = facade.state.registers.at(-1).preset.values.background;
  assert.equal(registered.color.value, "#336699");
  assert.equal(registered.live, null);
  assert.deepEqual(registered.texture, layers.texture);
  assert.deepEqual(registered.picture, layers.picture);
  assert.deepEqual(registered.lighting, layers.lighting);
});

test("picture picker and Clear autosave the canonical background root", async () => {
  const facade = createFacade();
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();
  await child.save();
  const id = child.selectedPresetId;
  const appliesBefore = facade.state.applies.length;
  const revisionBefore = facade.state.revision;

  click(host.querySelector('[data-ap-canvas-action="picture-pick"]'));
  await child.save();
  assert.equal(facade.state.applies.length, appliesBefore + 1);
  const request = facade.state.applies.at(-1);
  assert.equal(request.expectedRevision, revisionBefore);
  assert.equal(request.patch.set.background.picture.enabled, true);
  assert.equal(request.patch.set.background.picture.asset.src, "images/picked.png");
  assert.equal(request.patch.set.backgroundMode, undefined, "shared canvas keeps its authority shape");
  assert.equal(previews.at(-1).picture.enabled, true);
  assert.equal(facade.state.registers.at(-1).preset.id, id);

  const mode = host.querySelector("[data-ap-canvas-picture-mode]");
  mode.value = "tile";
  change(mode);
  await child.save();
  assert.equal(facade.state.applies.at(-1).patch.set.background.picture.mode, "tile");

  click(host.querySelector('[data-ap-canvas-action="picture-clear"]'));
  await child.save();
  const cleared = facade.state.applies.at(-1).patch.set.background.picture;
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.asset, null);
  assert.equal(cleared.mode, "tile", "explicit Clear preserves the other picture values");
});

test("texture picker retains missing definitions and clamps scale and strength", async () => {
  const values = backgroundValues({
    texture: { enabled: true, definitionId: "test:texture-missing", scale: 1.5, strength: 0.4 }
  });
  const facade = createFacade({ shared: values });
  const { child, host } = mountCanvas(facade);
  child.newLook();
  await child.save();

  const select = host.querySelector("[data-ap-canvas-texture]");
  assert.ok(select.querySelector('option[value="test:texture-missing"]'));
  assert.equal(select.querySelector('option[value="test:texture-missing"]').selected, true);

  select.value = "";
  change(select);
  assert.equal(child.draft.values.texture.enabled, false);
  assert.equal(child.draft.values.texture.definitionId, "test:texture-missing");

  const scale = host.querySelector("[data-ap-canvas-texture-scale]");
  scale.value = "99";
  input(scale);
  const strength = host.querySelector("[data-ap-canvas-texture-strength]");
  strength.value = "-4";
  input(strength);
  assert.equal(child.draft.values.texture.scale, 20);
  assert.equal(child.draft.values.texture.strength, 0);
  assert.equal(host.querySelector("[data-ap-canvas-texture-scale-number]").value, "20",
    "the numeric readout follows the slider");
  await child.save();
  assert.equal(facade.state.applies.at(-1).patch.set.background.texture.scale, 20);
  assert.equal(facade.state.applies.at(-1).patch.set.background.texture.strength, 0);

  const next = host.querySelector("[data-ap-canvas-texture]");
  next.value = "test:texture-grain";
  change(next);
  await child.save();
  assert.equal(facade.state.applies.at(-1).patch.set.background.texture.definitionId, "test:texture-grain");
});

test("lighting values autosave with bounds and ordered radii", async () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  child.newLook();
  await child.save();

  const strength = host.querySelector("[data-ap-canvas-light-strength]");
  strength.value = "4";
  input(strength);
  const start = host.querySelector("[data-ap-canvas-light-start]");
  start.value = "0.9";
  input(start);
  const end = host.querySelector("[data-ap-canvas-light-end]");
  end.value = "0.01";
  input(end);
  assert.equal(child.draft.values.lighting.vignette.strength, 1);
  assert.ok(child.draft.values.lighting.vignette.start < child.draft.values.lighting.vignette.end);

  const color = host.querySelector("[data-ap-canvas-light-color]");
  color.value = "#102030";
  input(color);
  const enabled = host.querySelector("[data-ap-canvas-lighting-enabled]");
  enabled.checked = false;
  change(enabled);
  await child.save();

  const saved = facade.state.applies.at(-1).patch.set.background.lighting;
  assert.equal(saved.enabled, false);
  assert.equal(saved.vignette.color.value, "#102030");
  assert.ok(saved.vignette.start >= 0 && saved.vignette.start < saved.vignette.end);
  assert.ok(saved.vignette.end <= 1 && saved.vignette.end > saved.vignette.start);
  assert.equal(facade.state.applies.at(-1).patch.set.background.frame.enabled, true,
    "the existing frame data is carried unchanged");
});

test("scene colour replaces only the effective base colour and preserves every layer", async () => {
  const facade = createFacade({
    scenario: { palettes: { world: { roles: { canvas: "#224466" } } } }
  });
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();
  await child.save();
  child.draft.values.picture = {
    enabled: true, asset: { src: "images/bg.png" }, mode: "tile", scale: 1,
    crop: { x: 0.5, y: 0.5 }, tint: null, brightness: 1, textureOverlay: false
  };
  child.markChanged();
  await child.save();
  const before = clone(child.draft.values);

  child.setScene(true);
  await child.save();

  assert.deepEqual(child.draft.values.live, { source: "world", role: "canvas" });
  assert.deepEqual(child.draft.values.picture, before.picture);
  assert.deepEqual(child.draft.values.texture, before.texture);
  assert.deepEqual(child.draft.values.lighting, before.lighting);
  assert.equal(previews.at(-1).color, "#224466");
  assert.equal(facade.state.applies.at(-1).patch.set.background.color.value, before.color.value);
});

test("shared, private and viewer canvas targets keep their authority roots", async () => {
  const sharedFacade = createFacade({ revision: 7 });
  const shared = mountCanvas(sharedFacade);
  shared.child.newLook();
  await shared.child.save();
  assert.deepEqual(sharedFacade.state.applies[0].target, SHARED_TARGET);
  assert.equal(sharedFacade.state.applies[0].expectedRevision, 7);
  assert.ok(sharedFacade.state.applies[0].patch.set.background);
  assert.equal(sharedFacade.state.applies[0].patch.set.backgroundMode, undefined);

  const privateFacade = createFacade();
  const privatePanel = mountCanvas(privateFacade, {
    target: PRIVATE_TARGET, root: "background", modePersonal: false
  });
  privatePanel.child.newLook();
  await privatePanel.child.save();
  assert.deepEqual(privateFacade.state.applies[0].target, PRIVATE_TARGET);
  assert.ok(privateFacade.state.applies[0].patch.set.background);

  const viewerFacade = createFacade();
  const viewer = mountCanvas(viewerFacade, { target: VIEWER_TARGET });
  viewer.child.newLook();
  await viewer.child.save();
  const request = viewerFacade.state.applies[0];
  assert.equal(request.patch.set.backgroundMode, "personal");
  assert.ok(request.patch.set.personalBackground);
  assert.equal(request.patch.set.background, undefined);
});

test("a rejected canvas write recovers the persisted look and exposes Retry", async () => {
  const presets = [canvasPreset("user-gm1:canvas-9", "Saved", backgroundValues({ color: literal("#333333") }))];
  const facade = createFacade({ presets });
  const { child, host } = mountCanvas(facade);
  click(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-9"]'));
  await child.save();
  const persisted = hexOf(child.draft.values.color);

  facade.state.failNextApply = { code: "conflict", message: "denied" };
  const color = host.querySelector("[data-ap-canvas-light-color]");
  color.value = "#abcdef";
  input(color);
  await child.save();

  assert.equal(hexOf(child.draft.values.lighting.vignette.color), "#080400",
    "the last persisted value is restored");
  assert.equal(hexOf(child.draft.values.color), persisted);
  assert.match(child.error, /conflict/);
  const inline = host.querySelector(".jn-ap-canvas-error");
  assert.ok(inline);
  assert.match(inline.textContent, /conflict/);
  const retry = inline.querySelector('[data-ap-canvas-action="retry"]');
  assert.ok(retry);
  click(retry);
  await child.save();
  assert.equal(hexOf(child.draft.values.lighting.vignette.color), "#abcdef");
  assert.equal(child.error, "");
});

test("Canvas rename and delete use labelled actions and confirmation", async () => {
  const presets = [canvasPreset("user-gm1:canvas-4", "Old board", backgroundValues())];
  const facade = createFacade({ presets });
  const { child, host } = mountCanvas(facade);

  click(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-4"] .jn-ap-look-more'));
  click(host.querySelector('[data-ap-canvas-action="preset-rename"]'));
  const field = host.querySelector("[data-ap-canvas-rename-input]");
  field.value = "New board";
  input(field);
  keydown(field, "Enter");
  await child.save();
  assert.equal(facade.state.registers.at(-1).preset.label, "New board");

  dblclick(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-4"]'));
  const second = host.querySelector("[data-ap-canvas-rename-input]");
  second.value = "Double board";
  input(second);
  click(host.querySelector('[data-ap-canvas-action="preset-rename-save"]'));
  await child.save();
  assert.equal(facade.state.registers.at(-1).preset.label, "Double board");

  click(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-4"] .jn-ap-look-more'));
  click(host.querySelector('[data-ap-canvas-action="preset-delete"]'));
  assert.match(host.querySelector(".jn-ap-inline-confirm").textContent, /JN\.Appearance\.DeletePresetFallback/);
  click(host.querySelector('[data-ap-canvas-action="preset-delete-confirm"]'));
  await child.save();
  assert.deepEqual(facade.state.removed, ["user-gm1:canvas-4"]);
  assert.equal(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-4"]'), null);
});

test("built-in canvas selection applies but never registers a preset", async () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  click(host.querySelector('[data-ap-canvas-preset="journalinator:background-parchment"]'));
  await child.save();

  assert.equal(facade.state.applies.length, 1);
  assert.equal(facade.state.registers.length, 0);
  assert.equal(hexOf(child.draft.values.color), "#d8c7a0");
  assert.equal(child.draft.values.frame.enabled, true, "selection never rewrites saved frame data");
  assert.equal(child.draft.values.frame.edges.top.thickness, 4);
});

test("notices appear for missing textures and stay hidden when clean", () => {
  const clean = mountCanvas(createFacade());
  assert.equal(clean.child.noticeLines().length, 0);

  const facade = createFacade({ shared: backgroundValues({
    texture: { enabled: true, definitionId: "test:texture-missing" }
  }) });
  const { child } = mountCanvas(facade);
  const lines = child.noticeLines();
  assert.ok(lines.some(line => /test:texture-missing/.test(line)));
});

test("rerender preserves the expanded row, focus and scroll offset", () => {
  const presets = [canvasPreset("user-gm1:canvas-5", "Saved", backgroundValues())];
  const facade = createFacade({ presets });
  const { child, host } = mountCanvas(facade);
  click(host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-5"]'));
  const select = host.querySelector("[data-ap-canvas-texture]");
  select.focus();
  host.querySelector(".jn-ap-canvas-editor").scrollTop = 24;

  child.render();
  assert.ok(host.querySelector('[data-ap-canvas-look="user-gm1:canvas-5"] .jn-ap-canvas-controls'));
  assert.equal(document.activeElement, host.querySelector("[data-ap-canvas-texture]"));
  assert.equal(host.querySelector(".jn-ap-canvas-editor").scrollTop, 24);
});

test("parent keeps the Canvas content below fixed tabs and utilities", async () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade);
  panel.requestTab("canvas");
  const child = panel.canvasPanel;
  assert.ok(child);
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 1);
  assert.ok(host.querySelector(".jn-ap-tabs"));
  assert.ok(host.querySelector(".jn-ap-utilities"));
  assert.ok(host.querySelector(".jn-ap-content .jn-ap-canvas-editor"));
  assert.equal(host.querySelector('[data-ap-action="new"]'), null,
    "the Canvas tab has no New background workflow");
  assert.ok(host.querySelector('[data-ap-action="scene"]'));

  panel.render();
  assert.equal(panel.canvasPanel, child);
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 1);

  panel.requestTab("interface");
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 0);
  panel.requestTab("canvas");
  assert.equal(panel.canvasPanel, child);
});

test("parent retargets only the Canvas child and preserves an unrelated Interface state", () => {
  const facade = createFacade();
  const { panel } = mountParent(facade);
  const changed = panel.setBackgroundContext({
    target: PRIVATE_TARGET, root: "background", modePersonal: false
  });
  assert.equal(changed, true);
  assert.equal(panel.canvasPanel, null);
  panel.requestTab("canvas");
  assert.deepEqual(panel.canvasPanel.target, PRIVATE_TARGET);
});

test("Canvas without a background target renders the compact unavailable state", async () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade, { backgroundTarget: null });
  panel.requestTab("canvas");

  assert.equal(panel.canvasPanel, null);
  assert.ok(host.querySelector(".jn-ap-canvas-disabled"));
  assert.match(host.querySelector(".jn-ap-canvas-disabled").textContent, /unavailable/);
  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector('[data-ap-action="notices"]'), null,
    "the unavailable state is plain text, not a notice popover");
});

test("the shared utility row drives the Canvas scene toggle", async () => {
  const facade = createFacade({
    scenario: { palettes: { world: { roles: { canvas: "#336699" } } } }
  });
  const { panel, host, backgroundPreviews } = mountParent(facade);
  panel.requestTab("canvas");

  const toggle = host.querySelector('[data-ap-action="scene"]');
  assert.equal(toggle.getAttribute("role"), "switch");
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  click(toggle);
  await panel.save();

  assert.equal(panel.canvasPanel.sceneOn, true);
  assert.equal(host.querySelector('[data-ap-action="scene"]').getAttribute("aria-checked"), "true");
  assert.deepEqual(facade.state.applies.at(-1).patch.set.background.live, { source: "world", role: "canvas" });
  assert.equal(backgroundPreviews.at(-1).color, "#336699");

  click(host.querySelector('[data-ap-action="scene"]'));
  await panel.save();
  assert.equal(panel.canvasPanel.sceneOn, false);
  assert.equal(facade.state.applies.at(-1).patch.set.background.live, null);
});

test("parent notices show Canvas diagnostics inline with Dismiss", () => {
  const facade = createFacade({ shared: backgroundValues({
    texture: { enabled: true, definitionId: "test:texture-missing" }
  }) });
  const { panel, host } = mountParent(facade);
  panel.requestTab("canvas");

  const banner = host.querySelector(".jn-ap-notices");
  assert.ok(banner && !banner.hidden, "the notice is an inline banner");
  assert.match(banner.textContent, /test:texture-missing/);
  const dismiss = banner.querySelector('[data-ap-action="notices-close"]');
  assert.ok(dismiss);
  click(dismiss);
  assert.equal(host.querySelector(".jn-ap-notices").hidden, true);
});
