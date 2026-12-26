/**
 * In-place Markdown source surface for the note editor.
 *
 * A real `<textarea>` owns selection, native undo/redo, IME, copy/paste and caret
 * movement. A purely textual mirror sits behind it so Markdown source can be styled
 * (notably the first-line H1 title) without introducing an HTML document model. The
 * textarea text itself is transparent; only its caret/selection chrome remains visible.
 *
 * No user text is ever assigned through `innerHTML`. The mirror is built from text
 * nodes only. The surface never measures or resizes the card; T8/T10 own sizing.
 */

import { isOffsetInCodeOrComment, parseAtxHeading, parseDocument } from "../document/parse.mjs";
import { isDataImageUrl, standaloneImageLineInsertion } from "../image-url.mjs";
import { LinkFolds } from "./link-fold.mjs";

const MAX_MIRROR_LINES = 20000;
const PASTE_LARGE_CODE_POINTS = 500;

// The mirror and the transparent textarea must share exact glyph metrics. Any drift (most
// visibly a larger title line) makes the native caret/selection follow different line boxes
// than the visible text, which put the caret inside the H1 glyphs and made typing look broken.
const SOURCE_FONT_SIZE = "32px";
const SOURCE_LINE_HEIGHT = "48px";

let sequence = 0;

function nextId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) {
    try {
      return cryptoApi.randomUUID();
    } catch {
      // Fall through to the byte form below.
    }
  }
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  sequence += 1;
  return `${Date.now().toString(36)}-${sequence.toString(36)}`;
}

function style(element, values) {
  for (const [key, value] of Object.entries(values)) element.style[key] = value;
}

function isTextControl(element) {
  return element?.tagName === "TEXTAREA" || element?.tagName === "INPUT";
}

/**
 * @typedef {Object} SourceSelection
 * @property {number} start
 * @property {number} end
 * @property {string} direction
 */

