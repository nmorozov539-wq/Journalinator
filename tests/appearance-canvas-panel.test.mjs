/**
 * Stage 2 Canvas tab: draft state, editor groups, preset rail and parent
 * integration. The facade follows the public appearance shape; no Foundry
 * globals or timers are involved.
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
  "JN.Appearance.New": "New",
  "JN.Appearance.Sealed": "Sealed",
  "JN.Appearance.Color": "Color",
  "JN.Appearance.Hex": "Hex",
  "JN.Appearance.Swatches": "Swatches",
  "JN.Appearance.Done": "Done",
  "JN.Appearance.Save": "Save",
  "JN.Appearance.Cancel": "Cancel",
  "JN.Appearance.Revert": "Revert",
  "JN.Appearance.ResetDefaults": "Reset defaults",
  "JN.Appearance.Discard": "Discard",
  "JN.Appearance.KeepEditing": "Keep editing",
  "JN.Appearance.DiscardPrompt": "Discard changes?",
  "JN.Appearance.RemoteUpdated": "Shared look updated",
  "JN.Appearance.Reload": "Reload",
  "JN.Appearance.SaveFailed": "Could not save",
  "JN.Appearance.SceneReady": "Scene: {scene} · ready",
  "JN.Appearance.SceneLoading": "Loading…",
  "JN.Appearance.LastGood": "Last good palette",
  "JN.Appearance.SceneFallback": "Scene colors unavailable — using fallback",
  "JN.Canvas.SceneToggle": "Use scene color",
  "JN.Canvas.BaseColor": "Base color",
  "JN.Canvas.Texture": "Texture",
  "JN.Canvas.Picture": "Picture",
  "JN.Canvas.Lighting": "Lighting",
  "JN.Canvas.Frame": "Frame",
  "JN.Canvas.TextureNone": "None",
  "JN.Canvas.UnavailableDefinition": "Unavailable: {id}",
  "JN.Canvas.MissingTexture": "Texture {id} is missing",
  "JN.Canvas.Scale": "Scale",
  "JN.Canvas.Strength": "Strength",
  "JN.Canvas.PictureEnable": "Show picture",
  "JN.Canvas.PictureLoading": "Loading",
  "JN.Canvas.PictureLoaded": "Loaded",
  "JN.Canvas.PictureNone": "No picture",
  "JN.Canvas.PicturePick": "Choose picture",
  "JN.Canvas.PictureRemove": "Remove picture",
  "JN.Canvas.PictureMode": "Mode",
  "JN.Canvas.PictureTiles": "Tiles",
  "JN.Canvas.PictureCover": "Full coverage",
  "JN.Canvas.LightingEnable": "Use lighting",
  "JN.Canvas.VignetteColor": "Vignette color",
  "JN.Canvas.Start": "Start",
  "JN.Canvas.End": "End",
  "JN.Canvas.WarmHighlight": "Warm highlight",
  "JN.Canvas.FrameEnable": "Show frame",
  "JN.Canvas.FrameDefinition": "Frame style",
  "JN.Canvas.FrameCustom": "Custom",
  "JN.Canvas.FrameSides": "Frame sides",
  "JN.Canvas.EdgeType": "Type",
  "JN.Canvas.EdgeEmpty": "Empty",
  "JN.Canvas.EdgeSolid": "Solid",
  "JN.Canvas.EdgeImage": "Image",
  "JN.Canvas.Thickness": "Thickness",
  "JN.Canvas.EdgeColor": "Edge color",
  "JN.Canvas.EdgeImagePick": "Choose image",
  "JN.Canvas.EdgeFit": "Fit",
  "JN.Canvas.FitStretch": "Stretch",
  "JN.Canvas.FitRepeat": "Repeat",
  "JN.Canvas.FitContain": "Fit",
  "JN.Canvas.Corners": "Corners",
  "JN.Canvas.CornerTopLeft": "Top left",
  "JN.Canvas.CornerTopRight": "Top right",
  "JN.Canvas.CornerBottomLeft": "Bottom left",
  "JN.Canvas.CornerBottomRight": "Bottom right",
  "JN.Canvas.CornerClear": "Clear corner",
  "JN.Canvas.CornerOwnership": "Corner ownership",
  "JN.Canvas.OwnerHorizontal": "Horizontal",
  "JN.Canvas.OwnerVertical": "Vertical",
  "JN.Canvas.NewToCustomize": "Choose New to customize",
  "JN.Canvas.NewLook": "Canvas look",
  "JN.Canvas.Presets": "Canvas looks",
  "JN.Canvas.Unavailable": "Canvas appearance is unavailable",
  "JN.Canvas.UnavailableHint": "Open a board with an editable background",
  "JN.Canvas.SideTop": "Top",
  "JN.Canvas.SideRight": "Right",
  "JN.Canvas.SideBottom": "Bottom",
  "JN.Canvas.SideLeft": "Left"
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
      enabled: false,
      definitionId: null,
      edges: {
        top: emptyEdge("#3a2c20"), right: emptyEdge("#3a2c20"),
        bottom: emptyEdge("#3a2c20"), left: emptyEdge("#3a2c20")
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

const FRAME_DEFINITIONS = [
  {
    schemaVersion: 1, id: "journalinator:frame-none", provider: "journalinator", kind: "frame",
    label: "No frame", preview: null, defaults: { enabled: false }
  },
  {
    schemaVersion: 1, id: "test:frame-ornate", provider: "test", kind: "frame",
    label: "Ornate", preview: null,
    defaults: {
      enabled: true,
      edges: {
        top: { type: "solid", thickness: 6, color: literal("#222222"), asset: null, fit: "stretch" },
        right: emptyEdge("#222222"), bottom: emptyEdge("#222222"), left: emptyEdge("#222222")
      }
    }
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

const SWATCHES = [
  {
    schemaVersion: 1, id: "test:red", provider: "test", kind: "swatch",
    label: "Red", preview: null, defaults: { color: "#ff0000" }
  },
  {
    schemaVersion: 1, id: "test:blue", provider: "test", kind: "swatch",
    label: "Blue", preview: null, defaults: { color: "#0000ff" }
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
    listeners: [],
    presets: clone(presets),
    palettes: scenario.palettes ?? {},
    diagnostics: [],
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
    if (scenario.staleOnApply) {
      return { ok: false, changed: false, revision: state.revision, error: { code: "staleRevision", message: "stale" } };
    }
    const target = request.target;
    const root = rootFor(target);
    const patch = request.patch ?? {};
    if (patch.set?.[root]) valuesFor(target).definitionId = patch.set[root].definitionId;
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
      }
    },
    definitions: {
      list: ({ kind } = {}) => {
        if (kind === "texture") return clone(TEXTURE_DEFINITIONS);
        if (kind === "frame") return clone(FRAME_DEFINITIONS);
        if (kind === "background") return clone(BACKGROUND_DEFINITIONS);
        if (kind === "swatch") return clone(SWATCHES);
        return [];
      },
      get: (kind, id) => {
        const list = kind === "texture" ? TEXTURE_DEFINITIONS
          : kind === "frame" ? FRAME_DEFINITIONS
            : kind === "swatch" ? SWATCHES : BACKGROUND_DEFINITIONS;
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

function change(element) {
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function input(element) {
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function escapeKey(element) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function mountCanvas(facade, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const afterSaves = [];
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
    onAfterSave: () => afterSaves.push(true),
    getSceneName: options.getSceneName ?? (() => "Harbor")
  });
  child.mount(host);
  return { child, host, previews, afterSaves };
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
});

test("markup opens every group in an editor/rail split with seeded controls", () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);

  assert.ok(host.querySelector(".jn-ap-canvas-editor"));
  assert.ok(host.querySelector(".jn-ap-canvas-rail"));
  assert.equal(host.querySelectorAll("details").length, 0, "no accordions");
  assert.deepEqual(
    [...host.querySelectorAll("[data-ap-canvas-group]")].map(group => group.dataset.apCanvasGroup),
    ["base", "texture", "picture", "lighting", "frame"]
  );
  assert.ok(host.querySelector("[data-ap-canvas-scene]"));
  assert.ok(host.querySelector('[data-ap-canvas-color="base"]'));
  assert.ok(host.querySelector("[data-ap-canvas-texture]"));
  assert.ok(host.querySelector("[data-ap-canvas-picture]"));
  assert.ok(host.querySelector("[data-ap-canvas-frame-enabled]"));
  assert.ok(host.querySelector("[data-ap-canvas-lighting-enabled]"));
  assert.ok(host.querySelector("[data-ap-canvas-new]"));
  assert.ok(host.querySelector('[data-ap-canvas-preset="journalinator:background-stylized"]'));
  assert.equal(host.querySelectorAll("[data-ap-canvas-rail]").length > 0, true);
  assert.equal(child.isDirty(), false);
  assert.equal(child.isSealedSelection(), true, "the matching built-in starts sealed");
  assert.equal(host.querySelector(".jn-ap-canvas-fieldset").disabled, true);
});

test("base colour edits preview without writing settings", () => {
  const facade = createFacade();
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();

  click(host.querySelector('[data-ap-canvas-color="base"]'));
  const popover = host.querySelector(".jn-ap-canvas-color-popover");
  assert.equal(popover.hidden, false);
  assert.equal(popover.querySelectorAll("[data-ap-canvas-color-swatch]").length, 2);

  const native = host.querySelector("[data-ap-canvas-color-native]");
  native.value = "#123456";
  input(native);

  assert.equal(child.isDirty(), true);
  assert.equal(child.draft.values.color.value, "#123456");
  assert.equal(previews.at(-1).color, "#123456");
  assert.equal(facade.state.applies.length, 0);

  click(host.querySelector('[data-ap-canvas-color-swatch="test:blue"]'));
  assert.equal(previews.at(-1).color, "#0000ff");
  escapeKey(host);
  assert.equal(child.hasOpenPopover(), false);
});

test("Save writes the background root and personal mode for a viewer", async () => {
  const sharedFacade = createFacade({ revision: 7 });
  const shared = mountCanvas(sharedFacade);
  shared.child.newLook();
  shared.child.draft.values.color = literal("#123456");
  shared.child.applyDraftChange();
  await shared.child.save();

  assert.equal(sharedFacade.state.applies.length, 1);
  assert.equal(sharedFacade.state.applies[0].expectedRevision, 7);
  assert.equal(sharedFacade.state.applies[0].patch.set.background.color.value, "#123456");
  assert.equal(sharedFacade.state.applies[0].patch.set.backgroundMode, undefined);
  assert.equal(shared.child.isDirty(), false);
  assert.equal(shared.afterSaves.length, 1);

  const viewerFacade = createFacade();
  const viewer = mountCanvas(viewerFacade, { target: VIEWER_TARGET });
  viewer.child.newLook();
  viewer.child.draft.values.color = literal("#654321");
  viewer.child.applyDraftChange();
  await viewer.child.save();

  const request = viewerFacade.state.applies[0];
  assert.equal(request.patch.set.personalBackground.color.value, "#654321");
  assert.equal(request.patch.set.backgroundMode, "personal");

  const privateFacade = createFacade();
  const privatePanel = mountCanvas(privateFacade, {
    target: PRIVATE_TARGET, root: "background", modePersonal: false
  });
  privatePanel.child.newLook();
  privatePanel.child.draft.values.color = literal("#abcdef");
  privatePanel.child.applyDraftChange();
  await privatePanel.child.save();
  const privateRequest = privateFacade.state.applies[0];
  assert.deepEqual(privateRequest.target, PRIVATE_TARGET);
  assert.equal(privateRequest.patch.set.background.color.value, "#abcdef");
  assert.equal(privateRequest.patch.set.backgroundMode, undefined);
});

test("Cancel and Revert restore the saved draft without writing", () => {
  const facade = createFacade();
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();
  child.draft.values.color = literal("#ff00ff");
  child.applyDraftChange();
  assert.equal(child.isDirty(), true);

  child.revert();
  assert.equal(child.isDirty(), false);
  assert.equal(previews.at(-1).color, "#5f4230");
  assert.equal(facade.state.applies.length, 0);

  child.draft.values.color = literal("#00ff00");
  child.applyDraftChange();
  const closes = [];
  child.onRequestClose = () => closes.push(true);
  child.cancel();
  assert.equal(child.isDirty(), false);
  assert.equal(closes.length, 0, "Cancel only discards; the parent owns closing");
  assert.ok(host.querySelector(".jn-ap-canvas-editor"), "discard re-renders in place");
});

test("Reset defaults previews defaults and saves an unset", async () => {
  const facade = createFacade();
  const { child, previews } = mountCanvas(facade);

  child.resetDefaults();
  assert.equal(child.isDirty(), true);
  assert.equal(previews.at(-1).color, "#101010");
  assert.equal(facade.state.applies.length, 0);
  await child.save();

  const request = facade.state.applies[0];
  assert.deepEqual(request.patch.unset, ["/background"]);
  assert.deepEqual(request.patch.set, {});

  const viewerFacade = createFacade();
  const viewer = mountCanvas(viewerFacade, { target: VIEWER_TARGET });
  viewer.child.resetDefaults();
  await viewer.child.save();
  assert.deepEqual(viewerFacade.state.applies[0].patch.unset, ["/personalBackground"]);
  assert.deepEqual(viewerFacade.state.applies[0].patch.set, { backgroundMode: "personal" });
});

test("scene hookup sets only the canvas live colour and reports status", () => {
  const facade = createFacade({
    scenario: {
      palettes: { viewer: { roles: { canvas: "#336699" } }, world: { roles: { canvas: "#224466" } } }
    }
  });
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();

  const scene = host.querySelector("[data-ap-canvas-scene]");
  scene.checked = true;
  change(scene);

  assert.deepEqual(child.draft.values.live, { source: "world", role: "canvas" },
    "the shared board follows the authoritative world palette");
  assert.equal(previews.at(-1).live.role, "canvas");
  assert.equal(previews.at(-1).color, "#224466", "the resolver substitutes the canvas colour");
  assert.match(host.querySelector(".jn-ap-status").textContent, /Harbor · ready/);

  const refresh = host.querySelector("[data-ap-canvas-scene]");
  refresh.checked = false;
  change(refresh);
  assert.equal(child.draft.values.live, null);
  assert.equal(child.draft.values.color.value, "#5f4230", "the requested colour is retained");
});

test("viewer scene status reads the viewer palette", () => {
  const facade = createFacade({
    scenario: { status: { viewer: { status: "loading", hasPalette: true }, world: null } }
  });
  const { child, host } = mountCanvas(facade, { target: VIEWER_TARGET });
  child.newLook();
  const scene = host.querySelector("[data-ap-canvas-scene]");
  scene.checked = true;
  change(scene);

  assert.equal(child.draft.values.live.source, "viewer");
  assert.equal(host.querySelector(".jn-ap-status").textContent, STRINGS["JN.Appearance.LastGood"]);
});

test("a missing saved texture stays selected and disabling keeps its definition", () => {
  const values = backgroundValues({
    texture: { enabled: true, definitionId: "test:texture-missing", scale: 1.5, strength: 0.4 }
  });
  const facade = createFacade({ shared: values });
  const { child, host } = mountCanvas(facade);

  const select = host.querySelector("[data-ap-canvas-texture]");
  const missing = select.querySelector('option[value="test:texture-missing"]');
  assert.ok(missing);
  assert.equal(missing.selected, true);
  assert.match(host.querySelector(".jn-ap-canvas-warning-row").textContent, /test:texture-missing/);

  select.value = "";
  change(select);
  assert.equal(child.draft.values.texture.enabled, false);
  assert.equal(child.draft.values.texture.definitionId, "test:texture-missing",
    "None keeps the saved selection");

  const scale = host.querySelector("[data-ap-canvas-texture-scale]");
  scale.value = "2.5";
  input(scale);
  const strength = host.querySelector("[data-ap-canvas-texture-strength]");
  strength.value = "0.25";
  input(strength);
  assert.equal(child.draft.values.texture.scale, 2.5);
  assert.equal(child.draft.values.texture.strength, 0.25);
  assert.equal(facade.state.applies.length, 0);

  const next = host.querySelector("[data-ap-canvas-texture]");
  next.value = "test:texture-grain";
  change(next);
  assert.equal(child.draft.values.texture.enabled, true);
  assert.equal(child.draft.values.texture.definitionId, "test:texture-grain");
});

test("picture picks, removes and clears on disable with only two modes", async () => {
  const facade = createFacade();
  const { child, host, previews } = mountCanvas(facade);
  child.newLook();

  const modes = [...host.querySelectorAll("[data-ap-canvas-picture-mode] option")].map(option => option.value);
  assert.deepEqual(modes, ["tile", "cover"]);

  click(host.querySelector("[data-ap-canvas-picture]"));
  assert.equal(host.querySelector(".jn-ap-canvas-picture-state").textContent, STRINGS["JN.Canvas.PictureLoading"]);
  await flush();

  assert.equal(child.draft.values.picture.enabled, true);
  assert.equal(child.draft.values.picture.asset.src, "images/picked.png");
  assert.equal(previews.at(-1).picture.enabled, true);
  assert.equal(facade.state.applies.length, 0);

  click(host.querySelector("[data-ap-canvas-picture-remove]"));
  assert.equal(child.draft.values.picture.asset, null);

  const enable = host.querySelector("[data-ap-canvas-picture-enabled]");
  enable.checked = true;
  change(enable);
  click(host.querySelector("[data-ap-canvas-picture]"));
  await flush();
  assert.ok(child.draft.values.picture.asset);

  const disable = host.querySelector("[data-ap-canvas-picture-enabled]");
  disable.checked = false;
  change(disable);
  assert.equal(child.draft.values.picture.enabled, false);
  assert.equal(child.draft.values.picture.asset, null);
});

test("frame sides edit independently and corners and ownership update the draft", async () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  child.newLook();

  const enabled = host.querySelector("[data-ap-canvas-frame-enabled]");
  enabled.checked = true;
  change(enabled);
  assert.equal(child.draft.values.frame.enabled, true);

  click(host.querySelector('[data-ap-frame-side="right"]'));
  assert.equal(child.selectedSide, "right");
  assert.equal(host.querySelector('[data-ap-frame-side="right"]').getAttribute("aria-pressed"), "true");

  const type = host.querySelector("[data-ap-frame-edge-type]");
  type.value = "solid";
  change(type);
  const thickness = host.querySelector("[data-ap-canvas-frame-thickness]");
  thickness.value = "12";
  input(thickness);
  const thicknessNumber = host.querySelector("[data-ap-canvas-frame-thickness-number]");
  thicknessNumber.value = "14";
  change(thicknessNumber);
  const fit = host.querySelector("[data-ap-frame-edge-fit]");
  fit.value = "repeat";
  change(fit);

  assert.equal(child.draft.values.frame.edges.right.type, "solid");
  assert.equal(child.draft.values.frame.edges.right.thickness, 14);
  assert.equal(child.draft.values.frame.edges.right.fit, "repeat");
  assert.equal(child.draft.values.frame.edges.top.thickness, 0, "top stays independent");

  click(host.querySelector('[data-ap-canvas-color="edge"]'));
  const native = host.querySelector("[data-ap-canvas-color-native]");
  native.value = "#abcdef";
  input(native);
  assert.equal(child.draft.values.frame.edges.right.color.value, "#abcdef");
  assert.equal(child.draft.values.frame.edges.left.color.value, "#3a2c20");

  click(host.querySelector('[data-ap-frame-corner="tl"]'));
  await flush();
  assert.equal(child.draft.values.frame.corners.tl.src, "images/picked.png");
  click(host.querySelector('[data-ap-frame-corner-clear="tl"]'));
  assert.equal(child.draft.values.frame.corners.tl, null);

  click(host.querySelector('[data-ap-frame-owner="vertical"]'));
  assert.equal(child.draft.values.frame.cornerOwner, "vertical");

  const imageType = host.querySelector("[data-ap-frame-edge-type]");
  imageType.value = "image";
  change(imageType);
  assert.ok(host.querySelector("[data-ap-frame-edge-image]"));
  click(host.querySelector("[data-ap-frame-edge-image]"));
  await flush();
  assert.equal(child.draft.values.frame.edges.right.asset.src, "images/picked.png");
});

test("choosing a registered frame copies its edge defaults; Custom keeps the stored edges", () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  child.newLook();

  const select = host.querySelector("[data-ap-canvas-frame-definition]");
  select.value = "test:frame-ornate";
  change(select);

  assert.equal(child.draft.values.frame.definitionId, "test:frame-ornate");
  assert.equal(child.draft.values.frame.edges.top.type, "solid");
  assert.equal(child.draft.values.frame.edges.top.thickness, 6);

  const current = host.querySelector("[data-ap-canvas-frame-definition]");
  current.value = "";
  change(current);
  assert.equal(child.draft.values.frame.definitionId, null);
  assert.equal(child.draft.values.frame.edges.top.type, "solid", "Custom keeps the edited edges");
});

test("lighting keeps every value when disabled", () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  child.newLook();

  const strength = host.querySelector("[data-ap-canvas-light-strength]");
  strength.value = "0.8";
  input(strength);
  const start = host.querySelector("[data-ap-canvas-light-start]");
  start.value = "0.2";
  input(start);
  const end = host.querySelector("[data-ap-canvas-light-end]");
  end.value = "0.9";
  input(end);

  assert.equal(child.draft.values.lighting.vignette.strength, 0.8);
  assert.equal(child.draft.values.lighting.vignette.start, 0.2);
  assert.equal(child.draft.values.lighting.vignette.end, 0.9);

  click(host.querySelector('[data-ap-canvas-color="light"]'));
  const hex = host.querySelector("[data-ap-canvas-color-hex]");
  hex.value = "#102030";
  input(hex);
  assert.equal(child.draft.values.lighting.vignette.color.value, "#102030");

  const highlight = host.querySelector("[data-ap-canvas-light-highlight]");
  highlight.checked = false;
  change(highlight);
  const enabled = host.querySelector("[data-ap-canvas-lighting-enabled]");
  enabled.checked = false;
  change(enabled);

  assert.equal(child.draft.values.lighting.enabled, false);
  assert.equal(child.draft.values.lighting.highlight, false);
  assert.equal(child.draft.values.lighting.vignette.color.value, "#102030");
  assert.equal(child.draft.values.lighting.vignette.strength, 0.8);
  assert.equal(child.draft.values.lighting.vignette.start, 0.2);
  assert.equal(child.draft.values.lighting.vignette.end, 0.9);
});

test("start and end stay ordered", () => {
  const facade = createFacade();
  const { child, host } = mountCanvas(facade);
  child.newLook();

  const start = host.querySelector("[data-ap-canvas-light-start]");
  start.value = "0.95";
  input(start);
  assert.ok(child.draft.values.lighting.vignette.start < child.draft.values.lighting.vignette.end);

  const end = host.querySelector("[data-ap-canvas-light-end]");
  end.value = "0.01";
  input(end);
  assert.ok(child.draft.values.lighting.vignette.end > child.draft.values.lighting.vignette.start);
});

test("preset rail seals built-ins, New makes a personal draft and Save persists it", async () => {
  const facade = createFacade();
  const { child, host, afterSaves } = mountCanvas(facade);

  const builtin = host.querySelector('[data-ap-canvas-preset="journalinator:background-stylized"]');
  assert.equal(builtin.dataset.apCanvasSealed, "true");
  assert.ok(builtin.querySelector(".jn-ap-lock"));
  assert.equal(host.querySelector('[data-ap-canvas-preset="journalinator:background-parchment"]').dataset.apCanvasSealed, "true");

  click(host.querySelector("[data-ap-canvas-new]"));
  assert.equal(child.selectedPresetId, "user-gm1:canvas-1");
  assert.equal(child.isDirty(), true);
  assert.equal(child.isSealedSelection(), false);
  assert.equal(host.querySelector(".jn-ap-canvas-fieldset").disabled, false);
  assert.equal(facade.state.registers.length, 0, "New alone does not persist");

  child.draft.values.color = literal("#0a0b0c");
  child.applyDraftChange();
  await child.save();

  assert.equal(facade.state.registers.length, 1);
  const { preset, options } = facade.state.registers[0];
  assert.equal(options.persist, true);
  assert.equal(preset.id, "user-gm1:canvas-1");
  assert.equal(preset.values.background.color.value, "#0a0b0c");
  assert.deepEqual(preset.unset, []);
  assert.equal(afterSaves.length, 1);
  const saved = host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-1"]');
  assert.ok(saved);
  assert.ok(saved.classList.contains("on"), "the saved personal look is selected");
});

test("a personal preset loads into the rail and selecting it previews its background", () => {
  const preset = {
    version: 1,
    id: "user-gm1:canvas-7",
    label: "Old board",
    values: {
      background: backgroundValues({
        color: literal("#222222"),
        texture: { enabled: false, definitionId: null }
      })
    },
    unset: []
  };
  const facade = createFacade({ presets: [preset] });
  const { child, host, previews } = mountCanvas(facade);

  const entry = host.querySelector('[data-ap-canvas-preset="user-gm1:canvas-7"]');
  assert.ok(entry);
  assert.match(entry.textContent, /Old board/);

  click(entry.querySelector(".jn-ap-preset-pick"));
  assert.equal(child.selectedPresetId, "user-gm1:canvas-7");
  assert.equal(child.draft.values.color.value, "#222222");
  assert.equal(previews.at(-1).color, "#222222");
  assert.ok(host.querySelector('[data-ap-canvas-preset-name]'));
});

test("selecting a sealed built-in never registers a preset on Save", async () => {
  const facade = createFacade();
  const { child } = mountCanvas(facade);
  child.newLook();
  child.selectPreset("journalinator:background-parchment");
  await child.save();

  assert.equal(facade.state.applies.length, 1);
  assert.equal(facade.state.registers.length, 0);
});

test("a stale save keeps the Canvas draft and reports inside the editor", async () => {
  const facade = createFacade({ revision: 2 });
  const { child, host } = mountCanvas(facade);
  child.newLook();
  child.draft.values.color = literal("#123456");
  child.applyDraftChange();

  facade.bumpRevision();
  await child.save();

  assert.equal(facade.state.applies.length, 0);
  assert.equal(child.isDirty(), true);
  assert.equal(child.remoteStale, true);
  assert.match(host.querySelector(".jn-ap-canvas-warning").textContent, /Shared look updated/);
});

function mountParent(facade, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const backgroundPreviews = [];
  const closes = [];
  const canvasSaves = [];
  const panel = new AppearancePanel({
    appearance: facade.api,
    user: options.user ?? { id: "gm1", isGM: true },
    t: translate,
    escape: escapeHTML,
    onPreview: value => previews.push(value),
    onRequestClose: () => closes.push(true),
    backgroundTarget: Object.hasOwn(options, "backgroundTarget") ? options.backgroundTarget : SHARED_TARGET,
    backgroundRoot: options.backgroundRoot ?? "background",
    backgroundModePersonal: options.backgroundModePersonal ?? false,
    pickImage: async () => "images/parent.png",
    onPreviewBackground: value => backgroundPreviews.push(value),
    onCanvasAfterSave: () => canvasSaves.push(true),
    getSceneName: () => "Harbor"
  });
  panel.mount(host);
  return { panel, host, previews, backgroundPreviews, closes, canvasSaves };
}

test("parent mounts the Canvas child once and does not duplicate it on re-render", () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade);

  panel.requestTab("canvas");
  const child = panel.canvasPanel;
  assert.ok(child);
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 1);
  assert.equal(host.querySelectorAll(".jn-ap-canvas-panel").length, 0, "the host is the child root");

  panel.render();
  panel.render();
  assert.equal(panel.canvasPanel, child, "the same child is reused");
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 1);

  panel.requestTab("interface");
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 0, "the element is detached, not destroyed");
  panel.requestTab("canvas");
  assert.equal(panel.canvasPanel, child);
  assert.equal(host.querySelectorAll(".jn-ap-canvas-editor").length, 1);
});

test("retargeting the Canvas child preserves an unrelated dirty Interface draft", () => {
  const facade = createFacade();
  const { panel } = mountParent(facade);
  panel.newLook();
  panel.applyColor("accent", "#123456");
  assert.equal(panel.isDirty(), true);

  const changed = panel.setBackgroundContext({
    target: PRIVATE_TARGET, root: "background", modePersonal: false
  });

  assert.equal(changed, true);
  assert.equal(panel.isDirty(), true, "the Interface draft survives the target change");
  assert.equal(panel.draft.values.roles.accent.value, "#123456");
  assert.deepEqual(panel.backgroundTarget, PRIVATE_TARGET);
  assert.equal(panel.canvasPanel, null, "the old Canvas child is rebuilt lazily");

  panel.discardDraft();
  panel.requestTab("canvas");
  assert.deepEqual(panel.canvasPanel.target, PRIVATE_TARGET);
});

test("combined Canvas dirtiness blocks tab switches and close until discarded", () => {
  const facade = createFacade();
  const { panel, host, closes } = mountParent(facade);
  panel.requestTab("canvas");
  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#333333");
  panel.canvasPanel.applyDraftChange();

  assert.equal(panel.isDirty(), true);
  panel.requestTab("interface");
  assert.equal(panel.activeTab, "canvas");
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(panel.activeTab, "interface");
  assert.equal(panel.canvasPanel.isDirty(), false);

  panel.requestTab("canvas");
  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#444444");
  panel.canvasPanel.applyDraftChange();
  panel.requestClose();
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  assert.equal(closes.length, 0);
  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(closes.length, 1);
});

test("parent delegates Save and Cancel on the Canvas tab", async () => {
  const facade = createFacade();
  const { panel, host, canvasSaves, closes } = mountParent(facade);
  panel.requestTab("canvas");
  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#555555");
  panel.canvasPanel.applyDraftChange();

  await panel.save();
  assert.equal(facade.state.applies.length, 1);
  assert.equal(canvasSaves.length, 1);

  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#666666");
  panel.canvasPanel.applyDraftChange();
  panel.cancel();
  assert.equal(facade.state.applies.length, 1, "Cancel does not write");
  assert.equal(closes.length, 1);
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, true);
});

test("a remote Canvas revision shows the parent Reload strip and reloads on confirm", () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade);
  panel.requestTab("canvas");
  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#123456");
  panel.canvasPanel.applyDraftChange();

  facade.bumpRevision();
  facade.emit();

  assert.equal(host.querySelector(".jn-ap-remote").hidden, false);
  assert.equal(panel.isDirty(), true);

  click(host.querySelector('[data-ap-action="reload"]'));
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  click(host.querySelector('[data-ap-action="discard"]'));

  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector(".jn-ap-remote").hidden, true);
  assert.equal(panel.canvasPanel.remoteStale, false);
});

test("Canvas Revert clears the parent remote strip", () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade);
  panel.requestTab("canvas");
  panel.canvasPanel.newLook();
  panel.canvasPanel.draft.values.color = literal("#123456");
  panel.canvasPanel.applyDraftChange();
  facade.bumpRevision();
  facade.emit();
  assert.equal(host.querySelector(".jn-ap-remote").hidden, false);

  panel.revert();

  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector(".jn-ap-remote").hidden, true);
});

test("Canvas renders an explanatory disabled state without a background target", async () => {
  const facade = createFacade();
  const { panel, host } = mountParent(facade, { backgroundTarget: null });
  panel.requestTab("canvas");

  assert.equal(panel.canvasPanel, null);
  assert.ok(host.querySelector(".jn-ap-canvas-disabled"));
  assert.match(host.querySelector(".jn-ap-canvas-disabled").textContent, /unavailable/);
  assert.equal(panel.isDirty(), false);
  panel.resetDefaults();
  await panel.save();
  assert.equal(facade.state.applies.length, 0);
});
