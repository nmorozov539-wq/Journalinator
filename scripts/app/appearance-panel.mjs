import { readVisualStyle, setVisualTheme } from "./visual-style.mjs";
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
import {
  AppearancePanelCore, clone, hexFromColorValue, literal, normalizeHex
} from "./appearance-panel/shared.mjs";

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
  }),
  Object.freeze({
    id: "builtin:standard", mode: "dark", definitionId: "journalinator:interface-stylized",
    labelKey: "JN.VisualStyle.Standard"
  })
]);

const STANDARD_ROLES = Object.freeze({
  base:'#1b1b1d', panel:'#252528', raised:'#2b2b31', control:'#1b1b1d',
  text:'#dcdce0', mutedText:'#8d8d97', border:'#3a3a41', accent:'#a393f2'
});

const DEFAULT_DEFINITION_ID = "journalinator:interface-stylized";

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
export class AppearancePanel extends AppearancePanelCore {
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
    super({
      appearance,
      user,
      t,
      escape,
      target: appearanceTargetFor(user),
      presetValuesKey: "interface",
      sealedPrefixes: ["builtin:"],
      presetIdSegment: "look",
      defaultPresetLabelKey: "JN.Appearance.NewLook",
      actionAttribute: "data-ap-action",
      presetIdAttribute: "data-ap-preset-id",
      renameInputAttribute: "data-ap-rename-input"
    });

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

    this.isGM = Boolean(this.user?.isGM);
    this.activeTab = "interface";
    this.following = false;

    this.tokens = {};
    this.builtins = [];

    this.sceneOn = false;
    this.previousLive = null;

    this.pendingClose = false;
    this.pendingTab = null;

    this.popoverRole = null;
    this.noticesOpen = false;
    this.noticesDismissed = false;
    this.colorsOpen = false;

