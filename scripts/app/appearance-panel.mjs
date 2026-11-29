/**
 * Appearance panel (Stage 1 shell + Interface editor).
 *
 * This component owns presentation and draft state only. It never imports
 * Foundry or DOM globals: the facade, current user and translator are injected,
 * and every element is created from the document of the supplied mount root.
 * Settings writes happen only on Save (and the direct Follow switch); role,
 * mode and scene edits stay in a local draft and are previewed through
 * `onPreview`.
 */

import { CanvasAppearancePanel } from "./canvas-appearance-panel.mjs";

const INTERFACE_ROLES = Object.freeze([
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent"
]);
const INTERFACE_SEMANTIC = Object.freeze([
  "success", "warning", "danger", "privateWorkspace"
]);

const GROUPS = Object.freeze([
  Object.freeze({
    key: "surfaces",
    titleKey: "JN.Appearance.Surfaces",
    roles: Object.freeze(["base", "panel", "raised", "control"])
  }),
  Object.freeze({
    key: "text",
    titleKey: "JN.Appearance.TextEdges",
    roles: Object.freeze(["text", "mutedText", "border", "accent"])
  }),
  Object.freeze({
    key: "semantic",
    titleKey: "JN.Appearance.Semantic",
    roles: INTERFACE_SEMANTIC
  })
]);

const ROLE_LABEL_KEYS = Object.freeze({
  base: "JN.Appearance.Role.Base",
  panel: "JN.Appearance.Role.Panel",
  raised: "JN.Appearance.Role.Raised",
  control: "JN.Appearance.Role.Control",
  text: "JN.Appearance.Role.Text",
  mutedText: "JN.Appearance.Role.Muted",
  border: "JN.Appearance.Role.Border",
  accent: "JN.Appearance.Role.Accent",
  success: "JN.Appearance.Role.Success",
  warning: "JN.Appearance.Role.Warning",
  danger: "JN.Appearance.Role.Danger",
  privateWorkspace: "JN.Appearance.Role.PrivateWorkspace"
});

const BUILTIN_LOOKS = Object.freeze([
  Object.freeze({
    id: "builtin:dark", mode: "dark", definitionId: "journalinator:interface-stylized",
    labelKey: "JN.Appearance.Dark"
  }),
  Object.freeze({
    id: "builtin:light", mode: "light", definitionId: "journalinator:interface-parchment",
    labelKey: "JN.Appearance.Light"
  })
]);

const DEFAULT_DEFINITION_ID = "journalinator:interface-stylized";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeHex(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(text);
  if (short) {
    return `#${short[1][0]}${short[1][0]}${short[1][1]}${short[1][1]}${short[1][2]}${short[1][2]}`.toLowerCase();
  }
  const long = /^#([0-9a-f]{6})$/i.exec(text);
  return long ? `#${long[1]}`.toLowerCase() : null;
}

function hexFromColorValue(value, fallback = "#000000") {
  if (typeof value === "string") return normalizeHex(value) ?? fallback;
  if (!value || typeof value !== "object") return fallback;
  return normalizeHex(value.value) ?? normalizeHex(value.fallback) ?? fallback;
}

function literal(hex) {
  return { type: "literal", value: hex };
}

function isSemantic(role) {
  return INTERFACE_SEMANTIC.includes(role);
}

/**
 * The target a user edits: GMs own the shared interface, players own their
 * personal viewer aggregate.
 */
export function appearanceTargetFor(user) {
  if (user?.isGM) return { kind: "shared-interface" };
  return { kind: "viewer", userId: user?.id };
}

/**
 * Follow state is the explicit viewer flag when present, otherwise the legacy
 * background mode is used as the fallback signal.
 */
export function followStateFor(read) {
  const input = read?.effectiveInput ?? {};
  if (typeof input.followGM === "boolean") return input.followGM;
  return input.backgroundMode === "follow-shared";
}

/**
 * Normalizes a resolved interface value into a complete, writable settings
 * object. Resolved roles are plain hex literals; the input is never mutated.
 */
export function interfaceSettingsFromResolved(resolvedInterface) {
  const resolved = resolvedInterface ?? {};
  const roles = {};
  for (const role of INTERFACE_ROLES) {
    roles[role] = literal(hexFromColorValue(resolved.roles?.[role], "#000000"));
  }
  const semantic = {};
  for (const role of INTERFACE_SEMANTIC) {
    semantic[role] = literal(hexFromColorValue(resolved.semantic?.[role], "#000000"));
  }
  return {
    definitionId: typeof resolved.definitionId === "string" && resolved.definitionId
      ? resolved.definitionId
      : DEFAULT_DEFINITION_ID,
    mode: resolved.mode === "light" ? "light" : "dark",
    roles,
    semantic,
    live: resolved.live ? clone(resolved.live) : null
  };
}

/**
 * Appearance panel surface. `mount` is called once with the host element; the
 * panel builds a `.jn-ap-panel` wrapper inside it (or uses the host when it is
 * already that wrapper).
 */
export class AppearancePanel {
  constructor({
    appearance,
    user,
    t,
    escape = value => String(value),
    boardOptions = [],
    selectedBoard = null,
    onBoardSelect = null,
    onPreview = null,
    onAfterSave = null,
    onRequestClose = null,
    getSceneName = () => "",
    backgroundTarget = null,
    backgroundRoot = "background",
    backgroundModePersonal = false,
    pickImage = null,
    onPreviewBackground = null,
    onCanvasAfterSave = null
  } = {}) {
    if (!appearance) throw new TypeError("AppearancePanel requires the appearance facade");
    this.appearance = appearance;
    this.user = user ?? {};
    this.t = typeof t === "function" ? t : key => key;
    this.escape = typeof escape === "function" ? escape : value => String(value);
    this.boardOptions = Array.isArray(boardOptions) ? boardOptions : [];
    this.onBoardSelect = typeof onBoardSelect === "function" ? onBoardSelect : null;
    this.onPreview = typeof onPreview === "function" ? onPreview : null;
    this.onAfterSave = typeof onAfterSave === "function" ? onAfterSave : null;
    this.onRequestClose = typeof onRequestClose === "function" ? onRequestClose : null;
    this.getSceneName = typeof getSceneName === "function" ? getSceneName : () => "";
    this.backgroundTarget = backgroundTarget ?? null;
    this.backgroundRoot = backgroundRoot === "personalBackground" ? "personalBackground" : "background";
    this.backgroundModePersonal = Boolean(backgroundModePersonal);
    this.pickImage = typeof pickImage === "function" ? pickImage : null;
    this.onPreviewBackground = typeof onPreviewBackground === "function" ? onPreviewBackground : null;
    this.onCanvasAfterSave = typeof onCanvasAfterSave === "function" ? onCanvasAfterSave : null;

    this.target = appearanceTargetFor(this.user);
    this.isGM = Boolean(this.user?.isGM);
    this.activeTab = "interface";
    this.following = false;
    this.dirty = false;
    this.remoteStale = false;
    this.sceneOn = false;
    this.previousLive = null;
    this.popoverRole = null;
    this.pending = null;
    this.error = "";
    this.selectedPresetId = null;
    this.basePresetId = null;
    this.presetLabel = "";
    this.presetSequence = 1;
    this.savedBusy = false;

    this.baseValues = null;
    this.draft = null;
    this.resetToDefaults = false;
    this.lastResolved = null;
    this.tokens = {};
    this.builtins = [];
    this.selectedBoard = selectedBoard ?? this.boardOptions[0]?.id ?? null;

    this.mounted = false;
    this.destroyed = false;
    this.unsubscribe = null;
    this.unsubscribeBackground = null;
    this.canvasPanel = null;
    this.canvasHost = null;
    this.listeners = [];
  }

