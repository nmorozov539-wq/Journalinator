/**
 * Compact Canvas tab inside the Appearance menu.
 *
 * The component owns the Canvas list and its current editing session. Every
 * personal change is applied immediately through the canonical facade using
 * the background target's expected revision. Built-in backgrounds are sealed;
 * personal looks can be selected, expanded, renamed and removed. Frame is
 * intentionally read-only ("Coming soon") so existing saved frame data is
 * preserved and continues to render.
 */

const DEFAULT_BACKGROUND_DEFINITION = "journalinator:background-stylized";
const PICTURE_MODES = Object.freeze(["tile", "cover"]);

const CORNER_OWNERS = Object.freeze(["horizontal", "vertical"]);
const EDGE_SIDES = Object.freeze(["top", "right", "bottom", "left"]);
const EDGE_TYPES = Object.freeze(["empty", "solid", "image"]);
const EDGE_FITS = Object.freeze(["stretch", "repeat", "fit"]);
const CORNERS = Object.freeze(["tl", "tr", "bl", "br"]);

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

function hexFromColor(value, fallback = "#000000") {
  if (typeof value === "string") return normalizeHex(value) ?? fallback;
  if (!value || typeof value !== "object") return fallback;
  if (value.type === "literal") return normalizeHex(value.value) ?? fallback;
  return normalizeHex(value.fallback) ?? fallback;
}

function literal(hex) {
  return { type: "literal", value: hex };
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value, min, max, fallback) {
  return Math.min(max, Math.max(min, finite(value, fallback)));
}

function assetSettings(value) {
  const src = typeof value === "string" ? value : value?.src;
  return typeof src === "string" && src.trim() ? { src } : null;
}

function assetSource(value) {
  const src = typeof value === "string" ? value : value?.src;
  return typeof src === "string" && src.trim() ? src : null;
}

function cssUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const escaped = value.trim()
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "%27")
    .replace(/[\n\r\f]/g, "");
  return `url('${escaped}')`;
}

function backgroundValueOf(raw) {
  if (!raw || typeof raw !== "object") return {};
  if (raw.value && typeof raw.value === "object") {
    return raw.value.background && typeof raw.value.background === "object"
      ? raw.value.background
      : raw.value;
  }
  if (raw.background && typeof raw.background === "object") return raw.background;
  return raw;
}

/**
 * Normalizes a resolved background into a complete, writable BackgroundSettings
 * object. Expanded definition/asset fields are reduced back to stored fields;
 * the input is never mutated.
 */
export function backgroundSettingsFromResolved(raw) {
  const value = backgroundValueOf(raw);
  const texture = value.texture ?? {};
  const picture = value.picture ?? {};
  const frame = value.frame ?? {};
  const lighting = value.lighting ?? {};
  const vignette = lighting.vignette ?? {};

  const edges = {};
  for (const side of EDGE_SIDES) {
    const edge = frame.edges?.[side] ?? {};
    edges[side] = {
      type: EDGE_TYPES.includes(edge.type) ? edge.type : "empty",
      thickness: clamp(edge.thickness, 0, 256, 0),
      color: literal(hexFromColor(edge.color)),
      asset: assetSettings(edge.asset),
      fit: EDGE_FITS.includes(edge.fit) ? edge.fit : "stretch"
    };
  }
  const corners = {};
  for (const corner of CORNERS) corners[corner] = assetSettings(frame.corners?.[corner]);

  const live = value.live && typeof value.live === "object"
    && typeof value.live.role === "string"
    ? { source: value.live.source === "world" ? "world" : "viewer", role: value.live.role }
    : null;

  let start = clamp(vignette.start, 0, 1, 0.38);
  let end = clamp(vignette.end, 0, 1, 1);
  if (start >= end) {
    start = Math.max(0, end - 0.01);
    if (start >= end) end = Math.min(1, start + 0.01);
  }

  return {
    definitionId: typeof value.definitionId === "string" && value.definitionId
      ? value.definitionId
      : DEFAULT_BACKGROUND_DEFINITION,
    color: literal(hexFromColor(value.color)),
    live,
    texture: {
      enabled: Boolean(texture.enabled),
      definitionId: typeof texture.definitionId === "string" && texture.definitionId
        ? texture.definitionId
        : null,
      scale: clamp(texture.scale, 0.05, 20, 1),
      strength: clamp(texture.strength, 0, 1, 1)
    },
    picture: {
      enabled: Boolean(picture.enabled),
      asset: assetSettings(picture.asset),
      mode: PICTURE_MODES.includes(picture.mode) ? picture.mode : "cover",
      scale: clamp(picture.scale, 0.05, 20, 1),
      crop: {
        x: clamp(picture.crop?.x, 0, 1, 0.5),
        y: clamp(picture.crop?.y, 0, 1, 0.5)
      },
      tint: picture.tint ? literal(hexFromColor(picture.tint)) : null,
      brightness: clamp(picture.brightness, 0, 2, 1),
      textureOverlay: Boolean(picture.textureOverlay)
    },
    frame: {
      enabled: Boolean(frame.enabled),
      definitionId: typeof frame.definitionId === "string" && frame.definitionId
        ? frame.definitionId
        : null,
      edges,
      cornerOwner: CORNER_OWNERS.includes(frame.cornerOwner) ? frame.cornerOwner : "horizontal",
      corners
    },
    lighting: {
      enabled: Boolean(lighting.enabled),
      vignette: {
        color: literal(hexFromColor(vignette.color)),
        strength: clamp(vignette.strength, 0, 1, 0.55),
        start,
        end
      },
      highlight: Boolean(lighting.highlight)
    }
  };
}

