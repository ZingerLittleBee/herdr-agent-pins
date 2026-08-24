# Agent Pins for Herdr

Agent Pins keeps chosen Agent Sessions at the top of Herdr's Agents sidebar. Pins are durable user intent: focus, activity, and read state do not remove or reorder them.

This is a plugin-only integration. Use plugin actions or keybindings to control Pins. Herdr plugin v1 cannot add a native pin button or context-menu item to the sidebar.

## Requirements

- Herdr 0.7.5 or newer
- Node.js 20 or newer on `PATH`
- Linux, macOS, or Windows

## Install

Install the plugin from GitHub:

```bash
herdr plugin install ZingerLittleBee/herdr-agent-pins --yes
```

For local development, link a checkout instead:

```bash
git clone https://github.com/ZingerLittleBee/herdr-agent-pins.git
cd herdr-agent-pins
herdr plugin link .
```

If a Herdr server is already running when you install or link the plugin, invoke `sync` once because registration does not run startup hooks:

```bash
herdr plugin action invoke dev.bybee.pins.sync
```

Herdr also runs `sync` automatically after the next server restore.

## Actions

Invoke an action with `herdr plugin action invoke dev.bybee.pins.<action-id>` or bind it to a key.

| Action ID | Behavior |
| --- | --- |
| `toggle-pin` | Add the focused Agent Session to the top of the pinned group, or remove its existing Pin. |
| `move-pin-up` | Move the focused pinned Agent Session up by one position. Moving past the first position is a successful no-op. |
| `move-pin-down` | Move the focused pinned Agent Session down by one position. Moving past the last position is a successful no-op. |
| `clear-pins` | Remove every saved Pin, clear plugin metadata from live panes, and release the Agent view when this plugin still owns it. |
| `sync` | Rebind saved Pins to live Agent Sessions and reapply their sidebar order. |

`toggle-pin`, `move-pin-up`, and `move-pin-down` act on the focused pane. Toggle fails without changing state when Herdr has not detected an Agent Session there.

### Toggle pin keybinding

Add a plugin action binding to your Herdr `config.toml`:

```toml
[[keys.command]]
key = "prefix+u"
type = "plugin_action"
command = "dev.bybee.pins.toggle-pin"
description = "toggle Agent Pin"
```

The default keeps the second key unmodified because macOS terminals may translate
modified printable keys differently depending on terminal and keyboard settings.

Reload the configuration with `herdr server reload-config`.

### Optional pin marker

Pinned sessions are ordered first without any configuration changes. The marker
is optional because Herdr plugins cannot edit `config.toml`: installing or
reinstalling Agent Pins does not add the marker layout automatically. Configure
it separately on every machine that runs the Herdr server.

To show the plugin's `󰐃` marker at the start of the second row, add the custom
`$pin_icon` token to the expanded desktop Agent rows. The `rows` setting replaces
the complete layout, so keep any other tokens you want:

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "workspace", "tab"],
  [{ token = "$pin_icon", bold = true, dim = false }, "agent"],
]
```

Apply the change without restarting the server:

```bash
herdr server reload-config
```

The marker is a Nerd Font glyph, so the terminal must use a Nerd Font. It is
display-only: Pin control remains in actions and keybindings, and collapsed and
mobile sidebars keep their compact layouts.

### Remote sessions

Herdr's default `--remote` mode uses a filtered snapshot of local keybindings and
does not send `[[keys.command]]` entries, including `plugin_action` bindings. To
use Agent Pins remotely, install the plugin and add the keybinding and optional
marker configuration on the remote Herdr host. Then detach and reattach with the
remote server's keybindings:

```bash
herdr --remote <target> --remote-keybindings server
```

After editing the remote `config.toml`, run `herdr server reload-config` on that
host before reattaching. Pin state is stored on the remote host where the plugin
action runs.

## Identity and recovery

When Herdr reports a native Agent Session identity, the plugin follows that conversation across pane moves, pane replacement, and server restarts. If only a terminal identity is available, the plugin uses it as a fallback for the current Herdr server lifetime. That fallback follows pane moves, but it does not promise recovery after a restart or after the session appears in a different terminal.

Missing Agent Sessions stay saved without appearing in the projected sidebar. A strongly identified session is pinned again when Herdr detects the same conversation later.

## Compatibility

Herdr currently supports one active custom Agent view. Another plugin that owns an Agent view can replace this plugin's ordering, and Agent Pins can replace that plugin's view when it reapplies its projection. Saved Pins remain intact because the view is not the persistence source. Invoke `sync` to reapply Agent Pins:

```bash
herdr plugin action invoke dev.bybee.pins.sync
```

## State, updates, and removal

Pins are stored in `pins.json` under the Herdr-provided `$HERDR_PLUGIN_STATE_DIR`. The plugin writes this file atomically and does not discard saved Pins merely because a session is temporarily missing.

Herdr plugin v1 has no separate update command. For a GitHub-managed installation, reinstall the GitHub source to replace the managed checkout while preserving plugin config and state:

```bash
herdr plugin install ZingerLittleBee/herdr-agent-pins --yes
```

For a linked checkout, update the checkout itself instead:

```bash
git pull --ff-only
```

Herdr refuses to install the GitHub source over a linked checkout. To switch from a local link to the GitHub-managed installation, unlink or uninstall the local plugin first. Relink the checkout after an update only when `herdr-plugin.toml` changed.

Remove a GitHub installation with either its plugin ID or source shorthand:

```bash
herdr plugin uninstall dev.bybee.pins
# or: herdr plugin uninstall ZingerLittleBee/herdr-agent-pins
```

For a local checkout, unlink it without deleting the checkout:

```bash
herdr plugin unlink dev.bybee.pins
```

Uninstalling or unlinking unregisters the plugin and source-clears its active custom Agent view, without disturbing a view owned by another source. Herdr does not delete the plugin config or state directories, so `pins.json` remains. Previously reported `pin_rank` and `pin_icon` pane metadata also remain, and `$pin_icon` can stay visible when it is present in the configured Agent rows. Run `clear-pins` before removal if you also want to delete the saved Pins and clear those tokens from live panes.

## Troubleshooting

- **Toggle reports that no Agent Session is available:** focus a pane where Herdr has detected an agent, then retry.
- **Pinned sessions are ordered but have no marker on a new machine:** add `$pin_icon` to that machine's `ui.sidebar.agents.rows`, run `herdr server reload-config`, and use a Nerd Font. Plugin installation does not copy UI configuration between machines, and custom row tokens appear only in the expanded desktop sidebar. If the marker is still missing for an existing Pin, invoke `dev.bybee.pins.sync` once.
- **Another plugin replaced the ordering:** invoke `dev.bybee.pins.sync`. The saved Pins are unaffected.
- **A fallback Pin is missing after restart:** terminal fallback identity is limited to the previous server lifetime. Toggle the detected session again; native Agent Session identities recover automatically.
- **An action or background sync failed:** inspect recent plugin runs with `herdr plugin log list --plugin dev.bybee.pins --limit 20`.

## License

[MIT](LICENSE)
