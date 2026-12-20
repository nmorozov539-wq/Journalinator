/**
 * Curated desk Appearance panel: two rows of five textured surface swatches and
 * one per-surface Vignette slider. Preferences are viewer-local; selecting a
 * surface or moving the slider persists locally and notifies live bindings. No
 * journal, appearance-settings, socket or shared publication write happens here.
 */
import { DESK_SURFACES } from "../../appearance/desk-surfaces.mjs";
import { paintDeskSwatch } from "../canvas/desk-surface.mjs";
import { t as defaultT } from "../../i18n.mjs";
import {
  DESK_DEFAULT_SURFACE, DESK_SURFACE_ORDER, readDeskPreference, selectDeskSurface,
  setDeskVignette, subscribeDeskPreference
} from "./desk-preference.mjs";

const DARK_IDS = Object.freeze(DESK_SURFACES
  .filter(surface => surface.mode === "dark").map(surface => surface.id));
const LIGHT_IDS = Object.freeze(DESK_SURFACES
  .filter(surface => surface.mode === "light").map(surface => surface.id));
const NAMES = Object.freeze(Object.fromEntries(
  DESK_SURFACES.map(surface => [surface.id, surface.name])
));
const localEscape = value => String(value ?? "").replace(/[&<>"']/g, ch => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
})[ch]);

export class AppearancePanel {
  constructor({
    t = null,
    escape = localEscape,
    onRequestClose = null
  } = {}) {
    this.t = typeof t === "function" ? t : defaultT;
    this.escape = typeof escape === "function" ? escape : localEscape;
    this.onRequestClose = typeof onRequestClose === "function" ? onRequestClose : null;
    this.root = null;
    this.panel = null;
    this.doc = null;
    this.listeners = [];
    this.unsubscribeDesk = null;
    this.mounted = false;
    this.destroyed = false;
    this.surfaceId = DESK_DEFAULT_SURFACE;
    this.vignettes = { ...readDeskPreference().vignettes };
    this.suppressRender = false;
    this.pointerGesture = null;
    this.clickSuppression = null;
    this.clickSuppressionTimer = null;
  }

  text(key, fallback) {
    let value;
    try { value = this.t(key); } catch { value = undefined; }
    if (value === undefined || value === null || value === key) return fallback ?? key;
    return String(value);
  }

  swatchLabel(id) {
    const fallback = NAMES[id] ?? id;
    return this.text(`JN.Appearance.Desk.${id[0].toUpperCase()}${id.slice(1)}`, fallback);
  }

  mount(root) {
    if (this.mounted || this.destroyed) return this;
    if (!root || typeof root !== "object") throw new TypeError("AppearancePanel.mount requires a root element");
    this.root = root;
    this.doc = root.ownerDocument;
    if (!this.doc) throw new TypeError("AppearancePanel root must belong to a document");
    this.mounted = true;
    let panel = root;
    if (!panel.classList?.contains("jn-ap-panel")) {
      panel = this.doc.createElement("div");
      panel.className = "jn-ap-panel jn-ap-menu";
      root.append(panel);
    }
    panel.classList.add("jn-ap-panel", "jn-ap-menu");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", this.text("JN.Appearance.Title", "Appearance"));
    this.panel = panel;
    this.bindEvents();
    this.ensurePreferenceSubscription();
    this.refresh();
    return this;
  }

  ensurePreferenceSubscription() {
    if (this.unsubscribeDesk || this.destroyed) return;
    this.unsubscribeDesk = subscribeDeskPreference(preference => {
      if (this.destroyed) return;
      const surfaceChanged = preference.surface !== this.surfaceId;
      this.surfaceId = preference.surface;
      this.vignettes = { ...preference.vignettes };
      if (this.suppressRender) return;
      if (!surfaceChanged) {
        this.updateVignetteUI(preference.vignettes?.[preference.surface] ?? 0);
        return;
      }
      this.render();
    });
  }

