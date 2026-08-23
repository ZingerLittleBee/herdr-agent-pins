import assert from "node:assert/strict";
import * as fileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import { createPinState } from "../../src/pins/domain.js";
import { PinStateError, PinStateStore } from "../../src/pins/store.js";

async function temporaryDirectory(t) {
  const directory = await fileSystem.mkdtemp(join(tmpdir(), "herdr-agent-pins-"));
  t.after(() => fileSystem.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("missing state loads as an empty Pin collection", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new PinStateStore({ directory });

  assert.deepEqual(await store.load(), { version: 1, pins: [] });
});

test("lock timing options must preserve bounded waiting", () => {
  assert.throws(
    () => new PinStateStore({ directory: "/unused", lockRetryMs: 0 }),
    /lockRetryMs must be a positive finite number/,
  );
});

test("malformed JSON returns a typed error", async (t) => {
  const directory = await temporaryDirectory(t);
  const statePath = join(directory, "pins.json");
  await fileSystem.writeFile(statePath, "{not-json", "utf8");
  const store = new PinStateStore({ directory });

  await assert.rejects(store.load(), (error) => {
    assert.equal(error instanceof PinStateError, true);
    assert.equal(error.code, "STATE_MALFORMED");
    return true;
  });
  assert.equal(await fileSystem.readFile(statePath, "utf8"), "{not-json");
});

test("an unsupported schema version fails closed", async (t) => {
  const directory = await temporaryDirectory(t);
  const statePath = join(directory, "pins.json");
  const unsupported = JSON.stringify({ version: 2, pins: [] });
  await fileSystem.writeFile(statePath, unsupported, "utf8");
  const store = new PinStateStore({ directory });

  await assert.rejects(store.load(), { code: "STATE_VERSION_UNSUPPORTED" });
  assert.equal(await fileSystem.readFile(statePath, "utf8"), unsupported);
});

test("invalid Pin records return a typed error", async (t) => {
  const invalidStates = [
    null,
    { version: 1 },
    { version: 1, pins: [{ rank: 1, identity: { type: "weak", terminalId: "t" } }] },
    { version: 1, pins: [{ rank: 0, identity: { type: "weak", terminalId: "" } }] },
    {
      version: 1,
      pins: [{
        rank: 0,
        identity: {
          type: "strong",
          source: "codex",
          agent: "agent-1",
          kind: "codex",
        },
      }],
    },
  ];

  for (const [index, invalidState] of invalidStates.entries()) {
    const directory = await temporaryDirectory(t);
    await fileSystem.writeFile(join(directory, "pins.json"), JSON.stringify(invalidState), "utf8");
    const store = new PinStateStore({ directory });

    await assert.rejects(
      store.load(),
      { code: "STATE_INVALID" },
      `invalid state ${index}`,
    );
  }
});

test("update atomically replaces pins.json from the same directory", async (t) => {
  const directory = await temporaryDirectory(t);
  const renames = [];
  const store = new PinStateStore({
    directory,
    fileSystem: {
      ...fileSystem,
      async rename(source, destination) {
        renames.push([source, destination]);
        await fileSystem.rename(source, destination);
      },
    },
  });
  const expected = {
    version: 1,
    pins: [{
      rank: 0,
      identity: { type: "weak", terminalId: "terminal-1" },
    }],
  };

  assert.deepEqual(await store.update(() => expected), expected);
  assert.equal(renames.length, 2);
  assert.equal(dirname(renames[0][0]), directory);
  assert.equal(renames[1][0], renames[0][1]);
  assert.equal(renames[1][1], join(directory, "pins.json"));
  assert.deepEqual(await store.load(), expected);
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("a completed persist stays committed when release cleanup fails", async (t) => {
  const directory = await temporaryDirectory(t);
  const store = new PinStateStore({
    directory,
    heartbeatFactory: async ({ leasePath, fileSystem: heartbeatFileSystem }) => ({
      assertHealthy: async () => {
        await heartbeatFileSystem.stat(leasePath);
      },
      stop: async () => {
        throw new PinStateError("STATE_LOCK_IO", "heartbeat cleanup failed");
      },
    }),
  });

  const committed = await store.update((state) => appendWeakPin(state, "terminal-1"));

  assert.deepEqual(committed, {
    version: 1,
    pins: [{
      rank: 0,
      identity: { type: "weak", terminalId: "terminal-1" },
    }],
  });
  assert.deepEqual(await store.load(), committed);
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("concurrent updates cannot lose a completed mutation", async (t) => {
  const directory = await temporaryDirectory(t);
  const firstStore = new PinStateStore({ directory });
  const secondStore = new PinStateStore({ directory });
  let releaseFirst;
  const firstMayFinish = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstEntered;
  const firstDidEnter = new Promise((resolve) => {
    firstEntered = resolve;
  });
  let secondEntered;
  const secondDidEnter = new Promise((resolve) => {
    secondEntered = resolve;
  });

  const firstUpdate = firstStore.update(async (state) => {
    firstEntered();
    await firstMayFinish;
    return appendWeakPin(state, "terminal-1");
  });
  await firstDidEnter;
  const secondUpdate = secondStore.update((state) => {
    secondEntered();
    return appendWeakPin(state, "terminal-2");
  });

  await Promise.race([
    secondDidEnter,
    new Promise((resolve) => setTimeout(resolve, 30)),
  ]);
  releaseFirst();
  await Promise.all([firstUpdate, secondUpdate]);

  const state = await firstStore.load();
  assert.deepEqual(
    state.pins.map((pin) => pin.identity.terminalId).sort(),
    ["terminal-1", "terminal-2"],
  );
});

test("lock waiting stops at the injected deterministic deadline", async (t) => {
  const directory = await temporaryDirectory(t);
  const lockPath = join(directory, "pins.lock");
  await writeLockDirectory(directory, {
    token: "other",
    acquiredAt: 1_000,
    pid: 42,
  });
  const waits = [];
  const store = new PinStateStore({
    directory,
    clock: () => 1_000,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
    lockTimeoutMs: 30,
    staleLockMs: 1_000,
    lockRetryMs: 10,
  });

  await assert.rejects(
    store.update((state) => state),
    { code: "STATE_LOCK_TIMEOUT" },
  );
  assert.deepEqual(waits, [10, 10, 10]);
  assert.equal((await fileSystem.stat(lockPath)).isDirectory(), true);
});

test("a stale lock is recovered without waiting", async (t) => {
  const directory = await temporaryDirectory(t);
  const lockPath = join(directory, "pins.lock");
  await writeLockDirectory(directory, {
    token: "dead-owner",
    acquiredAt: 10,
    pid: 42,
  });
  const store = new PinStateStore({
    directory,
    clock: () => 100,
    sleep: async () => {
      assert.fail("stale lock recovery should not sleep");
    },
    staleLockMs: 50,
  });

  const state = await store.update((current) => appendWeakPin(current, "terminal-1"));

  assert.equal(state.pins.length, 1);
  await assert.rejects(fileSystem.stat(lockPath), { code: "ENOENT" });
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("stale recovery ignores recovery directories when selecting the owner", async (t) => {
  const directory = await temporaryDirectory(t);
  const lockPath = join(directory, "pins.lock");
  const recoveringDirectory = join(lockPath, ".recovering-unrelated.race");
  await writeLockDirectory(directory, {
    token: "claimed-owner",
    acquiredAt: 0,
    pid: 42,
  });
  await fileSystem.mkdir(recoveringDirectory);
  await fileSystem.writeFile(
    join(recoveringDirectory, "owner.json"),
    JSON.stringify({ token: "unrelated", acquiredAt: 0, pid: 43 }),
    "utf8",
  );
  await fileSystem.utimes(recoveringDirectory, 0, 0);

  const store = new PinStateStore({
    directory,
    clock: () => 1_000,
    sleep: async () => {},
    lockTimeoutMs: 20,
    lockRetryMs: 10,
    staleLockMs: 50,
    fileSystem: {
      ...fileSystem,
      async readdir(path, options) {
        const entries = await fileSystem.readdir(path, options);
        if (path === lockPath && options?.withFileTypes === true) {
          return entries.sort((left, right) => {
            if (left.name.startsWith(".recovering-")) {
              return -1;
            }
            if (right.name.startsWith(".recovering-")) {
              return 1;
            }
            return left.name.localeCompare(right.name);
          });
        }
        return entries;
      },
    },
  });

  await assert.rejects(
    store.update((state) => state),
    { code: "STATE_LOCK_TIMEOUT" },
  );
  await assert.rejects(
    fileSystem.stat(join(lockPath, "claimed-owner")),
    { code: "ENOENT" },
  );
  assert.equal((await fileSystem.stat(recoveringDirectory)).isDirectory(), true);
});

test("stale recovery rejects an owner whose token does not match its directory", async (t) => {
  const directory = await temporaryDirectory(t);
  const ownerDirectory = join(directory, "pins.lock", "claimed-owner");
  await fileSystem.mkdir(ownerDirectory, { recursive: true });
  await fileSystem.writeFile(
    join(ownerDirectory, "owner.json"),
    JSON.stringify({ token: "different-owner", acquiredAt: 0, pid: 42 }),
    "utf8",
  );
  await fileSystem.utimes(ownerDirectory, 0, 0);
  const store = new PinStateStore({
    directory,
    clock: () => 1_000,
    sleep: async () => {},
    lockTimeoutMs: 20,
    lockRetryMs: 10,
    staleLockMs: 50,
  });

  await assert.rejects(
    store.update((state) => state),
    { code: "STATE_LOCK_TIMEOUT" },
  );
  assert.equal((await fileSystem.stat(ownerDirectory)).isDirectory(), true);
});

test("stale recovery does not choose between multiple owner directories", async (t) => {
  const directory = await temporaryDirectory(t);
  await writeLockDirectory(directory, {
    token: "first-owner",
    acquiredAt: 0,
    pid: 42,
  });
  await writeLockDirectory(directory, {
    token: "second-owner",
    acquiredAt: 0,
    pid: 43,
  });
  const store = new PinStateStore({
    directory,
    clock: () => 1_000,
    sleep: async () => {},
    lockTimeoutMs: 20,
    lockRetryMs: 10,
    staleLockMs: 50,
  });

  await assert.rejects(
    store.update((state) => state),
    { code: "STATE_LOCK_TIMEOUT" },
  );
  assert.deepEqual(
    (await fileSystem.readdir(join(directory, "pins.lock"))).sort(),
    ["first-owner", "second-owner"],
  );
});

test("stale recovery restores a lease renewed before isolation", async (t) => {
  const directory = await temporaryDirectory(t);
  const token = "renewed-owner";
  await writeLockDirectory(directory, {
    token,
    acquiredAt: 0,
    pid: 42,
  }, 0);
  const store = new PinStateStore({
    directory,
    clock: () => 100,
    sleep: async () => {},
    lockTimeoutMs: 20,
    lockRetryMs: 10,
    staleLockMs: 50,
    fileSystem: {
      ...fileSystem,
      async rename(source, destination) {
        if (destination.includes(".recovering-")) {
          await fileSystem.utimes(join(source, "lease"), 0.1, 0.1);
        }
        await fileSystem.rename(source, destination);
      },
    },
  });

  await assert.rejects(
    store.update((state) => state),
    { code: "STATE_LOCK_TIMEOUT" },
  );
  assert.equal(
    (await fileSystem.stat(join(directory, "pins.lock", token))).isDirectory(),
    true,
  );
});

test("a long active mutation keeps renewing its lock", async (t) => {
  const directory = await temporaryDirectory(t);
  let now = 1_000_000;
  let renewLease;
  const heartbeatFactory = async ({ leasePath, fileSystem: heartbeatFileSystem }) => {
    renewLease = async () => {
      const timestamp = now / 1_000;
      await heartbeatFileSystem.utimes(leasePath, timestamp, timestamp);
    };
    await renewLease();
    return {
      assertHealthy: async () => {
        await heartbeatFileSystem.stat(leasePath);
      },
      stop: async () => {},
    };
  };
  let releaseFirst;
  const firstMayFinish = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstEntered;
  const firstDidEnter = new Promise((resolve) => {
    firstEntered = resolve;
  });
  const firstStore = new PinStateStore({
    directory,
    clock: () => now,
    staleLockMs: 50,
    heartbeatFactory,
  });
  const firstUpdate = firstStore.update(async (state) => {
    firstEntered();
    await firstMayFinish;
    return appendWeakPin(state, "terminal-1");
  });
  await firstDidEnter;
  now += 100;
  await renewLease();

  let secondEntered = false;
  const secondStore = new PinStateStore({
    directory,
    clock: () => now,
    sleep: async () => {},
    lockTimeoutMs: 20,
    lockRetryMs: 10,
    staleLockMs: 50,
    heartbeatFactory: async () => {
      assert.fail("a contender must not start a heartbeat");
    },
  });
  const secondResult = await secondStore.update((state) => {
    secondEntered = true;
    return appendWeakPin(state, "terminal-2");
  }).then(
    () => null,
    (error) => error,
  );

  releaseFirst();
  await firstUpdate;
  assert.equal(secondResult?.code, "STATE_LOCK_TIMEOUT");
  assert.equal(secondEntered, false);
  assert.deepEqual(
    (await firstStore.load()).pins.map((pin) => pin.identity.terminalId),
    ["terminal-1"],
  );
});

test("the default heartbeat worker renews and stops before update resolves", async (t) => {
  const directory = await temporaryDirectory(t);
  const lockPath = join(directory, "pins.lock");
  const store = new PinStateStore({
    directory,
    staleLockMs: 100,
    heartbeatIntervalMs: 10,
  });
  let observedRenewal = false;

  await store.update(async (state) => {
    const [token] = await fileSystem.readdir(lockPath);
    const leasePath = join(lockPath, token, "lease");
    const initialMtimeMs = (await fileSystem.stat(leasePath)).mtimeMs;
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      if ((await fileSystem.stat(leasePath)).mtimeMs > initialMtimeMs) {
        observedRenewal = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return state;
  });

  assert.equal(observedRenewal, true);
  await assert.rejects(fileSystem.stat(lockPath), { code: "ENOENT" });
});

test("an expired lease is recovered even after PID reuse", async (t) => {
  const directory = await temporaryDirectory(t);
  await writeLockDirectory(directory, {
    token: "reused-pid-owner",
    acquiredAt: 0,
    pid: 42,
  });
  const store = new PinStateStore({
    directory,
    clock: () => 1_000,
    sleep: async () => {
      assert.fail("hard-expired lock recovery should not sleep");
    },
    staleLockMs: 50,
  });

  const state = await store.update((current) => appendWeakPin(current, "terminal-1"));

  assert.equal(state.pins.length, 1);
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("a failed atomic replace preserves the original state", async (t) => {
  const directory = await temporaryDirectory(t);
  const statePath = join(directory, "pins.json");
  const original = `${JSON.stringify({ version: 1, pins: [] }, null, 2)}\n`;
  await fileSystem.writeFile(statePath, original, "utf8");
  const store = new PinStateStore({
    directory,
    fileSystem: {
      ...fileSystem,
      async rename(source, destination) {
        if (destination === statePath) {
          const error = new Error("replace denied");
          error.code = "EACCES";
          throw error;
        }
        await fileSystem.rename(source, destination);
      },
    },
  });

  await assert.rejects(
    store.update((state) => appendWeakPin(state, "terminal-1")),
    { code: "STATE_IO" },
  );
  assert.equal(await fileSystem.readFile(statePath, "utf8"), original);
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("losing the owner token fences the pending state replace", async (t) => {
  const directory = await temporaryDirectory(t);
  const statePath = join(directory, "pins.json");
  const original = `${JSON.stringify({ version: 1, pins: [] }, null, 2)}\n`;
  await fileSystem.writeFile(statePath, original, "utf8");
  let isolatedPath;
  const store = new PinStateStore({
    directory,
    fileSystem: {
      ...fileSystem,
      async rename(source, destination) {
        if (destination === statePath && source.includes("pins.lock")) {
          const ownerDirectory = dirname(source);
          isolatedPath = join(dirname(ownerDirectory), ".recovering-race");
          await fileSystem.rename(ownerDirectory, isolatedPath);
        }
        await fileSystem.rename(source, destination);
      },
    },
  });

  await assert.rejects(
    store.update((state) => appendWeakPin(state, "terminal-1")),
    { code: "STATE_IO" },
  );
  assert.equal(await fileSystem.readFile(statePath, "utf8"), original);
  assert.equal((await fileSystem.stat(isolatedPath)).isDirectory(), true);
});

test("release removes an owner token isolated by stale recovery", async (t) => {
  const directory = await temporaryDirectory(t);
  const lockPath = join(directory, "pins.lock");
  let injectedRace = false;
  const store = new PinStateStore({
    directory,
    fileSystem: {
      ...fileSystem,
      async rm(path, options) {
        if (
          !injectedRace
          && dirname(path).startsWith(lockPath)
          && !basename(path).startsWith(".recovering-")
        ) {
          injectedRace = true;
          const isolatedPath = join(
            dirname(path),
            `.recovering-${basename(path)}.race`,
          );
          await fileSystem.rename(path, isolatedPath);
        }
        await fileSystem.rm(path, options);
      },
    },
  });

  await store.update((state) => appendWeakPin(state, "terminal-1"));

  assert.equal(injectedRace, true);
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

test("update never overwrites a malformed source file", async (t) => {
  const directory = await temporaryDirectory(t);
  const statePath = join(directory, "pins.json");
  await fileSystem.writeFile(statePath, "broken", "utf8");
  const store = new PinStateStore({ directory });

  await assert.rejects(
    store.update(() => createPinState()),
    { code: "STATE_MALFORMED" },
  );
  assert.equal(await fileSystem.readFile(statePath, "utf8"), "broken");
  assert.deepEqual(await fileSystem.readdir(directory), ["pins.json"]);
});

function appendWeakPin(state, terminalId) {
  return createPinState([
    ...state.pins,
    { identity: { type: "weak", terminalId } },
  ]);
}

async function writeLockDirectory(directory, owner, leaseTimeMs) {
  const lockPath = join(directory, "pins.lock");
  const ownerPath = join(lockPath, owner.token);
  await fileSystem.mkdir(ownerPath, { recursive: true });
  await fileSystem.writeFile(
    join(ownerPath, "owner.json"),
    JSON.stringify(owner),
    "utf8",
  );
  if (leaseTimeMs !== undefined) {
    const leasePath = join(ownerPath, "lease");
    await fileSystem.writeFile(leasePath, "", "utf8");
    const timestamp = leaseTimeMs / 1_000;
    await fileSystem.utimes(leasePath, timestamp, timestamp);
  }
}
