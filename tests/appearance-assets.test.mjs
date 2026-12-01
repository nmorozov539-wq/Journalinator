import test from "node:test";
import assert from "node:assert/strict";

import { createAssetService } from "../scripts/appearance/assets.mjs";
import { createFakeImageFactory, createFakeScheduler, flush } from "./appearance/fake-images.mjs";

function harness(options = {}) {
  const images = createFakeImageFactory();
  const scheduler = options.scheduler ?? createFakeScheduler();
  const invalidations = [];
  const routed = [];
  const service = createAssetService({
    getRoute: src => {
      routed.push(src);
      return `/routed/${src}`;
    },
    createImage: images.createImage,
    scheduler,
    onInvalidate: event => invalidations.push(event),
    ...options,
    ...(options.getRoute ? { getRoute: options.getRoute } : {})
  });
  return { service, images, scheduler, invalidations, routed };
}

function succeed(images, index = -1, width = 320, height = 180) {
  const image = images.images.at(index);
  image.naturalWidth = width;
  image.naturalHeight = height;
  image.onload();
  return image;
}

test("AssetRef validation rejects unsafe paths, schemes and credentials", () => {
  const { service } = harness();
  for (const src of [
    "modules/example/art.webp",
    "worlds/world/assets/map.png",
    "https://cdn.example.test/art.svg"
  ]) {
    assert.equal(service.validate({ src }).ok, true, src);
  }
  for (const src of [
    "/absolute/path.webp",
    "\\\\server\\share\\art.webp",
    "../escape.webp",
    "modules/%2e%2e/escape.webp",
    "data:image/png;base64,AAAA",
    "blob:https://example.test/123",
    "file:///tmp/art.png",
    "javascript:alert(1)",
    "https://user:pass@example.test/art.png",
    "modules/art.webp#fragment"
  ]) {
    assert.equal(service.validate({ src }).ok, false, src);
  }
  assert.equal(service.validate({ src: "modules/art.svg" }).ok, true);
});

test("relative URLs route through getRoute; HTTPS is left alone", () => {
  const { service, routed } = harness();
  assert.equal(service.resolveUrl({ src: "modules/example/art.webp" }), "/routed/modules/example/art.webp");
  assert.deepEqual(routed, ["modules/example/art.webp"]);

  assert.equal(service.resolveUrl({ src: "https://cdn.example.test/art.svg" }), "https://cdn.example.test/art.svg");
  assert.deepEqual(routed, ["modules/example/art.webp"]);
});

test("asset load exposes loading -> ready status with dimensions", async () => {
  const { service, images, invalidations } = harness();
  const ref = { src: "modules/example/art.webp" };
  const pending = service.load(ref);
  assert.equal(service.getStatus(ref).status, "loading");
  assert.equal(images.images.length, 1);
  assert.equal(images.images[0].crossOrigin, "anonymous");

  succeed(images);
  const status = await pending;
  assert.deepEqual(status, {
    status: "ready",
    width: 320,
    height: 180,
    revision: status.revision
  });
  assert.equal(service.getStatus(ref).status, "ready");
  assert.equal(invalidations.length, 1, "successful completion invalidates pending previews");
  assert.equal(invalidations[0].status.status, "ready");
});

test("failed loads invalidate, cache failure, and only explicit refresh retries", async () => {
  const { service, images, invalidations } = harness();
  const ref = { src: "modules/example/missing.webp" };

  const first = service.load(ref);
  images.fail();
  const failed = await first;
  assert.equal(failed.status, "failed");
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].type, "asset");
  assert.equal(invalidations[0].status.status, "failed");

  const cached = await service.load(ref);
  assert.equal(cached.status, "failed");
  assert.equal(images.images.length, 1);
  assert.equal(invalidations.length, 1);

  const retry = service.refresh(ref);
  assert.equal(images.images.length, 2);
  succeed(images, 1, 64, 64);
  const ready = await retry;
  assert.equal(ready.status, "ready");
  assert.equal(ready.width, 64);
  assert.equal(ready.height, 64);
});

