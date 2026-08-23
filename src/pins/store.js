import { randomUUID } from "node:crypto";
import * as defaultFileSystem from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { createPinState } from "./domain.js";

/**
 * @typedef {
 *   "STATE_IO"
 *   | "STATE_MALFORMED"
 *   | "STATE_VERSION_UNSUPPORTED"
 *   | "STATE_INVALID"
 *   | "STATE_LOCK_IO"
 *   | "STATE_LOCK_TIMEOUT"
 * } PinStateErrorCode
 */

/**
 * A persistence or locking failure with a stable machine-readable code.
 */
export class PinStateError extends Error {
  /**
   * @param {PinStateErrorCode} code
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "PinStateError";
    this.code = code;
  }
}

/**
 * Durable versioned Pin state stored under the plugin state directory.
 */
export class PinStateStore {
  /**
   * @param {{
   *   directory: string,
   *   fileSystem?: typeof defaultFileSystem,
   *   clock?: () => number,
   *   sleep?: (milliseconds: number) => Promise<void>,
   *   lockTimeoutMs?: number,
   *   staleLockMs?: number,
   *   heartbeatIntervalMs?: number,
   *   heartbeatFactory?: (options: {
   *     leasePath: string,
   *     intervalMs: number,
   *     fileSystem: typeof defaultFileSystem,
   *   }) => Promise<{
   *     assertHealthy: () => Promise<void>,
   *     stop: () => Promise<void>,
   *   }>,
   *   lockRetryMs?: number,
   * }} options
   */
  constructor({
    directory,
    fileSystem = defaultFileSystem,
    clock = Date.now,
    sleep = defaultSleep,
    lockTimeoutMs = 1_000,
    staleLockMs = 30_000,
    heartbeatIntervalMs = staleLockMs / 3,
    heartbeatFactory = defaultHeartbeatFactory,
    lockRetryMs = 20,
  }) {
    requireFiniteNumber("lockTimeoutMs", lockTimeoutMs, { allowZero: true });
    requireFiniteNumber("staleLockMs", staleLockMs);
    requireFiniteNumber("heartbeatIntervalMs", heartbeatIntervalMs);
    requireFiniteNumber("lockRetryMs", lockRetryMs);
    if (heartbeatIntervalMs >= staleLockMs) {
      throw new TypeError("heartbeatIntervalMs must be less than staleLockMs");
    }

    this.directory = directory;
    this.statePath = join(directory, "pins.json");
    this.lockPath = join(directory, "pins.lock");
    this.fileSystem = fileSystem;
    this.clock = clock;
    this.sleep = sleep;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatFactory = heartbeatFactory;
    this.lockRetryMs = lockRetryMs;
  }

  /**
   * Load and validate the persisted Pin state. A missing file is empty state.
   *
   * @returns {Promise<import("./domain.js").PinState>}
   */
  async load() {
    let contents;
    try {
      contents = await this.fileSystem.readFile(this.statePath, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return createPinState();
      }
      throw new PinStateError("STATE_IO", "Failed to read Pin state", { cause: error });
    }

    try {
      const state = JSON.parse(contents);
      if (
        state !== null
        && typeof state === "object"
        && Number.isInteger(state.version)
        && state.version !== 1
      ) {
        throw new PinStateError(
          "STATE_VERSION_UNSUPPORTED",
          `Unsupported Pin state version: ${state.version}`,
        );
      }
      return validateState(state);
    } catch (error) {
      if (error instanceof PinStateError) {
        throw error;
      }
      throw new PinStateError(
        "STATE_MALFORMED",
        "Pin state is not valid JSON",
        { cause: error },
      );
    }
  }

  /**
   * Serialize a state mutation and atomically replace the persisted state.
   * The updater may be synchronous or asynchronous and must return valid state.
   *
   * @param {(state: import("./domain.js").PinState) =>
   *   import("./domain.js").PinState | Promise<import("./domain.js").PinState>} updater
   * @returns {Promise<import("./domain.js").PinState>}
   */
  async update(updater) {
    try {
      await this.fileSystem.mkdir(this.directory, { recursive: true });
    } catch (error) {
      throw new PinStateError(
        "STATE_IO",
        "Failed to create the Pin state directory",
        { cause: error },
      );
    }

    const lock = await this.#acquireLock();
    let committed = false;
    let failed = false;
    let failure;
    let result;
    try {
      const current = await this.load();
      const next = validateState(await updater(current));
      await lock.assertOwned();
      await this.#replace(next, lock.token);
      committed = true;
      result = next;
    } catch (error) {
      failed = true;
      failure = error;
    }

    try {
      await lock.release();
    } catch (error) {
      if (!committed) {
        if (failed) {
          throw failure;
        }
        throw error;
      }
      return result;
    }

    if (failed) {
      throw failure;
    }
    return result;
  }

