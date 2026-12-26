/**
 * Visual photo/caption layer for the in-place note editor.
 *
 * This is deliberately not a second document state engine: the Markdown textarea in
 * `SourceSurface` remains the one source of truth, and every visual edit is translated by
 * `image-caption.mjs` into a minimal replacement applied through `SourceSurface`. Autosave,
 * drafts, leases, recovery, paste and the raw Markdown escape hatch stay owned by the
 * existing editor/session path. Images are plain Markdown sections from
 * `document/image-layout.mjs`; normal text between them stays editable in place and is never
 * rewritten by photo/caption operations.
 */

import { imageSections } from "../document/image-layout.mjs";
import { isOffsetInCodeOrComment, parseDocument } from "../document/parse.mjs";
import { isDataImageUrl, noteImagePath, standaloneImageLineInsertion } from "../image-url.mjs";
import { findLongLinks, shortenLongLinkText } from "../long-link.mjs";
import { LinkTextControl } from "./link-textarea.mjs";
import {
  finishCaption,
  removeImageKeepCaption,
  rejoinFollowingParagraph,
  setImageCaption,
  setImageLayout
} from "./image-caption.mjs";

const FALLBACKS = Object.freeze({
  "JN.Image.Inline": "Inline",
  "JN.Image.Left": "Left",
  "JN.Image.Right": "Right",
  "JN.Image.Layout": "Layout",
  "JN.Image.Caption": "Write a caption…",
  "JN.Image.CaptionHint": "This line becomes the image caption",
  "JN.Image.Remove": "Remove image",
  "JN.Image.Source": "Markdown",
  "JN.Image.Edit": "Edit caption"
});

const LAYOUT_KEYS = Object.freeze({
  inline: "JN.Image.Inline",
  left: "JN.Image.Left",
  right: "JN.Image.Right"
});

let sequence = 0;

function label(t, key) {
  let value = null;
  try {
    value = typeof t === "function" ? t(key) : null;
  } catch {
    value = null;
  }
  if (typeof value !== "string" || !value || value === key) return FALLBACKS[key] ?? key;
  return value;
}

function hasCaption(section) {
  return Boolean(section)
    && section.captionStart > section.end
    && section.captionEnd > section.captionStart;
}

function contentEndOf(section, body) {
  if (hasCaption(section)) return Math.min(section.captionEnd, body.length);
  return Math.min(section.end, body.length);
}

function altFromBody(body, section) {
  const line = String(body ?? "").slice(section.start, section.end);
  const match = /^!\[((?:\\.|[^\]\\])*)\]/.exec(line);
  if (!match) return "";
  return match[1]
    .replace(/\\([\\[\]])/g, "$1")
    .replace(/&quot;/g, "\"")
    .replace(/&amp;/g, "&");
}

function safeSource(src) {
  const value = String(src ?? "").trim();
  if (!value || value === "image-link-here") return null;
  return noteImagePath(value);
}

/**
 * Insert standalone image Markdown around a text selection/caret without deleting any text.
 * Surrounding paragraphs keep their exact characters; blank-line separators make the image
 * its own Markdown block.
 */
export function standaloneImageInsertionInText(text, start, end, markdown) {
  const value = String(text ?? "");
  const image = String(markdown ?? "");
  if (!image) return null;
  const from = Math.max(0, Math.min(value.length, Number.isFinite(start) ? Math.floor(start) : 0));
  const to = Math.max(from, Math.min(value.length, Number.isFinite(end) ? Math.floor(end) : from));
  const left = value.slice(0, to);
  const right = value.slice(to);
  const beforeBreak = !left ? "" : left.endsWith("\n\n") ? "" : left.endsWith("\n") ? "\n" : "\n\n";
  const afterBreak = !right ? "" : right.startsWith("\n\n") ? "" : right.startsWith("\n") ? "\n" : "\n\n";
  return left + beforeBreak + image + afterBreak + right;
}

function autoResize(textarea) {
  if (!textarea || !textarea.style) return false;
  const previous = textarea.style.height;
  textarea.style.height = "auto";
  const height = textarea.scrollHeight;
  if (Number.isFinite(height) && height > 0) {
    textarea.style.height = `${height}px`;
    return true;
  }
  // Hidden/zero-layout fields cannot be measured; keep the previous style and report failure so
  // callers do not clear their pending resize flag.
  textarea.style.height = previous;
  return false;
}

function appendPlainLinkText(parent, text) {
  const source = String(text ?? "");
  const links = findLongLinks(source);
  if (!links.length) {
    parent.appendChild(document.createTextNode(source));
    return;
  }
  let last = 0;
  for (const link of links) {
    if (link.start > last) parent.appendChild(document.createTextNode(source.slice(last, link.start)));
    parent.appendChild(document.createTextNode(shortenLongLinkText(link.url)));
    last = link.end;
  }
  if (last < source.length) parent.appendChild(document.createTextNode(source.slice(last)));
}

function appendInlineMarkdown(parent, text) {
  const pattern = /\*([^*\n]+)\*/g;
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    if (match.index > last) {
      appendPlainLinkText(parent, text.slice(last, match.index));
    }
    const open = document.createElement("span");
    open.className = "jn-image-caption-mark";
    open.textContent = "*";
    const em = document.createElement("em");
    const pieces = findLongLinks(match[1]);
    if (!pieces.length) {
      appendPlainLinkText(em, match[1]);
    } else {
      let cursor = 0;
      for (const link of pieces) {
        if (link.start > cursor) em.appendChild(document.createTextNode(match[1].slice(cursor, link.start)));
        em.appendChild(document.createTextNode(shortenLongLinkText(link.url)));
        cursor = link.end;
      }
      if (cursor < match[1].length) em.appendChild(document.createTextNode(match[1].slice(cursor)));
    }
    const close = document.createElement("span");
    close.className = "jn-image-caption-mark";
    close.textContent = "*";
    parent.append(open, em, close);
    last = pattern.lastIndex;
    match = pattern.exec(text);
  }
  if (last < text.length) appendPlainLinkText(parent, text.slice(last));
}

