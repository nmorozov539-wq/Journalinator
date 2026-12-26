/**
 * Canvas sizing controller.
 *
 * Owns the automatic-sizing measurement cache, the dirty set and
 * the manual/auto preview sets, plus the input/image/font listeners that invalidate them. It
 * writes the host's public sizing fields (`autoSizes`, `sizingDirty`,
 * `autoPreviewIds`, `manualPreviewIds`, `cardSizes`, `unmeasuredCards`, `cardViews`,
 * `fontVersion`, `imageVersion`, `boxMapCache`, `sizingListeners`, `sizingDisposed`) and calls a
 * small, documented set of host integration methods:
 *
 *   host._resolveNoteAppearance(id)   canonical note settings for the measurement view
 *   host._noteRenderer()              canonical body renderer for the measurement view
 *   host._editorContentHeight(note, el)  live in-place source height (editor-owned)
 *   host._paintCanonicalStamp(note, el, options)  stamp slot follows the new box (stamp-owned)
 *   host.scheduleGeometry()           coalesced one-frame geometry pass
 *
 * Measurement math, cache keys, width/height clamps and auto-origin math are unchanged from the
 * canvas class; only the owner moved.
 */
import { getEditorDocument } from "../../edit-session.mjs";
import { t } from "../../i18n.mjs";
import {
  AUTO_MAX_WIDTH, AUTO_MIN_HEIGHT, autoSizeCacheKey, autoSizing, clampManualSizing,
  computeAutoSize
} from "../../sizing/measure.mjs";
import { cardPinOrigin, translateForAutoOrigin } from "../../sizing/geometry.mjs";
import { createCardView } from "../card-view.mjs";

