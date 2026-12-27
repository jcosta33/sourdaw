//! Shared scan-worker test fixtures, grouped by fixture role.

use super::*;

mod failure;
mod hostile_clap;
mod process;
mod scan;
mod storage;

pub(in crate::host::plugin_scan_worker) use failure::*;
pub(in crate::host::plugin_scan_worker) use hostile_clap::*;
pub(in crate::host::plugin_scan_worker) use process::*;
pub(in crate::host::plugin_scan_worker) use scan::*;
pub(in crate::host::plugin_scan_worker) use storage::*;
