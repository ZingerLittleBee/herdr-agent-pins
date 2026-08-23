import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
  HerdrTimeoutError,
  HerdrTransportError,
} from "../../src/herdr/client.js";

const cleanups = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).reverse().map((cleanup) => cleanup()));
});

async function startSocketServer(handleConnection) {
  let directory;
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\herdr-agent-pins-${process.pid}-${randomUUID()}`
      : path.join((directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-pins-"))), "api.sock");
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    handleConnection(socket);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  });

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

test("client requires a positive bounded integer timeout", () => {
  for (const timeoutMs of [0, -1, 1.5, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    assert.throws(
      () => new HerdrClient("unused", { timeoutMs }),
      { name: "RangeError", message: "timeoutMs must be an integer from 1 to 2147483647" },
    );
  }
});

test("request sends one newline-delimited request and buffers a fragmented response", async () => {
  let requestText = "";
  const socketPath = await startSocketServer((socket) => {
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
});

test("request rejects malformed JSON with a typed error", async () => {
  const socketPath = await startSocketServer((socket) => {
    socket.end("not-json\n");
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
  await socketClosed;
});

test("request rejects socket failures as transport errors", async () => {
  let directory;
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\herdr-agent-pins-missing-${process.pid}-${randomUUID()}`
      : path.join((directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-pins-missing-"))), "api.sock");
  if (directory !== undefined) {
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
  }

  const client = new HerdrClient(socketPath, { timeoutMs: 500 });

  await assert.rejects(client.request("agent.list", {}), (error) => {
    assert.ok(error instanceof HerdrTransportError);
    assert.equal(error.socketPath, socketPath);
    assert.ok(error.cause instanceof Error);
    return true;
  });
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