export class SourceSurface {
  /**
   * @param {Object} [options]
   * @param {(event: {value: string, composing: boolean, inputType: string, data: string|null}) => void} [options.onInput]
   * @param {(selection: SourceSelection) => void} [options.onSelectionChange]
   * @param {() => void} [options.onCompositionStart]
   * @param {(value: string) => void} [options.onCompositionEnd]
   * @param {(event: {id: string, length: number}) => void} [options.onPaste]
   * @param {() => boolean} [options.allowImagePaste]
   * @param {(text: string) => string|null} [options.pasteImageMarkdown]
   * @param {(text: string) => Object|null} [options.imagePastePlan]
   * @param {(context: Object) => void} [options.beforeImagePaste]
   * @param {(context: Object) => void} [options.afterImagePaste]
   * @param {(warning: string) => void} [options.onImagePasteWarning]
   */
  constructor(options = {}) {
    this._options = options;
    this._parsed = null;
    this._composing = false;
    this._destroyed = false;
    this._mirrorValue = "";
    this._mirrorLines = [];
    this._mirrorTruncated = null;
    // A host that immediately reparses and calls updateParsed() can defer the input render so
    // one keystroke produces exactly one mirror rebuild instead of two.
    this._deferInputRender = options.deferInputRender === true;
    // Long image links are shown folded (`![](https://…)`) while every public method keeps
    // speaking real Markdown text and offsets. See link-fold.mjs.
    this._folds = new LinkFolds();
    this._state = this._folds.fold("");
    this._composeReal = null;
    this._lastSelection = { start: 0, end: 0, direction: "none" };

    this.root = document.createElement("div");
    this.root.className = "jn-source";
    this.root.style.position = "relative";
    this.root.style.display = "block";
    this.root.style.boxSizing = "border-box";
    this.root.style.fontSize = SOURCE_FONT_SIZE;
    this.root.style.lineHeight = SOURCE_LINE_HEIGHT;

    // In flow: the mirror owns the source height so the surface grows with its content
    // instead of becoming an internal scroll container. The textarea overlays it exactly.
    this.mirror = document.createElement("div");
    this.mirror.className = "jn-source-mirror";
    this.mirror.setAttribute("aria-hidden", "true");
    this.mirror.style.position = "relative";
    this.mirror.style.width = "100%";
    this.mirror.style.overflow = "hidden";
    this.mirror.style.pointerEvents = "none";
    this.mirror.style.boxSizing = "border-box";

    this.mirrorInner = document.createElement("div");
    this.mirrorInner.className = "jn-source-mirror-inner";
    this.mirrorInner.style.boxSizing = "border-box";
    this.mirrorInner.style.padding = "20px";
    this.mirrorInner.style.font = "inherit";
    this.mirrorInner.style.fontSize = SOURCE_FONT_SIZE;
    this.mirrorInner.style.lineHeight = SOURCE_LINE_HEIGHT;
    this.mirrorInner.style.whiteSpace = "pre-wrap";
    this.mirrorInner.style.overflowWrap = "anywhere";
    this.mirrorInner.style.transformOrigin = "top left";
    this.mirror.appendChild(this.mirrorInner);

    this.textarea = document.createElement("textarea");
    this.textarea.className = "jn-source-input";
    this.textarea.spellcheck = true;
    this.textarea.setAttribute("autocapitalize", "sentences");
    this.textarea.setAttribute("wrap", "soft");
    this.textarea.style.position = "absolute";
    this.textarea.style.inset = "0";
    this.textarea.style.width = "100%";
    this.textarea.style.height = "100%";
    this.textarea.style.boxSizing = "border-box";
    this.textarea.style.padding = "20px";
    this.textarea.style.margin = "0";
    this.textarea.style.border = "0";
    this.textarea.style.outline = "none";
    this.textarea.style.resize = "none";
    // No internal scrollbar: the note/card grows with the content and this overlay always
    // matches the mirror's full height.
    this.textarea.style.overflow = "hidden";
    this.textarea.style.background = "transparent";
    this.textarea.style.color = "transparent";
    // `color: transparent` also makes `currentColor` transparent; use the paper ink so a
    // visible caret still tracks the mirrored glyphs during normal typing.
    this.textarea.style.caretColor = "var(--jn-paper-ink, #3c2b19)";
    this.textarea.style.font = "inherit";
    this.textarea.style.fontSize = SOURCE_FONT_SIZE;
    this.textarea.style.fontWeight = "400";
    this.textarea.style.lineHeight = SOURCE_LINE_HEIGHT;
    this.textarea.style.whiteSpace = "pre-wrap";
    this.textarea.style.overflowWrap = "anywhere";
    this.textarea.style.tabSize = "4";

    this.root.append(this.mirror, this.textarea);

    this._onInput = this._handleInput.bind(this);
    this._onScroll = this._syncScroll.bind(this);
    this._onSelection = this._emitSelection.bind(this);
    this._onCompositionStart = this._handleCompositionStart.bind(this);
    this._onCompositionEnd = this._handleCompositionEnd.bind(this);
    this._onPaste = this._handlePaste.bind(this);
    this._onDocumentSelection = () => {
      if (isTextControl(document.activeElement) && document.activeElement === this.textarea) {
        this._emitSelection();
      }
    };

    this.textarea.addEventListener("input", this._onInput);
    this.textarea.addEventListener("scroll", this._onScroll, { passive: true });
    this.textarea.addEventListener("keyup", this._onSelection);
    this.textarea.addEventListener("click", this._onSelection);
    this.textarea.addEventListener("select", this._onSelection);
    this.textarea.addEventListener("compositionstart", this._onCompositionStart);
    this.textarea.addEventListener("compositionend", this._onCompositionEnd);
    this.textarea.addEventListener("paste", this._onPaste);
    document.addEventListener("selectionchange", this._onDocumentSelection);

    this._renderMirror();
  }

  // --- Lifecycle -------------------------------------------------------------------------

  mount(host) {
    if (!host || this._destroyed) return this;
    host.appendChild(this.root);
    return this;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.textarea.removeEventListener("input", this._onInput);
    this.textarea.removeEventListener("scroll", this._onScroll);
    this.textarea.removeEventListener("keyup", this._onSelection);
    this.textarea.removeEventListener("click", this._onSelection);
    this.textarea.removeEventListener("select", this._onSelection);
    this.textarea.removeEventListener("compositionstart", this._onCompositionStart);
    this.textarea.removeEventListener("compositionend", this._onCompositionEnd);
    this.textarea.removeEventListener("paste", this._onPaste);
    document.removeEventListener("selectionchange", this._onDocumentSelection);
    this.root.remove();
  }

