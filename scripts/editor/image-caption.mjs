/**
 * Pure caption and photo operations for the in-place note editor.
 *
 * The layout contract itself lives in `../document/image-layout.mjs` (19a): image
 * sections, side-layout markers and the reader-facing caption range all come from there.
 * This module only turns editor actions (typing a caption, Enter/Shift+Enter, rejoin,
 * layout, remove photo) into minimal new Markdown strings while leaving every other line
 * of the note byte-for-byte intact.
 */

import { imageSections, withImageLayout } from "../document/image-layout.mjs";

export const IMAGE_LAYOUTS = Object.freeze(["inline", "left", "right"]);

function sourceOf(body) {
  return String(body ?? "");
}

function sectionAt(source, index) {
  if (!Number.isInteger(index) || index < 0) return null;
  const section = imageSections(source)[index] ?? null;
  return section;
}

function hasCaptionOf(section) {
  return Boolean(section)
    && section.captionStart > section.end
    && section.captionEnd > section.captionStart;
}

function clamp(value, min, max) {
  const number = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.max(min, Math.min(max, number));
}

export function normalizeCaptionText(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "");
}

/** Caption text as stored for the given zero-based image index, or "". */
export function imageCaptionAt(body, index) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section || !hasCaptionOf(section)) return "";
  return source.slice(section.captionStart, section.captionEnd);
}

/**
 * Replaces (or starts/removes) the caption directly after image `index`. Only the
 * caption range is touched. A pasted blank line stays in the source and therefore
 * detaches the remaining text as an ordinary paragraph, exactly as Markdown reads it.
 */
export function setImageCaption(body, index, text) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section) return source;
  const next = normalizeCaptionText(text);
  if (hasCaptionOf(section)) {
    if (next === "") {
      // Drop the image-to-caption line break along with the caption itself, leaving the
      // separator after the caption (blank line / following paragraph) in place.
      return source.slice(0, section.end) + source.slice(section.captionEnd);
    }
    return source.slice(0, section.captionStart)
      + next
      + source.slice(section.captionEnd);
  }
  if (next === "") return source;
  return source.slice(0, section.end) + "\n" + next + source.slice(section.end);
}

/** Content-owned side layout marker; delegates to the shared 19a contract helper. */
export function setImageLayout(body, index, layout) {
  const source = sourceOf(body);
  if (!sectionAt(source, index)) return source;
  if (!IMAGE_LAYOUTS.includes(layout)) return source;
  return withImageLayout(source, index, layout);
}

/**
 * Enter while editing a caption finishes it. Text before the caret stays as the
 * caption; trailing text becomes an ordinary paragraph after a blank line. When there
 * is no trailing text the caret moves to the existing following paragraph, creating a
 * blank line + empty paragraph when the caption was at EOF.
 *
 * Returns `{body, caret}` where `caret` is an absolute offset in the new body.
 */
export function finishCaption(body, index, selectionStart = 0, selectionEnd = selectionStart) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section) return { body: source, caret: null };

  const caption = hasCaptionOf(section)
    ? source.slice(section.captionStart, section.captionEnd)
    : "";
  const start = clamp(selectionStart, 0, caption.length);
  const end = clamp(selectionEnd, start, caption.length);
  const before = caption.slice(0, start).replace(/\n+$/g, "");
  const after = caption.slice(end).replace(/^\n+/g, "");

  const imageLineAndBefore = source.slice(0, section.end);
  const oldRest = hasCaptionOf(section)
    ? source.slice(section.captionEnd)
    : source.slice(section.end);
  // The first newline ends the caption line (or the image line when there is no
  // caption). What remains after it is the existing blank line / following body.
  const remainder = oldRest.startsWith("\n") ? oldRest.slice(1) : oldRest;
  const hasFollowingText = /[^\n]/.test(remainder);
  const followingStart = hasFollowingText ? remainder.search(/[^\n]/) : -1;

  let next;
  let caret;

  if (before !== "" && after !== "") {
    const head = imageLineAndBefore + "\n" + before + "\n\n" + after;
    next = head + (remainder ? "\n" + remainder : oldRest.endsWith("\n") ? "\n" : "");
    caret = head.length - after.length;
  } else if (before !== "" && after === "") {
    const head = imageLineAndBefore + "\n" + before;
    if (hasFollowingText) {
      next = head + "\n" + remainder;
      caret = head.length + 1 + followingStart;
    } else if (remainder.startsWith("\n")) {
      next = head + "\n" + remainder;
      caret = next.length;
    } else {
      next = head + "\n\n";
      caret = next.length;
    }
  } else if (before === "" && after !== "") {
    const head = imageLineAndBefore + "\n\n" + after;
    next = head + (remainder ? "\n" + remainder : oldRest.endsWith("\n") ? "\n" : "");
    caret = imageLineAndBefore.length + 2;
  } else {
    // Empty caption finished: the image is followed by a blank line and normal text.
    const head = imageLineAndBefore + "\n";
    if (remainder === "") next = head + "\n";
    else next = head + remainder;
    caret = hasFollowingText ? head.length + followingStart : next.length;
  }

  return { body: next, caret };
}

/**
 * Shift+Enter inside a caption keeps the line in the caption by inserting a soft
 * newline. Returns the updated body and the absolute caret offset in it.
 */
export function continueCaption(body, index, selectionStart = 0, selectionEnd = selectionStart) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section) return { body: source, caret: null };
  const hasCaption = hasCaptionOf(section);
  const caption = hasCaption ? source.slice(section.captionStart, section.captionEnd) : "";
  const start = clamp(selectionStart, 0, caption.length);
  const end = clamp(selectionEnd, start, caption.length);
  const nextCaption = caption.slice(0, start) + "\n" + caption.slice(end);
  const next = setImageCaption(source, index, nextCaption);
  const nextSection = sectionAt(next, index);
  if (!nextSection) return { body: next, caret: null };
  const nextHasCaption = hasCaptionOf(nextSection);
  const caretStart = nextHasCaption ? nextSection.captionStart : nextSection.end;
  const caret = nextHasCaption ? caretStart + start + 1 : nextSection.end + 1 + start + 1;
  return { body: next, caret };
}

/**
 * Backspace at the start of the first ordinary paragraph after an image removes the
 * blank line separating it, so those lines rejoin the caption. `paragraphStart` is the
 * absolute body offset of the paragraph's first character.
 */
export function rejoinFollowingParagraph(body, index, paragraphStart) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section) return { body: source, caret: null };
  const cut = paragraphStart - 1;
  if (cut < 0 || source[cut] !== "\n" || paragraphStart > source.length) {
    return { body: source, caret: null };
  }
  const next = source.slice(0, cut) + source.slice(paragraphStart);
  const nextSection = sectionAt(next, index);
  if (!nextSection) return { body: next, caret: null };
  const caret = Math.max(nextSection.captionStart, cut);
  return { body: next, caret };
}

/**
 * Removes the standalone image line (including any side-layout marker). Caption lines
 * are ordinary text and stay exactly where they were; when there is no caption, one
 * surrounding blank separator is collapsed so the note does not gain a gap.
 */
export function removeImageKeepCaption(body, index) {
  const source = sourceOf(body);
  const section = sectionAt(source, index);
  if (!section) return source;
  if (hasCaptionOf(section)) {
    return source.slice(0, section.start) + source.slice(section.captionStart);
  }
  let cut = section.end;
  if (source[cut] === "\n") {
    cut += 1;
    if (source[cut] === "\n") cut += 1;
  }
  return source.slice(0, section.start) + source.slice(cut);
}
