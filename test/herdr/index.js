import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import {
  HerdrClient,
  HerdrApiError,
  HerdrEarlyCloseError,
  HerdrInvalidJsonError,
  HerdrMismatchedIdError,
  HerdrRequestSerializationError,
  HerdrTimeoutError,
  HerdrTransportError,
  windowsPipePathForHerdrSocket,
} from "../../src/herdr/client.js";

const cleanups = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).reverse().map((cleanup) => cleanup()));
});

async function startSocketServer(handleConnection) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-pins-"));
  const socketPath = path.join(directory, "api.sock");
  const listenPath =
    process.platform === "win32" ? windowsPipePathForHerdrSocket(socketPath) : socketPath;
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    handleConnection(socket);
  });

  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    await rm(directory, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPath, resolve);
  });
  if (process.platform === "win32") {
    await writeFile(socketPath, "test-marker");
  }

  return socketPath;
}

function onRequest(socket, respond) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex !== -1) {
      respond(JSON.parse(buffer.slice(0, newlineIndex)));
    }
  });
}

async function waitFor(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test("client requires a positive bounded integer timeout", () => {
  for (const timeoutMs of [0, -1, 1.5, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    assert.throws(
      () => new HerdrClient("unused", { timeoutMs }),
      { name: "RangeError", message: "timeoutMs must be an integer from 1 to 2147483647" },
    );
  }
});

test("Windows HERDR_SOCKET_PATH prepends the marker path without normalizing it", () => {
  const markerPath = String.raw`C:\Users\bee\AppData\Local\herdr\api.sock`;

  assert.equal(
    windowsPipePathForHerdrSocket(markerPath),
    String.raw`\\.\pipe\C:\Users\bee\AppData\Local\herdr\api.sock`,
  );
});

test("request sends one newline-delimited request and buffers a fragmented response", async () => {
  let requestText = "";
  let resolveSocketClosed;
  const socketClosed = new Promise((resolve) => {
    resolveSocketClosed = resolve;
  });
  const socketPath = await startSocketServer((socket) => {
    socket.on("close", resolveSocketClosed);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      requestText += chunk;
      if (!requestText.endsWith("\n")) {
        return;
      }

      const request = JSON.parse(requestText);
      const response = `${JSON.stringify({ id: request.id, result: { type: "agent_list", agents: [] } })}\n`;
      socket.write(response.slice(0, 7));
      socket.write(response.slice(7, 19));
      socket.end(response.slice(19));
    });
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });
  const result = await client.request("agent.list", {});

  assert.deepEqual(result, { type: "agent_list", agents: [] });
  assert.equal(requestText.endsWith("\n"), true);
  assert.equal(requestText.indexOf("\n"), requestText.length - 1);
  assert.deepEqual(Object.keys(JSON.parse(requestText)).sort(), ["id", "method", "params"]);
  assert.equal(JSON.parse(requestText).method, "agent.list");
  assert.deepEqual(JSON.parse(requestText).params, {});
  await waitFor(socketClosed, 500, "server did not observe the completed client connection close");
});

test("request rejects malformed JSON with a typed error", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end("not-json\n");
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), HerdrInvalidJsonError);
});

test("request rejects a non-object JSON response with a typed error", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end("null\n");
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), HerdrInvalidJsonError);
});

test("request rejects a response with a different ID", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end(`${JSON.stringify({ id: "another-request", result: { type: "agent_list" } })}\n`);
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), (error) => {
    assert.ok(error instanceof HerdrMismatchedIdError);
    assert.equal(error.responseId, "another-request");
    assert.match(error.requestId, /^agent-pins:/);
    return true;
  });
});

test("request rejects an explicit Herdr error with its code and message", async () => {
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      socket.end(
        `${JSON.stringify({
          id: request.id,
          error: { code: "pane_not_found", message: "pane p1 not found" },
        })}\n`,
      );
    });
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("pane.report_metadata", {}), (error) => {
    assert.ok(error instanceof HerdrApiError);
    assert.equal(error.code, "pane_not_found");
    assert.equal(error.message, "pane p1 not found");
    return true;
  });
});

test("request preserves Herdr invalid_request errors with an empty ID", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end(
      `${JSON.stringify({
        id: "",
        error: {
          code: "invalid_request",
          message: "invalid request: unknown variant",
        },
      })}\n`,
    );
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("unknown.method", {}), (error) => {
    assert.ok(error instanceof HerdrApiError);
    assert.equal(error.responseId, "");
    assert.equal(error.code, "invalid_request");
    assert.equal(error.message, "invalid request: unknown variant");
    return true;
  });
});

test("request rejects a malformed Herdr error body as invalid JSON", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end(`${JSON.stringify({ id: "", error: { message: "missing code" } })}\n`);
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), HerdrInvalidJsonError);
});

test("request rejects a success envelope without a result as invalid JSON", async () => {
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      socket.end(`${JSON.stringify({ id: request.id })}\n`);
    });
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), HerdrInvalidJsonError);
});