  // --- Value and selection ---------------------------------------------------------------

  getValue() {
    return this._composing && this._composeReal !== null ? this._composeReal : this._state.real;
  }

  /**
   * @param {string} value
   * @param {{preserveSelection?: boolean}} [options]
   */
  setValue(value, { preserveSelection = true } = {}) {
    const next = String(value ?? "");
    if (next === this._state.real && this.textarea.value === this._state.display) {
      this._renderMirror();
      return this;
    }
    const before = this.getSelection();
    const start = preserveSelection ? before.start : 0;
    const end = preserveSelection ? before.end : 0;
    const direction = preserveSelection ? before.direction : "none";
    this._state = this._folds.fold(next);
    this._composeReal = null;
    this.textarea.value = this._state.display;
    const length = next.length;
    this._setRealSelection(Math.min(start, length), Math.min(end, length), direction);
    this._syncScroll();
    this._renderMirror();
    this._syncScroll();
    return this;
  }

  /** @returns {SourceSelection} */
  getSelection() {
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? 0;
    return {
      start: this._folds.toReal(this._state, start, false),
      end: this._folds.toReal(this._state, end, true),
      direction: this.textarea.selectionDirection ?? "none"
    };
  }

  setSelection(start, end = start, direction = "none") {
    const length = this._state.real.length;
    const from = Math.max(0, Math.min(length, Number.isFinite(start) ? start : 0));
    const to = Math.max(from, Math.min(length, Number.isFinite(end) ? end : from));
    this._setRealSelection(from, to, direction);
    this._emitSelection();
    return this;
  }

  /** Real-text offsets in, display-text selection out. A caret inside a link selects it all. */
  _setRealSelection(start, end, direction = "none") {
    const from = this._folds.toDisplay(this._state, start, false);
    const to = this._folds.toDisplay(this._state, end, true);
    this.textarea.setSelectionRange(from, Math.max(from, to), direction);
  }

  focus() {
    try {
      this.textarea.focus({ preventScroll: true });
    } catch {
      this.textarea.focus();
    }
    return this;
  }

  focusRange(start, end = start) {
    this.setSelection(start, end);
    this.focus();
    this.scrollToCaret();
    return this;
  }

  isFocused() {
    return document.activeElement === this.textarea;
  }

  isComposing() {
    return this._composing;
  }

  // --- Editing commands ------------------------------------------------------------------

  /**
   * Inserts text at the current selection. When the textarea is focused and the browser
   * supports it, `document.execCommand("insertText")` is used so the insertion becomes one
   * native undo step. `selectStart`/`selectEnd` are absolute offsets applied afterwards.
   *
   * @param {string} text
   * @param {{selectStart?: number, selectEnd?: number, native?: boolean}} [options]
   */
  insertText(text, { selectStart, selectEnd, native = true } = {}) {
    const value = String(text ?? "");
    const before = this.textarea.value;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? start;

    let inserted = false;
    if (native && this.isFocused() && typeof document.execCommand === "function") {
      try {
        inserted = document.execCommand("insertText", false, value) === true;
      } catch {
        inserted = false;
      }
    }

    if (!inserted) {
      this._replaceWithRange(start, end, value);
    } else if (this.textarea.value === before && value.length) {
      // Some implementations report success without changing the field.
      this._replaceWithRange(start, end, value);
    } else if (this._mirrorValue !== this.textarea.value) {
      this._handleInput({ inputType: "insertText", data: value });
    }

    if (selectStart !== undefined) {
      this.setSelection(selectStart, selectEnd === undefined ? selectStart : selectEnd);
      this.scrollToCaret();
    }
    return this;
  }

  /** Replaces an absolute range and publishes one input event. */
  replaceRange(start, end, text) {
    const from = this._folds.toDisplay(this._state, start, false);
    const to = this._folds.toDisplay(this._state, end, true);
    this._replaceWithRange(from, to, String(text ?? ""));
    return this;
  }