  requestClose() {
    if (this.destroyed) return;
    this.onRequestClose?.();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (typeof this.unsubscribeDesk === "function") this.unsubscribeDesk();
    this.unsubscribeDesk = null;
    for (const [element, type, listener, options] of this.listeners) {
      element.removeEventListener(type, listener, options);
    }
    this.listeners = [];
    this.pointerGesture = null;
    this.clearClickSuppression();
    if (this.panel && this.panel !== this.root) this.panel.remove();
    else if (this.panel === this.root) this.panel.replaceChildren();
    this.root = null;
    this.panel = null;
  }

  refresh() {
    if (this.destroyed) return;
    this.ensurePreferenceSubscription();
    const preference = readDeskPreference();
    this.surfaceId = preference.surface;
    this.vignettes = { ...preference.vignettes };
    this.render();
  }

  render() {
    if (!this.panel || this.destroyed) return;
    const focus = this.captureFocus();
    const preference = { surface: this.surfaceId, vignettes: this.vignettes };
    this.panel.innerHTML = this.markup(preference);
    this.paintSwatches();
    this.restoreFocus(focus);
  }

  captureFocus() {
    const active = this.doc?.activeElement;
    if (!active || !this.panel?.contains?.(active)) return null;
    return { tag: String(active.tagName ?? "").toLowerCase(), data: { ...active.dataset } };
  }

  restoreFocus(snapshot) {
    if (!snapshot) return;
    const candidates = this.panel?.querySelectorAll?.("button, input") ?? [];
    for (const element of candidates) {
      if (String(element.tagName ?? "").toLowerCase() !== snapshot.tag) continue;
      let match = true;
      for (const [key, value] of Object.entries(snapshot.data)) {
        if (element.dataset[key] !== value) { match = false; break; }
      }
      if (match) { element.focus?.({ preventScroll: true }); return; }
    }
  }

  paintSwatches() {
    for (const canvas of this.panel?.querySelectorAll?.("canvas[data-ap-desk-swatch]") ?? []) {
      try { paintDeskSwatch(canvas, canvas.dataset.apDeskSwatch); } catch { /* local art fallback */ }
    }
  }

  markup(preference) {
    const esc = value => this.escape(value);
    const surfaces = new Set((Array.isArray(DESK_SURFACES) ? DESK_SURFACES : [])
      .map(entry => entry?.id).filter(Boolean));
    const row = ids => ids.filter(id => !surfaces.size || surfaces.has(id))
      .map(id => this.swatchMarkup(id, preference)).join("");
    const surface = DESK_SURFACE_ORDER.includes(preference.surface)
      ? preference.surface : this.surfaceId;
    const fallbackVignette = this.vignettes?.[surface] ?? 0;
    const rawVignette = preference.vignettes?.[surface];
    const vignette = Number.isFinite(rawVignette) ? rawVignette : fallbackVignette;
    const intro = this.text("JN.Appearance.DeskIntro",
      "Choose the surface under your boards. Notes, pins and thread keep their own colors.");
    const darkTitle = this.text("JN.Appearance.DarkSurfaces", "Dark surfaces");
    const lightTitle = this.text("JN.Appearance.LightSurfaces", "Light surfaces");
    const lightingTitle = this.text("JN.Appearance.Lighting", "Lighting");
    const vignetteLabel = this.text("JN.Appearance.Vignette", "Vignette");
    const hint = this.text("JN.Appearance.VignetteHint", "Darkens the outer edge of the desk.");
    return `<div class="jn-ap-desk">
        <p class="jn-ap-desk-intro">${esc(intro)}</p>
        <section class="jn-ap-desk-section">
          <div class="jn-ap-desk-heading"><h2>${esc(darkTitle)}</h2></div>
          <div class="jn-ap-swatch-grid" role="group" aria-label="${esc(darkTitle)}">${row(DARK_IDS)}</div>
        </section>
        <section class="jn-ap-desk-section">
          <div class="jn-ap-desk-heading"><h2>${esc(lightTitle)}</h2></div>
          <div class="jn-ap-swatch-grid" role="group" aria-label="${esc(lightTitle)}">${row(LIGHT_IDS)}</div>
        </section>
        <section class="jn-ap-desk-section">
          <div class="jn-ap-desk-heading"><h2>${esc(lightingTitle)}</h2></div>
          <div class="jn-ap-slider-row">
            <div class="jn-ap-slider-top">
              <label for="jn-ap-vignette-range">${esc(vignetteLabel)}</label>
              <output for="jn-ap-vignette-range" data-ap-vignette-output>${vignette}%</output>
            </div>
            <input id="jn-ap-vignette-range" type="range" min="0" max="100" step="1"
              value="${vignette}" style="--jn-ap-pct:${vignette}%;--pct:${vignette}%" data-ap-vignette
              aria-label="${esc(vignetteLabel)}">
          </div>
          <p class="jn-ap-desk-hint">${esc(hint)}</p>
        </section>
      </div>`;
  }

