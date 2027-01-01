//! Storage-full attribution and response-directory space readings..

use super::support::*;
use super::*;

/// The hardening this exit code exists for (#2911): a systemic fault that
/// stops the worker from writing *any* response must not read as a
/// crashing plugin, or a single bad environment quarantines every
/// candidate the process ever touches on one scan. Each fault is the OS
/// error the supervisor's own probe meets, so the platform's mapping of it
/// is what is under test. Mutation this catches: dropping a kind from
/// `is_storage_fault`, or ignoring the probe's verdict.
#[cfg(unix)]
#[test]
fn an_exit_3_the_supervisors_probe_confirms_is_a_write_refusal() {
    let path = Path::new("/plugins/Innocent.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    for (fault, errno) in [
        ("full disk", libc::ENOSPC),
        ("exhausted quota", libc::EDQUOT),
        ("read-only filesystem", libc::EROFS),
        ("failing disk", libc::EIO),
    ] {
        let message = process_failure(path, &status, before_spawn(SHORT_VOLUME), || {
            Err(std::io::Error::from_raw_os_error(errno))
        });

        assert_eq!(message, write_refused("/plugins/Innocent.clap"), "{fault}");
        assert!(!message.is_process_failure(), "{fault}: {message}");
    }
}

/// #6936: a plugin can fill the volume and then exit 3, so a full disk
/// after a spawn onto a volume with room is the helper's own doing and
/// quarantines. Mutation this catches: dropping the free-space
/// attribution, or comparing with `>` so the boundary admits the plugin.
#[cfg(unix)]
#[test]
fn an_exit_3_that_filled_a_volume_with_room_quarantines() {
    let path = Path::new("/plugins/Filler.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    for (volume, room) in [
        ("room exactly at the bound", ROOMY_VOLUME),
        ("ample room", Some(u64::MAX)),
    ] {
        let message = process_failure(path, &status, before_spawn(room), storage_full_probe);

        assert_eq!(
            message,
            exited_unsuccessfully("/plugins/Filler.clap"),
            "{volume}"
        );
        assert!(message.is_process_failure(), "{volume}: {message}");
    }
}

/// The other side of #6936: a good plugin whose response meets a volume
/// that was already short before its helper started, or whose free space
/// could not be read, keeps the non-quarantining refusal. Mutation this
/// catches: attributing every full disk to the helper, or treating an
/// unreadable volume as one with room.
#[cfg(unix)]
#[test]
fn an_exit_3_on_a_volume_already_short_keeps_the_refusal() {
    let path = Path::new("/plugins/Innocent.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    for (volume, room) in [
        ("one byte short", SHORT_VOLUME),
        ("no room at all", Some(0)),
        ("unreadable free space", None),
    ] {
        let message = process_failure(path, &status, before_spawn(room), storage_full_probe);

        assert_eq!(message, write_refused("/plugins/Innocent.clap"), "{volume}");
        assert!(!message.is_process_failure(), "{volume}: {message}");
    }
}

/// The storage faults a plugin cannot produce, or that the free-space
/// reading cannot see, keep the refusal however much room the volume
/// had. Mutation this catches: attributing by free space for every
/// storage fault rather than for a full disk alone.
#[cfg(unix)]
#[test]
fn an_exit_3_storage_fault_free_space_cannot_explain_keeps_the_refusal_on_a_roomy_volume() {
    let path = Path::new("/plugins/Innocent.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    for (fault, errno) in [
        ("exhausted quota", libc::EDQUOT),
        ("read-only filesystem", libc::EROFS),
        ("failing disk", libc::EIO),
    ] {
        let message = process_failure(path, &status, before_spawn(ROOMY_VOLUME), || {
            Err(std::io::Error::from_raw_os_error(errno))
        });

        assert_eq!(message, write_refused("/plugins/Innocent.clap"), "{fault}");
        assert!(!message.is_process_failure(), "{fault}: {message}");
    }
}

