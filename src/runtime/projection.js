import { isDeepStrictEqual } from "node:util";

import { bindPins } from "../pins/domain.js";

export const PLUGIN_OWNER = "plugin:dev.herdr.agent-pins";

const PIN_ICON = "●";
const PIN_RANK_WIDTH = 6;

export async function listLiveAgentSessions(client) {
  const result = await client.listAgents();
  if (
    result === null
    || typeof result !== "object"
    || result.type !== "agent_list"
    || !Array.isArray(result.agents)
  ) {
    throw new TypeError("Herdr returned an invalid agent.list result");
  }

  return result.agents.map((agent) => {
    if (
      agent === null
      || typeof agent !== "object"
      || typeof agent.pane_id !== "string"
      || agent.pane_id.length === 0
      || typeof agent.terminal_id !== "string"
      || agent.terminal_id.length === 0
    ) {
      throw new TypeError("Herdr returned an invalid Agent Session");
    }
    if (
      agent.agent_session !== undefined
      && agent.agent_session !== null
      && typeof agent.agent_session !== "object"
    ) {
      throw new TypeError("Herdr returned an invalid Agent Session identity");
    }

    return {
      paneId: agent.pane_id,
      terminalId: agent.terminal_id,
      agentSession: agent.agent_session ?? null,
    };
  });
}

export async function projectPins(state, sessions, client) {
  const boundRanks = new Map();
  for (const { pin, session } of bindPins(state, sessions)) {
    if (session !== null) {
      boundRanks.set(session, pin.rank);
    }
  }

  for (const session of sessions) {
    const rank = boundRanks.get(session);
    await client.reportPaneMetadata({
      pane_id: session.paneId,
      source: PLUGIN_OWNER,
      tokens: rank === undefined
        ? { pin_rank: null, pin_icon: null }
        : { pin_rank: String(rank).padStart(PIN_RANK_WIDTH, "0"), pin_icon: PIN_ICON },
    });
  }

  if (boundRanks.size === 0) {
    await client.clearAgentView({ source: PLUGIN_OWNER });
    return;
  }

  await client.setAgentView({
    source: PLUGIN_OWNER,
    sort: [
      { field: { token: "pin_rank" }, order: "asc" },
      { field: "workspace_order", order: "asc" },
      { field: "tab_order", order: "asc" },
      { field: "pane_order", order: "asc" },
    ],
  });
}

export async function synchronizePins(store, client) {
  while (true) {
    const state = await store.load();
    const sessions = await listLiveAgentSessions(client);
    await projectPins(state, sessions, client);
    if (isDeepStrictEqual(await store.load(), state)) {
      return;
    }
  }
}
