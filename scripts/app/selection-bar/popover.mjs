/**
 * Popover lifecycle for the selected-note column.
 *
 * Owns accordion open/close, Escape dismissal and the
 * best-effort focus/scroll preservation used across re-renders. The panel DOM
 * itself is built by the view module; this module only mutates it.
 */

export function createPopoverController({ element, entries }) {
  const doc = () => element.ownerDocument ?? globalThis.document;
  let open = null;
  let keydown = null;

  const removeDismiss = () => {
    if (keydown) doc().removeEventListener("keydown", keydown, true);
    keydown = null;
  };

  const setOpen = next => {
    removeDismiss();
    open = next;
    for (const [name, entry] of Object.entries(entries)) {
      const visible = next === name;
      entry.popover.hidden = !visible;
      entry.button.setAttribute("aria-expanded", String(visible));
      entry.wrap.classList.toggle("is-open", visible);
    }
    element.dispatchEvent(new (doc().defaultView.Event)("jn-inspector-change", { bubbles: true }));
    if (!next) return;
    const entry = entries[next];
    keydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      entry.button.focus({ preventScroll: true });
    };

    doc().addEventListener("keydown", keydown, true);
  };

  const captureFocus = () => {
    const active = doc().activeElement;
    if (!active || !element.contains(active)) return null;
    return {
      font: active.dataset?.font ?? null,
      materialId: active.dataset?.materialId ?? null,
      swatchId: active.dataset?.swatchId ?? null,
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
