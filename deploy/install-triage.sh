#!/usr/bin/env bash
# Run on maia after deploying: installs the daily triage timer (00:30, after
# the 00:15 scorecard from install-scorecard.sh).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
install -D -m 644 "$here/blockhead-triage.service" "$HOME/.config/systemd/user/blockhead-triage.service"
install -D -m 644 "$here/blockhead-triage.timer" "$HOME/.config/systemd/user/blockhead-triage.timer"
systemctl --user daemon-reload
systemctl --user enable --now blockhead-triage.timer
systemctl --user list-timers --no-pager blockhead-triage.timer
