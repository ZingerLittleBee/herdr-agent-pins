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

let ready = false;
try {
  await renewLease();
  ready = true;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({
    type: "error",
    message: error instanceof Error ? error.message : String(error),
  });
  parentPort.close();
}

if (ready) {
  const timer = setInterval(async () => {
    try {
      await renewLease();
    } catch (error) {
      clearInterval(timer);
      parentPort.postMessage({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      parentPort.close();
    }
  }, intervalMs);
}
