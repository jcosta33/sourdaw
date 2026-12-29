#!/bin/sh
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd "$script_dir/.." && pwd)
cd "$repo_root"

# Checked before any build command runs, so a missing toolchain fails in
# seconds rather than after the gate has already started compiling.
if ! command -v cargo >/dev/null 2>&1; then
    printf '%s\n' \
        'error: cargo is not on PATH — the Rust workspace gate cannot run' \
        'run: rustup show (installs the toolchain pinned in rust-toolchain.toml)' >&2
    exit 1
fi

# The native crate is excluded: its platform dependencies and Node addon
# feature are linted and tested separately on each native platform.
#
# `--all-features` exists to compile daw-plugin-host's
# `engine-owned-command-fixture` feature, which is otherwise only reachable
# through sourdaw-native's dev-dependencies and would go ungated here.
#
# DEBUG ON PURPOSE — do not add `--release`. `assert_no_alloc`'s
# `disable_release` feature is on by default, so in a release build
# `assert_no_alloc(f)` is literally `f()`: every RT guard in
# the workspace becomes a no-op and the run passes while proving nothing. A
# real violation aborts, so it surfaces as SIGABRT rather than as a test
# failure.
#
# clippy runs first, and with `--all-targets`, because it is the cheap
# check-only pass that catches a test or bench that stopped compiling.
#
# The workspace lint tables decide what fails this run: a lint at `deny` is an
# error here. They hold no `warn` entries and `-D warnings` is not set, so the
# tables stay the single source of policy. The wasm-target pass is library-only
# because integration tests do not compile for wasm32.
#
# `cargo fmt --check` runs first because it is the cheapest of the three and
# needs no build at all. It covers the whole workspace, including crates the
# build legs exclude: formatting needs no platform-specific build features.
cargo fmt --all --check
cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features
# Idempotent: a no-op when the target is installed. The target is not pinned
# because the toolchain pin feeds the measurement and release dependency
# digests.
rustup target add wasm32-unknown-unknown
cargo clippy --target wasm32-unknown-unknown --package daw-dsp --package proof-chamber --package scoring --package daw-wasm-decoder --all-features
cargo test --workspace --exclude sourdaw-native --all-features
