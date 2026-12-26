/**
 * Round 14 rendering/responsiveness probe for Playwright page.evaluate:
 *
 *   await page.evaluate(renderDesk, { n: 100 })   // or { n: 300 }
 *
 * Runs in a disposable `jn-lab` world where the module is configured for GM-offline direct
 * writes and the configured shared journal holds one real saved note with a card on the default
 * board. It mounts the real `JournalCanvas` class through a dynamic module import and feeds it a
 * read-only synthetic in-memory fixture derived from that note. Nothing is persisted or written
 * to Foundry documents, settings, journals, sockets or local storage.
 *
 * The fixture contains `n` total cards (100 or 300 only), 20 per board, with board origins 5000
 * world pixels apart, four columns by five rows per board, main pins, some minor pins, free board
 * pins, pin links, intra-board threads and long cross-board threads. No other note cards or
 * journal app exist in the page. The canvas is mounted in a deterministic host box matching the
 * app's shell slot, then removed and disposed before returning JSON metrics.
 *
 * Metrics cover: opening, a rapid pan/zoom sequence, Fit Desk, distant note focus, three warm
 * visit cycles (with animation-frame waits), visible versus mounted counts, JS breakdowns,
 * memory when the browser exposes performance.memory, and cleanup.
 *
 * Limitations: this is a direct canvas mount (no JournalApp shell, editor, search DOM, camera
 * memory, or appearance-bridge callbacks); board artwork is rasterized through the real visual
 * board layer, but background appearance, camera-localStorage writes and editor rendering are
 * intentionally not exercised. Timing is synthetic/headless-friendly, not real Foundry PF2e
 * evidence, and the visibility snapshot reads DOM client rects outside the timed JS blocks.
 */
