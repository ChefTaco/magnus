#!/usr/bin/env bash
# CI runners only. Keep package authentication intact while giving APT one fixed archive and
# bounding inactive downloads. HIVE_CI_APT_ROOT is for isolated tests. Install packages with
# scripts/ci/apt-install.sh, which bounds and retries each attempt.
set -Eeuo pipefail
root=${HIVE_CI_APT_ROOT:-/}
die() { printf 'ci-apt-setup: %s\n' "$*" >&2; exit 1; }
if [[ "$root" == / ]]; then
  [[ $(id -u) == 0 && ${GITHUB_ACTIONS:-} == true ]] || die 'System changes require a root GitHub Actions runner'
else
  [[ "$root" == /* && "$root" == "$(realpath -m -- "$root")" && -d "$root" && ! -L "$root" ]] || die 'Test root must be a canonical directory'
fi
apt="${root%/}/etc/apt"
for directory in "${root%/}/etc" "$apt" "$apt/apt.conf.d"; do
  [[ -d "$directory" && ! -L "$directory" ]] || die 'Expected a regular APT configuration directory'
done
config="$apt/apt.conf.d/99hive-ci-network"
sources="$apt/sources.list.d/ubuntu.sources"
ci_sources="$apt/hive-ci-sources"
[[ -f "$sources" && ! -L "$sources" ]] || die 'Expected the runner Ubuntu source file'
[[ ! -L "$ci_sources" && ( ! -e "$ci_sources" || -d "$ci_sources" ) ]] || die 'Expected a regular CI source directory'
install -d -m 0755 "$ci_sources"
[[ ! -L "$ci_sources/ubuntu.sources" && ( ! -e "$ci_sources/ubuntu.sources" || -f "$ci_sources/ubuntu.sources" ) ]] ||
  die 'Refusing a non-regular CI Ubuntu source file'
[[ ! -L "$config" && ( ! -e "$config" || -f "$config" ) ]] || die 'Refusing a non-regular configuration file'
cat > "$config" <<'EOF'
Acquire::Retries "3";
Acquire::http::Timeout "30";
Acquire::https::Timeout "30";
APT::Update::Error-Mode "any";
Dir::Etc::sourcelist "/dev/null";
Dir::Etc::sourceparts "/etc/apt/hive-ci-sources";
Dpkg::Use-Pty "false";
EOF
chmod 0644 "$config"
# Keep the runner's original sources and its /etc/apt/apt-mirrors.txt as the image shipped them.
# Only the scoped copy is used for CI.
install -m 0644 "$sources" "$ci_sources/ubuntu.sources"
# The hosted amd64 runner's source resolves through mirror+file:/etc/apt/apt-mirrors.txt. APT's
# mirror method tries each entry in turn, and an entry that stops answering has stalled updates
# without output until the step timed out (this script used to put mirrors.kernel.org first there).
# The scoped copy names Ubuntu's primary archive instead: one HTTPS endpoint, the same on every
# runner, with no fallback order to depend on, and no edit to the runner's mirror list. It serves
# every pocket of the source, -security included. APT still checks the signed indexes and package
# hashes against the Signed-By keyring, which is kept as is.
sed -E -i 's#mirror\+file:/etc/apt/apt-mirrors\.txt/?([[:space:]]|$)#https://archive.ubuntu.com/ubuntu/\1#g' "$ci_sources/ubuntu.sources"
# ARM runners use Ubuntu's ports archive directly instead of the amd64 mirror list.
ports="$apt/hive-ci-ports-mirrors.txt"
if grep -Eq 'https?://ports\.ubuntu\.com/ubuntu-ports/?([[:space:]]|$)' "$sources"; then
  [[ ! -L "$ports" && ( ! -e "$ports" || -f "$ports" ) ]] || die 'Refusing a non-regular ports mirror list'
  # MIT documents this HTTPS mirror at https://mirrors.mit.edu/ . Ubuntu's keyring remains authoritative.
  printf 'https://mirrors.mit.edu/ubuntu-ports\tpriority:0\nhttps://ports.ubuntu.com/ubuntu-ports\tpriority:1\n' > "$ports"
  chmod 0644 "$ports"
  sed -E -i 's#https?://ports\.ubuntu\.com/ubuntu-ports/?([[:space:]]|$)#mirror+file:/etc/apt/hive-ci-ports-mirrors.txt\1#g' "$ci_sources/ubuntu.sources"
fi