  swatchMarkup(id, preference) {
    const active = preference.surface === id;
    const label = this.swatchLabel(id);
    return `<button type="button" class="jn-ap-desk-swatch" data-ap-desk-surface="${id}"
      data-ap-desk-swatch="${id}" data-id="${id}" aria-pressed="${active}"
      aria-label="${this.escape(label)}" title="${this.escape(label)}">
      <span class="jn-ap-swatch-art"><canvas data-ap-desk-swatch="${id}" aria-hidden="true"></canvas><span class="jn-ap-swatch-gloss"></span></span>
      <span class="jn-ap-swatch-name">${this.escape(label)}</span>
    </button>`;
  }

  bindEvents() {
    const add = (element, type, listener, options) => {
      element.addEventListener(type, listener, options);
      this.listeners.push([element, type, listener, options]);
    };
    add(this.panel, "click", event => this.handleClick(event));
    add(this.panel, "input", event => this.handleInput(event));
    add(this.panel, "change", event => this.handleInput(event));
    add(this.panel, "keydown", event => this.handleKeyDown(event));
    add(this.panel, "pointerdown", event => this.handlePointerDown(event));
    add(this.doc, "pointermove", event => this.handlePointerMove(event), true);
    add(this.doc, "pointerup", event => this.handlePointerUp(event), true);
    add(this.doc, "pointercancel", event => this.handlePointerCancel(event), true);
    add(this.doc, "lostpointercapture", event => this.handleLostPointerCapture(event), true);
  }

  clearClickSuppression() {
    if (this.clickSuppressionTimer !== null) clearTimeout(this.clickSuppressionTimer);
    this.clickSuppressionTimer = null;
    this.clickSuppression = null;
  }

  armClickSuppression(id) {
    this.clearClickSuppression();
    this.clickSuppression = id;
    this.clickSuppressionTimer = setTimeout(() => {
      this.clickSuppressionTimer = null;
      this.clickSuppression = null;
    }, 0);
  }

  releasePointerCapture(gesture) {
    if (!gesture?.captured) return;
    try { gesture.button?.releasePointerCapture?.(gesture.pointerId); } catch { /* already released */ }
  }

  activateSwatch(id) {
    if (!DESK_SURFACE_ORDER.includes(id)) return;
    const next = selectDeskSurface(id);
    this.surfaceId = next.surface;
    this.vignettes = { ...next.vignettes };
  }

  handlePointerDown(event) {
    const button = event.target?.closest?.("[data-ap-desk-surface]");
    if (!button || !this.panel?.contains?.(button)) return;
    if (event.button !== 0 || event.isPrimary === false) return;
    const pointerType = event.pointerType || "mouse";
    if (pointerType !== "mouse") return;
    const pointerId = event.pointerId ?? 1;
    this.releasePointerCapture(this.pointerGesture);
    this.pointerGesture = null;
    this.clearClickSuppression();
    let captured = false;
    if (typeof button.setPointerCapture === "function") {
      try {
        button.setPointerCapture(pointerId);
        captured = true;
      } catch {
        captured = false;
      }
    }
    this.pointerGesture = {
      pointerId,
      id: button.getAttribute("data-ap-desk-surface"),
      button,
      captured,
      startX: Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : 0,
      startY: Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : 0,
      moved: false,
      cancelled: false
    };
  }

