# Hermes Usage Tracker

A plugin for the **Hermes Desktop** app (the official Nous Research desktop app for
Hermes Agent). It shows your OAuth / subscription plan usage: the 5-hour and weekly
windows for Claude, ChatGPT/Codex, Nous Portal, OpenRouter, and any other provider
Hermes core can read. For each window you get how much is left, when it resets, a
7-day history, and an alert before you run out.

It is one `desktop/plugin.js` file built on the desktop plugin SDK (`@hermes/plugin-sdk`).
There's no build step and no Python backend. It reads the same gateway data the app's
own model picker uses, so it never handles your credentials.

![The Usage page: a card per provider with a bar per window, reset countdowns and a history sparkline](docs/images/usage-page.png)

## What you get

| Surface | Where it shows up |
|---|---|
| **Usage page** | A **Usage** button on the left rail (redesign) or the sidebar (classic). It has a card per provider with a bar per window, the reset time and countdown, and a sparkline of % used over the last 7 days. Pooled multi-account logins get one row per account. It also shows the Nous Portal $ balance, token, cost and context stats for the focused chat, and the raw `/usage` text for that chat's route. |
| **Usage readout** | Where the always-visible readout sits; choose it in Settings → **Usage readout position**. **Bottom** (the default) puts one line under the message box, e.g. `Anthropic · Weekly · 15% left · resets in 2d 2h`; click it to open the page. **Right sidebar** shows a Usage panel in the right-hand column with every provider's windows. You can drag its tab elsewhere. **Off** hides it. Works in both interfaces. |
| **Status-bar chip** | A mini bar plus the % left. Click it for a popover with every provider. It sits in the bottom status bar in the classic interface. The redesign has no status bar, so there the chip appears in the rail's System popover (Advanced mode only). |
| **Alerts** | A desktop notification and a toast when a window drops to your threshold (20% by default), and again near empty (5%). Each fires once per window per reset. |
| **⌘K commands** | `Usage: Open tracker` and `Usage: Refresh now`. |
| **Settings** | Under Settings → Plugins → Usage Tracker: choose where the readout sits (bottom, right sidebar or off), turn the chip on or off, choose between current provider and tightest overall, show percentages as % left or % used, set the alert threshold and refresh interval, and clear history. |

Colours come from the app's theme variables, so the plugin follows whatever theme or
skin you use.

## Install

**One click.** With Hermes Desktop installed, open this link:

[`hermes://plugin/install?repo=CadenCrab/Hermes-Ussage-Tracker`](hermes://plugin/install?repo=CadenCrab/Hermes-Ussage-Tracker)

Leave **Desktop** ticked in the dialog and confirm. You can also use **Capabilities →
Plugins → Install from Git** and paste `CadenCrab/Hermes-Ussage-Tracker`.

## Update

Installed from Git (the one-click link or Install from Git)? Open **Capabilities →
Plugins** and press **Update all**, or switch on **Auto-update**. From a terminal:
`hermes plugins update`. If you installed by copying the file, pull the repo and run the
install script again, or open the one-click link with `&force=1` added to replace it.
See [CHANGELOG.md](CHANGELOG.md) for what changed.

**Script** (macOS / Linux, from a clone of this repo):

```bash
./install.sh
```

**Windows** (PowerShell, from a clone of this repo):

```powershell
./install.ps1
```

**By hand.** Copy `desktop/plugin.js` to
`~/.hermes/desktop-plugins/hermes-usage-tracker/plugin.js`. Use `$HERMES_HOME` instead
of `~/.hermes` if you've set it. The app watches that folder and loads the plugin
within a few seconds. If nothing appears, press ⌘K and run **Reload desktop plugins**,
then check that the plugin is switched on under **Capabilities → Plugins**.

## Troubleshooting

- **Nothing shows up.** Check the plugin is on under **Capabilities → Plugins**, then press
  ⌘K → **Reload desktop plugins**.
- **"No plan usage to show yet".** Sign in to a subscription provider with `hermes model`
  and send a message. Hermes reads usage in the background, so the first numbers can take a
  minute.
- **A card says "last known".** Hermes's cache stopped reporting that provider for a moment.
  The tracker shows the last numbers it saw for up to 15 minutes.
- **A graph looks odd.** Settings → Plugins → Usage Tracker → **Clear history** starts the
  graphs fresh.
- **Still stuck?** [Open an issue](https://github.com/CadenCrab/Hermes-Ussage-Tracker/issues)
  and say which providers you have signed in.

## Where the numbers come from

All of it comes from read-only gateway JSON-RPC calls (`host.request`):

| Call | What it gives |
|---|---|
| `model.options` | Each signed-in provider's `usage.windows` (`label`, `used_percent`, `resets_at`, `scope`), or `usage.accounts` for multi-account pools, plus any active rate limit. Hermes core fetches these from the provider usage APIs in the background (for example Anthropic's OAuth usage endpoint and the Codex `wham` usage endpoint) and caches them. |
| `usage.bars` | Nous Portal plan and top-up dollar balance. |
| `session.account_usage` | The `/usage` text block for the focused chat's route. |
| `host.state.focusedUsage` | Live tokens, cost and context for the focused chat. |

The plugin refreshes every 60 s by default. It also refreshes a few seconds after each
reply finishes, and when the gateway reconnects. Because `model.options` answers from
Hermes's cache, a brand-new login can take a minute before its numbers appear.

History is kept on this computer only (`ctx.storage`): up to 7 days, at most one point
every 5 minutes.

## Develop

```bash
cd test && npm install && npm test
```

The tests load the real `plugin.js` against a small mock of the SDK. They check the
parsing and alert logic, then run `register()` and render every surface with
`react-dom/server`.

For live editing, symlink the repo's `desktop/plugin.js` into
`~/.hermes/desktop-plugins/hermes-usage-tracker/`. Every save hot-reloads it in the
app.

Constraints from the SDK: the file is loaded without compiling, so the UI uses `jsx()`
calls instead of JSX syntax. Only `@hermes/plugin-sdk`, `react` and
`react/jsx-runtime` can be imported. Colours must come from `var(--ui-*)` theme
variables.

## Contributing

Issues and PRs are welcome. Run `cd test && npm install && npm test` before sending one.
Release notes live in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
