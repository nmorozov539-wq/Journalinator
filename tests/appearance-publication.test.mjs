import test from "node:test";
import assert from "node:assert/strict";

import {
  SCENE_SNAPSHOT_VERSION, createSceneService, createWorldSnapshotPublisher
} from "../scripts/appearance/scene-service.mjs";
import { createFakeScheduler, deferred, flush, solidPixels } from "./appearance/fake-images.mjs";

const COLORS = {
  viewed: [190, 70, 50],
  world: [20, 90, 150],
  follower: [240, 220, 100],
  second: [70, 160, 90]
};

function pixelsFor(source) {
  const [r, g, b] = COLORS[source?.sceneId] ?? [80, 80, 80];
  return solidPixels(r, g, b);
}

function harness({ active = true, publisherId = "gm-1", epoch = "epoch-1", store = { snapshot: null } } = {}) {
  const authority = { active, publisherId, epoch };
  const writes = [];
  const loads = [];
  const sources = {
    viewer: { sceneId: "viewed", src: "viewed.png", color: null },
    world: { sceneId: "world", src: "world.png", color: null }
  };
  let nextDeferred = null;
  const loader = source => {
    loads.push(source);
    if (nextDeferred) {
      const pending = nextDeferred;
      nextDeferred = null;
      return pending.promise;
    }
    return pixelsFor(source);
  };
  const publisher = createWorldSnapshotPublisher({
    isActiveGM: () => authority.active,
    getPublisherId: () => authority.publisherId,
    getAuthorityEpoch: () => authority.epoch,
    readSnapshot: () => store.snapshot,
    writeSnapshot: async snapshot => {
      writes.push(snapshot);
      store.snapshot = snapshot;
    }
  });
  const scheduler = createFakeScheduler();
  const service = createSceneService({
    sourceReader: {
      readViewer: () => sources.viewer,
      readWorld: () => sources.world
    },
    loader,
    scheduler,
    snapshotPublisher: publisher
  });
  return {
    service, publisher, authority, store, writes, loads, sources, scheduler,
    deferNext() {
      nextDeferred = deferred();
      return nextDeferred;
    }
  };
}

test("GM viewer scene and active world scene are extracted independently", async () => {
  const h = harness();
  const viewer = await h.service.refreshViewer();
  assert.equal(viewer.palette.source.sceneId, "viewed");
  assert.equal(h.store.snapshot, null);

  const world = await h.service.refreshWorld();
  assert.equal(world.palette.source.sceneId, "world");
  assert.equal(h.store.snapshot.sceneId, "world");
  assert.equal(h.store.snapshot.version, SCENE_SNAPSHOT_VERSION);
  assert.equal(h.store.snapshot.revision, 1);
  assert.equal(h.store.snapshot.publisherId, "gm-1");
  assert.equal(h.store.snapshot.authorityEpoch, "epoch-1");
  assert.equal(h.store.snapshot.status, "ready");

  assert.deepEqual(Object.keys(h.store.snapshot).sort(), [
    "authorityEpoch", "palette", "publisherId", "revision", "sceneId",
    "sourceKey", "status", "version"
  ]);
  assert.deepEqual(Object.keys(h.store.snapshot.palette).sort(), [
    "extractionVersion", "roles", "swatches", "version"
  ]);
  assert.match(h.store.snapshot.sourceKey, /^[0-9a-f]{16}$/);
  assert.equal(h.service.getViewerState().palette.source.sceneId, "viewed");
  h.service.dispose();
});

test("published snapshots contain no URLs, pixels, titles or source metadata", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const serialized = JSON.stringify(h.store.snapshot);
  for (const forbidden of ["world.png", "http", "title", "src"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  assert.equal(serialized.includes('"source":'), false);
  assert.deepEqual(h.store.snapshot.palette.roles, h.service.getWorldState().palette.roles);
  h.service.dispose();
});

test("followers on different viewer scenes consume the same world result without reading images", async () => {
  const gm = harness();
  await gm.service.refreshWorld();
  const published = JSON.parse(JSON.stringify(gm.store.snapshot));

  const follower = harness({ active: false, store: gm.store });
  follower.sources.viewer = { sceneId: "follower", src: "follower.png", color: null };
  follower.sources.world = { sceneId: "follower", src: "follower.png", color: null };
  const state = await follower.service.refreshWorld();

  assert.equal(follower.loads.length, 0);
  assert.equal(state.status, "ready");
  assert.equal(state.sourceKey, published.sourceKey);
  assert.deepEqual(state.palette.swatches, published.palette.swatches);
  assert.deepEqual(state.palette.roles, published.palette.roles);
  assert.ok(state.diagnostics.some(entry => entry.code === "live-fallback"));
  follower.service.dispose();
  gm.service.dispose();
});

test("previous snapshot is retained while a new source loads, then revision increments", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const first = h.store.snapshot;
  assert.equal(first.revision, 1);

  h.sources.world = { sceneId: "second", src: "second.png", color: null };
  const pending = h.deferNext();
  const refreshing = h.service.refreshWorld();
  await flush();

  const loading = h.service.getWorldState();
  assert.equal(loading.status, "loading");
  assert.deepEqual(loading.palette.roles, first.palette.roles);
  assert.equal(h.store.snapshot, first);

  pending.resolve(pixelsFor({ sceneId: "second" }));
  await refreshing;
  assert.equal(h.store.snapshot.revision, 2);
  assert.equal(h.store.snapshot.sceneId, "second");
  assert.equal(h.service.getWorldState().status, "ready");
  h.service.dispose();
});