  async #acquireLock() {
    let waitedMs = 0;

    while (true) {
      const token = randomUUID();
      try {
        await this.fileSystem.mkdir(this.lockPath);
        const ownerDirectory = join(this.lockPath, token);
        try {
          await this.fileSystem.mkdir(ownerDirectory);
          await this.fileSystem.writeFile(
            join(ownerDirectory, "owner.json"),
            JSON.stringify({ token, pid: process.pid, acquiredAt: this.clock() }),
            { encoding: "utf8", flag: "wx", mode: 0o600 },
          );
          await this.fileSystem.writeFile(
            join(ownerDirectory, "lease"),
            "",
            { encoding: "utf8", flag: "wx", mode: 0o600 },
          );
          const heartbeat = await this.heartbeatFactory({
            leasePath: join(ownerDirectory, "lease"),
            intervalMs: this.heartbeatIntervalMs,
            fileSystem: this.fileSystem,
          });
          return {
            token,
            assertOwned: () => heartbeat.assertHealthy(),
            release: () => this.#releaseLock(token, heartbeat),
          };
        } catch (error) {
          await this.#removeOwnedLock(token);
          throw new PinStateError(
            "STATE_LOCK_IO",
            "Failed to record Pin state lock ownership",
            { cause: error },
          );
        }

      } catch (error) {
        if (error instanceof PinStateError) {
          throw error;
        }
        if (!hasErrorCode(error, "EEXIST")) {
          throw new PinStateError(
            "STATE_LOCK_IO",
            "Failed to acquire the Pin state lock",
            { cause: error },
          );
        }
      }

      if (await this.#recoverStaleLock()) {
        continue;
      }

      if (waitedMs >= this.lockTimeoutMs) {
        throw new PinStateError(
          "STATE_LOCK_TIMEOUT",
          `Timed out waiting ${this.lockTimeoutMs}ms for the Pin state lock`,
        );
      }
      const delayMs = Math.min(this.lockRetryMs, this.lockTimeoutMs - waitedMs);
      await this.sleep(delayMs);
      waitedMs += delayMs;
    }
  }

