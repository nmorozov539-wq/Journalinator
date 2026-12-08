/**
 * Shared state machine and lifecycle for the compact appearance panels.
 *
 * The Interface and Canvas tabs edit different appearance domains, but they
 * share the same editing contract: one in-flight write per panel, a queued
 * re-save for changes made while a write is pending, idle waiters, a failed
 * write that recovers the last persisted draft while keeping the rejected
 * values for Retry, and focus/scroll retention across re-renders.
 *
 * Domain-specific persistence, resolution, rendering and markup stay in the
 * adapter modules. Subclasses supply the small hooks at the bottom of this
 * file (draft recovery, preset comparison, focus roots and markup attributes).
 */

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function normalizeHex(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(text);
  if (short) {
    return `#${short[1][0]}${short[1][0]}${short[1][1]}${short[1][1]}${short[1][2]}${short[1][2]}`.toLowerCase();
  }
  const long = /^#([0-9a-f]{6})$/i.exec(text);
  return long ? `#${long[1]}`.toLowerCase() : null;
}

/**
 * Interface colour rule: a literal colour value, then its fallback. Plain
 * strings are normalised first. This is the resolver-facing rule used by the
 * Interface tab's stored role values.
 */
export function hexFromColorValue(value, fallback = "#000000") {
  if (typeof value === "string") return normalizeHex(value) ?? fallback;
  if (!value || typeof value !== "object") return fallback;
  return normalizeHex(value.value) ?? normalizeHex(value.fallback) ?? fallback;
}

/**
 * Canvas colour rule: only `literal` values read `.value`; every other object
 * reads `.fallback`. Kept separate from the Interface rule because saved canvas
 * assets can legitimately carry a fallback without a literal value.
 */
export function hexFromLiteralColor(value, fallback = "#000000") {
  if (typeof value === "string") return normalizeHex(value) ?? fallback;
  if (!value || typeof value !== "object") return fallback;
  if (value.type === "literal") return normalizeHex(value.value) ?? fallback;
  return normalizeHex(value.fallback) ?? fallback;
}

export function literal(hex) {
  return { type: "literal", value: hex };
}

/** Base class shared by the Interface and Canvas appearance panels. */
export class AppearancePanelCore {
  constructor({
    appearance,
    user,
    t,
    escape = value => String(value),
    target = null,
    presetValuesKey = "",
    sealedPrefixes = [],
    presetIdSegment = "",
    defaultPresetLabelKey = "",
    actionAttribute = "",
    presetIdAttribute = "",
    renameInputAttribute = ""
  } = {}) {
    if (!appearance) throw new TypeError("AppearancePanelCore requires the appearance facade");
    this.appearance = appearance;
    this.user = user ?? {};
    this.t = typeof t === "function" ? t : key => key;
    this.escape = typeof escape === "function" ? escape : value => String(value);
    this.target = target ?? null;

    this.presetValuesKey = presetValuesKey;
    this.sealedPrefixes = sealedPrefixes;
    this.presetIdSegment = presetIdSegment;
    this.defaultPresetLabelKey = defaultPresetLabelKey;
    this.actionAttribute = actionAttribute;
    this.presetIdAttribute = presetIdAttribute;
    this.renameInputAttribute = renameInputAttribute;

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
    this.presetMenuId = null;
    this.renamePresetId = null;
    this.renameDraft = "";
    this.deletePresetId = null;
    this.focusAfterRender = null;

    this.mounted = false;
    this.destroyed = false;
    this.listeners = [];
  }

  // --- persistence --------------------------------------------------------------------------

  /** Applies a draft change, repaints through the adapter, then autosaves. */
  markChanged({ structural = true } = {}) {
    this.changeSeq += 1;
    this.dirty = true;
    this.error = "";
    this.failedRetry = null;
    this.lastResolved = this.resolveDraft();
    this.onDraftChanged();
    this.preview();
    if (structural) this.render();
    else this.updateDraftVisuals();
    this.queueSave();
  }

