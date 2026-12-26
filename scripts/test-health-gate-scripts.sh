#!/bin/sh
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd "$script_dir/.." && pwd)
temp_root=$(mktemp -d "${TMPDIR:-/tmp}/sourdaw-health-gates.XXXXXX")
temp_root=$(CDPATH= cd "$temp_root" && pwd -P)
fake_bin="$temp_root/bin"

cleanup() {
    rm -rf "$temp_root"
}
trap cleanup 0
trap 'exit 1' 1 2 15

mkdir -p \
    "$fake_bin" \
    "$temp_root/scripts" \
    "$temp_root/server"
cp "$repo_root/scripts/health-gates-server.sh" "$temp_root/scripts/health-gates-server.sh"
cp "$repo_root/scripts/health-gates-rust.sh" "$temp_root/scripts/health-gates-rust.sh"
cp "$repo_root/scripts/run-gitleaks-history-scan.sh" "$temp_root/scripts/run-gitleaks-history-scan.sh"
cp "$repo_root/scripts/assert-deployment-isolation.sh" "$temp_root/scripts/assert-deployment-isolation.sh"
cp "$repo_root/.gitleaks.toml" "$temp_root/.gitleaks.toml"
cp "$repo_root/.gitleaksignore" "$temp_root/.gitleaksignore"

printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "npm %s\n" "$*" >> "$COMMAND_LOG"' \
    'if [ "${FAKE_SERVER_DEPS:-ready}" = "missing" ] && [ "${3:-}" = "ls" ]; then' \
    '    exit 1' \
    'fi' \
    'if [ "${NODE_ENV:-}" = "production" ] && [ "${3:-}" = "ls" ]; then' \
    '    case " $* " in *" --include=dev "*) ;; *) exit 42 ;; esac' \
    'fi' \
    'if [ "${1:-}" = "test" ]; then' \
    '    exit "${FAKE_SERVER_TEST_STATUS:-0}"' \
    'fi' \
    > "$fake_bin/npm"
printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "cargo %s\n" "$*" >> "$COMMAND_LOG"' \
    'case "${1:-}" in' \
    '    clippy) exit "${FAKE_CARGO_CLIPPY_STATUS:-0}" ;;' \
    '    test) exit "${FAKE_CARGO_TEST_STATUS:-0}" ;;' \
    'esac' \
    > "$fake_bin/cargo"
printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "rustup %s\n" "$*" >> "$COMMAND_LOG"' \
    > "$fake_bin/rustup"
cat > "$fake_bin/curl" <<'SH'
#!/bin/sh
set -eu
printf 'curl %s\n' "$*" >> "$COMMAND_LOG"
output=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --output)
            shift
            output=$1
            ;;
    esac
    shift
done
test -n "$output"
printf 'fake gitleaks archive\n' > "$output"
SH
cat > "$fake_bin/sha256sum" <<'SH'
#!/bin/sh
set -eu
printf 'sha256sum %s\n' "$*" >> "$COMMAND_LOG"
if IFS= read -r digest_line; then
    printf 'sha256sum stdin: %s\n' "$digest_line" >> "$COMMAND_LOG"
fi
exit "${FAKE_SHA256SUM_STATUS:-0}"
SH
cat > "$fake_bin/tar" <<'SH'
#!/bin/sh
set -eu
printf 'tar %s\n' "$*" >> "$COMMAND_LOG"
extract_dir=
while [ "$#" -gt 0 ]; do
    case "$1" in
        -C)
            shift
            extract_dir=$1
            ;;
    esac
    shift
done
test -n "$extract_dir"
mkdir -p "$extract_dir"
cat > "$extract_dir/gitleaks" <<'GITLEAKS'
#!/bin/sh
set -eu
printf 'gitleaks %s\n' "$*" >> "$COMMAND_LOG"
exit "${FAKE_GITLEAKS_STATUS:-0}"
GITLEAKS
chmod +x "$extract_dir/gitleaks"
SH
chmod +x "$fake_bin/npm" "$fake_bin/cargo" "$fake_bin/rustup" "$fake_bin/curl" "$fake_bin/sha256sum" "$fake_bin/tar"

gitleaks_version=8.30.1
gitleaks_sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
gitleaks_url="https://github.com/gitleaks/gitleaks/releases/download/v${gitleaks_version}/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_target="$temp_root/gitleaks-target"
mkdir -p "$gitleaks_target"