function buildCaptionPreview(text) {
  const fragment = document.createDocumentFragment();
  if (!text) return fragment;
  const lines = String(text).split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) fragment.appendChild(document.createTextNode("\n"));
    const line = lines[index];
    const heading = /^( {0,3})(#{1,6})([ \t]+)(.*)$/.exec(line);
    if (heading) {
      const mark = document.createElement("span");
      mark.className = "jn-image-caption-mark";
      mark.textContent = `${heading[1]}${heading[2]}${heading[3]}`;
      const head = document.createElement("span");
      head.className = "jn-image-caption-heading";
      head.dataset.level = String(heading[2].length);
      appendInlineMarkdown(head, heading[4]);
      fragment.append(mark, head);
    } else {
      appendInlineMarkdown(fragment, line);
    }
  }
  return fragment;
}

function makeGap(raw, { start, end, hasPrev, hasNext }) {
  const hasContent = /[^\n]/.test(raw);
  if (!hasContent) {
    return {
      start,
      end,
      raw,
      hasContent: false,
      prefix: raw,
      suffix: "",
      separatorPrefix: hasPrev ? "\n\n" : "",
      separatorSuffix: hasNext ? "\n\n" : "",
      display: ""
    };
  }
  const leading = (raw.match(/^\n*/) ?? [""])[0];
  const rest = raw.slice(leading.length);
  const trailing = (rest.match(/\n*$/) ?? [""])[0];
  const display = rest.slice(0, rest.length - trailing.length);
  return {
    start,
    end,
    raw,
    hasContent: true,
    prefix: leading,
    suffix: trailing,
    separatorPrefix: leading,
    separatorSuffix: trailing,
    display
  };
}

function splitGaps(body, sections) {
  const gaps = [];
  let cursor = 0;
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index];
    const start = Math.min(cursor, body.length);
    const end = Math.max(start, Math.min(section.start, body.length));
    gaps.push(makeGap(body.slice(start, end), {
      start, end, hasPrev: index > 0, hasNext: true
    }));
    cursor = Math.max(end, contentEndOf(section, body));
  }
  const start = Math.min(cursor, body.length);
  gaps.push(makeGap(body.slice(start), {
    start, end: body.length, hasPrev: sections.length > 0, hasNext: false
  }));
  return gaps;
}

export class ImageEditor {
  constructor({
    t, onBodyChange, pasteImageMarkdown = null, imagePastePlan = null,
    beforeImagePaste = null, afterImagePaste = null, onImagePasteWarning = null,
    onEditHistory = null
  } = {}) {
    this._t = typeof t === "function" ? t : null;
    this._onBodyChange = typeof onBodyChange === "function" ? onBodyChange : null;
    this._pasteImageMarkdown = typeof pasteImageMarkdown === "function"
      ? pasteImageMarkdown : null;
    this._imagePastePlan = typeof imagePastePlan === "function" ? imagePastePlan : null;
    this._beforeImagePaste = typeof beforeImagePaste === "function" ? beforeImagePaste : null;
    this._afterImagePaste = typeof afterImagePaste === "function" ? afterImagePaste : null;
    this._onImagePasteWarning = typeof onImagePasteWarning === "function"
      ? onImagePasteWarning : null;
    this._onEditHistory = typeof onEditHistory === "function" ? onEditHistory : null;
    this._body = "";
    this._sections = [];
    this._gaps = [];
    this._blocks = [];
    this._readOnly = false;
    this._composing = false;
    this._composingElement = null;
    this._selectedImage = null;
    this._hasImages = false;
    this._hasEditableImages = false;
    sequence += 1;
    this._idPrefix = `jn-image-${sequence}`;
    this._root = document.createElement("div");
    this._root.className = "jn-visual-editor";
    this._root.dataset.jnVisualEditor = "true";
    this._destroyed = false;
    this._resizing = false;
    this._resizeObserver = null;
    this._lastWidth = this._rootWidth();
    this._onWindowResize = () => {
      if (this._destroyed) return;
      this._remeasureAll();
    };
    this._onRootResize = entries => {
      if (this._destroyed) return;
      const entry = Array.isArray(entries) ? entries[0] : null;
      const width = Number.isFinite(entry?.contentRect?.width)
        ? entry.contentRect.width : this._rootWidth();
      this._syncResizeWidth(width);
    };
    const ResizeObserverCtor = globalThis.ResizeObserver
      ?? globalThis.window?.ResizeObserver;
    if (typeof ResizeObserverCtor === "function") {
      try {
        this._resizeObserver = new ResizeObserverCtor(this._onRootResize);
        this._resizeObserver.observe(this._root);
      } catch {
        this._resizeObserver = null;
      }
    }
    globalThis.window?.addEventListener?.("resize", this._onWindowResize);
  }

  get root() {
    return this._root;
  }

  get hasImages() {
    return this._hasImages;
  }

  get hasEditableImages() {
    return this._hasEditableImages;
  }

  isComposing() {
    return this._composing;
  }

  setVisible(visible) {
    const nextHidden = !visible;
    if (this._destroyed) {
      this._root.hidden = nextHidden;
      return;
    }
    const wasHidden = this._root.hidden;
    this._root.hidden = nextHidden;
    if (nextHidden) return;
    if (wasHidden || this._gaps.some(gap => gap.needsResize)
        || this._blocks.some(block => block.needsResize)) {
      this._remeasureAll();
    }
  }

  _rootWidth() {
    const rect = this._root?.getBoundingClientRect?.();
    if (rect && Number.isFinite(rect.width) && rect.width > 0) return rect.width;
    const clientWidth = this._root?.clientWidth;
    if (Number.isFinite(clientWidth) && clientWidth > 0) return clientWidth;
    return Number.isFinite(rect?.width) ? rect.width : 0;
  }

  _sameWidth(a, b) {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.5;
  }

  _syncResizeWidth(width = this._rootWidth()) {
    if (this._destroyed || this._root?.hidden || this._resizing) return;
    if (!Number.isFinite(width) || this._sameWidth(this._lastWidth, width)) return;
    this._remeasureAll(width);
  }

  _remeasureAll(width = this._rootWidth()) {
    if (this._destroyed || this._root?.hidden || this._resizing) return;
    this._resizing = true;
    try {
      this._lastWidth = width;
      for (const gap of this._gaps) {
        gap.needsResize = !autoResize(gap.element);
      }
      for (const block of this._blocks) {
        block.needsResize = !autoResize(block.input);
      }
    } finally {
      this._resizing = false;
    }
  }

  setReadOnly(readOnly) {
    this._readOnly = readOnly === true;
    for (const gap of this._gaps) gap.element.readOnly = this._readOnly;
    for (const block of this._blocks) {
      block.input.readOnly = this._readOnly;
      block.removeButton.disabled = this._readOnly;
      for (const button of block.layoutButtons.values()) button.disabled = this._readOnly;
    }
  }

