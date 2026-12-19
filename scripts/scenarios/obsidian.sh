#!/bin/sh
# A second Obsidian with its own profile, which lists only the three test vaults, with CDP on port
# 9334 (docs/scenario-tests.md). Your own Obsidian can stay open.
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="${SCENARIO_DIR:-$repo/dev/scenarios}"
exec /Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir="$work/obsidian-profile" --remote-debugging-port="${CDP_PORT:-9334}" "$@"
