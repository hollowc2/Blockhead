#!/usr/bin/env bash
# Run on maia after deploying: installs the daily scorecard timer.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
install -D -m 644 "$here/blockhead-scorecard.service" "$HOME/.config/systemd/user/blockhead-scorecard.service"
install -D -m 644 "$here/blockhead-scorecard.timer" "$HOME/.config/systemd/user/blockhead-scorecard.timer"
systemctl --user daemon-reload
systemctl --user enable --now blockhead-scorecard.timer
systemctl --user list-timers --no-pager blockhead-scorecard.timer
