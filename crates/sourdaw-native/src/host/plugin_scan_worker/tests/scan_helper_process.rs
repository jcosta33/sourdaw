//! Stand-in and real scan helper process protocol behavior..

use super::support::*;
use super::*;

/// The real worker entry, re-entered from this test binary with the
/// descriptor pass's arguments handed over by environment, because the
/// test harness would refuse the worker marker as an unknown option.
#[test]
fn real_worker_entry_child() {
    let (Some(plugin_path), Some(response_path)) = (
        std::env::var_os(REAL_WORKER_PLUGIN_ENV),
        std::env::var_os(REAL_WORKER_RESPONSE_ENV),
    ) else {
        return;
    };
    let code = run_from_args([
        OsString::from("sourdaw-real-worker-child"),
        OsString::from(WORKER_ARGUMENT),
        OsString::from(PluginFormat::Clap.wire_name()),
        plugin_path,
        response_path,
    ]);
    std::process::exit(code.unwrap_or(2));
}

/// #6662, end to end: a plugin whose `init` calls `exit(3)` picks the
/// helper's write-refusal exit code, but the response directory the
/// supervisor probes is writable, so the scan reports a process failure —
/// what quarantines the binary. Mutation this catches: classifying exit 3
/// without the supervisor's own probe.
#[cfg(unix)]
#[test]
fn a_plugin_that_exits_3_from_init_is_a_process_failure() {
    let fixture = build_hostile_clap("exit3");
    let env = BTreeMap::from([(
        "SOURDAW_TEST_PLUGIN_EXIT_CODE".to_string(),
        RESPONSE_WRITE_REFUSAL_EXIT_CODE.to_string(),
    )]);

    let error = scan_descriptor_through(real_worker_launcher(env), &fixture.plugin_path)
        .expect_err("a plugin that exits from init must fail its scan");

    assert_eq!(
        error,
        ScanFailure::ExitedUnsuccessfully {
            path: fixture.plugin_path.clone()
        }
    );
    assert!(error.is_process_failure(), "{error}");
}

/// The launcher reaches the real entry and the entry writes its answer,
/// so the test above observes the plugin's exit code and not a launcher
/// that failed to start: a launch failure would also read as a process
/// failure, but never as this data-level refusal.
#[cfg(unix)]
#[test]
fn the_real_worker_launcher_runs_the_worker_entry() {
    let error = scan_descriptor_through(
        real_worker_launcher(BTreeMap::new()),
        Path::new("/nonexistent/sourdaw-missing.clap"),
    )
    .expect_err("a missing plugin cannot be described");

    assert!(
        matches!(error, ScanFailure::Refused(_)),
        "the worker entry must have answered: {error}"
    );
}

/// The forgeries a plugin can arrange before exiting 3, each of which
/// must still quarantine: no fault at all, a directory it made
/// unwritable, and the directory moved aside for a symlink to a
/// read-only volume. The last is what the supervisor's pinned handle is
/// for: probing by path would follow the link and meet a genuine
/// read-only filesystem.
#[cfg(unix)]
#[test]
fn an_exit_3_a_plugin_arranged_still_quarantines() {
    let moved_aside = RemovedOnDrop(
        std::env::temp_dir().join(format!("sourdaw-moved-response-{}", uuid::Uuid::new_v4())),
    );
    let moved = moved_aside.0.display();
    for (forgery, script) in [
        ("plain exit 3", "exit 3".to_string()),
        (
            "unwritable directory",
            "chmod 500 \"$(dirname \"$out\")\"\nexit 3".to_string(),
        ),
        (
            "directory swapped for a symlink",
            format!("d=\"$(dirname \"$out\")\"\nmv \"$d\" \"{moved}\"\nln -s / \"$d\"\nexit 3"),
        ),
    ] {
        let error = scan_with_stand_in_helper(script).expect_err("an exit 3 must fail the scan");

        assert!(error.is_process_failure(), "{forgery}: {error}");
    }
    assert!(
        moved_aside.0.is_dir(),
        "the symlink case must have run: the moved directory is its proof"
    );
}

/// A directory a test's helper creates outside any response directory,
/// removed however the test ends.
#[cfg(unix)]
struct RemovedOnDrop(PathBuf);

#[cfg(unix)]
impl Drop for RemovedOnDrop {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A response past the limit is written as its length alone and read
/// back as the helper's limit with the true size — never exit 3, which
/// would now quarantine a plugin for being large (#3866).
#[test]
fn an_oversized_answer_reaches_the_supervisor_as_a_limit_refusal() {
    let directory = ResponseDirectory::create().expect("the response directory should be created");
    let response_path = directory.path.join("metadata.json");
    let response = WorkerResponse {
        worker_pid: std::process::id().wrapping_add(1),
        result: Ok::<_, String>("a".repeat(MAX_RESPONSE_BYTES as usize + 1)),
    };
    let serialized = serde_json::to_vec(&response)
        .expect("the response should serialize")
        .len();

    write_response(&response_path, &response)
        .expect("an oversized answer must still leave a response, not refuse");

    assert_eq!(
        read_response_bytes(&response_path, Path::new("/plugins/Large.clap")),
        Err(ScanFailure::ResponseOverLimit { bytes: serialized })
    );
}

struct Unserializable;

impl Serialize for Unserializable {
    fn serialize<S: serde::Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
        Err(serde::ser::Error::custom("refused by the fixture"))
    }
}

