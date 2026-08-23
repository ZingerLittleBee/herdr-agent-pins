import { randomUUID } from "node:crypto";
import net from "node:net";

import {
  HerdrApiError,
  HerdrEarlyCloseError,
  HerdrInvalidJsonError,
  HerdrMismatchedIdError,
  HerdrRequestSerializationError,
  HerdrTimeoutError,
  HerdrTransportError,
} from "./errors.js";

export {
  HerdrApiError,
  HerdrEarlyCloseError,
  HerdrInvalidJsonError,
  HerdrMismatchedIdError,
  HerdrRequestSerializationError,
  HerdrTimeoutError,
  HerdrTransportError,
} from "./errors.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Translate Herdr's Windows socket marker path to its `GenericNamespaced` pipe name.
 *
 * Herdr's `ipc.rs` preserves the marker path string and prepends `\\.\pipe\`.
 *
 * @param {string} socketPath Herdr's filesystem marker path.
 * @returns {string} The Windows named pipe address accepted by `node:net`.
 */
export function windowsPipePathForHerdrSocket(socketPath) {
  return `\\\\.\\pipe\\${socketPath}`;
}

export class HerdrClient {
  #socketPath;
  #timeoutMs;

  /**
   * Create a client for a Unix-domain socket or Windows named pipe.
   *
   * @param {string} socketPath `HERDR_SOCKET_PATH` supplied by Herdr.
   * @param {{ timeoutMs?: number }} [options] Per-request timeout options.
   */
  constructor(socketPath, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
    }
    this.#socketPath =
      process.platform === "win32" ? windowsPipePathForHerdrSocket(socketPath) : socketPath;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Send one newline-delimited Herdr request over a fresh connection.
   *
   * @param {string} method Herdr API method name.
   * @param {object} params Herdr API method parameters.
   * @returns {Promise<unknown>} The unmodified Herdr response result.
   */
  async request(method, params) {
    const id = `agent-pins:${randomUUID()}`;
    let payload;
    try {
      payload = `${JSON.stringify({ id, method, params })}\n`;
    } catch (cause) {
      throw new HerdrRequestSerializationError(cause);
    }

    return await new Promise((resolve, reject) => {
      const socket = net.createConnection(this.#socketPath);
      let buffer = "";
      let settled = false;
      const timer = setTimeout(
        () => settle(reject, new HerdrTimeoutError(this.#timeoutMs)),
        this.#timeoutMs,
      );

      const settle = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        callback(value);
      };

      socket.setEncoding("utf8");
      socket.once("connect", () => {
        if (!settled && !socket.destroyed) {
          socket.write(payload);
        }
      });
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }

        const line = buffer.slice(0, newlineIndex);
        let response;
        try {
          response = JSON.parse(line);
        } catch (cause) {
          settle(reject, new HerdrInvalidJsonError(line, { cause }));
          return;
        }
        if (response === null || typeof response !== "object" || Array.isArray(response)) {
          settle(reject, new HerdrInvalidJsonError(line));
          return;
        }

        if (Object.hasOwn(response, "error")) {
          const error = response.error;
          if (
            error === null ||
            typeof error !== "object" ||
            Array.isArray(error) ||
            typeof error.code !== "string" ||
            typeof error.message !== "string"
          ) {
            settle(reject, new HerdrInvalidJsonError(line));
            return;
          }
          settle(reject, new HerdrApiError(error.code, error.message, response.id));
          return;
        }
        if (!Object.hasOwn(response, "result")) {
          settle(reject, new HerdrInvalidJsonError(line));
          return;
        }
        if (response.id !== id) {
          settle(reject, new HerdrMismatchedIdError(id, response.id));
          return;
        }
        settle(resolve, response.result);
      });
      socket.once("end", () => settle(reject, new HerdrEarlyCloseError(buffer)));
      socket.on("error", (cause) =>
        settle(reject, new HerdrTransportError(this.#socketPath, cause)),
      );
    });
  }

  /**
   * List the Agent Sessions currently detected by Herdr.
   *
   * @returns {Promise<unknown>} The unmodified Herdr response result.
   */
  async listAgents() {
    return await this.request("agent.list", {});
  }

  /**
   * Apply display-only metadata to a Herdr pane.
   *
   * @param {object} params Herdr 0.7.5 `PaneReportMetadataParams`.
   * @returns {Promise<unknown>} The unmodified Herdr response result.
   */
  async reportPaneMetadata(params) {
    return await this.request("pane.report_metadata", params);
  }

  /**
   * Install a transient declarative projection for Herdr's Agents view.
   *
   * @param {object} params Herdr 0.7.5 `AgentViewSetParams`.
   * @returns {Promise<unknown>} The unmodified Herdr response result.
   */
  async setAgentView(params) {
    return await this.request("agent.view.set", params);
  }

  /**
   * Clear Herdr's transient Agents view, optionally only when `source` owns it.
   *
   * @param {object} [params] Herdr 0.7.5 `AgentViewClearParams`.
   * @returns {Promise<unknown>} The unmodified Herdr response result.
   */
  async clearAgentView(params = {}) {
    return await this.request("agent.view.clear", params);
  }
}