gitleaks_runner_temp="$temp_root/gitleaks-runner"
mkdir -p "$gitleaks_runner_temp"
gitleaks_archive="$gitleaks_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_dir="$gitleaks_runner_temp/gitleaks-${gitleaks_version}"
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-success.log" \
    RUNNER_TEMP="$gitleaks_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $gitleaks_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $gitleaks_archive" \
    "tar -xzf $gitleaks_archive -C $gitleaks_dir gitleaks" \
    "gitleaks git --config $temp_root/.gitleaks.toml --gitleaks-ignore-path $temp_root/.gitleaksignore --ignore-gitleaks-allow --no-banner --no-color --redact=100 --verbose --exit-code=1 --log-opts=--all $gitleaks_target" \
    > "$temp_root/expected-gitleaks-success.log"
diff -u "$temp_root/expected-gitleaks-success.log" "$temp_root/gitleaks-success.log"

gitleaks_override_runner_temp="$temp_root/gitleaks-override-runner"
mkdir -p "$gitleaks_override_runner_temp"
gitleaks_override_archive="$gitleaks_override_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_override_dir="$gitleaks_override_runner_temp/gitleaks-${gitleaks_version}"
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-override.log" \
    RUNNER_TEMP="$gitleaks_override_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    GITLEAKS_EXIT_CODE=79 \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $gitleaks_override_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $gitleaks_override_archive" \
    "tar -xzf $gitleaks_override_archive -C $gitleaks_override_dir gitleaks" \
    "gitleaks git --config $temp_root/.gitleaks.toml --gitleaks-ignore-path $temp_root/.gitleaksignore --ignore-gitleaks-allow --no-banner --no-color --redact=100 --verbose --exit-code=79 --log-opts=--all $gitleaks_target" \
    > "$temp_root/expected-gitleaks-override.log"
diff -u "$temp_root/expected-gitleaks-override.log" "$temp_root/gitleaks-override.log"

bad_checksum_runner_temp="$temp_root/gitleaks-bad-checksum-runner"
mkdir -p "$bad_checksum_runner_temp"
bad_checksum_archive="$bad_checksum_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-bad-checksum.log" \
    RUNNER_TEMP="$bad_checksum_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    FAKE_SHA256SUM_STATUS=44 \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null 2>&1
bad_checksum_status=$?
set -e
test "$bad_checksum_status" -eq 44
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $bad_checksum_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $bad_checksum_archive" \
    > "$temp_root/expected-gitleaks-bad-checksum.log"
diff -u "$temp_root/expected-gitleaks-bad-checksum.log" "$temp_root/gitleaks-bad-checksum.log"

# The isolation grader the daily web train runs after it deploys. The whole
# point of the check is which response it grades and which it refuses, so it is
# executed here against a fake curl answering fixture responses per hostname —
# real `curl --head` framing, CRLF line endings and all — rather than read for
# substrings.
isolation_bin="$temp_root/bin-isolation"
isolation_responses="$temp_root/isolation-responses"
mkdir -p "$isolation_bin" "$isolation_responses"
cat > "$isolation_bin/curl" <<'SH'
#!/bin/sh
set -eu
url=
for argument in "$@"; do
    case "$argument" in
        https://*)
            url=$argument
            ;;
    esac