  _destroyLinkText() {
    for (const gap of this._gaps) gap.linkText?.destroy?.();
    for (const block of this._blocks) block.linkText?.destroy?.();
  }

  destroy() {
    this._destroyed = true;
    this._destroyLinkText();
    try {
      this._resizeObserver?.disconnect?.();
    } catch {
      // Constrained environments may not implement disconnect.
    }
    this._resizeObserver = null;
    globalThis.window?.removeEventListener?.("resize", this._onWindowResize);
    this._resizing = false;
    this._lastWidth = null;
    this._root.replaceChildren();
    this._gaps = [];
    this._blocks = [];
    this._body = "";
    this._sections = [];
    this._hasImages = false;
    this._hasEditableImages = false;
    this._composing = false;
    this._composingElement = null;
    this._selectedImage = null;
  }

  // --- Synchronisation -------------------------------------------------------------------

  /**
   * Applies the latest Markdown body. Existing controls are patched in place so typing,
   * caret and IME stay with the same element; only a changed image count rebuilds the tree.
   * Returns whether the body contains at least one standalone image section.
   */
  update(body, { readOnly = this._readOnly, focus = null, parsed = null } = {}) {
    const next = String(body ?? "");
    const sections = imageSections(next, { parsed });
    this._body = next;
    this._sections = sections;
    this._hasImages = sections.length > 0;
    this._hasEditableImages = sections.some(section => safeSource(section.src) !== null);
    this._readOnly = readOnly === true;

    if (!sections.length) {
      this._root.replaceChildren();
      this._gaps = [];
      this._blocks = [];
      return false;
    }

    const gaps = splitGaps(next, sections);
    const structureChanged = sections.length !== this._blocks.length
      || this._gaps.length !== gaps.length
      || !this._root.childElementCount;
    const active = focus ? null : this._activeDescriptor();

    if (structureChanged) {
      this._rebuild(next, sections, gaps);
    } else {
      this._patchGaps(gaps);
      this._patchBlocks(next, sections);
    }

    this.setReadOnly(this._readOnly);
    if (focus) this._focusDescriptor(focus);
    else if (active) this._focusDescriptor(active);
    this._syncResizeWidth();
    return true;
  }

