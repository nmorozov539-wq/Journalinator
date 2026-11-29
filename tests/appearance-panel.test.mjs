/**
 * Focused offline coverage for the Appearance panel component. The facade here
 * follows the public Stage 0 contract; no Foundry globals, timers or product
 * styles are involved.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  AppearancePanel, appearanceTargetFor, followStateFor, interfaceSettingsFromResolved
} from "../scripts/app/appearance-panel.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, Event, MouseEvent, KeyboardEvent } = dom.window;

const STRINGS = {
  "JN.Appearance.Title": "Appearance",
  "JN.Appearance.Interface": "Interface",
  "JN.Appearance.Canvas": "Canvas",
  "JN.Appearance.Follow": "Follow GM appearance",
  "JN.Appearance.FollowHint": "Use the shared appearance",
  "JN.Appearance.Dark": "Dark",
  "JN.Appearance.Light": "Light",
  "JN.Appearance.SceneToggle": "Use scene palette",
  "JN.Appearance.SceneReady": "Scene: {scene} · ready",
  "JN.Appearance.SceneLoading": "Loading…",
  "JN.Appearance.LastGood": "Last good palette",
  "JN.Appearance.SceneFallback": "Scene colors unavailable — using fallback",
  "JN.Appearance.New": "New",
  "JN.Appearance.Revert": "Revert",
  "JN.Appearance.ResetDefaults": "Reset defaults",
  "JN.Appearance.Save": "Save",
  "JN.Appearance.Cancel": "Cancel",
  "JN.Appearance.Discard": "Discard",
  "JN.Appearance.KeepEditing": "Keep editing",
  "JN.Appearance.DiscardPrompt": "Discard changes?",
  "JN.Appearance.RemoteUpdated": "Shared look updated",
  "JN.Appearance.Reload": "Reload",
  "JN.Appearance.Sealed": "Sealed",
  "JN.Appearance.NewLook": "New look",
  "JN.Appearance.NewToCustomize": "Choose New to customize",
  "JN.Appearance.Surfaces": "Surfaces",
  "JN.Appearance.TextEdges": "Text and edges",
  "JN.Appearance.Semantic": "Semantic",
  "JN.Appearance.Preview": "Preview",
  "JN.Appearance.Color": "Color",
  "JN.Appearance.Hex": "Hex",
  "JN.Appearance.Swatches": "Swatches",
  "JN.Appearance.Done": "Done",
  "JN.Appearance.CanvasBridge": "Canvas appearance is coming next",
  "JN.Appearance.CanvasPending": "No boards are available yet",
  "JN.Appearance.ContrastWarning": "Contrast warning",
  "JN.Appearance.SaveFailed": "Could not save",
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
  "JN.Appearance.Role.PrivateWorkspace": "Private workspace"
};

const ROLES = ["base", "panel", "raised", "control", "text", "mutedText", "border", "accent"];
const SEMANTIC = ["success", "warning", "danger", "privateWorkspace"];
const DEFAULT_DEFINITION_ID = "journalinator:interface-stylized";

const literal = value => ({ type: "literal", value });
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function interfaceValues({
  mode = "dark",
  base = "#101010", panel = "#181818", raised = "#202020", control = "#2a2a2a",
  text = "#e0e0e0", mutedText = "#a0a0a0", border = "#505050", accent = "#c08040",
  success = "#53936b", warning = "#c79848", danger = "#b04040", privateWorkspace = "#8b69a5",
  live = null
} = {}) {
  return {
    definitionId: DEFAULT_DEFINITION_ID,
    mode,
    roles: {
      base: literal(base), panel: literal(panel), raised: literal(raised), control: literal(control),
      text: literal(text), mutedText: literal(mutedText), border: literal(border), accent: literal(accent)
    },
    semantic: {
      success: literal(success), warning: literal(warning),
      danger: literal(danger), privateWorkspace: literal(privateWorkspace)
    },
    live
  };
}

const PERSONAL_VALUES = interfaceValues();
const SHARED_VALUES = interfaceValues({
  base: "#202830", panel: "#28323c", raised: "#303b46", control: "#384450",
  text: "#f0f0f0", mutedText: "#c0c0c0", border: "#607080", accent: "#4a90d9"
});
const DEFAULTS = interfaceValues({
  base: "#111111", panel: "#191919", raised: "#212121", control: "#292929",
  text: "#dddddd", mutedText: "#999999", border: "#444444", accent: "#336699",
  success: "#1f6b3a", warning: "#7a4d00", danger: "#8a1f18", privateWorkspace: "#4b2b63"
});

function hexOf(value, swatches = []) {
  if (typeof value === "string") return value.toLowerCase();
  if (!value || typeof value !== "object") return null;
  if (value.type === "literal") return String(value.value).toLowerCase();
  if (value.type === "swatch") {
    const definition = swatches.find(entry => entry.id === value.id);
    return definition?.defaults?.color?.toLowerCase() ?? value.fallback?.toLowerCase() ?? null;
  }
  return value.fallback?.toLowerCase() ?? null;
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

function resolveValues(values, scenario, swatches) {
  const roles = {};
  for (const role of ROLES) roles[role] = hexOf(values.roles?.[role], swatches) ?? "#000000";
  const semantic = {};
  for (const role of SEMANTIC) semantic[role] = hexOf(values.semantic?.[role], swatches) ?? "#000000";
  let tokens = { ...roles, semantic: { ...semantic } };
  const diagnostics = [];
  if (values.live) {
    if (scenario.liveFallback) {
      diagnostics.push({ code: "live-fallback", path: "/live", message: "no live palette" });
    } else if (scenario.liveTokens) {
      tokens = { ...tokens, ...scenario.liveTokens, semantic: { ...tokens.semantic, ...(scenario.liveTokens.semantic ?? {}) } };
    }
  }
  return {
    value: {
      definitionId: values.definitionId,
      mode: values.mode,
      roles,
      semantic,
      live: values.live ?? null,
      tokens
    },
    diagnostics
  };
}

function createFacade({
  user, interfaceValues: personalValues = PERSONAL_VALUES, sharedValues = SHARED_VALUES,
  revision = 4, followGM = false, presets = [], swatches = [], interfaceDefinitions = [], scenario = {}
} = {}) {
  const target = appearanceTargetFor(user);
  const state = {
    followGM,
    revision,
    personal: clone(personalValues),
    shared: clone(sharedValues),
    applies: [],
    registers: [],
    listeners: new Set(),
    unsubs: 0
  };

  function read() {
    if (target.kind === "viewer") {
      return {
        stored: null,
        effectiveInput: { followGM: state.followGM, interface: clone(state.personal) },
        revision: state.revision,
        diagnostics: []
      };
    }
    return {
      stored: null,
      effectiveInput: { interface: clone(state.shared) },
      revision: state.revision,
      diagnostics: []
    };
  }

  function resolve({ target: requested, draft = null } = {}) {
    const patch = draft?.set ?? {};
    const following = requested?.kind === "viewer"
      ? (typeof patch.followGM === "boolean" ? patch.followGM : state.followGM)
      : false;
    let values = clone(requested?.kind === "viewer" && following
      ? state.shared
      : (requested?.kind === "viewer" ? state.personal : state.shared));
    if ((draft?.unset ?? []).includes("/interface")) {
      values = clone(DEFAULTS);
    } else if (patch.interface) {
      values = mergeInterface(values, patch.interface);
    }
    const resolved = resolveValues(values, scenario, swatches);
    return {
      domain: requested?.kind === "viewer" ? "viewer" : "interface",
      value: requested?.kind === "viewer" ? { interface: resolved.value } : resolved.value,
      diagnostics: [...(scenario.diagnostics ?? []), ...resolved.diagnostics],
      dependencies: {},
      requestedIds: {},
      key: "fake"
    };
  }

  async function apply(request) {
    state.applies.push(clone(request));
    if (scenario.staleOnApply) {
      return { ok: false, changed: false, revision: state.revision, error: { code: "staleRevision", message: "stale revision" } };
    }
    if (scenario.failApply) {
      return { ok: false, changed: false, revision: state.revision, error: clone(scenario.failApply) };
    }
    const patch = request.patch?.set ?? {};
    if (target.kind === "viewer" && typeof patch.followGM === "boolean") {
      state.followGM = patch.followGM;
    }
    if (patch.interface) {
      const next = mergeInterface(target.kind === "viewer" ? state.personal : state.shared, patch.interface);
      if (target.kind === "viewer") state.personal = next;
      else state.shared = next;
    }
    state.revision += 1;
    return { ok: true, changed: true, revision: state.revision, diagnostics: [] };
  }

  const api = {
    settings: {
      read,
      apply
    },
    resolve,
    presets: {
      list: () => clone(presets),
      register: async (preset, options) => {
        state.registers.push({ preset: clone(preset), options: clone(options) });
        const next = presets.filter(entry => entry.id !== preset.id);
        next.push(clone(preset));
        presets = next;
        return clone(preset);
      }
    },
    definitions: {
      list: ({ kind } = {}) => (kind === "swatch" ? clone(swatches) : []),
      get: (kind, id) => {
        if (kind === "swatch") return clone(swatches.find(entry => entry.id === id) ?? null);
        if (kind === "interface") return clone(interfaceDefinitions.find(entry => entry.id === id) ?? null);
        return null;
      }
    },
    subscribe(options, listener) {
      state.listeners.add(listener);
      return () => {
        if (state.listeners.delete(listener)) state.unsubs += 1;
      };
    }
  };

  return {
    api,
    state,
    target,
    bumpRevision() { state.revision += 1; },
    emit() { for (const listener of [...state.listeners]) listener({ type: "settings", targets: [target] }); }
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

function mountPanel(facade, user, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const closes = [];
  const saves = [];
  const panel = new AppearancePanel({
    appearance: facade.api,
    user,
    t: translate,
    escape: escapeHTML,
    boardOptions: options.boardOptions ?? [],
    selectedBoard: options.selectedBoard ?? null,
    onBoardSelect: options.onBoardSelect ?? null,
    onPreview: value => previews.push(value),
    onAfterSave: () => saves.push(true),
    onRequestClose: () => closes.push(true),
    getSceneName: options.getSceneName ?? (() => "Harbor")
  });
  panel.mount(host);
  return { panel, host, previews, closes, saves };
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

function escape(element) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

async function flush() {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

function openRole(host, role) {
  click(host.querySelector(`[data-ap-role="${role}"]`));
}

test("targets: GMs edit the shared interface, players edit themselves", () => {
  assert.deepEqual(appearanceTargetFor({ id: "gm1", isGM: true }), { kind: "shared-interface" });
  assert.deepEqual(appearanceTargetFor({ id: "alex", isGM: false }), { kind: "viewer", userId: "alex" });
});

test("follow state prefers the explicit flag and falls back to background mode", () => {
  assert.equal(followStateFor({ effectiveInput: { followGM: false, backgroundMode: "follow-shared" } }), false);
  assert.equal(followStateFor({ effectiveInput: { followGM: true, backgroundMode: "personal" } }), true);
  assert.equal(followStateFor({ effectiveInput: { backgroundMode: "follow-shared" } }), true);
  assert.equal(followStateFor({ effectiveInput: { backgroundMode: "personal" } }), false);
  assert.equal(followStateFor({}), false);
});

test("interfaceSettingsFromResolved returns complete literals without mutating input", () => {
  const resolved = {
    definitionId: "journalinator:interface-stylized",
    mode: "light",
    roles: Object.fromEntries(ROLES.map((role, index) => [role, `#00000${index}`.slice(0, 7)])),
    semantic: {
      success: "#102030", warning: "#405060", danger: "#708090", privateWorkspace: "#a0b0c0"
    },
    live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" }
  };
  const before = JSON.stringify(resolved);
  const settings = interfaceSettingsFromResolved(resolved);
  assert.equal(JSON.stringify(resolved), before);
  assert.equal(settings.mode, "light");
  assert.equal(settings.definitionId, resolved.definitionId);
  assert.equal(Object.keys(settings.roles).length, 8);
  assert.equal(Object.keys(settings.semantic).length, 4);
  for (const role of ROLES) assert.equal(settings.roles[role].type, "literal");
  for (const role of SEMANTIC) assert.equal(settings.semantic[role].type, "literal");
  assert.deepEqual(settings.live, resolved.live);
  assert.notEqual(settings.live, resolved.live);
});

test("GM panel has no Follow switch and builds the Interface editor", () => {
  const gm = { id: "gm1", isGM: true };
  const facade = createFacade({ user: gm });
  const { panel, host, previews } = mountPanel(facade, gm);

  assert.equal(panel.target.kind, "shared-interface");
  assert.equal(host.querySelector(".jn-ap-follow").hidden, true);
  assert.equal(host.querySelector(".jn-ap-main").hidden, false);
  assert.ok(host.querySelector('[data-ap-tab="interface"]'));
  assert.ok(host.querySelector('[data-ap-tab="canvas"]'));
  assert.equal(host.querySelectorAll(".jn-ap-group").length, 3);
  assert.equal(host.querySelectorAll("[data-ap-role]").length, 12);
  assert.equal(host.querySelectorAll(".jn-ap-token").length, 12);
  assert.equal(previews.length, 1);
  assert.equal(previews[0].roles.accent, hexOf(SHARED_VALUES.roles.accent));
});

test("player Follow hides tabs/main and turning it off restores personal values", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, followGM: true });
  const { panel, host, previews } = mountPanel(facade, player);

  assert.equal(host.querySelector(".jn-ap-follow").hidden, false);
  assert.equal(host.querySelector(".jn-ap-main").hidden, true);
  assert.equal(host.querySelector(".jn-ap-tabs").hidden, true);
  assert.equal(previews.at(-1).roles.accent, hexOf(SHARED_VALUES.roles.accent));

  const toggle = host.querySelector('[data-ap-action="follow"]');
  toggle.checked = false;
  change(toggle);
  await flush();

  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector(".jn-ap-main").hidden, false);
  assert.equal(host.querySelector(".jn-ap-tabs").hidden, false);
  assert.equal(previews.at(-1).roles.accent, hexOf(PERSONAL_VALUES.roles.accent));
  assert.equal(host.querySelector('[data-ap-role="accent"]'), null,
    "the player base state exposes the named look, not free colour wells");
  assert.ok(host.querySelector(".jn-ap-customize-hint"));
  panel.newLook();
  const swatch = host.querySelector('[data-ap-role="accent"] .jn-ap-swatch');
  assert.equal(swatch.style.getPropertyValue("--jn-ap-well-color"), hexOf(PERSONAL_VALUES.roles.accent));
});

test("rail pins sealed built-ins and lists personal interface presets", () => {
  const player = { id: "alex", isGM: false };
  const presets = [{
    version: 1,
    id: "user-alex:saved-1",
    label: "Saved look",
    values: { interface: { mode: "light", roles: { base: literal("#eeeeee") } } },
    unset: []
  }];
  const facade = createFacade({ user: player, presets });
  const { host } = mountPanel(facade, player);

  const dark = host.querySelector('[data-ap-preset="builtin:dark"]');
  const light = host.querySelector('[data-ap-preset="builtin:light"]');
  assert.equal(dark.dataset.apSealed, "true");
  assert.equal(light.dataset.apSealed, "true");
  assert.equal(dark.querySelectorAll(".jn-ap-preset-row").length, 2);
  assert.equal(dark.querySelectorAll(".jn-ap-preset-square").length, 8);
  assert.ok(dark.querySelector(".jn-ap-lock"));

  const personal = host.querySelector('[data-ap-preset="user-alex:saved-1"]');
  assert.ok(personal);
  assert.match(personal.textContent, /Saved look/);
  assert.equal(personal.querySelectorAll(".jn-ap-preset-row").length, 2);
});

test("sealed built-in looks use shipped defaults rather than saved colours", () => {
  const player = { id: "alex", isGM: false };
  const shipped = interfaceValues({
    base: "#050505", panel: "#0a0a0a", raised: "#0f0f0f", control: "#141414",
    text: "#fafafa", mutedText: "#bbbbbb", border: "#333333", accent: "#7a4f9c"
  });
  const interfaceDefinitions = [{
    schemaVersion: 1,
    id: "journalinator:interface-stylized",
    provider: "journalinator",
    kind: "interface",
    label: "Stylized interface",
    labelKey: null,
    preview: null,
    defaults: { mode: "dark", roles: shipped.roles, semantic: shipped.semantic, live: null }
  }];
  const facade = createFacade({ user: player, interfaceDefinitions });
  const { host } = mountPanel(facade, player);

  const dark = host.querySelector('[data-ap-preset="builtin:dark"]');
  const first = dark.querySelector(".jn-ap-preset-square");
  assert.equal(first.style.getPropertyValue("--jn-ap-preset-color"), "#050505");
  assert.notEqual(first.style.getPropertyValue("--jn-ap-preset-color"), hexOf(PERSONAL_VALUES.roles.base));
});

test("role and mode changes preview, mark dirty and never write settings", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, previews } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const popover = host.querySelector(".jn-ap-color-popover");
  assert.equal(popover.hidden, false);

  const native = popover.querySelector("[data-ap-color-native]");
  native.value = "#123456";
  input(native);

  assert.equal(panel.isDirty(), true);
  assert.equal(previews.at(-1).roles.accent, "#123456");
  assert.equal(facade.state.applies.length, 0);

  const mode = host.querySelector("[data-ap-mode]");
  mode.value = "light";
  change(mode);

  assert.equal(previews.at(-1).mode, "light");
  assert.equal(facade.state.applies.length, 0);
});

test("Save writes the whole draft with the expected revision and calls onAfterSave", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, revision: 7 });
  const { panel, host, saves } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const hex = host.querySelector("[data-ap-color-hex]");
  hex.value = "#123456";
  input(hex);
  await panel.save();

  assert.equal(facade.state.applies.length, 1);
  const request = facade.state.applies[0];
  assert.equal(request.target.kind, "viewer");
  assert.equal(request.expectedRevision, 7);
  assert.equal(request.patch.set.interface.roles.accent.value, "#123456");
  assert.deepEqual(request.patch.unset, []);
  assert.equal(panel.isDirty(), false);
  assert.equal(saves.length, 1);
  assert.equal(facade.state.registers.length, 1, "a new personal look is persisted with the save");
});

test("Cancel discards the draft, previews the saved look and requests close", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, previews, closes } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#ff0000";
  input(native);
  assert.equal(panel.isDirty(), true);

  panel.cancel();

  assert.equal(panel.isDirty(), false);
  assert.equal(previews.at(-1).roles.accent, hexOf(PERSONAL_VALUES.roles.accent));
  assert.equal(closes.length, 1);
  assert.equal(facade.state.applies.length, 0);
});

test("Revert restores the last saved copy without closing", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, previews, closes } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "border");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#abcdef";
  input(native);

  panel.revert();

  assert.equal(panel.isDirty(), false);
  assert.equal(previews.at(-1).roles.border, hexOf(PERSONAL_VALUES.roles.border));
  assert.equal(closes.length, 0);
});

test("Reset defaults makes a clean draft dirty but does not write", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, previews } = mountPanel(facade, player);

  panel.resetDefaults();

  assert.equal(panel.isDirty(), true);
  assert.equal(previews.at(-1).roles.accent, hexOf(DEFAULTS.roles.accent));
  assert.equal(facade.state.applies.length, 0);
});

test("scene toggle hides the mode row, disables wells and sets live", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({
    user: player,
    scenario: { liveTokens: { base: "#223344", panel: "#2b3c4d", raised: "#344455", control: "#3d4c5b", accent: "#6699cc" } }
  });
  const { panel, host, previews } = mountPanel(facade, player, { getSceneName: () => "Harbor" });

  assert.equal(host.querySelector(".jn-ap-mode-row").hidden, false);
  const scene = host.querySelector('[data-ap-action="scene"]');
  scene.checked = true;
  change(scene);

  assert.equal(panel.draft.values.live.source, "viewer");
  assert.equal(panel.draft.values.live.surfaceRole, "surface");
  assert.equal(panel.draft.values.live.accentRole, "accent");
  assert.deepEqual(previews.at(-1).live, panel.draft.values.live);
  assert.equal(host.querySelector(".jn-ap-mode-row").hidden, true);
  assert.equal(host.querySelector('[data-ap-role="base"]').disabled, true);
  assert.match(host.querySelector(".jn-ap-status").textContent, /Harbor/);
  assert.equal(host.querySelector('[data-ap-role="base"] .jn-ap-swatch').style.getPropertyValue("--jn-ap-well-color"), "#223344");

  const off = host.querySelector('[data-ap-action="scene"]');
  off.checked = false;
  change(off);

  assert.equal(panel.draft.values.live, null);
  assert.equal(host.querySelector(".jn-ap-mode-row").hidden, false);
  assert.equal(host.querySelector('[data-ap-role="base"]'), null,
    "turning scene colours off returns a player to the named-look base state");
});

test("scene fallback diagnostics drive the palette status", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, scenario: { liveFallback: true } });
  const { host } = mountPanel(facade, player);

  const scene = host.querySelector('[data-ap-action="scene"]');
  scene.checked = true;
  change(scene);

  assert.equal(host.querySelector(".jn-ap-status").textContent, STRINGS["JN.Appearance.SceneFallback"]);
});

test("contrast and missing diagnostics appear in the inline warning strip", () => {
  const gm = { id: "gm1", isGM: true };
  const facade = createFacade({
    user: gm,
    scenario: {
      diagnostics: [
        { code: "contrast-adjusted", path: "/interface/roles/text/base", message: "text adjusted to reach 4.5" },
        { code: "missing-definition", path: "/interface/roles/accent", message: "missing interface definition x" }
      ]
    }
  });
  const { host } = mountPanel(facade, gm);

  const warning = host.querySelector(".jn-ap-warning");
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /Contrast warning/);
  assert.match(warning.textContent, /Text/);
  assert.match(warning.textContent, /Base/);
  assert.match(warning.textContent, /missing interface definition x/);
});

test("blocked close shows the confirm strip; keep editing retains, discard closes", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, closes } = mountPanel(facade, player);

  const mode = host.querySelector("[data-ap-mode]");
  mode.value = "light";
  change(mode);

  panel.requestClose();
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  assert.equal(closes.length, 0);
  assert.equal(panel.isDirty(), true);

  click(host.querySelector('[data-ap-action="keep-editing"]'));
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, true);
  assert.equal(panel.isDirty(), true);
  assert.equal(closes.length, 0);

  panel.requestClose();
  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(panel.isDirty(), false);
  assert.equal(closes.length, 1);
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, true);
});

test("tab switches prompt while dirty and proceed after discard; force close skips", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, closes } = mountPanel(facade, player);

  const mode = host.querySelector("[data-ap-mode]");
  mode.value = "light";
  change(mode);

  panel.requestTab("canvas");
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  assert.equal(panel.activeTab, "interface");

  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(panel.activeTab, "canvas");
  assert.equal(panel.isDirty(), false);

  const canvasMode = host.querySelector("[data-ap-mode]");
  assert.equal(canvasMode, null);
  assert.ok(host.querySelector(".jn-ap-canvas-disabled"),
    "without a background target the Canvas tab explains the disabled state");

  panel.requestTab("interface");
  const nextMode = host.querySelector("[data-ap-mode]");
  nextMode.value = "light";
  change(nextMode);
  assert.equal(panel.isDirty(), true);
  panel.requestClose({ force: true });
  assert.equal(panel.isDirty(), false);
  assert.equal(closes.length, 1);
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, true);
});

test("remote change while dirty shows Reload and keeps the draft until confirmed", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#123456";
  input(native);

  facade.bumpRevision();
  facade.emit();

  assert.equal(host.querySelector(".jn-ap-remote").hidden, false);
  assert.equal(panel.isDirty(), true);
  assert.equal(panel.draft.values.roles.accent.value, "#123456");

  click(host.querySelector('[data-ap-action="reload"]'));
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false);
  assert.equal(panel.isDirty(), true);

  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector(".jn-ap-remote").hidden, true);
  assert.equal(panel.draft.values.roles.accent.value, hexOf(PERSONAL_VALUES.roles.accent));
});

test("Save persists a new personal look under the user namespace", async () => {
  const player = { id: "Alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel } = mountPanel(facade, player);

  panel.newLook();
  assert.equal(panel.selectedPresetId, "user-alex:look-1");
  assert.match(panel.presetLabel, /New look/);

  panel.applyColor("accent", "#123456");
  await panel.save();

  assert.equal(facade.state.registers.length, 1);
  const { preset, options } = facade.state.registers[0];
  assert.equal(options.persist, true);
  assert.equal(preset.id, "user-alex:look-1");
  assert.ok(preset.id.startsWith("user-alex:"));
  assert.ok(preset.label.length <= 120);
  assert.equal(preset.values.interface.roles.accent.value, "#123456");
  assert.equal(panel.isDirty(), false);
});

test("Save never persists a sealed built-in look", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel } = mountPanel(facade, player);

  panel.selectPreset("builtin:light");
  panel.applyColor("accent", "#010203");
  await panel.save();

  assert.equal(facade.state.applies.length, 1);
  assert.equal(facade.state.registers.length, 0);
});

test("stale revision keeps the draft and warns without writing", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, revision: 2 });
  const { panel, host } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#123456";
  input(native);

  facade.bumpRevision();
  await panel.save();

  assert.equal(facade.state.applies.length, 0);
  assert.equal(panel.isDirty(), true);
  assert.match(host.querySelector(".jn-ap-warning").textContent, /staleRevision|Shared look updated/);
  assert.equal(host.querySelector(".jn-ap-remote").hidden, false);
});

test("color popover offers only registry swatches and native/hex apply", () => {
  const player = { id: "alex", isGM: false };
  const swatches = [
    { schemaVersion: 1, id: "test:red", provider: "test", kind: "swatch", label: "Red", labelKey: null, preview: null, defaults: { color: "#ff0000" } },
    { schemaVersion: 1, id: "test:blue", provider: "test", kind: "swatch", label: "Blue", labelKey: null, preview: null, defaults: { color: "#0000ff" } }
  ];
  const facade = createFacade({ user: player, swatches });
  const { panel, host, previews, closes } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const popover = host.querySelector(".jn-ap-color-popover");
  assert.equal(popover.hidden, false);
  assert.equal(popover.querySelectorAll("[data-ap-color-swatch]").length, 2);
  assert.deepEqual(
    [...popover.querySelectorAll("[data-ap-color-swatch]")].map(button => button.dataset.apColorSwatch),
    ["test:red", "test:blue"]
  );

  click(popover.querySelector('[data-ap-color-swatch="test:blue"]'));
  assert.equal(previews.at(-1).roles.accent, "#0000ff");

  const hex = host.querySelector("[data-ap-color-hex]");
  hex.value = "#abcdef";
  input(hex);
  assert.equal(previews.at(-1).roles.accent, "#abcdef");

  escape(host.querySelector(".jn-ap-panel"));
  assert.equal(host.querySelector(".jn-ap-color-popover").hidden, true);
  assert.equal(panel.hasOpenPopover(), false);
  assert.equal(panel.isDirty(), true);
  assert.equal(closes.length, 0);
});

test("destroy unsubscribes and later events do not repaint the panel", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);
  panel.newLook();

  openRole(host, "accent");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#123456";
  input(native);

  assert.equal(facade.state.listeners.size, 1);
  panel.destroy();
  assert.equal(facade.state.listeners.size, 0);
  assert.equal(facade.state.unsubs, 1);

  facade.bumpRevision();
  assert.doesNotThrow(() => facade.emit());
  assert.equal(panel.isDirty(), true);
  assert.equal(host.querySelector(".jn-ap-panel"), null, "a destroyed panel is removed");
});

test("players get the named base look, New unlocks colour wells, and built-ins stay sealed", () => {
  const player = { id: "alex", isGM: false };
  const playerFacade = createFacade({ user: player });
  const { panel: playerPanel, host: playerHost } = mountPanel(playerFacade, player);
  assert.equal(playerHost.querySelector('[data-ap-role="base"]'), null,
    "base player state exposes the named look and scene toggle only");
  playerPanel.newLook();
  assert.ok(playerHost.querySelector('[data-ap-role="base"]'), "New exposes editable role wells");
  playerPanel.selectPreset("builtin:light");
  assert.equal(playerHost.querySelector('[data-ap-role="base"]'), null,
    "selecting a sealed built-in returns to the named-look scope");

  const gm = { id: "gm", isGM: true };
  const gmFacade = createFacade({ user: gm });
  const { panel: gmPanel, host: gmHost } = mountPanel(gmFacade, gm);
  gmPanel.selectPreset("builtin:light");
  assert.equal(gmHost.querySelector('[data-ap-role="base"]').disabled, true,
    "GMs see the built-in composition but cannot edit a sealed look");
  assert.ok(gmHost.querySelector(".jn-ap-customize-hint"));
});

test("Reset defaults saves an interface unset, not a copy of the effective values", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel } = mountPanel(facade, player);

  panel.resetDefaults();
  await panel.save();

  assert.equal(facade.state.applies.length, 1);
  assert.deepEqual(facade.state.applies[0].patch.unset, ["/interface"]);
  assert.deepEqual(facade.state.applies[0].patch.set, {});
});

test("a dirty draft remains resolvable when Follow hides the editor", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, closes } = mountPanel(facade, player);
  panel.newLook();
  openRole(host, "accent");
  const native = host.querySelector("[data-ap-color-native]");
  native.value = "#123456";
  input(native);

  const toggle = host.querySelector('[data-ap-action="follow"]');
  toggle.checked = true;
  change(toggle);
  await flush();

  assert.equal(host.querySelector(".jn-ap-main").hidden, true);
  panel.requestClose();
  assert.equal(host.querySelector(".jn-ap-confirm").hidden, false,
    "the discard prompt is outside the hidden editor");
  click(host.querySelector('[data-ap-action="discard"]'));
  assert.equal(closes.length, 1);
});

test("scene status shows Loading and Last good from the palette service state", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  facade.api.palettes = { status: () => ({ viewer: { status: "loading", hasPalette: false }, world: null }) };
  const { host } = mountPanel(facade, player);

  const scene = host.querySelector('[data-ap-action="scene"]');
  scene.checked = true;
  change(scene);
  assert.equal(host.querySelector(".jn-ap-status").textContent, STRINGS["JN.Appearance.SceneLoading"]);

  facade.api.palettes = { status: () => ({ viewer: { status: "loading", hasPalette: true }, world: null }) };
  const refreshed = host.querySelector('[data-ap-action="scene"]');
  refreshed.checked = false;
  change(refreshed);
  const next = host.querySelector('[data-ap-action="scene"]');
  next.checked = true;
  change(next);
  assert.equal(host.querySelector(".jn-ap-status").textContent, STRINGS["JN.Appearance.LastGood"]);
});

test("an open colour popover cannot edit a sealed built-in", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);
  panel.newLook();
  openRole(host, "accent");
  assert.equal(host.querySelector(".jn-ap-color-popover").hidden, false);

  click(host.querySelector('[data-ap-preset="builtin:light"]'));

  assert.equal(host.querySelector(".jn-ap-color-popover").hidden, true);
  assert.equal(host.querySelector('[data-ap-role="base"]'), null);
});

test("the player mode selector switches named looks instead of mutating a sealed one", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);

  const mode = host.querySelector("[data-ap-mode]");
  mode.value = "light";
  change(mode);

  assert.equal(panel.selectedPresetId, "builtin:light");
  assert.equal(host.querySelector(".jn-ap-color-popover").hidden, true);
  assert.equal(host.querySelector('[data-ap-role="base"]'), null);
});

test("legacy board options are accepted but the Canvas tab no longer renders the bridge", () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { host } = mountPanel(facade, player, {
    boardOptions: [{ id: "first", label: "First" }, { id: "saved", label: "Saved" }],
    selectedBoard: "saved"
  });
  click(host.querySelector('[data-ap-tab="canvas"]'));

  assert.equal(host.querySelector("[data-ap-board]"), null);
  assert.equal(host.querySelector(".jn-ap-canvas-bridge"), null);
  assert.ok(host.querySelector(".jn-ap-canvas-disabled"));
});
