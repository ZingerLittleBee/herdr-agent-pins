import assert from "node:assert/strict";
import { once } from "node:events";
import * as fileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

async function temporaryDirectory(t) {
  const directory = await fileSystem.mkdtemp(join(tmpdir(), "herdr-agent-pins-"));
  t.after(() => fileSystem.rm(directory, { recursive: true, force: true }));
  return directory;
}

function startHeartbeat(leasePath, intervalMs = 10) {
  return new Worker(
    new URL("../../src/pins/lock-heartbeat.js", import.meta.url),
    { workerData: { leasePath, intervalMs } },
  );
}

function waitForMessage(worker, type) {
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message?.type === type) {
        cleanup();
        resolve(message);
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Heartbeat exited with code ${code} before ${type}`));
    };
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
}

async function withTimeout(promise, milliseconds, message) {
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForRenewal(leasePath, previousMtimeMs) {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if ((await fileSystem.stat(leasePath)).mtimeMs > previousMtimeMs) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("heartbeat did not renew the lease");
}

test("heartbeat reports ready, renews serially, and joins after stop", async (t) => {
  const directory = await temporaryDirectory(t);
  const leasePath = join(directory, "lease");
  await fileSystem.writeFile(leasePath, "", "utf8");
  const initialMtimeMs = (await fileSystem.stat(leasePath)).mtimeMs;
  const worker = startHeartbeat(leasePath);
  let joined = false;
  t.after(async () => {
    if (!joined) {
      await worker.terminate();
    }
  });

  assert.deepEqual(
    await withTimeout(waitForMessage(worker, "ready"), 500, "heartbeat was not ready"),
    { type: "ready" },
  );
  await waitForRenewal(leasePath, initialMtimeMs);

  const stopped = waitForMessage(worker, "stopped");
  const exited = once(worker, "exit");
  worker.postMessage({ type: "stop" });

  assert.deepEqual(
    await withTimeout(stopped, 500, "heartbeat did not stop"),
    { type: "stopped" },
  );
  assert.deepEqual(
    await withTimeout(exited, 500, "heartbeat did not join"),
    [0],
  );
  joined = true;
});

test("heartbeat reports a missing lease and exits", async (t) => {
  const directory = await temporaryDirectory(t);
  const leasePath = join(directory, "lease");
  await fileSystem.writeFile(leasePath, "", "utf8");
  const worker = startHeartbeat(leasePath);
  let joined = false;
  t.after(async () => {
    if (!joined) {
      await worker.terminate();
    }
  });

  await withTimeout(waitForMessage(worker, "ready"), 500, "heartbeat was not ready");
  const failed = waitForMessage(worker, "error");
  const exited = once(worker, "exit");
  await fileSystem.rm(leasePath);

  const message = await withTimeout(failed, 500, "heartbeat did not report the missing lease");
  assert.equal(message.type, "error");
  assert.match(message.message, /no such file|ENOENT/i);
  assert.deepEqual(
    await withTimeout(exited, 500, "failed heartbeat did not join"),
    [0],
  );
  joined = true;
});
