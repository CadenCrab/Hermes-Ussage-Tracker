# Changelog

## 1.2.0

- New: Settings → **Show percentages as** switches every readout between **% left** (the default, counts down) and **% used** (counts up, like Claude Code's usage page). This covers the chip, the gauge under the message box, the sidebar, the cards, notifications and the palette command. Bars and alert thresholds are unchanged: bars always fill with usage, and alerts still trigger on what is left.

## 1.1.4

- Fixed: the "in use" provider (and the chip / gauge in Current provider mode) followed the config default model instead of the chat you are in. A chat switched to another provider, e.g. Claude Opus while the default is ChatGPT/Codex, showed the default's usage. The tracker now asks `model.options` about the focused chat's session and re-reads when you switch chats.
- Fixed: a provider kept from an earlier read ("last known") is never marked "in use".

## 1.1.3

- Fixed: longer glitch spikes (up to about 40 minutes) are filtered from the graphs. A climb that ends in a real reset is kept.

## 1.1.2

- Fixed: short spikes (up to 3 samples) in the history graphs are now filtered out; real resets and sustained changes are kept.
- Fixed: an empty Nous Portal card when the Portal reports no balance.

## 1.1.1

- Packaging: added `plugin.yaml` and moved the plugin to `desktop/plugin.js` so it passes `hermes plugins validate` and can be listed in the Hermes plugin catalog. No behaviour change.

## 1.1.0

- Fixed: one subscription showing as two cards (for example "Claude Code (subscription)" and "Anthropic"). Provider rows that report the same windows and reset times are merged; their history carries over.
- Fixed: repeated windows and duplicate pooled accounts. A pool with a single account is shown as a plain card.
- Fixed: glitchy graphs. Single-sample spikes in the history are no longer drawn.
- Fixed: rows swapping places on every refresh. Windows now keep a fixed order (session, weekly, per-model).
- Fixed: flicker during background refreshes.
- New: if Hermes's cache briefly stops reporting a provider, its card stays up as "last known" for 15 minutes instead of disappearing.
- Alerts and history now use live readings only.

## 1.0.0

- First release: usage page, composer readout, right-sidebar panel, status-bar chip, low-usage alerts, history sparklines, settings.