  // --- public surface -----------------------------------------------------------------------

  mount(root) {
    if (this.mounted || this.destroyed) return this;
    if (!root || typeof root !== "object") throw new TypeError("AppearancePanel.mount requires a root element");
    this.root = root;
    this.doc = root.ownerDocument;
    if (!this.doc) throw new TypeError("AppearancePanel root must belong to a document");
    this.mounted = true;

    this.loadState();
    this.buildShell();
    this.bindEvents();
    this.render();
    this.preview();
    return this;
  }

  isDirty() {
    return this.dirty || Boolean(this.canvasPanel?.isDirty());
  }

  hasOpenPopover() {
    return this.popoverRole !== null || Boolean(this.canvasPanel?.hasOpenPopover());
  }

  discardActiveDraft() {
    if (this.activeTab === "canvas" && this.canvasPanel) this.canvasPanel.discard();
    else this.discardDraft();
    this.remoteStale = false;
  }

  requestClose({ force = false } = {}) {
    if (this.destroyed) return;
    if (force) {
      this.pending = null;
      this.discardActiveDraft();
      this.render();
      this.onRequestClose?.();
      return;
    }
    if (!this.isDirty()) {
      this.pending = null;
      this.render();
      this.onRequestClose?.();
      return;
    }
    this.pending = { kind: "close", fromTab: this.activeTab };
    this.render();
  }

  requestTab(tab) {
    if (this.destroyed) return;
    if (tab !== "interface" && tab !== "canvas") return;
    if (tab === this.activeTab) return;
    if (this.isDirty()) {
      this.pending = { kind: "tab", tab, fromTab: this.activeTab };
      this.render();
      return;
    }
    this.activeTab = tab;
    this.popoverRole = null;
    this.render();
  }

  async save() {
    if (this.destroyed) return;
    if (this.activeTab === "canvas") {
      if (this.canvasPanel) await this.canvasPanel.save();
      return;
    }
    if (this.savedBusy) return;
    this.savedBusy = true;
    try {
      const read = this.appearance.settings.read(this.target) ?? {};
      const revision = Number.isInteger(read.revision) ? read.revision : 0;
      if (revision !== this.baseRevision) {
        this.remoteStale = true;
        this.error = `${this.text("JN.Appearance.RemoteUpdated")} (staleRevision)`;
        this.render();
        return;
      }

      const result = await this.appearance.settings.apply({
        target: this.target,
        expectedRevision: this.baseRevision,
        patch: this.resetToDefaults
          ? { set: {}, unset: ["/interface"] }
          : { set: { interface: clone(this.draft.values) }, unset: [] }
      });
      if (!result?.ok) {
        const code = result?.error?.code ?? "invalid";
        const message = result?.error?.message;
        this.error = `${this.text("JN.Appearance.SaveFailed")}: ${code}${message ? ` — ${message}` : ""}`;
        this.render();
        return;
      }

      if (this.selectedPresetId?.startsWith("user-")) {
        const preset = {
          version: 1,
          id: this.selectedPresetId,
          label: this.sanitizeLabel(this.presetLabel || this.text("JN.Appearance.NewLook")),
          values: { interface: clone(this.draft.values) },
          unset: []
        };
        try {
          await this.appearance.presets.register(preset, { persist: true });
        } catch (error) {
          this.error = `${this.text("JN.Appearance.SaveFailed")}: ${error?.code ?? "invalid"}${error?.message ? ` — ${error.message}` : ""}`;
          this.render();
          return;
        }
      }

      const after = this.appearance.settings.read(this.target) ?? {};
      if (Number.isInteger(after.revision)) this.baseRevision = after.revision;
      this.baseValues = clone(this.draft.values);
      this.basePresetId = this.selectedPresetId;
      this.resetToDefaults = false;
      this.dirty = false;
      this.remoteStale = false;
      this.error = "";
      this.render();
      this.onAfterSave?.();
    } catch (error) {
      this.error = `${this.text("JN.Appearance.SaveFailed")}: ${error?.code ?? "invalid"}${error?.message ? ` — ${error.message}` : ""}`;
      this.render();
    } finally {
      this.savedBusy = false;
    }
  }

  cancel() {
    if (this.destroyed) return;
    this.pending = null;
    if (this.activeTab === "canvas") {
      this.canvasPanel?.cancel();
      this.remoteStale = false;
      this.render();
      this.onRequestClose?.();
      return;
    }
    this.discardDraft();
    this.render();
    this.onRequestClose?.();
  }

  revert() {
    if (this.destroyed) return;
    this.pending = null;
    if (this.activeTab === "canvas") {
      this.canvasPanel?.revert();
      this.remoteStale = false;
      this.render();
      return;
    }
    this.discardDraft();
    this.render();
  }

