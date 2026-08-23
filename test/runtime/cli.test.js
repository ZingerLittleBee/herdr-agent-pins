import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { windowsPipePathForHerdrSocket } from "../../src/herdr/client.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(repositoryRoot, "src", "cli.js");
const owner = "plugin:dev.herdr.agent-pins";

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-pins-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function startFakeHerdr(t, handleRequest) {
  const directory = await temporaryDirectory(t);
  const socketPath = path.join(directory, "api.sock");
  const listenPath = process.platform === "win32"
    ? windowsPipePathForHerdrSocket(socketPath)
    : socketPath;
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", async (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const request = JSON.parse(buffer.slice(0, newlineIndex));
      requests.push(request);
      try {
        const result = await handleRequest(request, requests.length - 1, socket);
        if (result !== undefined && !socket.destroyed) {
          socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
        }
      } catch (error) {
        socket.destroy(error);
      }
    });
  });

  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPath, resolve);
  });

  return { requests, socketPath };
}

async function runCli(args, environment) {
  const childEnvironment = { ...process.env };
  for (const name of [
    "HERDR_PANE_ID",
    "HERDR_PLUGIN_ACTION_ID",
    "HERDR_PLUGIN_CONTEXT_JSON",
    "HERDR_PLUGIN_EVENT",
    "HERDR_PLUGIN_EVENT_JSON",
    "HERDR_PLUGIN_STATE_DIR",
    "HERDR_SOCKET_PATH",
  ]) {
    delete childEnvironment[name];
  }
  Object.assign(childEnvironment, environment);

  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repositoryRoot,
      env: childEnvironment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stderr, stdout }));
  });
}

function agent(overrides = {}) {
  return {
    terminal_id: "terminal-1",
    agent: "codex",
    agent_session: {
      source: "herdr:codex",
      agent: "codex",
      kind: "id",
      value: "session-1",
    },
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    pane_id: "pane-1",
    focused: true,
    agent_status: "idle",
    revision: 1,
    ...overrides,
  };
}

function successfulResultFor(request, agents) {
  switch (request.method) {
    case "agent.list":
      return { type: "agent_list", agents };
    case "pane.report_metadata":
      return { type: "pane_info", pane: agents[0] };
    case "agent.view.set":
      return { type: "agent_view", active: true, source: owner };
    case "agent.view.clear":
      return { type: "agent_view", active: false };
    default:
      throw new Error(`Unexpected request method: ${request.method}`);
  }
}

test("--help documents every supported command without requiring Herdr", async () => {
  const result = await runCli(["--help"], {});

  assert.deepEqual(result, {
    code: 0,
    signal: null,
    stderr: "",
    stdout: [
      "Usage: node src/cli.js <command>",
      "",
      "Commands:",
      "  toggle-pin     Toggle the target Agent Session Pin",
      "  move-pin-up    Move the target Pin up",
      "  move-pin-down  Move the target Pin down",
      "  clear-pins     Remove every Pin",
      "  sync           Rebuild the Herdr projection from saved Pins",
      "  --help         Show this help",
      "",
    ].join("\n"),
  });
});

test("toggle-pin persists a strong Pin and projects it through Herdr", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const liveAgents = [agent()];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["toggle-pin"], {
    HERDR_PANE_ID: "fallback-pane-must-not-win",
    HERDR_PLUGIN_ACTION_ID: "toggle-pin",
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "pane-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.deepEqual(result, {
    code: 0,
    signal: null,
    stderr: "Pinned Agent Session.\n",
    stdout: "",
  });
  assert.deepEqual(JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")), {
    version: 1,
    pins: [{
      rank: 0,
      identity: {
        type: "strong",
        source: "herdr:codex",
        agent: "codex",
        kind: "id",
        value: "session-1",
      },
    }],
  });
  assert.deepEqual(herdr.requests.map(({ method, params }) => ({ method, params })), [
    { method: "agent.list", params: {} },
    { method: "agent.list", params: {} },
    {
      method: "pane.report_metadata",
      params: {
        pane_id: "pane-1",
        source: owner,
        tokens: { pin_rank: "000000", pin_icon: "●" },
      },
    },
    {
      method: "agent.view.set",
      params: {
        source: owner,
        sort: [
          { field: { token: "pin_rank" }, order: "asc" },
          { field: "workspace_order", order: "asc" },
          { field: "tab_order", order: "asc" },
          { field: "pane_order", order: "asc" },
        ],
      },
    },
  ]);
});