    this.unsubscribe = null;
    this.unsubscribeBackground = null;
    this.canvasPanel = null;
    this.canvasHost = null;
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
    if (this.pendingAction) {
      const pending = this.pendingAction;
      this.pendingAction = null;
      await pending;
      await this.waitForIdle();
    }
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
    this.noticesOpen = false;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
    this.colorsOpen = true;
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
    this.noticesOpen = false;
    this.noticesDismissed = false;
    this.colorsOpen = false;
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
      if (look.id === 'builtin:standard') draft.roles = Object.fromEntries(
        Object.entries(STANDARD_ROLES).map(([role, hex]) => [role, literal(hex)]));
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
    // Theme changes update both domains even while the Canvas tab is selected.
    // Keeping the interface binding current prevents stale Standard tokens in Fantasy.
    this.onPreview?.(this.interfaceOf(this.lastResolved));
    if (this.activeTab === "canvas") this.canvasPanel?.preview();
  }

  // --- persistence --------------------------------------------------------------------------

  markInterfaceChanged(options) {
    return this.markChanged(options);
  }

  queueInterfaceSave() {
    return this.queueSave();
  }

  runInterfaceSave() {
    return this.runSave();
  }

  persistSnapshot() {
    return this.persistInterfaceSnapshot();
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
      if (!(await this.persistPersonalPreset(selected, label, values))) return;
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
    return this.failWrite(values, selected, label, error);
  }

  retryInterfaceWrite(values, selected, label) {
    return this.retryDraftWrite(values, selected, label);
  }

  retryFailedWrite(values, selected, label) {
    return this.retryInterfaceWrite(values, selected, label);
  }

  previewBeforeFailureError() {
    return true;
  }

  recoverInterface() {
    this.resetDraftAfterFailedWrite();
    this.lastResolved = this.resolveDraft();
    this.refreshTokens();
    this.preview();
  }

  // --- core hooks ---------------------------------------------------------------------------

  presetComparableValues(preset) {
    return this.presetDisplayValues(preset);
  }

  builtinLabel(builtin) {
    return this.text(builtin.labelKey);
  }

  sameValues(a, b) {
    return this.sameLook(a, b);
  }

  onDraftChanged() {
    this.refreshTokens();
  }

  updateDraftVisuals() {
    this.updateInterfaceVisuals();
  }

  resetDraftDomainState() {
    this.draft = { values: clone(this.baseValues) };
    this.sceneOn = Boolean(this.draft.values.live);
    this.previousLive = null;
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.popoverRole = null;
    this.noticesOpen = false;
  }

  onDraftRetried() {
    this.sceneOn = Boolean(this.draft.values.live);
  }

  afterSaveDrained() {
    if (this.pendingClose && !this.error) {
      this.pendingClose = false;
      this.onRequestClose?.();
    } else if (this.pendingTab && !this.error) {
      const tab = this.pendingTab;
      this.pendingTab = null;
      this.requestTab(tab);
    }
  }

  focusScope() {
    return this.panel;
  }

  focusRoot() {
    return this.panel;
  }

  focusScrollTarget() {
    return this.body;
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

  canEditSelected() {
    return String(this.selectedPresetId ?? "").startsWith("user-")
      && Boolean(this.personalPreset(this.selectedPresetId));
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
    const keptLive = this.sceneOn ? clone(this.draft.values.live) : null;
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) {
      this.draft = { values: clone(builtin.values) };
      if (keptLive) {
        this.draft.values.live = keptLive;
        this.sceneOn = true;
      } else {
        this.sceneOn = false;
        this.previousLive = null;
      }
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
    if (keptLive && !this.draft.values.live) {
      this.draft.values.live = keptLive;
      this.sceneOn = true;
    } else {
      this.sceneOn = Boolean(this.draft.values.live);
    }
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

  applyColor(role, value) {
    if (!this.canEditSelected() || this.sceneOn) return;
    const hex = normalizeHex(value);
    if (!hex) return;
    const values = this.draft.values;
    if (isSemantic(role)) values.semantic[role] = literal(hex);
    else values.roles[role] = literal(hex);
    this.markInterfaceChanged({ structural: false });
  }

  openColorEditor(presetId, role) {
    if (!String(presetId ?? "").startsWith("user-")) return;
    if (this.selectedPresetId !== presetId || this.sceneOn) this.selectPreset(presetId);
    if (!this.canEditSelected()) return;
    const hex = this.roleColor(role);
    this.popoverRole = role;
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

  // --- shell and rendering ------------------------------------------------------------------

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
        <div class="jn-ap-follow-label">
          <span>${this.esc(this.text("JN.Appearance.Follow"))}</span>
          <button type="button" class="jn-ap-switch" data-ap-action="follow" role="switch"
            aria-checked="false" aria-label="${this.esc(this.text("JN.Appearance.Follow"))}"><i></i></button>
        </div>
        <span class="jn-ap-follow-hint">${this.esc(this.text("JN.Appearance.FollowHint"))}</span>
      </div>
      <label class="jn-ap-theme"><span>${this.esc(this.text("JN.Appearance.Theme"))}</span>
        <select data-ap-theme aria-label="${this.esc(this.text("JN.Appearance.Theme"))}">
          <option value="fantasy">${this.esc(this.text("JN.VisualStyle.Fantasy"))}</option>
          <option value="standard">${this.esc(this.text("JN.VisualStyle.Standard"))}</option>
        </select>
      </label>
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
    if (this.followCheckbox) {
      this.followCheckbox.setAttribute("aria-checked", String(this.following));
      this.followCheckbox.classList.toggle("is-on", this.following);
    }
    this.panel.querySelector('.jn-ap-theme').hidden = following;
    this.panel.querySelector('[data-ap-theme]').value = readVisualStyle();
    this.panel.querySelector('[data-ap-theme]').disabled = Boolean(this.themeChanging);
    this.tabsEl.hidden = following;
    this.utilitiesEl.hidden = following;
    this.errorEl.hidden = following || !this.error;
    this.noticesEl.hidden = following;
    this.body.hidden = following;
    if (following) {
      this.body.replaceChildren();
      this.colorEditorEl.hidden = true;
      this.noticesEl.hidden = true;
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
    this.utilitiesEl.innerHTML = `
      <div class="jn-ap-rowsp">
        <span>${this.esc(sceneLabel)}${sceneStatus ? `<small>${this.esc(sceneStatus)}</small>` : ""}</span>
        <button type="button" class="jn-ap-switch${sceneOn ? " is-on" : ""}" data-ap-action="scene"
          role="switch" aria-checked="${sceneOn}" aria-label="${this.esc(sceneLabel)}"><i></i></button>
      </div>`;
    void noticeLines;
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
    const show = !this.noticesDismissed && lines.length > 0;
    this.noticesEl.hidden = !show;
    if (!show) {
      this.noticesEl.innerHTML = "";
      return;
    }
    this.noticesEl.innerHTML = `
      <div class="jn-ap-notice-banner" role="status">
        <i class="fa-solid fa-circle-exclamation" aria-hidden="true"></i>
        <div class="jn-ap-notice-copy">
          ${lines.map(line => `<div class="jn-ap-notice-line">${this.esc(line)}</div>`).join("")}
        </div>
        <button type="button" class="jn-ap-inline-action" data-ap-action="notices-close">${this.esc(this.text("JN.Appearance.DismissNotice"))}</button>
      </div>`;
  }

  interfaceMarkup() {
    const builtins = this.builtins.map(builtin => this.lookChipMarkup({
      id: builtin.id, label: this.text(builtin.labelKey), sealed: true
    })).join("");
    const personal = this.personalPresets().map(preset => this.lookChipMarkup({
      id: preset.id, label: preset.label ?? preset.id, sealed: false
    })).join("");
    const selected = this.selectedPresetId;
    const active = [...this.builtins.map(item => item.id), ...this.personalPresets().map(item => item.id)]
      .includes(selected) ? selected : null;
    const match = active ? { id: active, label: this.labelForPreset(active) } : null;
    const personalSelected = active && String(active).startsWith("user-");
    const actions = personalSelected && match ? this.mineActionsMarkup(match.id, match.label) : "";
    return `<div class="jn-ap-interface">
      <div class="jn-ap-section-label"><span>${this.esc(this.text("JN.Appearance.BuiltinGroup"))}</span></div>
      <div class="jn-ap-grid jn-ap-grid-2">${builtins}</div>
      <div class="jn-ap-section-label">
        <span>${this.esc(this.text("JN.Appearance.Mine"))}</span>
        <span class="jn-ap-mine-actions">${actions}</span>
      </div>
      <div class="jn-ap-chips">
        ${personal}
        <button type="button" class="jn-chip jn-ap-add-chip" data-ap-action="new">
          <i class="fa-solid fa-plus" aria-hidden="true"></i>${this.esc(this.text("JN.Appearance.NewLook"))}
        </button>
      </div>
      ${this.colorsMarkup()}
    </div>`;
  }

  mineActionsMarkup(id, label) {
    if (this.renamePresetId === id || this.deletePresetId === id) {
      return this.presetActionsMarkup(id, label);
    }
    return `<button type="button" class="jn-inline-action" data-ap-action="preset-rename"
        data-ap-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Rename"))}</button>
      <button type="button" class="jn-inline-action is-danger" data-ap-action="preset-delete"
        data-ap-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>`;
  }

  lookChipMarkup({ id, label, sealed }) {    const selected = this.selectedPresetId === id;
    const dimmed = this.sceneOn && !selected;
    return `<button type="button" class="jn-chip jn-ap-look-chip${selected ? " is-selected" : ""}${dimmed ? " is-dimmed" : ""}"
      data-ap-preset="${this.esc(id)}" data-ap-look-chip="${this.esc(id)}" data-ap-look-row="${this.esc(id)}"
      aria-pressed="${selected}" aria-label="${this.esc(label)}">
      ${sealed ? `<i class="fa-solid fa-lock jn-ap-lock jn-ap-chip-lock" aria-hidden="true"></i>` : ""}
      <span>${this.esc(label)}</span>
    </button>`;
  }

  colorsMarkup() {
    const personal = String(this.selectedPresetId ?? "").startsWith("user-");
    const editable = personal && !this.sceneOn;
    const groups = [
      ["JN.Appearance.Surfaces", INTERFACE_ROLES.filter(role => ["base", "panel", "raised", "control"].includes(role))],
      ["JN.Appearance.TextEdges", INTERFACE_ROLES.filter(role => ["text", "mutedText", "border", "accent"].includes(role))],
      ["JN.Appearance.Semantic", INTERFACE_SEMANTIC]
    ];
    return `<button type="button" class="jn-ap-disclosure" data-ap-action="colors"
        aria-expanded="${this.colorsOpen}">
      <span>${this.esc(this.text("JN.Appearance.Colors"))}</span>
      <i class="fa-solid fa-chevron-${this.colorsOpen ? "up" : "down"}" aria-hidden="true"></i>
    </button>
    ${this.colorsOpen ? `
      <p class="jn-ap-caption">${this.esc(this.text(editable
        ? "JN.Appearance.ClickSwatch" : "JN.Appearance.ReadOnlyColors"))}</p>
      ${groups.map(([labelKey, roles]) => `
        <div class="jn-ap-color-group-label">${this.esc(this.text(labelKey))}</div>
        <div class="jn-ap-color-grid">
          ${roles.map(role => {
            const hex = this.roleColor(role);
            const title = `${this.roleLabel(role)} ${hex}`;
            const tag = editable ? "button" : "span";
            const attrs = editable
              ? `data-ap-swatch-role="${this.esc(role)}" data-ap-swatch-preset="${this.esc(this.selectedPresetId)}"` : "";
            return `<${tag} class="jn-ap-color-cell${editable && this.popoverRole === role ? " is-editing" : ""}"
              ${attrs} aria-label="${this.esc(title)}" title="${this.esc(title)}" ${editable ? "" : "aria-hidden=\"true\""}>
              <span class="jn-ap-color-cell-swatch" style="background:${this.esc(hex)}"></span>
              <span>${this.esc(this.roleLabel(role))}</span>
            </${tag}>`;
          }).join("")}
        </div>`).join("")}` : ""}`;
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
      const swatch = element.querySelector?.(".jn-ap-color-cell-swatch");
      if (swatch) swatch.style.background = hex;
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
      case "follow": void this.setFollow(!this.following); break;
      case "scene": this.toggleSceneForActiveTab(); break;
      case "new":
        if (this.activeTab === "interface") this.newLook();
        break;
      case "notices": this.noticesOpen = !this.noticesOpen; this.render(); break;
      case "notices-close":
        this.noticesDismissed = true;
        this.noticesOpen = false;
        this.render();
        break;
      case "colors":
        this.colorsOpen = !this.colorsOpen;
        if (!this.colorsOpen) this.closeColorEditor({ render: false });
        this.render();
        break;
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
        if (id) this.pendingAction = this.renamePreset(id, this.renameDraft);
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
        if (id) this.pendingAction = this.deletePreset(id);
        break;
      }
      case "preset-delete-cancel": this.deletePresetId = null; this.render(); break;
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
    if (this.selectedPresetId !== id || this.sceneOn) this.selectPreset(id);
    this.renamePresetId = id;
    this.renameDraft = preset.label ?? id;
    this.presetMenuId = null;
    this.deletePresetId = null;
    this.focusAfterRender = "[data-ap-rename-input]";
    this.render();
  }

  themeFailure(error) {
    if (error && typeof error === "object") {
      return {
        code: typeof error.code === "string" && error.code ? error.code : "save-failed",
        message: typeof error.message === "string" && error.message
          ? error.message : String(error.message ?? error)
      };
    }
    return { code: "save-failed", message: String(error ?? "theme could not be saved") };
  }

  themeErrorMessage(error) {
    return this.writeErrorText(this.themeFailure(error));
  }

  sameThemeTarget(left, right) {
    if (!left || !right) return false;
    try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
  }

  sameThemeValue(left, right) {
    try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
  }

  /** Persisted category before a theme write; absent categories are restored by unsetting. */
  themePreviousCategory(read, key) {
    const stored = read?.stored;
    if (stored && typeof stored === "object" && Object.hasOwn(stored, key)) {
      return { present: true, value: clone(stored[key]) };
    }
    const effective = read?.effectiveInput;
    const fallback = effective && typeof effective === "object" && Object.hasOwn(effective, key)
      ? clone(effective[key]) : undefined;
    return { present: false, value: null, ...(fallback !== undefined ? { fallback } : {}) };
  }

  themeCurrentCategory(read, key) {
    const stored = read?.stored;
    if (stored && typeof stored === "object" && Object.hasOwn(stored, key)) return stored[key];
    const effective = read?.effectiveInput;
    if (effective && typeof effective === "object" && Object.hasOwn(effective, key)) {
      return effective[key];
    }
    return undefined;
  }

  /** Validate one theme write (permissions, schema, revision and patch) without writing. */
  async preflightThemeRequest({ target, patch }) {
    let read;
    try {
      read = this.appearance.settings.read(target) ?? {};
    } catch (error) {
      return { ok: false, error: this.themeFailure(error) };
    }
    const blocking = new Set([
      "forbidden", "unavailable", "invalid-input", "incompatible", "unsupported-version",
      "missing-target"
    ]);
    const diagnostic = (Array.isArray(read.diagnostics) ? read.diagnostics : [])
      .find(entry => entry && blocking.has(entry.code));
    if (diagnostic) {
      return {
        ok: false,
        error: {
          code: diagnostic.code,
          message: diagnostic.message ?? "appearance target is not writable"
        }
      };
    }
    const fallbackRevision = this.sameThemeTarget(target, this.target)
      ? Number(this.baseRevision) || 0
      : Number(this.canvasPanel?.baseRevision) || 0;
    const expectedRevision = Number.isInteger(read.revision) ? read.revision : fallbackRevision;
    const expectedWorkspaceRevision = Number.isInteger(read.workspaceRevision)
      ? read.workspaceRevision : null;
    const previous = {};
    for (const key of Object.keys(patch?.set ?? {})) {
      previous[key] = this.themePreviousCategory(read, key);
    }
    if (typeof this.appearance.settings.plan === "function") {
      let planned;
      try {
        planned = await this.appearance.settings.plan({
          target,
          patch,
          expectedRevision,
          ...(expectedWorkspaceRevision !== null ? { expectedWorkspaceRevision } : {})
        });
      } catch (error) {
        return { ok: false, error: this.themeFailure(error) };
      }
      if (planned && planned.ok === false) {
        return { ok: false, error: this.themeFailure(planned.error) };
      }
    }
    return {
      ok: true,
      request: {
        target,
        patch,
        expectedRevision,
        ...(expectedWorkspaceRevision !== null ? { expectedWorkspaceRevision } : {}),
        previous
      }
    };
  }

  /** Undo only categories that still hold exactly what this theme write stored. */
  async rollbackThemeWrites(entries) {
    for (const entry of [...entries].reverse()) {
      let read;
      try {
        read = this.appearance.settings.read(entry.target) ?? {};
      } catch {
        continue;
      }
      // If any newer edit landed after our write, do not roll anything back.
      if (Number.isInteger(entry.revision) && Number.isInteger(read.revision)
          && read.revision !== entry.revision) {
        continue;
      }
      if (Number.isInteger(entry.workspaceRevision)
          && Number.isInteger(read.workspaceRevision)
          && read.workspaceRevision !== entry.workspaceRevision) {
        continue;
      }
      const expectedRevision = Number.isInteger(read.revision)
        ? read.revision
        : (Number.isInteger(entry.revision) ? entry.revision : entry.expectedRevision);
      const expectedWorkspaceRevision = Number.isInteger(read.workspaceRevision)
        ? read.workspaceRevision : null;
      const set = {};
      const unset = [];
      const fallbacks = [];
      for (const key of Object.keys(entry.patch?.set ?? {})) {
        const writtenValue = entry.patch.set[key];
        if (!this.sameThemeValue(this.themeCurrentCategory(read, key), writtenValue)) {
          // A newer edit replaced this category; never overwrite it with our old value.
          continue;
        }
        const previous = entry.previous?.[key];
        if (previous?.present) set[key] = clone(previous.value);
        else {
          unset.push(`/${key}`);
          if (previous?.fallback !== undefined) fallbacks.push([key, previous.fallback, writtenValue]);
        }
      }
      if (!Object.keys(set).length && !unset.length) continue;
      try {
        await this.appearance.settings.apply({
          target: entry.target,
          expectedRevision,
          ...(expectedWorkspaceRevision !== null ? { expectedWorkspaceRevision } : {}),
          patch: { set, unset }
        });
      } catch {
        // Best effort; persisted state is reloaded below so the UI agrees with storage.
      }
      // A nested document merge can leave an absent category in place after an unset. When we
      // captured a legacy fallback, restore that value only if our written value is still there.
      for (const [key, fallback, writtenValue] of fallbacks) {
        let after;
        try { after = this.appearance.settings.read(entry.target) ?? {}; } catch { continue; }
        if (!this.sameThemeValue(this.themeCurrentCategory(after, key), writtenValue)) continue;
        const afterRevision = Number.isInteger(after.revision)
          ? after.revision : (expectedRevision ?? 0);
        const afterWorkspaceRevision = Number.isInteger(after.workspaceRevision)
          ? after.workspaceRevision : null;
        try {
          await this.appearance.settings.apply({
            target: entry.target,
            expectedRevision: afterRevision,
            ...(afterWorkspaceRevision !== null
              ? { expectedWorkspaceRevision: afterWorkspaceRevision } : {}),
            patch: { set: { [key]: clone(fallback) }, unset: [] }
          });
        } catch {
          // Best effort; persisted state is reloaded below.
        }
      }
    }
  }

  async synchronizeThemePanels() {
    if (this.destroyed) return;
    this.loadState();
    const child = this.ensureCanvasPanel();
    if (child) {
      child.loadState();
      child.preview();
    }
    this.preview();
    this.render();
  }

  async selectTheme(id) {
    if (this.themeChanging || !['fantasy', 'standard'].includes(id) || (!this.isGM && this.following)) return;
    this.themeChanging = true;
    this.error = "";
    this.failedRetry = null;
    this.render();
    const written = [];
    let keepWrites = false;
    try {
      await this.canvasPanel?.waitForIdle();
      await this.waitForIdle();
      if (this.destroyed) return;
      const interfaceBuiltin = this.builtins.find(entry =>
        entry.id === (id === 'standard' ? 'builtin:standard' : 'builtin:dark'));
      if (!interfaceBuiltin) {
        throw { code: "missing-definition", message: `theme interface preset ${id} is unavailable` };
      }
      const interfaceValues = clone(interfaceBuiltin.values);
      if (this.sceneOn && this.draft?.values?.live) {
        interfaceValues.live = clone(this.draft.values.live);
      } else {
        interfaceValues.live = null;
      }
      const child = this.ensureCanvasPanel();
      const groups = [];
      if (child) {
        const backgroundBuiltin = child.builtins.find(entry =>
          entry.id === (id === 'standard' ? 'builtin:canvas-dark' : 'journalinator:background-stylized'));
        if (!backgroundBuiltin) {
          throw { code: "missing-definition", message: `theme background preset ${id} is unavailable` };
        }
        const backgroundValues = clone(backgroundBuiltin.values);
        const frame = child.draft?.values?.frame;
        if (frame !== undefined) backgroundValues.frame = clone(frame);
        const backgroundSet = { [child.root]: clone(backgroundValues) };
        if (child.modePersonal) backgroundSet.backgroundMode = "personal";
        const interfaceSet = { interface: clone(interfaceValues) };
        if (this.sameThemeTarget(this.target, child.target)) {
          groups.push({
            target: this.target,
            patch: { set: { ...interfaceSet, ...backgroundSet }, unset: [] }
          });
        } else {
          groups.push({ target: this.target, patch: { set: interfaceSet, unset: [] } });
          groups.push({ target: child.target, patch: { set: backgroundSet, unset: [] } });
        }
      } else {
        groups.push({
          target: this.target,
          patch: { set: { interface: clone(interfaceValues) }, unset: [] }
        });
      }
      const prepared = [];
      for (const group of groups) {
        const preflight = await this.preflightThemeRequest(group);
        if (!preflight.ok) throw preflight.error;
        prepared.push(preflight.request);
      }
      for (const request of prepared) {
        const result = await this.appearance.settings.apply(request);
        if (!result?.ok) {
          throw result?.error ?? { code: "save-failed", message: "theme could not be saved" };
        }
        if (result.changed !== false) {
          written.push({
            target: request.target,
            patch: request.patch,
            previous: request.previous,
            expectedRevision: request.expectedRevision,
            revision: Number.isInteger(result.revision) ? result.revision : null,
            workspaceRevision: Number.isInteger(result.workspaceRev)
              ? result.workspaceRev
              : (Number.isInteger(result.workspaceRevision) ? result.workspaceRevision : null)
          });
        }
      }
      try {
        await setVisualTheme(id, this.doc);
      } catch (error) {
        if (readVisualStyle() === id) keepWrites = true;
        throw error;
      }
      await this.synchronizeThemePanels();
      this.error = "";
      this.failedRetry = null;
      this.preview();
    } catch (error) {
      if (!keepWrites && written.length && !this.destroyed) {
        await this.rollbackThemeWrites(written);
      }
      if (!this.destroyed) {
        try {
          await this.synchronizeThemePanels();
        } catch {
          // Reloading persisted panel state is best effort; show the failure regardless.
        }
        if (!this.destroyed) {
          this.error = this.themeErrorMessage(error);
          this.failedRetry = () => { void this.selectTheme(id); };
          this.render();
          this.preview();
        }
      }
    } finally {
      this.themeChanging = false;
      if (!this.destroyed) this.render();
    }
  }

  handleChange(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches('[data-ap-theme]')) {
      this.pendingAction = this.selectTheme(target.value);
      return;
    }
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
        if (id) this.pendingAction = this.renamePreset(id, target.value);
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