  handlePointerMove(event) {
    const gesture = this.pointerGesture;
    if (!gesture || (event.pointerId ?? 1) !== gesture.pointerId) return;
    const x = Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : gesture.startX;
    const y = Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : gesture.startY;
    if (Math.hypot(x - gesture.startX, y - gesture.startY) > 6) gesture.moved = true;
  }

  handlePointerUp(event) {
    const gesture = this.pointerGesture;
    if (!gesture || (event.pointerId ?? 1) !== gesture.pointerId) return;
    this.pointerGesture = null;
    const x = Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : gesture.startX;
    const y = Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : gesture.startY;
    if (Math.hypot(x - gesture.startX, y - gesture.startY) > 6) gesture.moved = true;
    const releaseButton = event.target?.closest?.("[data-ap-desk-surface]");
    const valid = !gesture.moved && !gesture.cancelled && releaseButton === gesture.button;
    this.releasePointerCapture(gesture);
    this.armClickSuppression(gesture.id);
    if (valid) this.activateSwatch(gesture.id);
  }

  handlePointerCancel(event) {
    const gesture = this.pointerGesture;
    if (!gesture || (event.pointerId ?? 1) !== gesture.pointerId) return;
    this.pointerGesture = null;
    gesture.cancelled = true;
    this.releasePointerCapture(gesture);
    this.armClickSuppression(gesture.id);
  }

  handleLostPointerCapture(event) {
    const gesture = this.pointerGesture;
    if (!gesture || (event.pointerId ?? 1) !== gesture.pointerId) return;
    if (event.target !== gesture.button) return;
    this.pointerGesture = null;
    gesture.cancelled = true;
    this.armClickSuppression(gesture.id);
  }

  handleClick(event) {
    const button = event.target?.closest?.("[data-ap-desk-surface]");
    if (!button || !this.panel?.contains?.(button)) return;
    event.preventDefault?.();
    const id = button.getAttribute("data-ap-desk-surface");
    if (!DESK_SURFACE_ORDER.includes(id)) return;
    if (this.clickSuppression === id) {
      this.clearClickSuppression();
      return;
    }
    this.activateSwatch(id);
  }

  handleInput(event) {
    const target = event?.target;
    if (!target?.matches?.("[data-ap-vignette]")) return;
    const preference = readDeskPreference();
    const surface = DESK_SURFACE_ORDER.includes(preference.surface)
      ? preference.surface : this.surfaceId;
    let value = Number(target.value);
    if (!Number.isFinite(value)) value = preference.vignettes?.[surface] ?? 0;
    value = Math.min(100, Math.max(0, value));
    this.suppressRender = true;
    let next;
    try { next = setDeskVignette(surface, value); } finally { this.suppressRender = false; }
    this.surfaceId = next.surface;
    this.vignettes = { ...next.vignettes };
    this.updateVignetteUI(value);
  }

  updateVignetteUI(value) {
    const range = this.panel?.querySelector?.("[data-ap-vignette]");
    if (range) {
      if (this.doc?.activeElement !== range) range.value = String(value);
      range.style?.setProperty?.("--jn-ap-pct", `${value}%`);
      range.style?.setProperty?.("--pct", `${value}%`);
    }
    const output = this.panel?.querySelector?.("[data-ap-vignette-output]");
    if (output) {
      output.value = `${value}%`;
      output.textContent = `${value}%`;
    }
  }

  handleKeyDown(event) {
    if (event.key === "Enter" || event.key === " ") {
      this.clearClickSuppression();
      return;
    }
    if (event.key !== "Escape" || this.destroyed) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    const trigger = this.panel?.closest?.(".journalinator-appearance")
      ?.querySelector?.("summary");
    this.requestClose();
    if (trigger?.isConnected) trigger.focus?.({ preventScroll: true });
  }
}