  _replaceWithRange(start, end, text) {
    const value = this.textarea.value;
    const from = Math.max(0, Math.min(value.length, Number.isFinite(start) ? start : 0));
    const to = Math.max(from, Math.min(value.length, Number.isFinite(end) ? end : from));
    if (typeof this.textarea.setRangeText === "function") {
      this.textarea.setRangeText(text, from, to, "end");
    } else {
      this.textarea.value = value.slice(0, from) + text + value.slice(to);
      this.textarea.selectionStart = this.textarea.selectionEnd = from + text.length;
    }
    this._dispatchInput(text);
  }

  _dispatchInput(text) {
    let event;
    const InputEventCtor = globalThis.InputEvent;
    if (typeof InputEventCtor === "function") {
      event = new InputEventCtor("input", {
        bubbles: true,
        inputType: "insertText",
        data: text
      });
    } else {
      event = new Event("input", { bubbles: true });
      try {
        Object.defineProperty(event, "inputType", { value: "insertText" });
        Object.defineProperty(event, "data", { value: text });
      } catch {
        // Exotic environments may not allow extending events; the listener only needs input.
      }
    }
    this.textarea.dispatchEvent(event);
  }

  // --- Styling and scroll ----------------------------------------------------------------

  /**
   * Applies title styling for the current parse. Only the title class/marker is updated;
   * the textarea itself is never rebuilt.
   *
   * @param {Object|null} parsed Result from `parseDocument`.
   */
  updateParsed(parsed) {
    this._parsed = parsed ?? null;
    this._renderMirror();
    this._syncScroll();
    return this;
  }

  scrollToCaret() {
    // The surface is not a scroll container; the card grows to fit the caret instead. Keep
    // any browser-initiated textarea scroll pinned at zero so the mirror never drifts.
    this._syncScroll();
    return this;
  }

  /**
   * Maps a viewport point (for example a read-mode double-click) to the nearest source
   * offset using the mirror's line boxes and character ranges.
   */
  caretOffsetFromPoint(clientX, clientY) {
    return this._folds.toReal(this._state, this._displayOffsetFromPoint(clientX, clientY), false);
  }

  _displayOffsetFromPoint(clientX, clientY) {
    const lines = [...this.mirrorInner.querySelectorAll(".jn-source-line")];
    if (!lines.length) return 0;

    let target = lines[lines.length - 1];
    let best = Infinity;
    for (const line of lines) {
      const rect = line.getBoundingClientRect?.();
      if (!rect) continue;
      const top = rect.top ?? 0;
      const bottom = rect.bottom ?? (top + (rect.height ?? 0));
      const distance = clientY < top ? top - clientY : (clientY > bottom ? clientY - bottom : 0);
      if (distance < best) {
        best = distance;
        target = line;
      }
    }

    const start = Number(target.dataset.start ?? 0);
    const text = target.textContent ?? "";
    if (!text.length) return start;

    // Prefer per-character Range boxes when the browser can measure them.
    if (typeof document.createRange === "function") {
      const walker = document.createTreeWalker(target, 4); // NodeFilter.SHOW_TEXT
      let offset = 0;
      let node = walker.nextNode();
      while (node) {
        const data = node.data ?? "";
        for (let index = 0; index < data.length; index += 1) {
          try {
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            const rect = range.getBoundingClientRect();
            if ((rect.width || rect.height) && clientX <= (rect.left ?? 0) + (rect.width ?? 0) / 2) {
              return start + offset;
            }
          } catch {
            // Detached or unmeasurable nodes fall through to the proportion below.
          }
          offset += 1;
        }
        node = walker.nextNode();
      }
    }

    const rect = target.getBoundingClientRect?.();
    const width = rect?.width ?? 0;
    if (!width) return start;
    const ratio = Math.max(0, Math.min(1, (clientX - (rect.left ?? 0)) / width));
    return start + Math.min(text.length, Math.round(text.length * ratio));
  }

  // --- Events ----------------------------------------------------------------------------

