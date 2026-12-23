/**
 * Long image links, folded for the in-place editor.
 *
 * A pasted or picked image path can be hundreds of characters long. In a wrapping source
 * surface it turns one line of Markdown into a tall block that stretches the whole note.
 * This module lets the editor *display* `![](https://example.com/some-very-lo…)` while the
 * real Markdown stays untouched everywhere else: `getValue()`, history, drafts, saves and
 * every selection offset the editor exposes are still in real-text coordinates.
 *
 * Everything here is pure string/offset logic (no DOM) so it can be tested exhaustively.
 * The surface keeps one `state` ({ real, display, segments }) and asks this class to
 *   - fold(real)               → the display text and where each folded link sits;
 *   - toDisplay / toReal       → translate offsets between the two coordinate systems;
 *   - reconcile(state, typed)  → turn whatever the textarea now contains back into real text.
 *
 * A folded link is atomic: an edit that touches any part of it replaces or removes the whole
 * URL, and a caret can never sit inside it (the surface selects the whole link instead).
 */

import {
  LONG_LINK_HEAD_LENGTH,
  LONG_LINK_MIN_LENGTH,
  findLongLinks
} from "../long-link.mjs";

export { shortenLongLinkText } from "../long-link.mjs";

/** Only image links with a URL at least this long fold; short ones stay fully visible. */
export const FOLD_MIN_LENGTH = 40;
/** Visible characters of the URL before the ellipsis. */
export const FOLD_HEAD_LENGTH = 28;
const ELLIPSIS = "\u2026";
const ZERO_WIDTH_SPACE = "\u200b";

// `![alt](url)` with a URL that has no whitespace or parentheses. Anything fancier (titles,
// angle brackets) is simply not folded and keeps its normal wrapping.
const IMAGE_LINK = /!\[[^\]\n]*\]\(([^\s()]+)\)/g;
// Used only to restore a folded URL when an undo/redo puts its stub text back.
const STUB_IN_LINK = /\]\(([^\s()]+)\)/g;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

export class LinkFolds {
  constructor() {
    /** stub text → URL it stands for. Stubs are unique per URL for the life of the surface. */
    this.stubToUrl = new Map();
    this.urlToStub = new Map();
  }

  /** Stable, unique visible stand-in for a URL. Never splits a surrogate pair. */
  stubFor(url) {
    const known = this.urlToStub.get(url);
    if (known) return known;
    let length = FOLD_HEAD_LENGTH;
    let stub;
    for (;;) {
      if (length < url.length && isHighSurrogate(url.charCodeAt(length - 1))) length += 1;
      stub = `${url.slice(0, Math.min(length, url.length))}${ELLIPSIS}`;
      const owner = this.stubToUrl.get(stub);
      if (!owner || owner === url) break;
      if (length >= url.length) {
        // One URL is a prefix of another: pad with an invisible character until unique.
        let padded = stub;
        while (this.stubToUrl.has(padded) && this.stubToUrl.get(padded) !== url) {
          padded += ZERO_WIDTH_SPACE;
        }
        stub = padded;
        break;
      }
      length += 1;
    }
    this.stubToUrl.set(stub, url);
    this.urlToStub.set(url, stub);
    return stub;
  }

  /**
   * @param {string} real
   * @returns {{real: string, display: string, segments: Array<{rs: number, re: number, ds: number, de: number, url: string, stub: string}>}}
   *   `rs..re` is the URL in real text; `ds..de` is its stub in display text.
   */
  fold(real) {
    const text = String(real ?? "");
    const segments = [];
    let display = "";
    let last = 0;
    for (const match of text.matchAll(IMAGE_LINK)) {
      const url = match[1];
      if (url.length < FOLD_MIN_LENGTH) continue;
      const re = match.index + match[0].length - 1;
      const rs = re - url.length;
      const stub = this.stubFor(url);
      display += text.slice(last, rs);
      const ds = display.length;
      display += stub;
      segments.push({ rs, re, ds, de: display.length, url, stub });
      last = re;
    }
    display += text.slice(last);
    return { real: text, display, segments };
  }

  /**
   * Real offset → display offset. An offset strictly inside a URL has no display position of
   * its own: a range start snaps to the stub's start, a range end (`end = true`) to its end.
   */
  toDisplay(state, offset, end = false) {
    let shift = 0;
    for (const segment of state.segments) {
      if (offset <= segment.rs) return offset - shift;
      if (offset < segment.re) return end ? segment.de : segment.ds;
      shift += (segment.re - segment.rs) - (segment.de - segment.ds);
    }
    return offset - shift;
  }

