//! Unix tree-supervisor socket report: parsing, failure mapping and orphan cleanup.

use super::*;

/// The tree supervisor's report to the application, written on the socket
/// they share as one record per line, each a kind byte and its text:
///
/// - [`TREE_REPORT_SPAWNING`], before the helper is spawned. From here on
///   plugin code may run, so a supervisor that dies with no further record
///   is a process failure, as a helper dying on its own always was.
/// - [`TREE_REPORT_SPAWN_REFUSED`] with the reason, when the spawn failed.
/// - [`TREE_REPORT_STARTED`] with the helper's pid, once it runs.
/// - [`TREE_REPORT_UNOBSERVABLE`] with the reason, when the supervisor lost
///   track of its helper.
/// - [`TREE_REPORT_DONE`], after the supervisor's own end path has killed
///   the tree; it is missing only when the supervisor died outside it.
///
/// Only the supervisor holds its end: the helper's standard input is null,
/// so no plugin process inherits it. The report lets the application tell
/// its own refusals, which never quarantine, from a helper's exit, which the
/// supervisor relays unchanged, and tells it when the tree is its to end
/// ([`kill_orphaned_helper_group`]).
pub(super) const TREE_REPORT_SPAWNING: u8 = b'P';

pub(super) const TREE_REPORT_SPAWN_REFUSED: u8 = b'F';

pub(super) const TREE_REPORT_STARTED: u8 = b'R';

pub(super) const TREE_REPORT_UNOBSERVABLE: u8 = b'U';

pub(super) const TREE_REPORT_DONE: u8 = b'D';

pub(super) const TREE_REPORT_MAX_BYTES: usize = 1024;

/// A tree supervisor's report, as the application read it after the
/// supervisor exited. See [`TREE_REPORT_SPAWNING`] for the records.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct TreeReport {
    pub(super) spawning: bool,
    pub(super) spawn_refused: Option<String>,
    pub(super) helper: Option<libc::pid_t>,
    pub(super) unobservable: Option<String>,
    pub(super) done: bool,
}

pub(super) fn parse_tree_report(bytes: &[u8]) -> TreeReport {
    let mut report = TreeReport::default();
    for record in bytes.split(|byte| *byte == b'\n') {
        let Some((&kind, text)) = record.split_first() else {
            continue;
        };
        match kind {
            TREE_REPORT_SPAWNING => report.spawning = true,
            TREE_REPORT_SPAWN_REFUSED => {
                report.spawn_refused = Some(String::from_utf8_lossy(text).into_owned());
            }
            TREE_REPORT_STARTED => {
                report.helper = std::str::from_utf8(text)
                    .ok()
                    .and_then(|pid| pid.parse().ok())
                    .filter(|pid| *pid > 1);
            }
            TREE_REPORT_UNOBSERVABLE => {
                report.unobservable = Some(String::from_utf8_lossy(text).into_owned());
            }
            TREE_REPORT_DONE => report.done = true,
            _ => {}
        }
    }
    report
}

/// What a tree supervisor's report says about the exit the application
/// observed: nothing when the exit stands as the helper's, or the refusal
/// that replaces it.
///
/// Only a supervisor that never reached its helper's spawn is a refusal:
/// a failed spawn, or a supervisor that ended before saying it was about to
/// spawn. No plugin code can have run then. Once the spawning record is
/// written, a supervisor that dies before or after reporting the start — a
/// plugin killing its parent, say — leaves its own signal death as the exit,
/// which reads as the process failure a helper dying on its own always did,
/// and quarantines.
pub(super) fn tree_report_refusal(report: &TreeReport) -> Option<ScanFailure> {
    if let Some(reason) = &report.spawn_refused {
        return Some(ScanFailure::HelperUnstartable {
            cause: reason.clone(),
        });
    }
    if let Some(reason) = &report.unobservable {
        return Some(ScanFailure::HelperUnobservable {
            cause: reason.clone(),
        });
    }
    if !report.spawning {
        return Some(ScanFailure::SupervisorEndedEarly);
    }
    None
}

/// End the group of a helper whose tree supervisor died outside its own end
/// path, which is what the report's missing done record says. The helper
/// itself dies with the supervisor on Linux (`PR_SET_PDEATHSIG`) and by its
/// parent watch on macOS, but neither reaches the rest of its group, and
/// before supervision the application killed that group itself.
///
/// The helper leads its group, so the group's id is the helper's pid, and
/// that id stays allocated while any member of the group lives: neither
/// Linux nor macOS hands out a pid that is still a live group's id. So
/// while the group has members, `kill(-pid)` reaches exactly the helper's
/// group, and an empty group leaves nothing to kill. The one case it could
/// miss is the group emptying, its id being handed to a new process, and
/// that process leading a group of its own, all between the supervisor's
/// reap and this call: a window of microseconds against a pid space that
/// must wrap around first. The helper's own pid is never signalled here, so
/// [`kill_led_group`] does not apply: nothing pins a pid whose process
/// another reaper may already have freed.
///
/// A descendant that left the group with `setsid` is out of this kill's
/// reach: its parent chain ran through the dead supervisor, so it has
/// reparented to init or launchd, and no walk from the application finds
/// it. The sweep by the scan's tree token that follows ends it
/// ([`sweep_scan_tree`]).
pub(super) fn kill_orphaned_helper_group(report: &TreeReport) {
    if report.done {
        return;
    }
    if let Some(helper) = report.helper {
        send_group_signal(helper, libc::SIGKILL);
    }
}