  /**
   * Converts the textarea's text back to real Markdown and, when the display no longer
   * matches the canonical fold (a link was completed, widened or removed), rewrites the
   * textarea. That rewrite only happens in those cases, so ordinary typing keeps the
   * browser's native undo stack. During IME composition the textarea is left alone.
   */
  _syncFromTextarea() {
    const typed = this.textarea.value;
    if (typed === this._state.display) return this._state.real;
    const { real, caret } = this._folds.reconcile(this._state, typed);
    if (this._composing) {
      this._composeReal = real;
      return real;
    }
    this._commitReal(real, caret);
    return real;
  }

  _commitReal(real, caret = null) {
    const state = this._folds.fold(real);
    this._state = state;
    this._composeReal = null;
    if (this.textarea.value !== state.display) {
      this.textarea.value = state.display;
      if (caret !== null) {
        const position = this._folds.toDisplay(state, Math.min(caret, real.length), true);
        this.textarea.setSelectionRange(position, position);
      }
    }
  }

  /** A caret or edge landing inside a folded link takes the whole link instead. */
  _snapSelection() {
    if (this._composing || !this._state.segments.length) return;
    const start = this.textarea.selectionStart ?? 0;
    const end = this.textarea.selectionEnd ?? 0;
    const snapped = this._folds.snapSelection(this._state, start, end);
    if (snapped.start === start && snapped.end === end) return;
    this.textarea.setSelectionRange(
      snapped.start, snapped.end, this.textarea.selectionDirection ?? "none"
    );
  }

  _handleInput(event) {
    const real = this._syncFromTextarea();
    // When the host will call updateParsed() synchronously from onInput, that path renders the
    // mirror once with the final parse. Otherwise keep the historical standalone behavior.
    if (!this._deferInputRender) {
      this._renderMirror();
      this._syncScroll();
    }
    const detail = {
      value: real,
      composing: this._composing,
      inputType: event?.inputType ?? "insertText",
      data: typeof event?.data === "string" ? event.data : null
    };
    this._options.onInput?.(detail);
    if (this._deferInputRender) this._syncScroll();
    this._emitSelection();
  }

  _emitSelection() {
    this._snapSelection();
    const selection = this.getSelection();
    const previous = this._lastSelection;
    if (previous.start === selection.start
        && previous.end === selection.end
        && previous.direction === selection.direction) return;
    this._lastSelection = selection;
    this._options.onSelectionChange?.({ ...selection });
  }

  _handleCompositionStart() {
    this._composing = true;
    // The mirror does not contain the IME candidate text yet. Hide it and reveal the
    // textarea's own (transparent-at-rest) text so the composing string and caret are
    // visible. The value and selection are left untouched.
    this.mirror.style.opacity = "0";
    this.textarea.style.color = "var(--jn-paper-ink, #3c2b19)";
    this._options.onCompositionStart?.();
  }

  _handleCompositionEnd() {
    this._composing = false;
    this.mirror.style.opacity = "1";
    this.textarea.style.color = "transparent";
    this._syncFromTextarea();
    this._renderMirror();
    this._syncScroll();
    this._options.onCompositionEnd?.(this._state.real);
    this._emitSelection();
  }

  _handlePaste(event) {
    if (event?.defaultPrevented) return;
    let text = "";
    try {
      text = event?.clipboardData?.getData?.("text/plain") ?? "";
    } catch {
      text = "";
    }
    if (!text) return;
    if (this._tryPasteImageMarkdown(event, text)) return;
    const length = Array.from(text).length;
    if (length < PASTE_LARGE_CODE_POINTS) return;
    // The event id is enough for activity; never retain or log the pasted text.
    this._options.onPaste?.({
      id: `paste-large:${nextId()}`,
      length
    });
  }

  _imagePastePlan(text) {
    if (typeof this._options.imagePastePlan === "function") {
      return this._options.imagePastePlan(text) ?? null;
    }
    const markdown = this._options.pasteImageMarkdown?.(text);
    return markdown ? { kind: "markdown", markdown } : null;
  }

  _pastedImageContext(markdown) {
    const value = this.getValue();
    const selection = this.getSelection();
    if (selection.start !== selection.end) return null;
    const caret = selection.start;
    const insertion = standaloneImageLineInsertion(value, caret, markdown);
    if (!insertion) return null;
    const parsed = this._parsed?.body === value ? this._parsed : parseDocument(value);
    if (isOffsetInCodeOrComment(parsed, caret)) return null;
    return {
      origin: "source",
      before: value,
      caret,
      insertion,
      markdownStart: caret + insertion.indexOf(markdown),
      beforeFocus: { kind: "source", start: caret, end: caret }
    };
  }