  /** Display offset → real offset; inside a stub it resolves to the URL's start or end. */
  toReal(state, offset, end = false) {
    let shift = 0;
    for (const segment of state.segments) {
      if (offset <= segment.ds) return offset + shift;
      if (offset < segment.de) return end ? segment.re : segment.rs;
      shift += (segment.re - segment.rs) - (segment.de - segment.ds);
    }
    return offset + shift;
  }

  /**
   * Snaps a display selection so it never starts or ends inside a stub. A caret inside a stub
   * becomes a selection of the whole stub, which is what makes a click on a link select all
   * of it for one-keystroke deletion.
   */
  snapSelection(state, start, end) {
    let from = start;
    let to = end;
    for (const segment of state.segments) {
      if (from > segment.ds && from < segment.de) from = segment.ds;
      if (to > segment.ds && to < segment.de) to = segment.de;
    }
    return { start: from, end: Math.max(from, to) };
  }

  /**
   * Converts the textarea's current text back into real Markdown.
   *
   * The edit is located by comparing the previous display with the new one. Any edit that
   * overlaps a folded link is widened to cover the whole stub, so the entire URL goes away
   * instead of being left as a truncated fragment. A bare insertion strictly inside a stub is
   * moved to just after the link's closing parenthesis. Text restored by native undo that contains a known stub gets its
   * URL back.
   *
   * @returns {{real: string, caret: number}} `caret` is a real offset just after the edit.
   */
  reconcile(state, nextDisplay) {
    const previous = state.display;
    if (nextDisplay === previous) return { real: state.real, caret: this.toReal(state, previous.length) };

    const limit = Math.min(previous.length, nextDisplay.length);
    let prefix = 0;
    while (prefix < limit && previous[prefix] === nextDisplay[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < limit - prefix
      && previous[previous.length - 1 - suffix] === nextDisplay[nextDisplay.length - 1 - suffix]) {
      suffix += 1;
    }

    let from = prefix;
    let to = previous.length - suffix;
    const inserted = nextDisplay.slice(prefix, nextDisplay.length - suffix);
    const pureInsert = from === to;
    let afterLink = false;

    for (const segment of state.segments) {
      if (pureInsert) {
        if (from > segment.ds && from < segment.de) {
          from = to = segment.de;
          afterLink = true;
        }
      } else if (from < segment.de && to > segment.ds) {
        from = Math.min(from, segment.ds);
        to = Math.max(to, segment.de);
      }
    }

    let realFrom = this.toReal(state, from, false);
    let realTo = this.toReal(state, to, true);
    // Text that somehow landed inside a link goes after its closing parenthesis; appending
    // it to the URL would silently change the image path.
    if (afterLink && state.real[realFrom] === ")") realFrom = realTo = realFrom + 1;
    const restored = this.#restoreStubs(
      state.real.slice(Math.max(0, realFrom - 2), realFrom),
      inserted,
      state.real.slice(realTo, realTo + 1)
    );
    return {
      real: state.real.slice(0, realFrom) + restored + state.real.slice(realTo),
      caret: realFrom + restored.length
    };
  }

  /** Puts URLs back for any known stub that appears as `](stub)` in text an undo reinserted. */
  #restoreStubs(left, inserted, right) {
    if (!inserted) return inserted;
    const context = left + inserted + right;
    const restored = context.replace(STUB_IN_LINK, (whole, inner) => {
      const url = this.stubToUrl.get(inner);
      return url ? `](${url})` : whole;
    });
    return restored.slice(left.length, restored.length - right.length);
  }
}


/**
 * Long ordinary links for the visual editor. Same pure display/real contract as LinkFolds,
 * but only http/https/data URLs over 60 characters fold to the first 50 plus an ellipsis.
 * `fold(real, { collapsed })` accepts a Set of URL strings (or a predicate) so a link that
 * is still being typed stays expanded until paste or a trailing space/newline.
 */
export class LongLinkFolds {
  constructor() {
    this.stubToUrl = new Map();
    this.urlToStub = new Map();
  }

  stubFor(url) {
    const known = this.urlToStub.get(url);
    if (known) return known;
    const stub = `${url.slice(0, LONG_LINK_HEAD_LENGTH)}${ELLIPSIS}`;
    this.urlToStub.set(url, stub);
    if (!this.stubToUrl.has(stub)) this.stubToUrl.set(stub, url);
    return stub;
  }

