import { pathToFileURL } from "node:url";

import { HerdrClient } from "./herdr/client.js";
import { PinStateStore } from "./pins/store.js";
import { runCommand } from "./runtime/commands.js";

const HELP = [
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
].join("\n");

export async function main(
  argv = process.argv.slice(2),
  environment = process.env,
  output = { stderr: process.stderr, stdout: process.stdout },
) {
  const [command] = argv;
  try {
    if (command === "--help") {
      output.stdout.write(HELP);
      return 0;
    }
    if (typeof environment.HERDR_PLUGIN_STATE_DIR !== "string"
      || environment.HERDR_PLUGIN_STATE_DIR.length === 0) {
      throw new TypeError("HERDR_PLUGIN_STATE_DIR is required");
    }
    if (typeof environment.HERDR_SOCKET_PATH !== "string"
      || environment.HERDR_SOCKET_PATH.length === 0) {
      throw new TypeError("HERDR_SOCKET_PATH is required");
    }

    const result = await runCommand(command, {
      client: new HerdrClient(environment.HERDR_SOCKET_PATH),
      environment,
      store: new PinStateStore({ directory: environment.HERDR_PLUGIN_STATE_DIR }),
    });
    if (result.message !== undefined) {
      output.stderr.write(`${result.message}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error !== null
      && typeof error === "object"
      && "code" in error
      && typeof error.code === "string"
      ? ` [${error.code}]`
      : "";
    output.stderr.write(`Error${code}: ${message}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(invokedPath).href === import.meta.url) {
  process.exitCode = await main();
}