  async #recoverStaleLock() {
    let entries;
    try {
      entries = await this.fileSystem.readdir(this.lockPath, { withFileTypes: true });
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return true;
      }
      throw new PinStateError(
        "STATE_LOCK_IO",
        "Failed to inspect the Pin state lock",
        { cause: error },
      );
    }

    const ownerEntries = entries.filter((entry) => (
      entry.isDirectory() && !entry.name.startsWith(".recovering-")
    ));
    if (ownerEntries.length === 0) {
      if (entries.length !== 0) {
        return false;
      }

      let lockCreatedAt;
      try {
        lockCreatedAt = (await this.fileSystem.stat(this.lockPath)).mtimeMs;
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) {
          return true;
        }
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Failed to inspect the Pin state lock age",
          { cause: error },
        );
      }
      if (this.clock() - lockCreatedAt < this.staleLockMs) {
        return false;
      }
      try {
        await this.fileSystem.rmdir(this.lockPath);
        return true;
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) {
          return true;
        }
        if (hasErrorCode(error, "ENOTEMPTY") || hasErrorCode(error, "EEXIST")) {
          return false;
        }
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Failed to recover the empty stale Pin state lock",
          { cause: error },
        );
      }
    }
    if (ownerEntries.length !== 1) {
      return false;
    }

    const token = ownerEntries[0].name;
    let owner;
    try {
      owner = JSON.parse(
        await this.fileSystem.readFile(
          join(this.lockPath, token, "owner.json"),
          "utf8",
        ),
      );
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
        return false;
      }
      throw new PinStateError(
        "STATE_LOCK_IO",
        "Failed to inspect the Pin state lock owner",
        { cause: error },
      );
    }
    if (
      !isRecord(owner)
      || owner.token !== token
      || !Number.isFinite(owner.acquiredAt)
    ) {
      return false;
    }

    let acquiredAt = owner.acquiredAt;
    try {
      acquiredAt = (
        await this.fileSystem.stat(join(this.lockPath, token, "lease"))
      ).mtimeMs;
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Failed to inspect the Pin state lock lease",
          { cause: error },
        );
      }
    }

    if (this.clock() - acquiredAt < this.staleLockMs) {
      return false;
    }

    const recoveredPath = join(
      this.lockPath,
      `.recovering-${token}.${process.pid}.${randomUUID()}`,
    );

    try {
      await this.fileSystem.rename(join(this.lockPath, token), recoveredPath);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return true;
      }
      throw new PinStateError(
        "STATE_LOCK_IO",
        "Failed to recover the stale Pin state lock",
        { cause: error },
      );
    }

    let isolatedAcquiredAt = acquiredAt;
    try {
      isolatedAcquiredAt = (
        await this.fileSystem.stat(join(recoveredPath, "lease"))
      ).mtimeMs;
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Failed to verify the isolated Pin state lock lease",
          { cause: error },
        );
      }
    }

    if (this.clock() - isolatedAcquiredAt < this.staleLockMs) {
      try {
        await this.fileSystem.rename(recoveredPath, join(this.lockPath, token));
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) {
          return true;
        }
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Failed to restore a renewed Pin state lock",
          { cause: error },
        );
      }
      return false;
    }

    try {
      await this.fileSystem.rm(recoveredPath, { recursive: true, force: true });
      await removeEmptyDirectory(this.fileSystem, this.lockPath);
    } catch (error) {
      throw new PinStateError(
        "STATE_LOCK_IO",
        "Failed to remove the stale Pin state lock",
        { cause: error },
      );
    }
    return true;
  }

  /**
   * @param {string} token
   * @param {{ stop: () => Promise<void> }} heartbeat
   */
  async #releaseLock(token, heartbeat) {
    let releaseError;
    try {
      await heartbeat.stop();
    } catch (error) {
      releaseError = error;
    }
    try {
      await this.#removeOwnedLock(token);
    } catch (error) {
      releaseError ??= new PinStateError(
        "STATE_LOCK_IO",
        "Failed to release the Pin state lock",
        { cause: error },
      );
    }
    if (releaseError !== undefined) {
      throw releaseError;
    }
  }

  /** @param {string} token */
  async #removeOwnedLock(token) {
    const tokenPath = join(this.lockPath, token);
    await this.fileSystem.rm(tokenPath, { recursive: true, force: true });

    let entries;
    try {
      entries = await this.fileSystem.readdir(this.lockPath, { withFileTypes: true });
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return;
      }
      throw error;
    }
    const recoveringPrefix = `.recovering-${token}.`;
    await Promise.all(entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(recoveringPrefix))
      .map((entry) => this.fileSystem.rm(
        join(this.lockPath, entry.name),
        { recursive: true, force: true },
      )));

    await this.fileSystem.rm(tokenPath, { recursive: true, force: true });
    await removeEmptyDirectory(this.fileSystem, this.lockPath);
  }

  /**
   * @param {import("./domain.js").PinState} state
   * @param {string} token
   */
  async #replace(state, token) {
    const temporaryPath = join(
      this.directory,
      `.pins.json.${process.pid}.${randomUUID()}.tmp`,
    );
    const preparedPath = join(
      this.lockPath,
      token,
      `.pins.json.${randomUUID()}.tmp`,
    );

    try {
      await this.fileSystem.writeFile(
        temporaryPath,
        `${JSON.stringify(state, null, 2)}\n`,
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      );
      await this.fileSystem.rename(temporaryPath, preparedPath);
      await this.fileSystem.rename(preparedPath, this.statePath);
    } catch (error) {
      try {
        await this.fileSystem.rm(temporaryPath, { force: true });
        await this.fileSystem.rm(preparedPath, { force: true });
      } catch {
        // Preserve the atomic replace failure as the actionable error.
      }
      throw new PinStateError(
        "STATE_IO",
        "Failed to atomically replace Pin state",
        { cause: error },
      );
    }
  }
}

/**
 * @param {{
 *   leasePath: string,
 *   intervalMs: number,
 *   fileSystem: typeof defaultFileSystem,
 * }} options
 */
