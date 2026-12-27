//! Constructors for the `ScanFailure` values the failure-classification tests compare.

use super::*;

pub(in crate::host::plugin_scan_worker) fn exited_unsuccessfully(path: &str) -> ScanFailure {
    ScanFailure::ExitedUnsuccessfully {
        path: PathBuf::from(path),
    }
}

pub(in crate::host::plugin_scan_worker) fn tampered(path: &str) -> ScanFailure {
    ScanFailure::ResponseTampered {
        path: PathBuf::from(path),
    }
}

pub(in crate::host::plugin_scan_worker) fn write_refused(path: &str) -> ScanFailure {
    ScanFailure::ResponseWriteRefused {
        path: PathBuf::from(path),
    }
}
