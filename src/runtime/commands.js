import { clearPins, movePin, togglePin } from "../pins/domain.js";
import { listLiveAgentSessions, synchronizePins } from "./projection.js";

export function resolveTargetPaneId(environment) {
  const serializedContext = environment.HERDR_PLUGIN_CONTEXT_JSON;
  if (serializedContext !== undefined && serializedContext.length > 0) {
    let context;
    try {
      context = JSON.parse(serializedContext);
    } catch (cause) {
      throw new TypeError("HERDR_PLUGIN_CONTEXT_JSON is not valid JSON", { cause });
    }
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new TypeError("HERDR_PLUGIN_CONTEXT_JSON must contain an object");
    }
    if (Object.hasOwn(context, "focused_pane_id")) {
      if (typeof context.focused_pane_id !== "string" || context.focused_pane_id.length === 0) {
        throw new TypeError("Plugin context contains an invalid focused pane ID");
      }
      return context.focused_pane_id;
    }
  }

  if (typeof environment.HERDR_PANE_ID === "string" && environment.HERDR_PANE_ID.length > 0) {
    return environment.HERDR_PANE_ID;
  }
  throw new TypeError("No target pane was provided");
}

export async function runCommand(command, { client, environment, store }) {
  if (command === "sync") {
    await synchronizePins(store, client);
    const background = typeof environment.HERDR_PLUGIN_EVENT === "string"
      && environment.HERDR_PLUGIN_EVENT.length > 0;
    return { message: background ? undefined : "Synced Pins." };
  }

  if (command === "clear-pins") {
    await store.update(clearPins);
    await synchronizePins(store, client);
    return { message: "Cleared Pins." };
  }

  if (!new Set(["toggle-pin", "move-pin-up", "move-pin-down"]).has(command)) {
    throw new TypeError(`Unsupported command: ${command}`);
  }

  const targetPaneId = resolveTargetPaneId(environment);
  const sessions = await listLiveAgentSessions(client);
  const target = sessions.find((session) => session.paneId === targetPaneId);
  if (target === undefined) {
    throw new TypeError(`Pane ${targetPaneId} does not contain an Agent Session`);
  }

  let message;
  await store.update((state) => {
    if (command === "toggle-pin") {
      const next = togglePin(state, target);
      message = next.pins.length > state.pins.length
        ? "Pinned Agent Session."
        : "Unpinned Agent Session.";
      return next;
    }

    const direction = command === "move-pin-up" ? "up" : "down";
    message = `Moved Pin ${direction}.`;
    return movePin(state, target, direction);
  });
  await synchronizePins(store, client);
  return { message };
}
