/**
 * Compact Appearance menu shell and Interface tab.
 *
 * The component owns presentation and the current editing session only. Every
 * personal change is applied immediately through the canonical appearance
 * facade with the expected revision; the last persisted values are the
 * recovery baseline for a rejected write. Built-in looks are sealed: they can
 * be selected and copied with New, but never edited or removed.
 */

import { CanvasAppearancePanel } from "./canvas-appearance-panel.mjs";

const INTERFACE_ROLES = Object.freeze([
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent"
]);
const INTERFACE_SEMANTIC = Object.freeze([
  "success", "warning", "danger", "privateWorkspace"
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
const COLOR_HISTORY_LIMIT = 50;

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

/** Compact Appearance menu and Interface editor. */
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

    this.baseRevision = 0;
    this.baseValues = null;
    this.draft = null;
    this.lastResolved = null;
    this.tokens = {};
    this.builtins = [];

    this.sceneOn = false;
    this.previousLive = null;
    this.selectedPresetId = null;
    this.basePresetId = null;
    this.presetLabel = "";
    this.presetSequence = 1;

    this.dirty = false;
    this.saving = false;
    this.saveQueued = false;
    this.changeSeq = 0;
    this.idleWaiters = [];
    this.pendingClose = false;
    this.pendingTab = null;

    this.error = "";
    this.failedRetry = null;
    this.popoverRole = null;
    this.colorHistory = null;
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.renameDraft = "";
    this.deletePresetId = null;
    this.focusAfterRender = null;

    this.mounted = false;
    this.destroyed = false;
    this.unsubscribe = null;
    this.unsubscribeBackground = null;
    this.canvasPanel = null;
    this.canvasHost = null;
    this.listeners = [];
    this.selectedBoard = selectedBoard ?? this.boardOptions[0]?.id ?? null;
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
    return this.popoverRole !== null
      || this.noticesOpen
      || this.presetMenuId !== null
      || this.renamePresetId !== null
      || this.deletePresetId !== null
      || Boolean(this.canvasPanel?.hasOpenPopover());
  }

  discardActiveDraft() {
    this.pendingClose = false;
    this.pendingTab = null;
    this.saveQueued = false;
    if (this.activeTab === "canvas" && this.canvasPanel) this.canvasPanel.discard();
    else this.recoverInterface();
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.closeColorEditor();
    this.render();
  }

  requestClose({ force = false } = {}) {
    if (this.destroyed) return;
    if (force) {
      this.pendingClose = false;
      this.pendingTab = null;
      this.onRequestClose?.();
      return;
    }
    if (this.saving) {
      // Keep the panel open until the pending write settles; a rejected write
      // must stay visible with its Retry action.
      this.pendingClose = true;
      this.render();
      return;
    }
    if (this.isDirty()) {
      // Autosave normally clears this synchronously; flush then close.
      void this.save().then(() => {
        if (!this.destroyed && !this.error) this.onRequestClose?.();
      });
      return;
    }
    this.onRequestClose?.();
  }

  requestTab(tab) {
    if (this.destroyed) return;
    if (tab !== "interface" && tab !== "canvas") return;
    if (tab === this.activeTab) return;
    if (this.saving) {
      this.pendingTab = tab;
      return;
    }
    this.activeTab = tab;
    this.noticesOpen = false;
    this.closeColorEditor({ render: false });
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.render();
  }

  async save() {
    await this.waitForIdle();
    if (this.canvasPanel) await this.canvasPanel.save();
  }

  cancel() {
    if (this.destroyed) return;
    this.pendingClose = false;
    this.pendingTab = null;
    this.onRequestClose?.();
  }

  revert() {
    if (this.destroyed) return;
    if (this.activeTab === "canvas" && this.canvasPanel) {
      this.canvasPanel.revert();
      this.render();
      return;
    }
    this.recoverInterface();
    this.render();
  }

  resetDefaults() {
    // Footer controls are intentionally gone. Autosave makes a draft reset
    // meaningless; keep the method as a harmless compatibility no-op.
  }

  newLook() {
    if (this.destroyed) return this;
    const effective = this.effectiveValues();
    const id = this.nextPersonalId();
    const sequence = this.presetSequence - 1;
    this.presetLabel = `${this.text("JN.Appearance.NewLook")} ${sequence}`;
    this.draft = { values: effective };
    this.sceneOn = false;
    this.previousLive = null;
    this.selectedPresetId = id;
    this.popoverRole = null;
    this.colorHistory = null;
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    this.markInterfaceChanged({ structural: true });
    return this;
  }

  refresh() {
    if (this.destroyed) return;
    this.loadState();
    this.render();
    this.preview();
  }

  /** Re-reads the target only when its revision changed, preserving pending writes. */
  refreshIfStale() {
    if (this.destroyed) return;
    if (!this.saving && !this.saveQueued && !this.dirty) {
      const read = this.appearance.settings.read(this.target) ?? {};
      const revision = Number.isInteger(read.revision) ? read.revision : 0;
      if (revision !== this.baseRevision) {
        this.loadState();
        this.render();
        this.preview();
      }
    }
    if (this.canvasPanel) {
      this.canvasPanel.refreshIfStale();
      this.render();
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
    this.colorHistory = null;
    this.pendingClose = false;
    this.pendingTab = null;
    this.resolveAllIdleWaiters();
    if (this.panel && this.panel !== this.root) this.panel.remove();
    else if (this.panel === this.root) this.panel.replaceChildren();
    this.root = null;
    this.panel = null;
    this.followRow = null;
    this.followCheckbox = null;
    this.tabsEl = null;
    this.utilitiesEl = null;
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
    this.basePresetId = this.matchPresetId(this.baseValues);
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.lastResolved = this.resolveActual();
    this.refreshTokens();
    this.dirty = false;
    this.saving = false;
    this.saveQueued = false;
    this.error = "";
    this.failedRetry = null;
    this.popoverRole = null;
    this.colorHistory = null;
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.pendingClose = false;
    this.pendingTab = null;
  }

  buildBuiltins() {
    return BUILTIN_LOOKS.map(look => {
      let definition = null;
      try {
        definition = this.appearance.definitions?.get?.("interface", look.definitionId) ?? null;
      } catch {
        definition = null;
      }
      // Built-in looks resolve their shipped defaults, never saved colours.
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

  // --- persistence --------------------------------------------------------------------------

  markInterfaceChanged({ structural = true } = {}) {
    this.changeSeq += 1;
    this.dirty = true;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    if (structural) this.render();
    else this.updateInterfaceVisuals();
    this.queueInterfaceSave();
  }

  queueInterfaceSave() {
    this.saveQueued = true;
    if (this.saving) return;
    this.saving = true;
    void this.runInterfaceSave();
  }

  async runInterfaceSave() {
    try {
      while (this.saveQueued && !this.destroyed) {
        this.saveQueued = false;
        await this.persistInterfaceSnapshot();
      }
    } finally {
      this.saving = false;
      if (!this.destroyed) {
        this.dirty = false;
        this.render();
        this.preview();
        this.resolveIdleWaiters();
        if (this.pendingClose && !this.error) {
          this.pendingClose = false;
          this.onRequestClose?.();
        } else if (this.pendingTab && !this.error) {
          const tab = this.pendingTab;
          this.pendingTab = null;
          this.requestTab(tab);
        }
      }
    }
  }

  async persistInterfaceSnapshot() {
    const seq = this.changeSeq;
    const values = clone(this.draft.values);
    const selected = this.selectedPresetId;
    const personal = String(selected ?? "").startsWith("user-");
    const label = this.sanitizeLabel(this.presetLabel || this.text("JN.Appearance.NewLook"));
    const read = this.appearance.settings.read(this.target) ?? {};
    const expectedRevision = this.baseRevision;

    let result;
    try {
      result = await this.appearance.settings.apply({
        target: this.target,
        expectedRevision,
        patch: { set: { interface: clone(values) }, unset: [] }
      });
    } catch (error) {
      this.failInterfaceWrite(values, selected, label, error);
      return;
    }
    if (!result?.ok) {
      this.failInterfaceWrite(values, selected, label, result?.error);
      return;
    }

    const after = this.appearance.settings.read(this.target) ?? {};
    this.baseRevision = Number.isInteger(result.revision)
      ? result.revision
      : (Number.isInteger(after.revision) ? after.revision : expectedRevision + 1);

    if (personal) {
      try {
        await this.appearance.presets.register({
          version: 1,
          id: selected,
          label,
          values: { interface: clone(values) },
          unset: []
        }, { persist: true });
      } catch (error) {
        this.error = this.writeErrorText(error);
        this.failedRetry = () => this.retryPresetWrite(selected, label, values);
        this.render();
        return;
      }
    }

    if (seq !== this.changeSeq) return;
    this.baseValues = clone(values);
    this.basePresetId = selected;
    this.dirty = false;
    this.error = "";
    this.failedRetry = null;
    this.render();
  }

  failInterfaceWrite(values, selected, label, error) {
    const read = this.appearance.settings.read(this.target) ?? {};
    if (Number.isInteger(read.revision)) this.baseRevision = read.revision;
    this.recoverInterface();
    this.error = this.writeErrorText(error);
    this.failedRetry = () => this.retryInterfaceWrite(values, selected, label);
    this.render();
  }

  retryInterfaceWrite(values, selected, label) {
    if (this.destroyed) return;
    this.draft = { values: clone(values) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.selectedPresetId = selected;
    this.presetLabel = label;
    this.error = "";
    this.failedRetry = null;
    this.changeSeq += 1;
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    this.render();
    this.queueInterfaceSave();
  }

  async retryPresetWrite(id, label, values) {
    if (this.destroyed) return;
    try {
      await this.appearance.presets.register({
        version: 1,
        id,
        label,
        values: { interface: clone(values) },
        unset: []
      }, { persist: true });
      this.error = "";
      this.failedRetry = null;
    } catch (error) {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => this.retryPresetWrite(id, label, values);
    }
    this.render();
  }

  retryFailed() {
    const retry = this.failedRetry;
    this.failedRetry = null;
    this.error = "";
    if (retry) retry();
    this.render();
  }

  recoverInterface() {
    this.saveQueued = false;
    this.dirty = false;
    this.changeSeq += 1;
    this.draft = { values: clone(this.baseValues) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.popoverRole = null;
    this.colorHistory = null;
    this.noticesOpen = false;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
  }

  async waitForIdle() {
    if (!this.saving && !this.saveQueued) return;
    await new Promise(resolve => this.idleWaiters.push(resolve));
  }

  resolveIdleWaiters() {
    if (this.saving || this.saveQueued) return;
    this.resolveAllIdleWaiters();
  }

  resolveAllIdleWaiters() {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  writeErrorText(error) {
    const code = error?.code ?? "invalid";
    const message = error?.message;
    return `${this.text("JN.Appearance.SaveFailed")}: ${code}${message ? ` — ${message}` : ""}`;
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
      && String(preset.id ?? "").startsWith("user-")
      && preset.id !== "builtin:dark" && preset.id !== "builtin:light");
  }

  personalPreset(id) {
    return this.personalPresets().find(entry => entry?.id === id) ?? null;
  }

  isSealedSelection() {
    return String(this.selectedPresetId ?? "").startsWith("builtin:");
  }

  canEditSelected() {
    return String(this.selectedPresetId ?? "").startsWith("user-")
      && Boolean(this.personalPreset(this.selectedPresetId));
  }

  matchPresetId(values) {
    if (!values) return null;
    for (const builtin of this.builtins) {
      if (this.sameLook(values, builtin.values)) return builtin.id;
    }
    for (const preset of this.personalPresets()) {
      if (this.sameLook(values, this.presetDisplayValues(preset))) return preset.id;
    }
    return null;
  }

  presetDisplayValues(preset) {
    const resolved = this.resolveWithInterface(preset?.values?.interface ?? {});
    return interfaceSettingsFromResolved(this.interfaceOf(resolved));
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
    const preset = this.personalPreset(id);
    return preset?.label ?? "";
  }

  sanitizeLabel(value) {
    const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    return text || this.text("JN.Appearance.NewLook");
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

  // --- mutations ----------------------------------------------------------------------------

  selectPreset(id) {
    if (id === this.selectedPresetId && !this.sceneOn) return;
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) {
      this.draft = { values: clone(builtin.values) };
      this.sceneOn = false;
      this.previousLive = null;
      this.selectedPresetId = builtin.id;
      this.presetLabel = this.text(builtin.labelKey);
      this.closeColorEditor({ render: false });
      this.noticesOpen = false;
      this.presetMenuId = null;
      this.renamePresetId = null;
      this.deletePresetId = null;
      this.markInterfaceChanged();
      return;
    }
    const preset = this.personalPreset(id);
    if (!preset) return;
    this.draft = { values: this.presetDisplayValues(preset) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = preset.id;
    this.presetLabel = preset.label ?? this.text("JN.Appearance.NewLook");
    this.closeColorEditor({ render: false });
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.markInterfaceChanged();
  }

  toggleScene(on = !this.sceneOn) {
    if (this.destroyed) return;
    if (on) {
      this.previousLive = clone(this.draft.values.live);
      this.draft.values.live = { source: "viewer", surfaceRole: "surface", accentRole: "accent" };
      this.sceneOn = true;
    } else {
      this.draft.values.live = this.previousLive ?? null;
      this.previousLive = null;
      this.sceneOn = false;
    }
    this.closeColorEditor({ render: false });
    this.markInterfaceChanged();
  }

  applyColor(role, value, { record = true } = {}) {
    if (!this.canEditSelected() || this.sceneOn) return;
    const hex = normalizeHex(value);
    if (!hex) return;
    const values = this.draft.values;
    if (isSemantic(role)) values.semantic[role] = literal(hex);
    else values.roles[role] = literal(hex);
    if (record && this.colorHistory?.role === role) {
      const history = this.colorHistory;
      history.states = history.states.slice(0, history.index + 1);
      if (history.states[history.index] !== hex) {
        history.states.push(hex);
        if (history.states.length > COLOR_HISTORY_LIMIT) history.states.shift();
        history.index = history.states.length - 1;
      }
    }
    this.markInterfaceChanged({ structural: false });
  }

  undoColor() {
    const history = this.colorHistory;
    if (!history || history.index <= 0) return;
    history.index -= 1;
    this.applyColor(history.role, history.states[history.index], { record: false });
  }

  redoColor() {
    const history = this.colorHistory;
    if (!history || history.index >= history.states.length - 1) return;
    history.index += 1;
    this.applyColor(history.role, history.states[history.index], { record: false });
  }

  openColorEditor(presetId, role) {
    if (!String(presetId ?? "").startsWith("user-")) return;
    if (this.selectedPresetId !== presetId || this.sceneOn) this.selectPreset(presetId);
    if (!this.canEditSelected()) return;
    const hex = this.roleColor(role);
    this.popoverRole = role;
    this.colorHistory = { role, states: [hex], index: 0 };
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.render();
    this.focusAfterRender = "[data-ap-color-native]";
    this.restoreDeferredFocus();
  }

  closeColorEditor({ render = true } = {}) {
    this.popoverRole = null;
    this.colorHistory = null;
    if (render) this.render();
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
    this.closeColorEditor({ render: false });
    this.noticesOpen = false;
    this.preview();
    this.render();
  }

  async renamePreset(id, label) {
    const preset = this.personalPreset(id);
    if (!preset) return;
    const clean = this.sanitizeLabel(label);
    const values = id === this.selectedPresetId
      ? clone(this.draft.values)
      : clone(preset.values.interface);
    try {
      await this.appearance.presets.register({
        ...clone(preset),
        label: clean,
        values: { ...clone(preset.values), interface: values },
        unset: Array.isArray(preset.unset) ? clone(preset.unset) : []
      }, { persist: true });
      if (id === this.selectedPresetId) this.presetLabel = clean;
      this.error = "";
      this.failedRetry = null;
    } catch (error) {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => { void this.renamePreset(id, label); };
    }
    this.renamePresetId = null;
    this.presetMenuId = null;
    this.render();
  }

  async deletePreset(id) {
    const preset = this.personalPreset(id);
    if (!preset) return;
    try {
      if (typeof this.appearance.presets?.remove === "function") {
        await this.appearance.presets.remove(id);
      } else {
        throw Object.assign(new Error("preset removal is unavailable"), { code: "unavailable" });
      }
      this.error = "";
      this.failedRetry = null;
    } catch (error) {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => { void this.deletePreset(id); };
    }
    // Removing a preset never restyles existing surfaces.
    if (this.selectedPresetId === id) {
      this.selectedPresetId = this.matchPresetId(this.draft.values);
      this.basePresetId = this.selectedPresetId;
      this.presetLabel = this.labelForPreset(this.basePresetId);
    }
    this.deletePresetId = null;
    this.presetMenuId = null;
    this.render();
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
      panel.className = "jn-ap-panel jn-ap-menu";
      this.root.append(panel);
    }
    panel.classList.add("jn-ap-panel", "jn-ap-menu");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", this.text("JN.Appearance.Title"));
    panel.innerHTML = `
      <div class="jn-ap-follow" hidden>
        <label class="jn-ap-follow-label">
          <input type="checkbox" data-ap-action="follow">
          <span>${this.esc(this.text("JN.Appearance.Follow"))}</span>
        </label>
        <span class="jn-ap-follow-hint">${this.esc(this.text("JN.Appearance.FollowHint"))}</span>
      </div>
      <div class="jn-ap-tabs" role="tablist" aria-label="${this.esc(this.text("JN.Appearance.Title"))}">
        <button type="button" role="tab" data-ap-tab="interface">${this.esc(this.text("JN.Appearance.Interface"))}</button>
        <button type="button" role="tab" data-ap-tab="canvas">${this.esc(this.text("JN.Appearance.Canvas"))}</button>
      </div>
      <div class="jn-ap-utilities"></div>
      <div class="jn-ap-error" role="status" hidden></div>
      <div class="jn-ap-notices" hidden></div>
      <div class="jn-ap-content"></div>
      <div class="jn-ap-color-editor" hidden></div>`;
    this.panel = panel;
    this.followRow = panel.querySelector(".jn-ap-follow");
    this.followCheckbox = panel.querySelector('[data-ap-action="follow"]');
    this.tabsEl = panel.querySelector(".jn-ap-tabs");
    this.utilitiesEl = panel.querySelector(".jn-ap-utilities");
    this.errorEl = panel.querySelector(".jn-ap-error");
    this.noticesEl = panel.querySelector(".jn-ap-notices");
    this.body = panel.querySelector(".jn-ap-content");
    this.colorEditorEl = panel.querySelector(".jn-ap-color-editor");
  }

  render() {
    if (!this.panel || this.destroyed) return;
    const focus = this.captureFocus();
    const scrollTop = this.body?.scrollTop ?? 0;
    const following = !this.isGM && this.following;
    this.followRow.hidden = this.isGM;
    if (this.followCheckbox) this.followCheckbox.checked = this.following;
    this.tabsEl.hidden = following;
    this.utilitiesEl.hidden = following;
    this.errorEl.hidden = following || !this.error;
    this.noticesEl.hidden = following || !this.noticesOpen;
    this.body.hidden = following;
    if (following) {
      this.body.replaceChildren();
      this.colorEditorEl.hidden = true;
      return;
    }

    for (const tab of this.panel.querySelectorAll("[data-ap-tab]")) {
      const selected = tab.dataset.apTab === this.activeTab;
      tab.setAttribute("aria-selected", String(selected));
      tab.classList.toggle("is-selected", selected);
    }

    let noticeLines = [];
    if (this.activeTab === "canvas") {
      const child = this.ensureCanvasPanel();
      if (child) noticeLines = child.noticeLines();
      else noticeLines = [this.canvasUnavailableMessage()];
      this.renderUtilities(noticeLines);
      this.renderError();
      this.renderNotices(noticeLines);
      this.renderCanvasBody();
    } else {
      noticeLines = this.interfaceNoticeLines();
      this.renderUtilities(noticeLines);
      this.renderError();
      this.renderNotices(noticeLines);
      this.body.innerHTML = this.interfaceMarkup();
      this.renderColorEditor();
    }

    if (this.body) this.body.scrollTop = scrollTop;
    this.restoreFocus(focus);
    this.restoreDeferredFocus();
  }

  renderUtilities(noticeLines) {
    if (!this.utilitiesEl) return;
    const canvas = this.activeTab === "canvas";
    const sceneOn = canvas ? Boolean(this.canvasPanel?.sceneOn) : this.sceneOn;
    const sceneLabel = canvas ? this.text("JN.Canvas.SceneToggle") : this.text("JN.Appearance.SceneToggle");
    const sceneStatus = canvas
      ? (this.canvasPanel?.sceneStatusText?.() ?? "")
      : this.sceneStatusText();
    const toggleTitle = sceneStatus ? `${sceneLabel} — ${sceneStatus}` : sceneLabel;
    const noticeCount = noticeLines.length;
    const noticesLabel = noticeCount
      ? `${this.text("JN.Appearance.Notices")} (${noticeCount})`
      : this.text("JN.Appearance.Notices");
    this.utilitiesEl.innerHTML = `
      <button type="button" class="jn-ap-utility jn-ap-scene-toggle${sceneOn ? " is-on" : ""}"
        data-ap-action="scene" aria-pressed="${sceneOn}" title="${this.esc(toggleTitle)}"
        aria-label="${this.esc(toggleTitle)}"><i class="fa-solid fa-eye-dropper" aria-hidden="true"></i></button>
      <button type="button" class="jn-ap-utility jn-ap-new-preset" data-ap-action="new">${this.esc(this.text("JN.Appearance.NewPreset"))}</button>
      ${noticeCount ? `<button type="button" class="jn-ap-utility jn-ap-notice-toggle"
        data-ap-action="notices" aria-expanded="${this.noticesOpen}"
        title="${this.esc(noticesLabel)}" aria-label="${this.esc(noticesLabel)}">
        <i class="fa-solid fa-circle-exclamation" aria-hidden="true"></i><span class="jn-ap-notice-count">${noticeCount}</span>
      </button>` : ""}`;
  }

  renderError() {
    if (!this.errorEl) return;
    if (!this.error) {
      this.errorEl.hidden = true;
      this.errorEl.innerHTML = "";
      return;
    }
    this.errorEl.hidden = false;
    this.errorEl.innerHTML = `<span class="jn-ap-error-text">${this.esc(this.error)}</span>
      <button type="button" class="jn-ap-inline-action" data-ap-action="retry">${this.esc(this.text("JN.Appearance.Retry"))}</button>`;
  }

  renderNotices(lines) {
    if (!this.noticesEl) return;
    this.noticesEl.hidden = !this.noticesOpen || lines.length === 0;
    if (this.noticesEl.hidden) {
      this.noticesEl.innerHTML = "";
      return;
    }
    this.noticesEl.innerHTML = `
      <div class="jn-ap-notices-head">
        <span>${this.esc(this.text("JN.Appearance.Notices"))}</span>
        <button type="button" class="jn-ap-icon-button" data-ap-action="notices-close"
          aria-label="${this.esc(this.text("JN.Appearance.CloseNotices"))}"
          title="${this.esc(this.text("JN.Appearance.CloseNotices"))}">×</button>
      </div>
      ${lines.map(line => `<div class="jn-ap-notice-line">${this.esc(line)}</div>`).join("")}`;
  }

  interfaceMarkup() {
    const entries = [
      ...this.builtins.map(builtin => this.lookRowMarkup({
        id: builtin.id,
        label: this.text(builtin.labelKey),
        values: builtin.values,
        sealed: true
      })),
      ...this.personalPresets().map(preset => this.lookRowMarkup({
        id: preset.id,
        label: preset.label ?? preset.id,
        values: this.presetDisplayValues(preset),
        sealed: false
      }))
    ];
    return `<div class="jn-ap-list" role="group" aria-label="${this.esc(this.text("JN.Appearance.Presets"))}">
      ${entries.join("")}
    </div>`;
  }

  lookDisplayValues(id, storedValues, sealed) {
    if (id === this.selectedPresetId) {
      if (this.sceneOn) return this.effectiveValues();
      if (!sealed) return this.draft.values;
    }
    return storedValues;
  }

  lookRowMarkup({ id, label, values, sealed }) {
    const selected = this.selectedPresetId === id;
    const dimmed = this.sceneOn && !selected;
    const display = this.lookDisplayValues(id, values, sealed);
    const swatches = INTERFACE_ROLES.map(role => this.swatchMarkup(id, role, display, sealed));
    const summary = this.paletteSummary(display);
    const mainLabel = `${label} — ${summary}`;
    const lock = sealed
      ? `<span class="jn-ap-lock" role="img" aria-label="${this.esc(this.text("JN.Appearance.Sealed"))}"
          title="${this.esc(this.text("JN.Appearance.Sealed"))}"><i class="fa-solid fa-lock" aria-hidden="true"></i></span>`
      : "";
    const more = sealed ? "" : `<button type="button" class="jn-ap-look-more" data-ap-action="preset-menu"
        data-ap-preset-id="${this.esc(id)}" aria-expanded="${this.presetMenuId === id}"
        aria-label="${this.esc(this.text("JN.Appearance.PresetActions", { name: label }))}"
        title="${this.esc(this.text("JN.Appearance.PresetActions", { name: label }))}"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i></button>`;
    const actions = this.presetActionsMarkup(id, label);
    return `<div class="jn-ap-look${selected ? " is-selected" : ""}${dimmed ? " is-dimmed" : ""}"
      data-ap-look-row="${this.esc(id)}" data-ap-preset-row="${this.esc(id)}">
      <button type="button" class="jn-ap-look-main" data-ap-preset="${this.esc(id)}"
        aria-pressed="${selected}" aria-label="${this.esc(mainLabel)}" title="${this.esc(mainLabel)}">
        <span class="jn-ap-look-title">${this.esc(label)}${lock}</span>
      </button>
      <span class="jn-ap-look-swatches" role="group" aria-label="${this.esc(this.text("JN.Appearance.Palette"))}">${swatches.join("")}</span>
      ${more}
    </div>
    ${actions}`;
  }

  swatchMarkup(id, role, values, sealed) {
    const source = isSemantic(role) ? values?.semantic : values?.roles;
    const hex = hexFromColorValue(source?.[role]);
    const title = `${this.roleLabel(role)} ${hex}`;
    const style = `--jn-ap-swatch-color:${this.esc(hex)};background-color:${this.esc(hex)}`;
    if (sealed) {
      return `<span class="jn-ap-swatch" title="${this.esc(title)}" aria-label="${this.esc(title)}" style="${style}"></span>`;
    }
    return `<button type="button" class="jn-ap-swatch" data-ap-swatch-role="${this.esc(role)}"
      data-ap-swatch-preset="${this.esc(id)}" title="${this.esc(title)}" aria-label="${this.esc(title)}"
      style="${style}"></button>`;
  }

  paletteSummary(values) {
    return INTERFACE_ROLES
      .map(role => `${this.roleLabel(role)} ${hexFromColorValue((isSemantic(role) ? values?.semantic : values?.roles)?.[role])}`)
      .join(", ");
  }

  presetActionsMarkup(id, label) {
    if (this.deletePresetId === id) {
      return `<div class="jn-ap-inline-confirm" role="alert">
        <span>${this.esc(this.text("JN.Appearance.DeletePresetConfirm", { name: label }))}</span>
        <button type="button" class="jn-ap-inline-action is-danger" data-ap-action="preset-delete-confirm"
          data-ap-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-action="preset-delete-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.renamePresetId === id) {
      return `<div class="jn-ap-inline-rename">
        <input type="text" maxlength="120" data-ap-rename-input value="${this.esc(this.renameDraft)}"
          aria-label="${this.esc(this.text("JN.Appearance.Rename"))}">
        <button type="button" class="jn-ap-inline-action" data-ap-action="preset-rename-save">${this.esc(this.text("JN.Appearance.SaveName"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-action="preset-rename-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.presetMenuId !== id) return "";
    return `<div class="jn-ap-row-actions">
      <button type="button" class="jn-ap-inline-action" data-ap-action="preset-rename"
        data-ap-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Rename"))}</button>
      <button type="button" class="jn-ap-inline-action is-danger" data-ap-action="preset-delete"
        data-ap-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
      <button type="button" class="jn-ap-inline-action" data-ap-action="preset-menu-close">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
    </div>`;
  }

  roleLabel(role) {
    const key = ROLE_LABEL_KEYS[role];
    return key ? this.text(key) : String(role ?? "");
  }

  renderColorEditor() {
    const editor = this.colorEditorEl;
    if (!editor) return;
    if (!this.popoverRole || !this.canEditSelected() || this.sceneOn) {
      editor.hidden = true;
      editor.innerHTML = "";
      return;
    }
    const role = this.popoverRole;
    const hex = this.roleColor(role);
    const history = this.colorHistory ?? { states: [hex], index: 0 };
    editor.hidden = false;
    editor.setAttribute("role", "dialog");
    editor.setAttribute("aria-label", `${this.roleLabel(role)} ${this.text("JN.Appearance.Color")}`);
    editor.innerHTML = `
      <div class="jn-ap-color-title">${this.esc(this.roleLabel(role))}</div>
      <label class="jn-ap-color-field">
        <span>${this.esc(this.text("JN.Appearance.Color"))}</span>
        <input type="color" data-ap-color-native value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Color"))}">
      </label>
      <label class="jn-ap-color-field">
        <span>${this.esc(this.text("JN.Appearance.Hex"))}</span>
        <input type="text" maxlength="7" data-ap-color-hex value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Hex"))}">
      </label>
      <div class="jn-ap-color-history">
        <button type="button" class="jn-ap-inline-action" data-ap-action="color-undo"
          ${history.index <= 0 ? "disabled" : ""}>${this.esc(this.text("JN.Appearance.Undo"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-action="color-redo"
          ${history.index >= history.states.length - 1 ? "disabled" : ""}>${this.esc(this.text("JN.Appearance.Redo"))}</button>
      </div>
      <button type="button" class="jn-ap-inline-action jn-ap-color-done" data-ap-action="color-done">${this.esc(this.text("JN.Appearance.Done"))}</button>`;
    this.placeColorEditor();
  }

  placeColorEditor() {
    const editor = this.colorEditorEl;
    const swatch = this.findSwatchElement(this.selectedPresetId, this.popoverRole);
    if (!editor || !swatch || !this.panel || !this.doc?.defaultView) return;
    const panelRect = this.panel.getBoundingClientRect?.() ?? {};
    const swatchRect = swatch.getBoundingClientRect?.() ?? {};
    const width = 232;
    const height = 190;
    const maxLeft = Math.max(0, (panelRect.width ?? width) - width - 4);
    const left = Math.min(maxLeft, Math.max(0, (swatchRect.left ?? 0) - (panelRect.left ?? 0) - width + (swatchRect.width ?? 0)));
    const below = (swatchRect.bottom ?? 0) - (panelRect.top ?? 0) + 4;
    const maxTop = Math.max(0, (panelRect.height ?? height) - height - 4);
    const top = Math.min(maxTop, Math.max(0, below));
    editor.style.position = "absolute";
    editor.style.left = `${Math.round(left)}px`;
    editor.style.top = `${Math.round(top)}px`;
  }

  findSwatchElement(presetId, role) {
    return [...(this.body?.querySelectorAll("[data-ap-swatch-role]") ?? [])]
      .find(element => element.dataset.apSwatchRole === role
        && element.dataset.apSwatchPreset === presetId) ?? null;
  }

  updateInterfaceVisuals() {
    if (!this.panel || this.destroyed) return;
    const id = this.selectedPresetId;
    for (const role of INTERFACE_ROLES) {
      const element = this.findSwatchElement(id, role);
      if (!element) continue;
      const hex = this.roleColor(role);
      element.style.setProperty("--jn-ap-swatch-color", hex);
      element.style.backgroundColor = hex;
      const title = `${this.roleLabel(role)} ${hex}`;
      element.setAttribute("title", title);
      element.setAttribute("aria-label", title);
    }
    this.syncColorEditor();
  }

  syncColorEditor() {
    if (!this.colorEditorEl || !this.popoverRole || this.colorEditorEl.hidden) return;
    const hex = this.roleColor(this.popoverRole);
    const native = this.colorEditorEl.querySelector("[data-ap-color-native]");
    const field = this.colorEditorEl.querySelector("[data-ap-color-hex]");
    if (native && this.doc?.activeElement !== native) native.value = hex;
    if (field && this.doc?.activeElement !== field) field.value = hex;
    const history = this.colorHistory;
    const undo = this.colorEditorEl.querySelector('[data-ap-action="color-undo"]');
    const redo = this.colorEditorEl.querySelector('[data-ap-action="color-redo"]');
    if (undo && history) undo.disabled = history.index <= 0;
    if (redo && history) redo.disabled = history.index >= history.states.length - 1;
  }

  captureFocus() {
    const active = this.doc?.activeElement;
    if (!active || !this.panel?.contains(active)) return null;
    return {
      tag: String(active.tagName ?? "").toLowerCase(),
      data: { ...active.dataset },
      scrollTop: this.body?.scrollTop ?? 0
    };
  }

  restoreFocus(snapshot) {
    if (!snapshot) return;
    const candidates = this.panel.querySelectorAll("button, input, select, textarea");
    for (const element of candidates) {
      if (String(element.tagName ?? "").toLowerCase() !== snapshot.tag) continue;
      let match = true;
      for (const [key, value] of Object.entries(snapshot.data)) {
        if (element.dataset[key] !== value) { match = false; break; }
      }
      if (match) {
        element.focus?.({ preventScroll: true });
        return;
      }
    }
  }

  restoreDeferredFocus() {
    if (!this.focusAfterRender) return;
    const selector = this.focusAfterRender;
    this.focusAfterRender = null;
    const element = this.panel.querySelector(selector);
    element?.focus?.({ preventScroll: true });
  }

  // --- Canvas integration -------------------------------------------------------------------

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

  sceneProblemText() {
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
    if ((this.lastResolved?.diagnostics ?? []).some(entry => entry?.code === "live-fallback")) {
      return this.text("JN.Appearance.SceneFallback");
    }
    return "";
  }

  interfaceNoticeLines() {
    const lines = [];
    if (this.error) lines.push(this.error);
    const problem = this.sceneProblemText();
    if (problem) lines.push(problem);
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
    this.canvasHost = null;
    this.backgroundTarget = target ?? null;
    this.backgroundRoot = nextRoot;
    this.backgroundModePersonal = nextMode;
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
  }

  canvasUnavailableMessage() {
    return this.text("JN.Canvas.Unavailable");
  }

  canvasUnavailableMarkup() {
    return `<div class="jn-ap-canvas-disabled" role="status">
      <p>${this.esc(this.text("JN.Canvas.Unavailable"))}</p>
      <p class="jn-ap-canvas-disabled-hint">${this.esc(this.text("JN.Canvas.UnavailableHint"))}</p>
    </div>`;
  }

  // --- events -------------------------------------------------------------------------------

  bindEvents() {
    const add = (type, listener) => {
      this.panel.addEventListener(type, listener);
      this.listeners.push([this.panel, type, listener]);
    };
    add("click", event => this.handleClick(event));
    add("dblclick", event => this.handleDoubleClick(event));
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
    this.refreshIfStale();
    this.render();
  }

  handleClick(event) {
    const target = event.target;
    const swatch = target?.closest?.("[data-ap-swatch-role]");
    if (swatch && this.panel.contains(swatch)) {
      this.openColorEditor(swatch.dataset.apSwatchPreset, swatch.dataset.apSwatchRole);
      return;
    }
    const element = target?.closest?.(
      "[data-ap-tab],[data-ap-preset],[data-ap-action]"
    );
    if (!element || !this.panel.contains(element)) return;

    if (element.hasAttribute("data-ap-tab")) {
      this.requestTab(element.getAttribute("data-ap-tab"));
      return;
    }
    if (element.hasAttribute("data-ap-preset")) {
      this.selectPreset(element.getAttribute("data-ap-preset"));
      return;
    }

    switch (element.getAttribute("data-ap-action")) {
      case "follow": break;
      case "scene": this.toggleSceneForActiveTab(); break;
      case "new": this.newPresetForActiveTab(); break;
      case "notices": this.noticesOpen = !this.noticesOpen; this.render(); break;
      case "notices-close": this.noticesOpen = false; this.render(); break;
      case "retry": this.retryFailed(); break;
      case "preset-menu": {
        const id = element.getAttribute("data-ap-preset-id");
        this.presetMenuId = this.presetMenuId === id ? null : id;
        this.renamePresetId = null;
        this.deletePresetId = null;
        this.render();
        break;
      }
      case "preset-menu-close": this.presetMenuId = null; this.render(); break;
      case "preset-rename": {
        const id = element.getAttribute("data-ap-preset-id");
        const preset = this.personalPreset(id);
        if (!preset) break;
        this.renamePresetId = id;
        this.renameDraft = preset.label ?? id;
        this.presetMenuId = null;
        this.deletePresetId = null;
        this.focusAfterRender = "[data-ap-rename-input]";
        this.render();
        break;
      }
      case "preset-rename-save": {
        const id = this.renamePresetId;
        if (id) void this.renamePreset(id, this.renameDraft);
        break;
      }
      case "preset-rename-cancel": this.renamePresetId = null; this.render(); break;
      case "preset-delete": {
        this.deletePresetId = element.getAttribute("data-ap-preset-id");
        this.presetMenuId = null;
        this.renamePresetId = null;
        this.render();
        break;
      }
      case "preset-delete-confirm": {
        const id = element.getAttribute("data-ap-preset-id");
        if (id) void this.deletePreset(id);
        break;
      }
      case "preset-delete-cancel": this.deletePresetId = null; this.render(); break;
      case "color-undo": this.undoColor(); break;
      case "color-redo": this.redoColor(); break;
      case "color-done": this.closeColorEditor(); break;
      default: break;
    }
  }

  handleDoubleClick(event) {
    const row = event.target?.closest?.("[data-ap-look-row]");
    if (!row || !this.panel.contains(row)) return;
    const id = row.getAttribute("data-ap-look-row");
    if (!String(id ?? "").startsWith("user-")) return;
    const preset = this.personalPreset(id);
    if (!preset) return;
    event.preventDefault?.();
    this.renamePresetId = id;
    this.renameDraft = preset.label ?? id;
    this.presetMenuId = null;
    this.deletePresetId = null;
    this.focusAfterRender = "[data-ap-rename-input]";
    this.render();
  }

  handleChange(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches('[data-ap-action="follow"]')) {
      void this.setFollow(target.checked);
      return;
    }
    if (target.matches('[data-ap-rename-input]') && this.renamePresetId) {
      const id = this.renamePresetId;
      void this.renamePreset(id, target.value);
      return;
    }
  }

  handleInput(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches("[data-ap-color-native]") || target.matches("[data-ap-color-hex]")) {
      if (!this.popoverRole || !this.canEditSelected() || this.sceneOn) return;
      this.applyColor(this.popoverRole, target.value);
      return;
    }
    if (target.matches("[data-ap-rename-input]")) {
      this.renameDraft = target.value;
      return;
    }
  }

  handleKeyDown(event) {
    const target = event.target;
    if (target?.matches?.("[data-ap-rename-input]")) {
      if (event.key === "Enter") {
        event.preventDefault();
        const id = this.renamePresetId;
        if (id) void this.renamePreset(id, target.value);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.renamePresetId = null;
        this.render();
      }
      return;
    }
    if (event.key !== "Escape") return;
    if (this.popoverRole || this.noticesOpen || this.presetMenuId || this.renamePresetId || this.deletePresetId) {
      this.closeColorEditor({ render: false });
      this.noticesOpen = false;
      this.presetMenuId = null;
      this.renamePresetId = null;
      this.deletePresetId = null;
      this.render();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.activeTab === "canvas" && this.canvasPanel?.handleEscape?.()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    this.requestClose();
    event.preventDefault();
    event.stopPropagation();
  }

  toggleSceneForActiveTab() {
    if (this.activeTab === "canvas") {
      this.canvasPanel?.toggleScene();
      this.render();
      return;
    }
    this.toggleScene();
  }

  newPresetForActiveTab() {
    if (this.activeTab === "canvas") {
      this.canvasPanel?.newLook();
      this.render();
      return;
    }
    this.newLook();
  }
}
