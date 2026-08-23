import { utimes } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";

if (parentPort === null) {
  throw new Error("The Pin lock heartbeat must run in a Worker");
}

const { leasePath, intervalMs } = workerData;

async function renewLease() {
  const now = new Date();
  await utimes(leasePath, now, now);
}

let timer;
let currentRenewal;
let stopped = false;
let terminal = false;

function reportFailure(error) {
  if (terminal) {
    return;
  }
  terminal = true;
  stopped = true;
  clearTimeout(timer);
  parentPort.postMessage({
    type: "error",
    message: error instanceof Error ? error.message : String(error),
  });
  parentPort.close();
}

function scheduleRenewal() {
  if (stopped) {
    return;
  }
  timer = setTimeout(async () => {
    timer = undefined;
    currentRenewal = renewLease();
    try {
      await currentRenewal;
    } catch (error) {
      reportFailure(error);
      return;
    } finally {
      currentRenewal = undefined;
    }
    if (!stopped) {
      scheduleRenewal();
    }
  }, intervalMs);
}

async function stop() {
  if (terminal) {
    return;
  }
  stopped = true;
  clearTimeout(timer);
  if (currentRenewal !== undefined) {
    try {
      await currentRenewal;
    } catch {
      return;
    }
  }
  if (terminal) {
    return;
  }
  terminal = true;
  parentPort.postMessage({ type: "stopped" });
  parentPort.close();
}

parentPort.on("message", (message) => {
  if (message?.type === "stop") {
    void stop();
  }
});

try {
  currentRenewal = renewLease();
  await currentRenewal;
  currentRenewal = undefined;
  if (!stopped) {
    parentPort.postMessage({ type: "ready" });
    scheduleRenewal();
  }
} catch (error) {
  currentRenewal = undefined;
  reportFailure(error);
}
