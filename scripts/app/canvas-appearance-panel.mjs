/**
 * Canvas appearance editor (Appearance panel, Canvas tab).
 *
 * The component owns the Canvas tab DOM and draft state only. It never imports
 * Foundry or DOM globals: the facade, translator and image picker are injected.
 * The live board is the preview, so every edit resolves a background draft and
 * calls `onPreview`; settings are written only on Save.
 */

const DEFAULT_BACKGROUND_DEFINITION = "journalinator:background-stylized";
const EDGE_SIDES = Object.freeze(["top", "right", "bottom", "left"]);
const CORNERS = Object.freeze(["tl", "tr", "bl", "br"]);
const EDGE_TYPES = Object.freeze(["empty", "solid", "image"]);
const EDGE_FITS = Object.freeze(["stretch", "repeat", "fit"]);
const PICTURE_MODES = Object.freeze(["tile", "cover"]);
const CORNER_OWNERS = Object.freeze(["horizontal", "vertical"]);

const SIDE_LABEL_KEYS = Object.freeze({
  top: "JN.Canvas.SideTop",
  right: "JN.Canvas.SideRight",
  bottom: "JN.Canvas.SideBottom",
  left: "JN.Canvas.SideLeft"
});

const CORNER_LABEL_KEYS = Object.freeze({
  tl: "JN.Canvas.CornerTopLeft",
  tr: "JN.Canvas.CornerTopRight",
  bl: "JN.Canvas.CornerBottomLeft",
  br: "JN.Canvas.CornerBottomRight"
});

const EDGE_TYPE_KEYS = Object.freeze({
  empty: "JN.Canvas.EdgeEmpty",
  solid: "JN.Canvas.EdgeSolid",
  image: "JN.Canvas.EdgeImage"
});

const EDGE_FIT_KEYS = Object.freeze({
  stretch: "JN.Canvas.FitStretch",
  repeat: "JN.Canvas.FitRepeat",
  fit: "JN.Canvas.FitContain"
});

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