/// The supervisor reads real free space through its pinned handle: the
/// reading is nonzero and agrees, within concurrent disk activity, with an
/// independent path-based `statvfs` of the same directory. Mutations this
/// catches: a constant reading, or dropping the block-size factor.
#[cfg(unix)]
#[test]
fn a_pinned_response_directory_reads_its_volumes_free_space() {
    crate::host::runtime_scope::RuntimeScope::test_in_process(
        concat!(
            module_path!(),
            "::a_pinned_response_directory_reads_its_volumes_free_space"
        ),
        |_root| {
            let directory = ResponseDirectory::create().unwrap();

            let pinned = directory.available_bytes().expect("a pinned reading");
            let by_path = available_bytes_by_path(&directory.path);

            assert!(pinned > 0, "a live volume has free space");
            assert!(
                pinned.abs_diff(by_path) <= 64 * 1024 * 1024,
                "pinned {pinned} bytes against {by_path} by path"
            );
        },
    );
}

/// `f_bavail * f_frsize` for `path`, read by path rather than through a
/// pinned descriptor.
#[cfg(unix)]
fn available_bytes_by_path(path: &Path) -> u64 {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` is NUL-terminated and outlives the call, and `stats`
    // is writable storage for one `statvfs`.
    let status = unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) };
    assert_eq!(status, 0);
    // SAFETY: `statvfs` returned 0, so it filled `stats`.
    let stats = unsafe { stats.assume_init() };
    widened(stats.f_bavail) * widened(stats.f_frsize)
}

/// The marker the stand-in helper leaves in its response directory, so a
/// storage reading can tell whether the helper has run yet.
#[cfg(unix)]
const HELPER_RAN_MARKER: &str = "helper-ran";

/// A volume with `room_before` free until the stand-in helper has run and
/// `room_after` once it has, whose disk is full by the time the supervisor
/// probes. Each reading records whether the helper had already run when it
/// was taken.
#[cfg(unix)]
struct FullDiskAfterSpawn {
    room_before: Option<u64>,
    room_after: Option<u64>,
    readings: std::sync::Arc<std::sync::Mutex<Vec<(&'static str, bool)>>>,
}

#[cfg(unix)]
impl FullDiskAfterSpawn {
    fn record(&self, reading: &'static str, directory: &ResponseDirectory) -> bool {
        let helper_ran = directory.path.join(HELPER_RAN_MARKER).exists();
        self.readings.lock().unwrap().push((reading, helper_ran));
        helper_ran
    }
}

#[cfg(unix)]
impl ResponseStorage for FullDiskAfterSpawn {
    fn available_bytes(&self, directory: &ResponseDirectory) -> Option<u64> {
        if self.record("free space", directory) {
            return self.room_after;
        }
        self.room_before
    }

    fn probe_write(&self, directory: &ResponseDirectory) -> std::io::Result<()> {
        self.record("probe", directory);
        storage_full_probe()
    }
}

/// A stand-in helper that marks its response directory and exits 3.
#[cfg(unix)]
fn exit_3_script() -> String {
    format!(": > \"$(dirname \"$out\")/{HELPER_RAN_MARKER}\"\nexit 3")
}

/// A stand-in helper that marks its response directory and answers.
#[cfg(unix)]
fn exit_0_script() -> String {
    format!(
            ": > \"$(dirname \"$out\")/{HELPER_RAN_MARKER}\"\nprintf '%s' '{VALID_RESPONSE}' > \"$out\"\nexit 0"
        )
}

/// One scan of `script` through the real spawn path onto `storage`'s
/// volume, for a binary whose earlier runs recorded
/// `recorded_consumption`. Returns the attempt and the order the
/// supervisor took its readings in.
#[cfg(unix)]
fn scan_onto(
    script: String,
    room_before: Option<u64>,
    room_after: Option<u64>,
    recorded_consumption: Option<u64>,
) -> (
    ScanAttempt<Vec<ScannedDescriptor>>,
    Vec<(&'static str, bool)>,
) {
    let readings = std::sync::Arc::default();
    let storage = FullDiskAfterSpawn {
        room_before,
        room_after,
        readings: std::sync::Arc::clone(&readings),
    };
    let attempt = scan_descriptor_observing(
        stand_in_launcher(script, BTreeMap::new()),
        storage,
        Path::new("/plugins/Stand-in.clap"),
        recorded_consumption,
    );
    let readings = readings.lock().unwrap().clone();
    (attempt, readings)
}

/// One exit 3 onto a disk that is full afterwards, with `room` free before
/// the spawn and no earlier run recorded.
#[cfg(unix)]
fn scan_exit_3_onto_full_disk(room: Option<u64>) -> (ScanFailure, Vec<(&'static str, bool)>) {
    let (attempt, readings) = scan_onto(exit_3_script(), room, Some(0), None);
    let error = attempt.result.expect_err("an exit 3 must fail the scan");
    (error, readings)
}

/// The readings an exit 3 takes: free space before the helper runs and
/// after it exits, then the probe.
#[cfg(unix)]
const EXIT_3_READINGS: [(&str, bool); 3] =
    [("free space", false), ("free space", true), ("probe", true)];

/// #6936 through the spawn path: the free space is read before the helper
/// runs, the probe after it, and a roomy volume the helper filled
/// quarantines. Mutations this catches: dropping the spawn-site reading,
/// or taking it after the helper has run.
#[cfg(unix)]
#[test]
fn a_helper_that_exits_3_onto_a_disk_it_filled_quarantines_through_the_spawn_path() {
    let (error, readings) = scan_exit_3_onto_full_disk(ROOMY_VOLUME);

    assert_eq!(readings, EXIT_3_READINGS);
    assert_eq!(error, exited_unsuccessfully("/plugins/Stand-in.clap"));
}

/// The sibling: the same exit onto a volume already short before the
/// spawn keeps the non-quarantining refusal.
#[cfg(unix)]
#[test]
fn a_helper_that_exits_3_onto_an_already_short_volume_keeps_the_refusal_through_the_spawn_path() {
    let (error, readings) = scan_exit_3_onto_full_disk(SHORT_VOLUME);

    assert_eq!(readings, EXIT_3_READINGS);
    assert_eq!(error, write_refused("/plugins/Stand-in.clap"));
}

/// A run that answers the scan is measured too: free space is read before
/// the spawn and again after the exit, and the fall between them is the
/// run's consumption. Mutation this catches: taking the after-exit
/// reading only on a failed exit, or not at all.
#[cfg(unix)]
#[test]
fn a_helper_that_exits_0_has_its_consumption_measured_after_it_exits() {
    let (attempt, readings) = scan_onto(exit_0_script(), Some(5_000), Some(4_000), None);

    assert_eq!(readings, [("free space", false), ("free space", true)]);
    assert_eq!(attempt.consumed_bytes, Some(1_000));
    assert_eq!(attempt.result.ok(), Some(Vec::new()));
}

/// #6943, the split fill: one run answers the scan after taking most of a
/// roomy volume, and the next exits 3 onto the short volume it left. The
/// first run's consumption, handed to the second, attributes the full
/// disk. Mutation this catches: ignoring the recorded consumption.
#[cfg(unix)]
#[test]
fn a_binary_that_filled_the_volume_on_an_earlier_run_quarantines_on_a_short_volume() {
    let (filled, _) = scan_onto(exit_0_script(), ROOMY_VOLUME, Some(0), None);
    assert!(filled.result.is_ok(), "the filling run answers the scan");

    let (attempt, _) = scan_onto(exit_3_script(), Some(0), Some(0), filled.consumed_bytes);

    assert_eq!(
        attempt.result.err(),
        Some(exited_unsuccessfully("/plugins/Stand-in.clap"))
    );
}

/// The regression pin for the user's own fill: an earlier run on a roomy
/// volume that consumed little, then an exit 3 onto a volume the user
/// filled between scans, keeps the refusal, as does one just under the
/// consumption bound. Mutation this catches: attributing by any earlier
/// room or any recorded consumption rather than by a run's own fill.
#[cfg(unix)]
#[test]
fn a_binary_scanned_on_a_roomy_volume_the_user_then_filled_keeps_the_refusal() {
    let (earlier, _) = scan_onto(
        exit_0_script(),
        ROOMY_VOLUME,
        ROOMY_VOLUME.map(|room| room - 1),
        None,
    );
    assert_eq!(earlier.consumed_bytes, Some(1));

    for (history, recorded_consumption) in [
        ("a small earlier run", earlier.consumed_bytes),
        (
            "just under the bound",
            Some(CONSUMPTION_FOR_HELPER_ATTRIBUTION - 1),
        ),
        ("no history", None),
    ] {
        let (attempt, _) = scan_onto(exit_3_script(), Some(0), Some(0), recorded_consumption);

        assert_eq!(
            attempt.result.err(),
            Some(write_refused("/plugins/Stand-in.clap")),
            "{history}"
        );
    }
}

/// Which probe errors keep the non-quarantining refusal. Systemic storage
/// faults, including a failing disk's EIO, refuse: quarantining there
/// would blame every good plugin. Permission and missing-entry errors are
/// what a same-user plugin can arrange on the supervisor's 0700
/// directory, so they must stay rejected. Mutation this catches: dropping
/// the EIO match, or admitting `PermissionDenied`.
#[cfg(unix)]
#[test]
fn only_storage_faults_count_as_genuine_write_refusals() {
    use std::io::{Error, ErrorKind};
    let cases = [
        ("StorageFull", Error::from(ErrorKind::StorageFull), true),
        ("QuotaExceeded", Error::from(ErrorKind::QuotaExceeded), true),
        (
            "ReadOnlyFilesystem",
            Error::from(ErrorKind::ReadOnlyFilesystem),
            true,
        ),
        ("EIO", Error::from_raw_os_error(libc::EIO), true),
        (
            "PermissionDenied",
            Error::from(ErrorKind::PermissionDenied),
            false,
        ),
        ("EACCES", Error::from_raw_os_error(libc::EACCES), false),
        ("NotFound", Error::from(ErrorKind::NotFound), false),
        ("ENOENT", Error::from_raw_os_error(libc::ENOENT), false),
    ];
    for (name, error, refuses) in cases {
        assert_eq!(is_storage_fault(&error), refuses, "{name}: {error}");
    }
}

/// #6662: the plugin runs inside the helper and can exit 3 itself. An exit
/// 3 the supervisor's own write contradicts — it succeeds, or fails in a
/// way a same-user process can arrange on the directory — is the plugin's,
/// and quarantines. Mutation this catches: trusting the exit code alone.
#[cfg(unix)]
#[test]
fn an_exit_3_the_supervisors_probe_contradicts_is_a_process_failure() {
    let path = Path::new("/plugins/Hostile.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    for (probe, errno) in [
        ("writable", None),
        ("permission denied", Some(libc::EACCES)),
        ("operation not permitted", Some(libc::EPERM)),
        ("probe already present", Some(libc::EEXIST)),
    ] {
        for room in [SHORT_VOLUME, ROOMY_VOLUME] {
            let message = process_failure(path, &status, before_spawn(room), || {
                errno.map_or(Ok(()), |errno| {
                    Err(std::io::Error::from_raw_os_error(errno))
                })
            });

            assert_eq!(
                message,
                exited_unsuccessfully("/plugins/Hostile.clap"),
                "{probe} on {room:?}"
            );
            assert!(message.is_process_failure(), "{probe}: {message}");
        }
    }
}

/// The other half: every other non-zero exit — a crash, `Malformed`, no
/// backend — must keep classifying as a process failure exactly as
/// before this exit code existed, whatever the probe would have said.
#[cfg(unix)]
#[test]
fn any_other_nonzero_exit_still_reads_as_a_process_failure() {
    let path = Path::new("/plugins/Hostile.clap");
    let status = exit_status_for_code(2);

    let message = process_failure(
        path,
        &status,
        before_spawn(SHORT_VOLUME),
        storage_full_probe,
    );

    assert!(
        message.is_process_failure(),
        "a crash's exit code must still quarantine the binary: {message}"
    );
}