test("toggle-pin removes a bound Pin, clears stale tokens, and releases the view", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  await writeFile(path.join(stateDirectory, "pins.json"), `${JSON.stringify({
    version: 1,
    pins: [{
      rank: 0,
      identity: {
        type: "strong",
        source: "herdr:codex",
        agent: "codex",
        kind: "id",
        value: "session-1",
      },
    }],
  })}\n`, "utf8");
  const liveAgents = [agent()];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["toggle-pin"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "pane-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "Unpinned Agent Session.\n");
  assert.deepEqual(JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")).pins, []);
  assert.deepEqual(herdr.requests.slice(-2).map(({ method, params }) => ({ method, params })), [
    {
      method: "pane.report_metadata",
      params: {
        pane_id: "pane-1",
        source: owner,
        tokens: { pin_rank: null, pin_icon: null },
      },
    },
    { method: "agent.view.clear", params: { source: owner } },
  ]);
});

test("move-pin-up uses HERDR_PANE_ID and persists the reordered Pins once", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  await writeFile(path.join(stateDirectory, "pins.json"), `${JSON.stringify({
    version: 1,
    pins: [
      {
        rank: 0,
        identity: {
          type: "strong",
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: "session-1",
        },
      },
      {
        rank: 1,
        identity: { type: "weak", terminalId: "terminal-2" },
      },
    ],
  }, null, 2)}\n`, "utf8");
  const liveAgents = [
    agent(),
    agent({
      terminal_id: "terminal-2",
      agent_session: null,
      pane_id: "pane-2",
      focused: false,
      revision: 2,
    }),
  ];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["move-pin-up"], {
    HERDR_PANE_ID: "pane-2",
    HERDR_PLUGIN_ACTION_ID: "move-pin-up",
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: "workspace-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "Moved Pin up.\n");
  assert.deepEqual(
    JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")).pins,
    [
      { rank: 0, identity: { type: "weak", terminalId: "terminal-2" } },
      {
        rank: 1,
        identity: {
          type: "strong",
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: "session-1",
        },
      },
    ],
  );
  assert.deepEqual(
    herdr.requests
      .filter((request) => request.method === "pane.report_metadata")
      .map((request) => request.params.tokens),
    [
      { pin_rank: "000001", pin_icon: "●" },
      { pin_rank: "000000", pin_icon: "●" },
    ],
  );
});

test("move-pin-down dispatches the downward mutation through the real CLI", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  await writeFile(path.join(stateDirectory, "pins.json"), `${JSON.stringify({
    version: 1,
    pins: [
      { rank: 0, identity: { type: "weak", terminalId: "terminal-1" } },
      { rank: 1, identity: { type: "weak", terminalId: "terminal-2" } },
    ],
  })}\n`, "utf8");
  const liveAgents = [
    agent(),
    agent({ terminal_id: "terminal-2", pane_id: "pane-2", revision: 2 }),
  ];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["move-pin-down"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "pane-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "Moved Pin down.\n");
  assert.deepEqual(
    JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")).pins,
    [
      { rank: 0, identity: { type: "weak", terminalId: "terminal-2" } },
      { rank: 1, identity: { type: "weak", terminalId: "terminal-1" } },
    ],
  );
});

test("clear-pins clears every live token and source-clears the Agent view", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  await writeFile(path.join(stateDirectory, "pins.json"), `${JSON.stringify({
    version: 1,
    pins: [{
      rank: 0,
      identity: { type: "weak", terminalId: "missing-terminal" },
    }],
  })}\n`, "utf8");
  const liveAgents = [
    agent(),
    agent({ terminal_id: "terminal-2", pane_id: "pane-2", revision: 2 }),
  ];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["clear-pins"], {
    HERDR_PLUGIN_ACTION_ID: "clear-pins",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "Cleared Pins.\n");
  assert.deepEqual(JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")), {
    version: 1,
    pins: [],
  });
  assert.deepEqual(herdr.requests.map(({ method, params }) => ({ method, params })), [
    { method: "agent.list", params: {} },
    {
      method: "pane.report_metadata",
      params: {
        pane_id: "pane-1",
        source: owner,
        tokens: { pin_rank: null, pin_icon: null },
      },
    },
    {
      method: "pane.report_metadata",
      params: {
        pane_id: "pane-2",
        source: owner,
        tokens: { pin_rank: null, pin_icon: null },
      },
    },
    { method: "agent.view.clear", params: { source: owner } },
  ]);
});

