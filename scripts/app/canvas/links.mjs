/**
 * Canvas link/thread controller.
 *
 * Owns the note-link SVG: the drawn thread nodes and hit paths, the per-link resolved
 * cosmetics/signature, the in-place geometry fast path, the shared fade mask and card
 * silhouettes, the spring animation loop and the coalesced link-draw queue/flush.
 *
 * It reads and writes the host's public canvas state (`threads`, `linksById`, `linkSignature`,
 * `linkCosmeticsCache`, `linkGroupEls`, `linkHitEls`, `maskShapeEls`, `maskShapePoints`,
 * `threadMaskId`, `movingThreads`, `threadFrame`, `threadTime`,
 * `hoverNoteId`, `focusedNoteId`, `linkDrawTimer`, `linkDrawCancel`, `notes`,
 * `layout`, `cardEls`, `selectedLinkId`, `dimMatch`, `root`, `svg`, `linkHits`, `pinDrag`,
 * `pinOverride`, `boxMapCache`) and calls a small, documented set of host integration methods:
 *
 *   host._boxMap() / host._cardBox(id)       measured card boxes (one map per pass)
 *   host._resolveLinkAppearance(context)     canonical link look (appearance-owned)
 *   host._canonicalHostMarkup(appearance, strokes)  canonical markup placeholder
 *   host._mountCanonicalLink(group, ...)     swap the placeholder for renderer output
 *   host._visibleEndpointPin(noteId, anchorId)  endpoint dot visibility (pin-owned)
 *   host._pinPoint(ref, boxes)               live/attached pin point (pin-owned)
 *   host._cardAnchor(noteId, anchorId)       persisted anchor projection (anchor-owned)
 *   host._anchorWorldAttachment(box, anchor) world anchor point (anchor-owned)
 *   host._syncPinPositions() / host._drawPinLinks()  pin-link lifecycle (pin-owned)
 *   host._syncFloatingToolbar()              right-panel selection state
 *   host.isNoteLocked(noteId)                lease lookup for the link guard
 *   host.refreshGeometry()                   the coalesced geometry pass
 *   host.routes.routeWorldPoints(link, boxes) routed note waypoints (route-owned)
 */
import { readLinks } from "../../board/link-store.mjs";
import { endpointPinRef, isCollapsedPinThread } from "../../board/pin-merge.mjs";
import { updateAmberThreads } from "../../appearance/render/amber-art.mjs";
import {
  CARD_SIDES, MAX_THREAD_PINS, THREAD_PIN_RADIUS, cardEdgeAt, moveThreadPin,
  threadAttachment, validThreadPin
} from "../../card-ports.mjs";
import { pinRef } from "../../board-pins.mjs";
import { pinnedThreadPath, threadLayerSpecs, ThreadMotion, THREAD_SPRING_ANIMATION } from "../../link-thread.mjs";
import { threadClasses, threadStrokes, threadStyle, updateThreadTails } from "../../thread-render.mjs";
import { normalizeLinkColor } from "../../link-colors.mjs";
import { resolveLinkCosmetics } from "../../presentation.mjs";
import { resolveAuthorColor, gameUserColor } from "../../author-colors.mjs";
import { resolveSilhouette, silhouetteWorldPoints } from "../../appearance/render/silhouette.mjs";

function polygonBounds(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const point of points ?? []) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

function boundsOverlap(a, b) {
  return !!a && !!b && a.minX <= b.maxX && a.maxX >= b.minX
    && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** Parses the M/Q path data produced by pinnedThreadPath into curves plus a conservative box. */
function parseThreadPath(d) {
  const tokens = String(d ?? "").match(/[a-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const curves = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let index = 0, command = "", current = null;
  const number = () => {
    const value = Number(tokens[index++]);
    return Number.isFinite(value) ? value : null;
  };
  const include = point => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  };
  let guard = tokens.length * 2 + 4;
  while (index < tokens.length && guard-- > 0) {
    const token = tokens[index];
    if (/^[a-z]$/i.test(token)) {
      if (token !== token.toUpperCase()) return null;
      command = token;
      index += 1;
      continue;
    }
    if (command === "M") {
      const x = number(), y = number();
      if (x === null || y === null) return null;
      current = { x, y };
      include(current);
      command = "L";
      continue;
    }
    if (command === "L") {
      const x = number(), y = number();
      if (!current || x === null || y === null) return null;
      const to = { x, y };
      curves.push({ from: current, control: null, to });
      include(to);
      current = to;
      continue;
    }
    if (command === "Q") {
      const cx = number(), cy = number(), x = number(), y = number();
      if (!current || cx === null || cy === null || x === null || y === null) return null;
      const control = { x: cx, y: cy }, to = { x, y };
      curves.push({ from: current, control, to });
      include(control);
      include(to);
      current = to;
      continue;
    }
    return null;
  }
  if (!Number.isFinite(minX) || !curves.length) return null;
  return { curves, bounds: { minX, minY, maxX, maxY } };
}

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > point.y) !== (b.y > point.y)
        && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function orientation(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a, b, point) {
  const epsilon = 1e-9;
  return point.x >= Math.min(a.x, b.x) - epsilon && point.x <= Math.max(a.x, b.x) + epsilon
    && point.y >= Math.min(a.y, b.y) - epsilon && point.y <= Math.max(a.y, b.y) + epsilon;
}

function segmentsIntersect(a, b, c, d) {
  const epsilon = 1e-9;
  const o1 = orientation(a, b, c), o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a), o4 = orientation(c, d, b);
  if (((o1 > epsilon && o2 < -epsilon) || (o1 < -epsilon && o2 > epsilon))
      && ((o3 > epsilon && o4 < -epsilon) || (o3 < -epsilon && o4 > epsilon))) return true;
  if (Math.abs(o1) <= epsilon && onSegment(a, b, c)) return true;
  if (Math.abs(o2) <= epsilon && onSegment(a, b, d)) return true;
  if (Math.abs(o3) <= epsilon && onSegment(c, d, a)) return true;
  if (Math.abs(o4) <= epsilon && onSegment(c, d, b)) return true;
  return false;
}

function segmentTouchesPolygon(a, b, polygon) {
  if (pointInPolygon(a, polygon) || pointInPolygon(b, polygon)) return true;
  for (let i = 0; i < polygon.length; i++) {
    const c = polygon[i], d = polygon[(i + 1) % polygon.length];
    if (segmentsIntersect(a, b, c, d)) return true;
  }
  return false;
}