/**
 * Canvas tab editor. `mount` is called once with the host element inside the
 * parent `.jn-ap-body`; later renders reuse the same DOM and listeners.
 */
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
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.lastResolved = null;
    this.selectedPresetId = null;
    this.basePresetId = null;
    this.presetLabel = "";
    this.presetSequence = 1;
    this.selectedSide = "top";
    this.popoverTarget = null;
    this.pictureState = "empty";
    this.pictureBusy = false;
    this.resetToDefaults = false;
    this.textureDefinitions = [];
    this.frameDefinitions = [];
    this.backgroundDefinitions = [];
    this.builtins = [];
    this.savedBusy = false;

    this.mounted = false;
    this.destroyed = false;
    this.host = null;
    this.doc = null;
    this.editor = null;
    this.rail = null;
    this.listeners = [];
  }

  // --- public surface -----------------------------------------------------------------------

  get remoteStale() {
    return Boolean(this._remoteStale);
  }

  set remoteStale(value) {
    this._remoteStale = Boolean(value);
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
    return this.popoverTarget !== null;
  }

  async save() {
    if (this.destroyed || this.savedBusy) return;
    this.savedBusy = true;
    try {
      const read = this.appearance.settings.read(this.target) ?? {};
      const revision = Number.isInteger(read.revision) ? read.revision : 0;
      if (revision !== this.baseRevision) {
        this.remoteStale = true;
        this.error = this.text("JN.Appearance.RemoteUpdated");
        this.render();
        return;
      }
      const patch = this.resetToDefaults
        ? {
            set: this.modePersonal ? { backgroundMode: "personal" } : {},
            unset: [`/${this.root}`]
          }
        : {
            set: {
              [this.root]: clone(this.draft.values),
              ...(this.modePersonal ? { backgroundMode: "personal" } : {})
            },
            unset: []
          };
      const result = await this.appearance.settings.apply({
        target: this.target,
        expectedRevision: this.baseRevision,
        patch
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
          label: this.sanitizeLabel(this.presetLabel || this.text("JN.Canvas.NewLook")),
          values: { background: clone(this.draft.values) },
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
    this.discard();
  }

  revert() {
    if (this.destroyed) return;
    this.discard();
  }

  discard() {
    if (this.destroyed) return;
    this.draft = { values: clone(this.baseValues) };
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
    this.selectedSide = "top";
    this.popoverTarget = null;
    this.resetToDefaults = false;
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.lastResolved = this.resolveWithBackground(this.baseValues);
    this.updatePictureState();
    this.preview();
    this.render();
  }

  resetDefaults() {
    if (this.destroyed) return;
    const set = this.modePersonal ? { backgroundMode: "personal" } : {};
    const resolved = this.appearance.resolve({
      target: this.target,
      draft: { set, unset: [`/${this.root}`] }
    });
    this.draft = { values: backgroundSettingsFromResolved(this.backgroundOf(resolved)) };
    this.selectedPresetId = null;
    this.presetLabel = "";
    this.selectedSide = "top";
    this.popoverTarget = null;
    this.resetToDefaults = true;
    this.dirty = true;
    this.remoteStale = false;
    this.error = "";
    this.lastResolved = resolved;
    this.updatePictureState();
    this.preview();
    this.render();
  }

  /** Re-reads the target only when its revision changed, preserving a dirty draft. */
  refreshIfStale() {
    if (this.destroyed) return;
    const read = this.appearance.settings.read(this.target) ?? {};
    const revision = Number.isInteger(read.revision) ? read.revision : 0;
    if (revision === this.baseRevision) {
      if (!this.dirty) this.remoteStale = false;
      return;
    }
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

  loadLatest() {
    if (this.destroyed) return;
    this.loadState();
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.render();
    this.preview();
  }

  preview() {
    if (this.destroyed || !this.onPreview) return;
    this.onPreview(this.backgroundOf(this.lastResolved));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const [element, type, listener] of this.listeners) {
      element.removeEventListener(type, listener);
    }
    this.listeners = [];
    this.popoverTarget = null;
    if (this.host) this.host.replaceChildren();
    this.host = null;
    this.editor = null;
    this.rail = null;
    this.doc = null;
  }

  // --- state loading ------------------------------------------------------------------------

  loadState() {
    const read = this.appearance.settings.read(this.target) ?? {};
    this.baseRevision = Number.isInteger(read.revision) ? read.revision : 0;
    this.textureDefinitions = this.definitionsFor("texture");
    this.frameDefinitions = this.definitionsFor("frame");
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
    this.selectedSide = "top";
    this.popoverTarget = null;
    this.resetToDefaults = false;
    this.dirty = false;
    this.remoteStale = false;
    this.error = "";
    this.updatePictureState();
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

  updatePictureState() {
    if (this.pictureBusy) {
      this.pictureState = "loading";
      return;
    }
    this.pictureState = this.draft?.values?.picture?.asset ? "loaded" : "empty";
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
      && !String(preset.id ?? "").startsWith("builtin:")
      && !String(preset.id ?? "").startsWith("journalinator:"));
  }

  isSealedSelection() {
    const id = String(this.selectedPresetId ?? "");
    return id.startsWith("builtin:") || id.startsWith("journalinator:");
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
    const preset = this.personalPresets().find(entry => entry?.id === id);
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

  frameDefinition(id) {
    return this.frameDefinitions.find(definition => definition?.id === id) ?? null;
  }

  // --- draft mutations ----------------------------------------------------------------------

  applyDraftChange({ structural = true } = {}) {
    this.dirty = true;
    this.resetToDefaults = false;
    this.error = "";
    this.lastResolved = this.resolveDraft();
    this.updatePictureState();
    this.preview();
    if (structural) this.render();
  }

  newLook() {
    if (this.destroyed) return;
    const id = this.nextPersonalId();
    this.presetLabel = `${this.text("JN.Canvas.NewLook")} ${this.presetSequence - 1}`;
    this.draft = { values: clone(this.draft.values) };
    this.selectedPresetId = id;
    this.popoverTarget = null;
    this.resetToDefaults = false;
    this.dirty = true;
    this.error = "";
    this.lastResolved = this.resolveDraft();
    this.updatePictureState();
    this.preview();
    this.render();
  }

  selectPreset(id) {
    if (this.destroyed) return;
    if (id === this.selectedPresetId && !this.dirty) return;
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) {
      this.draft = { values: clone(builtin.values) };
      this.selectedPresetId = builtin.id;
      this.presetLabel = String(builtin.label ?? builtin.id);
      this.popoverTarget = null;
      this.applyDraftChange();
      return;
    }
    const preset = this.personalPresets().find(entry => entry?.id === id);
    if (!preset) return;
    this.draft = { values: this.presetValues(preset) };
    this.selectedPresetId = preset.id;
    this.presetLabel = preset.label ?? this.text("JN.Canvas.NewLook");
    this.popoverTarget = null;
    this.applyDraftChange();
  }

  applyFrameDefinition(id) {
    const frame = this.draft.values.frame;
    frame.definitionId = id || null;
    if (!id) return;
    const defaults = clone(this.frameDefinition(id)?.defaults ?? {});
    if (defaults.edges) {
      for (const side of EDGE_SIDES) {
        if (defaults.edges[side]) frame.edges[side] = { ...frame.edges[side], ...clone(defaults.edges[side]) };
      }
    }
    if (defaults.corners) frame.corners = { ...frame.corners, ...clone(defaults.corners) };
    if (CORNER_OWNERS.includes(defaults.cornerOwner)) frame.cornerOwner = defaults.cornerOwner;
  }

  setScene(on) {
    if (on) {
      this.draft.values.live = { source: this.liveSource(), role: "canvas" };
    } else {
      this.draft.values.live = null;
    }
    this.popoverTarget = null;
    this.applyDraftChange();
  }

  setColorTarget(target, hex) {
    const color = normalizeHex(hex);
    if (!color || !this.popoverTarget) return;
    if (target === "base") this.draft.values.color = literal(color);
    else if (target === "light") this.draft.values.lighting.vignette.color = literal(color);
    else if (target === "edge") this.draft.values.frame.edges[this.selectedSide].color = literal(color);
    else return;
    this.applyDraftChange({ structural: false });
    this.syncColorControls(target, color);
  }

  /** Keeps the open colour popover and its well in sync without replacing the focused input. */
  syncColorControls(target, color) {
    const well = this.host?.querySelector(`[data-ap-canvas-color="${target}"] .jn-ap-swatch`);
    if (well) well.style.setProperty("--jn-ap-well-color", color);
    if (target === "base") {
      const railBase = this.host?.querySelector('[data-ap-canvas-rail="base"]');
      if (railBase) {
        railBase.style.setProperty("--jn-ap-preset-color", color);
        railBase.style.backgroundColor = color;
      }
    }
    const popover = this.host?.querySelector(".jn-ap-canvas-color-popover");
    if (!popover || !this.popoverTarget) return;
    const native = popover.querySelector("[data-ap-canvas-color-native]");
    const field = popover.querySelector("[data-ap-canvas-color-hex]");
    if (native && this.doc?.activeElement !== native) native.value = color;
    if (field && this.doc?.activeElement !== field) field.value = color;
    for (const swatch of popover.querySelectorAll("[data-ap-canvas-color-swatch]")) {
      const definition = this.definitionsFor("swatch")
        .find(entry => entry.id === swatch.getAttribute("data-ap-canvas-color-swatch"));
      swatch.classList.toggle("on", normalizeHex(definition?.defaults?.color) === color);
    }
  }

  async pickPicture() {
    if (!this.pickImage || this.pictureBusy) return;
    this.pictureBusy = true;
    this.pictureState = "loading";
    this.render();
    try {
      const src = await this.pickImage();
      if (this.destroyed) return;
      if (typeof src === "string" && src.trim()) {
        this.draft.values.picture.enabled = true;
        this.draft.values.picture.asset = { src: src.trim() };
      }
    } catch {
      // A cancelled picker leaves the current picture untouched.
    } finally {
      this.pictureBusy = false;
      if (!this.destroyed) {
        this.updatePictureState();
        this.applyDraftChange();
      }
    }
  }

  async pickEdgeImage() {
    if (!this.pickImage) return;
    let src = null;
    try {
      src = await this.pickImage();
    } catch {
      src = null;
    }
    if (this.destroyed || typeof src !== "string" || !src.trim()) return;
    const edge = this.draft.values.frame.edges[this.selectedSide];
    edge.type = "image";
    edge.asset = { src: src.trim() };
    this.applyDraftChange();
  }

  async pickCorner(corner) {
    if (!this.pickImage) return;
    let src = null;
    try {
      src = await this.pickImage();
    } catch {
      src = null;
    }
    if (this.destroyed || typeof src !== "string" || !src.trim()) return;
    this.draft.values.frame.corners[corner] = { src: src.trim() };
    this.applyDraftChange();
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
    this.host.innerHTML = `
      <div class="jn-ap-editor jn-ap-canvas-editor"></div>
      <div class="jn-ap-rail jn-ap-canvas-rail"></div>
      <div class="jn-ap-color-popover jn-ap-canvas-color-popover" hidden></div>`;
    this.editor = this.host.querySelector(".jn-ap-canvas-editor");
    this.rail = this.host.querySelector(".jn-ap-canvas-rail");
  }

  render() {
    if (!this.mounted || this.destroyed) return;
    if (!this.editor || !this.rail) return;
    this.editor.innerHTML = this.editorMarkup();
    this.rail.innerHTML = this.railMarkup();
    this.renderPopover();
    this.placePopover();
  }

  editorMarkup() {
    const sealed = this.isSealedSelection();
    const hint = sealed
      ? `<p class="jn-ap-customize-hint">${this.esc(this.text("JN.Canvas.NewToCustomize"))}</p>`
      : "";
    return `
      ${this.warningMarkup()}
      ${hint}
      <fieldset class="jn-ap-canvas-fieldset"${sealed ? " disabled" : ""}>
        ${this.sceneMarkup()}
        ${this.groupMarkup("base", "JN.Canvas.BaseColor", this.baseMarkup())}
        ${this.groupMarkup("texture", "JN.Canvas.Texture", this.textureMarkup())}
        ${this.groupMarkup("picture", "JN.Canvas.Picture", this.pictureMarkup())}
        ${this.groupMarkup("lighting", "JN.Canvas.Lighting", this.lightingMarkup())}
        ${this.groupMarkup("frame", "JN.Canvas.Frame", this.frameMarkup())}
      </fieldset>`;
  }

  warningMarkup() {
    const lines = [];
    if (this.error) lines.push(this.error);
    for (const diagnostic of this.lastResolved?.diagnostics ?? []) {
      if (!diagnostic || diagnostic.code === "live-fallback") continue;
      if (diagnostic.message) {
        lines.push(`${diagnostic.message}${diagnostic.code ? ` (${diagnostic.code})` : ""}`);
      }
    }
    if (!lines.length) return `<div class="jn-ap-canvas-warning" role="status" hidden></div>`;
    return `<div class="jn-ap-canvas-warning" role="status">${lines
      .map(line => `<div class="jn-ap-canvas-warning-line">${this.esc(line)}</div>`)
      .join("")}</div>`;
  }

  groupMarkup(key, titleKey, body) {
    return `<section class="jn-ap-canvas-group" data-ap-canvas-group="${this.esc(key)}">
      <div class="jn-ap-group-title">${this.esc(this.text(titleKey))}</div>
      <div class="jn-ap-canvas-group-body">${body}</div>
    </section>`;
  }

  sceneMarkup() {
    const status = this.sceneStatusText();
    return `<div class="jn-ap-scene-row jn-ap-canvas-scene">
      <label class="jn-ap-field jn-ap-check">
        <input type="checkbox" data-ap-canvas-scene${this.draft.values.live ? " checked" : ""}>
        <span>${this.esc(this.text("JN.Canvas.SceneToggle"))}</span>
      </label>
      <span class="jn-ap-status"${status ? "" : " hidden"}>${this.esc(status)}</span>
    </div>`;
  }

  /** The shared board follows the authoritative world palette; personal/private follows the viewer. */
  liveSource() {
    return this.target.kind === "shared-background" ? "world" : "viewer";
  }

  sceneStatusText() {
    if (!this.draft.values.live) return "";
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

  wellMarkup(target, labelKey) {
    const hex = this.targetColorHex(target);
    return `<button type="button" class="jn-ap-well jn-ap-canvas-color-well" data-ap-canvas-color="${this.esc(target)}"
      aria-label="${this.esc(this.text(labelKey))}">
      <span class="jn-ap-swatch" style="--jn-ap-well-color:${this.esc(hex)}"></span>
      <span class="jn-ap-well-label">${this.esc(this.text(labelKey))}</span>
    </button>`;
  }

  targetColorHex(target) {
    if (target === "base") return hexFromColor(this.draft.values.color);
    if (target === "light") return hexFromColor(this.draft.values.lighting.vignette.color);
    if (target === "edge") return hexFromColor(this.draft.values.frame.edges[this.selectedSide].color);
    return "#000000";
  }

  baseMarkup() {
    return `<div class="jn-ap-canvas-well-row">${this.wellMarkup("base", "JN.Canvas.BaseColor")}</div>`;
  }

  textureMarkup() {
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
    const warning = missing
      ? `<div class="jn-ap-canvas-warning-row">${this.esc(this.text("JN.Canvas.MissingTexture", { id: texture.definitionId }))}</div>`
      : "";
    return `
      <div class="jn-ap-canvas-thumb-row">
        <span class="jn-ap-canvas-thumb${thumbnail ? "" : " is-empty"}" data-ap-canvas-texture-thumb
          style="${thumbnail ? `background-image:${this.esc(cssUrl(assetSource(thumbnail)))}` : ""}"></span>
        <select data-ap-canvas-texture aria-label="${this.esc(this.text("JN.Canvas.Texture"))}">
          ${options.join("")}
        </select>
      </div>
      ${warning}
      <div class="jn-ap-canvas-slider-row">
        <label>${this.esc(this.text("JN.Canvas.Scale"))}
          <input type="range" min="0.05" max="20" step="0.05" value="${this.esc(texture.scale)}" data-ap-canvas-texture-scale>
          <span>${this.esc(texture.scale)}</span>
        </label>
      </div>
      <div class="jn-ap-canvas-slider-row">
        <label>${this.esc(this.text("JN.Canvas.Strength"))}
          <input type="range" min="0" max="1" step="0.01" value="${this.esc(texture.strength)}" data-ap-canvas-texture-strength>
          <span>${this.esc(texture.strength)}</span>
        </label>
      </div>`;
  }

  pictureMarkup() {
    const picture = this.draft.values.picture;
    const src = assetSource(picture.asset);
    const stateKey = this.pictureState === "loading" ? "JN.Canvas.PictureLoading"
      : this.pictureState === "loaded" ? "JN.Canvas.PictureLoaded" : "JN.Canvas.PictureNone";
    const thumbStyle = src ? ` style="background-image:${this.esc(cssUrl(src))}"` : "";
    return `
      <div class="jn-ap-canvas-toggle-row">
        <label class="jn-ap-field jn-ap-check">
          <input type="checkbox" data-ap-canvas-picture-enabled${picture.enabled ? " checked" : ""}>
          <span>${this.esc(this.text("JN.Canvas.PictureEnable"))}</span>
        </label>
      </div>
      <div class="jn-ap-canvas-picture-row">
        <button type="button" class="jn-ap-canvas-picture${src ? "" : " is-empty"}" data-ap-canvas-picture
          aria-label="${this.esc(this.text("JN.Canvas.PicturePick"))}"${thumbStyle}>
          <span class="jn-ap-canvas-picture-state">${this.esc(this.text(stateKey))}</span>
        </button>
        <button type="button" class="jn-ap-canvas-icon-button" data-ap-canvas-picture-remove
          aria-label="${this.esc(this.text("JN.Canvas.PictureRemove"))}" title="${this.esc(this.text("JN.Canvas.PictureRemove"))}">×</button>
      </div>
      <label class="jn-ap-field">
        <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.PictureMode"))}</span>
        <select data-ap-canvas-picture-mode>
          <option value="tile"${picture.mode === "tile" ? " selected" : ""}>${this.esc(this.text("JN.Canvas.PictureTiles"))}</option>
          <option value="cover"${picture.mode === "cover" ? " selected" : ""}>${this.esc(this.text("JN.Canvas.PictureCover"))}</option>
        </select>
      </label>`;
  }

  lightingMarkup() {
    const lighting = this.draft.values.lighting;
    const vignette = lighting.vignette;
    return `
      <div class="jn-ap-canvas-toggle-row">
        <label class="jn-ap-field jn-ap-check">
          <input type="checkbox" data-ap-canvas-lighting-enabled${lighting.enabled ? " checked" : ""}>
          <span>${this.esc(this.text("JN.Canvas.LightingEnable"))}</span>
        </label>
      </div>
      <div class="jn-ap-canvas-well-row">${this.wellMarkup("light", "JN.Canvas.VignetteColor")}</div>
      ${this.rangeMarkup("light-strength", "JN.Canvas.Strength", vignette.strength, 0, 1, 0.01)}
      ${this.rangeMarkup("light-start", "JN.Canvas.Start", vignette.start, 0, 1, 0.01)}
      ${this.rangeMarkup("light-end", "JN.Canvas.End", vignette.end, 0, 1, 0.01)}
      <label class="jn-ap-field jn-ap-check">
        <input type="checkbox" data-ap-canvas-light-highlight${lighting.highlight ? " checked" : ""}>
        <span>${this.esc(this.text("JN.Canvas.WarmHighlight"))}</span>
      </label>`;
  }

  rangeMarkup(name, labelKey, value, min, max, step) {
    return `<div class="jn-ap-canvas-slider-row">
      <label>${this.esc(this.text(labelKey))}
        <input type="range" min="${min}" max="${max}" step="${step}" value="${this.esc(value)}" data-ap-canvas-${name}>
        <input type="number" min="${min}" max="${max}" step="${step}" value="${this.esc(value)}" data-ap-canvas-${name}-number>
      </label>
    </div>`;
  }

  frameMarkup() {
    const frame = this.draft.values.frame;
    const definition = this.frameDefinition(frame.definitionId);
    const missing = Boolean(frame.definitionId) && !definition;
    const options = [`<option value=""${frame.definitionId ? "" : " selected"}>${this.esc(this.text("JN.Canvas.FrameCustom"))}</option>`];
    for (const entry of this.frameDefinitions) {
      const selected = entry.id === frame.definitionId;
      options.push(`<option value="${this.esc(entry.id)}"${selected ? " selected" : ""}>${this.esc(this.definitionLabel(entry, entry.id))}</option>`);
    }
    if (missing) {
      options.push(`<option value="${this.esc(frame.definitionId)}" selected>${this.esc(this.text("JN.Canvas.UnavailableDefinition", { id: frame.definitionId }))}</option>`);
    }
    const edge = frame.edges[this.selectedSide];
    const edgeImage = edge.type === "image";
    const edgeSrc = assetSource(edge.asset);
    const sides = EDGE_SIDES.map(side => {
      const selected = side === this.selectedSide;
      return `<button type="button" class="jn-ap-frame-side jn-ap-frame-side-${side}${selected ? " on" : ""}"
        data-ap-frame-side="${side}" aria-pressed="${selected}">${this.esc(this.text(SIDE_LABEL_KEYS[side]))}</button>`;
    }).join("");
    const corners = CORNERS.map(corner => {
      const asset = frame.corners[corner];
      const src = assetSource(asset);
      return `<div class="jn-ap-frame-corner-slot">
        <button type="button" class="jn-ap-frame-corner${src ? "" : " is-empty"}" data-ap-frame-corner="${corner}"
          aria-label="${this.esc(this.text(CORNER_LABEL_KEYS[corner]))}"
          style="${src ? `background-image:${this.esc(cssUrl(src))}` : ""}">
          <span>${this.esc(this.text(CORNER_LABEL_KEYS[corner]))}</span>
        </button>
        <button type="button" class="jn-ap-canvas-icon-button" data-ap-frame-corner-clear="${corner}"
          aria-label="${this.esc(this.text("JN.Canvas.CornerClear"))}" title="${this.esc(this.text("JN.Canvas.CornerClear"))}">×</button>
      </div>`;
    }).join("");
    return `
      <div class="jn-ap-canvas-toggle-row">
        <label class="jn-ap-field jn-ap-check">
          <input type="checkbox" data-ap-canvas-frame-enabled${frame.enabled ? " checked" : ""}>
          <span>${this.esc(this.text("JN.Canvas.FrameEnable"))}</span>
        </label>
      </div>
      <label class="jn-ap-field">
        <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.FrameDefinition"))}</span>
        <select data-ap-canvas-frame-definition>${options.join("")}</select>
      </label>
      <div class="jn-ap-frame-diagram" role="group" aria-label="${this.esc(this.text("JN.Canvas.FrameSides"))}">
        <div class="jn-ap-frame-diagram-inner">${sides}</div>
      </div>
      <div class="jn-ap-frame-edge-editor">
        <label class="jn-ap-field">
          <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.EdgeType"))}</span>
          <select data-ap-frame-edge-type>
            ${EDGE_TYPES.map(type => `<option value="${type}"${edge.type === type ? " selected" : ""}>${this.esc(this.text(EDGE_TYPE_KEYS[type]))}</option>`).join("")}
          </select>
        </label>
        ${this.rangeMarkup("frame-thickness", "JN.Canvas.Thickness", edge.thickness, 0, 256, 1)}
        <div class="jn-ap-canvas-well-row">${this.wellMarkup("edge", "JN.Canvas.EdgeColor")}</div>
        ${edgeImage ? `<div class="jn-ap-canvas-thumb-row">
          <span class="jn-ap-canvas-thumb${edgeSrc ? "" : " is-empty"}" data-ap-frame-edge-thumb
            style="${edgeSrc ? `background-image:${this.esc(cssUrl(edgeSrc))}` : ""}"></span>
          <button type="button" class="jn-ap-canvas-pick" data-ap-frame-edge-image>${this.esc(this.text("JN.Canvas.EdgeImagePick"))}</button>
        </div>` : ""}
        <label class="jn-ap-field">
          <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.EdgeFit"))}</span>
          <select data-ap-frame-edge-fit>
            ${EDGE_FITS.map(fit => `<option value="${fit}"${edge.fit === fit ? " selected" : ""}>${this.esc(this.text(EDGE_FIT_KEYS[fit]))}</option>`).join("")}
          </select>
        </label>
      </div>
      <div class="jn-ap-frame-corners" role="group" aria-label="${this.esc(this.text("JN.Canvas.Corners"))}">${corners}</div>
      <div class="jn-ap-canvas-owner-row">
        <span class="jn-ap-field-label">${this.esc(this.text("JN.Canvas.CornerOwnership"))}</span>
        <div class="jn-ap-canvas-segmented" role="group" aria-label="${this.esc(this.text("JN.Canvas.CornerOwnership"))}">
          ${CORNER_OWNERS.map(owner => `<button type="button" data-ap-frame-owner="${owner}"
            aria-pressed="${frame.cornerOwner === owner}" class="${frame.cornerOwner === owner ? "on" : ""}">${this.esc(this.text(owner === "horizontal" ? "JN.Canvas.OwnerHorizontal" : "JN.Canvas.OwnerVertical"))}</button>`).join("")}
        </div>
      </div>`;
  }

  railMarkup() {
    const entries = [];
    for (const builtin of this.builtins) {
      entries.push(this.presetMarkup(builtin.id, builtin.label, builtin.values, true));
    }
    for (const preset of this.personalPresets()) {
      entries.push(this.presetMarkup(preset.id, preset.label ?? preset.id, this.presetValues(preset), false));
    }
    return `
      <button type="button" class="jn-ap-new" data-ap-canvas-new>${this.esc(this.text("JN.Appearance.New"))}</button>
      <div class="jn-ap-presets" role="group" aria-label="${this.esc(this.text("JN.Canvas.Presets"))}">
        ${entries.join("")}
      </div>`;
  }

  presetMarkup(id, label, values, sealed) {
    const selected = this.selectedPresetId === id;
    const row = this.railSquareMarkup(values);
    if (sealed) {
      return `<button type="button" class="jn-ap-preset jn-ap-canvas-preset${selected ? " on" : ""}"
        data-ap-canvas-preset="${this.esc(id)}" data-ap-canvas-sealed="true" aria-pressed="${selected}">
        <span class="jn-ap-preset-title">${this.esc(label)}
          <span class="jn-ap-lock" title="${this.esc(this.text("JN.Appearance.Sealed"))}"
            aria-label="${this.esc(this.text("JN.Appearance.Sealed"))}">🔒</span>
        </span>
        ${row}
      </button>`;
    }
    const name = selected
      ? `<div class="jn-ap-preset-name"><input type="text" data-ap-canvas-preset-name maxlength="120"
          value="${this.esc(this.presetLabel)}" aria-label="${this.esc(this.text("JN.Canvas.NewLook"))}"></div>`
      : "";
    return `<div class="jn-ap-preset jn-ap-canvas-preset${selected ? " on" : ""}" data-ap-canvas-preset="${this.esc(id)}"
      aria-pressed="${selected}" role="group">
      <button type="button" class="jn-ap-preset-pick" data-ap-canvas-preset="${this.esc(id)}" aria-pressed="${selected}">
        <span class="jn-ap-preset-title">${this.esc(label)}</span>
        ${row}
      </button>
      ${name}
    </div>`;
  }

  railSquareMarkup(values) {
    const base = hexFromColor(values?.color);
    const texture = this.textureDefinition(values?.texture?.definitionId);
    const textureAsset = values?.texture?.enabled
      ? (texture?.defaults?.preview?.asset ?? texture?.defaults?.asset ?? null)
      : null;
    const pictureAsset = values?.picture?.enabled ? values.picture.asset : null;
    const cue = values?.frame?.enabled
      ? hexFromColor(values.frame.edges?.[this.selectedSide]?.color)
      : hexFromColor(values?.lighting?.vignette?.color);
    const square = (kind, value, asset) => `<span class="jn-ap-preset-square jn-ap-canvas-rail-${kind}${asset ? "" : " is-empty"}"
      data-ap-canvas-rail="${kind}"
      style="--jn-ap-preset-color:${this.esc(value)};background-color:${this.esc(value)}${asset ? `;background-image:${this.esc(cssUrl(assetSource(asset)))}` : ""}"></span>`;
    return `<span class="jn-ap-preset-row jn-ap-canvas-rail-row">
      ${square("base", base, null)}
      ${square("texture", "#000000", textureAsset)}
      ${square("picture", "#000000", pictureAsset)}
      ${square("cue", cue, null)}
    </span>`;
  }

  renderPopover() {
    const popover = this.host.querySelector(".jn-ap-canvas-color-popover");
    if (!popover) return;
    if (!this.popoverTarget) {
      popover.hidden = true;
      popover.innerHTML = "";
      return;
    }
    const hex = this.targetColorHex(this.popoverTarget);
    const labelKey = this.popoverTarget === "base" ? "JN.Canvas.BaseColor"
      : this.popoverTarget === "light" ? "JN.Canvas.VignetteColor" : "JN.Canvas.EdgeColor";
    const swatches = this.definitionsFor("swatch").map(definition => {
      const color = normalizeHex(definition?.defaults?.color);
      if (!color) return "";
      const label = definition.label ?? definition.id;
      return `<button type="button" class="jn-ap-color-swatch" data-ap-canvas-color-swatch="${this.esc(definition.id)}"
        title="${this.esc(label)}" aria-label="${this.esc(label)}"
        style="--jn-ap-swatch-color:${this.esc(color)};background-color:${this.esc(color)}"></button>`;
    }).join("");
    popover.hidden = false;
    popover.innerHTML = `
      <div class="jn-ap-popover-title">${this.esc(this.text(labelKey))}</div>
      <label class="jn-ap-color-field">
        <span>${this.esc(this.text("JN.Appearance.Color"))}</span>
        <input type="color" data-ap-canvas-color-native value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Color"))}">
      </label>
      <label class="jn-ap-color-field">
        <span>${this.esc(this.text("JN.Appearance.Hex"))}</span>
        <input type="text" data-ap-canvas-color-hex maxlength="7" value="${this.esc(hex)}" aria-label="${this.esc(this.text("JN.Appearance.Hex"))}">
      </label>
      <div class="jn-ap-swatches-label">${this.esc(this.text("JN.Appearance.Swatches"))}</div>
      <div class="jn-ap-color-swatches">${swatches}</div>
      <button type="button" class="jn-ap-popover-done" data-ap-canvas-action="color-done">${this.esc(this.text("JN.Appearance.Done"))}</button>`;
  }

  placePopover() {
    if (!this.popoverTarget) return;
    const popover = this.host?.querySelector(".jn-ap-canvas-color-popover");
    const well = this.host?.querySelector(`[data-ap-canvas-color="${this.popoverTarget}"]`);
    if (!popover || !well || !this.doc?.defaultView) return;
    const rect = well.getBoundingClientRect?.();
    popover.style.position = "fixed";
    popover.style.top = `${Math.max(0, (rect?.bottom ?? 0) + 4)}px`;
    popover.style.left = `${Math.max(0, rect?.left ?? 0)}px`;
  }

  // --- events -------------------------------------------------------------------------------

  bindEvents() {
    const add = (type, listener) => {
      this.host.addEventListener(type, listener);
      this.listeners.push([this.host, type, listener]);
    };
    add("click", event => this.handleClick(event));
    add("change", event => this.handleChange(event));
    add("input", event => this.handleInput(event));
    add("keydown", event => this.handleKeyDown(event));
  }

  handleClick(event) {
    const target = event.target;
    if (target?.closest?.("[data-ap-canvas-preset-name]")) return;
    const element = target?.closest?.(
      "[data-ap-canvas-new],[data-ap-canvas-preset],[data-ap-canvas-color],[data-ap-canvas-color-swatch],"
      + "[data-ap-canvas-picture],[data-ap-canvas-picture-remove],[data-ap-canvas-action],"
      + "[data-ap-frame-side],[data-ap-frame-corner-clear],[data-ap-frame-corner],"
      + "[data-ap-frame-owner],[data-ap-frame-edge-image]"
    );
    if (!element || !this.host.contains(element)) return;

    if (element.hasAttribute("data-ap-frame-corner-clear")) {
      if (this.isSealedSelection()) return;
      this.draft.values.frame.corners[element.getAttribute("data-ap-frame-corner-clear")] = null;
      this.applyDraftChange();
      return;
    }
    if (element.hasAttribute("data-ap-canvas-new")) {
      this.newLook();
      return;
    }
    if (element.hasAttribute("data-ap-canvas-preset")) {
      this.selectPreset(element.getAttribute("data-ap-canvas-preset"));
      return;
    }
    if (element.hasAttribute("data-ap-canvas-color")) {
      if (this.isSealedSelection()) return;
      this.popoverTarget = element.getAttribute("data-ap-canvas-color");
      this.render();
      return;
    }
    if (element.hasAttribute("data-ap-canvas-color-swatch")) {
      if (this.isSealedSelection() || !this.popoverTarget) return;
      const definition = this.definitionsFor("swatch")
        .find(entry => entry.id === element.getAttribute("data-ap-canvas-color-swatch"));
      const color = normalizeHex(definition?.defaults?.color);
      if (color) this.setColorTarget(this.popoverTarget, color);
      return;
    }
    if (element.hasAttribute("data-ap-canvas-picture")) {
      if (this.isSealedSelection()) return;
      void this.pickPicture();
      return;
    }
    if (element.hasAttribute("data-ap-canvas-picture-remove")) {
      if (this.isSealedSelection()) return;
      this.draft.values.picture.asset = null;
      this.applyDraftChange();
      return;
    }
    if (element.hasAttribute("data-ap-frame-side")) {
      this.selectedSide = element.getAttribute("data-ap-frame-side");
      this.popoverTarget = null;
      this.render();
      return;
    }
    if (element.hasAttribute("data-ap-frame-corner")) {
      if (this.isSealedSelection()) return;
      void this.pickCorner(element.getAttribute("data-ap-frame-corner"));
      return;
    }
    if (element.hasAttribute("data-ap-frame-owner")) {
      if (this.isSealedSelection()) return;
      this.draft.values.frame.cornerOwner = element.getAttribute("data-ap-frame-owner");
      this.applyDraftChange();
      return;
    }
    if (element.hasAttribute("data-ap-frame-edge-image")) {
      if (this.isSealedSelection()) return;
      void this.pickEdgeImage();
      return;
    }
    if (element.getAttribute("data-ap-canvas-action") === "color-done") {
      this.popoverTarget = null;
      this.render();
    }
  }

  handleChange(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (this.isSealedSelection()) return;
    if (target.matches("[data-ap-canvas-scene]")) {
      this.setScene(target.checked);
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
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-picture-enabled]")) {
      this.draft.values.picture.enabled = target.checked;
      if (!target.checked) this.draft.values.picture.asset = null;
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-picture-mode]")) {
      this.draft.values.picture.mode = target.value === "tile" ? "tile" : "cover";
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-frame-enabled]")) {
      this.draft.values.frame.enabled = target.checked;
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-frame-definition]")) {
      this.applyFrameDefinition(target.value || null);
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-frame-edge-type]")) {
      const edge = this.draft.values.frame.edges[this.selectedSide];
      edge.type = EDGE_TYPES.includes(target.value) ? target.value : "empty";
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-frame-edge-fit]")) {
      const edge = this.draft.values.frame.edges[this.selectedSide];
      edge.fit = EDGE_FITS.includes(target.value) ? target.value : "stretch";
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-lighting-enabled]")) {
      this.draft.values.lighting.enabled = target.checked;
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-light-highlight]")) {
      this.draft.values.lighting.highlight = target.checked;
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-light-strength-number]")) {
      this.draft.values.lighting.vignette.strength = clamp(target.value, 0, 1, 0.55);
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-light-start-number]")) {
      this.setVignetteStart(target.value);
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-light-end-number]")) {
      this.setVignetteEnd(target.value);
      this.applyDraftChange();
      return;
    }
    if (target.matches("[data-ap-canvas-frame-thickness-number]")) {
      this.draft.values.frame.edges[this.selectedSide].thickness = clamp(target.value, 0, 256, 0);
      this.applyDraftChange();
    }
  }

  handleInput(event) {
    const target = event.target;
    if (!target?.matches) return;
    if (target.matches("[data-ap-canvas-preset-name]")) {
      this.presetLabel = target.value;
      if (this.selectedPresetId?.startsWith("user-")) this.dirty = true;
      return;
    }
    if (this.isSealedSelection()) return;
    if (target.matches("[data-ap-canvas-color-native]") || target.matches("[data-ap-canvas-color-hex]")) {
      if (this.popoverTarget) this.setColorTarget(this.popoverTarget, target.value);
      return;
    }
    if (target.matches("[data-ap-canvas-texture-scale]")) {
      this.draft.values.texture.scale = clamp(target.value, 0.05, 20, 1);
      this.applyDraftChange({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-texture-strength]")) {
      this.draft.values.texture.strength = clamp(target.value, 0, 1, 1);
      this.applyDraftChange({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-frame-thickness]")) {
      this.draft.values.frame.edges[this.selectedSide].thickness = clamp(target.value, 0, 256, 0);
      this.applyDraftChange({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-strength]")) {
      this.draft.values.lighting.vignette.strength = clamp(target.value, 0, 1, 0.55);
      this.applyDraftChange({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-start]")) {
      this.setVignetteStart(target.value);
      this.applyDraftChange({ structural: false });
      return;
    }
    if (target.matches("[data-ap-canvas-light-end]")) {
      this.setVignetteEnd(target.value);
      this.applyDraftChange({ structural: false });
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

  handleKeyDown(event) {
    if (event.key !== "Escape") return;
    if (this.popoverTarget) {
      this.popoverTarget = null;
      this.render();
      event.preventDefault();
      event.stopPropagation();
    }
  }
}

export default CanvasAppearancePanel;