async function defaultHeartbeatFactory({ leasePath, intervalMs, fileSystem }) {
  const worker = new Worker(new URL("./lock-heartbeat.js", import.meta.url), {
    workerData: { leasePath, intervalMs },
  });
  let exited = false;
  let stopping = false;
  let failure = null;
  let ready = false;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const fail = (message, cause) => {
    const error = new PinStateError("STATE_LOCK_IO", message, { cause });
    failure ??= error;
    if (!ready) {
      rejectReady(error);
    }
  };

  worker.on("message", (message) => {
    if (isRecord(message) && message.type === "ready") {
      ready = true;
      resolveReady();
    } else if (isRecord(message) && message.type === "error") {
      fail("Pin state lock heartbeat failed", new Error(String(message.message)));
    }
  });
  worker.on("error", (error) => {
    fail("Pin state lock heartbeat failed", error);
  });
  worker.on("exit", (code) => {
    exited = true;
    if (!stopping) {
      const message = ready
        ? `Pin state lock heartbeat exited unexpectedly with code ${code}`
        : `Pin state lock heartbeat exited before startup with code ${code}`;
      fail(message);
    }
  });

  try {
    await readyPromise;
  } catch (error) {
    stopping = true;
    if (!exited) {
      await worker.terminate();
    }
    throw error;
  }

  return {
    assertHealthy: async () => {
      if (failure !== null) {
        throw failure;
      }
      try {
        await fileSystem.stat(leasePath);
      } catch (error) {
        throw new PinStateError(
          "STATE_LOCK_IO",
          "Pin state lock ownership was lost",
          { cause: error },
        );
      }
      if (failure !== null) {
        throw failure;
      }
    },
    stop: async () => {
      stopping = true;
      if (!exited) {
        const exitPromise = new Promise((resolve) => {
          worker.once("exit", resolve);
        });
        worker.postMessage({ type: "stop" });
        await exitPromise;
      }
      if (failure !== null) {
        throw failure;
      }
    },
  };
}

/**
 * @param {unknown} state
 * @returns {import("./domain.js").PinState}
 */
function validateState(state) {
  if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.pins)) {
    throw invalidStateError();
  }

  const identities = new Set();
  for (const [rank, pin] of state.pins.entries()) {
    if (!isRecord(pin) || pin.rank !== rank || !isRecord(pin.identity)) {
      throw invalidStateError();
    }

    const identity = pin.identity;
    let key;
    if (identity.type === "weak" && isNonEmptyString(identity.terminalId)) {
      key = `weak:${identity.terminalId}`;
    } else if (
      identity.type === "strong"
      && isNonEmptyString(identity.source)
      && isNonEmptyString(identity.agent)
      && isNonEmptyString(identity.kind)
      && isNonEmptyString(identity.value)
    ) {
      key = `strong:${JSON.stringify([
        identity.source,
        identity.agent,
        identity.kind,
        identity.value,
      ])}`;
    } else {
      throw invalidStateError();
    }

    if (identities.has(key)) {
      throw invalidStateError();
    }
    identities.add(key);
  }

  return /** @type {import("./domain.js").PinState} */ (state);
}

function invalidStateError() {
  return new PinStateError("STATE_INVALID", "Pin state has an invalid record");
}

/** @param {unknown} value */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/** @param {unknown} error @param {string} code */
function hasErrorCode(error, code) {
  return error !== null
    && typeof error === "object"
    && "code" in error
    && error.code === code;
}

/** @param {number} milliseconds */
function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Remove an empty lock directory without disturbing a replacement owner.
 *
 * @param {typeof defaultFileSystem} fileSystem
 * @param {string} directory
 */
async function removeEmptyDirectory(fileSystem, directory) {
  try {
    await fileSystem.rmdir(directory);
  } catch (error) {
    if (
      hasErrorCode(error, "ENOENT")
      || hasErrorCode(error, "ENOTEMPTY")
      || hasErrorCode(error, "EEXIST")
    ) {
      return;
    }
    throw error;
  }
}

/**
 * @param {string} name
 * @param {number} value
 * @param {{ allowZero?: boolean }} [options]
 */
function requireFiniteNumber(name, value, { allowZero = false } = {}) {
  const isInRange = allowZero ? value >= 0 : value > 0;
  if (!Number.isFinite(value) || !isInRange) {
    const range = allowZero ? "non-negative" : "positive";
    throw new TypeError(`${name} must be a ${range} finite number`);
  }
}
