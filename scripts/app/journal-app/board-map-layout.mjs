/**
 * Pure layout math for the compact floating board map.
 *
 * Ported from the approved nav17 reference, but driven by the live board rectangles instead of
 * the demo's fixed fixtures and viewport globals. Geometry is computed at the reference's
 * double-resolution stage (368 x 196, or 152 high on compact widths); the caller halves the
 * stage and tile coordinates/sizes once, and only those values.
 */

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

function rectFor(board, index) {
  const rect = board?.rect;
  const x = finite(board?.x ?? rect?.x);
  const y = finite(board?.y ?? rect?.y);
  const w = finite(board?.w ?? board?.width ?? rect?.w ?? rect?.width);
  const h = finite(board?.h ?? board?.height ?? rect?.h ?? rect?.height);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
      && w > 0 && h > 0) {
    return { x, y, w, h };
  }
  // Test doubles without measured rectangles still get a deterministic relative arrangement.
  return { x: index * 1400, y: 0, w: 1200, h: 900 };
}

function normalizeBoards(boards) {
  if (!Array.isArray(boards)) return [];
  const out = [];
  for (let index = 0; index < boards.length; index += 1) {
    const entry = boards[index];
    if (!entry || typeof entry !== "object") continue;
    const rect = rectFor(entry, index);
    out.push({ ...entry, x: rect.x, y: rect.y, w: rect.w, h: rect.h });
  }
  return out;
}

/**
 * Compress only the gap between separated board spans on one axis. Boards keep their relative
 * order and small spacing; far-away whitespace is capped to a fraction of the median board size.
 */
export function compressedAxis(boards, axis) {
  const list = normalizeBoards(boards);
  const sKey = axis === "x" ? "x" : "y";
  const dKey = axis === "x" ? "w" : "h";
  const n = list.length;
  if (!n) return [];
  const sizes = list.map(board => board[dKey]).sort((a, b) => a - b);
  const median = sizes[Math.floor(n / 2)];
  const cap = median * (axis === "x" ? 0.58 : 0.72);
  const spans = list.map(board => ({ s: board[sKey], e: board[sKey] + board[dKey] }))
    .sort((a, b) => a.s - b.s);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.s <= last.e + 0.001) last.e = Math.max(last.e, span.e);
    else merged.push({ s: span.s, e: span.e });
  }
  const shifts = [0];
  for (let i = 1; i < merged.length; i += 1) {
    const gap = merged[i].s - merged[i - 1].e;
    shifts[i] = shifts[i - 1] + Math.max(0, gap - cap);
  }
  return list.map(board => {
    const start = board[sKey];
    let cluster = 0;
    for (let c = 0; c < merged.length; c += 1) {
      if (merged[c].s <= start + 0.001) cluster = c;
      else break;
    }
    return start - shifts[cluster];
  });
}

export function hasOverlap(rects, clearance = 0) {
  if (!Array.isArray(rects)) return false;
  for (let i = 0; i < rects.length; i += 1) {
    const a = rects[i];
    for (let j = i + 1; j < rects.length; j += 1) {
      const b = rects[j];
      const dx = Math.abs((a.x + a.w / 2) - (b.x + b.w / 2));
      const dy = Math.abs((a.y + a.h / 2) - (b.y + b.h / 2));
      if (dx < (a.w + b.w) / 2 + clearance - 0.001
          && dy < (a.h + b.h) / 2 + clearance - 0.001) return true;
    }
  }
  return false;
}

/** Guaranteed last-resort packing if a pathological arrangement collapses every anchor. */
export function packGridTiles(tiles, W, H, pad, gap) {
  if (!Array.isArray(tiles) || !tiles.length) return [];
  const n = tiles.length;
  const availW = Math.max(1, W - pad * 2);
  const availH = Math.max(1, H - pad * 2);
  const avgW = tiles.reduce((sum, tile) => sum + tile.w, 0) / n;
  const avgH = tiles.reduce((sum, tile) => sum + tile.h, 0) / n;
  const ratio = Math.sqrt(Math.max(1, n * (availW / availH) * (avgH / avgW)));
  const cols = Math.max(1, Math.min(n, Math.round(ratio)));
  const rows = Math.ceil(n / cols);
  const cellW = (availW - gap * (cols - 1)) / cols;
  const cellH = (availH - gap * (rows - 1)) / rows;
  const sorted = [...tiles].sort((a, b) => a.ay - b.ay || a.ax - b.ax || a.i - b.i);
  const out = new Array(n);
  sorted.forEach((tile, k) => {
    const col = k % cols;
    const row = Math.floor(k / cols);
    const w = Math.max(8, Math.min(tile.w, cellW));
    const h = Math.max(8, Math.min(tile.h, cellH));
    out[tile.i] = {
      x: pad + col * (cellW + gap) + (cellW - w) / 2,
      y: pad + row * (cellH + gap) + (cellH - h) / 2,
      w,
      h
    };
  });
  return out;
}

