/**
 * Display-only folded long links for the visual editor's textareas.
 *
 * The textarea shows a collapsed stub (first 50 chars + ellipsis) while `getReal()` and
 * every edit keep the full URL. Links behave atomically: selection snaps across them,
 * arrows step over them, Backspace/Delete remove the whole URL, copy returns the full URL.
 * Typed links stay expanded until followed by whitespace/Enter; pasted links collapse at
 * once; links already present in the note arrive collapsed.
 */

import { LongLinkFolds } from "./link-fold.mjs";
import { findLongLinks } from "../long-link.mjs";

export class LinkTextControl {
  constructor(textarea, {
    folds = new LongLinkFolds(),
    isComposing = null,
    isReadOnly = null,
    onChange = null
  } = {}) {
    this.textarea = textarea;
    this._folds = folds;
    this._isComposing = typeof isComposing === "function" ? isComposing : () => false;
    this._isReadOnly = typeof isReadOnly === "function" ? isReadOnly : () => false;
    this._onChange = typeof onChange === "function" ? onChange : null;
    this._state = folds.fold("", { collapsed: new Set() });
    this._snapping = false;
    this._pasting = false;
    this._pasteTimer = null;
    this._destroyed = false;

    this._onInputListener = event => this._handleInput(event);
    this._onKeydownListener = event => this._handleKeydown(event);
    this._onSelectionListener = () => this.snapSelection();
    this._onCopyListener = event => this._handleCopy(event);
    this._onCutListener = event => this._handleCut(event);
    this._onPasteListener = event => this._handlePaste(event);
    this._onDocumentSelection = () => {
      if (!this._destroyed && this.textarea.ownerDocument?.activeElement === this.textarea) {
        this.snapSelection();
      }
    };

    textarea.addEventListener("input", this._onInputListener);
    textarea.addEventListener("keydown", this._onKeydownListener);
    textarea.addEventListener("click", this._onSelectionListener);
    textarea.addEventListener("keyup", this._onSelectionListener);
    textarea.addEventListener("select", this._onSelectionListener);
    textarea.addEventListener("mouseup", this._onSelectionListener);
    textarea.addEventListener("copy", this._onCopyListener);
    textarea.addEventListener("cut", this._onCutListener);
    textarea.addEventListener("paste", this._onPasteListener);
    textarea.ownerDocument?.addEventListener?.("selectionchange", this._onDocumentSelection);
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._pasteTimer !== null) clearTimeout(this._pasteTimer);
    this._pasteTimer = null;
    const textarea = this.textarea;
    textarea.removeEventListener("input", this._onInputListener);
    textarea.removeEventListener("keydown", this._onKeydownListener);
    textarea.removeEventListener("click", this._onSelectionListener);
    textarea.removeEventListener("keyup", this._onSelectionListener);
    textarea.removeEventListener("select", this._onSelectionListener);
    textarea.removeEventListener("mouseup", this._onSelectionListener);
    textarea.removeEventListener("copy", this._onCopyListener);
    textarea.removeEventListener("cut", this._onCutListener);
    textarea.removeEventListener("paste", this._onPasteListener);
    textarea.ownerDocument?.removeEventListener?.("selectionchange", this._onDocumentSelection);
  }

  getReal() {
    return this._state.real;
  }

  getState() {
    return this._state;
  }

  /** Set the real text. `collapse`: "all" | "preserve" | "none". */
  setReal(value, { collapse = "all" } = {}) {
    const text = String(value ?? "");
    const oldUrls = new Set(this._state.segments.map(segment => segment.url));
    const collapsed = collapse === "none"
      ? new Set()
      : collapse === "preserve" ? oldUrls : null;
    const next = this._folds.fold(text, { collapsed });
    const changed = next.display !== this.textarea.value;
    this._state = next;
    if (changed) this.textarea.value = next.display;
    return changed;
  }

  /**
   * Reconciles the textarea's current display value back into real text (used after a
   * composition ends or an internal paste inserts into the display value directly).
   */
  syncFromTextarea({ paste = false, collapse = "preserve" } = {}) {
    const nextDisplay = this.textarea.value;
    if (nextDisplay === this._state.display) return this._state.real;
    const beforeReal = this._state.real;
    const reconciled = this._folds.reconcile(this._state, nextDisplay);
    const preserved = collapse === "none" ? [] : this._preservedSegments(reconciled);
    const collapsed = this._collapsedSetFor(reconciled.real, paste);
    const next = this._folds.fold(reconciled.real, {
      collapsed: collapse === "none" ? new Set() : collapsed,
      explicit: preserved
    });
    this._state = next;
    if (this.textarea.value !== next.display) this.textarea.value = next.display;
    const caret = this._clamp(reconciled.caret, next.real.length);
    const displayCaret = this._folds.toDisplay(next, caret, true);
    this._setDisplaySelection(displayCaret, displayCaret);
    return next.real;
  }

  _preservedSegments(reconciled) {
    const delta = reconciled.insertedLength - (reconciled.realTo - reconciled.realFrom);
    const preserved = [];
    for (const segment of this._state.segments) {
      if (segment.rs < reconciled.realTo && segment.re > reconciled.realFrom) continue;
      const afterEdit = segment.rs >= reconciled.realTo
        && reconciled.insertedLength !== (reconciled.realTo - reconciled.realFrom);
      const rs = afterEdit ? segment.rs + delta : segment.rs;
      const re = afterEdit ? segment.re + delta : segment.re;
      if (rs < 0 || re > reconciled.real.length) continue;
      if (reconciled.real.slice(rs, re) !== segment.url) continue;
      preserved.push({ rs, re, url: segment.url });
    }
    return preserved;
  }

  _collapsedSetFor(real, paste) {
    const set = new Set(this._state.segments.map(segment => segment.url));
    const links = findLongLinks(real);
    if (paste) {
      for (const link of links) set.add(link.url);
      return set;
    }
    for (const link of links) {
      if (link.end < real.length && /\s/.test(real[link.end])) set.add(link.url);
    }
    return set;
  }

  _clamp(value, max) {
    const number = Number.isFinite(value) ? Math.trunc(value) : 0;
    return Math.max(0, Math.min(max, number));
  }

  _setDisplaySelection(start, end = start, direction = "none") {
    const length = this.textarea.value.length;
    const from = this._clamp(start, length);
    const to = Math.max(from, this._clamp(end, length));
    this._snapping = true;
    try {
      this.textarea.setSelectionRange(from, to, direction);
    } finally {
      this._snapping = false;
    }
  }

  snapSelection() {
    if (this._destroyed || this._snapping || !this._state.segments.length) return false;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    const snapped = this._folds.snapSelection(this._state, start, end);
    if (snapped.start === start && snapped.end === end) return false;
    this._setDisplaySelection(snapped.start, snapped.end,
      this.textarea.selectionDirection ?? "none");
    return true;
  }

  toRealOffset(displayOffset, end = false) {
    return this._folds.toReal(this._state, this._clamp(displayOffset, this._state.display.length), end);
  }

  toDisplayOffset(realOffset, end = false) {
    return this._folds.toDisplay(this._state, this._clamp(realOffset, this._state.real.length), end);
  }

  getRealSelection() {
    this.snapSelection();
    const start = this.toRealOffset(this.textarea.selectionStart ?? 0, false);
    const end = this.toRealOffset(this.textarea.selectionEnd ?? 0, true);
    return { start, end: Math.max(start, end) };
  }

  focusReal(realOffset = null) {
    const length = this._state.real.length;
    const at = Number.isFinite(realOffset) ? this._clamp(realOffset, length) : length;
    const display = this._folds.toDisplay(this._state, at, true);
    this._setDisplaySelection(display, display);
  }

  /** Collapse an uncollapsed long link ending exactly at the caret (for caption Enter). */
  collapseAtCaret() {
    if (this._destroyed) return false;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    if (start !== end) return false;
    const realCaret = this.toRealOffset(start, false);
    const links = findLongLinks(this._state.real);
    const candidate = links.find(link => link.end === realCaret);
    if (!candidate) return false;
    if (this._state.segments.some(segment => segment.url === candidate.url
      && segment.rs === candidate.start)) return false;
    const collapsed = new Set(this._state.segments.map(segment => segment.url));
    collapsed.add(candidate.url);
    const next = this._folds.fold(this._state.real, { collapsed });
    this._state = next;
    this.textarea.value = next.display;
    this.focusReal(realCaret);
    return true;
  }

  _handlePaste(event) {
    if (this._destroyed || event?.defaultPrevented || this._isReadOnly() || this._isComposing()) return;
    this._pasting = true;
    if (this._pasteTimer !== null) clearTimeout(this._pasteTimer);
    this._pasteTimer = setTimeout(() => {
      this._pasteTimer = null;
      this._pasting = false;
    }, 0);
    this._pasteTimer?.unref?.();
  }

  _handleInput(event) {
    if (this._destroyed || this._isComposing()) return;
    if (this._isReadOnly()) {
      this.textarea.value = this._state.display;
      return;
    }
    const nextDisplay = this.textarea.value;
    if (nextDisplay === this._state.display) return;
    const beforeReal = this._state.real;
    const reconciled = this._folds.reconcile(this._state, nextDisplay);
    const paste = this._pasting
      || event?.inputType === "insertFromPaste"
      || event?.inputType === "insertFromDrop";
    if (paste) {
      this._pasting = false;
      if (this._pasteTimer !== null) clearTimeout(this._pasteTimer);
      this._pasteTimer = null;
    }
    const preserved = paste ? [] : this._preservedSegments(reconciled);
    const collapsed = this._collapsedSetFor(reconciled.real, paste);
    const next = this._folds.fold(reconciled.real, { collapsed, explicit: preserved });
    this._state = next;
    const caret = this._clamp(reconciled.caret, next.real.length);
    if (this.textarea.value !== next.display) {
      this.textarea.value = next.display;
      const displayCaret = this._folds.toDisplay(next, caret, true);
      this._setDisplaySelection(displayCaret, displayCaret);
    }
    if (next.real !== beforeReal) {
      this._onChange?.({
        real: next.real,
        beforeReal,
        caret,
        atomic: false,
        paste,
        inputType: event?.inputType ?? null
      });
    }
  }

  _applyAtomic(newReal, caretReal, beforeReal) {
    const previousState = this._state;
    const beforeCaret = this._folds.toReal(
      previousState, this.textarea.selectionStart ?? 0, false
    );
    const collapsed = new Set(this._state.segments.map(segment => segment.url));
    const next = this._folds.fold(newReal, { collapsed });
    this._state = next;
    this.textarea.value = next.display;
    const caret = this._clamp(caretReal, next.real.length);
    const displayCaret = this._folds.toDisplay(next, caret, true);
    this._setDisplaySelection(displayCaret, displayCaret);
    this._onChange?.({
      real: next.real,
      beforeReal,
      beforeCaret,
      caret,
      atomic: true,
      paste: false,
      inputType: "delete"
    });
  }

  _overlapsSegment(start, end) {
    return this._state.segments.some(segment => start < segment.de && end > segment.ds);
  }

  _handleKeydown(event) {
    if (this._destroyed || this._isComposing() || this._isReadOnly()) return;
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = String(event.key ?? "");
    if (key === "Enter" && !event.defaultPrevented) {
      this.collapseAtCaret();
      return;
    }
    if (!this._state.segments.length) return;
    const segments = this._state.segments;

    if (key === "ArrowLeft" || key === "ArrowRight") {
      const start = this.textarea.selectionStart ?? 0;
      const end = this.textarea.selectionEnd ?? start;
      if (start !== end) return;
      const pos = start;
      if (key === "ArrowLeft") {
        const segment = segments.find(item => pos > item.ds && pos <= item.de);
        if (!segment) return;
        event.preventDefault();
        this._setDisplaySelection(segment.ds, segment.ds);
        return;
      }
      const segment = segments.find(item => pos >= item.ds && pos < item.de);
      if (!segment) return;
      event.preventDefault();
      this._setDisplaySelection(segment.de, segment.de);
      return;
    }

    if (key !== "Backspace" && key !== "Delete") return;
    this.snapSelection();
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    if (start !== end) {
      if (!this._overlapsSegment(start, end)) return;
      const realStart = this._folds.toReal(this._state, start, false);
      const realEnd = this._folds.toReal(this._state, end, true);
      if (realEnd <= realStart) return;
      event.preventDefault();
      const nextReal = this._state.real.slice(0, realStart) + this._state.real.slice(realEnd);
      this._applyAtomic(nextReal, realStart, this._state.real);
      return;
    }
    const pos = start;
    let segment = null;
    if (key === "Backspace") {
      segment = segments.find(item => pos > item.ds && pos <= item.de) ?? null;
    } else {
      segment = segments.find(item => pos >= item.ds && pos < item.de) ?? null;
    }
    if (!segment) return;
    event.preventDefault();
    const nextReal = this._state.real.slice(0, segment.rs) + this._state.real.slice(segment.re);
    this._applyAtomic(nextReal, segment.rs, this._state.real);
  }

  _realClipboardSelection() {
    this.snapSelection();
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    if (start === end) return null;
    const realStart = this._folds.toReal(this._state, start, false);
    const realEnd = this._folds.toReal(this._state, end, true);
    return { start, end, realStart, realEnd, text: this._state.real.slice(realStart, realEnd) };
  }

  _handleCopy(event) {
    if (this._destroyed || !this._state.segments.length) return;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    if (start === end || !this._overlapsSegment(start, end)) return;
    const selected = this._realClipboardSelection();
    if (!selected) return;
    const clipboard = event?.clipboardData;
    if (clipboard?.setData) {
      event.preventDefault();
      clipboard.setData("text/plain", selected.text);
    } else if (globalThis.navigator?.clipboard?.writeText) {
      event.preventDefault();
      void globalThis.navigator.clipboard.writeText(selected.text).catch(() => {});
    }
  }

  _handleCut(event) {
    if (this._destroyed || this._isReadOnly() || !this._state.segments.length) return;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;
    if (start === end || !this._overlapsSegment(start, end)) return;
    const selected = this._realClipboardSelection();
    if (!selected) return;
    const clipboard = event?.clipboardData;
    if (clipboard?.setData) {
      event.preventDefault();
      clipboard.setData("text/plain", selected.text);
    } else if (globalThis.navigator?.clipboard?.writeText) {
      event.preventDefault();
      void globalThis.navigator.clipboard.writeText(selected.text).catch(() => {});
    } else {
      return;
    }
    const nextReal = this._state.real.slice(0, selected.realStart)
      + this._state.real.slice(selected.realEnd);
    this._applyAtomic(nextReal, selected.realStart, this._state.real);
  }
}