  fold(real, { collapsed = null, explicit = [] } = {}) {
    const text = String(real ?? "");
    const candidates = [];
    for (const item of explicit ?? []) {
      if (!item || !Number.isInteger(item.rs) || !Number.isInteger(item.re)) continue;
      if (item.rs < 0 || item.re > text.length || item.re <= item.rs) continue;
      const url = typeof item.url === "string" ? item.url : text.slice(item.rs, item.re);
      if (text.slice(item.rs, item.re) !== url || url.length <= LONG_LINK_MIN_LENGTH) continue;
      if (!/^(?:https?:\/\/|data:)/i.test(url)) continue;
      candidates.push({ start: item.rs, end: item.re, url });
    }
    for (const match of findLongLinks(text)) {
      if (collapsed) {
        const include = typeof collapsed === "function"
          ? collapsed(match.url, match)
          : collapsed.has(match.url);
        if (!include) continue;
      }
      if (candidates.some(item => match.start < item.end && match.end > item.start)) continue;
      candidates.push(match);
    }
    candidates.sort((a, b) => a.start - b.start);
    const segments = [];
    let display = "";
    let last = 0;
    for (const match of candidates) {
      if (match.start < last) continue;
      const stub = this.stubFor(match.url);
      display += text.slice(last, match.start);
      const ds = display.length;
      display += stub;
      segments.push({
        rs: match.start,
        re: match.end,
        ds,
        de: display.length,
        url: match.url,
        stub
      });
      last = match.end;
    }
    display += text.slice(last);
    return { real: text, display, segments };
  }

  toDisplay(state, offset, end = false) {
    let shift = 0;
    for (const segment of state.segments) {
      if (offset <= segment.rs) return offset - shift;
      if (offset < segment.re) return end ? segment.de : segment.ds;
      shift += (segment.re - segment.rs) - (segment.de - segment.ds);
    }
    return offset - shift;
  }

  toReal(state, offset, end = false) {
    let shift = 0;
    for (const segment of state.segments) {
      if (offset <= segment.ds) return offset + shift;
      if (offset < segment.de) return end ? segment.re : segment.rs;
      shift += (segment.re - segment.rs) - (segment.de - segment.ds);
    }
    return offset + shift;
  }

  snapSelection(state, start, end) {
    let from = start;
    let to = end;
    for (const segment of state.segments) {
      if (from > segment.ds && from < segment.de) from = segment.ds;
      if (to > segment.ds && to < segment.de) to = segment.de;
    }
    return { start: from, end: Math.max(from, to) };
  }

  reconcile(state, nextDisplay) {
    const previous = state.display;
    if (nextDisplay === previous) {
      return {
        real: state.real,
        caret: this.toReal(state, previous.length),
        realFrom: state.real.length,
        realTo: state.real.length,
        insertedLength: 0
      };
    }
    const limit = Math.min(previous.length, nextDisplay.length);
    let prefix = 0;
    while (prefix < limit && previous[prefix] === nextDisplay[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < limit - prefix
      && previous[previous.length - 1 - suffix] === nextDisplay[nextDisplay.length - 1 - suffix]) {
      suffix += 1;
    }
    let from = prefix;
    let to = previous.length - suffix;
    const inserted = nextDisplay.slice(prefix, nextDisplay.length - suffix);
    const pureInsert = from === to;
    let afterLink = false;
    for (const segment of state.segments) {
      if (pureInsert) {
        if (from > segment.ds && from < segment.de) {
          from = to = segment.de;
          afterLink = true;
        }
      } else if (from < segment.de && to > segment.ds) {
        from = Math.min(from, segment.ds);
        to = Math.max(to, segment.de);
      }
    }
    let realFrom = this.toReal(state, from, false);
    let realTo = this.toReal(state, to, true);
    if (afterLink && state.real[realFrom] === ")") realFrom = realTo = realFrom + 1;
    const restored = this.#restoreStubs(inserted);
    return {
      real: state.real.slice(0, realFrom) + restored + state.real.slice(realTo),
      caret: realFrom + restored.length,
      realFrom,
      realTo,
      insertedLength: restored.length
    };
  }

  #restoreStubs(inserted) {
    if (!inserted) return inserted;
    let result = inserted;
    for (const [stub, url] of this.stubToUrl) {
      if (result.includes(stub)) result = result.split(stub).join(url);
    }
    return result;
  }
}
