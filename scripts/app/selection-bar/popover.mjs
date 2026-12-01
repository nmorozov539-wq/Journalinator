/**
 * Popover lifecycle for the selected-note column.
 *
 * Owns open/close, viewport placement, pointerdown/Escape dismissal and the
 * best-effort focus/scroll preservation used across re-renders. The panel DOM
 * itself is built by the view module; this module only mutates it.
 */

export function createPopoverController({ element, entries }) {
  const doc = () => element.ownerDocument ?? globalThis.document;
  let open = null;
  let dismiss = null;
  let keydown = null;

  const removeDismiss = () => {
    if (dismiss) doc().removeEventListener("pointerdown", dismiss, true);
    if (keydown) doc().removeEventListener("keydown", keydown, true);
    dismiss = null;
    keydown = null;
  };

  const placePopover = entry => {
    const view = doc().defaultView;
    if (!view || !entry.popover || entry.popover.hidden) return;
    const trigger = entry.button.getBoundingClientRect();
    const panel = entry.popover.getBoundingClientRect();
    const width = view.innerWidth ?? 0;
    const height = view.innerHeight ?? 0;
    if (!width || !height) return;
    if (panel.width) {
      const left = trigger.left - panel.width - 7;
      const right = trigger.right + panel.width + 7;
      entry.popover.dataset.side = left < 8 && right <= width - 8 ? "right" : "left";
      const panelHeight = panel.height || Math.min(560, height - 16);
      let top = trigger.top;
      if (top + panelHeight > height - 8) top = height - 8 - panelHeight;
      if (top < 8) top = 8;
      entry.popover.style.top = `${Math.round(top - trigger.top)}px`;
    }
    entry.popover.style.maxHeight = `${Math.max(120, Math.min(560, height - 16))}px`;
  };

  const setOpen = next => {
    removeDismiss();
    open = next;
    for (const [name, entry] of Object.entries(entries)) {
      const visible = next === name;
      entry.popover.hidden = !visible;
      entry.button.setAttribute("aria-expanded", String(visible));
      entry.wrap.classList.toggle("is-open", visible);
      if (visible) placePopover(entry);
    }
    if (!next) return;
    const entry = entries[next];
    dismiss = event => {
      if (entry.wrap.contains(event.target) || element.contains(event.target)) return;
      setOpen(null);
    };
    keydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      entry.button.focus({ preventScroll: true });
    };
    doc().addEventListener("pointerdown", dismiss, true);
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
