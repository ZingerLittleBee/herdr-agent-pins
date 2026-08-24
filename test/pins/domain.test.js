import assert from "node:assert/strict";
import test from "node:test";

import {
  bindPins,
  clearPins,
  createPinState,
  movePin,
  normalizePinRanks,
  togglePin,
} from "../../src/pins/domain.js";

const strongSession = {
  paneId: "pane-1",
  terminalId: "terminal-1",
  agentSession: {
    source: "codex",
    agent: "agent-1",
    kind: "codex",
    value: "session-1",
  },
};

test("toggle adds a strong Pin for a complete native identity", () => {
  const state = togglePin(createPinState(), strongSession);

  assert.deepEqual(state, {
    version: 1,
    pins: [
      {
        rank: 0,
        identity: {
          type: "strong",
          source: "codex",
          agent: "agent-1",
          kind: "codex",
          value: "session-1",
        },
      },
    ],
  });
});

test("toggle places a newly pinned Agent Session before existing Pins", () => {
  const firstPinned = togglePin(createPinState(), strongSession);

  const state = togglePin(firstPinned, {
    terminalId: "terminal-2",
  });

  assert.deepEqual(state.pins.map((pin) => [pin.rank, pin.identity]), [
    [0, { type: "weak", terminalId: "terminal-2" }],
    [1, {
      type: "strong",
      source: "codex",
      agent: "agent-1",
      kind: "codex",
      value: "session-1",
    }],
  ]);
});

test("toggle uses the terminal identity when native identity is incomplete", () => {
  const state = togglePin(createPinState(), {
    paneId: "pane-1",
    terminalId: "terminal-1",
    agentSession: {
      source: "codex",
      agent: "agent-1",
      kind: "codex",
    },
  });

  assert.deepEqual(state.pins, [
    {
      rank: 0,
      identity: { type: "weak", terminalId: "terminal-1" },
    },
  ]);
});

test("a strong Pin rebinds after restart, pane, and terminal replacement", () => {
  const state = JSON.parse(JSON.stringify(togglePin(createPinState(), strongSession)));
  const replacement = {
    ...strongSession,
    paneId: "pane-2",
    terminalId: "terminal-2",
  };

  const bindings = bindPins(state, [replacement]);

  assert.equal(bindings[0].session, replacement);
});

test("an exact strong identity wins over a weak terminal identity", () => {
  const state = createPinState([
    { identity: { type: "weak", terminalId: "terminal-1" } },
    {
      identity: {
        type: "strong",
        source: "codex",
        agent: "agent-1",
        kind: "codex",
        value: "session-1",
      },
    },
  ]);

  const bindings = bindPins(state, [strongSession]);

  assert.equal(bindings[0].session, null);
  assert.equal(bindings[1].session, strongSession);
});

test("toggle removes the Pin currently bound to the Agent Session", () => {
  const pinned = togglePin(createPinState(), strongSession);

  assert.deepEqual(togglePin(pinned, strongSession), {
    version: 1,
    pins: [],
  });
});

test("move changes only the bound Pin rank and keeps ranks contiguous", () => {
  const secondSession = {
    terminalId: "terminal-2",
    agentSession: {
      source: "claude",
      agent: "agent-2",
      kind: "claude",
      value: "session-2",
    },
  };
  const state = togglePin(togglePin(createPinState(), strongSession), secondSession);

  const moved = movePin(state, secondSession, "up");

  assert.deepEqual(moved.pins.map((pin) => [pin.rank, pin.identity.agent]), [
    [0, "agent-2"],
    [1, "agent-1"],
  ]);
});

test("clear removes every Pin", () => {
  const state = togglePin(createPinState(), strongSession);

  assert.deepEqual(clearPins(state), { version: 1, pins: [] });
});

test("rank normalization follows stable array order", () => {
  const pins = normalizePinRanks([
    { rank: 9, identity: { type: "weak", terminalId: "terminal-1" } },
    { rank: 4, identity: { type: "weak", terminalId: "terminal-2" } },
  ]);

  assert.deepEqual(pins.map((pin) => [pin.rank, pin.identity.terminalId]), [
    [0, "terminal-1"],
    [1, "terminal-2"],
  ]);
});

test("a weak Pin follows its terminal across pane moves only", () => {
  const state = JSON.parse(JSON.stringify(togglePin(createPinState(), {
    paneId: "pane-1",
    terminalId: "terminal-1",
  })));
  const movedPane = { paneId: "pane-2", terminalId: "terminal-1" };

  assert.equal(bindPins(state, [movedPane])[0].session, movedPane);
  assert.equal(
    bindPins(state, [{ paneId: "pane-3", terminalId: "terminal-2" }])[0].session,
    null,
  );
});

test("missing Agent Sessions leave durable Pins unbound", () => {
  const state = togglePin(createPinState(), strongSession);

  assert.deepEqual(bindPins(state, []), [{ pin: state.pins[0], session: null }]);
});

test("a live Agent Session binds to at most one Pin", () => {
  const state = createPinState([
    {
      identity: {
        type: "strong",
        source: "codex",
        agent: "agent-1",
        kind: "codex",
        value: "session-1",
      },
    },
    { identity: { type: "weak", terminalId: "terminal-1" } },
  ]);

  const bindings = bindPins(state, [strongSession]);

  assert.equal(bindings.filter((binding) => binding.session !== null).length, 1);
  assert.equal(bindings[0].session, strongSession);
});

test("a Pin binds to at most one of duplicate live descriptors", () => {
  const state = togglePin(createPinState(), strongSession);
  const duplicate = {
    ...strongSession,
    paneId: "pane-duplicate",
    terminalId: "terminal-duplicate",
  };

  const bindings = bindPins(state, [strongSession, duplicate]);

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].session, strongSession);
});

test("move down and end moves are idempotent", () => {
  const secondSession = {
    terminalId: "terminal-2",
    agentSession: {
      source: "claude",
      agent: "agent-2",
      kind: "claude",
      value: "session-2",
    },
  };
  const state = togglePin(togglePin(createPinState(), strongSession), secondSession);
  const movedDown = movePin(state, strongSession, "down");

  assert.deepEqual(
    movedDown.pins.map((pin) => pin.identity.agent),
    ["agent-2", "agent-1"],
  );
  assert.deepEqual(movePin(movedDown, strongSession, "down"), movedDown);
  assert.deepEqual(
    movePin(movedDown, { terminalId: "not-pinned" }, "up"),
    movedDown,
  );
});

test("toggle removes an existing weak binding after strong identity appears", () => {
  const weakState = togglePin(createPinState(), { terminalId: "terminal-1" });

  assert.deepEqual(togglePin(weakState, strongSession), { version: 1, pins: [] });
});

test("toggle removes only the unique live binding and preserves missing Pins", () => {
  const weakState = togglePin(createPinState(), { terminalId: "terminal-1" });
  const state = togglePin(weakState, {
    ...strongSession,
    terminalId: "terminal-2",
  });
  const movedStrongSession = {
    ...strongSession,
    terminalId: "terminal-1",
  };

  assert.equal(bindPins(state, [movedStrongSession])[0].session, movedStrongSession);
  assert.equal(bindPins(state, [movedStrongSession])[1].session, null);
  assert.deepEqual(togglePin(state, movedStrongSession), {
    version: 1,
    pins: [{
      rank: 0,
      identity: { type: "weak", terminalId: "terminal-1" },
    }],
  });
});

test("toggle rejects a descriptor with no usable identity", () => {
  assert.throws(
    () => togglePin(createPinState(), {}),
    /Agent Session identity or terminal ID/,
  );
});
