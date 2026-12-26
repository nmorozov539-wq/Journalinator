/**
 * Small shared UI primitives for menu/popover dismissal and disclosure state.
 *
 * Each surface still owns its markup, open state, and close/focus semantics. These helpers
 * only own the duplicated listener lifecycle and ARIA expanded sync, and preserve the
 * caller's event target, phase and intentional filtering differences.
 */

const IME_PROCESS_KEY = 229;

function composing(event) {
  return event.isComposing === true || event.keyCode === IME_PROCESS_KEY;
}

function ignored(ignore, event) {
  if (!ignore) return false;
  if (typeof ignore === "function") return ignore(event) === true;
  return Boolean(event.target?.closest?.(ignore));
}

/** Sync a trigger/menu control's expanded state. */
export function setExpanded(control, expanded) {
  control?.setAttribute?.("aria-expanded", expanded ? "true" : "false");
}

/**
 * Set a `<details>` disclosure and keep its direct summary's `aria-expanded` in sync.
 * Returns the summary so callers can restore focus without a second selector lookup.
 */
export function setDetailsOpen(details, open) {
  if (!details) return null;
  const next = Boolean(open);
  if (details.open !== next) details.open = next;
  const summary = details.querySelector?.(":scope > summary") ?? null;
  setExpanded(summary, next);
  return summary;
}

/**
 * Attach one open popover/menu's outside-pointer and Escape dismissal.
 *
 * The returned `{ dispose, pointerdown, keydown }` carries the bound handlers and an
 * idempotent cleanup. Callers keep their own open check and close/focus behavior through
 * callbacks, so per-site differences (dialog/filepicker filtering, phase, propagation,
 * anchor handling and whether focus returns) stay explicit at the call site.
 */
export function bindPopoverDismissal({
  pointerTarget = globalThis.document,
  pointerCapture = true,
  keyTarget = globalThis.document,
  keyCapture = true,
  isOpen = () => true,
  contains = () => false,
  ignoreOutside = null,
  ignoreEscape = null,
  ignoreComposing = true,
  acceptEscape = null,
  preventDefault = true,
  stopPropagation = true,
  onOutside = null,
  onEscape = null
} = {}) {
  let disposed = false;

  const pointerdown = event => {
    if (!isOpen()) return;
    if (contains(event.target)) return;
    if (ignored(ignoreOutside, event)) return;
    onOutside?.(event);
  };

  const keydown = event => {
    if (event.key !== "Escape" || !isOpen()) return;
    if (ignoreComposing && composing(event)) return;
    if (ignored(ignoreEscape, event)) return;
    if (acceptEscape && acceptEscape(event) !== true) return;
    if (preventDefault) event.preventDefault?.();
    if (stopPropagation) event.stopPropagation?.();
    onEscape?.(event);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (pointerTarget && onOutside) {
      pointerTarget.removeEventListener?.("pointerdown", pointerdown, pointerCapture);
    }
    if (keyTarget && onEscape) {
      keyTarget.removeEventListener?.("keydown", keydown, keyCapture);
    }
  };

  if (pointerTarget && onOutside) {
    pointerTarget.addEventListener?.("pointerdown", pointerdown, pointerCapture);
  }
  if (keyTarget && onEscape) {
    keyTarget.addEventListener?.("keydown", keydown, keyCapture);
  }

  return { dispose, pointerdown, keydown };
}
