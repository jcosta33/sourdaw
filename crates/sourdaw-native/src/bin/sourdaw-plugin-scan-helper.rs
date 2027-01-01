//! The Sourdaw plugin-scan leaf helper.
//!
//! In a packaged build the application binary is the Electron runtime, whose
//! Node role packaging fuses off (`RunAsNode: false`), so it cannot be
//! re-executed as a plain interpreter to run a script. A leaf worker started
//! that way would launch the full application instead, never inspect the
//! plugin, and every scan would time out. This executable exists so the leaf
//! never needs the application runtime at all: it is a standalone process that
//! reads the bounded scan-worker argument contract and extracts one plugin's
//! metadata through `run_plugin_scan_worker_from_process_args`.
//!
//! This binary shares its package with `sourdaw-native`'s `cdylib` Node
//! addon, and this workspace's release profile builds with `lto = true`
//! while the workspace sets `-Cembed-bitcode=no` globally — a combination
//! `rustc` refuses for a final-linked `bin` crate-type artifact (an `rlib` or
//! `cdylib` under the same flags links fine). Cargo has no per-package `lto`
//! override, only a whole-profile one, so the addon is built with `--lib`
//! (never building this bin under the LTO profile) and this bin is built
//! separately with the `CARGO_PROFILE_RELEASE_LTO=false` environment override —
//! Cargo's documented per-invocation profile-key override — under its own
//! `--target-dir` so the two LTO settings never invalidate each other's build
//! caches. That keeps the workspace manifest, its wasm source-hash closure, and
//! its lockfile untouched by this executable's own build requirements.
//!
//! The scan policy names this binary through `SOURDAW_PLUGIN_SCAN_WORKER_COMMAND`
//! and launches it directly — no shell runtime, Electron or otherwise, is ever
//! re-entered to inspect a plugin.
//!
//! On Unix the policy starts this executable twice per candidate: once as the
//! trusted tree supervisor, which runs no plugin code, and once, under it, as
//! the leaf that does. The supervisor's marker comes first in its arguments,
//! followed by the leaf's whole command line; it watches the application,
//! relays the leaf's exit status, and kills whatever the leaf's tree leaves
//! behind on every way out. Both roles are read by the same argument contract.
//!
//! Started with no worker marker in its arguments, this process is not being
//! asked to scan anything: it prints why it exists to stderr and exits 2
//! rather than silently doing nothing.

#![cfg_attr(
    test,
    allow(clippy::unwrap_used, reason = "tests assert by unwrapping")
)]

fn main() {
    match sourdaw_native::run_plugin_scan_worker_from_process_args() {
        Some(exit_code) => std::process::exit(exit_code),
        None => {
            eprintln!(
                "sourdaw-plugin-scan-helper is the Sourdaw plugin scan helper executable; \
                 it is launched by the application and is not meant to be run directly."
            );
            std::process::exit(2);
        }
    }
}