test("startup sync silently rebinds strong Pins and leaves weak and missing Pins durable", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const persistedState = {
    version: 1,
    pins: [
      {
        rank: 0,
        identity: {
          type: "strong",
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: "session-1",
        },
      },
      { rank: 1, identity: { type: "weak", terminalId: "old-terminal" } },
      {
        rank: 2,
        identity: {
          type: "strong",
          source: "herdr:claude",
          agent: "claude",
          kind: "path",
          value: "/missing/session.jsonl",
        },
      },
    ],
  };
  const stateText = `${JSON.stringify(persistedState, null, 2)}\n`;
  await writeFile(path.join(stateDirectory, "pins.json"), stateText, "utf8");
  const liveAgents = [
    agent({ terminal_id: "replacement-terminal", pane_id: "replacement-pane" }),
    agent({
      terminal_id: "new-terminal",
      pane_id: "new-pane",
      agent_session: null,
      focused: false,
      revision: 2,
    }),
  ];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["sync"], {
    HERDR_PLUGIN_EVENT: "startup",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.deepEqual(result, { code: 0, signal: null, stderr: "", stdout: "" });
  assert.equal(await readFile(path.join(stateDirectory, "pins.json"), "utf8"), stateText);
  assert.deepEqual(
    herdr.requests
      .filter((request) => request.method === "pane.report_metadata")
      .map((request) => request.params),
    [
      {
        pane_id: "replacement-pane",
        source: owner,
        tokens: { pin_rank: "000000", pin_icon: "●" },
      },
      {
        pane_id: "new-pane",
        source: owner,
        tokens: { pin_rank: null, pin_icon: null },
      },
    ],
  );
});

