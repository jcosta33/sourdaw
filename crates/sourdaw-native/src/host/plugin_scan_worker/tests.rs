//! The scan worker's tests, grouped by behavior with shared fixtures in `support`.

use super::*;
use daw_plugin_host::scanner::FormatScanSupport;
use daw_plugin_host::scanner::{ScannedInstanceCapabilities, ScannedParameterDescriptor};

mod support;

mod failure_classification;
mod plugin_fixtures;
mod response_limit;
mod scan_helper_process;
mod spawner_ties;
#[cfg(unix)]
mod storage_attribution;
mod supervision;
mod tree_supervisor;
mod watchdog;
mod worker_protocol;