function curveTouchesPolygon(curve, polygon) {
  if (!curve.control) return segmentTouchesPolygon(curve.from, curve.to, polygon);
  const { from, control, to } = curve;
  const length = Math.hypot(control.x - from.x, control.y - from.y)
    + Math.hypot(to.x - control.x, to.y - control.y);
  const steps = Math.max(4, Math.min(32, Math.ceil(length / 24)));
  let previous = from;
  for (let step = 1; step <= steps; step++) {
    const t = step / steps, u = 1 - t;
    const point = {
      x: u * u * from.x + 2 * u * t * control.x + t * t * to.x,
      y: u * u * from.y + 2 * u * t * control.y + t * t * to.y
    };
    if (segmentTouchesPolygon(previous, point, polygon)) return true;
    previous = point;
  }
  return false;
}

function pathTouchesPolygon(geometry, polygon) {
  if (!geometry || !polygon?.length) return false;
  const box = polygonBounds(polygon);
  if (!boundsOverlap(geometry.bounds, box)) return false;
  return geometry.curves.some(curve => curveTouchesPolygon(curve, polygon));
}


export function createLinkController(host) {
  let activeMaskIds = new Set();
  let maskedLinkStrokes = new Set();
  const pathGeometry = new WeakMap();
  // The full rebuild installs these nodes; geometry-only frames reuse the references instead of
  // querying the SVG subtree on every drag frame. `structureReady` flips once a full rebuild has
  // populated every group/hit/mask node the partial path needs.
  let structureReady = false;
  let maskEl = null;
  let maskRectEl = null;
  // Card drags may temporarily suspend only the hover/focus fade contribution for the cards
  // actually being moved. The host's hover/focus/editing state itself is never changed.
  let suspendedFadeIds = new Set();

  function noteAuthorFor(noteId) {
    if (!noteId) return "";
    const note = host.notesById?.get?.(noteId)
      ?? (host.notes ?? []).find?.(entry => entry?._id === noteId);
    return typeof note?.system?.authorId === "string" ? note.system.authorId : "";
  }

  /** Author-derived muted thread colour; canonical resolution wins when supplied. */
  function threadColorFor(entry) {
    if (typeof entry?.canonical?.threadColor === "string" && entry.canonical.threadColor) {
      return entry.canonical.threadColor;
    }
    const noteId = entry?.note?._id ?? entry?.noteId ?? "";
    return resolveAuthorColor({
      creatorId: typeof entry?.link?.createdBy === "string" ? entry.link.createdBy : "",
      noteAuthorId: entry?.note?.system?.authorId ?? noteAuthorFor(noteId),
      colorFor: gameUserColor,
      muted: true
    }).color;
  }

  /** Canonical links keep the legacy hit/tail update behaviour without rebuilding the group. */
  function applyCanonicalGeometry(thread, path, start, end, { amber = true } = {}) {
    if (!thread) return;
    thread.canonicalLayers?.forEach(layer => layer.setAttribute("d", path));
    if (amber) updateAmberThreads(thread.group, path);
    else for (const rope of thread.amberRopes ?? []) rope.style.display = "none";
    updateThreadTails(thread.canonicalTails, start, end);
    thread.lines?.forEach(line => line.setAttribute("d", path));
    updateThreadTails(thread.tails, start, end);
  }

  /** Older links have no pinned side. Route them through the side facing the other card. */
  function facingSide(a, b) {
    return cardEdgeAt(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 }).side;
  }

  /** True when either endpoint of the link is currently leased by another editor. */
  function linkLocked(link) {
    return !!link && (
      (typeof link.sourceId === "string" && host.isNoteLocked(link.sourceId))
      || (typeof link.targetId === "string" && host.isNoteLocked(link.targetId))
    );
  }

  /** Cached cosmetic resolution keyed by the link object and the only writable fields. */
  function cosmeticsFor(link) {
    const key = [
      normalizeLinkColor(link?.color), link?.material ?? "", link?.thickness ?? "",
      link?.pattern ?? "", link?.lineStyle ?? "", link?.ends ?? "", link?.secondaryColor ?? ""
    ].join("\u0000");
    const cached = host.linkCosmeticsCache.get(link);
    if (cached && cached.key === key) return cached.value;
    const value = resolveLinkCosmetics(link);
    host.linkCosmeticsCache.set(link, { key, value });
    return value;
  }

  function drawLinks({
    dirtyCards = null, dirtyPins = null, syncToolbar = true, geometryOnly = false,
    deferMaskSync = false
  } = {}) {
    host.boxMapCache = null;
    const boxes = host._boxMap();
    if (geometryOnly && drawGeometryOnly({ boxes, dirtyCards, dirtyPins, deferMaskSync })) return true;
    const links = [];

    for (const note of host.notes) {
      for (const link of readLinks(note)) {
        if (!host.cardEls.has(note._id) || !host.cardEls.has(link.targetId)
            || (isCollapsedPinThread(link, note._id)
              && host._pinPoint(endpointPinRef(link, note._id, "source"), boxes))) continue;
        const a = boxes.get(note._id), b = boxes.get(link.targetId);
        const sourceSide = CARD_SIDES.includes(link.sourceSide) ? link.sourceSide : facingSide(a, b);
        const targetSide = CARD_SIDES.includes(link.targetSide) ? link.targetSide : facingSide(b, a);
        links.push({ note, link, sourceSide, targetSide });
      }
    }
    // Pin links are stored in `layout.pinLinks`, not in a note's `system.links`, so they are not
    // part of `links`. Keep a selected one while it still exists: a style write re-renders the
    // board and must not close the inspector between two edits. Only a removed link deselects.
    const pinLinks = host.layout.pinLinks ?? {};
    const liveLinkIds = new Set(links.map(({ link }) => link.id));
    for (const [id, link] of Object.entries(pinLinks)) {
      if (link) liveLinkIds.add(id);
    }
    for (const id of [...host.selectedLinkIds]) {
      if (!liveLinkIds.has(id)) host.selectedLinkIds.delete(id);
    }
    if (host.selectedLinkId && !liveLinkIds.has(host.selectedLinkId)) host.selectedLinkId = null;

    const animate = THREAD_SPRING_ANIMATION && host.root.isConnected
      && !host.root.ownerDocument.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const dimmedIds = new Set(host.notes.filter(n => !host.dimMatch(n)).map(n => n._id));
    const geometryKeys = new Map();
    for (const entry of links) {
      geometryKeys.set(String(entry.link.id), linkGeometryKey(entry));
    }
    const changedGeometry = new Set();
    if (host.linkGeometryKeys instanceof Map) {
      for (const [id, key] of geometryKeys) {
        if (host.linkGeometryKeys.get(id) !== key) changedGeometry.add(id);
      }
    }
    // Resolve once per link: the same value drives the signature and the painted strokes.
    for (const entry of links) {
      entry.canonical = host._resolveLinkAppearance({
        noteId: entry.note._id, linkId: entry.link.id, boardPin: false, link: entry.link
      });
    }
    const signature = linkSignature(links, boxes, dimmedIds);

    // A drag only moves cards: link topology, cosmetics and state are unchanged, so rebuild the
    // geometry of only the threads whose endpoints, routed notes or attached pins changed.
    if (signature === host.linkSignature && linkStructureReady(links)) {
      const affected = (dirtyCards || dirtyPins || changedGeometry.size)
        ? links.filter(entry => changedGeometry.has(String(entry.link.id))
          || linkAffected(entry, dirtyCards, dirtyPins))
        : links;
      let geometryUpdated = true;
      if (affected.length) {
        geometryUpdated = updateLinkGeometry(affected, boxes, animate, dimmedIds, {
          partial: true, dirtyCards, deferMaskSync
        });
      }
      if (geometryUpdated) {
        const needsMask = !affected.length && (
          dirtyCards === null
          || Boolean(dirtyCards?.size || dirtyPins?.size || changedGeometry.size)
          || !maskMembershipReady(boxes)
        );
        if (!needsMask || updateThreadMask(boxes, host.threads, { dirtyIds: dirtyCards })) {
          if (!affected.length && !deferMaskSync) syncMaskState();
          host.linkGeometryKeys = geometryKeys;
          host.linkStructureDirty = false;
          if (syncToolbar) host._syncFloatingToolbar();
          return false;
        }
      }
    }

    host.linksById = new Map();
    let body = "";
    let hits = "";
    const threads = new Map();
    const canonicalMounts = [];
    for (const entry of links) {
      const { note, link, canonical, sourceSide, targetSide } = entry;
      const { p, r, cosmetics, pins, routePoints, waypoints, motion, slack } = resolveThread(entry, boxes, animate);
      const threadColor = threadColorFor(entry);
      threads.set(link.id, {
        start: p, end: r, pins, routePoints, waypoints, motion, slack, color: threadColor,
        noteId: note._id, link, sourceSide, targetSide, canonical
      });
      const { path: d, center: { x: mx, y: my }, start, end } = pinnedThreadPath(p, r, waypoints, motion, slack);
      // No arrowheads and no direction UI: a thread is an undirected visual relationship.
      const endpoint = (anchor, attached) => `<circle class="jn-thread-pin${attached ? " jn-thread-pin-attached" : ""}" cx="${anchor.x - anchor.nx * THREAD_PIN_RADIUS}"
          cy="${anchor.y - anchor.ny * THREAD_PIN_RADIUS}"/>`;
      const dimmed = dimmedIds.has(note._id) || dimmedIds.has(link.targetId);
      const selected = link.id === host.selectedLinkId || host.selectedLinkIds.has(link.id);
      const linkId = foundry.utils.escapeHTML(String(link.id ?? ""));
      const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);

      const linkClasses = threadClasses({
        color: link.color, cosmetics, hidden: !!link.hidden,
        extra: [
          selected ? "jn-link-selected" : "",
          host.routeDrop?.linkId === link.id ? "jn-link-drop-target" : "",
          dimmed ? "jn-link-dimmed" : "",
          link.hidden ? "jn-link-hidden" : "",
          link.hint ? "jn-link-hint" : ""
        ]
      });
      const strokes = threadStrokes({
        d, cosmetics, start, end, hidden: !!link.hidden
      });
      // Threads carry no text. Notes placed next to a thread say what it means; a hinted
      // thread keeps only its spark so GM hints stay findable.
      body += `<g data-id="${linkId}" class="${linkClasses}" style="${threadStyle(specs, threadColor)}">
        ${host._canonicalHostMarkup(canonical, strokes)}
        ${endpoint(start, !!link.sourcePinRef || host._visibleEndpointPin(note._id, link.sourceAnchorId))}
        ${endpoint(end, !!link.targetPinRef || host._visibleEndpointPin(link.targetId, link.targetAnchorId))}
        ${pins.map((pin, index) => `<circle class="jn-thread-pin jn-board-pin" data-pin-index="${index}" cx="${pin.x}" cy="${pin.y}"/>`).join("")}
        ${link.hint ? `<text class="jn-link-label" x="${mx}" y="${my + 4}">&#10022;</text>` : ""}
      </g>`;
      hits += `<path class="jn-link-hit" data-id="${linkId}" d="${d}"/>`;
      if (canonical) {
        canonicalMounts.push({
          id: link.id,
          appearance: link.hidden ? { ...canonical, pattern: "continuous" } : canonical,
          d, start, end, fallback: strokes
        });
      }

      host.linksById.set(link.id, { sourceId: note._id, targetId: link.targetId, mx, my, ...link });
    }

    host.svg.innerHTML = threadMask(boxes, threads) + body;
    host.linkHits.innerHTML = hits;
    maskEl = host.svg.querySelector("mask");
    maskRectEl = maskEl?.querySelector(".jn-thread-mask-bg") ?? null;
    structureReady = !!maskRectEl;
    host.linkGroupEls = new Map([...host.svg.querySelectorAll("g[data-id]")].map(group => [group.dataset.id, group]));
    host.linkHitEls = new Map([...host.linkHits.querySelectorAll(".jn-link-hit")].map(hit => [hit.dataset.id, hit]));
    host.maskShapeEls = new Map([...host.svg.querySelectorAll(".jn-thread-mask-shape")]
      .map(shape => [String(shape.dataset.noteId ?? ""), shape]));
    host.maskShapePoints = new Map([...boxes].map(([id, box]) => [String(id), cardSilhouette(id, box)]));
    for (const mount of canonicalMounts) {
      const group = host.linkGroupEls.get(String(mount.id));
      host._mountCanonicalLink(group, mount.appearance, mount.d, mount.start, mount.end,
        { fallback: mount.fallback });
    }
    for (const [id, thread] of threads) {
      const key = String(id);
      const group = host.linkGroupEls.get(key);
      if (!group) continue;
      thread.group = group;
      thread.lines = [...group.querySelectorAll(".jn-thread-layer")];
      thread.tails = [...group.querySelectorAll(".jn-thread-tail")];
      thread.canonicalLayers = [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")];
      thread.canonicalTails = [...group.querySelectorAll(".jn-ap-link-tail")];
      thread.endpointPins = [...group.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")];
      thread.amberRopes = [...group.querySelectorAll(".jn-amber-rope")];
      thread.label = group.querySelector(".jn-link-label");
      thread.markers = [...group.querySelectorAll("[data-pin-index]")];
      thread.hit = host.linkHitEls.get(key) ?? null;
    }
    host.threads = threads;
    host.movingThreads = new Set([...threads].filter(([, thread]) => thread.motion.moving).map(([id]) => id));
    host.linkSignature = signature;
    host.linkGeometryKeys = geometryKeys;
    host.linkStructureDirty = false;
    if (host.previewPath) host.svg.appendChild(host.previewPath);
    if (host.previewPin) host.svg.appendChild(host.previewPin);
    if (host.edgePin) host.svg.appendChild(host.edgePin);
    if (host.routePreview) host.svg.appendChild(host.routePreview);
    if (host.routePreviewPin) host.svg.appendChild(host.routePreviewPin);
    if (!deferMaskSync) syncMaskState();
    if (animate && host.movingThreads.size) requestThreadFrame();
    return false;
  }

  /**
   * Card drags, resizes, board previews and live pin geometry keep the existing thread graph.
   * Skip rebuilding the links list, resolving every canonical appearance and re-signing every
   * link: update only threads whose endpoints/routed notes/pins moved, using the metadata saved
   * by the last full rebuild. Returns false when the structure is not ready (normal full draw).
   */
  function drawGeometryOnly({ boxes, dirtyCards, dirtyPins, deferMaskSync = false }) {
    if (host.linkStructureDirty) return false;
    if (!structureReady || !(dirtyCards instanceof Set) || !(dirtyPins instanceof Set)) return false;
    if (!(host.threads instanceof Map) || !(host.linkGroupEls instanceof Map)
        || !(host.linkHitEls instanceof Map)) return false;
    // A live card drag should feel attached to the cursor: no spring trail, and no filtered
    // Amber texture repaint while the pointer is moving. The full drop flush restores both.
    const liveCardDrag = host.input?.isDraggingCard?.() === true;
    const animate = THREAD_SPRING_ANIMATION && !liveCardDrag && host.root.isConnected
      && !host.root.ownerDocument.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const affected = [];
    for (const thread of host.threads.values()) {
      if (!thread?.link || typeof thread.noteId !== "string") return false;
      const entry = {
        note: { _id: thread.noteId, system: { authorId: noteAuthorFor(thread.noteId) } },
        link: thread.link,
        sourceSide: thread.sourceSide,
        targetSide: thread.targetSide,
        canonical: thread.canonical
      };
      if (!linkAffected(entry, dirtyCards, dirtyPins)) continue;
      const a = boxes.get(thread.noteId), b = boxes.get(thread.link.targetId);
      if (!a || !b) return false;
      const link = thread.link;
      entry.sourceSide = CARD_SIDES.includes(link.sourceSide) ? link.sourceSide : facingSide(a, b);
      entry.targetSide = CARD_SIDES.includes(link.targetSide) ? link.targetSide : facingSide(b, a);
      affected.push(entry);
    }
    if (affected.length) {
      return updateLinkGeometry(affected, boxes, animate, null, {
        partial: true, dirtyCards, livePreview: liveCardDrag, deferMaskSync
      });
    }
    if (dirtyCards.size || dirtyPins.size) {
      if (!updateThreadMask(boxes, host.threads, { dirtyIds: dirtyCards })) return false;
    } else if (!maskMembershipReady(boxes)) {
      return false;
    }
    if (!deferMaskSync) syncMaskState();
    return true;
  }

  /** Owner note id for a stored pin ref, or "" for a free board pin. */
  function pinOwnerNote(ref) {
    if (typeof ref !== "string") return "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split > 2 ? ref.slice(2, split) : "";
    }
    if (ref.startsWith("p:")) return host.layout.pins?.[ref.slice(2)]?.noteId ?? "";
    return "";
  }

  /**
   * Connection dependency test for one link. A dirty card affects endpoints, explicitly
   * referenced pins/anchors owned by it, and all routed-note waypoints it owns. Free-pin
   * movement arrives through `dirtyPins`. This deliberately covers more than endpoint adjacency.
   */
  function linkAffected(entry, dirtyCards, dirtyPins) {
    const { note, link } = entry;
    if (dirtyCards?.size) {
      if (dirtyCards.has(note._id) || dirtyCards.has(link.targetId)) return true;
      if ((link.routeAnchors ?? []).some(anchor => anchor?.noteId && dirtyCards.has(anchor.noteId))) {
        return true;
      }
      for (const ref of [link.sourcePinRef, link.targetPinRef]) {
        const owner = pinOwnerNote(ref);
        if (owner && dirtyCards.has(owner)) return true;
      }
    }
    if (dirtyPins?.size) {
      if (dirtyPins.has(link.sourcePinRef) || dirtyPins.has(link.targetPinRef)) return true;
      if ((link.routeAnchors ?? []).some(anchor => anchor?.pinRef && dirtyPins.has(anchor.pinRef))) {
        return true;
      }
    }
    return false;
  }

  /** Resolves one link's endpoints, pins, cosmetics and reusable spring state. */
  function resolveThread({ note, link, sourceSide, targetSide, canonical = null }, boxes, animate) {
    const sourceBox = boxes.get(note._id);
    const targetBox = boxes.get(link.targetId);
    const p = host._anchorAttachment(note._id, sourceBox, link.sourceAnchorId)
      ?? threadAttachment(sourceBox, link.sourcePoint, sourceSide);
    const r = host._anchorAttachment(link.targetId, targetBox, link.targetAnchorId)
      ?? threadAttachment(targetBox, link.targetPoint, targetSide);
    const sourcePin = link.sourcePinRef && host._pinPoint(link.sourcePinRef, boxes)
      || host.pinOverride?.ref === pinRef(note._id, link.sourceAnchorId) && host.pinOverride.point;
    const targetPin = link.targetPinRef && host._pinPoint(link.targetPinRef, boxes)
      || host.pinOverride?.ref === pinRef(link.targetId, link.targetAnchorId) && host.pinOverride.point;
    if (sourcePin) Object.assign(p, sourcePin, { nx: 0, ny: 0 });
    if (targetPin) Object.assign(r, targetPin, { nx: 0, ny: 0 });
    const cosmetics = cosmeticsFor(link);
    // Canonical hang drives the real curve when the link has been cut over; the legacy slack is
    // only the fallback. Thickness/material stay renderer-owned paint properties.
    const slack = canonical && Number.isFinite(Number(canonical.hang))
      ? Number(canonical.hang) : cosmetics.slack;
    const motion = host.threads.get(link.id)?.motion ?? new ThreadMotion(p, r, slack);
    motion.retarget(p, r, animate, slack);
    const savedPins = Array.isArray(link.pins) ? link.pins.slice(0, MAX_THREAD_PINS).filter(validThreadPin) : [];
    const pins = host.pinDrag?.id === link.id ? moveThreadPin(savedPins, host.pinDrag) ?? savedPins : savedPins;
    // Stable route order: source endpoint -> free board pins (in stored order) -> routed note
    // waypoints (in `routeAnchors` order) -> target endpoint. A merged waypoint follows its
    // physical pin reference. Missing anchors are skipped.
    const routePoints = host.routes.routeWorldPoints(link, boxes);
    const waypoints = [...pins, ...routePoints];
    return { p, r, cosmetics, slack, savedPins, pins, routePoints, waypoints, motion };
  }

  /**
   * Geometry-only identity. Structural signatures deliberately exclude live/persisted waypoint
   * coordinates so drags can reuse nodes; this key notices when stored geometry actually changed.
   */
  function linkGeometryKey({ link }) {
    return JSON.stringify({
      pins: link.pins ?? null,
      sourcePoint: link.sourcePoint ?? null,
      targetPoint: link.targetPoint ?? null,
      sourceSide: link.sourceSide ?? "",
      targetSide: link.targetSide ?? "",
      sourcePinRef: link.sourcePinRef ?? "",
      targetPinRef: link.targetPinRef ?? "",
      routeAnchors: (link.routeAnchors ?? []).map(entry => entry
        ? { noteId: entry.noteId ?? "", anchorId: entry.anchorId ?? "", pinRef: entry.pinRef ?? "" }
        : null)
    });
  }

  /**
   * Everything that changes the SVG node structure or its classes. Geometry (position, size,
   * rotation) and live pin/pull coordinates are deliberately excluded so drags reuse the DOM.
   */
  function linkSignature(links, boxes, dimmedIds) {
    const cards = [];
    const endpoints = new Set(links.flatMap(({ note, link }) => [note._id, link.targetId, ...(link.routeAnchors ?? []).map(anchor => anchor?.noteId).filter(Boolean)]));
    for (const id of endpoints) {
      const card = host.layout.cards?.[id];
      const anchors = card?.anchors && typeof card.anchors === "object" ? card.anchors : {};
      const anchorKey = Object.keys(anchors).sort().map(anchorId => {
        const anchor = anchors[anchorId];
        return `${anchorId}:${anchor?.kind ?? ""}:${anchor?.x ?? ""}:${anchor?.y ?? ""}`;
      }).join("|");
      cards.push(`${String(id)}:${host.cardEls.get(id)?.classList.contains("jn-torn") ? 1 : 0}:${anchorKey}`);
    }
    const parts = links.map(({ note, link, sourceSide, targetSide, canonical }) => {
      const cosmetics = cosmeticsFor(link);
      const savedPins = Array.isArray(link.pins) ? link.pins.slice(0, MAX_THREAD_PINS).filter(validThreadPin) : [];
      const dimmed = dimmedIds.has(note._id) || dimmedIds.has(link.targetId);
      return [
        String(link.id), note._id, link.targetId, normalizeLinkColor(link.color),
        threadColorFor({ note, link, canonical }),
        cosmetics.secondaryColor, cosmetics.material, cosmetics.thickness, cosmetics.pattern,
        cosmetics.ends, link.hidden ? 1 : 0, link.hint ? 1 : 0,
        savedPins.length, (link.id === host.selectedLinkId || host.selectedLinkIds.has(link.id)) ? 1 : 0, dimmed ? 1 : 0,
        link.sourceAnchorId ?? "", link.targetAnchorId ?? "",
        link.sourcePinRef ?? "", link.targetPinRef ?? "",
        (link.routeAnchors ?? []).map(entry => `${entry?.noteId ?? ""}:${entry?.anchorId ?? ""}:${entry?.pinRef ?? ""}`).join(","),
        // The resolved look is structure-level: a settings change rebuilds, while a pure
        // geometry drag leaves this key untouched and stays on the fast path.
        canonical ? JSON.stringify(canonical) : ""
      ].join("\u0001");
    });
    return `${cards.join("\u0002")}\u0003${parts.join("\u0002")}`;
  }

  /** True when the previous full rebuild left every node this fast path needs. */
  function linkStructureReady(links) {
    if (!host.svg.querySelector("mask .jn-thread-mask-bg")) return false;
    for (const { link } of links) {
      const key = String(link.id);
      if (!host.linkGroupEls.has(key) || !host.linkHitEls.has(key)) return false;
    }
    return true;
  }

  /** True when every current card already has both a mask polygon and cached world points. */
  function maskMembershipReady(boxes) {
    if (!(host.maskShapeEls instanceof Map) || !(host.maskShapePoints instanceof Map)) return false;
    if (host.maskShapeEls.size !== boxes.size || host.maskShapePoints.size !== boxes.size) return false;
    for (const id of boxes.keys()) {
      const key = String(id);
      if (!host.maskShapeEls.has(key) || !host.maskShapePoints.has(key)) return false;
    }
    return true;
  }

  /**
   * Geometry-only refresh: recompute paths, pins, labels, hits and mask points in place.
   * `partial` keeps every other thread untouched, which is what a live pin drag needs.
   */
  function updateLinkGeometry(links, boxes, animate, dimmedIds, {
    partial = false, dirtyCards = null, livePreview = false, deferMaskSync = false
  } = {}) {
    const threads = partial ? new Map(host.threads) : new Map();
    for (const entry of links) {
      if (entry.canonical === undefined) {
        entry.canonical = host._resolveLinkAppearance({
          noteId: entry.note._id, linkId: entry.link.id, boardPin: false, link: entry.link
        });
      }
      const { note, link } = entry;
      const { p, r, cosmetics, pins, routePoints, waypoints, motion, slack } = resolveThread(entry, boxes, animate);
      const { path: d, center: { x: mx, y: my }, start, end } = pinnedThreadPath(p, r, waypoints, motion, slack);
      const key = String(link.id);
      const group = host.linkGroupEls.get(key);
      const hit = host.linkHitEls.get(key);
      if (!group || !hit) {
        if (partial) continue;
        return false;
      }
      const previous = host.threads.get(link.id);
      const thread = {
        start: p, end: r, pins, routePoints, waypoints, motion, slack, group, hit,
        noteId: note._id, link, sourceSide: entry.sourceSide, targetSide: entry.targetSide,
        canonical: entry.canonical,
        color: previous?.color ?? threadColorFor(entry),
        lines: previous?.lines ?? [...group.querySelectorAll(".jn-thread-layer")],
        tails: previous?.tails ?? [...group.querySelectorAll(".jn-thread-tail")],
        canonicalLayers: previous?.canonicalLayers
          ?? [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")],
        canonicalTails: previous?.canonicalTails ?? [...group.querySelectorAll(".jn-ap-link-tail")],
        endpointPins: previous?.endpointPins ?? [...group.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")],
        amberRopes: previous?.amberRopes ?? [...group.querySelectorAll(".jn-amber-rope")],
        label: previous?.label ?? group.querySelector(".jn-link-label"),
        markers: previous?.markers ?? [...group.querySelectorAll("[data-pin-index]")]
      };
      applyCanonicalGeometry(thread, d, start, end, { amber: !livePreview });
      thread.endpointPins.forEach((pin, index) => {
        const anchor = index === 0 ? start : end;
        pin.setAttribute("cx", anchor.x - anchor.nx * THREAD_PIN_RADIUS);
        pin.setAttribute("cy", anchor.y - anchor.ny * THREAD_PIN_RADIUS);
        pin.classList.toggle("jn-thread-pin-attached", index === 0 ?
          !!link.sourcePinRef || host._visibleEndpointPin(note._id, link.sourceAnchorId) :
          !!link.targetPinRef || host._visibleEndpointPin(link.targetId, link.targetAnchorId));
      });
      thread.markers.forEach((marker, index) => {
        const pin = pins[index];
        if (!pin) return;
        marker.setAttribute("cx", pin.x);
        marker.setAttribute("cy", pin.y);
      });
      if (thread.label) {
        thread.label.setAttribute("x", mx);
        thread.label.setAttribute("y", my + 4);
      }
      hit.setAttribute("d", d);
      threads.set(link.id, thread);
      host.linksById.set(link.id, { sourceId: note._id, targetId: link.targetId, mx, my, ...link });
    }
    host.threads = threads;
    if (partial) {
      for (const { link } of links) {
        const thread = threads.get(link.id);
        if (!thread) continue;
        if (thread.motion.moving) host.movingThreads.add(link.id);
        else host.movingThreads.delete(link.id);
      }
    } else {
      host.movingThreads = new Set([...threads].filter(([, thread]) => thread.motion.moving).map(([id]) => id));
    }
    if (!updateThreadMask(boxes, threads, { dirtyIds: dirtyCards })) return false;
    if (!deferMaskSync) syncMaskState();
    if (animate && host.movingThreads.size) requestThreadFrame();
    return true;
  }

  function requestThreadFrame() {
    if (!THREAD_SPRING_ANIMATION || host.threadFrame !== null) return;
    const win = host.root.ownerDocument.defaultView;
    host.threadFrame = win.requestAnimationFrame?.(now => animateThreads(now)) ?? null;
  }

  function animateThreads(now) {
    host.threadFrame = null;
    const elapsed = host.threadTime === null ? 1 / 60 : Math.min(0.032, (now - host.threadTime) / 1000);
    host.threadTime = now;
    for (const id of host.movingThreads) {
      const thread = host.threads.get(id);
      thread.motion.step(elapsed);
      paintThread(id, thread);
      if (!thread.motion.moving) host.movingThreads.delete(id);
    }
    if (host.movingThreads.size && host.root.isConnected) requestThreadFrame();
    else host.threadTime = null;
  }

  function paintThread(id, thread) {
    const link = host.linksById.get(id);
    if (!link) {
      host.movingThreads.delete(id);
      return;
    }
    const { path, center, start, end } = pinnedThreadPath(
      thread.start, thread.end, thread.waypoints ?? thread.pins, thread.motion, thread.slack
    );
    applyCanonicalGeometry(thread, path, start, end);
    thread.endpointPins?.forEach((pin, index) => {
      const anchor = index === 0 ? start : end;
      pin.setAttribute("cx", anchor.x - anchor.nx * THREAD_PIN_RADIUS);
      pin.setAttribute("cy", anchor.y - anchor.ny * THREAD_PIN_RADIUS);
    });
    thread.hit?.setAttribute("d", path);
    thread.label?.setAttribute("x", center.x);
    thread.label?.setAttribute("y", center.y + 4);
    thread.pins.forEach((pin, index) => {
      const marker = thread.markers[index];
      if (!marker) return;
      marker.setAttribute("cx", pin.x);
      marker.setAttribute("cy", pin.y);
    });
    link.mx = center.x;
    link.my = center.y;
  }

  /** Extend the fade-mask bounds over every pin-link endpoint, including far free pins. */
  function extendMaskForPinLinks(extend, boxes) {
    for (const link of Object.values(host.layout?.pinLinks ?? {})) {
      if (!link) continue;
      for (const ref of [link.source, link.target]) {
        const point = ref ? host._pinPoint?.(ref, boxes) : null;
        if (point) extend(point.x, point.y);
      }
    }
  }

  /** Updates mask bounds and polygon points without replacing the mask element. */
  function updateThreadMask(boxes, threads, { dirtyIds = null } = {}) {
    if (!maskEl || !maskRectEl) {
      maskEl = host.svg.querySelector("mask");
      maskRectEl = maskEl?.querySelector(".jn-thread-mask-bg") ?? null;
    }
    const mask = maskEl;
    const rect = maskRectEl;
    if (!mask || !rect) return false;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const extend = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    };
    const cache = host.maskShapePoints instanceof Map ? host.maskShapePoints : new Map();
    const shapes = host.maskShapeEls instanceof Map ? host.maskShapeEls : new Map();
    const current = new Set([...boxes.keys()].map(String));
    for (const [id, shape] of [...shapes]) {
      if (current.has(String(id))) continue;
      shape?.remove?.();
      shapes.delete(id);
      cache.delete(String(id));
    }
    const dirty = dirtyIds instanceof Set ? dirtyIds : null;
    const ownerDocument = host.root.ownerDocument;
    for (const [id, box] of boxes) {
      const key = String(id);
      let shape = shapes.get(key);
      const changed = !dirty || dirty.has(id) || dirty.has(key) || !shape || !cache.has(key);
      const corners = changed ? cardSilhouette(id, box) : cache.get(key);
      if (!corners) return false;
      if (!shape) {
        shape = ownerDocument.createElementNS("http://www.w3.org/2000/svg", "polygon");
        shape.setAttribute("class", "jn-thread-mask-shape");
        shape.setAttribute("data-note-id", key);
        mask.appendChild(shape);
        shapes.set(key, shape);
      }
      if (changed) {
        shape.setAttribute("points", corners.map(({ x, y }) => `${x},${y}`).join(" "));
        cache.set(key, corners);
      }
      for (const { x, y } of corners) extend(x, y);
    }
    host.maskShapeEls = shapes;
    host.maskShapePoints = cache;
    for (const { start, end, pins, waypoints } of threads.values()) {
      extend(start.x, start.y);
      extend(end.x, end.y);
      for (const point of waypoints ?? pins ?? []) extend(point.x, point.y);
    }
    extendMaskForPinLinks(extend, boxes);
    if (!Number.isFinite(left)) left = top = right = bottom = 0;
    const pad = 320;
    const width = Math.max(1, right - left + pad * 2);
    const height = Math.max(1, bottom - top + pad * 2);
    for (const [name, value] of [
      ["x", left - pad], ["y", top - pad], ["width", width], ["height", height]
    ]) {
      const text = String(value);
      if (mask.getAttribute(name) !== text) mask.setAttribute(name, text);
      if (rect.getAttribute(name) !== text) rect.setAttribute(name, text);
    }
    return true;
  }

  /** World-space silhouette for one card: the shared paper recipe for torn/clipped/rectangle. */
  function cardSilhouette(id, box) {
    const key = String(id);
    const appearance = host._resolveNoteAppearance?.(key) ?? null;
    let edge = appearance?.effects?.edge;
    let seed = appearance?.effects?.tilt?.seed ?? 0;
    if (!edge || typeof edge !== "object") {
      const torn = host.cardEls.get(key)?.classList.contains("jn-torn") === true;
      edge = torn ? { shape: "torn", amount: 0.024 } : { shape: "rectangle", amount: 0 };
      seed = key;
    }
    const silhouette = resolveSilhouette({
      edge, seed, width: box.w, height: box.h
    });
    return silhouetteWorldPoints(silhouette, {
      x: box.x, y: box.y, w: box.w, h: box.h, rotation: box.rotation ?? 0
    });
  }

  /**
   * One stable fade mask per canvas instance. The background is white so threads draw; every
   * card silhouette is white (no fade) by default, and hovering, focusing, locking or editing
   * a note flips only that polygon to the theme's fade luminance. The mask is attached only
   * to `.jn-link-strokes` elements of links that actually cross an active note, so unrelated
   * links, pins, labels and hit paths never repaint or fade.
   */
  function threadMask(boxes, threads) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    let silhouettes = "";
    const extend = (x, y) => {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    };
    for (const [id, box] of boxes) {
      const corners = cardSilhouette(id, box);
      for (const { x, y } of corners) extend(x, y);
      silhouettes += `<polygon class="jn-thread-mask-shape" data-note-id="${foundry.utils.escapeHTML(String(id))}"
        points="${corners.map(({ x, y }) => `${x},${y}`).join(" ")}"/>`;
    }
    for (const { start, end, pins, waypoints } of threads.values()) {
      extend(start.x, start.y);
      extend(end.x, end.y);
      for (const point of waypoints ?? pins ?? []) extend(point.x, point.y);
    }
    extendMaskForPinLinks(extend, boxes);
    if (!Number.isFinite(left)) left = top = right = bottom = 0;
    // Include the maximum travel of a pulled thread and its control points.
    const pad = 320;
    const width = Math.max(1, right - left + pad * 2);
    const height = Math.max(1, bottom - top + pad * 2);
    const bounds = `x="${left - pad}" y="${top - pad}" width="${width}" height="${height}"`;
    return `<defs><mask id="${host.threadMaskId}" maskUnits="userSpaceOnUse" ${bounds}>
      <rect class="jn-thread-mask-bg" ${bounds}/>${silhouettes}
    </mask></defs>`;
  }

  /** Refreshes the shared mask bounds for a live pin drag that left the cached rectangle. */
  function rebuildThreadMask(boxes) {
    const updated = updateThreadMask(boxes, host.threads, { dirtyIds: new Set() });
    if (updated) syncMaskState();
    return updated;
  }

  function linkMaskStrokes(group) {
    return group?.querySelector?.(".jn-link-strokes") ?? null;
  }

  /** Only links whose strokes touch an active note receive the shared fade mask. */
  function syncLinkMasks(active) {
    const maskRef = host.threadMaskId ? `url(#${host.threadMaskId})` : null;
    const polygons = [];
    if (maskRef && active.size) {
      for (const id of active) {
        const key = String(id);
        let polygon = host.maskShapePoints?.get?.(key);
        if (!polygon) {
          const box = host._cardBox?.(key);
          if (box) polygon = cardSilhouette(key, box);
        }
        if (polygon?.length) polygons.push(polygon);
      }
    }
    const nextMasked = new Set();
    const update = (group, hit) => {
      const strokes = linkMaskStrokes(group);
      if (!strokes) return;
      let relevant = false;
      if (polygons.length) {
        const d = hit?.getAttribute?.("d") ?? "";
        let cached = hit ? pathGeometry.get(hit) : null;
        if (!cached || cached.d !== d) {
          cached = { d, geometry: d ? parseThreadPath(d) : null };
          if (hit) pathGeometry.set(hit, cached);
        }
        relevant = polygons.some(polygon =>
          cached.geometry ? pathTouchesPolygon(cached.geometry, polygon) : true);
      }
      if (relevant) {
        nextMasked.add(strokes);
        if (strokes.getAttribute("mask") !== maskRef) strokes.setAttribute("mask", maskRef);
      } else if (strokes.hasAttribute("mask")) {
        strokes.removeAttribute("mask");
      }
    };
    for (const thread of host.threads.values()) update(thread.group, thread.hit);
    for (const entry of host.pinLinkEls?.values?.() ?? []) update(entry.group, entry.hit);
    for (const strokes of maskedLinkStrokes) {
      if (!nextMasked.has(strokes) && strokes.hasAttribute("mask")) {
        strokes.removeAttribute("mask");
      }
    }
    maskedLinkStrokes = nextMasked;
  }

  /**
   * Temporarily suspend only hover/focus fade for the given card ids. Hover/focus/editing
   * state stays untouched; editing and remotely locked cards keep their fade.
   */
  function setFadeMaskSuspended(ids = [], { sync = true } = {}) {
    const next = new Set();
    for (const id of ids ?? []) {
      if (id === null || id === undefined) continue;
      const key = String(id);
      if (key) next.add(key);
    }
    if (next.size === suspendedFadeIds.size
        && [...next].every(id => suspendedFadeIds.has(id))) return false;
    suspendedFadeIds = next;
    if (sync) syncMaskState();
    return true;
  }

  /** Class-only fade sync: hover/focus/editing never rebuilds the SVG or thread paths. */
  function syncMaskState() {
    const active = new Set();
    if (host.hoverNoteId && !suspendedFadeIds.has(String(host.hoverNoteId))) {
      active.add(String(host.hoverNoteId));
    }
    if (host.focusedNoteId && !suspendedFadeIds.has(String(host.focusedNoteId))) {
      active.add(String(host.focusedNoteId));
    }
    if (host.editingNoteId) active.add(String(host.editingNoteId));
    for (const [id, el] of host.cardEls) {
      if (el.classList.contains("jn-being-edited") || el.classList.contains("jn-editing")) {
        active.add(String(id));
      }
    }
    const shapes = host.maskShapeEls instanceof Map && host.maskShapeEls.size
      ? host.maskShapeEls
      : new Map([...host.svg.querySelectorAll(".jn-thread-mask-shape")]
        .map(shape => [String(shape.dataset.noteId ?? ""), shape]));
    for (const id of activeMaskIds) {
      if (active.has(id)) continue;
      const shape = shapes.get(id);
      if (shape?.classList.contains("jn-thread-mask-active")) {
        shape.classList.remove("jn-thread-mask-active");
      }
    }
    for (const id of active) {
      const shape = shapes.get(id);
      if (shape && !shape.classList.contains("jn-thread-mask-active")) {
        shape.classList.add("jn-thread-mask-active");
      }
    }
    if (active.size) {
      syncLinkMasks(active);
    } else if (maskedLinkStrokes.size) {
      for (const strokes of maskedLinkStrokes) {
        if (strokes.hasAttribute("mask")) strokes.removeAttribute("mask");
      }
      maskedLinkStrokes = new Set();
    }
    activeMaskIds = active;
  }

  /** Grow the stable fade mask only when the dragged pin approaches its clipped bounds. */
  function ensureThreadMaskContains(point, boxes) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    const mask = host.svg.querySelector("mask");
    const rect = mask?.querySelector(".jn-thread-mask-bg");
    if (!mask || !rect) return false;
    const x = Number(mask.getAttribute("x")), y = Number(mask.getAttribute("y"));
    const width = Number(mask.getAttribute("width")), height = Number(mask.getAttribute("height"));
    if (![x, y, width, height].every(Number.isFinite)) return false;
    const pad = 120;
    if (point.x >= x + pad && point.x <= x + width - pad
        && point.y >= y + pad && point.y <= y + height - pad) return true;
    return updateThreadMask(boxes, host.threads, { dirtyIds: new Set() });
  }

  /** Limits expensive SVG rebuilds to one per animation-sized interval while dragging. */
  function queueLinkDraw() {
    if (host.linkDrawTimer !== null) return;
    const view = host.root.ownerDocument.defaultView;
    const schedule = view?.requestAnimationFrame?.bind(view) ?? (callback => setTimeout(callback, 16));
    host.linkDrawCancel = view?.requestAnimationFrame
      ? view.cancelAnimationFrame.bind(view) : clearTimeout;
    host.linkDrawTimer = schedule(() => {
      host.linkDrawTimer = null;
      host.refreshGeometry({ geometryOnly: true });
    });
  }

  /** Normal links attached to `ref`, mirroring the endpoint precedence in `resolveThread`. */
  function linksTouchingPin(ref) {
    const split = ref.startsWith("n:") ? ref.indexOf(":", 2) : -1;
    const noteId = split >= 0 ? ref.slice(2, split) : "";
    const anchorId = split >= 0 ? ref.slice(split + 1) : "";
    const entries = [];
    for (const note of host.notes) {
      for (const link of readLinks(note)) {
        if (!host.cardEls.has(note._id) || !host.cardEls.has(link.targetId)) continue;
        const sourceHit = link.sourcePinRef === ref
          || !!noteId && note._id === noteId && link.sourceAnchorId === anchorId;
        const targetHit = link.targetPinRef === ref
          || !!noteId && link.targetId === noteId && link.targetAnchorId === anchorId;
        if (!sourceHit && !targetHit) continue;
        const a = host._cardBox(note._id), b = host._cardBox(link.targetId);
        entries.push({
          note, link,
          sourceSide: CARD_SIDES.includes(link.sourceSide) ? link.sourceSide : facingSide(a, b),
          targetSide: CARD_SIDES.includes(link.targetSide) ? link.targetSide : facingSide(b, a)
        });
      }
    }
    return entries;
  }

  function flushLinkDraw({
    dirtyCards = null, dirtyPins = null, previousBoxes = null,
    geometryOnly = false, syncToolbar = true
  } = {}) {
    if (host.linkDrawTimer !== null) host.linkDrawCancel?.(host.linkDrawTimer);
    host.linkDrawTimer = null;
    host._syncPinPositions({ dirtyCards, dirtyPins, previousBoxes, geometryOnly });
    const geometryHandled = drawLinks({
      dirtyCards, dirtyPins, syncToolbar: false, geometryOnly, deferMaskSync: true
    }) === true;
    host._drawPinLinks({ geometryOnly: geometryHandled, dirtyCards, dirtyPins });
    syncMaskState();
    if (!geometryHandled || syncToolbar) host._syncFloatingToolbar();
  }

  return {
    drawLinks, resolveThread, cosmeticsFor, linkSignature, linkStructureReady, updateLinkGeometry,
    updateThreadMask, cardSilhouette, threadMask, rebuildThreadMask, syncMaskState,
    setFadeMaskSuspended, requestThreadFrame,
    animateThreads, paintThread, queueLinkDraw, flushLinkDraw, linksTouchingPin,
    ensureThreadMaskContains, facingSide, linkLocked, applyCanonicalGeometry
  };
}
