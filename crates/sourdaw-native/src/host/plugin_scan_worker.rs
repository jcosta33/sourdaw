//! Plugin scan worker: argument role, response protocol, process containment and format backends.
//!
//! Every read that touches a plugin's own code runs only inside the bounded
//! `plugin_scan_worker` child process. This module owns the protocol that child
//! speaks and the supervision that bounds and contains it.
//!
//! The root is a facade: ownership lives in the nested modules below, and every
//! public or crate-visible path is re-exported here unchanged.

use crate::host::runtime_scope::RuntimeScopeRefusal;
use daw_plugin_host::scanner::{
    extract_clap_instance_metadata, extract_clap_metadata, ClapDescriptorMetadata, PluginFormat,
    ScanError, ScannedDescriptor, ScannedInstance,
};
use daw_plugin_host::vst3_scanner::{
    extract_vst3_instance_metadata, extract_vst3_metadata, Vst3ScanError,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

mod backend;
mod failure;
mod helper;
mod protocol;
#[cfg(test)]
mod tests;
mod tree;
#[cfg(unix)]
mod tree_report;
mod tree_sweep;
mod watchdog;

use backend::*;
use failure::*;
use helper::*;
use protocol::*;
use tree::*;
#[cfg(unix)]
use tree_report::*;
use tree_sweep::*;
use watchdog::*;

pub use backend::scan_descriptor_metadata;
pub use backend::scan_instance_metadata;
pub use backend::ScanAttempt;
pub use failure::response_limit_metadata_reason;
pub use failure::ScanFailure;
pub use helper::stop_plugin_scan_helpers;
pub use protocol::run_from_process_args;
pub use protocol::ScanWorkerCommand;
pub use protocol::INSTANCE_WORKER_ARGUMENT;
pub use protocol::SCAN_WORKER_COMMAND_ENV;
pub use protocol::WORKER_ARGUMENT;
pub(crate) use protocol::WORKER_TIMEOUT;
pub use watchdog::SCAN_PARENT_PID_ENV;
