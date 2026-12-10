#!/usr/bin/env bash
# Install the Hermes Usage Tracker into Hermes Desktop's plugin folder.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
dest="${HERMES_HOME:-$HOME/.hermes}/desktop-plugins/hermes-usage-tracker"
mkdir -p "$dest"
cp "$here/desktop/plugin.js" "$dest/plugin.js"
echo "Installed to $dest/plugin.js"
echo "Hermes Desktop loads it within a few seconds (or ⌘K → Reload desktop plugins)."