test("asset timeout cleans handlers and cached failure", async () => {
  const scheduler = createFakeScheduler();
  const { service, images } = harness({ scheduler });
  const ref = { src: "modules/example/slow.png" };
  const pending = service.load(ref);
  assert.equal(scheduler.pending, 1);
  assert.equal(typeof images.images[0].onload, "function");

  scheduler.runAll();
  const status = await pending;
  assert.equal(status.status, "failed");
  assert.equal(images.images[0].onload, null);
  assert.equal(images.images[0].onerror, null);
  assert.equal(scheduler.pending, 0);
  assert.equal((await service.load(ref)).status, "failed");
});

test("concurrency is capped at four and queued loads start as slots free", async () => {
  const { service, images } = harness({ concurrency: 2 });
  const refs = ["a", "b", "c"].map(name => ({ src: `modules/example/${name}.png` }));
  const pending = refs.map(ref => service.load(ref));
  assert.equal(images.images.length, 2);

  succeed(images, 0, 10, 10);
  await flush();
  assert.equal(images.images.length, 3);

  succeed(images, 1, 20, 20);
  succeed(images, 2, 30, 30);
  const statuses = await Promise.all(pending);
  assert.deepEqual(statuses.map(status => status.status), ["ready", "ready", "ready"]);
});

test("completed status LRU keeps at most 64 entries", async () => {
  const { service, images } = harness({ maxCompleted: 4 });
  const refs = Array.from({ length: 5 }, (_, index) => ({
    src: `modules/example/${index}.png`
  }));
  for (let index = 0; index < refs.length; index += 1) {
    const pending = service.load(refs[index]);
    succeed(images, index, 10 + index, 20 + index);
    assert.equal((await pending).status, "ready");
  }
  assert.equal(service.getStatus(refs[0]).status, "unknown");
  assert.equal(service.getStatus(refs[4]).status, "ready");
});

test("dispose clears pending image handlers and timers", async () => {
  const scheduler = createFakeScheduler();
  const { service, images } = harness({ scheduler });
  const pending = service.load({ src: "modules/example/pending.png" });
  assert.equal(scheduler.pending, 1);
  assert.equal(typeof images.images[0].onload, "function");

  service.dispose();
  assert.equal(images.images[0].onload, null);
  assert.equal(images.images[0].onerror, null);
  assert.equal(scheduler.pending, 0);
  assert.equal((await pending).status, "failed");
  assert.equal((await service.load({ src: "modules/example/pending.png" })).status, "failed");
});

test("invalid asset loads fail without starting an image request", async () => {
  const { service, images, invalidations } = harness();
  const status = await service.load({ src: "data:image/png;base64,AAAA" });
  assert.equal(status.status, "failed");
  assert.equal(images.images.length, 0);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].error.code, "invalid");
});

test("failed and stale status maps stay bounded", async () => {
  const { service, images } = harness({ maxCompleted: 2 });
  for (let index = 0; index < 12; index++) {
    const pending = service.load({ src: `modules/bounded/${index}.png` });
    const image = images.images.at(-1);
    image.naturalWidth = 0;
    image.naturalHeight = 0;
    image.onerror(new Error("broken"));
    assert.equal((await pending).status, "failed");
  }
  assert.ok(service.status.size <= 4, `status map is bounded (got ${service.status.size})`);
});

test("asset revisions stay monotonic across status-map pruning", async () => {
  const { service, images } = harness({ maxCompleted: 2 });
  const firstPending = service.load({ src: "modules/bounded/target.png" });
  images.images.at(-1).onerror(new Error("broken"));
  const first = await firstPending;
  assert.equal(first.status, "failed");

  for (let index = 0; index < 12; index++) {
    const pending = service.load({ src: `modules/bounded/flood-${index}.png` });
    images.images.at(-1).onerror(new Error("broken"));
    await pending;
  }

  const retry = service.load({ src: "modules/bounded/target.png", force: true });
  const image = images.images.at(-1);
  image.naturalWidth = 320;
  image.naturalHeight = 180;
  image.onload();
  const ready = await retry;
  assert.equal(ready.status, "ready");
  assert.ok(ready.revision > first.revision,
    "a later asset state cannot reuse an older cache revision");
});
