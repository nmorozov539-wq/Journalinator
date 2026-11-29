/**
 * Shared deterministic fixtures for appearance palette/scene tests.
 * No network, DOM image loading or wall-clock waits.
 */

export function buildPixels(entries, size = 64) {
  const total = size * size;
  const pixels = new Uint8ClampedArray(total * 4);
  let index = 0;
  const list = entries.length ? entries : [[[0, 0, 0, 0], total]];
  while (index < total) {
    let progressed = false;
    for (const [color, count] of list) {
      const [r, g, b, a = 255] = color;
      for (let n = 0; n < count && index < total; n += 1, index += 1) {
        pixels[index * 4] = r;
        pixels[index * 4 + 1] = g;
        pixels[index * 4 + 2] = b;
        pixels[index * 4 + 3] = a;
        progressed = true;
      }
      if (index >= total) break;
    }
    if (!progressed) break;
  }
  return pixels;
}

export function solidPixels(r, g, b, size = 64, alpha = 255) {
  return buildPixels([[[r, g, b, alpha], size * size]], size);
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function createFakeScheduler() {
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    get pending() { return timers.size; },
    runNext() {
      const entry = timers.entries().next();
      if (entry.done) return false;
      const [id, timer] = entry.value;
      timers.delete(id);
      timer.fn();
      return true;
    },
    runAll() {
      const list = [...timers.values()];
      timers.clear();
      for (const timer of list) timer.fn();
      return list.length;
    }
  };
}

export function createFakeImageFactory() {
  const images = [];
  return {
    images,
    createImage() {
      const image = {
        naturalWidth: 0,
        naturalHeight: 0,
        width: 0,
        height: 0,
        onload: null,
        onerror: null,
        crossOrigin: undefined,
        decoding: undefined,
        src: null
      };
      images.push(image);
      return image;
    },
    succeed(index = -1, width = 320, height = 180) {
      const image = images.at(index);
      if (!image) throw new Error(`fake image ${index} does not exist`);
      image.naturalWidth = width;
      image.naturalHeight = height;
      image.onload?.();
      return image;
    },
    fail(index = -1) {
      const image = images.at(index);
      if (!image) throw new Error(`fake image ${index} does not exist`);
      image.onerror?.();
      return image;
    }
  };
}

export async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}