/** Compact Canvas tab list and inline editor. */
export class CanvasAppearancePanel {
  constructor({
    appearance,
    user,
    t,
    escape = value => String(value),
    target = null,
    root = "background",
    modePersonal = false,
    pickImage = null,
    onPreview = null,
    onAfterSave = null,
    getSceneName = () => ""
  } = {}) {
    if (!appearance) throw new TypeError("CanvasAppearancePanel requires the appearance facade");
    if (!target) throw new TypeError("CanvasAppearancePanel requires a background target");
    this.appearance = appearance;
    this.user = user ?? {};
    this.t = typeof t === "function" ? t : key => key;
    this.escape = typeof escape === "function" ? escape : value => String(value);
    this.target = target;
    this.root = root === "personalBackground" ? "personalBackground" : "background";
    this.modePersonal = Boolean(modePersonal);
    this.pickImage = typeof pickImage === "function" ? pickImage : null;
    this.onPreview = typeof onPreview === "function" ? onPreview : null;
    this.onAfterSave = typeof onAfterSave === "function" ? onAfterSave : null;
    this.getSceneName = typeof getSceneName === "function" ? getSceneName : () => "";

    this.baseRevision = 0;
    this.baseValues = null;
    this.draft = null;
    this.lastResolved = null;
    this.dirty = false;
    this.saving = false;
    this.saveQueued = false;
    this.changeSeq = 0;
    this.idleWaiters = [];
    this.error = "";
    this.failedRetry = null;

    this.selectedPresetId = null;
    this.basePresetId = null;
    this.presetLabel = "";
    this.presetSequence = 1;
    this.expandedPresetId = null;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.renameDraft = "";
    this.deletePresetId = null;
    this.focusAfterRender = null;

    this.pictureBusy = false;
    this.textureDefinitions = [];
    this.backgroundDefinitions = [];
    this.builtins = [];

    this.mounted = false;
    this.destroyed = false;
    this.host = null;
    this.doc = null;
    this.editor = null;
    this.listeners = [];
  }

  // --- public surface -----------------------------------------------------------------------

  get remoteStale() {
    return false;
  }

  set remoteStale(_value) {}

  get sceneOn() {
    return Boolean(this.draft?.values?.live);
  }

  mount(host) {
    if (this.mounted || this.destroyed) return this;
    if (!host || typeof host !== "object") throw new TypeError("CanvasAppearancePanel.mount requires a host element");
    this.host = host;
    this.doc = host.ownerDocument;
    if (!this.doc) throw new TypeError("CanvasAppearancePanel host must belong to a document");
    this.mounted = true;
    this.loadState();
    this.buildShell();
    this.bindEvents();
    this.render();
    this.preview();
    return this;
  }

  isDirty() {
    return this.dirty;
  }

  hasOpenPopover() {
    return this.expandedPresetId !== null || this.presetMenuId !== null
      || this.renamePresetId !== null || this.deletePresetId !== null;
  }

  async save() {
    await this.waitForIdle();
  }

  cancel() {
    this.discard();
  }

  revert() {
    this.discard();
  }

  discard() {
    if (this.destroyed) return;
    this.saveQueued = false;
    this.dirty = false;
    this.changeSeq += 1;
    this.draft = { values: clone(this.baseValues) };
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.expandedPresetId = null;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.preview();
    this.render();
  }

  resetDefaults() {
    // Harmless compatibility no-op; the footer is gone and edits autosave.
  }

  newLook() {
    if (this.destroyed) return this;
    const values = this.effectiveBackgroundValues();
    const id = this.nextPersonalId();
    const sequence = this.presetSequence - 1;
    this.presetLabel = `${this.text("JN.Canvas.NewLook")} ${sequence}`;
    this.draft = { values };
    this.selectedPresetId = id;
    this.expandedPresetId = id;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.preview();
    this.markChanged({ structural: true });
    return this;
  }

