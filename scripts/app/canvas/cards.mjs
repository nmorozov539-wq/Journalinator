/**
 * Canvas card controller.
 *
 * Owns one card's render identity (the render key), the card and label DOM, the stamp image
 * helper and the per-geometry-pass card-box map/lookup. It reads and writes the host's public
 * canvas state (`notes`, `notesById`, `layout`, `cardEls`, `cardSizes`, `cardViews`,
 * `cardRenderKeys`, `labelEls`, `unmeasuredCards`, `boxMapCache`, `selectedNoteIds`,
 * `selectedNoteId`, `selectedLabelIds`, `editingNoteId`, `readOnly`, `fontVersion`,
 * `imageVersion`, `measure`, `world`, `cardResizeObserver`) and calls a small, documented set of
 * host integration methods:
 *
 *   host.isNoteLocked(id)                  lease lookup
 *   host._resolveNoteAppearance(id)        canonical note settings
 *   host._noteRenderer()                   canonical body renderer
 *   host._resolvePinAppearance(context)    canonical pin settings for the render key
 *   host._applyCanonicalNotePaper(paper, view)  paper material/effects (appearance-owned)
 *   host._applyNoteDiagnostics(el, view)   appearance diagnostics (appearance-owned)
 *   host._paintCanonicalStamp(note, el, options)  canonical stamp slot (stamp-owned)
 *   host._renderCardPins(el, note, card, attachment)  pin projection (pin-owned)
 *   host._stampColor(color)                stamp ink fallback
 *   host._requestEdit(id, point, options)  placeholder entry into the editor
 *   host._warnReadOnly() / host._warnLocked() / host._confirmUnlock(id)  editor guards
 *   host.sizing.applyCardSizing(...)       automatic/manual measurement and placement
 *
 * Link drawing, pins, stamps, the appearance note paper, diagnostics and editor content stay on
 * the host; the card controller only calls the boundaries above.
 */
import { getNoteEditor, getNotePreview } from "../../edit-session.mjs";
import { amberInkFilter, isAmberStamp } from "../../appearance/render/amber-art.mjs";
import { t } from "../../i18n.mjs";
import { resolveAttachment } from "../../presentation.mjs";
import { AUTO_MIN_HEIGHT } from "../../sizing/measure.mjs";
import { DEFAULT_STAMP_CORNER, isStampCorner, stampUrl } from "../../stamps.mjs";
import { tearPolygon, tearSeed } from "../../tear.mjs";
import { createCardView } from "../card-view.mjs";