export function createSizingController(host) {
  /**
   * Sizing/geometry listeners. Input, image decode and font readiness all invalidate cached
   * automatic results; the dirty set is flushed by the existing one-frame link draw scheduler.
   */
  function bind() {
    const view = host.root.ownerDocument.defaultView;
    const Abort = view?.AbortController ?? globalThis.AbortController;
    const controller = Abort ? new Abort() : null;
    host.sizingListeners = controller;
    const options = controller ? { signal: controller.signal, capture: true } : true;
    host.root.addEventListener("input", ev => {
      const card = ev.target?.closest?.(".jn-card");
      const id = card?.dataset?.id;
      if (!id || !host.cardEls.has(id)) return;
      host.autoSizes.delete(id);
      host.sizingDirty.add(id);
      host.scheduleGeometry();
    }, options);
    const mediaChanged = ev => {
      const ownerId = ev?.target?.closest?.(".jn-card")?.dataset?.id ?? "";
      if (ownerId && host.cardEls.has(ownerId)) {
        // Only the owning card's measurement changes; keep the rest of the board cached.
        host.cardSizes.delete(ownerId);
        host.autoSizes.delete(ownerId);
        host.measure?.invalidateOwner?.(ownerId);
        host.sizingDirty.add(ownerId);
        host.scheduleGeometry();
        return;
      }
      // Decorative images outside cards do not affect card measurements.
    };
    host.root.addEventListener("load", ev => {
      if (ev.target?.tagName === "IMG") mediaChanged(ev);
    }, options);
    host.root.addEventListener("error", ev => {
      if (ev.target?.tagName === "IMG") mediaChanged(ev);
    }, options);

    const doc = host.root.ownerDocument;
    const fonts = doc.fonts;
    const fontReady = () => {
      if (host.sizingDisposed) return;
      host.fontVersion += 1;
      invalidateAll();
    };
    if (fonts?.ready?.then) Promise.resolve(fonts.ready).then(fontReady, () => {});
    if (typeof fonts?.addEventListener === "function") {
      fonts.addEventListener("loadingdone", fontReady);
      controller.signal.addEventListener("abort",
        () => fonts.removeEventListener("loadingdone", fontReady), { once: true });
    }
  }

  function invalidateAll() {
    host.autoSizes.clear();
    for (const id of host.cardEls.keys()) host.sizingDirty.add(id);
    host.scheduleGeometry();
  }

  /**
   * The editor's textarea is the freshest body while typing; readers use the preview view.
   * When the mounted editor already parsed that exact body, reuse its parse for measurement.
   * The card view still validates body/layout/template and falls back to a fresh parse.
   */
  function editorParsedFor(note, el, body) {
    const entry = getEditorDocument(note?._id);
    if (!entry || entry.body !== body) return null;
    if (!entry.element || !el?.contains?.(entry.element)) return null;
    return entry.parsed;
  }

  function viewForAutoSize(note, view, el, availableWidth = null) {
    if (host.editingNoteId !== note?._id) return view;
    const input = el?.querySelector?.(".jn-source-input");
    if (!input || typeof input.value !== "string") return view;
    const cardData = host.layout.cards?.[note._id] ?? null;
    const sanitizer = globalThis.foundry?.utils?.cleanHTML;
    const appearance = host._resolveNoteAppearance(note._id);
    return createCardView(note, {
      readOnly: false,
      preview: { body: input.value },
      card: cardData,
      sanitizer: typeof sanitizer === "function" ? sanitizer : undefined,
      t,
      appearance,
      renderNote: appearance ? host._noteRenderer() : null,
      document: host.root.ownerDocument,
      measure: host.measure,
      parsed: editorParsedFor(note, el, input.value),
      availableWidth: Number.isFinite(availableWidth) && availableWidth > 0
        ? availableWidth : (host.root.clientWidth > 0 ? host.root.clientWidth : null)
    });
  }

  function computeCardAutoSize(note, view, availableWidth = null) {
    const available = Number.isFinite(availableWidth) && availableWidth > 0
      ? availableWidth
      : (host.root.clientWidth > 0 ? host.root.clientWidth : undefined);
    // Canonical output supplies its own measured proposal (renderer policy, rendered height).
    // It is a proposal only: the existing auto/manual/origin seam still owns persistence.
    if (view?.canonical && view.measurement) {
      const key = [
        "canonical", view.measurement.key ?? "",
        available ?? "full", host.fontVersion, host.imageVersion
      ].join("|");
      const cached = host.autoSizes.get(note._id);
      if (cached?.key === key) return { ...cached.size };
      const proposal = view.measurement;
      const width = Math.min(AUTO_MAX_WIDTH, Math.max(1,
        Number.isFinite(proposal.width) ? proposal.width : 220));
      let height = Math.max(AUTO_MIN_HEIGHT,
        Number.isFinite(proposal.height) ? proposal.height : AUTO_MIN_HEIGHT);
      if (proposal.measured !== true) {
        // No real height was available (delayed image/font, test adapter). Keep the readable
        // legacy content height rather than clipping a long note at the policy floor.
        const fallbackMeasure = typeof host.measure === "function"
          ? payload => {
              const result = host.measure(payload);
              return result === null || result === undefined ? undefined : result;
            }
          : host.measure;
        const fallback = computeAutoSize({
          parsed: view.parsed,
          layout: view.effectiveLayout ?? view.parsed.effectiveLayout,
          skin: view.skin,
          measure: fallbackMeasure,
          availableWidth: available,
          html: view.html,
          ownerId: note._id
        });
        height = Math.max(height, fallback.height);
      }
      const bounded = { width, height };
      host.autoSizes.set(note._id, { key, size: bounded });
      return { ...bounded };
    }
    const key = autoSizeCacheKey({
      parsed: view.parsed,
      layout: view.parsed.effectiveLayout,
      skin: view.skin,
      availableWidth: available,
      fontVersion: host.fontVersion,
      imageVersion: host.imageVersion
    });
    const cached = host.autoSizes.get(note._id);
    if (cached?.key === key) return { ...cached.size };
    const size = computeAutoSize({
      parsed: view.parsed,
      // A selected-but-invalid Profile renders Plain, so its dimensions follow Plain steps.
      layout: view.parsed.effectiveLayout,
      skin: view.skin,
      measure: host.measure,
      availableWidth: available,
      html: view.html,
      ownerId: note._id
    });
    const bounded = {
      width: Math.min(AUTO_MAX_WIDTH, Math.max(1, size.width)),
      height: Math.max(AUTO_MIN_HEIGHT, size.height)
    };
    host.autoSizes.set(note._id, { key, size: bounded });
    return { ...bounded };
  }

  function positionCard(el, card, w, h, rotation) {
    const origin = cardPinOrigin(card);
    if (!origin) return;
    const { x, y } = translateForAutoOrigin({ origin, w, h, rotation });
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }

  /**
   * Write the sizing intent and paper styles for one card without reading its box.
   * Bulk render callers collect these descriptors, let measurement finish in one read pass,
   * then apply positions after all reads. `applyCardSizing` remains the immediate one-card path.
   */
  function prepareCardSizing(note, cardData, view, el, { mode = null, availableWidth = null } = {}) {
    if (!note || !el || !view) return null;
    // Only schema-v2 notes own measured sizing. Old test/import cards keep their measured box
    // and stored top-left; they are never rendered in a real v2 world and must not gain an
    // automatic origin or persisted dimensions.
    const managed = typeof note.system?.body === "string" || note.system?.schemaVersion === 2;
    if (!managed) {
      el.classList.remove("jn-sized");
      el.style.left = `${Number.isFinite(cardData?.x) ? cardData.x : 0}px`;
      el.style.top = `${Number.isFinite(cardData?.y) ? cardData.y : 0}px`;
      return {
        note, cardData, view, el, kind: "unmanaged",
        fallbackW: Number.isFinite(cardData?.width) && cardData.width > 0 ? cardData.width : 220,
        fallbackH: Number.isFinite(cardData?.height) && cardData.height > 0
          ? cardData.height : AUTO_MIN_HEIGHT
      };
    }
    // While a resize gesture is live (or its write is in flight), keep the user's inline
    // manual dimensions even if a ResizeObserver or document update arrives.
    if (!mode && host.manualPreviewIds.has(note._id)) {
      return { note, cardData, view, el, kind: "manual-preview" };
    }
    const requested = mode === "auto" || (!mode && host.autoPreviewIds.has(note._id))
      ? autoSizing()
      : cardData?.sizing;
    const manual = requested?.mode === "manual"
      ? clampManualSizing(requested)
      : null;
    const rotation = Number.isFinite(cardData?.rotation) ? cardData.rotation : view.rotation ?? 0;

    let width;
    let minimumHeight;
    if (manual) {
      width = manual.width;
      minimumHeight = manual.minHeight;
      el.classList.add("jn-sized");
    } else {
      const renderedView = viewForAutoSize(note, view, el, availableWidth);
      // Width belongs to the paper type, never to its current text or inferred presentation.
      // Measure at the final width so wrapping and vertical growth use the visible box.
      const largePaper = note.system?.layout === "profile"
        || ["journalinator:document", "journalinator:profile"].includes(view.requestedRendererId);
      width = largePaper ? 600 : 440;
      const key = ["fixed-width", width, renderedView.measurement?.key ?? "",
        autoSizeCacheKey({ parsed: renderedView.parsed, layout: renderedView.effectiveLayout,
          skin: renderedView.skin, fontVersion: host.fontVersion, imageVersion: host.imageVersion })].join("|");
      const cached = host.autoSizes.get(note._id);
      const auto = cached?.key === key ? cached.size : computeAutoSize({
        parsed: renderedView.parsed,
        layout: renderedView.effectiveLayout ?? renderedView.parsed.effectiveLayout,
        skin: renderedView.skin,
        measure: host.measure,
        html: renderedView.html,
        ownerId: note._id,
        fixedWidth: width
      });
      if (cached?.key !== key) host.autoSizes.set(note._id, { key, size: auto });
      minimumHeight = Math.max(largePaper ? 380 : 240, auto.height);
      el.classList.remove("jn-sized");
    }
    el.style.width = `${width}px`;
    el.style.maxWidth = manual ? '' : `${width}px`;
    el.style.minHeight = `${minimumHeight}px`;
    return {
      note, cardData, view, el, kind: "managed", rotation,
      width, minimumHeight, measuredW: null, measuredH: null
    };
  }

  /** Read finished paper boxes without interleaved writes, then apply positions and caches. */
  function finishCardSizing(descriptors) {
    const list = Array.isArray(descriptors) ? descriptors.filter(Boolean) : [];
    if (!list.length) return 0;
    // While editing, the source mirror owns the true content height. In automatic mode this
    // normally matches the measured preview; in manual mode it is the only thing that can grow
    // the card, so long edits never become an internal textarea scrollbar or get clipped.
    for (const item of list) {
      if (item.kind !== "managed" || host.editingNoteId !== item.note._id) continue;
      const editorHeight = host._editorContentHeight(item.note, item.el);
      if (editorHeight > item.minimumHeight) {
        item.minimumHeight = editorHeight;
        item.editorHeightChanged = true;
      }
    }
    for (const item of list) {
      if (item.editorHeightChanged) item.el.style.minHeight = `${item.minimumHeight}px`;
    }
    // One contiguous read pass: no style/DOM writes between cards, so the browser resolves
    // the finished paper layout once instead of forcing a layout per card.
    for (const item of list) {
      const { el } = item;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      if (item.kind === "unmanaged") {
        item.measuredW = width > 0 ? width : item.fallbackW;
        item.measuredH = height > 0 ? height : item.fallbackH;
      } else if (item.kind === "manual-preview") {
        item.measuredW = width > 0 ? width
          : Number.parseFloat(el.style.width) || 220;
        item.measuredH = height > 0 ? height
          : Number.parseFloat(el.style.minHeight) || AUTO_MIN_HEIGHT;
      } else {
        item.measuredW = width > 0 ? width : item.width;
        item.measuredH = height > 0 ? height : item.minimumHeight;
      }
    }
    for (const item of list) {
      const { note, cardData, view, el } = item;
      if (item.kind === "unmanaged") {
        if (el.isConnected) {
          host.cardSizes.set(note._id, { w: item.measuredW, h: item.measuredH });
          host.unmeasuredCards.delete(note._id);
        } else {
          host.unmeasuredCards.add(note._id);
        }
        host.sizingDirty.delete(note._id);
        continue;
      }
      if (item.kind === "manual-preview") {
        positionCard(el, cardData, item.measuredW, item.measuredH,
          cardData?.rotation ?? view.rotation);
        if (el.isConnected) {
          host.cardSizes.set(note._id, { w: item.measuredW, h: item.measuredH });
          host.unmeasuredCards.delete(note._id);
        }
        host.sizingDirty.delete(note._id);
        continue;
      }
      positionCard(el, cardData, item.measuredW, item.measuredH, item.rotation);
      if (el.isConnected) {
        host.cardSizes.set(note._id, { w: item.measuredW, h: item.measuredH });
        host.unmeasuredCards.delete(note._id);
      } else {
        host.unmeasuredCards.add(note._id);
      }
      host.sizingDirty.delete(note._id);
      host.boxMapCache = null;
    }
    return list.length;
  }

  function applyCardSizing(note, cardData, view, el, options = {}) {
    const item = prepareCardSizing(note, cardData, view, el, options);
    if (!item) return false;
    finishCardSizing([item]);
    return true;
  }

  /** One dirty-card sizing pass; called at the start of refreshGeometry. */
  function applyGeometry(availableWidth = null) {
    if (!host.sizingDirty.size) return;
    const descriptors = [];
    for (const id of [...host.sizingDirty]) {
      const note = host.notesById.get(id);
      const el = host.cardEls.get(id);
      const view = host.cardViews.get(id);
      if (!note || !el || !view) {
        host.sizingDirty.delete(id);
        continue;
      }
      const item = prepareCardSizing(note, host.layout.cards?.[id] ?? {}, view, el,
        { availableWidth });
      if (item) descriptors.push(item);
    }
    finishCardSizing(descriptors);
    for (const item of descriptors) {
      host._paintCanonicalStamp(item.note, item.el,
        { legacyStamp: item.el.dataset.jnLegacyStamp === "1" });
    }
  }

  /** Local immediate automatic preview while the setCardSizing write is in flight. */
  function previewAutomatic(ids) {
    const requested = Array.isArray(ids) ? ids : [];
    for (const id of requested) {
      const note = host.notesById.get(id);
      const el = host.cardEls.get(id);
      const view = host.cardViews.get(id);
      if (!note || !el || !view) continue;
      host.manualPreviewIds.delete(id);
      host.autoPreviewIds.add(id);
      host.autoSizes.delete(id);
      host.sizingDirty.add(id);
      applyCardSizing(note, host.layout.cards?.[id] ?? {}, view, el, { mode: "auto" });
      host._paintCanonicalStamp(note, el, { legacyStamp: el.dataset.jnLegacyStamp === "1" });
    }
    host.scheduleGeometry();
  }

  function dispose() {
    host.sizingListeners?.abort?.();
    host.sizingListeners = null;
    host.sizingDisposed = true;
  }

  return {
    bind, invalidateAll, viewForAutoSize, computeCardAutoSize, positionCard,
    prepareCardSizing, finishCardSizing, applyCardSizing,
    applyGeometry, previewAutomatic, dispose
  };
}
