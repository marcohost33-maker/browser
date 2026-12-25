#!/usr/bin/env bash
# Prepare a disposable Ubuntu machine (a CI runner) for the outer box. Not for a
# workstation: bwrap.apparmor says why.
#
# An ordinary account builds the box, so the superuser only prepares the machine. The
# profile allows bubblewrap user namespaces, and the account's own systemd manager sets
# the limits.
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends bubblewrap
sudo apparmor_parser --replace --skip-cache "$(dirname "$0")/bwrap.apparmor"
sudo loginctl enable-linger "$(id -un)"
sudo systemctl start "user@$(id -u).service"