export function createCardController(host) {
  /** Structural identity for skipping unchanged card DOM during a document update. */
  function cardRenderKey(note, stamp, availableWidth = null, pinsByNote = null, labelsByNote = null) {
    const appearance = host._resolveNoteAppearance(note._id);
    const stampAppearance = typeof host.callbacks.resolveStampAppearance === "function"
      ? host.callbacks.resolveStampAppearance(note._id) : null;
    const locked = host.isNoteLocked(note._id);
    const preview = locked ? getNotePreview(note._id) : null;
    const system = note.system ?? {};
    const card = host.layout.cards?.[note._id] ?? null;
    const attachedPins = pinsByNote ? (pinsByNote.get(note._id) ?? []) : [];
    const attachedLabels = labelsByNote ? (labelsByNote.get(note._id) ?? []) : [];
    const pinAppearances = Object.keys(card?.anchors ?? {}).map(anchorId =>
      JSON.stringify(host._resolvePinAppearance?.({ attached: true, noteId: note._id, anchorId }) ?? null));
    const lock = locked ? getNoteEditor(note._id) : null;
    const author = game.users?.get?.(system.authorId);
    const stampKey = stamp
      ? `${stamp.dataset?.stampLabelId ?? ""}:${stamp.dataset?.sealCorner ?? ""}:${stamp.getAttribute?.("style") ?? ""}`
      : "";
    return [
      system.body ?? "",
      system.revision ?? 0,
      system.layout ?? "",
      JSON.stringify(system.skin ?? {}),
      JSON.stringify(system.template ?? null),
      JSON.stringify(system.attachment ?? null),
      appearance?.key ?? (appearance ? JSON.stringify(appearance) : ""),
      JSON.stringify(stampAppearance),
      JSON.stringify(pinAppearances),
      preview?.sequence ?? "",
      preview?.body ?? "",
      JSON.stringify(card),
      JSON.stringify(attachedPins),
      JSON.stringify(attachedLabels),
      Number.isFinite(availableWidth) ? String(availableWidth) : "full",
      host.fontVersion,
      host.imageVersion,
      locked ? 1 : 0,
      lock?.userName ?? "",
      lock?.leaseToken ?? "",
      host.editingNoteId === note._id ? 1 : 0,
      host.readOnly ? 1 : 0,
      host.dimMatch(note) ? 1 : 0,
      host.selectedNoteIds.has(note._id) || host.selectedNoteId === note._id ? 1 : 0,
      author?.color ?? "",
      stampKey
    ].join("|");
  }

  // Bulk updates prepare every changed card first, measure all finished paper boxes in one
  // contiguous read pass, then position cards and project pins. Single-card callers and tests
  // calling renderCard directly keep the immediate write-measure-finish path.
  let batch = null;

  function beginBatch() {
    if (!batch) batch = { records: [] };
    return batch;
  }

  function prepareCard(note, stamp, availableWidth = null) {
    const cardData = host.layout.cards?.[note._id] ?? { x: 0, y: 0, rotation: 0 };
    const locked = host.isNoteLocked(note._id);
    const editing = host.editingNoteId === note._id;
    const preview = locked ? getNotePreview(note._id) : null;
    const sanitizer = globalThis.foundry?.utils?.cleanHTML;
    const appearance = host._resolveNoteAppearance(note._id);
    const width = availableWidth ?? (host.root.clientWidth > 0 ? host.root.clientWidth : null);
    const view = createCardView(note, {
      readOnly: host.readOnly || locked,
      preview,
      card: cardData,
      sanitizer: typeof sanitizer === "function" ? sanitizer : undefined,
      t,
      appearance,
      renderNote: appearance ? host._noteRenderer() : null,
      document: host.root.ownerDocument,
      measure: host.measure,
      availableWidth: width
    });

    let el = host.cardEls.get(note._id);
    if (!el) {
      el = document.createElement("div");
      el.className = "jn-card";
      el.dataset.id = note._id;
      el.tabIndex = 0;
      el.innerHTML = `
        <div class="jn-lock-badge" role="status" hidden>
          <i class="fa-solid fa-lock" aria-hidden="true"></i>
          <span class="jn-lock-text"></span>
          <button type="button" class="jn-lock-unlock" hidden></button>
        </div>
        <div class="jn-card-paper">
          <div class="jn-note-body"></div>
        </div>
        <button type="button" class="jn-card-image-add"
          aria-label="${t("JN.NoteControls.AddImage")}" title="${t("JN.NoteControls.AddImage")}">
          <i class="fa-solid fa-camera" aria-hidden="true"></i>
          <span class="jn-note-control-plus" aria-hidden="true">+</span>
        </button>
        <div class="jn-card-stamps"></div>
        <svg class="jn-card-canonical-stamp" aria-hidden="true"></svg>
        <b class="jn-card-resize"></b>
      `;
      el.querySelector(".jn-lock-unlock").addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        void host._confirmUnlock(note._id);
      });
      const imageAdd = el.querySelector(".jn-card-image-add");
      imageAdd.addEventListener("pointerdown", event => {
        // The card root starts selection/drag on pointerdown; the quick action owns its click.
        // Prevent the button from stealing focus from an active editor field before the picker.
        event.preventDefault();
        event.stopPropagation();
      });
      imageAdd.addEventListener("mousedown", event => {
        event.preventDefault();
      });
      imageAdd.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        const id = el.dataset.id;
        if (host.readOnly || host.isNoteLocked(id)) return;
        host.callbacks.onAddImage?.([id]);
      });
      // R2: a placeholder is an entry point into the editor. It must be handled before the
      // canvas double-click path so a single click selects that slot for replacement.
      el.querySelector(".jn-note-body").addEventListener("click", event => {
        const placeholder = event.target.closest?.("[data-jn-placeholder]");
        if (!placeholder) return;
        event.preventDefault();
        event.stopPropagation();
        const id = el.dataset.id;
        if (host.readOnly) return host._warnReadOnly();
        if (host.isNoteLocked(id)) return host._warnLocked();
        const slot = placeholder.dataset.jnPlaceholder;
        if (!slot) return;
        host._requestEdit(id, { clientX: event.clientX, clientY: event.clientY }, { slot });
      });
      host.world.appendChild(el);
      host.cardEls.set(note._id, el);
      host.cardResizeObserver?.observe(el, { box: "border-box" });
    }
    el.className = [
      ...view.classes,
      host.selectedNoteIds.has(note._id) || note._id === host.selectedNoteId ? "selected" : "",
      locked ? "jn-being-edited" : "",
      editing ? "jn-editing" : "",
      host.dimMatch(note) ? "" : "jn-dimmed"
    ].filter(Boolean).join(" ");

    for (const [property, value] of Object.entries(view.cssVars)) {
      el.style.setProperty(property, value);
    }
    // The board geometry code and selection outline still read the short token.
    el.style.setProperty("--jn-rotation", view.cssVars["--jn-note-rotation"]);

    if (!view.canonical && view.skin.torn) {
      el.style.setProperty("--jn-tear", tearPolygon(note._id));
      el.dataset.tearSeed = String(tearSeed(note._id));
    } else {
      el.style.removeProperty("--jn-tear");
      delete el.dataset.tearSeed;
    }

    // Card classes/appearance feed the shared mask silhouette; invalidate this card's cached
    // polygon so the next link draw updates it in place without rebuilding paths.
    host.maskShapePoints?.delete?.(String(note._id));

    // Any render can change the paper's intrinsic size, so the next geometry pass re-measures.
    host.cardSizes.delete(note._id);
    host.cardViews.set(note._id, view);

    const author = game.users.get(note.system.authorId);
    el.style.setProperty("--jn-author-color", author?.color ?? "#8d8d97");

    // Fold the canonical paper material/effects into the one host paper rectangle. This never
    // touches the card root, source surface, selection outline or resize handle.
    host._applyCanonicalNotePaper(el.querySelector(".jn-card-paper"), view);
    host._applyNoteDiagnostics(el, view);

    // Never rebuild the rendered body under an open editor: a remote update must not reset the
    // caret, selection, IME composition or undo history. The read body is simply hidden by CSS.
    const content = el.querySelector(".jn-note-body");
    if (!editing && content.innerHTML !== view.html) content.innerHTML = view.html;
    if (view.effectiveLayout === "profile") {
      const portrait = content.querySelector("img");
      if (portrait) portrait.classList.add("jn-profile-portrait");
    }
    // Write sizing intent now; the finished paper is measured in finishCardSizing after every
    // changed card's DOM writes are complete.
    let plan = null;
    if (typeof host.sizing.prepareCardSizing === "function") {
      plan = host.sizing.prepareCardSizing(note, cardData, view, el, { availableWidth: width });
    } else {
      host.sizing.applyCardSizing(note, cardData, view, el, { availableWidth: width });
    }
    return { note, stamp, cardData, el, locked, plan };
  }

  function finishCardChrome({ note, stamp, cardData, el, locked }) {
    const badge = el.querySelector(".jn-lock-badge");
    badge.hidden = !locked;
    if (locked) {
      const lease = getNoteEditor(note._id);
      const name = String(lease?.userName ?? "").trim();
      el.querySelector(".jn-lock-text").textContent = name
        ? t("JN.Lock.Editing", { name })
        : t("JN.Lock.SomeoneEditing");
      const unlock = el.querySelector(".jn-lock-unlock");
      // Independent editing has no GM revocation protocol: forceUnlockNote is refused, so the
      // GM unlock control is never shown. The badge, holder name and automatic peer-lease
      // expiry remain visible/active.
      unlock.hidden = true;
      unlock.textContent = t("JN.Lock.Unlock");
      unlock.setAttribute("aria-label", t("JN.Lock.UnlockNote", { name: name || t("JN.Lock.Someone") }));
    }

    const stampSlot = el.querySelector(".jn-card-stamps");
    el.dataset.jnLegacyStamp = stamp ? "1" : "0";
    if (stamp) el.dataset.sealCorner = stamp.dataset.sealCorner;
    else delete el.dataset.sealCorner;
    stampSlot.replaceChildren(...(stamp ? [stamp] : []));
    // The canonical slot is decoration only: it sits outside the paper/body, never contributes
    // to measurement and is skipped while a projected legacy label still owns the visual.
    host._paintCanonicalStamp(note, el, { legacyStamp: !!stamp });
    // Pin projection consumes the finished paper box cached by sizing before any pin DOM is
    // written, so one batch never forces a layout while projecting attached pins.
    host._renderCardPins(el, note, cardData, resolveAttachment(note));
  }

  function renderCard(note, stamp, availableWidth = null) {
    const record = prepareCard(note, stamp, availableWidth);
    if (batch) {
      batch.records.push(record);
      return;
    }
    if (record.plan) host.sizing.finishCardSizing([record.plan]);
    finishCardChrome(record);
  }

  function endBatch() {
    const current = batch;
    batch = null;
    if (!current?.records.length) return;
    const plans = current.records.map(record => record.plan).filter(Boolean);
    if (plans.length) host.sizing.finishCardSizing(plans);
    for (const record of current.records) finishCardChrome(record);
  }

  function stampImage(labelId, data, url) {
    const image = document.createElement("img");
    image.className = "jn-stamp";
    if (isAmberStamp(`journalinator:stamp-${data.stamp}`)) {
      image.classList.add('jn-stamp-wax');
      image.style.filter = amberInkFilter(host._stampColor(data.color));
    }
    image.classList.toggle("jn-label-selected", host.selectedLabelIds.has(labelId));
    image.dataset.stampLabelId = labelId;
    image.dataset.sealCorner = isStampCorner(data.corner) ? data.corner : DEFAULT_STAMP_CORNER;
    image.src = url;
    image.alt = t(`JN.Stamp.${data.stamp}`);
    image.style.setProperty("--jn-seal-color", host._stampColor(data.color));
    // Ink stamps are painted through the glyph's alpha (see stylized.css). Use the resolved
    // absolute src for the mask so a route prefix or the current game URL cannot make the
    // glyph layer fail while leaving a textured square of noise behind.
    const maskUrl = String(image.src || url).replace(/"/g, "%22");
    image.style.setProperty("--jn-stamp-url", `url("${maskUrl}")`);
    let hash = 0;
    for (const ch of String(labelId)) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
    image.style.setProperty("--jn-stamp-tilt", `${(Math.abs(hash) % 17) - 8}deg`);
    image.classList.toggle("jn-stamp-colored", !!data.color);
    image.title = image.alt;
    image.draggable = false;
    return image;
  }

  function renderLabel(id, data) {
    let el = host.labelEls.get(id);
    if (!el) {
      el = document.createElement("div");
      el.className = "jn-label";
      el.dataset.id = id;
      host.world.appendChild(el);
      host.labelEls.set(id, el);
    }
    el.style.left = `${data.x}px`;
    el.style.top = `${data.y}px`;
    el.style.fontSize = `${data.size ?? 14}px`;
    el.style.color = data.color || "";
    el.classList.toggle("jn-label-hidden", !!data.hidden);
    el.classList.toggle("jn-label-selected", host.selectedLabelIds.has(id));
    const url = stampUrl(data.stamp);
    if (url) el.replaceChildren(stampImage(id, data, url));
    else el.textContent = data.text ?? "";
  }

  /** One card-box map per geometry pass; callers never rebuild it per link/pin. */
  function boxMap() {
    if (host.boxMapCache) return host.boxMapCache;
    host.boxMapCache = new Map([...host.cardEls.keys()].map(id => [id, cardBox(id)]));
    return host.boxMapCache;
  }

  function cardBox(id) {
    const data = host.layout.cards?.[id] ?? { x: 0, y: 0 };
    const el = host.cardEls.get(id);
    const liveX = Number.parseFloat(el?.style.left);
    const liveY = Number.parseFloat(el?.style.top);
    // Width/height change only on render, resize or a ResizeObserver callback. Reusing the last
    // measurement avoids forcing a full board layout on every drag frame (the path endpoints
    // still read live x/y, which is all a card move changes).
    let size = host.cardSizes.get(id);
    if (!size) {
      // Measure each axis independently: a test/embedded DOM may expose a real height while a
      // manual width supplies the other axis. Only a fully known box is cacheable.
      const measuredW = el?.offsetWidth > 0 ? el.offsetWidth : 0;
      const measuredH = el?.offsetHeight > 0 ? el.offsetHeight : 0;
      const manualW = Number.parseFloat(el?.style.width);
      const manualH = Number.parseFloat(el?.style.minHeight);
      const knownW = measuredW || (Number.isFinite(manualW) && manualW > 0 ? manualW : 0);
      const knownH = measuredH || (Number.isFinite(manualH) && manualH > 0 ? manualH : 0);
      if (el?.isConnected && knownW > 0 && knownH > 0) {
        size = { w: knownW, h: knownH };
        host.cardSizes.set(id, size);
        host.unmeasuredCards.delete(id);
      } else {
        // Detached or otherwise nonmeasurable: paint with known/manual/placeholder dimensions only.
        // Never cache these, because the connected refresh must measure the finished card.
        size = {
          w: knownW > 0 ? knownW : 220,
          h: knownH > 0 ? knownH : AUTO_MIN_HEIGHT
        };
        if (el) host.unmeasuredCards.add(id);
      }
    }
    return {
      x: Number.isFinite(liveX) ? liveX : data.x,
      y: Number.isFinite(liveY) ? liveY : data.y,
      w: size.w,
      h: size.h,
      rotation: data.rotation ?? 0
    };
  }

  return {
    cardRenderKey, renderCard, beginBatch, endBatch, stampImage, renderLabel, boxMap, cardBox
  };
}