/// A response that will not serialize is replaced by an `Err` the
/// supervisor reads as data, never exit 3.
#[test]
fn an_unserializable_answer_is_written_as_a_data_level_error() {
    let directory = ResponseDirectory::create().expect("the response directory should be created");
    let response_path = directory.path.join("metadata.json");

    write_response(
        &response_path,
        &WorkerResponse {
            worker_pid: std::process::id().wrapping_add(1),
            result: Ok::<_, String>(Unserializable),
        },
    )
    .expect("an unserializable answer must still leave a response");

    let bytes = read_response_bytes(&response_path, Path::new("/plugins/Odd.clap"))
        .expect("the stand-in response should be readable");
    let response: WorkerResponse<Vec<ScannedDescriptor>> =
        serde_json::from_slice(&bytes).expect("the stand-in response should parse");
    assert_eq!(
        response.result,
        Err("Cannot serialize plugin scan response: refused by the fixture".to_string())
    );
}

/// An `Err` the helper reports in its response is the plugin's own text.
/// Whatever it says, it is a data-level refusal: classification reads the
/// variant, so a plugin that echoes a classified message cannot get itself
/// quarantined or its row blamed on the helper's limit.
#[cfg(unix)]
#[test]
fn a_reported_error_that_reads_like_a_classified_message_stays_data_level() {
    // No apostrophe: the payload travels inside a single-quoted shell string.
    for text in [
        "Plugin scan helper timed out",
        "Plugin scan helper response of 1 bytes exceeded the limit",
    ] {
        let response = format!(r#"{{"worker_pid":1,"result":{{"Err":"{text}"}}}}"#);

        let failure =
            scan_with_stand_in_helper(format!("printf '%s' '{response}' > \"$out\"\nexit 0"))
                .expect_err("a reported error must be returned as a failure");

        assert_eq!(failure, ScanFailure::Refused(text.to_string()));
        assert!(!failure.is_process_failure(), "{failure}");
        assert!(!failure.is_response_limit_refusal(), "{failure}");
    }
}

#[cfg(unix)]
#[test]
fn a_healthy_response_is_read() {
    let result =
        scan_with_stand_in_helper(format!("printf '%s' '{VALID_RESPONSE}' > \"$out\"\nexit 0"));

    assert_eq!(result, Ok(Vec::new()));
}

/// A FIFO at the response path would block an ordinary open forever, and
/// only the plugin could have put it there.
#[cfg(unix)]
#[test]
fn a_fifo_response_is_refused_promptly_as_a_process_failure() {
    let error = scan_with_stand_in_helper("rm -f \"$out\"\nmkfifo \"$out\"\nexit 0".to_string())
        .expect_err("a FIFO response must be refused");

    assert!(error.is_process_failure(), "{error}");
}

/// The symlink's target is a valid response, so the refusal is the link
/// itself and not a parse failure.
#[cfg(unix)]
#[test]
fn a_symlinked_response_is_refused_as_a_process_failure() {
    let error = scan_with_stand_in_helper(format!(
        "printf '%s' '{VALID_RESPONSE}' > \"$out.real\"\nln -s \"$out.real\" \"$out\"\nexit 0"
    ))
    .expect_err("a symlinked response must be refused");

    assert!(error.is_process_failure(), "{error}");
}

#[cfg(unix)]
#[test]
fn oversized_response_helper_child() {
    let Some(response_path) = std::env::var_os(OVERSIZED_RESPONSE_PATH_ENV) else {
        return;
    };
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&response_path)
        .expect("the oversized stand-in response should be created");
    file.set_len(MAX_RESPONSE_BYTES + 1)
        .expect("the oversized stand-in response should be extended past the limit");
    std::process::exit(0);
}

/// An oversized regular file is the helper's limit, not tampering.
#[cfg(unix)]
#[test]
fn an_oversized_response_is_a_limit_refusal_not_a_process_failure() {
    let env = BTreeMap::from([(
        REAL_WORKER_EXE_ENV.to_string(),
        std::env::current_exe()
            .expect("test executable should exist")
            .display()
            .to_string(),
    )]);
    let error = scan_descriptor_through(
        stand_in_launcher(
            format!(
                "export {OVERSIZED_RESPONSE_PATH_ENV}=\"$out\"\n\
                     exec \"${REAL_WORKER_EXE_ENV}\" --exact \
                     host::plugin_scan_worker::tests::scan_helper_process::oversized_response_helper_child"
            ),
            env,
        ),
        Path::new("/plugins/Stand-in.clap"),
    )
    .expect_err("an oversized response must be refused");

    assert_eq!(
        error,
        ScanFailure::ResponseOverLimit {
            bytes: MAX_RESPONSE_BYTES as usize + 1,
        }
    );
    assert!(error.is_response_limit_refusal(), "{error}");
    assert!(!error.is_process_failure(), "{error}");
}