  _applyPastedImageContext(context) {
    if (!context) return false;
    this._options.beforeImagePaste?.(context);
    try {
      // The editor's scoped paste history owns undo/redo for automatic conversion; avoid a
      // second native browser history entry for the same insertion.
      this.insertText(context.insertion, { native: false });
    } finally {
      this._options.afterImagePaste?.(context);
    }
    return true;
  }

  /** Converts or probes a pasted image URL on an empty source line before native insertion. */
  _tryPasteImageMarkdown(event, text) {
    if (this._composing) return false;
    if (isDataImageUrl(text)) {
      const blockedPlan = this._imagePastePlan(text);
      if (blockedPlan?.kind === "blocked") {
        event.preventDefault();
        this._options.onImagePasteWarning?.(blockedPlan.warning ?? "");
        return true;
      }
    }
    if (this._options.allowImagePaste?.() !== true) return false;
    const plan = this._imagePastePlan(text);
    if (!plan) return false;
    if (plan.kind === "blocked") {
      event.preventDefault();
      this._options.onImagePasteWarning?.(plan.warning ?? "");
      return true;
    }
    if (plan.kind === "markdown") {
      const context = this._pastedImageContext(plan.markdown);
      if (!context) return false;
      event.preventDefault();
      this._applyPastedImageContext(context);
      return true;
    }
    if (plan.kind !== "probe") return false;
    const context = this._pastedImageContext(plan.markdownOnLoad);
    if (!context) return false;
    event.preventDefault();
    Promise.resolve(plan.promise).then(
      loaded => this._finishProbePaste(plan, context, loaded === true),
      () => this._finishProbePaste(plan, context, false)
    );
    return true;
  }

  _finishProbePaste(plan, context, loaded) {
    if (this._destroyed) return;
    const current = this.getValue();
    const selection = this.getSelection();
    const unchanged = current === context.before
      && selection.start === context.caret
      && selection.end === context.caret;
    const linkText = typeof plan.linkText === "string" && plan.linkText ? plan.linkText : plan.url;
    if (loaded && unchanged) {
      this._applyPastedImageContext(context);
      return;
    }
    if (loaded) {
      // Something changed while the image was loading. Only convert if the caret is still on
      // an eligible empty line; otherwise fall through to an ordinary link without touching
      // any text the user has typed meanwhile.
      const nextContext = selection.start === selection.end
        ? this._pastedImageContext(plan.markdownOnLoad)
        : null;
      if (nextContext) {
        this._applyPastedImageContext(nextContext);
        return;
      }
    }
    const offset = unchanged
      ? context.caret
      : Math.max(0, Math.min(current.length, context.caret));
    this.replaceRange(offset, offset, linkText);
  }

  _syncScroll() {
    // Textarea scrolling is deliberately suppressed (overflow: hidden): forcing 0 here also
    // stops the browser's caret-reveal scroll from clipping the mirror inside the card.
    if (this.textarea.scrollTop !== 0) this.textarea.scrollTop = 0;
    if (this.textarea.scrollLeft !== 0) this.textarea.scrollLeft = 0;
    this.mirrorInner.style.transform = "translate(0px, 0px)";
  }

  /**
   * Adds a line's text as text nodes, wrapping each folded link stub in a styling span.
   * The span only changes colour/background, never metrics, so the textarea still lines up.
   */
  _appendLineText(line, raw, offset, folds) {
    const end = offset + raw.length;
    const here = folds.filter(segment => segment.ds >= offset && segment.de <= end);
    if (!here.length) {
      line.textContent = raw;
      return;
    }
    let cursor = 0;
    for (const segment of here) {
      const from = segment.ds - offset;
      const to = segment.de - offset;
      if (from > cursor) line.appendChild(document.createTextNode(raw.slice(cursor, from)));
      const fold = document.createElement("span");
      fold.className = "jn-source-fold";
      fold.textContent = raw.slice(from, to);
      line.appendChild(fold);
      cursor = to;
    }
    if (cursor < raw.length) line.appendChild(document.createTextNode(raw.slice(cursor)));
  }