  resetDefaults() {
    if (this.destroyed) return;
    if (this.activeTab === "canvas") {
      this.canvasPanel?.resetDefaults();
      return;
    }
    const resolved = this.resolveReset();
    this.draft = { values: interfaceSettingsFromResolved(this.interfaceOf(resolved)) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = null;
    this.presetLabel = "";
    this.popoverRole = null;
    this.resetToDefaults = true;
    this.dirty = true;
    this.error = "";
    this.lastResolved = resolved;
    this.refreshTokens();
    this.preview();
    this.render();
  }

  resolveReset() {
    const set = this.target.kind === "viewer" ? { followGM: false } : {};
    return this.appearance.resolve({ target: this.target, draft: { set, unset: ["/interface"] } });
  }

  newLook() {
    if (this.destroyed) return;
    const effective = this.effectiveValues();
    const id = this.nextPersonalId();
    this.presetLabel = `${this.text("JN.Appearance.NewLook")} ${this.presetSequence - 1}`;
    this.draft = { values: effective };
    this.draft.values.live = null;
    this.sceneOn = false;
    this.previousLive = null;
    this.selectedPresetId = id;
    this.popoverRole = null;
    this.resetToDefaults = false;
    this.dirty = true;
    this.error = "";
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    this.render();
  }

  refresh() {
    if (this.destroyed) return;
    if (this.dirty) {
      this.lastResolved = this.resolveDraft();
      this.refreshTokens();
      this.preview();
      this.render();
      return;
    }
    this.loadState();
    this.render();
    this.preview();
  }

  /** Re-reads the target only when its revision changed, preserving a dirty draft. */
  refreshIfStale() {
    if (this.destroyed) return;
    const read = this.appearance.settings.read(this.target) ?? {};
    const revision = Number.isInteger(read.revision) ? read.revision : 0;
    if (revision !== this.baseRevision) {
      if (this.dirty) {
        this.remoteStale = true;
        this.render();
        return;
      }
      this.loadState();
      this.remoteStale = false;
      this.render();
      this.preview();
    }
    if (this.canvasPanel) {
      this.canvasPanel.refreshIfStale();
      if (this.canvasPanel.remoteStale) {
        this.remoteStale = true;
        this.render();
      }
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (typeof this.unsubscribe === "function") this.unsubscribe();
    this.unsubscribe = null;
    if (typeof this.unsubscribeBackground === "function") this.unsubscribeBackground();
    this.unsubscribeBackground = null;
    this.canvasPanel?.destroy();
    this.canvasPanel = null;
    this.canvasHost = null;
    for (const [element, type, listener] of this.listeners) {
      element.removeEventListener(type, listener);
    }
    this.listeners = [];
    this.popoverRole = null;
    this.pending = null;
    // A destroyed panel must not remain visible: a fresh open builds a new one.
    if (this.panel && this.panel !== this.root) this.panel.remove();
    else if (this.panel === this.root) this.panel.replaceChildren();
    this.root = null;
    this.panel = null;
    this.followRow = null;
    this.followCheckbox = null;
    this.main = null;
    this.tabsEl = null;
    this.warningEl = null;
    this.confirmEl = null;
    this.remoteEl = null;
    this.body = null;
  }

  // --- state loading ------------------------------------------------------------------------

  loadState() {
    const read = this.appearance.settings.read(this.target) ?? {};
    this.baseRevision = Number.isInteger(read.revision) ? read.revision : 0;
    this.following = this.isGM ? false : followStateFor(read);
    this.builtins = this.buildBuiltins();
    this.baseValues = interfaceSettingsFromResolved(this.interfaceOf(this.resolvePersonal()));
    this.draft = { values: clone(this.baseValues) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.popoverRole = null;
    this.resetToDefaults = false;
    this.basePresetId = this.matchPresetId(this.baseValues);
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.lastResolved = this.resolveActual();
    this.refreshTokens();
  }

  discardDraft() {
    this.draft = { values: clone(this.baseValues) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.popoverRole = null;
    this.resetToDefaults = false;
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.lastResolved = this.resolveActual();
    this.refreshTokens();
    this.preview();
  }

  loadLatest() {
    this.loadState();
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.pending = null;
    this.render();
    this.preview();
  }

  buildBuiltins() {
    return BUILTIN_LOOKS.map(look => {
      let definition = null;
      try {
        definition = this.appearance.definitions?.get?.("interface", look.definitionId) ?? null;
      } catch {
        definition = null;
      }
      // Built-in looks are shipped compositions. Resolve their own defaults
      // rather than the saved look so sealed entries never inherit user colours.
      const draft = definition?.defaults
        ? { ...clone(definition.defaults), definitionId: look.definitionId, mode: look.mode }
        : { definitionId: look.definitionId, mode: look.mode };
      const values = interfaceSettingsFromResolved(this.interfaceOf(this.resolveWithInterface(draft)));
      return { ...look, values };
    });
  }

  resolveWithInterface(interfaceValues) {
    const set = { interface: clone(interfaceValues ?? {}) };
    if (this.target.kind === "viewer") set.followGM = false;
    return this.appearance.resolve({ target: this.target, draft: { set } });
  }

  resolvePersonal() {
    if (this.target.kind === "viewer") {
      return this.appearance.resolve({ target: this.target, draft: { set: { followGM: false } } });
    }
    return this.appearance.resolve({ target: this.target });
  }

  resolveActual() {
    if (this.target.kind === "viewer") {
      return this.appearance.resolve({
        target: this.target,
        draft: { set: { followGM: this.following } }
      });
    }
    return this.appearance.resolve({ target: this.target });
  }

  resolveDraft() {
    const set = { interface: clone(this.draft.values) };
    if (this.target.kind === "viewer") set.followGM = false;
    return this.appearance.resolve({ target: this.target, draft: { set } });
  }

  interfaceOf(resolved) {
    if (!resolved) return null;
    const value = resolved.value ?? resolved;
    if (!value || typeof value !== "object") return null;
    if (value.interface && typeof value.interface === "object") return value.interface;
    return value;
  }

  refreshTokens() {
    const resolved = this.interfaceOf(this.lastResolved);
    this.tokens = clone(resolved?.tokens ?? {});
  }

  preview() {
    if (this.destroyed) return;
    if (this.activeTab === "canvas") {
      this.canvasPanel?.preview();
      return;
    }
    if (!this.onPreview) return;
    this.onPreview(this.interfaceOf(this.lastResolved));
  }

  // --- draft mutations ----------------------------------------------------------------------

  applyDraftChange({ structural = true } = {}) {
    this.dirty = true;
    this.resetToDefaults = false;
    this.error = "";
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    if (structural) this.render();
    else this.updateVisuals();
  }

  applyColor(role, value) {
    const hex = normalizeHex(value);
    if (!hex) return;
    const values = this.draft.values;
    if (isSemantic(role)) values.semantic[role] = literal(hex);
    else values.roles[role] = literal(hex);
    this.applyDraftChange({ structural: false });
  }

  toggleScene(on) {
    if (on) {
      this.previousLive = clone(this.draft.values.live);
      this.draft.values.live = { source: "viewer", surfaceRole: "surface", accentRole: "accent" };
      this.sceneOn = true;
    } else {
      this.draft.values.live = this.previousLive ?? null;
      this.previousLive = null;
      this.sceneOn = false;
    }
    this.popoverRole = null;
    this.applyDraftChange();
  }

  async setFollow(value) {
    this.following = Boolean(value);
    if (this.target.kind === "viewer") {
      try {
        const read = this.appearance.settings.read(this.target) ?? {};
        const result = await this.appearance.settings.apply({
          target: this.target,
          expectedRevision: Number.isInteger(read.revision) ? read.revision : 0,
          patch: { set: { followGM: this.following }, unset: [] }
        });
        if (result?.ok && Number.isInteger(result.revision)) this.baseRevision = result.revision;
      } catch {
        // Follow is a local presentation switch; a failed persistence attempt
        // still restores the player's retained personal values.
      }
    }
    this.lastResolved = this.resolveActual();
    this.refreshTokens();
    this.preview();
    this.render();
  }

  selectPreset(id) {
    if (id === this.selectedPresetId && !this.dirty) return;
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) {
      this.draft = { values: clone(builtin.values) };
      this.sceneOn = Boolean(this.draft.values.live);
      this.previousLive = null;
      this.selectedPresetId = builtin.id;
      this.presetLabel = this.text(builtin.labelKey);
      this.popoverRole = null;
      this.applyDraftChange();
      return;
    }
    const preset = this.personalPresets().find(entry => entry?.id === id);
    if (!preset) return;
    const resolved = this.resolveWithInterface(preset.values?.interface ?? {});
    this.draft = { values: interfaceSettingsFromResolved(this.interfaceOf(resolved)) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = preset.id;
    this.presetLabel = preset.label ?? this.text("JN.Appearance.NewLook");
    this.popoverRole = null;
    this.applyDraftChange();
  }

  requestReload() {
    if (!this.remoteStale) {
      if (this.activeTab === "canvas") this.canvasPanel?.refreshIfStale();
      else this.loadLatest();
      return;
    }
    this.pending = { kind: "reload", fromTab: this.activeTab };
    this.render();
  }

  confirmDiscard() {
    const pending = this.pending;
    this.pending = null;
    const fromTab = pending?.fromTab ?? this.activeTab;
    if (pending?.kind === "reload") {
      if (fromTab === "canvas") this.canvasPanel?.loadLatest();
      else this.loadLatest();
      this.remoteStale = false;
      this.render();
      return;
    }
    if (fromTab === "canvas") this.canvasPanel?.discard();
    else this.discardDraft();
    this.remoteStale = false;
    if (pending?.kind === "tab") {
      this.activeTab = pending.tab;
      this.popoverRole = null;
      this.render();
      return;
    }
    this.render();
    this.onRequestClose?.();
  }

  keepEditing() {
    this.pending = null;
    this.render();
  }

  // --- effective values ---------------------------------------------------------------------

  effectiveValues() {
    const resolved = this.interfaceOf(this.lastResolved) ?? {};
    const tokens = resolved.tokens ?? this.tokens ?? {};
    const roles = {};
    for (const role of INTERFACE_ROLES) {
      roles[role] = literal(normalizeHex(tokens[role]) ?? hexFromColorValue(this.draft.values.roles?.[role]));
    }
    const semantic = {};
    for (const role of INTERFACE_SEMANTIC) {
      semantic[role] = literal(normalizeHex(tokens.semantic?.[role])
        ?? hexFromColorValue(this.draft.values.semantic?.[role]));
    }
    return {
      definitionId: typeof resolved.definitionId === "string" && resolved.definitionId
        ? resolved.definitionId
        : (this.draft.values.definitionId ?? DEFAULT_DEFINITION_ID),
      mode: resolved.mode === "light" ? "light" : (this.draft.values.mode ?? "dark"),
      roles,
      semantic,
      live: null
    };
  }

  nextPersonalId() {
    const userId = String(this.user?.id ?? "").toLowerCase();
    const existing = new Set(this.personalPresets().map(preset => preset?.id));
    let sequence = this.presetSequence;
    while (existing.has(`user-${userId}:look-${sequence}`)) sequence += 1;
    this.presetSequence = sequence + 1;
    return `user-${userId}:look-${sequence}`;
  }

  personalPresets() {
    let list = [];
    try {
      list = this.appearance.presets?.list?.() ?? [];
    } catch {
      list = [];
    }
    return list.filter(preset => preset && preset.values && preset.values.interface
      && preset.id !== "builtin:dark" && preset.id !== "builtin:light");
  }

  isSealedSelection() {
    return String(this.selectedPresetId ?? "").startsWith("builtin:");
  }

  canCustomizeRoles() {
    if (this.isGM || this.sceneOn) return true;
    return String(this.selectedPresetId ?? "").startsWith("user-");
  }

  matchPresetId(values) {
    if (!values) return null;
    for (const builtin of this.builtins) {
      if (this.sameLook(values, builtin.values)) return builtin.id;
    }
    for (const preset of this.personalPresets()) {
      const resolved = this.resolveWithInterface(preset.values?.interface ?? {});
      if (this.sameLook(values, interfaceSettingsFromResolved(this.interfaceOf(resolved)))) {
        return preset.id;
      }
    }
    return null;
  }

  sameLook(a, b) {
    if (!a || !b || a.mode !== b.mode) return false;
    for (const role of INTERFACE_ROLES) {
      if (hexFromColorValue(a.roles?.[role]) !== hexFromColorValue(b.roles?.[role])) return false;
    }
    for (const role of INTERFACE_SEMANTIC) {
      if (hexFromColorValue(a.semantic?.[role]) !== hexFromColorValue(b.semantic?.[role])) return false;
    }
    return true;
  }

  labelForPreset(id) {
    if (!id) return "";
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) return this.text(builtin.labelKey);
    const preset = this.personalPresets().find(entry => entry?.id === id);
    return preset?.label ?? "";
  }

  sanitizeLabel(value) {
    const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    return text || this.text("JN.Appearance.NewLook");
  }

  colorValueHex(value) {
    if (typeof value === "string") return normalizeHex(value);
    if (!value || typeof value !== "object") return null;
    if (value.type === "literal") return normalizeHex(value.value);
    if (value.type === "swatch") {
      let definition = null;
      try {
        definition = this.appearance.definitions?.get?.("swatch", value.id) ?? null;
      } catch {
        definition = null;
      }
      return normalizeHex(definition?.defaults?.color) ?? normalizeHex(value.fallback);
    }
    return normalizeHex(value.fallback);
  }

  draftRoleHex(role) {
    const source = isSemantic(role) ? this.draft?.values?.semantic : this.draft?.values?.roles;
    return hexFromColorValue(source?.[role]);
  }

  roleColor(role) {
    if (this.sceneOn) {
      const token = isSemantic(role) ? this.tokens?.semantic?.[role] : this.tokens?.[role];
      const hex = normalizeHex(token);
      if (hex) return hex;
    }
    return this.draftRoleHex(role);
  }

  tokenColor(role) {
    const token = isSemantic(role) ? this.tokens?.semantic?.[role] : this.tokens?.[role];
    return normalizeHex(token) ?? this.draftRoleHex(role);
  }

  // --- shell and rendering ------------------------------------------------------------------

  text(key, data) {
    const value = this.t(key, data);
    return value === undefined || value === null ? key : String(value);
  }

  esc(value) {
    return this.escape(value === undefined || value === null ? "" : String(value));
  }

  buildShell() {
    const doc = this.doc;
    let panel = this.root;
    if (!panel.classList?.contains("jn-ap-panel")) {
      panel = doc.createElement("div");
      panel.className = "jn-ap-panel";
      this.root.append(panel);
    }
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", this.text("JN.Appearance.Title"));
    panel.innerHTML = `
      <div class="jn-ap-follow">
        <label class="jn-ap-follow-label">
          <input type="checkbox" data-ap-action="follow">
          <span>${this.esc(this.text("JN.Appearance.Follow"))}</span>
        </label>
        <span class="jn-ap-follow-hint">${this.esc(this.text("JN.Appearance.FollowHint"))}</span>
      </div>
      <div class="jn-ap-confirm" hidden>
        <span class="jn-ap-confirm-text">${this.esc(this.text("JN.Appearance.DiscardPrompt"))}</span>
        <button type="button" data-ap-action="discard">${this.esc(this.text("JN.Appearance.Discard"))}</button>
        <button type="button" data-ap-action="keep-editing">${this.esc(this.text("JN.Appearance.KeepEditing"))}</button>
      </div>
      <div class="jn-ap-remote" hidden>
        <span class="jn-ap-remote-text">${this.esc(this.text("JN.Appearance.RemoteUpdated"))}</span>
        <button type="button" data-ap-action="reload">${this.esc(this.text("JN.Appearance.Reload"))}</button>
      </div>
      <div class="jn-ap-main">
        <div class="jn-ap-tabs" role="tablist">
          <button type="button" role="tab" data-ap-tab="interface">${this.esc(this.text("JN.Appearance.Interface"))}</button>
          <button type="button" role="tab" data-ap-tab="canvas">${this.esc(this.text("JN.Appearance.Canvas"))}</button>
        </div>
        <div class="jn-ap-warning" role="status" hidden></div>
        <div class="jn-ap-body"></div>
        <div class="jn-ap-footer">
          <button type="button" data-ap-action="revert">${this.esc(this.text("JN.Appearance.Revert"))}</button>
          <button type="button" data-ap-action="reset-defaults">${this.esc(this.text("JN.Appearance.ResetDefaults"))}</button>
          <button type="button" data-ap-action="cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
          <button type="button" data-ap-action="save">${this.esc(this.text("JN.Appearance.Save"))}</button>
        </div>
      </div>`;
    this.panel = panel;
    this.followRow = panel.querySelector(".jn-ap-follow");
    this.followCheckbox = panel.querySelector('[data-ap-action="follow"]');
    this.main = panel.querySelector(".jn-ap-main");
    this.tabsEl = panel.querySelector(".jn-ap-tabs");
    this.warningEl = panel.querySelector(".jn-ap-warning");
    this.confirmEl = panel.querySelector(".jn-ap-confirm");
    this.remoteEl = panel.querySelector(".jn-ap-remote");
    this.body = panel.querySelector(".jn-ap-body");
  }

  render() {
    if (!this.panel || this.destroyed) return;
    this.followRow.hidden = this.isGM;
    if (this.followCheckbox) this.followCheckbox.checked = this.following;
    this.main.hidden = !this.isGM && this.following;
    this.tabsEl.hidden = !this.isGM && this.following;
    // The discard/reload prompts live outside .jn-ap-main so a player can still
    // resolve a dirty draft after turning Follow on and hiding the editor.
    this.confirmEl.hidden = !this.pending;
    this.remoteEl.hidden = !this.remoteStale;
    if (this.main.hidden) return;

    for (const tab of this.panel.querySelectorAll("[data-ap-tab]")) {
      const selected = tab.dataset.apTab === this.activeTab;
      tab.setAttribute("aria-selected", String(selected));
      tab.classList.toggle("on", selected);
    }
    if (this.activeTab === "canvas") {
      if (this.warningEl) this.warningEl.hidden = true;
      this.renderCanvasBody();
      return;
    }
    this.renderWarnings();
    this.body.innerHTML = this.interfaceMarkup();
    this.placePopover();
  }

  /**
   * Updates the Canvas target without disturbing an unrelated Interface draft.
   * The Canvas child is rebuilt against the new target; the Interface draft and
   * its revision stay intact.
   */
  setBackgroundContext({ target = null, root = "background", modePersonal = false } = {}) {
    const nextRoot = root === "personalBackground" ? "personalBackground" : "background";
    const nextMode = Boolean(modePersonal);
    if (JSON.stringify(this.backgroundTarget ?? null) === JSON.stringify(target ?? null)
        && this.backgroundRoot === nextRoot
        && Boolean(this.backgroundModePersonal) === nextMode) {
      return false;
    }
    this.canvasPanel?.destroy();
    this.canvasPanel = null;
    this.backgroundTarget = target ?? null;
    this.backgroundRoot = nextRoot;
    this.backgroundModePersonal = nextMode;
    // Keep an unrelated Interface remote warning; only a Canvas-only stale
    // state is invalidated with the child.
    if (!this.dirty) this.remoteStale = false;
    this.bindBackgroundSubscription();
    if (this.activeTab === "canvas") this.render();
    return true;
  }

  bindBackgroundSubscription() {
    if (typeof this.unsubscribeBackground === "function") this.unsubscribeBackground();
    this.unsubscribeBackground = null;
    if (!this.backgroundTarget || typeof this.appearance.subscribe !== "function") return;
    this.unsubscribeBackground = this.appearance.subscribe(
      { target: this.backgroundTarget },
      () => this.handleRemote()
    );
  }

  ensureCanvasPanel() {
    if (!this.backgroundTarget) return null;
    if (!this.canvasHost) {
      this.canvasHost = this.doc.createElement("div");
      this.canvasHost.className = "jn-ap-canvas-host";
    }
    if (!this.canvasPanel) {
      this.canvasPanel = new CanvasAppearancePanel({
        appearance: this.appearance,
        user: this.user,
        t: this.t,
        escape: this.escape,
        target: this.backgroundTarget,
        root: this.backgroundRoot,
        modePersonal: this.backgroundModePersonal,
        pickImage: this.pickImage,
        onPreview: this.onPreviewBackground,
        onAfterSave: this.onCanvasAfterSave,
        getSceneName: this.getSceneName
      });
      this.canvasPanel.mount(this.canvasHost);
    }
    return this.canvasPanel;
  }

  renderCanvasBody() {
    if (!this.backgroundTarget) {
      this.body.innerHTML = this.canvasUnavailableMarkup();
      return;
    }
    const child = this.ensureCanvasPanel();
    if (!child) {
      this.body.innerHTML = this.canvasUnavailableMarkup();
      return;
    }
    if (this.body.firstElementChild !== this.canvasHost) {
      this.body.replaceChildren(this.canvasHost);
    }
    child.render();
    if (child.remoteStale) {
      this.remoteStale = true;
      if (this.remoteEl) this.remoteEl.hidden = false;
    }
  }

  renderWarnings() {
    if (!this.warningEl) return;
    const lines = this.diagnosticLines();
    this.warningEl.hidden = lines.length === 0;
    this.warningEl.innerHTML = lines
      .map(line => `<div class="jn-ap-warning-line">${this.esc(line)}</div>`)
      .join("");
  }

  diagnosticLines() {
    const lines = [];
    if (this.error) lines.push(this.error);
    for (const diagnostic of this.lastResolved?.diagnostics ?? []) {
      if (!diagnostic) continue;
      if (diagnostic.code === "contrast-adjusted") {
        const roleMatch = /\/roles\/([^/]+)(?:\/([^/]+))?/.exec(diagnostic.path ?? "");
        const semanticMatch = /\/semantic\/([^/]+)/.exec(diagnostic.path ?? "");
        const role = roleMatch?.[1] ?? semanticMatch?.[1] ?? "";
        const surface = roleMatch?.[2] ?? "";
        let line = this.text("JN.Appearance.ContrastWarning");
        if (role) line += `: ${this.roleLabel(role)}`;
        if (surface) line += ` · ${this.roleLabel(surface)}`;
        if (diagnostic.message) line += ` — ${diagnostic.message}`;
        lines.push(line);
        continue;
      }
      if (diagnostic.message) {
        lines.push(`${diagnostic.message}${diagnostic.code ? ` (${diagnostic.code})` : ""}`);
      }
    }
    return lines;
  }

  roleLabel(role) {
    const key = ROLE_LABEL_KEYS[role];
    return key ? this.text(key) : String(role ?? "");
  }

  sceneStatusText() {
    if (!this.sceneOn) return "";
    let state = null;
    try {
      const status = this.appearance.palettes?.status?.();
      state = this.target.kind === "shared-interface" ? status?.world : status?.viewer;
    } catch {
      state = null;
    }
    if (state?.status === "loading") {
      return state.hasPalette ? this.text("JN.Appearance.LastGood") : this.text("JN.Appearance.SceneLoading");
    }
    if (state?.status === "fallback") return this.text("JN.Appearance.SceneFallback");
    const diagnostics = this.lastResolved?.diagnostics ?? [];
    if (diagnostics.some(entry => entry?.code === "live-fallback")) {
      return this.text("JN.Appearance.SceneFallback");
    }
    return this.text("JN.Appearance.SceneReady", { scene: this.getSceneName() ?? "" });
  }

  wellMarkup(role) {
    const disabled = this.sceneOn || this.isSealedSelection() ? " disabled" : "";
    const color = this.roleColor(role);
    const label = this.roleLabel(role);
    return `<button type="button" class="jn-ap-well" data-ap-role="${this.esc(role)}"${disabled} aria-label="${this.esc(label)}">
      <span class="jn-ap-swatch" style="--jn-ap-well-color:${this.esc(color)}"></span>
      <span class="jn-ap-well-label">${this.esc(label)}</span>
    </button>`;
  }

  tokenMarkup(role) {
    const color = this.tokenColor(role);
    const label = this.roleLabel(role);
    return `<div class="jn-ap-token" data-ap-token="${this.esc(role)}">
      <span class="jn-ap-swatch" style="--jn-ap-well-color:${this.esc(color)}"></span>
      <span class="jn-ap-token-label">${this.esc(label)}</span>
    </div>`;
  }

  tokenStripMarkup() {
    return [...INTERFACE_ROLES, ...INTERFACE_SEMANTIC].map(role => this.tokenMarkup(role)).join("");
  }

  interfaceMarkup() {
    const modeHidden = this.sceneOn ? " hidden" : "";
    const status = this.sceneStatusText();
    const mode = this.draft.values.mode === "light" ? "light" : "dark";
    const sealed = this.isSealedSelection();
    const canCustomize = this.canCustomizeRoles();
    const groups = canCustomize ? GROUPS.map(group => `
      <div class="jn-ap-group" data-ap-group="${this.esc(group.key)}">
        <div class="jn-ap-group-title">${this.esc(this.text(group.titleKey))}</div>
        <div class="jn-ap-wells">${group.roles.map(role => this.wellMarkup(role)).join("")}</div>
      </div>`).join("") : "";
    const customizeHint = sealed || !canCustomize
      ? `<p class="jn-ap-customize-hint">${this.esc(this.text("JN.Appearance.NewToCustomize"))}</p>`
      : "";

    return `
      <div class="jn-ap-editor">
        <div class="jn-ap-mode-row"${modeHidden}>
          <label class="jn-ap-field">
            <span class="jn-ap-field-label">${this.esc(this.text("JN.Appearance.Interface"))}</span>
            <select data-ap-mode aria-label="${this.esc(this.text("JN.Appearance.Interface"))}">
              <option value="dark"${mode === "dark" ? " selected" : ""}>${this.esc(this.text("JN.Appearance.Dark"))}</option>
              <option value="light"${mode === "light" ? " selected" : ""}>${this.esc(this.text("JN.Appearance.Light"))}</option>
            </select>
          </label>
        </div>
        <div class="jn-ap-scene-row">
          <label class="jn-ap-field jn-ap-check">
            <input type="checkbox" data-ap-action="scene"${this.sceneOn ? " checked" : ""}>
            <span>${this.esc(this.text("JN.Appearance.SceneToggle"))}</span>
          </label>
          <span class="jn-ap-status"${status ? "" : " hidden"}>${this.esc(status)}</span>
        </div>
        ${customizeHint}
        <div class="jn-ap-groups">${groups}</div>
        <div class="jn-ap-token-strip" role="list" aria-label="${this.esc(this.text("JN.Appearance.Preview"))}">${this.tokenStripMarkup()}</div>
        ${this.popoverMarkup()}
      </div>
      ${this.railMarkup()}`;
  }

  popoverMarkup() {
    const role = this.popoverRole;
    if (!role || !this.canCustomizeRoles() || this.isSealedSelection()) {
      return `<div class="jn-ap-color-popover" hidden></div>`;
    }
    const hex = this.roleColor(role);
    const swatches = this.swatchDefinitions().map(definition => {
      const color = normalizeHex(definition?.defaults?.color);
      if (!color) return "";
      const label = definition.label ?? definition.id;
      return `<button type="button" class="jn-ap-color-swatch" data-ap-color-swatch="${this.esc(definition.id)}"
        title="${this.esc(label)}" aria-label="${this.esc(label)}"
        style="--jn-ap-swatch-color:${this.esc(color)};background-color:${this.esc(color)}"></button>`;
    }).join("");
    return `
      <div class="jn-ap-color-popover" role="dialog" aria-label="${this.esc(this.text("JN.Appearance.Color"))}">
        <div class="jn-ap-popover-title">${this.esc(this.roleLabel(role))}</div>
        <label class="jn-ap-color-field">
          <span>${this.esc(this.text("JN.Appearance.Color"))}</span>
          <input type="color" data-ap-color-native value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Color"))}">
        </label>
        <label class="jn-ap-color-field">
          <span>${this.esc(this.text("JN.Appearance.Hex"))}</span>
          <input type="text" data-ap-color-hex maxlength="7" value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Hex"))}">
        </label>
        <div class="jn-ap-swatches-label">${this.esc(this.text("JN.Appearance.Swatches"))}</div>
        <div class="jn-ap-color-swatches">${swatches}</div>
        <button type="button" class="jn-ap-popover-done" data-ap-action="color-done">${this.esc(this.text("JN.Appearance.Done"))}</button>
      </div>`;
  }

  swatchDefinitions() {
    try {
      return this.appearance.definitions?.list?.({ kind: "swatch" }) ?? [];
    } catch {
      return [];
    }
  }

  railMarkup() {
    const entries = [];
    for (const builtin of this.builtins) {
      entries.push(this.presetMarkup(builtin.id, this.text(builtin.labelKey), builtin.values, true));
    }
    for (const preset of this.personalPresets()) {
      entries.push(this.presetMarkup(preset.id, preset.label ?? preset.id, preset.values?.interface ?? {}, false));
    }
    return `
      <div class="jn-ap-rail">
        <button type="button" class="jn-ap-new" data-ap-action="new">${this.esc(this.text("JN.Appearance.New"))}</button>
        <div class="jn-ap-presets" role="group" aria-label="${this.esc(this.text("JN.Appearance.Preview"))}">
          ${entries.join("")}
        </div>
      </div>`;
  }

  presetSquares(values) {
    const roles = values?.roles ?? {};
    return INTERFACE_ROLES.map(role => {
      const hex = this.colorValueHex(roles[role]) ?? "#000000";
      return `<span class="jn-ap-preset-square" style="--jn-ap-preset-color:${this.esc(hex)};background-color:${this.esc(hex)}"></span>`;
    });
  }

  presetMarkup(id, label, values, sealed) {
    const selected = this.selectedPresetId === id;
    const squares = this.presetSquares(values);
    const rows = `<span class="jn-ap-preset-rows">
      <span class="jn-ap-preset-row">${squares.slice(0, 4).join("")}</span>
      <span class="jn-ap-preset-row">${squares.slice(4, 8).join("")}</span>
    </span>`;
    if (sealed) {
      return `<button type="button" class="jn-ap-preset${selected ? " on" : ""}" data-ap-preset="${this.esc(id)}"
        data-ap-sealed="true" aria-pressed="${selected}">
        <span class="jn-ap-preset-title">${this.esc(label)}
          <span class="jn-ap-lock" title="${this.esc(this.text("JN.Appearance.Sealed"))}"
            aria-label="${this.esc(this.text("JN.Appearance.Sealed"))}">🔒</span>
        </span>
        ${rows}
      </button>`;
    }
    const name = selected
      ? `<div class="jn-ap-preset-name"><input type="text" data-ap-preset-name maxlength="120"
          value="${this.esc(this.presetLabel)}" aria-label="${this.esc(this.text("JN.Appearance.NewLook"))}"></div>`
      : "";
    return `<div class="jn-ap-preset${selected ? " on" : ""}" data-ap-preset="${this.esc(id)}"
      aria-pressed="${selected}" role="group">
      <button type="button" class="jn-ap-preset-pick" data-ap-preset="${this.esc(id)}" aria-pressed="${selected}">
        <span class="jn-ap-preset-title">${this.esc(label)}</span>
        ${rows}
      </button>
      ${name}
    </div>`;
  }

  canvasUnavailableMarkup() {
    return `
      <div class="jn-ap-editor jn-ap-canvas-editor">
        <div class="jn-ap-canvas-disabled" role="status">
          <p>${this.esc(this.text("JN.Canvas.Unavailable"))}</p>
          <p class="jn-ap-canvas-disabled-hint">${this.esc(this.text("JN.Canvas.UnavailableHint"))}</p>
        </div>
      </div>
      <div class="jn-ap-rail"></div>`;
  }

  placePopover() {
    if (!this.popoverRole) return;
    const popover = this.panel.querySelector(".jn-ap-color-popover");
    const well = this.panel.querySelector(`[data-ap-role="${this.popoverRole}"]`);
    if (!popover || !well || !this.doc?.defaultView) return;
    const panelRect = this.panel.getBoundingClientRect?.();
    const wellRect = well.getBoundingClientRect?.();
    if (!panelRect || !wellRect) return;
    const top = Math.max(0, (wellRect.bottom ?? 0) - (panelRect.top ?? 0) + 4);
    const left = Math.max(0, (wellRect.left ?? 0) - (panelRect.left ?? 0));
    popover.style.position = "absolute";
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
  }

  updateVisuals() {
    if (!this.panel || this.main.hidden) return;
    this.renderWarnings();
    for (const button of this.panel.querySelectorAll("[data-ap-role]")) {
      const role = button.dataset.apRole;
      button.disabled = this.sceneOn || this.isSealedSelection() || !this.canCustomizeRoles();
      const swatch = button.querySelector(".jn-ap-swatch");
      if (swatch) swatch.style.setProperty("--jn-ap-well-color", this.roleColor(role));
    }
    const strip = this.panel.querySelector(".jn-ap-token-strip");
    if (strip) strip.innerHTML = this.tokenStripMarkup();
    this.syncPopoverInputs();
  }

  syncPopoverInputs() {
    const popover = this.panel?.querySelector(".jn-ap-color-popover");
    if (!popover || !this.popoverRole || popover.hidden) return;
    const hex = this.roleColor(this.popoverRole);
    const native = popover.querySelector("[data-ap-color-native]");
    const field = popover.querySelector("[data-ap-color-hex]");
    if (native && this.doc.activeElement !== native) native.value = hex;
    if (field && this.doc.activeElement !== field) field.value = hex;
    for (const swatch of popover.querySelectorAll("[data-ap-color-swatch]")) {
      const definition = this.swatchDefinitions().find(entry => entry.id === swatch.dataset.apColorSwatch);
      swatch.classList.toggle("on", normalizeHex(definition?.defaults?.color) === hex);
    }
  }

  // --- events -------------------------------------------------------------------------------

  bindEvents() {
    const add = (type, listener) => {
      this.panel.addEventListener(type, listener);
      this.listeners.push([this.panel, type, listener]);
    };
    add("click", event => this.handleClick(event));
    add("change", event => this.handleChange(event));
    add("input", event => this.handleInput(event));
    add("keydown", event => this.handleKeyDown(event));
    if (typeof this.appearance.subscribe === "function") {
      this.unsubscribe = this.appearance.subscribe({ target: this.target }, () => this.handleRemote());
      this.bindBackgroundSubscription();
    }
  }

  handleRemote() {
    if (this.destroyed) return;
    const read = this.appearance.settings.read(this.target) ?? {};
    const revision = Number.isInteger(read.revision) ? read.revision : 0;
    if (this.dirty && revision !== this.baseRevision) {
      this.remoteStale = true;
    }
    if (this.canvasPanel) {
      this.canvasPanel.refreshIfStale();
      if (this.activeTab === "canvas" && this.canvasPanel.remoteStale) this.remoteStale = true;
    }
    this.render();
  }

  handleClick(event) {
    const target = event.target;
    if (target?.closest?.("[data-ap-preset-name]")) return;
    const element = target?.closest?.(
      "[data-ap-role],[data-ap-tab],[data-ap-preset],[data-ap-color-swatch],[data-ap-action]"
    );
    if (!element || !this.panel.contains(element)) return;

    if (element.hasAttribute("data-ap-role")) {
      const role = element.getAttribute("data-ap-role");
      if (this.sceneOn || this.isSealedSelection() || !this.canCustomizeRoles()) return;
      this.popoverRole = role;
      this.render();
      return;
    }
    if (element.hasAttribute("data-ap-tab")) {
      this.requestTab(element.getAttribute("data-ap-tab"));
      return;
    }
    if (element.hasAttribute("data-ap-preset")) {
      this.selectPreset(element.getAttribute("data-ap-preset"));
      return;
    }
    if (element.hasAttribute("data-ap-color-swatch")) {
      const definition = this.swatchDefinitions().find(entry => entry.id === element.getAttribute("data-ap-color-swatch"));
      const hex = normalizeHex(definition?.defaults?.color);
      if (hex && this.popoverRole) this.applyColor(this.popoverRole, hex);
      return;
    }

    switch (element.getAttribute("data-ap-action")) {
      case "discard": this.confirmDiscard(); break;
      case "keep-editing": this.keepEditing(); break;
      case "reload": this.requestReload(); break;
      case "revert": this.revert(); break;
      case "reset-defaults": this.resetDefaults(); break;
      case "cancel": this.cancel(); break;
      case "save": void this.save(); break;
      case "new": this.newLook(); break;
      case "color-done":
        this.popoverRole = null;
        this.render();
        break;
      default: break;
    }
  }

  handleChange(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches('[data-ap-action="follow"]')) {
      void this.setFollow(target.checked);
      return;
    }
    if (target.matches('[data-ap-action="scene"]')) {
      this.toggleScene(target.checked);
      return;
    }
    if (target.matches("[data-ap-mode]")) {
      const mode = target.value === "light" ? "light" : "dark";
      if (this.isSealedSelection() || !this.canCustomizeRoles()) {
        // The named selector chooses the sealed named look; it never mutates it.
        const builtin = this.builtins.find(entry => entry.mode === mode);
        if (builtin) this.selectPreset(builtin.id);
        return;
      }
      this.draft.values.mode = mode;
      this.applyDraftChange();
    }
  }

  handleInput(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches("[data-ap-color-native]") || target.matches("[data-ap-color-hex]")) {
      if (!this.popoverRole || !this.canCustomizeRoles() || this.isSealedSelection()) return;
      this.applyColor(this.popoverRole, target.value);
      return;
    }
    if (target.matches("[data-ap-preset-name]")) {
      this.presetLabel = target.value;
      if (this.selectedPresetId?.startsWith("user-")) this.dirty = true;
    }
  }

  handleKeyDown(event) {
    if (event.key !== "Escape") return;
    if (this.popoverRole) {
      this.popoverRole = null;
      this.render();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    this.requestClose();
    event.preventDefault();
    event.stopPropagation();
  }
}
