/** Immediate lightweight invalid-drop outline for the cards in an active drag. */
export function setMotionInvalidCards(host, ids, invalid) {
  for (const id of ids ?? []) {
    host.cardEls?.get?.(id)?.classList.toggle('jn-board-invalid', !!invalid);
  }
}
/** Reconcile only the participants of a settled gesture against the latest canvas layout.
 * A newer local gesture owns its own preview and must not be repainted by an older reply. */
export function beginLayoutMotionPreview(host, motions) {
  const revisions=host.motionPreviewRevisions ??= new Map();
  const token=new Map();
  for (const {kind,id} of motions ?? []) {
    const key=`${kind}:${id}`, next=(revisions.get(key) ?? 0)+1;
    revisions.set(key,next);token.set(key,next);
  }
  return token;
}
export function reconcileLayoutMotion(host, motions, token=null, {allowActive=false}={}) {
  const active = allowActive ? new Set() : host.input?.activeMotionKeys?.() ?? new Set();
  for (const {kind,id} of motions ?? []) {
    const key=`${kind}:${id}`;
    if (active.has(key)) continue;
    if (token && host.motionPreviewRevisions?.get(key)!==token.get(key)) continue;
    const item = host.layout?.[kind]?.[id];
    if (kind === 'cards') {
      const el = host.cardEls.get(id);
      if (!el || !item) continue;
      const note = host.notesById?.get(id);
      if (typeof note?.system?.body === 'string' || note?.system?.schemaVersion === 2) {
        host.sizing.positionCard(el,item,el.offsetWidth || item.sizing?.width || item.width || 220,
          el.offsetHeight || item.sizing?.minHeight || item.height || 120,item.rotation);
      } else {
        el.style.left = `${item.x}px`;
        el.style.top = `${item.y}px`;
      }
    } else if (kind === 'labels') {
      const el = host.labelEls.get(id);
      if (el && item) { el.style.left = `${item.x}px`; el.style.top = `${item.y}px`; }
    } else if (kind === 'pins') {
      host.groupPinOverrides.delete(`p:${id}`);
    }
  }
  host.links.flushLinkDraw();
}
