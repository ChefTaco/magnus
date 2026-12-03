#!/usr/bin/env bash
set -Eeuo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
fixture="$temporary/runner"
mkdir -p "$fixture/etc/apt/apt.conf.d" "$fixture/etc/apt/sources.list.d"
printf '%s\tpriority:%s\n' http://azure.archive.ubuntu.com/ubuntu/ 1 https://archive.ubuntu.com/ubuntu/ 2 \
  https://security.ubuntu.com/ubuntu/ 3 > "$fixture/etc/apt/apt-mirrors.txt"
cat > "$fixture/etc/apt/sources.list.d/ubuntu.sources" <<'SOURCES'
Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates noble-backports noble-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txtextra https://mirror.example.com/ubuntu/
Suites: noble
Components: main
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
SOURCES
printf 'deb https://packages.example.com/tools noble main\n' > "$fixture/etc/apt/sources.list.d/third-party.list"
# Only the exact runner mirror list reference becomes the primary archive.
sed 's#^URIs: mirror+file:/etc/apt/apt-mirrors.txt$#URIs: https://archive.ubuntu.com/ubuntu/#' \
  "$fixture/etc/apt/sources.list.d/ubuntu.sources" > "$temporary/expected-sources"
[[ $(grep -c 'archive\.ubuntu\.com' "$temporary/expected-sources") == 1 ]] || fail 'The expected source fixture is wrong'
mirrors="$fixture/etc/apt/apt-mirrors.txt"
before=$(sha256sum "$fixture/etc/apt/sources.list.d/ubuntu.sources" "$mirrors")
run() { HIVE_CI_APT_ROOT="$fixture" bash "$root/scripts/ci-apt-setup.sh"; }
run
ci_sources="$fixture/etc/apt/hive-ci-sources"
cmp "$ci_sources/ubuntu.sources" "$temporary/expected-sources" ||
  fail 'The scoped Ubuntu source does not name the primary archive, or other fields changed'
[[ -f "$fixture/etc/apt/sources.list.d/third-party.list" && ! -e "$ci_sources/third-party.list" ]] ||
  fail 'The unrelated source was removed or included in CI'
[[ $(sha256sum "$fixture/etc/apt/sources.list.d/ubuntu.sources" "$mirrors") == "$before" ]] ||
  fail 'The runner source, its signing keys or its mirror list were changed'
config="$fixture/etc/apt/apt.conf.d/99hive-ci-network"
[[ $(stat -c %a "$config") == 644 ]] || fail 'APT sandbox cannot read the configuration'
apt-config -c "$config" dump > "$temporary/parsed-apt-config"
grep -qxF 'Acquire::Retries "3";' "$temporary/parsed-apt-config" || fail 'Retry configuration was not accepted by APT'
grep -qxF 'Acquire::https::Timeout "30";' "$temporary/parsed-apt-config" || fail 'HTTPS inactivity timeout was not accepted by APT'
grep -qxF 'APT::Update::Error-Mode "any";' "$temporary/parsed-apt-config" || fail 'Partial-index failures were not made fatal'
grep -qxF 'Dir::Etc::sourcelist "/dev/null";' "$temporary/parsed-apt-config" || fail 'APT still reads the default source list'
grep -qxF 'Dir::Etc::sourceparts "/etc/apt/hive-ci-sources";' "$temporary/parsed-apt-config" || fail 'APT does not use the CI source directory'
sha=$(sha256sum "$config" "$mirrors" "$ci_sources/ubuntu.sources")
run
[[ $(sha256sum "$config" "$mirrors" "$ci_sources/ubuntu.sources") == "$sha" ]] || fail 'Repeated setup changed the configuration'
rm "$mirrors"
run
[[ ! -e "$mirrors" ]] || fail 'A mirror list was invented'
sources="$fixture/etc/apt/sources.list.d/ubuntu.sources"
ports="$fixture/etc/apt/hive-ci-ports-mirrors.txt"
cat > "$sources" <<'PORTS'
Types: deb
URIs: http://ports.ubuntu.com/ubuntu-ports/
Suites: noble noble-updates noble-security
Components: main universe
Architectures: arm64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
PORTS
sed 's#http://ports.ubuntu.com/ubuntu-ports/#mirror+file:/etc/apt/hive-ci-ports-mirrors.txt#' "$sources" > "$temporary/expected-sources"
original_ports_sha=$(sha256sum "$sources")
run
[[ $(sha256sum "$sources") == "$original_ports_sha" ]] || fail 'Original ports source was modified'
cmp "$ci_sources/ubuntu.sources" "$temporary/expected-sources" || fail 'Ports source metadata or signing key changed'
grep -qxF $'https://mirrors.mit.edu/ubuntu-ports\tpriority:0' "$ports" || fail 'The ports HTTPS mirror is absent'
grep -qxF $'https://ports.ubuntu.com/ubuntu-ports\tpriority:1' "$ports" || fail 'The original ports fallback is absent'
[[ $(stat -c %a "$ports") == 644 ]] || fail 'APT cannot read the ports mirror list'
ports_sha=$(sha256sum "$ci_sources/ubuntu.sources" "$ports")
run
[[ $(sha256sum "$ci_sources/ubuntu.sources" "$ports") == "$ports_sha" ]] || fail 'Ports setup is not repeatable'
printf 'outside\n' > "$temporary/outside"
rm "$ports"; ln -s "$temporary/outside" "$ports"
if run >/dev/null 2>&1; then fail 'A ports mirror symlink was accepted'; fi
[[ $(cat "$temporary/outside") == outside ]] || fail 'A ports mirror symlink target changed'
rm "$ports"; run
mv "$sources" "$temporary/sources"; ln -s "$temporary/outside" "$sources"
if run >/dev/null 2>&1; then fail 'An Ubuntu source symlink was accepted'; fi
rm "$sources"; mv "$temporary/sources" "$sources"
rm "$ci_sources/ubuntu.sources"; ln -s "$temporary/outside" "$ci_sources/ubuntu.sources"
if run >/dev/null 2>&1; then fail 'A scoped Ubuntu source symlink was accepted'; fi
[[ $(cat "$temporary/outside") == outside ]] || fail 'A scoped Ubuntu source symlink target changed'
rm "$ci_sources/ubuntu.sources"
printf 'outside\n' > "$temporary/outside"
# The setup no longer reads or writes the runner mirror list, wherever it points.
ln -s "$temporary/outside" "$mirrors"
run
[[ $(cat "$temporary/outside") == outside ]] || fail 'A mirror list symlink target was modified'
rm "$mirrors" "$config"; ln -s "$temporary/outside" "$config"
if run >/dev/null 2>&1; then fail 'A configuration symlink was accepted'; fi
[[ $(cat "$temporary/outside") == outside ]] || fail 'A configuration symlink target was modified'
if HIVE_CI_APT_ROOT=/ GITHUB_ACTIONS=false bash "$root/scripts/ci-apt-setup.sh" >/dev/null 2>&1; then fail 'System configuration was changed outside CI'; fi
printf 'Passed: scoped authenticated APT setup on the primary archive, runner mirror list untouched, source and signing-key preservation, repeatability and symlink refusal.\n'
