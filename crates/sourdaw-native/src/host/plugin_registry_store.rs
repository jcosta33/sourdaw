//! The plugin scan registry's file.
//!
//! Scanning is expensive, and its result is the table plugin activation
//! resolves against. Holding that table in memory only meant every relaunch
//! started with an empty registry, so reopening a saved project failed every
//! plugin it contained until the user ran a scan by hand (#2271). This module
//! is the durable half: written after a scan, read back before the first
//! plugin-touching command.
//!
//! The file is not authority. Nothing in it widens what may be loaded — every
//! entry is re-checked against [`PluginScanPolicy`] on the way in, so a
//! hand-edited file can still only describe plugins the live policy would
//! authorize anyway, and the path it names is re-checked for absoluteness and
//! symlink components at that moment rather than trusted from when it was
//! written.
//!
//! What the file *is* trusted for, verbatim, is everything a scan learned about
//! a plugin: the path and descriptor identity activation resolves by, and the
//! metadata a scan would otherwise re-read — which the walk republishes for an
//! unchanged file rather than spawning its helpers again ([`ScanRow`],
//! [`PluginRegistryStore::reusable_rows`]). The stored fingerprint gates
//! staleness, not authenticity: it can tell that the file at that path has
//! changed since the scan, and it can tell nothing whatsoever about whether the
//! bytes there were ever the plugin the row claims. An attacker who can write
//! this file can point an authorized key at any other policy-authorized plugin,
//! and describe it to the browser however they like, and the fingerprint will
//! agree. What they cannot do through it is make a plugin loadable that the
//! live policy would refuse. Anything stronger — a content hash, a signature —
//! would be a different mechanism; do not build on the weaker one as if it were
//! that.
//!
//! A file this build cannot parse, or one carrying a different schema version,
//! is treated as absent: the registry stays empty and a scan refills it, which
//! is exactly the state a first run is in. Reading half of it is never an
//! option — a partially populated lookup table is indistinguishable, from the
//! user's side, from the missing-plugin bug this module exists to fix.
//!
//! Registry I/O is control-side only. Every entry point here touches the
//! filesystem and must never be reached from the audio callback.

use crate::commands::filesystem::APP_DIR_NAME;
use crate::commands::plugins::{MAX_SCAN_CANDIDATES, SCANNED_PLUGIN_KEY_CAPACITY};
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::runtime_scope::RuntimeScopeRefusal;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::scanner::{self, PluginFormat, ScannedPlugin};
use daw_plugin_host::vst3_module;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Instant, UNIX_EPOCH};

mod io;
mod location;
mod persisted;
mod persistence;
mod quarantine;
mod rescan;
mod state;
mod store;
#[cfg(test)]
mod tests;

use io::*;
use location::*;
use persisted::*;
#[allow(unused_imports)]
use rescan::*;
use state::*;
#[allow(unused_imports)]
use store::*;

pub(crate) use location::plugin_file_fingerprint;
pub(crate) use location::plugin_file_path;
#[cfg(test)]
pub(crate) use location::scanned_binary_location;
#[allow(unused_imports)]
// Preserved crate-visible path; the tests import the fingerprint helpers directly.
pub(crate) use location::scanned_file_fingerprint;
#[allow(unused_imports)]
// Preserved crate-visible path; the tests import the path helpers directly.
pub(crate) use location::scanned_file_path;
pub use location::FileFingerprint;
pub use location::FileIdentity;
pub use persisted::PersistedPluginEntry;
pub use persisted::PersistedQuarantineEntry;
pub use persisted::PersistedScanConsumption;
pub use persisted::PersistedScanRegistry;
pub use persisted::ScanRow;
pub use persisted::SCAN_CONSUMPTION_WINDOW_MS;
pub use rescan::InconclusiveOutcome;
pub use rescan::RescanAttempt;
pub use rescan::RescanClaim;
pub use state::CompletedScanScope;
pub use store::PluginRegistryStore;