test("malformed plugin context is rejected before fallback or persistence", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const herdr = await startFakeHerdr(t, () => {
    throw new Error("Herdr must not be called for malformed context");
  });

  const result = await runCli(["toggle-pin"], {
    HERDR_PANE_ID: "pane-1",
    HERDR_PLUGIN_CONTEXT_JSON: "{invalid",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error: HERDR_PLUGIN_CONTEXT_JSON is not valid JSON\n");
  assert.deepEqual(herdr.requests, []);
  await assert.rejects(readFile(path.join(stateDirectory, "pins.json")), { code: "ENOENT" });
});

test("an explicitly empty plugin context is malformed and cannot fall back", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const herdr = await startFakeHerdr(t, () => {
    throw new Error("Herdr must not be called for empty context");
  });

  const result = await runCli(["toggle-pin"], {
    HERDR_PANE_ID: "pane-1",
    HERDR_PLUGIN_CONTEXT_JSON: "",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error: HERDR_PLUGIN_CONTEXT_JSON is not valid JSON\n");
  assert.deepEqual(herdr.requests, []);
  await assert.rejects(readFile(path.join(stateDirectory, "pins.json")), { code: "ENOENT" });
});

test("missing action target is rejected before Herdr or persistence", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const herdr = await startFakeHerdr(t, () => {
    throw new Error("Herdr must not be called without a target");
  });

  const result = await runCli(["move-pin-down"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: "workspace-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error: No target pane was provided\n");
  assert.deepEqual(herdr.requests, []);
  await assert.rejects(readFile(path.join(stateDirectory, "pins.json")), { code: "ENOENT" });
});

test("a pane without a detected Agent Session is rejected before persistence", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const liveAgents = [agent({ pane_id: "another-pane" })];
  const herdr = await startFakeHerdr(t, (request) => successfulResultFor(request, liveAgents));

  const result = await runCli(["toggle-pin"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "plain-pane" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error: Pane plain-pane does not contain an Agent Session\n");
  assert.deepEqual(herdr.requests.map((request) => request.method), ["agent.list"]);
  await assert.rejects(readFile(path.join(stateDirectory, "pins.json")), { code: "ENOENT" });
});

test("corrupt state fails closed before sync contacts Herdr", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const statePath = path.join(stateDirectory, "pins.json");
  await writeFile(statePath, "{corrupt", "utf8");
  const herdr = await startFakeHerdr(t, () => {
    throw new Error("Herdr must not be called for corrupt state");
  });

  const result = await runCli(["sync"], {
    HERDR_PLUGIN_ACTION_ID: "sync",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error [STATE_MALFORMED]: Pin state is not valid JSON\n");
  assert.equal(await readFile(statePath, "utf8"), "{corrupt");
  assert.deepEqual(herdr.requests, []);
});

test("a Herdr projection error preserves the completed Pin mutation", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const liveAgents = [agent()];
  const herdr = await startFakeHerdr(t, (request, _index, socket) => {
    if (request.method === "pane.report_metadata") {
      socket.end(`${JSON.stringify({
        id: request.id,
        error: { code: "metadata_rejected", message: "metadata rejected" },
      })}\n`);
      return undefined;
    }
    return successfulResultFor(request, liveAgents);
  });

  const result = await runCli(["toggle-pin"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "pane-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error [metadata_rejected]: metadata rejected\n");
  assert.equal(
    JSON.parse(await readFile(path.join(stateDirectory, "pins.json"), "utf8")).pins.length,
    1,
  );
  assert.deepEqual(
    herdr.requests.map((request) => request.method),
    ["agent.list", "agent.list", "pane.report_metadata"],
  );
});

test("sync exits non-zero when the real socket request times out", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const herdr = await startFakeHerdr(t, () => undefined);

  const result = await runCli(["sync"], {
    HERDR_PLUGIN_EVENT: "pane.moved",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });

  assert.equal(result.code, 1);
  assert.equal(result.stderr, "Error: Herdr request timed out after 5000 ms\n");
  assert.deepEqual(herdr.requests.map((request) => request.method), ["agent.list"]);
});

test("an older concurrent sync cannot leave a completed mutation hidden", async (t) => {
  const stateDirectory = await temporaryDirectory(t);
  const liveAgents = [agent()];
  let releaseOlderList;
  const olderListMayRespond = new Promise((resolve) => {
    releaseOlderList = resolve;
  });
  let markOlderListReceived;
  const olderListReceived = new Promise((resolve) => {
    markOlderListReceived = resolve;
  });
  const herdr = await startFakeHerdr(t, async (request, index) => {
    if (index === 0) {
      markOlderListReceived();
      await olderListMayRespond;
    }
    return successfulResultFor(request, liveAgents);
  });

  const olderSync = runCli(["sync"], {
    HERDR_PLUGIN_EVENT: "pane.moved",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });
  await olderListReceived;

  const mutation = await runCli(["toggle-pin"], {
    HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "pane-1" }),
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    HERDR_SOCKET_PATH: herdr.socketPath,
  });
  releaseOlderList();
  const olderResult = await olderSync;

  assert.equal(mutation.code, 0);
  assert.equal(olderResult.code, 0);
  assert.deepEqual(herdr.requests.slice(-2).map(({ method, params }) => ({ method, params })), [
    {
      method: "pane.report_metadata",
      params: {
        pane_id: "pane-1",
        source: owner,
        tokens: { pin_rank: "000000", pin_icon: "●" },
      },
    },
    {
      method: "agent.view.set",
      params: {
        source: owner,
        sort: [
          { field: { token: "pin_rank" }, order: "asc" },
          { field: "workspace_order", order: "asc" },
          { field: "tab_order", order: "asc" },
          { field: "pane_order", order: "asc" },
        ],
      },
    },
  ]);
});