  _activeDescriptor() {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active) return null;
    for (let index = 0; index < this._gaps.length; index += 1) {
      const gap = this._gaps[index];
      if (gap.element === active) {
        const offset = gap.linkText
          ? gap.linkText.toRealOffset(active.selectionStart ?? 0, false)
          : (active.selectionStart ?? 0);
        return { kind: "gap", index, offset };
      }
    }
    for (let index = 0; index < this._blocks.length; index += 1) {
      const block = this._blocks[index];
      if (block.input === active) {
        const offset = block.linkText
          ? block.linkText.toRealOffset(active.selectionStart ?? 0, false)
          : (active.selectionStart ?? 0);
        return { kind: "caption", index, offset };
      }
      if (block.figure === active) return { kind: "image", index };
    }
    return null;
  }

  /** Snapshot the focused visual gap/caption/image for scoped editor history. */
  activeFocus() {
    return this._activeDescriptor();
  }

  /**
   * Plan a standalone image insertion at the active visual gap caret while keeping the
   * gap's surrounding text and all captions/images intact. Returns null when focus is not
   * a gap; callers may then use their normal append fallback.
   */
  insertStandaloneImageAtActiveGap(markdown) {
    if (this._readOnly) return null;
    const desc = this._activeDescriptor();
    if (!desc || desc.kind !== "gap") return null;
    const gap = this._gaps[desc.index];
    const element = gap?.element;
    if (!gap || !element) return null;
    const controller = gap.linkText ?? null;
    const value = String(controller ? controller.getReal() : (element.value ?? ""));
    const selection = controller ? controller.getRealSelection() : null;
    const start = selection
      ? selection.start
      : (Number.isFinite(element.selectionStart) ? element.selectionStart : desc.offset);
    const end = selection
      ? selection.end
      : (Number.isFinite(element.selectionEnd) ? element.selectionEnd : start);
    const nextValue = standaloneImageInsertionInText(value, start, end, markdown);
    if (!nextValue || nextValue === value) return null;
    let rawNext;
    if (gap.hasContent) rawNext = gap.prefix + nextValue + gap.suffix;
    else if (nextValue === "") rawNext = gap.raw;
    else rawNext = gap.separatorPrefix + nextValue + gap.separatorSuffix;
    const nextBody = this._body.slice(0, gap.start) + rawNext + this._body.slice(gap.end);
    if (nextBody === this._body) return null;
    const safeEnd = Math.max(0, Math.min(value.length,
      Number.isFinite(end) ? Math.floor(end) : Math.max(0, Math.floor(start))));
    const leftText = value.slice(0, safeEnd);
    const focus = leftText.trim() !== ""
      ? {
          kind: "body",
          offset: gap.hasContent ? gap.start + gap.prefix.length + safeEnd : gap.start
        }
      : { kind: "gap", index: desc.index + 1, offset: 0 };
    return { body: nextBody, focus };
  }

  _patchGaps(gaps) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    for (let index = 0; index < gaps.length; index += 1) {
      const data = gaps[index];
      const entry = this._gaps[index];
      const controller = entry.linkText ?? null;
      const real = controller ? controller.getReal() : entry.element.value;
      const pendingTrailingNewlines = active === entry.element
        && real !== data.display
        && real.replace(/\n+$/g, "") === data.display;
      const pendingLeadingNewlines = active === entry.element
        && real !== data.display
        && real.startsWith("\n")
        && real.replace(/^\n+/g, "") === data.display;
      entry.start = data.start;
      entry.end = data.end;
      entry.raw = data.raw;
      entry.hasContent = data.hasContent;
      entry.display = data.display;
      if (!pendingTrailingNewlines) {
        entry.prefix = data.prefix;
        entry.suffix = data.suffix;
        entry.separatorPrefix = data.separatorPrefix;
        entry.separatorSuffix = data.separatorSuffix;
      }
      let valueChanged = false;
      if (!pendingTrailingNewlines && !pendingLeadingNewlines && real !== data.display) {
        if (controller) controller.setReal(data.display, { collapse: "all" });
        else entry.element.value = data.display;
        valueChanged = true;
      }
      entry.element.dataset.gapIndex = String(index);
      entry.element.dataset.start = String(data.start);
      entry.element.dataset.end = String(data.end);
      if (valueChanged || entry.needsResize || active === entry.element) {
        entry.needsResize = !autoResize(entry.element);
      }
    }
  }

  _patchBlocks(body, sections) {
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index];
      const block = this._blocks[index];
      const layout = section.layout ?? "inline";
      block.root.dataset.layout = layout;
      block.root.classList.remove("layout-inline", "layout-left", "layout-right");
      block.root.classList.add(`layout-${layout}`);
      for (const [name, button] of block.layoutButtons) {
        button.setAttribute("aria-pressed", String(name === layout));
        button.classList.toggle("is-active", name === layout);
      }

      const src = safeSource(section.src);
      const alt = altFromBody(body, section);
      if (block.src !== (src ?? "")) {
        block.src = src ?? "";
        this._fillPhoto(block, src, alt);
      } else if (block.img && block.img.alt !== alt) {
        block.img.alt = alt;
      }

      const caption = section.captionEnd > section.captionStart
        ? body.slice(section.captionStart, section.captionEnd) : "";
      const captionChanged = caption !== block.captionText;
      block.captionText = caption;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const controller = block.linkText ?? null;
      const real = controller ? controller.getReal() : block.input.value;
      const pendingSoftLine = active === block.input
        && real !== caption
        && real.replace(/\n+$/g, "") === caption;
      let valueChanged = false;
      if (real !== caption && !pendingSoftLine) {
        if (controller) controller.setReal(caption, { collapse: "all" });
        else block.input.value = caption;
        valueChanged = true;
      }
      if (captionChanged) block.preview.replaceChildren(buildCaptionPreview(caption));
      this._refreshCaptionView(block, this._isEditingCaption(block));
      if (captionChanged || valueChanged || block.needsResize || active === block.input) {
        block.needsResize = !autoResize(block.input);
      }
    }
  }

  _rebuild(body, sections, gaps) {
    this._destroyLinkText();
    this._root.replaceChildren();
    this._gaps = [];
    this._blocks = [];
    this._selectedImage = null;
    for (let index = 0; index < gaps.length; index += 1) {
      const data = gaps[index];
      if (index < sections.length) {
        const gap = this._createGap(index, data);
        this._root.appendChild(gap.wrapper);
        this._gaps.push(gap);
        const section = sections[index];
        const block = this._createBlock(index, section, body);
        this._root.appendChild(block.root);
        this._blocks.push(block);
      } else {
        const gap = this._createGap(index, data);
        this._root.appendChild(gap.wrapper);
        this._gaps.push(gap);
      }
    }
    this.setReadOnly(this._readOnly);
    this._patchGaps(gaps);
    this._patchBlocks(body, sections);
  }

  _createGap(index, data) {
    const wrapper = document.createElement("div");
    wrapper.className = "jn-image-text-wrap";
    const element = document.createElement("textarea");
    element.className = "jn-image-text";
    element.rows = 1;
    element.spellcheck = true;
    element.setAttribute("wrap", "soft");
    element.setAttribute("aria-label", "Note text");
    element.dataset.gapIndex = String(index);
    element.value = data.display;
    element.addEventListener("keydown", event => this._onGapKeydown(index, element, event));
    element.addEventListener("paste", event => this._onGapPaste(index, element, event));
    element.addEventListener("compositionstart", () => this._beginComposition(element));
    element.addEventListener("compositionend", () => {
      this._endComposition(element);
      const gap = this._gaps[index];
      gap?.linkText?.syncFromTextarea({ collapse: "preserve" });
      this._syncGap(index, element);
    });
    element.addEventListener("blur", () => this._onGapBlur(index, element));
    wrapper.appendChild(element);
    const gap = {
      wrapper,
      element,
      linkText: null,
      start: data.start,
      end: data.end,
      raw: data.raw,
      hasContent: data.hasContent,
      prefix: data.prefix,
      suffix: data.suffix,
      separatorPrefix: data.separatorPrefix,
      separatorSuffix: data.separatorSuffix,
      display: data.display,
      needsResize: true
    };
    const linkText = new LinkTextControl(element, {
      isComposing: () => this._composing,
      isReadOnly: () => this._readOnly,
      onChange: payload => this._onGapLinkInput(index, gap, element, payload)
    });
    linkText.setReal(data.display, { collapse: "all" });
    gap.linkText = linkText;
    return gap;
  }

  _createBlock(index, section, body) {
    const root = document.createElement("div");
    const layout = section.layout ?? "inline";
    root.className = `jn-image-media layout-${layout}`;
    root.dataset.imageIndex = String(index);
    root.dataset.layout = layout;

    const figure = document.createElement("figure");
    figure.className = "jn-image-frame";
    figure.dataset.jnImageFigure = "true";
    figure.dataset.selected = "false";
    figure.tabIndex = 0;
    figure.setAttribute("role", "group");

    const img = document.createElement("img");
    img.className = "jn-image-photo";
    img.draggable = false;
    img.setAttribute("draggable", "false");
    const src = safeSource(section.src);
    const alt = altFromBody(body, section);
    figure.setAttribute("aria-label", alt || label(this._t, "JN.Image.Edit"));

    const captionWrap = document.createElement("div");
    captionWrap.className = "jn-image-caption";
    captionWrap.dataset.view = "edit";
    const tipId = `${this._idPrefix}-caption-tip-${index}`;
    captionWrap.setAttribute("aria-describedby", tipId);

    const tooltip = document.createElement("p");
    tooltip.className = "jn-image-caption-tip";
    tooltip.id = tipId;
    tooltip.setAttribute("role", "tooltip");
    tooltip.setAttribute("aria-hidden", "true");
    tooltip.textContent = label(this._t, "JN.Image.CaptionHint");

    const preview = document.createElement("div");
    preview.className = "jn-image-caption-preview";
    preview.setAttribute("aria-hidden", "true");

    const input = document.createElement("textarea");
    input.className = "jn-image-caption-input";
    input.rows = 1;
    input.spellcheck = true;
    input.setAttribute("wrap", "soft");
    input.placeholder = label(this._t, "JN.Image.Caption");
    input.setAttribute("aria-label", label(this._t, "JN.Image.Caption"));
    input.setAttribute("aria-describedby", tipId);
    captionWrap.append(tooltip, preview, input);

    const tools = document.createElement("div");
    tools.className = "jn-image-tools";

    const layoutGroup = document.createElement("div");
    layoutGroup.className = "jn-image-layout";
    layoutGroup.setAttribute("role", "group");
    layoutGroup.setAttribute("aria-label", label(this._t, "JN.Image.Layout"));
    const layoutButtons = new Map();
    for (const name of ["inline", "left", "right"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "jn-image-layout-btn";
      button.dataset.layout = name;
      button.dataset.jnImageAction = `layout-${name}`;
      button.textContent = label(this._t, LAYOUT_KEYS[name]);
      button.setAttribute("aria-pressed", String(name === layout));
      button.addEventListener("mousedown", event => event.preventDefault());
      button.addEventListener("click", () => this._applyLayout(index, name));
      layoutButtons.set(name, button);
      layoutGroup.appendChild(button);
    }

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "jn-image-remove-btn";
    removeButton.dataset.jnImageAction = "remove";
    removeButton.textContent = label(this._t, "JN.Image.Remove");
    removeButton.addEventListener("click", () => this._removeImage(index));

    tools.append(layoutGroup, removeButton);
    root.append(figure, captionWrap, tools);

    const block = {
      root,
      figure,
      img,
      placeholder: null,
      captionWrap,
      preview,
      input,
      tooltip,
      removeButton,
      layoutButtons,
      captionText: "",
      src: src ?? "",
      needsResize: true,
      hover: false,
      focus: false
    };
    this._fillPhoto(block, src, alt);
    this._bindBlock(index, block);
    block.linkText = new LinkTextControl(input, {
      isComposing: () => this._composing,
      isReadOnly: () => this._readOnly,
      onChange: payload => this._onCaptionLinkInput(index, block, input, payload)
    });
    return block;
  }

  _fillPhoto(block, src, alt) {
    const existing = block.figure.querySelector(".jn-image-photo, .jn-image-placeholder");
    existing?.remove();
    if (src) {
      const img = document.createElement("img");
      img.className = "jn-image-photo";
      img.draggable = false;
      img.setAttribute("draggable", "false");
      img.alt = alt;
      img.src = src;
      block.img = img;
      block.placeholder = null;
      block.figure.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "jn-image-placeholder";
      placeholder.setAttribute("role", "img");
      placeholder.textContent = alt || "Image";
      block.img = null;
      block.placeholder = placeholder;
      block.figure.appendChild(placeholder);
    }
  }

  _bindBlock(index, block) {
    const { figure, root, captionWrap, input, preview } = block;
    figure.addEventListener("keydown", event => {
      if (event.isComposing || this._composing || this._readOnly) return;
      if (event.key === "Delete") {
        event.preventDefault();
        this._removeImage(index);
      } else if (event.key === "Backspace") {
        event.preventDefault();
      }
    });
    figure.addEventListener("click", event => {
      event.stopPropagation();
      this._selectImage(index);
    });

    captionWrap.addEventListener("mouseenter", () => {
      block.hover = true;
      this._updateTooltip(block);
    });
    captionWrap.addEventListener("mouseleave", () => {
      block.hover = false;
      this._updateTooltip(block);
    });
    captionWrap.addEventListener("focusin", () => {
      block.focus = true;
      this._setCaptionEditing(block, true);
      this._updateTooltip(block);
    });
    captionWrap.addEventListener("focusout", event => {
      if (event.relatedTarget && captionWrap.contains(event.relatedTarget)) return;
      block.focus = false;
      this._setCaptionEditing(block, false);
      this._updateTooltip(block);
    });
    captionWrap.addEventListener("click", event => {
      if (event.target === input) return;
      if (event.target.closest?.("button, a, input, select, textarea")) return;
      this.focusCaption(index, block.linkText ? block.linkText.getReal().length : input.value.length);
    });
    preview.addEventListener("click", event => {
      event.stopPropagation();
      this.focusCaption(index, block.linkText ? block.linkText.getReal().length : input.value.length);
    });

    input.addEventListener("keydown", event => this._onCaptionKeydown(index, input, event));
    input.addEventListener("paste", event => {
      if (this._readOnly || this._composing || event?.isComposing || event?.defaultPrevented) return;
      let text = "";
      try { text = event?.clipboardData?.getData?.("text/plain") ?? ""; } catch { text = ""; }
      if (!isDataImageUrl(text)) return;
      const plan = this._planImagePaste(text);
      if (plan?.kind !== "blocked") return;
      event.preventDefault();
      this._onImagePasteWarning?.(plan.warning ?? "");
    });
    input.addEventListener("compositionstart", () => this._beginComposition(input));
    input.addEventListener("compositionend", () => {
      this._endComposition(input);
      block.linkText?.syncFromTextarea({ collapse: "preserve" });
      this._syncCaption(index, input, { fromInput: true });
    });

    root.addEventListener("click", event => {
      if (event.defaultPrevented) return;
      if (event.target.closest?.("button, textarea, input, a, select, label, .jn-image-frame")) return;
      if (root.dataset.layout === "left" || root.dataset.layout === "right") {
        this.focusCaption(index, block.linkText ? block.linkText.getReal().length : input.value.length);
      }
    });
  }

  _isEditingCaption(block) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    return active === block.input || block.captionWrap.classList.contains("is-editing");
  }

  _refreshCaptionView(block, editing) {
    const editingNow = editing === true;
    block.captionWrap.classList.toggle("is-editing", editingNow);
    const showEdit = editingNow || !block.captionText;
    block.captionWrap.dataset.view = showEdit ? "edit" : "preview";
  }

  _setCaptionEditing(block, editing) {
    const real = block.linkText ? block.linkText.getReal() : block.input.value;
    if (!editing
        && real !== block.captionText
        && real.replace(/\n+$/g, "") === block.captionText) {
      if (block.linkText) block.linkText.setReal(block.captionText, { collapse: "preserve" });
      else block.input.value = block.captionText;
    }
    this._refreshCaptionView(block, editing);
    if (editing) autoResize(block.input);
  }

  _updateTooltip(block) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const show = block.hover || block.focus || active === block.input;
    block.tooltip.classList.toggle("is-visible", show);
    block.tooltip.setAttribute("aria-hidden", show ? "false" : "true");
  }

  _selectImage(index) {
    this._selectedImage = index;
    for (let cursor = 0; cursor < this._blocks.length; cursor += 1) {
      const block = this._blocks[cursor];
      const selected = cursor === index;
      block.figure.classList.toggle("selected", selected);
      block.figure.dataset.selected = String(selected);
    }
    const block = this._blocks[index];
    if (!block) return;
    try {
      block.figure.focus({ preventScroll: true });
    } catch {
      try { block.figure.focus(); } catch { /* detached or constrained */ }
    }
  }

  focusCaption(index, offset = null) {
    const block = this._blocks[index];
    if (!block) return false;
    block.focus = true;
    this._setCaptionEditing(block, true);
    try {
      block.input.focus({ preventScroll: true });
    } catch {
      try { block.input.focus(); } catch { /* constrained */ }
    }
    if (block.linkText) {
      block.linkText.focusReal(Number.isFinite(offset) ? offset : null);
    } else {
      const length = block.input.value.length;
      const at = Number.isFinite(offset) ? Math.max(0, Math.min(length, offset)) : length;
      try { block.input.setSelectionRange(at, at); } catch { /* constrained */ }
    }
    autoResize(block.input);
    this._updateTooltip(block);
    return true;
  }

  // --- Body changes ----------------------------------------------------------------------

  _apply(nextBody, focus = null) {
    if (typeof nextBody !== "string" || nextBody === this._body) {
      if (focus) this._focusDescriptor(focus);
      return false;
    }
    let applied = false;
    if (this._onBodyChange) {
      applied = this._onBodyChange({ body: nextBody, focus }) === true;
    }
    if (!applied) this.update(nextBody, { readOnly: this._readOnly, focus });
    return true;
  }

  _onGapBlur(index, element) {
    const gap = this._gaps[index];
    if (!gap) return;
    const real = gap.linkText ? gap.linkText.getReal() : element.value;
    if (real.startsWith("\n")
        && real !== gap.display
        && real.replace(/^\n+/g, "") === gap.display) {
      if (gap.linkText) gap.linkText.setReal(gap.display, { collapse: "preserve" });
      else element.value = gap.display;
      autoResize(element);
    }
  }

  _onGapLinkInput(index, gap, element, payload) {
    if (this._readOnly) return;
    const beforeBody = this._body;
    const beforeFocus = payload.atomic
      ? { kind: "gap", index, offset: payload.beforeCaret }
      : null;
    this._syncGap(index, element, null);
    if (payload.atomic && this._body !== beforeBody) {
      this._onEditHistory?.({
        before: beforeBody,
        after: this._body,
        beforeFocus,
        afterFocus: { kind: "gap", index, offset: payload.caret }
      });
    }
  }

  _onCaptionLinkInput(index, block, input, payload) {
    if (this._readOnly) return;
    const beforeBody = this._body;
    const beforeFocus = payload.atomic
      ? { kind: "caption", index, offset: payload.beforeCaret }
      : null;
    this._syncCaption(index, input, { fromInput: true });
    if (payload.atomic && this._body !== beforeBody) {
      this._onEditHistory?.({
        before: beforeBody,
        after: this._body,
        beforeFocus,
        afterFocus: { kind: "caption", index, offset: payload.caret }
      });
    }
  }

  _syncGap(index, element, focus = null) {
    const gap = this._gaps[index];
    if (!gap) return;
    const controller = gap.linkText ?? null;
    if (this._readOnly) {
      if (controller) {
        if (controller.getReal() !== gap.display) controller.setReal(gap.display, { collapse: "preserve" });
      } else if (element.value !== gap.display) {
        element.value = gap.display;
      }
      return;
    }
    const real = controller ? controller.getReal() : element.value;
    let rawNext;
    if (gap.hasContent) {
      rawNext = gap.prefix + real + gap.suffix;
    } else if (real === "") {
      rawNext = gap.raw;
    } else {
      rawNext = gap.separatorPrefix + real + gap.separatorSuffix;
    }
    const next = this._body.slice(0, gap.start) + rawNext + this._body.slice(gap.end);
    if (next === this._body) {
      autoResize(element);
      return;
    }
    this._apply(next, focus);
    autoResize(element);
  }

  _planImagePaste(text) {
    if (this._imagePastePlan) return this._imagePastePlan(text) ?? null;
    const markdown = this._pasteImageMarkdown?.(text);
    return markdown ? { kind: "markdown", markdown } : null;
  }

  _applyGapImagePaste(index, element, insertion, start, end) {
    const gap = this._gaps[index];
    const controller = gap?.linkText ?? null;
    const afterFocus = { kind: "gap", index: index + 1, offset: 0 };
    const context = {
      origin: "visual",
      before: this._body,
      beforeFocus: { kind: "gap", index, offset: start },
      afterFocus
    };
    this._beforeImagePaste?.(context);
    try {
      // The editor's scoped paste history owns undo/redo for automatic conversion; do not
      // create a second native browser history entry for this insertion.
      if (controller) {
        const real = controller.getReal();
        const nextReal = real.slice(0, start) + insertion + real.slice(end);
        controller.setReal(nextReal, { collapse: "none" });
      } else {
        element.setRangeText(insertion, start, end, "end");
      }
      // The new image occupies this gap's position; keep the caret after it in the next text gap.
      this._syncGap(index, element, afterFocus);
    } finally {
      this._afterImagePaste?.(context);
    }
  }

  /** Converts or probes a pasted image URL on an empty visual text line before native insertion. */
  _onGapPaste(index, element, event) {
    if (this._readOnly || this._composing || event?.isComposing || event?.defaultPrevented) return;
    if (!this._imagePastePlan && !this._pasteImageMarkdown) return;
    let text = "";
    try {
      text = event?.clipboardData?.getData?.("text/plain") ?? "";
    } catch {
      text = "";
    }
    if (!text) return;
    const plan = this._planImagePaste(text);
    if (!plan) return;
    if (plan.kind === "blocked") {
      event.preventDefault();
      this._onImagePasteWarning?.(plan.warning ?? "");
      return;
    }
    const gap = this._gaps[index];
    const controller = gap?.linkText ?? null;
    const value = controller ? controller.getReal() : element.value;
    const selection = controller
      ? controller.getRealSelection()
      : { start: element.selectionStart ?? 0, end: element.selectionEnd ?? element.selectionStart ?? 0 };
    const start = selection.start;
    const end = selection.end;
    if (plan.kind === "probe") {
      if (start !== end) return;
      const trial = standaloneImageLineInsertion(value, start, plan.markdownOnLoad);
      if (!trial) return;
      if (isOffsetInCodeOrComment(parseDocument(value), start)) return;
      event.preventDefault();
      const snapshot = { value, start, end };
      Promise.resolve(plan.promise).then(
        loaded => this._finishGapProbePaste(index, element, plan, snapshot, loaded === true),
        () => this._finishGapProbePaste(index, element, plan, snapshot, false)
      );
      return;
    }
    if (plan.kind !== "markdown") return;
    const markdown = plan.markdown;
    const insertion = standaloneImageLineInsertion(value, start, markdown);
    if (!insertion) return;
    if (isOffsetInCodeOrComment(parseDocument(value), start)) return;
    event.preventDefault();
    this._applyGapImagePaste(index, element, insertion, start, end);
  }

  _finishGapProbePaste(index, element, plan, snapshot, loaded) {
    if (this._destroyed) return;
    const currentIndex = this._gaps.findIndex(gap => gap.element === element);
    if (currentIndex < 0) return;
    const gap = this._gaps[currentIndex];
    const controller = gap?.linkText ?? null;
    const current = controller ? controller.getReal() : element.value;
    const selection = controller
      ? controller.getRealSelection()
      : { start: element.selectionStart ?? 0, end: element.selectionEnd ?? element.selectionStart ?? 0 };
    const selectionStart = selection.start;
    const selectionEnd = selection.end;
    const unchanged = current === snapshot.value
      && selectionStart === snapshot.start
      && selectionEnd === snapshot.end;
    const linkText = typeof plan.linkText === "string" && plan.linkText ? plan.linkText : plan.url;
    if (loaded && unchanged) {
      const insertion = standaloneImageLineInsertion(current, snapshot.start, plan.markdownOnLoad);
      if (insertion) {
        this._applyGapImagePaste(currentIndex, element, insertion, snapshot.start, snapshot.end);
        return;
      }
    }
    if (loaded) {
      if (selectionStart === selectionEnd) {
        const insertion = standaloneImageLineInsertion(current, selectionStart, plan.markdownOnLoad);
        if (insertion && !isOffsetInCodeOrComment(parseDocument(current), selectionStart)) {
          this._applyGapImagePaste(currentIndex, element, insertion, selectionStart, selectionEnd);
          return;
        }
      }
    }
    const offset = unchanged
      ? snapshot.start
      : Math.max(0, Math.min(current.length, snapshot.start));
    const rangeEnd = unchanged ? snapshot.end : offset;
    const nextReal = current.slice(0, offset) + linkText + current.slice(rangeEnd);
    if (controller) {
      controller.setReal(nextReal, { collapse: "all" });
    } else {
      element.setRangeText(linkText, offset, rangeEnd, "end");
    }
    const caret = offset + linkText.length;
    this._syncGap(currentIndex, element, { kind: "gap", index: currentIndex, offset: caret });
  }

  _syncCaption(index, input, { fromInput = false } = {}) {
    const block = this._blocks[index];
    const controller = block?.linkText ?? null;
    if (this._readOnly) {
      const expected = this._sections[index]?.caption ?? "";
      if (controller) {
        if (controller.getReal() !== expected) controller.setReal(expected, { collapse: "preserve" });
      } else if (input.value !== expected) {
        input.value = expected;
      }
      return;
    }
    // Trailing soft lines are a UI caret state: Markdown's caption stops at the
    // following blank line, so the pending newline stays in the textarea until text
    // is actually typed on that line, and the body is only changed for real content.
    const real = controller ? controller.getReal() : input.value;
    const bodyText = real.replace(/\n+$/g, "");
    const next = setImageCaption(this._body, index, bodyText);
    if (next === this._body) {
      if (fromInput) autoResize(input);
      return;
    }
    this._apply(next, null);
    autoResize(input);
  }

  _applyLayout(index, layout) {
    if (this._readOnly) return;
    const next = setImageLayout(this._body, index, layout);
    if (next === this._body) return;
    this._apply(next, null);
  }

  _removeImage(index) {
    if (this._readOnly) return;
    const next = removeImageKeepCaption(this._body, index);
    if (next === this._body) return;
    this._apply(next, null);
  }

  // --- Keyboard and composition ----------------------------------------------------------

  _onGapKeydown(index, element, event) {
    if (event.isComposing || this._composing || this._readOnly) return;
    if (event.key !== "Backspace" || event.ctrlKey || event.metaKey || event.altKey) return;
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? start;
    if (start !== end || start >= element.value.length || index === 0) return;
    const gap = this._gaps[index];
    if (!gap) return;
    const before = element.value.slice(0, start);
    const structural = (gap.hasContent ? gap.prefix : "") + before;
    const newlines = (structural.match(/\n/g) ?? []).length;
    if (newlines < 2 || !/^\s*$/.test(structural)) return;
    const realStart = gap.linkText ? gap.linkText.toRealOffset(start, false) : start;
    const paragraphStart = gap.start + (gap.hasContent ? gap.prefix.length : 0) + realStart;
    const result = rejoinFollowingParagraph(this._body, index - 1, paragraphStart);
    if (!result || result.body === this._body) return;
    event.preventDefault();
    this._apply(result.body, { kind: "body", offset: result.caret });
  }

  _onCaptionKeydown(index, input, event) {
    if (event.isComposing || this._composing || this._readOnly) return;
    const block = this._blocks[index];
    const controller = block?.linkText ?? null;

    if (event.key === "Enter") {
      if (controller) controller.collapseAtCaret();
      event.preventDefault();
      const selection = controller
        ? controller.getRealSelection()
        : {
            start: input.selectionStart ?? 0,
            end: input.selectionEnd ?? input.selectionStart ?? 0
          };
      const selectionStart = selection.start;
      const selectionEnd = selection.end;
      const realValue = controller ? controller.getReal() : input.value;
      if (event.shiftKey) {
        if (realValue === "") return;
        const nextUiValue = realValue.slice(0, selectionStart)
          + "\n"
          + realValue.slice(selectionEnd);
        const caretOffset = selectionStart + 1;
        const bodyText = nextUiValue.replace(/\n+$/g, "");
        const nextBody = setImageCaption(this._body, index, bodyText);
        if (controller) controller.setReal(nextUiValue, { collapse: "preserve" });
        else input.value = nextUiValue;
        if (block) {
          this._setCaptionEditing(block, true);
          this._updateTooltip(block);
        }
        if (controller) controller.focusReal(caretOffset);
        else {
          try { input.setSelectionRange(caretOffset, caretOffset); } catch { /* constrained */ }
        }
        autoResize(input);
        if (nextBody !== this._body) {
          this._apply(nextBody, { kind: "caption", index, offset: caretOffset });
        } else {
          this.update(this._body, { readOnly: this._readOnly, focus: null });
        }
        return;
      }
      const atCaptionEnd = selectionStart === selectionEnd && selectionEnd >= realValue.length;
      const result = finishCaption(this._body, index, selectionStart, selectionEnd);
      if (result.body !== this._body) {
        this._apply(result.body, result.caret === null
          ? null
          : { kind: "body", offset: result.caret });
      } else if (atCaptionEnd && realValue.trim() !== "" && this._hasFollowingParagraph(index)) {
        // Note03: Enter at the end of a caption starts a fresh paragraph before any
        // existing body. The existing body is not rewritten; the empty paragraph exists
        // as a pending UI line until the first character is typed.
        this._startFreshParagraph(index);
      } else if (result.caret !== null) {
        this._focusDescriptor({ kind: "body", offset: result.caret });
      }
      return;
    }

    if (event.key === "Backspace"
        && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const displayStart = input.selectionStart ?? 0;
      const displayEnd = input.selectionEnd ?? displayStart;
      if (displayStart !== 0 || displayEnd !== 0) return;
      event.preventDefault();
      this._selectImage(index);
    }
  }

  _hasFollowingParagraph(index) {
    const section = this._sections[index];
    if (!section || !hasCaption(section)) return false;
    const rest = this._body.slice(section.captionEnd);
    const leading = (rest.match(/^\n+/) ?? [""])[0];
    return leading.length >= 2 && /\S/.test(rest.slice(leading.length));
  }

  _startFreshParagraph(index) {
    const gap = this._gaps[index + 1];
    if (!gap) return false;
    const baseline = gap.linkText ? gap.linkText.getReal() : gap.display;
    if (gap.linkText) gap.linkText.setReal("\n\n" + baseline, { collapse: "preserve" });
    else gap.element.value = "\n\n" + baseline;
    try { gap.element.focus({ preventScroll: true }); }
    catch { try { gap.element.focus(); } catch { /* constrained */ } }
    if (gap.linkText) gap.linkText.focusReal(0);
    else {
      try { gap.element.setSelectionRange(0, 0); } catch { /* constrained */ }
    }
    autoResize(gap.element);
    return true;
  }

  _beginComposition(element) {
    this._composing = true;
    this._composingElement = element;
  }

  _endComposition(element) {
    this._composing = false;
    if (this._composingElement === element) this._composingElement = null;
  }

  // --- Focus mapping ---------------------------------------------------------------------

  _focusDescriptor(focus) {
    if (!focus || typeof focus !== "object") return;
    if (focus.kind === "caption") {
      this.focusCaption(focus.index, focus.offset);
      return;
    }
    if (focus.kind === "gap") {
      const gap = this._gaps[focus.index];
      if (!gap) return;
      try { gap.element.focus({ preventScroll: true }); }
      catch { try { gap.element.focus(); } catch { /* constrained */ } }
      if (gap.linkText) {
        gap.linkText.focusReal(Number.isFinite(focus.offset) ? focus.offset : null);
      } else {
        const length = gap.element.value.length;
        const at = Number.isFinite(focus.offset)
          ? Math.max(0, Math.min(length, focus.offset))
          : length;
        try { gap.element.setSelectionRange(at, at); } catch { /* constrained */ }
      }
      autoResize(gap.element);
      return;
    }
    if (focus.kind === "image") {
      this._selectImage(focus.index);
      return;
    }
    if (focus.kind === "body" && Number.isFinite(focus.offset)) {
      const offset = Math.max(0, Math.min(this._body.length, focus.offset));
      for (let index = 0; index < this._blocks.length; index += 1) {
        const section = this._sections[index];
        if (!section || !hasCaption(section)) continue;
        if (offset >= section.captionStart && offset <= section.captionEnd) {
          this.focusCaption(index, offset - section.captionStart);
          return;
        }
      }
      for (let index = 0; index < this._gaps.length; index += 1) {
        const gap = this._gaps[index];
        if (offset >= gap.start && offset <= gap.end) {
          const prefixLength = gap.hasContent ? gap.prefix.length : 0;
          const local = Math.max(0, offset - gap.start - prefixLength);
          this._focusDescriptor({ kind: "gap", index, offset: local });
          return;
        }
      }
      const last = this._gaps.length - 1;
      if (last >= 0) {
        const lastGap = this._gaps[last];
        const length = lastGap.linkText
          ? lastGap.linkText.getReal().length
          : lastGap.element.value.length;
        this._focusDescriptor({ kind: "gap", index: last, offset: length });
      }
    }
  }

  focusAtPoint(clientX, clientY) {
    if (!this._hasImages || typeof document === "undefined") return false;
    const candidates = [];
    for (const gap of this._gaps) candidates.push({ kind: "gap", element: gap.element });
    for (const block of this._blocks) {
      candidates.push({ kind: "caption", element: block.input });
    }
    let best = null;
    for (const candidate of candidates) {
      const rect = candidate.element.getBoundingClientRect?.();
      if (!rect || (!rect.width && !rect.height)) continue;
      const distance = clientY < rect.top
        ? rect.top - clientY
        : clientY > rect.bottom ? clientY - rect.bottom : 0;
      if (!best || distance < best.distance) best = { ...candidate, distance };
    }
    if (!best) return false;
    const element = best.element;
    const length = element.value.length;
    const rect = element.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    const at = Math.round(length * ratio);
    if (best.kind === "caption") {
      const index = this._blocks.findIndex(block => block.input === element);
      const block = this._blocks[index];
      const realAt = block?.linkText ? block.linkText.toRealOffset(at, false) : at;
      this.focusCaption(index, realAt);
    } else {
      const index = this._gaps.findIndex(gap => gap.element === element);
      const gap = this._gaps[index];
      const realAt = gap?.linkText ? gap.linkText.toRealOffset(at, false) : at;
      this._focusDescriptor({ kind: "gap", index, offset: realAt });
    }
    return true;
  }
}