  selectPreset(id, { expand = true } = {}) {
    if (this.destroyed) return;
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) {
      const frame = clone(this.draft.values.frame);
      this.draft = { values: clone(builtin.values) };
      // Frame has no editor in this menu: keep the currently stored frame so a
      // look selection never rewrites or clears existing saved frame data.
      this.draft.values.frame = frame;
      this.selectedPresetId = builtin.id;
      this.presetLabel = String(builtin.label ?? builtin.id);
      this.expandedPresetId = null;
      this.presetMenuId = null;
      this.renamePresetId = null;
      this.deletePresetId = null;
      this.markChanged();
      return;
    }
    const preset = this.personalPreset(id);
    if (!preset) return;
    const frame = clone(this.draft.values.frame);
    this.draft = { values: this.presetValues(preset) };
    this.draft.values.frame = frame;
    this.selectedPresetId = preset.id;
    this.presetLabel = preset.label ?? this.text("JN.Canvas.NewLook");
    if (expand) this.expandedPresetId = preset.id;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.markChanged();
  }

  toggleScene() {
    this.setScene(!this.sceneOn);
  }

  setScene(on) {
    if (this.destroyed) return;
    if (on) {
      this.draft.values.live = { source: this.liveSource(), role: "canvas" };
    } else {
      this.draft.values.live = null;
    }
    this.markChanged();
  }

  /** The shared board follows the authoritative world palette; personal/private follows the viewer. */
  liveSource() {
    return this.target.kind === "shared-background" ? "world" : "viewer";
  }

  preview() {
    if (this.destroyed || !this.onPreview) return;
    this.onPreview(this.backgroundOf(this.lastResolved));
  }

  /** Re-reads the target only when its revision changed and no write is pending. */
  refreshIfStale() {
    if (this.destroyed || this.saving || this.saveQueued || this.dirty) return;
    const read = this.appearance.settings.read(this.target) ?? {};
    const revision = Number.isInteger(read.revision) ? read.revision : 0;
    if (revision === this.baseRevision) return;
    this.loadState();
    this.render();
    this.preview();
  }

  retryFailed() {
    const retry = this.failedRetry;
    this.failedRetry = null;
    this.error = "";
    if (retry) retry();
    this.render();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const [element, type, listener] of this.listeners) {
      element.removeEventListener(type, listener);
    }
    this.listeners = [];
    this.expandedPresetId = null;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.resolveAllIdleWaiters();
    if (this.host) this.host.replaceChildren();
    this.host = null;
    this.editor = null;
    this.doc = null;
  }

  // --- state loading ------------------------------------------------------------------------

  loadState() {
    const read = this.appearance.settings.read(this.target) ?? {};
    this.baseRevision = Number.isInteger(read.revision) ? read.revision : 0;
    this.textureDefinitions = this.definitionsFor("texture");
    this.backgroundDefinitions = this.definitionsFor("background")
      .filter(definition => typeof definition?.id === "string"
        && definition.id.startsWith("journalinator:background-"));
    this.builtins = this.buildBuiltins();
    this.lastResolved = this.resolveWithBackground(null);
    this.baseValues = backgroundSettingsFromResolved(this.backgroundOf(this.lastResolved));
    this.draft = { values: clone(this.baseValues) };
    this.basePresetId = this.matchPresetId(this.baseValues);
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.expandedPresetId = null;
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.deletePresetId = null;
    this.dirty = false;
    this.saving = false;
    this.saveQueued = false;
    this.error = "";
    this.failedRetry = null;
    this.pictureBusy = false;
  }

  resolveWithBackground(values) {
    const set = {};
    if (values) set[this.root] = clone(values);
    if (this.modePersonal) set.backgroundMode = "personal";
    return this.appearance.resolve({ target: this.target, draft: { set } });
  }

  resolveDraft() {
    return this.resolveWithBackground(this.draft.values);
  }

  backgroundOf(resolved) {
    return backgroundValueOf(resolved);
  }

  buildBuiltins() {
    return this.backgroundDefinitions.map(definition => {
      const values = clone(definition.defaults ?? {});
      values.definitionId = definition.id;
      const resolved = this.resolveWithBackground(values);
      return {
        id: definition.id,
        label: this.definitionLabel(definition, definition.id),
        values: backgroundSettingsFromResolved(this.backgroundOf(resolved))
      };
    });
  }

  personalPresets() {
    let list = [];
    try {
      list = this.appearance.presets?.list?.() ?? [];
    } catch {
      list = [];
    }
    return list.filter(preset => preset && preset.values && preset.values.background
      && String(preset.id ?? "").startsWith("user-"));
  }

  personalPreset(id) {
    return this.personalPresets().find(entry => entry?.id === id) ?? null;
  }

  isSealedSelection() {
    return String(this.selectedPresetId ?? "").startsWith("journalinator:");
  }

  matchPresetId(values) {
    if (!values) return null;
    for (const builtin of this.builtins) {
      if (this.sameBackground(values, builtin.values)) return builtin.id;
    }
    for (const preset of this.personalPresets()) {
      if (this.sameBackground(values, this.presetValues(preset))) return preset.id;
    }
    return null;
  }

  presetValues(preset) {
    const resolved = this.resolveWithBackground(preset.values.background);
    return backgroundSettingsFromResolved(this.backgroundOf(resolved));
  }

  sameBackground(a, b) {
    return Boolean(a) && Boolean(b) && JSON.stringify(a) === JSON.stringify(b);
  }

  labelForPreset(id) {
    if (!id) return "";
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) return String(builtin.label ?? id);
    const preset = this.personalPreset(id);
    return preset?.label ?? "";
  }

  nextPersonalId() {
    const userId = String(this.user?.id ?? "").toLowerCase();
    const existing = new Set(this.personalPresets().map(preset => preset?.id));
    let sequence = this.presetSequence;
    while (existing.has(`user-${userId}:canvas-${sequence}`)) sequence += 1;
    this.presetSequence = sequence + 1;
    return `user-${userId}:canvas-${sequence}`;
  }

  sanitizeLabel(value) {
    const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    return text || this.text("JN.Canvas.NewLook");
  }

  definitionsFor(kind) {
    try {
      return this.appearance.definitions?.list?.({ kind }) ?? [];
    } catch {
      return [];
    }
  }

  definitionLabel(definition, fallback = "") {
    if (definition?.labelKey) return this.text(definition.labelKey);
    return String(definition?.label ?? fallback ?? definition?.id ?? "");
  }

  textureDefinition(id) {
    return this.textureDefinitions.find(definition => definition?.id === id) ?? null;
  }

  effectiveBackgroundValues() {
    const values = clone(this.draft.values);
    const resolved = this.backgroundOf(this.lastResolved);
    values.color = literal(hexFromColor(resolved?.color, hexFromColor(values.color)));
    values.live = null;
    return values;
  }

  // --- persistence --------------------------------------------------------------------------

  markChanged({ structural = true } = {}) {
    this.changeSeq += 1;
    this.dirty = true;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.preview();
    if (structural) this.render();
    else this.updateNumericReadouts();
    this.queueSave();
  }

  queueSave() {
    this.saveQueued = true;
    if (this.saving) return;
    this.saving = true;
    void this.runSave();
  }

  async runSave() {
    try {
      while (this.saveQueued && !this.destroyed) {
        this.saveQueued = false;
        await this.persistSnapshot();
      }
    } finally {
      this.saving = false;
      if (!this.destroyed) {
        this.dirty = false;
        this.render();
        this.preview();
        this.resolveIdleWaiters();
      }
    }
  }

  async persistSnapshot() {
    const seq = this.changeSeq;
    const values = clone(this.draft.values);
    const selected = this.selectedPresetId;
    const personal = String(selected ?? "").startsWith("user-");
    const label = this.sanitizeLabel(this.presetLabel || this.text("JN.Canvas.NewLook"));
    const read = this.appearance.settings.read(this.target) ?? {};
    const expectedRevision = this.baseRevision;
    const patch = {
      set: {
        [this.root]: clone(values),
        ...(this.modePersonal ? { backgroundMode: "personal" } : {})
      },
      unset: []
    };

    let result;
    try {
      result = await this.appearance.settings.apply({
        target: this.target,
        expectedRevision,
        patch
      });
    } catch (error) {
      this.failWrite(values, selected, label, error);
      return;
    }
    if (!result?.ok) {
      this.failWrite(values, selected, label, result?.error);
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
          values: { background: clone(values) },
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

  failWrite(values, selected, label, error) {
    const read = this.appearance.settings.read(this.target) ?? {};
    if (Number.isInteger(read.revision)) this.baseRevision = read.revision;
    this.saveQueued = false;
    this.dirty = false;
    this.changeSeq += 1;
    this.draft = { values: clone(this.baseValues) };
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.expandedPresetId = null;
    this.error = this.writeErrorText(error);
    this.failedRetry = () => this.retryWrite(values, selected, label);
    this.lastResolved = this.resolveDraft();
    this.preview();
    this.render();
  }

  retryWrite(values, selected, label) {
    if (this.destroyed) return;
    this.draft = { values: clone(values) };
    this.selectedPresetId = selected;
    this.presetLabel = label;
    this.expandedPresetId = String(selected ?? "").startsWith("user-") ? selected : null;
    this.error = "";
    this.failedRetry = null;
    this.changeSeq += 1;
    this.lastResolved = this.resolveDraft();
    this.preview();
    this.render();
    this.queueSave();
  }

  async retryPresetWrite(id, label, values) {
    if (this.destroyed) return;
    try {
      await this.appearance.presets.register({
        version: 1,
        id,
        label,
        values: { background: clone(values) },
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

  // --- preset management --------------------------------------------------------------------

  async renamePreset(id, label) {
    const preset = this.personalPreset(id);
    if (!preset) return;
    const clean = this.sanitizeLabel(label);
    const values = id === this.selectedPresetId
      ? clone(this.draft.values)
      : clone(preset.values.background);
    try {
      await this.appearance.presets.register({
        ...clone(preset),
        label: clean,
        values: { ...clone(preset.values), background: values },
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
    if (this.selectedPresetId === id) {
      this.selectedPresetId = this.matchPresetId(this.draft.values);
      this.basePresetId = this.selectedPresetId;
      this.presetLabel = this.labelForPreset(this.basePresetId);
      this.expandedPresetId = null;
    }
    if (this.expandedPresetId === id) this.expandedPresetId = null;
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
    this.host.classList.add("jn-ap-canvas-host");
    this.host.innerHTML = `<div class="jn-ap-canvas-editor"></div>`;
    this.editor = this.host.querySelector(".jn-ap-canvas-editor");
  }

  render() {
    if (!this.mounted || this.destroyed) return;
    if (!this.editor) return;
    const focus = this.captureFocus();
    const scrollTop = this.editor.scrollTop ?? 0;
    this.editor.innerHTML = this.editorMarkup();
    this.editor.scrollTop = scrollTop;
    this.restoreFocus(focus);
    this.restoreDeferredFocus();
  }

  editorMarkup() {
    const builtins = this.builtins.map(builtin => this.lookRowMarkup({
      id: builtin.id,
      label: builtin.label,
      values: builtin.values,
      sealed: true
    }));
    const personal = this.personalPresets().map(preset => this.lookRowMarkup({
      id: preset.id,
      label: preset.label ?? preset.id,
      values: this.presetValues(preset),
      sealed: false
    }));
    const error = this.error
      ? `<div class="jn-ap-canvas-error" role="status">
          <span>${this.esc(this.error)}</span>
          <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="retry">${this.esc(this.text("JN.Appearance.Retry"))}</button>
        </div>`
      : "";
    return `${error}<div class="jn-ap-canvas-list" role="group" aria-label="${this.esc(this.text("JN.Canvas.Presets"))}">
      ${builtins.join("")}${personal.join("")}
    </div>`;
  }

  lookRowMarkup({ id, label, values, sealed }) {
    const selected = this.selectedPresetId === id;
    const expanded = !sealed && this.expandedPresetId === id;
    const tile = this.previewTileMarkup(values);
    const lock = sealed
      ? `<span class="jn-ap-lock" role="img" aria-label="${this.esc(this.text("JN.Appearance.Sealed"))}"
          title="${this.esc(this.text("JN.Appearance.Sealed"))}"><i class="fa-solid fa-lock" aria-hidden="true"></i></span>`
      : "";
    const more = sealed ? "" : `<button type="button" class="jn-ap-look-more" data-ap-canvas-action="preset-menu"
        data-ap-canvas-preset-id="${this.esc(id)}" aria-expanded="${this.presetMenuId === id}"
        aria-label="${this.esc(this.text("JN.Appearance.PresetActions", { name: label }))}"
        title="${this.esc(this.text("JN.Appearance.PresetActions", { name: label }))}"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i></button>`;
    const actions = this.presetActionsMarkup(id, label);
    const controls = expanded ? this.expandedMarkup() : "";
    return `<div class="jn-ap-canvas-item${selected ? " is-selected" : ""}${expanded ? " is-expanded" : ""}"
      data-ap-canvas-look="${this.esc(id)}">
      <div class="jn-ap-canvas-look${selected ? " is-selected" : ""}${expanded ? " is-expanded" : ""}">
        <button type="button" class="jn-ap-canvas-look-main" data-ap-canvas-preset="${this.esc(id)}"
          aria-pressed="${selected}" aria-expanded="${expanded}"
          aria-label="${this.esc(label)}" title="${this.esc(label)}">
          ${tile}
          <span class="jn-ap-canvas-look-title">${this.esc(label)}${lock}</span>
          ${sealed ? "" : `<i class="fa-solid fa-chevron-${expanded ? "up" : "down"} jn-ap-canvas-chevron" aria-hidden="true"></i>`}
        </button>
        ${more}
      </div>
      ${actions}
      ${controls}
    </div>`;
  }

  previewTileMarkup(values) {
    const resolved = this.backgroundOf(this.resolveWithBackground(values));
    const color = hexFromColor(resolved?.color, hexFromColor(values?.color));
    const picture = values?.picture?.enabled ? assetSource(values.picture.asset) : null;
    const style = `background-color:${this.esc(color)}${picture
      ? `;background-image:${this.esc(cssUrl(picture))};background-size:cover;background-position:center`
      : ""}`;
    return `<span class="jn-ap-canvas-tile" aria-hidden="true" style="${style}"></span>`;
  }

  presetActionsMarkup(id, label) {
    if (this.deletePresetId === id) {
      return `<div class="jn-ap-inline-confirm" role="alert">
        <span>${this.esc(this.text("JN.Appearance.DeletePresetConfirm", { name: label }))}</span>
        <button type="button" class="jn-ap-inline-action is-danger" data-ap-canvas-action="preset-delete-confirm"
          data-ap-canvas-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="preset-delete-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.renamePresetId === id) {
      return `<div class="jn-ap-inline-rename">
        <input type="text" maxlength="120" data-ap-canvas-rename-input value="${this.esc(this.renameDraft)}"
          aria-label="${this.esc(this.text("JN.Appearance.Rename"))}">
        <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="preset-rename-save">${this.esc(this.text("JN.Appearance.SaveName"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="preset-rename-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.presetMenuId !== id) return "";
    return `<div class="jn-ap-row-actions">
      <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="preset-rename"
        data-ap-canvas-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Rename"))}</button>
      <button type="button" class="jn-ap-inline-action is-danger" data-ap-canvas-action="preset-delete"
        data-ap-canvas-preset-id="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
      <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="preset-menu-close">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
    </div>`;
  }

  expandedMarkup() {
    return `<div class="jn-ap-canvas-controls">
      ${this.pictureSectionMarkup()}
      ${this.textureSectionMarkup()}
      ${this.lightingSectionMarkup()}
      ${this.frameSectionMarkup()}
    </div>`;
  }

  sectionMarkup(key, titleKey, body) {
    return `<section class="jn-ap-canvas-section" data-ap-canvas-section="${this.esc(key)}">
      <div class="jn-ap-canvas-section-title">${this.esc(this.text(titleKey))}</div>
      <div class="jn-ap-canvas-section-body">${body}</div>
    </section>`;
  }

  pictureSectionMarkup() {
    const picture = this.draft.values.picture;
    const src = assetSource(picture.asset);
    const stateKey = this.pictureBusy ? "JN.Canvas.PictureLoading"
      : src ? "JN.Canvas.PictureLoaded" : "JN.Canvas.PictureNone";
    const thumbStyle = src ? ` style="background-image:${this.esc(cssUrl(src))}"` : "";
    return this.sectionMarkup("picture", "JN.Canvas.Picture", `
      <div class="jn-ap-canvas-picture-row">
        <span class="jn-ap-canvas-thumb${src ? "" : " is-empty"} jn-ap-canvas-picture-thumb"
          aria-hidden="true"${thumbStyle}></span>
        <span class="jn-ap-canvas-picture-state">${this.esc(this.text(stateKey))}</span>
      </div>
      <div class="jn-ap-canvas-button-row">
        <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="picture-pick">${this.esc(this.text("JN.Canvas.PicturePick"))}</button>
        <button type="button" class="jn-ap-inline-action" data-ap-canvas-action="picture-clear">${this.esc(this.text("JN.Canvas.PictureClear"))}</button>
      </div>
      <label class="jn-ap-field">
        <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.PictureMode"))}</span>
        <select data-ap-canvas-picture-mode>
          <option value="tile"${picture.mode === "tile" ? " selected" : ""}>${this.esc(this.text("JN.Canvas.PictureTiles"))}</option>
          <option value="cover"${picture.mode === "cover" ? " selected" : ""}>${this.esc(this.text("JN.Canvas.PictureCover"))}</option>
        </select>
      </label>`);
  }

  textureSectionMarkup() {
    const texture = this.draft.values.texture;
    const definition = this.textureDefinition(texture.definitionId);
    const missing = Boolean(texture.definitionId) && !definition;
    const thumbnail = definition?.defaults?.preview?.asset ?? definition?.defaults?.asset ?? null;
    const options = [`<option value=""${texture.enabled ? "" : " selected"}>${this.esc(this.text("JN.Canvas.TextureNone"))}</option>`];
    for (const entry of this.textureDefinitions) {
      const selected = texture.enabled && entry.id === texture.definitionId;
      const label = this.definitionLabel(entry, entry.id);
      options.push(`<option value="${this.esc(entry.id)}"${selected ? " selected" : ""}>${this.esc(label)}</option>`);
    }
    if (missing) {
      options.push(`<option value="${this.esc(texture.definitionId)}" selected>${this.esc(this.text("JN.Canvas.UnavailableDefinition", { id: texture.definitionId }))}</option>`);
    }
    return this.sectionMarkup("texture", "JN.Canvas.Texture", `
      <div class="jn-ap-canvas-thumb-row">
        <span class="jn-ap-canvas-thumb${thumbnail ? "" : " is-empty"} jn-ap-canvas-texture-thumb"
          aria-hidden="true" style="${thumbnail ? `background-image:${this.esc(cssUrl(assetSource(thumbnail)))}` : ""}"></span>
        <select data-ap-canvas-texture aria-label="${this.esc(this.text("JN.Canvas.Texture"))}">
          ${options.join("")}
        </select>
      </div>
      ${missing ? `<div class="jn-ap-canvas-warning-row">${this.esc(this.text("JN.Canvas.MissingTexture", { id: texture.definitionId }))}</div>` : ""}
      ${this.rangeMarkup("texture-scale", "JN.Canvas.Scale", texture.scale, 0.05, 20, 0.05)}
      ${this.rangeMarkup("texture-strength", "JN.Canvas.Strength", texture.strength, 0, 1, 0.01)}`);
  }

  lightingSectionMarkup() {
    const lighting = this.draft.values.lighting;
    const vignette = lighting.vignette;
    return this.sectionMarkup("lighting", "JN.Canvas.Lighting", `
      <label class="jn-ap-field jn-ap-check">
        <input type="checkbox" data-ap-canvas-lighting-enabled${lighting.enabled ? " checked" : ""}>
        <span>${this.esc(this.text("JN.Canvas.LightingEnable"))}</span>
      </label>
      <label class="jn-ap-color-field">
        <span>${this.esc(this.text("JN.Canvas.VignetteColor"))}</span>
        <input type="color" data-ap-canvas-light-color value="${this.esc(hexFromColor(vignette.color))}"
          aria-label="${this.esc(this.text("JN.Canvas.VignetteColor"))}">
      </label>
      ${this.rangeMarkup("light-strength", "JN.Canvas.Strength", vignette.strength, 0, 1, 0.01)}
      ${this.rangeMarkup("light-start", "JN.Canvas.InnerRadius", vignette.start, 0, 1, 0.01)}
      ${this.rangeMarkup("light-end", "JN.Canvas.OuterRadius", vignette.end, 0, 1, 0.01)}`);
  }

  frameSectionMarkup() {
    return `<section class="jn-ap-canvas-section jn-ap-canvas-frame-soon" data-ap-canvas-section="frame"
      aria-disabled="true">
      <div class="jn-ap-canvas-section-title">${this.esc(this.text("JN.Canvas.Frame"))}
        <span class="jn-ap-canvas-coming">${this.esc(this.text("JN.Canvas.FrameComingSoon"))}</span>
      </div>
    </section>`;
  }

  rangeMarkup(name, labelKey, value, min, max, step) {
    return `<div class="jn-ap-canvas-slider-row">
      <label>${this.esc(this.text(labelKey))}
        <input type="range" min="${min}" max="${max}" step="${step}" value="${this.esc(value)}" data-ap-canvas-${name}>
        <input type="number" min="${min}" max="${max}" step="${step}" value="${this.esc(value)}" data-ap-canvas-${name}-number>
      </label>
    </div>`;
  }

  updateNumericReadouts() {
    for (const range of this.editor?.querySelectorAll('.jn-ap-canvas-slider-row input[type="range"]') ?? []) {
      const number = range.closest(".jn-ap-canvas-slider-row")?.querySelector('input[type="number"]');
      if (number && this.doc?.activeElement !== number) number.value = range.value;
    }
  }

  captureFocus() {
    const active = this.doc?.activeElement;
    if (!active || !this.host?.contains(active)) return null;
    return {
      tag: String(active.tagName ?? "").toLowerCase(),
      data: { ...active.dataset },
      scrollTop: this.editor?.scrollTop ?? 0
    };
  }

  restoreFocus(snapshot) {
    if (!snapshot) return;
    const candidates = this.editor?.querySelectorAll("button, input, select, textarea") ?? [];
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
    this.editor?.querySelector(selector)?.focus?.({ preventScroll: true });
  }

  // --- notices ------------------------------------------------------------------------------

  sceneStatusText() {
    if (!this.sceneOn) return "";
    let status = null;
    try {
      status = this.appearance.palettes?.status?.() ?? null;
    } catch {
      status = null;
    }
    const state = this.liveSource() === "world" ? status?.world : status?.viewer;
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
    const text = this.sceneStatusText();
    return text === this.text("JN.Appearance.SceneReady", { scene: this.getSceneName() ?? "" }) ? "" : text;
  }

  noticeLines() {
    const lines = [];
    if (this.error) lines.push(this.error);
    const scene = this.sceneProblemText();
    if (scene) lines.push(scene);
    const texture = this.draft?.values?.texture;
    if (texture?.definitionId && !this.textureDefinition(texture.definitionId)) {
      lines.push(this.text("JN.Canvas.MissingTexture", { id: texture.definitionId }));
    }
    for (const diagnostic of this.lastResolved?.diagnostics ?? []) {
      if (!diagnostic) continue;
      if (diagnostic.code === "live-fallback") continue;
      if (diagnostic.message) {
        lines.push(`${diagnostic.message}${diagnostic.code ? ` (${diagnostic.code})` : ""}`);
      }
    }
    return lines;
  }

  /** Compatibility helper for the parent Escape handling. */
  handleEscape() {
    if (this.presetMenuId || this.renamePresetId || this.deletePresetId) {
      this.presetMenuId = null;
      this.renamePresetId = null;
      this.deletePresetId = null;
      this.render();
      return true;
    }
    if (this.expandedPresetId) {
      this.expandedPresetId = null;
      this.render();
      return true;
    }
    return false;
  }

  // --- events -------------------------------------------------------------------------------

  bindEvents() {
    const add = (type, listener) => {
      this.host.addEventListener(type, listener);
      this.listeners.push([this.host, type, listener]);
    };
    add("click", event => this.handleClick(event));
    add("dblclick", event => this.handleDoubleClick(event));
    add("change", event => this.handleChange(event));
    add("input", event => this.handleInput(event));
    add("keydown", event => this.handleKeyDown(event));
  }

  handleClick(event) {
    const element = event.target?.closest?.(
      "[data-ap-canvas-action],[data-ap-canvas-preset]"
    );
    if (!element || !this.host.contains(element)) return;

    if (element.hasAttribute("data-ap-canvas-preset")) {
      this.selectPreset(element.getAttribute("data-ap-canvas-preset"));
      return;
    }

    switch (element.getAttribute("data-ap-canvas-action")) {
      case "retry": this.retryFailed(); break;
      case "picture-pick": void this.pickPicture(); break;
      case "picture-clear": this.clearPicture(); break;
      case "preset-menu": {
        const id = element.getAttribute("data-ap-canvas-preset-id");
        this.presetMenuId = this.presetMenuId === id ? null : id;
        this.renamePresetId = null;
        this.deletePresetId = null;
        this.render();
        break;
      }
      case "preset-menu-close": this.presetMenuId = null; this.render(); break;
      case "preset-rename": {
        const id = element.getAttribute("data-ap-canvas-preset-id");
        const preset = this.personalPreset(id);
        if (!preset) break;
        this.renamePresetId = id;
        this.renameDraft = preset.label ?? id;
        this.presetMenuId = null;
        this.deletePresetId = null;
        this.focusAfterRender = "[data-ap-canvas-rename-input]";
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
        this.deletePresetId = element.getAttribute("data-ap-canvas-preset-id");
        this.presetMenuId = null;
        this.renamePresetId = null;
        this.render();
        break;
      }
      case "preset-delete-confirm": {
        const id = element.getAttribute("data-ap-canvas-preset-id");
        if (id) void this.deletePreset(id);
        break;
      }
      case "preset-delete-cancel": this.deletePresetId = null; this.render(); break;
      default: break;
    }
  }

  handleDoubleClick(event) {
    const row = event.target?.closest?.("[data-ap-canvas-look]");
    if (!row || !this.host.contains(row)) return;
    const id = row.getAttribute("data-ap-canvas-look");
    if (!String(id ?? "").startsWith("user-")) return;
    const preset = this.personalPreset(id);
    if (!preset) return;
    event.preventDefault?.();
    this.renamePresetId = id;
    this.renameDraft = preset.label ?? id;
    this.presetMenuId = null;
    this.deletePresetId = null;
    this.focusAfterRender = "[data-ap-canvas-rename-input]";
    this.render();
  }

  handleChange(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches("[data-ap-canvas-rename-input]") && this.renamePresetId) {
      const id = this.renamePresetId;
      void this.renamePreset(id, target.value);
      return;
    }
    if (target.matches("[data-ap-canvas-texture]")) {
      const value = target.value;
      if (!value) {
        this.draft.values.texture.enabled = false;
      } else {
        this.draft.values.texture.enabled = true;
        this.draft.values.texture.definitionId = value;
      }
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-picture-mode]")) {
      this.draft.values.picture.mode = target.value === "tile" ? "tile" : "cover";
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-lighting-enabled]")) {
      this.draft.values.lighting.enabled = target.checked;
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-texture-scale-number]")) {
      this.draft.values.texture.scale = clamp(target.value, 0.05, 20, 1);
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-texture-strength-number]")) {
      this.draft.values.texture.strength = clamp(target.value, 0, 1, 1);
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-light-strength-number]")) {
      this.draft.values.lighting.vignette.strength = clamp(target.value, 0, 1, 0.55);
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-light-start-number]")) {
      this.setVignetteStart(target.value);
      this.markChanged();
      return;
    }
    if (target.matches("[data-ap-canvas-light-end-number]")) {
      this.setVignetteEnd(target.value);
      this.markChanged();
    }
  }

  handleInput(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches("[data-ap-canvas-rename-input]")) {
      this.renameDraft = target.value;
      return;
    }
    if (target.matches("[data-ap-canvas-light-color]")) {
      const hex = normalizeHex(target.value);
      if (!hex) return;
      this.draft.values.lighting.vignette.color = literal(hex);
      this.markChanged({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-texture-scale]")) {
      this.draft.values.texture.scale = clamp(target.value, 0.05, 20, 1);
      this.markChanged({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-texture-strength]")) {
      this.draft.values.texture.strength = clamp(target.value, 0, 1, 1);
      this.markChanged({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-strength]")) {
      this.draft.values.lighting.vignette.strength = clamp(target.value, 0, 1, 0.55);
      this.markChanged({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-start]")) {
      this.setVignetteStart(target.value);
      this.markChanged({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-end]")) {
      this.setVignetteEnd(target.value);
      this.markChanged({ structural: false });
    }
  }

  handleKeyDown(event) {
    const target = event.target;
    if (target?.matches?.("[data-ap-canvas-rename-input]")) {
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
    }
  }

  setVignetteStart(value) {
    const vignette = this.draft.values.lighting.vignette;
    vignette.start = clamp(value, 0, 1, vignette.start);
    if (vignette.start >= vignette.end) {
      vignette.start = Math.max(0, vignette.end - 0.01);
    }
  }

  setVignetteEnd(value) {
    const vignette = this.draft.values.lighting.vignette;
    vignette.end = clamp(value, 0, 1, vignette.end);
    if (vignette.end <= vignette.start) {
      vignette.end = Math.min(1, vignette.start + 0.01);
    }
  }

  async pickPicture() {
    if (!this.pickImage || this.pictureBusy) return;
    this.pictureBusy = true;
    this.render();
    let src = null;
    try {
      src = await this.pickImage();
    } catch {
      src = null;
    } finally {
      this.pictureBusy = false;
    }
    if (this.destroyed) return;
    if (typeof src === "string" && src.trim()) {
      this.draft.values.picture.enabled = true;
      this.draft.values.picture.asset = { src: src.trim() };
      this.markChanged();
    } else {
      this.render();
    }
  }

  clearPicture() {
    const picture = this.draft.values.picture;
    picture.asset = null;
    picture.enabled = false;
    this.markChanged();
  }
}

export default CanvasAppearancePanel;