  /** Queues one write loop per panel; changes made during a write re-queue. */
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
        this.afterSaveDrained();
      }
    }
  }

  /**
   * Rejected write: recover the last persisted draft, keep the rejected values
   * in a Retry closure and leave the panel open with its error visible.
   */
  failWrite(values, selected, label, error) {
    const read = this.appearance.settings.read(this.target) ?? {};
    if (Number.isInteger(read.revision)) this.baseRevision = read.revision;
    this.resetDraftAfterFailedWrite();
    if (this.previewBeforeFailureError()) {
      this.lastResolved = this.resolveDraft();
      this.onDraftChanged();
      this.preview();
      this.error = this.writeErrorText(error);
      this.failedRetry = () => this.retryFailedWrite(values, selected, label);
    } else {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => this.retryFailedWrite(values, selected, label);
      this.lastResolved = this.resolveDraft();
      this.onDraftChanged();
      this.preview();
    }
    this.render();
  }

  /** Shared queue reset plus the adapter's domain-specific draft recovery. */
  resetDraftAfterFailedWrite() {
    this.saveQueued = false;
    this.dirty = false;
    this.changeSeq += 1;
    this.resetDraftDomainState();
    this.error = "";
    this.failedRetry = null;
  }

  /** Restores rejected values and starts the normal save loop again. */
  retryDraftWrite(values, selected, label) {
    if (this.destroyed) return;
    this.draft = { values: clone(values) };
    this.selectedPresetId = selected;
    this.presetLabel = label;
    this.onDraftRetried(values, selected);
    this.error = "";
    this.failedRetry = null;
    this.changeSeq += 1;
    this.lastResolved = this.resolveDraft();
    this.onDraftChanged();
    this.preview();
    this.render();
    this.queueSave();
  }

  /** Overridable retry target for a rejected settings write. */
  retryFailedWrite(values, selected, label) {
    return this.retryDraftWrite(values, selected, label);
  }

  async retryPresetWrite(id, label, values) {
    if (this.destroyed) return;
    try {
      await this.registerPersonalPreset(id, label, values);
      this.error = "";
      this.failedRetry = null;
    } catch (error) {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => this.retryPresetWrite(id, label, values);
    }
    this.render();
  }

  registerPersonalPreset(id, label, values) {
    return this.appearance.presets.register({
      version: 1,
      id,
      label,
      values: { [this.presetValuesKey]: clone(values) },
      unset: []
    }, { persist: true });
  }

  /** Registers the personal preset after a settings write, or arms Retry. */
  async persistPersonalPreset(id, label, values) {
    try {
      await this.registerPersonalPreset(id, label, values);
      return true;
    } catch (error) {
      this.error = this.writeErrorText(error);
      this.failedRetry = () => this.retryPresetWrite(id, label, values);
      this.render();
      return false;
    }
  }

  retryFailed() {
    const retry = this.failedRetry;
    this.failedRetry = null;
    this.error = "";
    if (retry) retry();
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

  // --- preset helpers -----------------------------------------------------------------------

  nextPersonalId() {
    const userId = String(this.user?.id ?? "").toLowerCase();
    const existing = new Set(this.personalPresets().map(preset => preset?.id));
    let sequence = this.presetSequence;
    while (existing.has(`user-${userId}:${this.presetIdSegment}-${sequence}`)) sequence += 1;
    this.presetSequence = sequence + 1;
    return `user-${userId}:${this.presetIdSegment}-${sequence}`;
  }

  personalPresets() {
    let list = [];
    try {
      list = this.appearance.presets?.list?.() ?? [];
    } catch {
      list = [];
    }
    return list.filter(preset => preset && preset.values && preset.values[this.presetValuesKey]
      && String(preset.id ?? "").startsWith("user-"));
  }

  personalPreset(id) {
    return this.personalPresets().find(entry => entry?.id === id) ?? null;
  }

  isSealedSelection() {
    const id = String(this.selectedPresetId ?? "");
    return this.sealedPrefixes.some(prefix => id.startsWith(prefix));
  }

  matchPresetId(values) {
    if (!values) return null;
    for (const builtin of this.builtins) {
      if (this.sameValues(values, builtin.values)) return builtin.id;
    }
    for (const preset of this.personalPresets()) {
      if (this.sameValues(values, this.presetComparableValues(preset))) return preset.id;
    }
    return null;
  }

  labelForPreset(id) {
    if (!id) return "";
    const builtin = this.builtins.find(entry => entry.id === id);
    if (builtin) return this.builtinLabel(builtin);
    const preset = this.personalPreset(id);
    return preset?.label ?? "";
  }

  sanitizeLabel(value) {
    const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    return text || this.text(this.defaultPresetLabelKey);
  }

  async renamePreset(id, label) {
    const preset = this.personalPreset(id);
    if (!preset) return;
    await this.waitForIdle();
    const clean = this.sanitizeLabel(label);
    const values = id === this.selectedPresetId
      ? clone(this.draft.values)
      : clone(preset.values[this.presetValuesKey]);
    try {
      await this.appearance.presets.register({
        ...clone(preset),
        label: clean,
        values: { ...clone(preset.values), [this.presetValuesKey]: values },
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
    await this.waitForIdle();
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
    const wasSelected = this.selectedPresetId === id;
    // Removing a preset never restyles existing surfaces.
    if (wasSelected) {
      this.selectedPresetId = this.matchPresetId(this.draft.values);
      this.basePresetId = this.selectedPresetId;
      this.presetLabel = this.labelForPreset(this.basePresetId);
    }
    this.onPresetDeleted(id, wasSelected);
    this.deletePresetId = null;
    this.presetMenuId = null;
    this.render();
  }

  // --- format helpers -----------------------------------------------------------------------

  text(key, data) {
    const value = this.t(key, data);
    return value === undefined || value === null ? key : String(value);
  }

  esc(value) {
    return this.escape(value === undefined || value === null ? "" : String(value));
  }

  presetActionsMarkup(id, label) {
    if (this.deletePresetId === id) {
      return `<div class="jn-ap-inline-confirm" role="alert">
        <span>${this.esc(this.text("JN.Appearance.DeletePresetFallback", { name: label }))}</span>
        <button type="button" class="jn-ap-inline-action is-danger" ${this.actionAttribute}="preset-delete-confirm"
          ${this.presetIdAttribute}="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
        <button type="button" class="jn-ap-inline-action" ${this.actionAttribute}="preset-delete-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.renamePresetId === id) {
      return `<div class="jn-ap-inline-rename">
        <input type="text" maxlength="120" ${this.renameInputAttribute} value="${this.esc(this.renameDraft)}"
          aria-label="${this.esc(this.text("JN.Appearance.Rename"))}">
        <button type="button" class="jn-ap-inline-action" ${this.actionAttribute}="preset-rename-save">${this.esc(this.text("JN.Appearance.SaveName"))}</button>
        <button type="button" class="jn-ap-inline-action" ${this.actionAttribute}="preset-rename-cancel">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
      </div>`;
    }
    if (this.presetMenuId !== id) return "";
    return `<div class="jn-ap-row-actions">
      <button type="button" class="jn-ap-inline-action" ${this.actionAttribute}="preset-rename"
        ${this.presetIdAttribute}="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Rename"))}</button>
      <button type="button" class="jn-ap-inline-action is-danger" ${this.actionAttribute}="preset-delete"
        ${this.presetIdAttribute}="${this.esc(id)}">${this.esc(this.text("JN.Appearance.Delete"))}</button>
      <button type="button" class="jn-ap-inline-action" ${this.actionAttribute}="preset-menu-close">${this.esc(this.text("JN.Appearance.Cancel"))}</button>
    </div>`;
  }

  // --- focus retention ----------------------------------------------------------------------

  captureFocus() {
    const active = this.doc?.activeElement;
    if (!active || !this.focusScope()?.contains?.(active)) return null;
    return {
      tag: String(active.tagName ?? "").toLowerCase(),
      data: { ...active.dataset },
      scrollTop: this.focusScrollTarget()?.scrollTop ?? 0
    };
  }

  restoreFocus(snapshot) {
    if (!snapshot) return;
    const candidates = this.focusRoot()?.querySelectorAll?.("button, input, select, textarea") ?? [];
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
    this.focusRoot()?.querySelector?.(selector)?.focus?.({ preventScroll: true });
  }

  // --- adapter hooks ------------------------------------------------------------------------

  /** True when the adapter previews the recovered draft before showing the error. */
  previewBeforeFailureError() { return false; }

  /** Values compared when matching the current draft against a personal preset. */
  presetComparableValues(preset) { return preset?.values?.[this.presetValuesKey] ?? null; }

  builtinLabel(builtin) { return String(builtin?.label ?? builtin?.labelKey ?? builtin?.id ?? ""); }

  sameValues(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  /** Resets the draft after a failed write; shared queue state is reset by failWrite. */
  resetDraftDomainState() {
    this.draft = { values: clone(this.baseValues) };
    this.selectedPresetId = this.basePresetId;
    this.presetLabel = this.labelForPreset(this.basePresetId);
  }

  onDraftChanged() {}

  updateDraftVisuals() {}

  onDraftRetried(_values, _selected) {}

  onPresetDeleted(_id, _wasSelected) {}

  afterSaveDrained() {}

  focusScope() { return null; }

  focusRoot() { return null; }

  focusScrollTarget() { return null; }
}
