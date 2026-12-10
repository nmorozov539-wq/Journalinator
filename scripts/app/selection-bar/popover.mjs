/**
 * Popover lifecycle for the selected-note column.
 *
 * Owns accordion open/close, Escape and outside-pointer dismissal and the
 * best-effort focus/scroll preservation used across re-renders. The panel DOM
 * itself is built by the view module; this module only mutates it.
 */

export function createPopoverController({ element, entries, onOpenChange = null }) {
  const doc = () => element.ownerDocument ?? globalThis.document;
  let open = null;
  let keydown = null;
  let pointerdown = null;

  const removeDismiss = () => {
    if (keydown) doc().removeEventListener("keydown", keydown, true);
    if (pointerdown) doc().removeEventListener("pointerdown", pointerdown, true);
    keydown = null;
    pointerdown = null;
  };

  const setOpen = (next, { restoreFocus = false } = {}) => {
    const previous = open;
    removeDismiss();
    open = next;
    for (const [name, entry] of Object.entries(entries)) {
      const visible = next === name;
      entry.popover.hidden = !visible;
      entry.button.setAttribute("aria-expanded", String(visible));
      entry.wrap.classList.toggle("is-open", visible);
    }
    if (previous && previous !== next) {
      try { entries[previous].onClose?.({ restoreFocus: false }); } catch { /* best effort */ }
    }
    if (next) {
      const entry = entries[next];
      keydown = event => {
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(null);
        entry.button.focus({ preventScroll: true });
      };
      // The shared right inspector owns cross-surface dismissal in the app. This listener
      // keeps a standalone column (tests/embedded use) consistent with the same rule.
      pointerdown = event => {
        const target = event.target;
        if (entry.popover.contains(target) || entry.button.contains(target)) return;
        setOpen(null);
      };
      doc().addEventListener("keydown", keydown, true);
      doc().addEventListener("pointerdown", pointerdown, true);
    }
    try {
      onOpenChange?.(next ? {
        open: true, name: next, panel: entries[next].popover, trigger: entries[next].button,
        close: () => setOpen(null)
      } : { open: false, name: previous, close: () => setOpen(null) });
    } catch { /* observer callbacks are best effort */ }
    if (!next && restoreFocus) {
      const entry = previous ? entries[previous] : null;
      try { entry?.button.focus({ preventScroll: true }); } catch { /* focus is best effort */ }
    }
    element.dispatchEvent(new (doc().defaultView.Event)("jn-inspector-change", { bubbles: true }));
  };

  const captureFocus = () => {
    const active = doc().activeElement;
    if (!active || !element.contains(active)) return null;
    return {
      font: active.dataset?.font ?? null,
      materialId: active.dataset?.materialId ?? null,
      swatchId: active.dataset?.swatchId ?? null,
      rendererId: active.dataset?.rendererId ?? null,
      inkField: active.classList?.contains("jn-ap-note-ink-hex") ? "hex"
        : active.classList?.contains("jn-ap-note-ink-native") ? "native" : null,
      action: active.dataset?.action ?? null
    };
  };

  const restoreFocus = token => {
    if (!token) return;
    let next = null;
    if (token.font) next = element.querySelector(`.jn-ap-note-font-choice[data-font="${token.font}"]`);
    if (!next && token.materialId) {
      next = element.querySelector(`.jn-ap-note-material-card[data-material-id="${token.materialId}"]`);
    }
    if (!next && token.swatchId) next = element.querySelector(`.jn-ap-note-ink-swatch[data-swatch-id="${token.swatchId}"]`);
    if (!next && token.rendererId) next = element.querySelector(`.jn-note-type-choice[data-renderer-id="${token.rendererId}"]`);
    if (!next && token.inkField === "hex") next = element.querySelector(".jn-ap-note-ink-hex");
    if (!next && token.inkField === "native") next = element.querySelector(".jn-ap-note-ink-native");
    if (!next && token.action) next = element.querySelector(`[data-action="${token.action}"]`);
    try { next?.focus?.({ preventScroll: true }); } catch { /* focus is best effort */ }
  };

  const captureScroll = () => {
    const positions = {};
    for (const [name, entry] of Object.entries(entries)) {
      if (!entry.popover.hidden) positions[name] = entry.scroll().scrollTop ?? 0;
    }
    return positions;
  };

  const restoreScroll = positions => {
    for (const [name, value] of Object.entries(positions ?? {})) {
      const entry = entries[name];
      if (entry) entry.scroll().scrollTop = value;
    }
  };

  return {
    setOpen,
    openName: () => open,
    isOpen: () => open !== null,
    captureFocus,
    restoreFocus,
    captureScroll,
    restoreScroll
  };
}