done
host=${url#https://}
host=${host%/}
if [ ! -f "$ISOLATION_RESPONSES/$host" ]; then
    printf 'no fixture response for %s\n' "$host" >&2
    exit 6
fi
cat "$ISOLATION_RESPONSES/$host"
SH
chmod +x "$isolation_bin/curl"

write_isolation_response() {
    response_host=$1
    shift
    : > "$isolation_responses/$response_host"
    for response_line in "$@"; do
        printf '%s\r\n' "$response_line" >> "$isolation_responses/$response_host"
    done
    printf '\r\n' >> "$isolation_responses/$response_host"
}

write_isolation_response 'restricted.vercel.app' \
    'HTTP/2 302 ' \
    'location: https://vercel.com/sso-api?url=https%3A%2F%2Frestricted.vercel.app%2F' \
    'content-length: 0'
write_isolation_response 'also-restricted.vercel.app' \
    'HTTP/2 302 ' \
    'location: https://vercel.com/sso-api?url=https%3A%2F%2Falso-restricted.vercel.app%2F' \
    'content-length: 0'
write_isolation_response 'app.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin' \
    'cross-origin-embedder-policy: require-corp'
write_isolation_response 'no-coep.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin'
# `same-origin-allow-popups` contains `same-origin` and is not cross-origin
# isolated: the whole reason both header matches are anchored to the line.
write_isolation_response 'popups.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin-allow-popups' \
    'cross-origin-embedder-policy: require-corp'
# A redirect that is not the Vercel Authentication one is not a reason to skip
# a domain: it is a domain that did not answer, and the run fails on it. The
# location is on vercel.com but is not `/sso-api`, so a skip condition widened
# to the host alone would wrongly pass this domain over.
write_isolation_response 'moved.sourdaw.studio' \
    'HTTP/2 301 ' \
    'location: https://vercel.com/login' \
    'content-length: 0'

run_isolation_case() {
    isolation_case=$1
    isolation_aliases=$2
    set +e
    PATH="$isolation_bin:$PATH" \
        ISOLATION_RESPONSES="$isolation_responses" \
        RUNNER_TEMP="$temp_root/isolation-runner-$isolation_case" \
        ALIASES="$isolation_aliases" \
        sh "$temp_root/scripts/assert-deployment-isolation.sh" \
        > "$temp_root/isolation-$isolation_case.out" 2>&1
    isolation_status=$?
    set -e
}

run_isolation_case skipped-then-graded 'restricted.vercel.app app.sourdaw.studio'
isolation_skipped_then_graded_status=$isolation_status
test "$isolation_skipped_then_graded_status" -eq 0
grep -qF 'https://restricted.vercel.app/ is behind Vercel Authentication; not a public production domain' \
    "$temp_root/isolation-skipped-then-graded.out"
grep -qF 'https://app.sourdaw.studio/ is cross-origin isolated' "$temp_root/isolation-skipped-then-graded.out"

run_isolation_case all-restricted 'restricted.vercel.app also-restricted.vercel.app'
isolation_all_restricted_status=$isolation_status
test "$isolation_all_restricted_status" -eq 1
grep -qF 'no public production domain answered for this deployment' "$temp_root/isolation-all-restricted.out"
if grep -qF 'is cross-origin isolated' "$temp_root/isolation-all-restricted.out"; then
    printf 'a run in which every alias was restricted must grade no domain\n' >&2
    exit 1
fi

run_isolation_case missing-coep 'no-coep.sourdaw.studio'
isolation_missing_coep_status=$isolation_status
test "$isolation_missing_coep_status" -eq 1
grep -qF 'https://no-coep.sourdaw.studio/ is missing cross-origin-embedder-policy: require-corp' \
    "$temp_root/isolation-missing-coep.out"

run_isolation_case allow-popups 'popups.sourdaw.studio'
isolation_allow_popups_status=$isolation_status
test "$isolation_allow_popups_status" -eq 1
grep -qF 'https://popups.sourdaw.studio/ is missing cross-origin-opener-policy: same-origin' \
    "$temp_root/isolation-allow-popups.out"

run_isolation_case foreign-redirect 'moved.sourdaw.studio'
isolation_foreign_redirect_status=$isolation_status
test "$isolation_foreign_redirect_status" -eq 1
grep -qF 'https://moved.sourdaw.studio/ answered 301' "$temp_root/isolation-foreign-redirect.out"

set +e
PATH="$isolation_bin:$PATH" \
    ISOLATION_RESPONSES="$isolation_responses" \
    RUNNER_TEMP="$temp_root/isolation-runner-unset" \
    sh "$temp_root/scripts/assert-deployment-isolation.sh" > "$temp_root/isolation-unset.out" 2>&1
isolation_unset_status=$?
set -e
test "$isolation_unset_status" -ne 0
grep -qF 'ALIASES must be set to the public production aliases to grade' "$temp_root/isolation-unset.out"

# A PATH that has no cargo at all, used to prove the Rust gate's missing
# toolchain precondition. `sh` and `dirname` are the only external commands
# needed to reach the precondition, so they are the only ones linked in.
no_cargo_bin="$temp_root/bin-no-cargo"
mkdir -p "$no_cargo_bin"
ln -s "$(command -v sh)" "$no_cargo_bin/sh"
ln -s "$(command -v dirname)" "$no_cargo_bin/dirname"

# The collaboration server gate, swept since #3516 split it out of the shared
# script: the dependency precondition fires before any build, the success path
# runs exactly the server test and build, and a server test failure propagates
# npm's own exit code.
set +e
server_output=$(PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-missing.log" \
    FAKE_SERVER_DEPS=missing \
    sh "$temp_root/scripts/health-gates-server.sh" 2>&1)
server_status=$?
set -e
test "$server_status" -eq 1
case "$server_output" in
    *'run: npm --prefix server ci'*) ;;
    *) exit 1 ;;
esac
printf '%s\n' 'npm --prefix server ls --depth=0 --silent --include=dev' > "$temp_root/expected-server-missing.log"
diff -u "$temp_root/expected-server-missing.log" "$temp_root/server-missing.log"

PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-success.log" \
    NODE_ENV=production \
    npm_config_omit=dev \
    sh "$temp_root/scripts/health-gates-server.sh" >/dev/null
printf '%s\n' \
    'npm --prefix server ls --depth=0 --silent --include=dev' \
    'npm test' \
    'npm run build' \
    > "$temp_root/expected-server-success.log"
diff -u "$temp_root/expected-server-success.log" "$temp_root/server-success.log"

set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-test-failure.log" \
    FAKE_SERVER_TEST_STATUS=23 \
    sh "$temp_root/scripts/health-gates-server.sh" >/dev/null 2>&1
server_test_status=$?
set -e
test "$server_test_status" -eq 23
printf '%s\n' \
    'npm --prefix server ls --depth=0 --silent --include=dev' \
    'npm test' \
    > "$temp_root/expected-server-test-failure.log"
diff -u "$temp_root/expected-server-test-failure.log" "$temp_root/server-test-failure.log"

# The Rust workspace gate carries the toolchain precondition the split moved
# out of the server script. The no-cargo PATH proves it fails in seconds, and
# the still-empty command log proves no build command ran before it.
: > "$temp_root/no-cargo.log"
set +e
no_cargo_output=$(PATH="$no_cargo_bin" \
    COMMAND_LOG="$temp_root/no-cargo.log" \
    sh "$temp_root/scripts/health-gates-rust.sh" 2>&1)
no_cargo_status=$?
set -e
test "$no_cargo_status" -eq 1
case "$no_cargo_output" in
    *'error: cargo is not on PATH'*) ;;
    *) exit 1 ;;
esac
: > "$temp_root/expected-no-cargo.log"
diff -u "$temp_root/expected-no-cargo.log" "$temp_root/no-cargo.log"

PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-success.log" \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    'rustup target add wasm32-unknown-unknown' \
    'cargo clippy --target wasm32-unknown-unknown --package daw-dsp --package proof-chamber --package scoring --package daw-wasm-decoder --all-features' \
    'cargo test --workspace --exclude sourdaw-native --all-features' \
    > "$temp_root/expected-rust-success.log"
diff -u "$temp_root/expected-rust-success.log" "$temp_root/rust-success.log"

# A failing Rust workspace must fail the gate with cargo's own exit code, and
# must stop before the remaining legs run.
set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-clippy-failure.log" \
    FAKE_CARGO_CLIPPY_STATUS=101 \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null 2>&1
rust_clippy_status=$?
set -e
test "$rust_clippy_status" -eq 101
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    > "$temp_root/expected-rust-clippy-failure.log"
diff -u "$temp_root/expected-rust-clippy-failure.log" "$temp_root/rust-clippy-failure.log"

set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-test-failure.log" \
    FAKE_CARGO_TEST_STATUS=134 \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null 2>&1
rust_test_status=$?
set -e
test "$rust_test_status" -eq 134
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    'rustup target add wasm32-unknown-unknown' \
    'cargo clippy --target wasm32-unknown-unknown --package daw-dsp --package proof-chamber --package scoring --package daw-wasm-decoder --all-features' \
    'cargo test --workspace --exclude sourdaw-native --all-features' \
    > "$temp_root/expected-rust-test-failure.log"
diff -u "$temp_root/expected-rust-test-failure.log" "$temp_root/rust-test-failure.log"

printf '%s\n' \
    "missing server dependencies exit: $server_status" \
    'collaboration server dependency check and build sequence: PASS' \
    "server test failure exit: $server_test_status" \
    "missing cargo exit: $no_cargo_status" \
    'rust workspace fmt, clippy and test sequence: PASS' \
    "cargo clippy failure exit: $rust_clippy_status" \
    "cargo test failure exit (SIGABRT): $rust_test_status" \
    'gitleaks helper scan argv: PASS' \
    "gitleaks helper bad checksum exit: $bad_checksum_status" \
    'gitleaks helper bad checksum stops before extract/scan: PASS' \
    "isolation grader skipped-then-graded exit: $isolation_skipped_then_graded_status" \
    "isolation grader all-restricted exit: $isolation_all_restricted_status" \
    "isolation grader missing-COEP exit: $isolation_missing_coep_status" \
    "isolation grader same-origin-allow-popups exit: $isolation_allow_popups_status" \
    "isolation grader foreign-redirect exit: $isolation_foreign_redirect_status" \
    "isolation grader unset ALIASES exit: $isolation_unset_status" \
    'rust workspace gate failure propagation: PASS'