/**
 * Compute the double-resolution stage and tile rectangles for the actual board rects.
 * `viewport` may be a numeric available width or an object with `width`.
 */
export function computeMapLayout(boards, viewport = 1200) {
  const list = normalizeBoards(boards);
  const rawWidth = typeof viewport === "number"
    ? viewport
    : viewport?.width ?? viewport?.availableWidth;
  const numericWidth = Number(rawWidth);
  const availableWidth = Number.isFinite(numericWidth) && numericWidth >= 0 ? numericWidth : 1200;
  const compact = availableWidth < 620;
  const W = Math.min(368, Math.max(248, availableWidth - 28));
  const H = compact ? 152 : 196;
  const pad = 11;
  const n = list.length;
  if (!n) return { W, H, tiles: [] };
  const small = W < 320;
  const minW = small ? 32 : 40;
  const minH = small ? 23 : 28;
  const gap = small ? 5 : 6;

  const xs = compressedAxis(list, "x");
  const ys = compressedAxis(list, "y");
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    maxX = Math.max(maxX, xs[i] + list[i].w);
    maxY = Math.max(maxY, ys[i] + list[i].h);
  }
  const cw = Math.max(1, maxX - minX);
  const ch = Math.max(1, maxY - minY);
  const availW = W - pad * 2;
  const availH = H - pad * 2;
  const scale = Math.min(availW / cw, availH / ch, 0.36);
  const ox = (W - cw * scale) / 2;
  const oy = (H - ch * scale) / 2;

  const tiles = list.map((board, i) => {
    const ax = ox + (xs[i] - minX + board.w / 2) * scale;
    const ay = oy + (ys[i] - minY + board.h / 2) * scale;
    const w = Math.max(board.w * scale, minW);
    const h = Math.max(board.h * scale, minH);
    return { i, w, h, ax, ay, cx: ax, cy: ay };
  });

  if (n === 1) {
    const tile = tiles[0];
    return {
      W,
      H,
      tiles: [{ x: tile.cx - tile.w / 2, y: tile.cy - tile.h / 2, w: tile.w, h: tile.h }]
    };
  }

  // Relax overlapping hit targets apart while gently springing back to true positions.
  const maxIter = 180;
  for (let it = 0; it < maxIter; it += 1) {
    let any = false;
    for (let i = 0; i < n; i += 1) {
      const a = tiles[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = tiles[j];
        const dx = b.cx - a.cx;
        const dy = b.cy - a.cy;
        const oxv = (a.w + b.w) / 2 + gap - Math.abs(dx);
        const oyv = (a.h + b.h) / 2 + gap - Math.abs(dy);
        if (oxv > 0.001 && oyv > 0.001) {
          any = true;
          if (oxv < oyv) {
            const dir = dx === 0 ? ((i + j) % 2 ? 1 : -1) : Math.sign(dx);
            const push = oxv / 2;
            a.cx -= dir * push;
            b.cx += dir * push;
          } else {
            const dir = dy === 0 ? ((i * 3 + j) % 2 ? 1 : -1) : Math.sign(dy);
            const push = oyv / 2;
            a.cy -= dir * push;
            b.cy += dir * push;
          }
        }
      }
    }
    const pull = it < maxIter - 30 ? 0.012 : 0;
    for (const tile of tiles) {
      tile.cx += (tile.ax - tile.cx) * pull;
      tile.cy += (tile.ay - tile.cy) * pull;
      tile.cx = Math.max(pad + tile.w / 2, Math.min(W - pad - tile.w / 2, tile.cx));
      tile.cy = Math.max(pad + tile.h / 2, Math.min(H - pad - tile.h / 2, tile.cy));
    }
    if (!any) break;
  }
  let out = tiles.map(tile => ({
    x: tile.cx - tile.w / 2,
    y: tile.cy - tile.h / 2,
    w: tile.w,
    h: tile.h
  }));
  if (hasOverlap(out, 1.5)) out = packGridTiles(tiles, W, H, pad, gap);
  return { W, H, tiles: out };
}