  _renderMirror() {
    if (this._destroyed) return;
    // The mirror shows the folded display text. While an IME is composing, the textarea's
    // own text is what is visible, so mirror that instead and skip link styling.
    const value = this._composing ? this.textarea.value : this._state.display;
    const folds = this._composing ? [] : this._state.segments;
    this._mirrorValue = value;
    const lines = value.split("\n");
    const limited = lines.length > MAX_MIRROR_LINES ? lines.slice(0, MAX_MIRROR_LINES) : lines;
    const titleLine = this._parsed?.title?.present === true;

    // Plain text and its caret use one native layout, including soft wraps at fractional zoom.
    const nativeText = this._composing || (!titleLine && !folds.length);
    this.mirror.style.opacity = nativeText ? "0" : "1";
    this.textarea.style.color = nativeText ? "var(--jn-paper-ink, #3c2b19)" : "transparent";

    if (this._mirrorTruncated) {
      this._mirrorTruncated.remove();
      this._mirrorTruncated = null;
    }
    while (this._mirrorLines.length > limited.length) {
      this._mirrorLines.pop()?.remove();
    }
    let offset = 0;
    for (let index = 0; index < limited.length; index += 1) {
      const raw = limited[index];
      let line = this._mirrorLines[index];
      if (!line) {
        line = document.createElement("div");
        line.className = "jn-source-line";
        line.style.display = "block";
        line.style.whiteSpace = "pre-wrap";
        line.style.overflowWrap = "anywhere";
        this._mirrorLines[index] = line;
        this.mirrorInner.appendChild(line);
      }
      const here = folds.length
        ? folds.filter(segment => segment.ds >= offset && segment.de <= offset + raw.length)
        : [];
      const title = index === 0 && titleLine;
      const signature = `${title ? 1 : 0}\u0000${raw}\u0000${
        here.map(segment => `${segment.ds}:${segment.de}`).join(",")
      }`;
      const startText = String(offset);
      if (line.dataset.start !== startText) line.dataset.start = startText;
      if (line.dataset.line !== String(index)) line.dataset.line = String(index);
      if (line.dataset.mirrorSignature !== signature) {
        line.dataset.mirrorSignature = signature;
        line.replaceChildren();
        line.style.minHeight = SOURCE_LINE_HEIGHT;
        if (title) {
          line.classList.add("jn-source-title");
          const atx = parseAtxHeading(raw);
          const marker = atx ? /^( {0,3}#{1,6})(?:[ \t]+)?/.exec(raw) : null;
          const markerText = marker ? marker[0] : "";
          const bodyText = raw.slice(markerText.length);
          if (markerText) {
            const span = document.createElement("span");
            span.className = "jn-source-title-marker";
            span.style.opacity = "0.45";
            span.textContent = markerText;
            line.appendChild(span);
          }
          if (bodyText) {
            const text = document.createElement("span");
            text.className = "jn-source-title-text";
            text.textContent = bodyText;
            line.appendChild(text);
          }
          line.style.fontSize = SOURCE_FONT_SIZE;
          line.style.lineHeight = SOURCE_LINE_HEIGHT;
          line.style.fontWeight = "400";
        } else {
          line.classList.remove("jn-source-title");
          line.style.fontSize = "";
          line.style.lineHeight = "";
          line.style.fontWeight = "";
          this._appendLineText(line, raw, offset, here);
        }
        line.classList.toggle("jn-source-line-empty", !raw);
      }
      offset += raw.length + 1;
    }

    if (lines.length > limited.length) {
      const rest = document.createElement("div");
      rest.className = "jn-source-line jn-source-line-truncated";
      rest.style.display = "block";
      rest.style.minHeight = SOURCE_LINE_HEIGHT;
      rest.textContent = "…";
      this.mirrorInner.appendChild(rest);
      this._mirrorTruncated = rest;
    }
    this._syncScroll();
  }
}

export const LARGE_PASTE_THRESHOLD = PASTE_LARGE_CODE_POINTS;
