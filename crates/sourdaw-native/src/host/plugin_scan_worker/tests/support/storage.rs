//! Storage-full fixtures shared by the attribution, watchdog and response-limit tests.

#[cfg(unix)]
use super::*;

/// A real `ExitStatus` for a process that exited with `code`, obtained
/// cheaply through `sh` rather than the real worker binary or a compiled
/// hostile CLAP fixture — nothing here depends on what actually crashed.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn exit_status_for_code(code: i32) -> ExitStatus {
    Command::new("sh")
        .args(["-c", &format!("exit {code}")])
        .status()
        .expect("sh should run")
}

/// A supervisor probe that met a full disk, as the OS reports one.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn storage_full_probe() -> std::io::Result<()> {
    Err(std::io::Error::from_raw_os_error(libc::ENOSPC))
}

/// Free space below [`ROOM_FOR_HELPER_ATTRIBUTION`] by one byte: a volume
/// already short before the helper started.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) const SHORT_VOLUME: Option<u64> =
    Some(ROOM_FOR_HELPER_ATTRIBUTION - 1);

/// Exactly [`ROOM_FOR_HELPER_ATTRIBUTION`] free: the least room for which
/// a full disk afterwards is the helper's doing.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) const ROOMY_VOLUME: Option<u64> =
    Some(ROOM_FOR_HELPER_ATTRIBUTION);

/// This spawn's free-space reading alone, for a binary with no earlier
/// run recorded.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn before_spawn(
    room_before_spawn: Option<u64>,
) -> FillEvidence {
    FillEvidence {
        room_before_spawn,
        recorded_consumption: None,
    }
}