test("publisher failover rejects a result captured under the former GM", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const first = h.store.snapshot;

  h.sources.world = { sceneId: "second", src: "second.png", color: null };
  const pending = h.deferNext();
  const refreshing = h.service.refreshWorld();
  await flush();
  assert.equal(h.service.getWorldState().status, "loading");

  h.authority.publisherId = "gm-2";
  h.authority.epoch = "epoch-2";
  pending.resolve(pixelsFor({ sceneId: "second" }));
  await refreshing;

  assert.equal(h.store.snapshot, first);
  assert.equal(h.writes.length, 1);
  assert.equal(h.service.getWorldState().status, "ready");
  assert.ok(h.service.getWorldState().diagnostics.some(entry => /authority changed/.test(entry.message)));
  h.service.dispose();
});

test("no active GM retains the last persisted snapshot even after scene changes", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const published = h.store.snapshot;
  const loadCount = h.loads.length;

  h.authority.active = false;
  h.sources.world = { sceneId: "second", src: "second.png", color: null };
  const state = await h.service.refreshWorld();

  assert.equal(h.loads.length, loadCount);
  assert.equal(h.store.snapshot, published);
  assert.equal(state.status, "ready");
  assert.equal(state.sourceKey, published.sourceKey);
  assert.deepEqual(state.palette.roles, published.palette.roles);
  assert.ok(state.diagnostics.some(entry => entry.code === "live-fallback"));
  h.service.dispose();
});

test("no active GM and no snapshot uses the shared fallback without extracting", async () => {
  const h = harness({ active: false });
  const state = await h.service.refreshWorld();
  assert.equal(h.loads.length, 0);
  assert.equal(h.store.snapshot, null);
  assert.equal(state.status, "fallback");
  assert.equal(state.palette, null);
  assert.ok(state.diagnostics.some(entry => entry.code === "live-fallback"));
  h.service.dispose();
});

test("world publication serializes revisions and writes fallback without a palette", async () => {
  const store = { snapshot: null };
  const authority = { active: true, publisherId: "gm-1", epoch: "e1" };
  const publisher = createWorldSnapshotPublisher({
    isActiveGM: () => authority.active,
    getPublisherId: () => authority.publisherId,
    getAuthorityEpoch: () => authority.epoch,
    readSnapshot: () => store.snapshot,
    writeSnapshot: async snapshot => { store.snapshot = snapshot; }
  });
  const palette = {
    version: 1,
    swatches: [{ id: "s0", color: "#334455", weight: 1 }],
    roles: { canvas: "#223344", surface: "#334455", accent: "#ddaa44" },
    extractionVersion: 1
  };
  const [first, second, third] = await Promise.all([
    publisher.publish({ sceneId: "a", sourceKey: "key-a", status: "ready", palette }),
    publisher.publish({ sceneId: "b", sourceKey: "key-b", status: "ready", palette }),
    publisher.publish({ sceneId: "c", sourceKey: "key-c", status: "fallback", palette: null })
  ]);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 2);
  assert.equal(third.revision, 3);
  assert.equal(third.status, "fallback");
  assert.equal(third.palette, null);
  assert.equal(store.snapshot.revision, 3);

  authority.active = false;
  assert.equal(await publisher.publish({ sceneId: "d", sourceKey: "key-d", status: "ready", palette }), null);
  assert.equal(store.snapshot.revision, 3);
});

test("active GM with an unusable scene publishes a palette-free fallback snapshot", async () => {
  const h = harness();
  h.sources.world = { sceneId: "empty", src: "", color: null };
  const state = await h.service.refreshWorld();
  assert.equal(state.status, "fallback");
  assert.equal(h.store.snapshot.status, "fallback");
  assert.equal(h.store.snapshot.palette, null);
  assert.equal(h.store.snapshot.sceneId, "empty");
  h.service.dispose();
});

test("active GM with no readable scene still publishes a shared fallback", async () => {
  const h = harness();
  h.sources.world = null;
  const state = await h.service.refreshWorld();
  assert.equal(state.status, "fallback");
  assert.equal(h.store.snapshot.status, "fallback");
  assert.equal(h.store.snapshot.palette, null);
  assert.equal(h.store.snapshot.sceneId, null);
  assert.match(h.store.snapshot.sourceKey, /^[0-9a-f]{16}$/);
  h.service.dispose();
});

test("world cache hits republish the authoritative snapshot", async () => {
  const h = harness();
  h.sources.world = { sceneId: "world", src: "world.png", color: null };
  await h.service.refreshWorld();
  h.sources.world = { sceneId: "second", src: "second.png", color: null };
  await h.service.refreshWorld();
  h.sources.world = { sceneId: "world", src: "world.png", color: null };
  await h.service.refreshWorld();
  assert.equal(h.store.snapshot.sceneId, "world");
  assert.equal(h.writes.length, 3);
  assert.equal(h.store.snapshot.revision, 3);
});

test("unchanged world refreshes do not republish or bump the revision", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const revision = h.store.snapshot.revision;
  await h.service.refreshWorld();
  await h.service.refreshWorld();
  assert.equal(h.store.snapshot.revision, revision);
  assert.equal(h.writes.length, 1);
});

test("a failed publication keeps the last authoritative snapshot, not the unpublished extraction", async () => {
  const h = harness();
  await h.service.refreshWorld();
  const published = h.store.snapshot;
  assert.equal(published.sceneId, "world");
  h.sources.world = { sceneId: "second", src: "second.png", color: null };
  h.publisher.publish = async () => { throw new Error("write rejected"); };
  const state = await h.service.refreshWorld();
  assert.equal(h.store.snapshot, published, "the durable snapshot is unchanged");
  assert.equal(state.palette.source.sceneId, "world",
    "effective shared colour stays consistent with the last published snapshot");
  assert.notEqual(state.palette.source.sceneId, "second");
});
