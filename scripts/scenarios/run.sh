#!/usr/bin/env bash
# Runs the scenario tests (docs/scenario-tests.md): the 30 scenarios in the two modes, then the
# extra tests. The results go to scripts/scenarios/results, the logs to dev/scenarios/logs.
#   scripts/scenarios/run.sh            # all
#   scripts/scenarios/run.sh extras     # only one part: device, share or extras
set -uo pipefail
S="$(cd "$(dirname "$0")" && pwd)"
LOGS="${SCENARIO_DIR:-$S/../../dev/scenarios}/logs"
mkdir -p "$LOGS"
parts=("${@:-device share extras}")
status=0
for part in ${parts[@]}; do
  case "$part" in
    device | share) MODE="$part" node "$S/scenarios.mjs" 2>&1 | tee "$LOGS/scenarios-$part.log" || status=1 ;;
    extras) node "$S/extras.mjs" 2>&1 | tee "$LOGS/extras.log" || status=1 ;;
    *) echo "unknown part: $part" >&2; exit 2 ;;
  esac
done
exit $status