export async function renderDesk({ n = 100 } = {}) {
  const MODULE_ID = "fvtt-journalinator";
  const WORLD_ID = "jn-lab";
  const NOTE_TYPE = `${MODULE_ID}.note`;
  const LAYOUT_TYPE = `${MODULE_ID}.layout`;
  const ALLOWED_N = [100, 300];
  const CARDS_PER_BOARD = 20;
  const BOARD_SPACING = 5000;
  const PROBE_ID_PREFIX = "RenderDeskNote";
  const REPEAT_CYCLES = 3;

  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const round = (value, digits = 2) => {
    const factor = 10 ** digits;
    return Math.round(Number(value) * factor) / factor;
  };

  function valuesOf(value) {
    if (!value) return [];
    if (typeof value.values === "function") return Array.from(value.values());
    return Array.from(value);
  }

  function plainOf(value) {
    if (value === undefined || value === null) return value;
    const source = typeof value.toObject === "function" ? value.toObject() : value;
    return JSON.parse(JSON.stringify(source));
  }

  function waitFrame() {
    return new Promise(resolve => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        globalThis.requestAnimationFrame(() => resolve());
      } else {
        globalThis.setTimeout(resolve, 16);
      }
    });
  }

  async function waitFrames(count = 2) {
    for (let index = 0; index < count; index += 1) await waitFrame();
  }

  function readMemory() {
    const memory = globalThis.performance?.memory;
    if (!memory) return null;
    return {
      usedJSHeapSize: memory.usedJSHeapSize,
      totalJSHeapSize: memory.totalJSHeapSize,
      jsHeapSizeLimit: memory.jsHeapSizeLimit
    };
  }

  function intersects(left, right) {
    return left.width > 0 && left.height > 0 && right.width > 0 && right.height > 0
      && left.right > right.left && left.left < right.right
      && left.bottom > right.top && left.top < right.bottom;
  }

  if (!ALLOWED_N.includes(n)) {
    throw new Error(`renderDesk supports only n=100 or n=300 (got ${String(n)})`);
  }

  const game = globalThis.game;
  if (!game?.ready || game.world?.id !== WORLD_ID) {
    throw new Error(`renderDesk requires initialized ${WORLD_ID} world`);
  }
  if (game.settings?.get?.(MODULE_ID, "sharedWriteMode") !== "direct") {
    throw new Error("renderDesk requires sharedWriteMode direct");
  }
  if (game.modules?.get?.(MODULE_ID)?.active !== true) {
    throw new Error("renderDesk requires an active configured Journalinator module");
  }

  const roles = globalThis.CONST?.USER_ROLES ?? {};
  const PLAYER_ROLE = Number.isFinite(Number(roles.PLAYER)) ? Number(roles.PLAYER) : 1;
  const users = valuesOf(game.users);
  const elinMatches = users.filter(user => user?.name === "Elin");
  if (elinMatches.length !== 1) {
    throw new Error(`renderDesk expected one user named Elin (found ${elinMatches.length})`);
  }
  const elin = elinMatches[0];
  if (!game.user || game.user.id !== elin.id || game.user.name !== "Elin"
      || game.user.isGM || Number(game.user.role) !== PLAYER_ROLE) {
    throw new Error(`renderDesk must run as Elin with the ${PLAYER_ROLE} Player role`);
  }
  if (game.users?.activeGM || users.some(user => user?.isGM && user.active === true)) {
    throw new Error("renderDesk requires the GM offline");
  }
  if (globalThis.labApp?.rendered === true
      || globalThis.labApp?.element?.isConnected === true
      || globalThis.document?.querySelector?.(".journalinator-root, .journalinator-body")) {
    throw new Error("renderDesk requires no active Journalinator app");
  }

  const ids = game.settings.get(MODULE_ID, "containerIds");
  if (!ids || typeof ids !== "object" || typeof ids.shared !== "string" || !ids.shared) {
    throw new Error("renderDesk requires configured containerIds.shared");
  }
  const shared = game.journal?.get?.(ids.shared) ?? null;
  if (!shared) throw new Error("renderDesk shared journal is missing");

  const { resolveLayoutPage } = await import(
    "/modules/fvtt-journalinator/scripts/store/desk-binding.mjs");
  const { noteSchemaProblem } = await import(
    "/modules/fvtt-journalinator/scripts/store/schema-guard.mjs");
  const layoutPage = resolveLayoutPage(shared, { ids });
  if (!layoutPage || layoutPage.type !== LAYOUT_TYPE) {
    throw new Error("renderDesk configured layout page is missing or has the wrong type");
  }
  const layoutSystem = plainOf(layoutPage.system);
  if (!layoutSystem || layoutSystem.schemaVersion !== 2) {
    throw new Error("renderDesk requires a schema-current shared layout");
  }

  const sharedPages = valuesOf(shared.pages);
  const notePages = sharedPages.filter(page => page?.type === NOTE_TYPE);
  if (notePages.length !== 1) {
    throw new Error(`renderDesk requires exactly one shared note (found ${notePages.length})`);
  }
  const sourceNote = notePages[0];
  if (sourceNote.system?.deleted != null) {
    throw new Error("renderDesk source note is deleted");
  }
  const schemaProblem = noteSchemaProblem(sourceNote);
  if (schemaProblem) throw new Error(`renderDesk source note is not schema-current: ${schemaProblem}`);
  const sourceSystem = plainOf(sourceNote.system);
  if (!sourceSystem || typeof sourceSystem.body !== "string") {
    throw new Error("renderDesk source note has no readable text body");
  }
  const sourceNoteId = sourceNote.id ?? sourceNote._id;
  const sourceCards = layoutSystem.cards ?? {};
  const sourceCard = sourceCards[sourceNoteId];
  if (!sourceCard || !Number.isFinite(sourceCard.x) || !Number.isFinite(sourceCard.y)) {
    throw new Error("renderDesk source note has no usable card in the layout");
  }
  if (sourceCard.boardId !== "default") {
    throw new Error(`renderDesk source card must be on default board (got ${String(sourceCard.boardId)})`);
  }
  const defaultBoard = layoutSystem.subBoards?.default ?? null;
  if (!defaultBoard || !Number.isFinite(defaultBoard.width) || !Number.isFinite(defaultBoard.height)
      || defaultBoard.width < 480 || defaultBoard.height < 480) {
    throw new Error("renderDesk default board geometry is missing");
  }

  const fixtureStarted = now();
  const boardWidth = defaultBoard.width;
  const boardHeight = defaultBoard.height;
  const boardCount = Math.ceil(n / CARDS_PER_BOARD);
  const boardIds = Array.from({ length: boardCount }, (_, index) =>
    index === 0 ? "default" : `renderBoard${index + 1}`);
  const boardColumns = Math.min(5, boardCount);
  const subBoards = {};
  for (let boardIndex = 0; boardIndex < boardCount; boardIndex += 1) {
    const id = boardIds[boardIndex];
    const column = boardIndex % boardColumns;
    const row = Math.floor(boardIndex / boardColumns);
    subBoards[id] = {
      x: column * BOARD_SPACING,
      y: row * BOARD_SPACING,
      width: boardWidth,
      height: boardHeight,
      name: `Investigation Board ${boardIndex + 1}`,
      createdBy: elin.id
    };
  }

  const gridColumns = 4;
  const gridRows = 5;
  const cardWidth = Number.isFinite(sourceCard.sizing?.width)
    && sourceCard.sizing.width >= 160 && sourceCard.sizing.width <= 240
    ? Math.round(sourceCard.sizing.width) : 220;
  const cardMinHeight = 120;
  const gapX = Math.max(16, Math.min(70, Math.floor((boardWidth - gridColumns * cardWidth) / 5)));
  const gridWidth = gridColumns * cardWidth + (gridColumns - 1) * gapX;
  const startX = Math.max(16, Math.floor((boardWidth - gridWidth) / 2));
  const gapY = 28;
  const gridHeight = gridRows * cardMinHeight + (gridRows - 1) * gapY;
  const startY = Math.max(24, Math.floor((boardHeight - gridHeight) / 2) - 16);
  const rowStep = cardMinHeight + gapY;

  const phrases = [
    "Sealed letter", "Torn map", "Muddy boot", "Brass key", "Night ferry",
    "Old ledger", "Blue thread", "Red wax", "Cellar door", "Watch bell",
    "Salt crate", "Moss seal", "Hidden stair", "Borrowed coat", "Cracked lens",
    "Quiet dock", "Rope marks", "Second key", "Wet ink", "Empty room"
  ];
  const bodyFor = index => {
    const phrase = phrases[index % phrases.length];
    if (index % 13 === 0) return `**${phrase}**`;
    if (index % 17 === 0) return `[${phrase}](https://example.invalid/note/${index})`;
    if (index % 7 === 0) return `${phrase}?`;
    return phrase;
  };

  const notes = [];
  const cards = {};
  const pins = {};
  const pinLinks = {};
  const noteIds = [];
  const linksBySource = new Map();
  const systemsById = new Map();
  let linkSequence = 0;

  const idFor = index => `${PROBE_ID_PREFIX}${String(index).padStart(4, "0")}`;
  const anchorFor = index => (index % 4 === 1 ? "side" : "main");

  function addNoteLink(sourceIndex, targetIndex) {
    if (sourceIndex === targetIndex) return;
    const sourceId = noteIds[sourceIndex];
    const targetId = noteIds[targetIndex];
    if (!sourceId || !targetId) return;
    const existing = linksBySource.get(sourceId) ?? [];
    if (existing.some(link => link.targetId === targetId)) return;
    const link = {
      id: `RenderDeskLink${String(linkSequence).padStart(4, "0")}`,
      sourceId,
      targetId,
      sourceAnchorId: anchorFor(sourceIndex),
      targetAnchorId: anchorFor(targetIndex),
      direction: "one",
      materialId: "thread",
      thickness: 1,
      color: "#6b5137",
      secondaryColor: null,
      pattern: "solid",
      ends: "none",
      hang: false,
      slack: 1
    };
    linkSequence += 1;
    existing.push(link);
    linksBySource.set(sourceId, existing);
  }

  for (let index = 0; index < n; index += 1) {
    const boardIndex = Math.floor(index / CARDS_PER_BOARD);
    const slot = index % CARDS_PER_BOARD;
    const boardId = boardIds[boardIndex];
    const board = subBoards[boardId];
    const column = slot % gridColumns;
    const row = Math.floor(slot / gridColumns);
    const x = board.x + startX + column * (cardWidth + gapX);
    const y = board.y + startY + row * rowStep;
    const id = idFor(index);
    noteIds.push(id);

    const system = plainOf(sourceSystem);
    Object.assign(system, {
      schemaVersion: 2,
      body: bodyFor(index),
      revision: (Number.isInteger(sourceSystem.revision) ? sourceSystem.revision : 0) + (index % 4),
      authorId: elin.id,
      createdAt: 1000 + index,
      updatedAt: 1000 + index,
      deleted: null,
      lastSave: null,
      saveClaims: {},
      links: [],
      linkStorageVersion: 0,
      linkMap: {},
      linkTombstones: {},
      linkMigration: null
    });
    notes.push({
      _id: id,
      id,
      name: `jn-note-${id}`,
      type: NOTE_TYPE,
      system
    });
    systemsById.set(id, system);

    const anchors = {
      main: { kind: "main", x: 0.5, y: 0, createdBy: elin.id }
    };
    if (index % 4 === 1) {
      anchors.side = { kind: "minor", x: 1, y: 0.5, createdBy: elin.id };
    }
    cards[id] = {
      boardId,
      layer: 0,
      x,
      y,
      sizing: { mode: "manual", width: cardWidth, minHeight: cardMinHeight },
      autoSizeOrigin: { x: x + cardWidth / 2, y },
      rotation: 0,
      ports: ["right"],
      anchors
    };
  }

  for (let boardIndex = 0; boardIndex < boardCount; boardIndex += 1) {
    const boardId = boardIds[boardIndex];
    const board = subBoards[boardId];
    const boardPins = [];
    for (let pinIndex = 0; pinIndex < 3; pinIndex += 1) {
      const pinId = `RenderDeskPin${String(boardIndex * 3 + pinIndex).padStart(4, "0")}`;
      pins[pinId] = {
        boardId,
        createdBy: elin.id,
        noteId: "",
        x: board.x + board.width / 2 + (pinIndex - 1) * 110,
        y: board.y + board.height - 52,
        isDefault: false,
        appearance: null
      };
      boardPins.push(pinId);
    }
    for (let pinIndex = 0; pinIndex < boardPins.length - 1; pinIndex += 1) {
      const pinLinkId = `RenderDeskPinLink${String(boardIndex * 2 + pinIndex).padStart(4, "0")}`;
      pinLinks[pinLinkId] = {
        source: `p:${boardPins[pinIndex]}`,
        target: `p:${boardPins[pinIndex + 1]}`,
        color: "#6b5137",
        material: "thread",
        thickness: 1,
        slack: 1,
        pattern: "solid",
        ends: "none"
      };
    }

    const base = boardIndex * CARDS_PER_BOARD;
    const intraBoard = [[0, 5], [3, 10], [7, 18], [11, 19]];
    for (const [from, to] of intraBoard) addNoteLink(base + from, base + to);
  }
  for (let boardIndex = 0; boardIndex < boardCount - 1; boardIndex += 1) {
    addNoteLink(boardIndex * CARDS_PER_BOARD + 19, (boardIndex + 1) * CARDS_PER_BOARD);
  }
  if (boardCount >= 3) addNoteLink(12, 2 * CARDS_PER_BOARD + 3);
  for (const [id, system] of systemsById) {
    system.links = linksBySource.get(id) ?? [];
  }

  const fixtureLayout = {
    schemaVersion: 2,
    subBoards,
    cards,
    labels: {},
    pins,
    pinLinks,
    viewport: null
  };
  const fixtureStats = {
    cards: n,
    boards: boardCount,
    cardsPerBoard: CARDS_PER_BOARD,
    noteLinks: linkSequence,
    pinLinks: Object.keys(pinLinks).length,
    freePins: Object.keys(pins).length,
    boardSpacing: BOARD_SPACING,
    boardWidth,
    boardHeight,
    cardWidth,
    cardMinHeight
  };
  const fixtureMs = round(now() - fixtureStarted);

  const hostWidth = Math.max(640, Math.min(1200, Math.floor(globalThis.innerWidth || 1200)));
  const hostHeight = Math.max(420, Math.min(750, Math.floor(globalThis.innerHeight || 750)));

  let canvas = null;
  let host = null;
  let breakdown = null;
  let failure = null;
  let cleanup = null;
  let result = null;

  try {
    const { getTheme, applyTheme } = await import(
      "/modules/fvtt-journalinator/scripts/styles/themes.mjs");
    const themeId = game.settings.get(MODULE_ID, "boardTheme") ?? "stylized";
    const theme = getTheme(themeId === "scene" ? "stylized" : themeId);

    host = document.createElement("div");
    host.id = "journalinator-app";
    host.className = "journalinator";
    Object.assign(host.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: `${hostWidth}px`,
      height: `${hostHeight}px`,
      zIndex: "10000",
      overflow: "hidden"
    });
    const root = document.createElement("div");
    root.className = "journalinator-root";
    root.style.width = "100%";
    root.style.height = "100%";
    const body = document.createElement("div");
    body.className = "journalinator-body";
    const slot = document.createElement("div");
    slot.className = "journalinator-canvas-slot";
    body.append(slot);
    root.append(body);
    host.append(root);
    applyTheme(root, theme);
    document.body.append(host);

    const importStarted = now();
    const { default: JournalCanvas } = await import(
      "/modules/fvtt-journalinator/scripts/app/canvas.mjs");
    const importMs = round(now() - importStarted);

    function snapshotCounts() {
      if (!canvas) return null;
      const rootRect = canvas.root.getBoundingClientRect();
      const cardEls = [...canvas.root.querySelectorAll(".jn-card")];
      let visibleCards = 0;
      for (const el of cardEls) {
        if (intersects(el.getBoundingClientRect(), rootRect)) visibleCards += 1;
      }
      const linkEls = [...canvas.svg.querySelectorAll("g[data-id]")];
      let visibleLinks = 0;
      for (const el of linkEls) {
        if (intersects(el.getBoundingClientRect(), rootRect)) visibleLinks += 1;
      }
      const pinEls = [...canvas.pinLayer.querySelectorAll("[data-pin-ref]")];
      let visiblePins = 0;
      for (const el of pinEls) {
        if (intersects(el.getBoundingClientRect(), rootRect)) visiblePins += 1;
      }
      const boardEls = [...canvas.visualBoards.elements.values()];
      let visibleBoards = 0;
      for (const el of boardEls) {
        if (intersects(el.getBoundingClientRect(), rootRect)) visibleBoards += 1;
      }
      return {
        cards: {
          logical: canvas.notes.length,
          tracked: canvas.cardEls.size,
          mountedDom: cardEls.length,
          visible: visibleCards
        },
        links: {
          tracked: canvas.threads.size,
          mountedDom: linkEls.length,
          visible: visibleLinks
        },
        pins: {
          mountedDom: pinEls.length,
          visible: visiblePins
        },
        pinLinks: {
          mountedDom: canvas.pinLinksSvg.querySelectorAll("g[data-pin-link]").length
        },
        boards: {
          mountedDom: boardEls.length,
          visible: visibleBoards
        },
        labels: {
          tracked: canvas.labelEls.size
        },
        domNodes: canvas.root.querySelectorAll("*").length
      };
    }

    function viewSnapshot() {
      return {
        x: round(canvas.view.x, 2),
        y: round(canvas.view.y, 2),
        k: round(canvas.view.k, 4),
        farZoom: canvas.root.classList.contains("jn-far-zoom"),
        compactZoom: canvas.root.classList.contains("jn-compact-zoom"),
        markerZoom: canvas.root.classList.contains("jn-marker-zoom")
      };
    }

    async function waitBoardArt(timeoutMs = 1500) {
      const started = now();
      let pending = 0;
      while (true) {
        const states = [...canvas.visualBoards.artStates.values()];
        pending = states.filter(state => !state?.ready).length;
        if (!pending || now() - started >= timeoutMs) {
          return {
            waitedMs: round(now() - started),
            ready: states.length - pending,
            pending
          };
        }
        await waitFrame();
      }
    }

    async function runStage(fn, { waitArt = false, artTimeoutMs = 1500 } = {}) {
      breakdown.reset();
      const started = now();
      const returned = fn();
      const jsMs = now() - started;
      const frameStarted = now();
      await waitFrames(2);
      const frameWaitMs = now() - frameStarted;
      const art = waitArt ? await waitBoardArt(artTimeoutMs) : null;
      return {
        returned,
        jsMs: round(jsMs),
        frameWaitMs: round(frameWaitMs),
        artWaitMs: art ? art.waitedMs : 0,
        totalMs: round(now() - started),
        view: viewSnapshot(),
        counts: snapshotCounts(),
        breakdown: breakdown.snapshot(),
        boardArt: art
      };
    }

    const memoryBefore = readMemory();
    const openingStarted = now();
    // Create the canvas first so the instrumentation seam can attach to its controllers.
    const constructStarted = now();
    canvas = new JournalCanvas({
      onSelectNote() {},
      onPanEnd() {},
      onViewChange() {}
    });
    const constructMs = round(now() - constructStarted);
    const instrumentation = (() => {
      const specs = [
        ["renderCard", () => canvas.cards, "renderCard"],
        ["cardRenderKey", () => canvas.cards, "cardRenderKey"],
        ["refreshGeometry", () => canvas, "refreshGeometry"],
        ["flushLinkDraw", () => canvas.links, "flushLinkDraw"],
        ["drawPinLinks", () => canvas.pins, "drawPinLinks"],
        ["syncPositions", () => canvas.pins, "syncPositions"],
        ["refreshVisibility", () => canvas.visualBoards, "refreshVisibility"],
        ["paintBackground", () => canvas.background, "paint"],
        ["applyTransform", () => canvas.viewport, "applyTransform"]
      ];
      const stats = new Map();
      const saved = [];
      for (const [name, ownerOf, method] of specs) {
        const owner = ownerOf();
        if (!owner || typeof owner[method] !== "function") continue;
        const original = owner[method];
        const wrapper = function(...args) {
          const started = now();
          try {
            return original.apply(this, args);
          } finally {
            const elapsed = now() - started;
            const entry = stats.get(name) ?? { calls: 0, ms: 0, maxMs: 0 };
            entry.calls += 1;
            entry.ms += elapsed;
            if (elapsed > entry.maxMs) entry.maxMs = elapsed;
            stats.set(name, entry);
          }
        };
        owner[method] = wrapper;
        saved.push({ owner, method, original, wrapper });
      }
      return {
        reset() { stats.clear(); },
        snapshot() {
          const out = {};
          for (const [name, entry] of stats) {
            out[name] = {
              calls: entry.calls,
              ms: round(entry.ms),
              maxMs: round(entry.maxMs)
            };
          }
          return out;
        },
        restore() {
          for (const entry of saved) {
            if (entry.owner[entry.method] === entry.wrapper) {
              entry.owner[entry.method] = entry.original;
            }
          }
        }
      };
    })();
    breakdown = instrumentation;
    breakdown.reset();

    const mountStarted = now();
    canvas.setTheme(theme);
    canvas.mount(slot);
    const mountMs = round(now() - mountStarted);

    const updateStarted = now();
    canvas.update(notes, fixtureLayout, { deferGeometry: true });
    const updateMs = round(now() - updateStarted);

    const geometryStarted = now();
    canvas.refreshGeometry();
    const geometryMs = round(now() - geometryStarted);

    const openingSyncMs = round(now() - openingStarted);
    const openingFrameStarted = now();
    await waitFrames(2);
    const openingFrameWaitMs = round(now() - openingFrameStarted);
    const openingArt = await waitBoardArt(1500);
    const opening = {
      importMs,
      fixtureMs,
      constructMs,
      mountMs,
      updateMs,
      geometryMs,
      syncMs: openingSyncMs,
      frameWaitMs: openingFrameWaitMs,
      artWaitMs: openingArt.waitedMs,
      totalMs: round(now() - openingStarted),
      view: viewSnapshot(),
      counts: snapshotCounts(),
      breakdown: breakdown.snapshot(),
      boardArt: openingArt,
      themeId: theme.id
    };
    const memoryAfterOpen = readMemory();

    const rootRect = canvas.root.getBoundingClientRect();
    const viewportWidth = rootRect.width > 0 ? rootRect.width : hostWidth;
    const viewportHeight = rootRect.height > 0 ? rootRect.height : hostHeight;
    const centerX = rootRect.left + viewportWidth / 2;
    const centerY = rootRect.top + viewportHeight / 2;
    const centerOn = (boardId, k) => {
      const board = subBoards[boardId];
      return {
        x: viewportWidth / 2 - (board.x + board.width / 2) * k,
        y: viewportHeight / 2 - (board.y + board.height / 2) * k,
        k
      };
    };
    const lastBoardId = boardIds[boardIds.length - 1];
    const middleBoardId = boardIds[Math.floor(boardCount / 2)];

    // Rapid pan/zoom: several view transitions without intervening awaits, then settle frames.
    breakdown.reset();
    const panStarted = now();
    const panPlan = [
      ["set-board-0", () => canvas.setView(centerOn("default", 0.8))],
      ["zoom-out-0.5", () => canvas.viewport.zoomAt(centerX, centerY, 0.5)],
      ["pan-board-1", () => canvas.setView(centerOn(boardIds[1], 0.5))],
      ["zoom-out-0.15", () => canvas.viewport.zoomAt(centerX, centerY, 0.15)],
      ["pan-middle", () => canvas.setView(centerOn(middleBoardId, 0.35))],
      ["zoom-in-0.7", () => canvas.viewport.zoomAt(centerX, centerY, 0.7)],
      ["pan-last", () => canvas.setView(centerOn(lastBoardId, 0.7))],
      ["zoom-out-0.25", () => canvas.viewport.zoomAt(centerX, centerY, 0.25)],
      ["zoom-out-0.08", () => canvas.viewport.zoomAt(centerX, centerY, 0.08)],
      ["pan-board-0", () => canvas.setView(centerOn("default", 0.12))],
      ["zoom-in-0.45", () => canvas.viewport.zoomAt(centerX, centerY, 0.45)],
      ["zoom-in-0.9", () => canvas.viewport.zoomAt(centerX, centerY, 0.9)]
    ];
    const panSteps = [];
    let longestPanStepMs = 0;
    for (const [name, run] of panPlan) {
      const started = now();
      run();
      const elapsed = round(now() - started);
      if (elapsed > longestPanStepMs) longestPanStepMs = elapsed;
      panSteps.push({ name, jsMs: elapsed });
    }
    const panJsMs = round(now() - panStarted);
    const panFrameStarted = now();
    await waitFrames(2);
    const panFrameWaitMs = round(now() - panFrameStarted);
    const panArt = await waitBoardArt(1500);
    const panZoom = {
      steps: panSteps,
      jsMs: panJsMs,
      longestStepMs: longestPanStepMs,
      frameWaitMs: panFrameWaitMs,
      artWaitMs: panArt.waitedMs,
      totalMs: round(now() - panStarted),
      view: viewSnapshot(),
      counts: snapshotCounts(),
      breakdown: breakdown.snapshot(),
      boardArt: panArt
    };

    const fitDeskStage = await runStage(() => canvas.fitDesk(), {
      waitArt: true,
      artTimeoutMs: 1500
    });
    const fitDesk = {
      returned: fitDeskStage.returned,
      jsMs: fitDeskStage.jsMs,
      frameWaitMs: fitDeskStage.frameWaitMs,
      artWaitMs: fitDeskStage.artWaitMs,
      totalMs: fitDeskStage.totalMs,
      view: fitDeskStage.view,
      counts: fitDeskStage.counts,
      breakdown: fitDeskStage.breakdown,
      boardArt: fitDeskStage.boardArt
    };

    // Put the camera on the default board before jumping to the far-away note so the focus
    // target starts off-screen, as with a distant search result.
    canvas.fitBoard("default");
    await waitFrames(1);
    const distantNoteId = noteIds[noteIds.length - 1];
    const focusStage = await runStage(() => canvas.focusNote(distantNoteId), {
      waitArt: false
    });
    const focusRootRect = canvas.root.getBoundingClientRect();
    const targetEl = canvas.cardEls.get(distantNoteId) ?? null;
    const targetRect = targetEl?.getBoundingClientRect?.() ?? null;
    const targetCenterOffset = targetRect ? {
      dx: round((targetRect.left + targetRect.width / 2)
        - (focusRootRect.left + focusRootRect.width / 2)),
      dy: round((targetRect.top + targetRect.height / 2)
        - (focusRootRect.top + focusRootRect.height / 2))
    } : null;
    const distantFocus = {
      targetNoteId: distantNoteId,
      jsMs: focusStage.jsMs,
      frameWaitMs: focusStage.frameWaitMs,
      totalMs: focusStage.totalMs,
      view: focusStage.view,
      counts: focusStage.counts,
      breakdown: focusStage.breakdown,
      selectedNoteIds: (canvas.getSelectedNoteIds?.() ?? []).slice(),
      targetMounted: !!targetEl,
      targetVisible: targetRect ? intersects(targetRect, focusRootRect) : false,
      targetCenterOffset
    };

    // Warm repeated visits, each with animation-frame waits and visibility counts.
    const repeatedVisits = [];
    const memoryByCycle = [];
    const visitPlan = [
      ["fitBoard-default", () => canvas.fitBoard("default")],
      ["fitBoard-distant", () => canvas.fitBoard(lastBoardId)],
      ["focus-distant-note", () => canvas.focusNote(distantNoteId)],
      ["fitDesk", () => canvas.fitDesk()]
    ];
    for (let cycle = 0; cycle < REPEAT_CYCLES; cycle += 1) {
      for (const [name, run] of visitPlan) {
        const stage = await runStage(run, { waitArt: true, artTimeoutMs: 600 });
        repeatedVisits.push({
          cycle,
          visit: name,
          returned: stage.returned,
          jsMs: stage.jsMs,
          frameWaitMs: stage.frameWaitMs,
          artWaitMs: stage.artWaitMs,
          totalMs: stage.totalMs,
          view: stage.view,
          counts: stage.counts,
          breakdown: stage.breakdown,
          boardArt: stage.boardArt
        });
      }
      memoryByCycle.push(readMemory());
    }
    const repeatedSummary = {};
    for (const [name] of visitPlan) {
      const rows = repeatedVisits.filter(entry => entry.visit === name);
      const jsValues = rows.map(entry => entry.jsMs).sort((a, b) => a - b);
      const totalValues = rows.map(entry => entry.totalMs).sort((a, b) => a - b);
      repeatedSummary[name] = {
        count: rows.length,
        jsMinMs: jsValues[0],
        jsMedianMs: jsValues[Math.floor(jsValues.length / 2)],
        jsMaxMs: jsValues[jsValues.length - 1],
        totalMinMs: totalValues[0],
        totalMedianMs: totalValues[Math.floor(totalValues.length / 2)],
        totalMaxMs: totalValues[totalValues.length - 1]
      };
    }
    const memoryBeforeCleanup = readMemory();

    result = {
      ok: true,
      probe: "renderDesk",
      version: 1,
      n,
      world: WORLD_ID,
      user: { id: elin.id, name: elin.name },
      activeGM: null,
      mode: "direct",
      source: {
        sharedId: shared.id,
        layoutPageId: layoutPage.id,
        noteId: sourceNoteId,
        boardId: sourceCard.boardId
      },
      viewport: {
        width: round(viewportWidth, 1),
        height: round(viewportHeight, 1)
      },
      fixture: fixtureStats,
      opening,
      panZoom,
      fitDesk,
      distantFocus,
      repeatedVisits,
      repeatedSummary,
      memory: {
        available: memoryBefore !== null,
        before: memoryBefore,
        afterOpen: memoryAfterOpen,
        byCycle: memoryByCycle,
        beforeCleanup: memoryBeforeCleanup
      }
    };
  } catch (error) {
    failure = error;
  } finally {
    const cleanupStarted = now();
    let cleanupError = null;
    try {
      breakdown?.restore?.();
    } catch (error) {
      cleanupError = String(error?.message ?? error);
    }
    try {
      if (canvas) {
        canvas.disconnectGeometry();
        canvas.root?.remove?.();
      }
    } catch (error) {
      cleanupError = cleanupError ?? String(error?.message ?? error);
    }
    try {
      host?.remove?.();
    } catch (error) {
      cleanupError = cleanupError ?? String(error?.message ?? error);
    }
    if (typeof globalThis.setTimeout === "function") {
      await new Promise(resolve => globalThis.setTimeout(resolve, 0));
    }
    cleanup = {
      error: cleanupError,
      cleanupMs: round(now() - cleanupStarted),
      hostConnected: !!host?.isConnected,
      rootConnected: !!canvas?.root?.isConnected,
      remainingProbeCards: document.querySelectorAll('[data-id^="RenderDeskNote"]').length,
      remainingCanvasRoots: document.querySelectorAll(".jn-canvas").length,
      remainingJournalRoots: document.querySelectorAll(".journalinator-root").length,
      rootResizeObserverCleared: canvas ? canvas.rootResizeObserver === null : null,
      cardResizeObserverCleared: canvas ? canvas.cardResizeObserver === null : null,
      windowResizeCleared: canvas ? canvas.windowResize === null : null,
      threadFrameCleared: canvas ? canvas.threadFrame === null : null,
      zoomFrameCleared: canvas ? canvas.zoomFrame === null : null,
      linkDrawTimerCleared: canvas ? canvas.linkDrawTimer === null : null,
      pinDragFrameCleared: canvas ? canvas.pinDragFrame === null : null,
      sizingDisposed: canvas ? canvas.sizingDisposed === true : null,
      boardArtStates: canvas ? canvas.visualBoards.artStates.size : null,
      memoryAfter: readMemory()
    };
  }

  if (failure) {
    const error = failure instanceof Error ? failure : new Error(String(failure));
    try {
      error.cleanup = cleanup;
    } catch { /* ignore non-extensible errors */ }
    throw error;
  }
  result.cleanup = cleanup;
  return result;
}
