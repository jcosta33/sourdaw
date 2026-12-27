//! The registry store's tests, grouped by behavior with shared fixtures in `support`.

use super::*;
use daw_plugin_host::scanner::ScannedParameterDescriptor;
use std::fs::{File, FileTimes};
use std::time::{Duration, SystemTime};

mod support;

#[cfg(target_os = "macos")]
mod bundle_locations;
mod completed_scan_removals;
mod hydration_rows;
mod hydration_validation;
mod persist_io;
mod persistence_limits;
mod quarantine;
mod quarantine_verification;
mod rescan;
