#!/usr/bin/env bash
# CI runners only: install APT packages with every wait bounded, so a stalled download fails one
# attempt and the next attempt starts, instead of the step hanging until its timeout.
#
#   sudo env GITHUB_ACTIONS=true bash scripts/ci/apt-install.sh [--source FILE] PACKAGE...
#
# --source FILE refreshes only that source (a .list or .sources file) and keeps every other index
# the runner already has, so a PostgreSQL client install from PGDG does not wait on the Ubuntu
# archive. Without it, every configured source is refreshed. Each attempt (index refresh and
# install together) gets 90 seconds; there are 3 attempts, so a step that uses this script needs a
# timeout above 4.5 minutes.
#
# Which mirror: run scripts/ci-apt-setup.sh first. The hosted runner's Ubuntu source resolves
# through /etc/apt/apt-mirrors.txt, and APT's mirror method tries the entries in turn; an entry that
# stopped answering (mirrors.kernel.org, which the setup script used to put first) stalled updates
# with no output. The setup script's scoped copy of the Ubuntu source now names the primary archive,
# https://archive.ubuntu.com/ubuntu/, rather than dropping that one entry from the runner's list:
# one endpoint, the same on every runner whichever list its image ships, no fallback order to
# depend on, and the runner's own APT files stay as they are (APT reads only the scoped copy, via
# a drop-in). APT still checks every index and package against Ubuntu's or PGDG's signing key.
set -Eeuo pipefail
attempts=3
budget=90
die() { printf 'apt-install: %s\n' "$*" >&2; exit 1; }
[[ $(id -u) == 0 && ${GITHUB_ACTIONS:-} == true ]] || die 'Run as root on a GitHub Actions runner'
[[ -f /etc/apt/apt.conf.d/99hive-ci-network ]] || die 'Run scripts/ci-apt-setup.sh first'
refresh=()
if [[ ${1:-} == --source ]]; then
  (( $# >= 2 )) || die '--source needs a file'
  [[ $2 == /* && -f $2 && ! -L $2 ]] || die "Not an absolute path to a regular source file: $2"
  refresh=(-o "Dir::Etc::sourcelist=$2" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0)
  shift 2
fi
(( $# > 0 )) || die 'Usage: apt-install.sh [--source FILE] PACKAGE...'
for package in "$@"; do
  [[ $package =~ ^[a-z0-9][a-z0-9+.-]*$ ]] || die "Not a package name: $package"
done
network=(-o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20)
export DEBIAN_FRONTEND=noninteractive

# Runs a command within what is left of this attempt's budget; SIGKILL 10 s after SIGTERM.
bounded() {
  local left=$((deadline - SECONDS))
  ((left > 0)) || return 124
  timeout --kill-after=10 "$left" "$@"
}

for ((attempt = 1; attempt <= attempts; attempt++)); do
  deadline=$((SECONDS + budget))
  printf 'apt-install: attempt %d of %d for %s\n' "$attempt" "$attempts" "$*"
  # An install stopped by the timeout can leave dpkg mid-configuration; finish that first.
  if ((attempt > 1)); then bounded dpkg --configure -a || true; fi
  status=0
  { bounded apt-get "${network[@]}" "${refresh[@]}" update &&
    bounded apt-get "${network[@]}" install -y "$@"; } || status=$?
  if ((status == 0)); then
    printf 'apt-install: installed %s on attempt %d of %d\n' "$*" "$attempt" "$attempts"
    exit 0
  fi
  if ((status == 124 || status == 137)); then
    printf 'apt-install: attempt %d timed out after %d seconds\n' "$attempt" "$budget" >&2
  else
    printf 'apt-install: attempt %d failed with exit status %d\n' "$attempt" "$status" >&2
  fi
done
die "could not install $* after $attempts attempts of up to $budget seconds each"