test("request rejects when the server closes before a complete response", async () => {
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, () => socket.end('{"id"'));
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), (error) => {
    assert.ok(error instanceof HerdrEarlyCloseError);
    assert.equal(error.partialResponse, '{"id"');
    return true;
  });
});

test("request times out and closes the connection", async () => {
  let resolveSocketClosed;
  const socketClosed = new Promise((resolve) => {
    resolveSocketClosed = resolve;
  });
  const socketPath = await startSocketServer((socket) => {
    socket.on("close", resolveSocketClosed);
    socket.resume();
  });

  const client = new HerdrClient(socketPath, { timeoutMs: 20 });

  await assert.rejects(client.request("agent.list", {}), (error) => {
    assert.ok(error instanceof HerdrTimeoutError);
    assert.equal(error.timeoutMs, 20);
    return true;
  });
  await waitFor(socketClosed, 500, "server did not observe the timed-out client connection close");
});

test("request rejects socket failures as transport errors", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-pins-missing-"));
  const socketPath = path.join(directory, "api.sock");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), (error) => {
    assert.ok(error instanceof HerdrTransportError);
    assert.equal(
      error.socketPath,
      process.platform === "win32" ? windowsPipePathForHerdrSocket(socketPath) : socketPath,
    );
    assert.ok(error.cause instanceof Error);
    return true;
  });
});

test("request rejects unserializable params before opening a connection", async () => {
  let connectionCount = 0;
  const socketPath = await startSocketServer(() => {
    connectionCount += 1;
  });
  const params = {};
  params.self = params;
  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("pane.report_metadata", params), (error) => {
    assert.ok(error instanceof HerdrRequestSerializationError);
    assert.ok(error.cause instanceof TypeError);
    return true;
  });
  assert.equal(connectionCount, 0);
});

test("listAgents sends the exact agent.list request", async () => {
  let capturedRequest;
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      capturedRequest = request;
      socket.end(`${JSON.stringify({ id: request.id, result: { type: "agent_list", agents: [] } })}\n`);
    });
  });
  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  const result = await client.listAgents();

  assert.deepEqual(
    { method: capturedRequest.method, params: capturedRequest.params },
    { method: "agent.list", params: {} },
  );
  assert.deepEqual(result, { type: "agent_list", agents: [] });
});

test("reportPaneMetadata sends the exact pane.report_metadata request", async () => {
  let capturedRequest;
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      capturedRequest = request;
      socket.end(`${JSON.stringify({ id: request.id, result: { type: "pane_info", pane: {} } })}\n`);
    });
  });
  const client = new HerdrClient(socketPath, { timeoutMs: 500 });
  const params = {
    pane_id: "w1:p1",
    source: "plugin:dev.herdr.agent-pins",
    tokens: { pin_rank: "000000", pin_icon: "●", obsolete: null },
  };

  const result = await client.reportPaneMetadata(params);

  assert.deepEqual(capturedRequest.params, params);
  assert.equal(capturedRequest.method, "pane.report_metadata");
  assert.deepEqual(result, { type: "pane_info", pane: {} });
});

test("setAgentView sends the exact agent.view.set request", async () => {
  let capturedRequest;
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      capturedRequest = request;
      socket.end(
        `${JSON.stringify({
          id: request.id,
          result: { type: "agent_view", active: true, source: request.params.source },
        })}\n`,
      );
    });
  });
  const client = new HerdrClient(socketPath, { timeoutMs: 500 });
  const params = {
    source: "plugin:dev.herdr.agent-pins",
    sort: [
      { field: { token: "pin_rank" }, order: "asc" },
      { field: "workspace_order", order: "asc" },
      { field: "tab_order", order: "asc" },
      { field: "pane_order", order: "asc" },
    ],
  };

  const result = await client.setAgentView(params);

  assert.equal(capturedRequest.method, "agent.view.set");
  assert.deepEqual(capturedRequest.params, params);
  assert.deepEqual(result, {
    type: "agent_view",
    active: true,
    source: "plugin:dev.herdr.agent-pins",
  });
});

test("clearAgentView sends source-guarded and unconditional requests with unique IDs", async () => {
  const capturedRequests = [];
  const socketPath = await startSocketServer((socket) => {
    onRequest(socket, (request) => {
      capturedRequests.push(request);
      socket.end(
        `${JSON.stringify({ id: request.id, result: { type: "agent_view", active: false } })}\n`,
      );
    });
  });
  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await client.clearAgentView({ source: "plugin:dev.herdr.agent-pins" });
  await client.clearAgentView();

  assert.deepEqual(
    capturedRequests.map(({ method, params }) => ({ method, params })),
    [
      {
        method: "agent.view.clear",
        params: { source: "plugin:dev.herdr.agent-pins" },
      },
      { method: "agent.view.clear", params: {} },
    ],
  );
  assert.equal(new Set(capturedRequests.map(({ id }) => id)).size, 2);
});
