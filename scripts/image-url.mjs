/** Image links are loaded by the client, with no server-side download. */
export function noteImageUrl(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length > 1000 || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.href.length > 1000) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Direct image extensions accepted for a pasted URL; URL pathname excludes query/hash. */
const DIRECT_IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|avif)$/i;

/**
 * One plain HTTP(S) URL from a clipboard paste, under 1000 characters, with no credentials,
 * internal whitespace or extra text. Pure text validation; callers decide whether to probe.
 */
export function pastedHttpUrl(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length >= 1000 || /\s/.test(value)) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  const normalized = noteImageUrl(value);
  if (!normalized || normalized.length >= 1000) return null;
  try {
    const url = new URL(normalized);
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A pasted single data:image URL. Never inserted as note content. */
export function isDataImageUrl(input) {
  if (typeof input !== "string") return false;
  const value = input.trim();
  return /^data:image\//i.test(value) && !/\s/.test(value);
}

/**
 * A single direct HTTP(S) image URL suitable for implicit conversion on paste. Pure text
 * validation: no fetching/probing. Rejects credentials, internal whitespace, non-http(s)
 * schemes, ordinary links without a direct image extension, and mixed clipboard text.
 */
export function directPastedImageUrl(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || /\s/.test(value)) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  const normalized = noteImageUrl(value);
  if (!normalized) return null;
  try {
    const url = new URL(normalized);
    if (url.username || url.password) return null;
    if (!DIRECT_IMAGE_EXTENSION.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Test-loads an image URL in the browser. Resolves true only after the browser reports the
 * image loaded; rejects/aborts/errors/timeouts resolve false. No server request is made.
 */
export function probeImageUrl(url, { ImageCtor = null, timeoutMs = 10000 } = {}) {
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let image = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try { clearTimeout(timer); } catch { /* constrained */ }
      }
      if (image) {
        image.onload = null;
        image.onerror = null;
        image.onabort = null;
      }
      resolve(value);
    };
    try {
      const Ctor = ImageCtor ?? globalThis.Image;
      if (typeof Ctor !== "function") {
        finish(false);
        return;
      }
      image = new Ctor();
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
      image.onabort = () => finish(false);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => finish(false), timeoutMs);
        timer?.unref?.();
      }
      image.src = url;
    } catch {
      finish(false);
    }
  });
}

/**
 * Replacement text for pasting one image Markdown line onto an empty line. Adds only the
 * newline padding needed to keep the image a standalone Markdown block next to existing text;
 * returns null when the caret is not on an empty line.
 */
export function standaloneImageLineInsertion(value, offset, markdown) {
  const source = typeof value === "string" ? value : "";
  const image = typeof markdown === "string" ? markdown : "";
  if (!image || !Number.isInteger(offset) || offset < 0 || offset > source.length) return null;
  const lineStart = offset === 0 ? 0 : source.lastIndexOf("\n", offset - 1) + 1;
  const nextBreak = source.indexOf("\n", offset);
  const lineEnd = nextBreak < 0 ? source.length : nextBreak;
  if (lineStart !== offset || lineEnd !== offset) return null;
  const before = source.slice(0, offset);
  const after = source.slice(offset);
  const prefix = /\S/.test(before) && !before.endsWith("\n\n") ? "\n" : "";
  const suffix = after.startsWith("\n") && !after.startsWith("\n\n")
    && /\S/.test(after.slice(1)) ? "\n" : "";
  return `${prefix}${image}${suffix}`;
}

/**
 * The canonical stored value for a note image: an external http(s) URL, or a path inside
 * Foundry's data folder (what the FilePicker returns, e.g. "worlds/…/portrait.webp").
 *
 * Paths are deliberately conservative — no scheme, no backslashes, no protocol-relative
 * "//host" values and no control characters — so a stored value can only ever be an ordinary
 * relative asset path or a plain http(s) URL.
 */
export function noteImagePath(input) {
  const external = noteImageUrl(input);
  if (external) return external;
  const path = typeof input === "string" ? input.trim() : "";
  if (path && path.length <= 1000 && !/[:\\\u0000-\u001f\u007f]/.test(path) && !path.startsWith("//")) return path;
  return null;
}

/** Render-time alias: the same accepted values as {@link noteImagePath}. */
export const noteImageSource = noteImagePath;
