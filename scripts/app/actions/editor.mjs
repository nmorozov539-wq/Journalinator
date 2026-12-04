/**
 * Hidden, directly testable keybinding editor.
 *
 * This class is deliberately not mounted by JournalApp and has no setting/menu/toolbar entry
 * point in 0.11.9. It is the preparatory configuration surface for a later release.
 */
import {
  bindingFromEvent, bindingLabel, bindingsEqual, findDuplicateBindings, normalizePreferences,
  preferencesWithOverrides, resolveActionBindings
} from "./keybindings.mjs";

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[char]));
}

export class HiddenBindingEditor {
  constructor({
    registry, preferences = null, platform = globalThis.navigator, onChange = null,
    document: doc = globalThis.document, t = key => key
  } = {}) {
    if (!registry) throw new TypeError("HiddenBindingEditor requires an action registry");
    this.registry = registry;
    this.platform = platform;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this.document = doc;
    this.t = t;
    this.rawPreferences = preferences;
    this.recording = null;
    this.element = doc?.createElement?.("div") ?? null;
    if (this.element) {
      this.element.className = "jn-binding-editor";
      this.element.hidden = true;
      this.element.addEventListener("keydown", event => this.handleKeydown(event));
    }
    this.reload(preferences);
  }

  get preferences() {
    return this.rawPreferences;
  }

  reload(preferences = this.rawPreferences) {
    this.rawPreferences = preferences;
    const normalized = normalizePreferences(preferences);
    this.overrides = { ...(normalized.overrides ?? {}) };
    this.futureVersion = Number.isInteger(normalized.version)
      && normalized.version !== 1 ? normalized.version : null;
    this.render();
    return this;
  }

  bindings() {
    return resolveActionBindings(this.registry.defaults(), {
      version: 1, overrides: this.overrides
    }).bindings;
  }

  rows() {
    const resolved = this.bindings();
    const duplicates = this.duplicates();
    return this.registry.list().map(action => ({
      id: action.id,
      label: this.t(action.labelKey),
      category: this.t(action.categoryKey),
      scope: action.scope,
      defaults: action.defaultBindings.map(binding => bindingLabel(binding, this.isApple())),
      bindings: (resolved[action.id] ?? []).map((binding, index) => ({
        index,
        binding,
        label: bindingLabel(binding, this.isApple())
      })),
      overridden: Object.hasOwn(this.overrides, action.id),
      duplicates: duplicates.filter(item => item.actionIds.includes(action.id))
    }));
  }

  isApple() {
    const platform = String(this.platform?.userAgentData?.platform ?? this.platform?.platform ?? "");
    return /mac|iphone|ipad|ipod/i.test(platform);
  }

  duplicates() {
    return findDuplicateBindings(this.registry.list(), this.bindings());
  }

  render() {
    if (!this.element) return this;
    if (this.futureVersion) {
      this.element.innerHTML = `<p class="jn-binding-unsupported">${
        escapeHTML(this.t("JN.Bindings.FutureVersion", { version: this.futureVersion }))
      }</p>`;
      return this;
    }
    const rows = this.rows();
    this.element.innerHTML = `
      <div class="jn-binding-editor-head">
        <strong>${escapeHTML(this.t("JN.Bindings.Title"))}</strong>
        <button type="button" data-jn-binding-reset>${escapeHTML(this.t("JN.Bindings.ResetAll"))}</button>
      </div>
      <div class="jn-binding-editor-list" role="list">
        ${rows.map(row => `
          <div class="jn-binding-row" role="listitem" data-action-id="${escapeHTML(row.id)}">
            <span class="jn-binding-label">${escapeHTML(row.label)}</span>
            <span class="jn-binding-scope">${escapeHTML(row.category)}</span>
            <span class="jn-binding-chords">${row.bindings.length
              ? row.bindings.map(item => `<kbd>${escapeHTML(item.label)}</kbd>`).join(" ")
              : `<em>${escapeHTML(this.t("JN.Bindings.Unbound"))}</em>`}</span>
            ${row.duplicates.length ? `<span class="jn-binding-conflict">${
              escapeHTML(this.t("JN.Bindings.Conflict"))
            }</span>` : ""}
            <button type="button" data-jn-binding-record="${escapeHTML(row.id)}">${
              escapeHTML(this.recording === row.id ? this.t("JN.Bindings.Recording") : this.t("JN.Bindings.Record"))
            }</button>
            <button type="button" data-jn-binding-clear="${escapeHTML(row.id)}">${
              escapeHTML(this.t("JN.Bindings.Clear"))
            }</button>
            ${row.overridden ? `<button type="button" data-jn-binding-default="${escapeHTML(row.id)}">${
              escapeHTML(this.t("JN.Bindings.Default"))
            }</button>` : ""}
          </div>`).join("")}
      </div>`;
    this.element.querySelector("[data-jn-binding-reset]")?.addEventListener("click", () => this.reset());
    this.element.querySelectorAll("[data-jn-binding-record]").forEach(button =>
      button.addEventListener("click", () => this.beginRecording(button.dataset.jnBindingRecord)));
    this.element.querySelectorAll("[data-jn-binding-clear]").forEach(button =>
      button.addEventListener("click", () => this.clear(button.dataset.jnBindingClear)));
    this.element.querySelectorAll("[data-jn-binding-default]").forEach(button =>
      button.addEventListener("click", () => this.useDefault(button.dataset.jnBindingDefault)));
    return this;
  }

  beginRecording(actionId) {
    if (!this.registry.get(actionId)) return false;
    this.recording = actionId;
    this.render();
    return true;
  }

  cancelRecording() {
    this.recording = null;
    this.render();
    return this;
  }

  /** Record the next non-modifier chord. Exact duplicates in overlapping scopes are refused. */
  handleKeydown(event) {
    if (!this.recording) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      this.cancelRecording();
      return true;
    }
    const binding = bindingFromEvent(event, this.platform);
    if (!binding) return true;
    const actionId = this.recording;
    const previous = this.overrides[actionId];
    this.overrides[actionId] = [binding];
    const duplicate = this.duplicates().some(item => item.actionIds.includes(actionId)
      && bindingsEqual(item.binding, binding));
    if (duplicate) {
      if (previous === undefined) delete this.overrides[actionId];
      else this.overrides[actionId] = previous;
      this.recording = null;
      this.render();
      return false;
    }
    this.recording = null;
    this.render();
    this.commit();
    return true;
  }

  replace(actionId, binding) {
    if (!this.registry.get(actionId) || !binding) return false;
    this.overrides[actionId] = [{ ...binding }];
    this.render();
    this.commit();
    return true;
  }

  clear(actionId) {
    if (!this.registry.get(actionId)) return false;
    this.overrides[actionId] = [];
    this.render();
    this.commit();
    return true;
  }

  useDefault(actionId) {
    if (!this.registry.get(actionId)) return false;
    delete this.overrides[actionId];
    this.render();
    this.commit();
    return true;
  }

  reset() {
    this.overrides = {};
    this.recording = null;
    this.render();
    this.commit();
    return this;
  }

  commit() {
    const next = preferencesWithOverrides(this.rawPreferences, this.overrides);
    const future = Number.isInteger(next?.version) && next.version !== 1;
    this.rawPreferences = future ? next : next;
    this.onChange?.(future ? next : { ...next });
    return next;
  }
}

export function createHiddenBindingEditor(options) {
  return new HiddenBindingEditor(options);
}
