/** Compact selection rail with one bounded, left-opening control panel. */
import { t } from '../../i18n.mjs';

export function createRightInspector(host) {
  const doc = host.root.ownerDocument;
  const panel = doc.createElement('aside');
  panel.className = 'jn-right-inspector';
  panel.style.top = '54px';
  panel.setAttribute('aria-label', t('JN.Inspector.Title'));
  panel.innerHTML = '<div class="jn-inspector-scroll"></div>';
  const body = panel.querySelector('.jn-inspector-scroll');
  body.append(host.layers.element, host.selectionBar.element, host.floatingToolbar, host.floatingPopover);
  host.root.append(panel);
  const surface = doc.createElement('div');
  surface.className = 'jn-canvas-viewport';
  surface.append(host.backgroundLayer, host.world);
  host.root.prepend(surface);
  host.canvasViewport = surface;
  let signature = '';
  const anchors = new Map();
  const positionPanel = (trigger, el) => {
    if (!trigger || !el) return;
    anchors.set(el, trigger);
    if (el.hidden || el.style.display === 'none') return;
    const area = host.root.getBoundingClientRect();
    const button = trigger.getBoundingClientRect();
    const parent = (el.offsetParent ?? el.parentElement).getBoundingClientRect();
    const margin = 8;
    const width = Math.max(0, Math.min(200, area.width - 72));
    el.style.width = `${width}px`;
    el.style.maxHeight = `${Math.max(0, area.height - margin * 2)}px`;
    const height = el.getBoundingClientRect().height;
    const left = Math.max(area.left + margin, button.left - width - 6);
    const top = Math.max(area.top + margin, Math.min(button.top, area.bottom - height - margin));
    el.style.left = `${left - parent.left}px`;
    el.style.right = 'auto';
    el.style.top = `${top - parent.top}px`;
  };
  const layout = () => {
    for (const [el, trigger] of anchors) {
      if (!el.isConnected || !trigger.isConnected) { anchors.delete(el); continue; }
      positionPanel(trigger, el);
    }
  };
  const reset = () => {
    host.selectionBar.collapseSections();
    host.inspector.closePopover();
    for (const group of body.querySelectorAll('details')) group.open = false;
    if (host.contextMenu?.classList.contains('jn-stamp-panel')) {
      host.contextMenu.style.display = 'none';
      anchors.get(host.contextMenu)?.setAttribute('aria-expanded', 'false');
    }
  };
  const ensureVisible = () => {
    if (panel.hidden) return;
    const area = surface.getBoundingClientRect();
    if (!area.width || !area.height) return;
    const selected = host.selectedLinkId
      ? [...host.root.querySelectorAll('g[data-id], g[data-pin-link]')]
        .find(el => (el.dataset.id ?? el.dataset.pinLink) === host.selectedLinkId)
      : host.cardEls.get(host.editingNoteId ?? host.getSelectedNoteIds()[0]);
    if (!selected) return;
    const box = selected.getBoundingClientRect();
    const axis = (start, end, low, high) => start < low ? low - start : end > high ? Math.max(high - end, low - start) : 0;
    const dx = axis(box.left, box.right, area.left + 12, area.right - 12);
    const dy = axis(box.top, box.bottom, area.top + 12, area.bottom - 12);
    if (dx || dy) { host.view.x += dx; host.view.y += dy; host.viewport.applyTransform(); }
  };
  const update = () => {
    host.layers.updateControl();
    const kind = host.selectedLinkId && !host.floatingToolbar.hidden ? 'link'
      : host.selectionBar.getSelectedIds().length && !host.selectionBar.element.hidden ? 'note' : '';
    const next = kind ? `${kind}:${host.selectedLinkId ?? host.selectionBar.getSelectedIds().join(',')}` : '';
    const changed = next !== signature;
    const wasHidden = panel.hidden;
    signature = next;
    panel.hidden = !kind;
    // Hidden panels and an unchanged open selection must not force geometry reads. Container
    // and panel resize/toggle handlers still re-layout when their own dimensions change.
    if (!kind) return;
    if (!changed && !wasHidden) return;
    reset();
    ensureVisible();
    layout();
  };
  for (const type of ['pointerdown', 'dblclick', 'wheel', 'contextmenu']) {
    panel.addEventListener(type, event => event.stopPropagation());
  }
  const change = () => {
    if (body.querySelector('.jn-note-control-wrap.is-open') && host.contextMenu?.classList.contains('jn-stamp-panel')) {
      host.contextMenu.style.display = 'none';
      anchors.get(host.contextMenu)?.setAttribute('aria-expanded', 'false');
    }
    for (const wrap of body.querySelectorAll('.jn-note-control-wrap.is-open')) {
      positionPanel(wrap.querySelector('.jn-note-control'), wrap.querySelector('.jn-note-popover'));
    }
    layout();
  };
  panel.addEventListener('keydown', event => {
    const stamp = host.contextMenu;
    if (event.key !== 'Escape' || event.isComposing || !stamp?.classList.contains('jn-stamp-panel')
        || stamp.style.display === 'none') return;
    event.preventDefault(); event.stopPropagation();
    host.contextMenuController.close();
    anchors.get(stamp)?.focus({ preventScroll: true });
  });
  panel.addEventListener('jn-inspector-change', change);
  panel.addEventListener('toggle', change, true);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(change) : null;
  resize?.observe(host.root);
  panel.hidden = true;
  return { element: panel, update, ensureVisible, positionPanel, layout,
    destroy() { resize?.disconnect(); anchors.clear(); } };
}
