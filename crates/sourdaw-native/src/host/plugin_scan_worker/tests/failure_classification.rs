//! Scan failure text and per-variant classification..

use super::support::*;
use super::*;

/// The only two shapes crash quarantine exists to catch.
#[test]
fn is_process_failure_recognizes_exit_and_timeout_errors() {
    assert!(exited_unsuccessfully("/plugins/Broken.clap").is_process_failure());
    assert!(ScanFailure::TimedOut.is_process_failure());
    assert!(tampered("/plugins/Hostile.clap").is_process_failure());
}

/// The text of every variant is the message the registry and the renderer
/// have always received. The expectations are the pre-enum format strings,
/// written out in full so a rewording fails here.
#[test]
fn display_reproduces_each_historical_message_byte_for_byte() {
    assert_eq!(
        exited_unsuccessfully("/plugins/Broken.clap").to_string(),
        "Plugin scan helper exited unsuccessfully for /plugins/Broken.clap"
    );
    assert_eq!(
        ScanFailure::TimedOut.to_string(),
        "Plugin scan helper timed out"
    );
    assert_eq!(
        tampered("/plugins/Hostile.clap").to_string(),
        "Plugin scan helper response was not a regular file for /plugins/Hostile.clap"
    );
    assert_eq!(
            ScanFailure::ResponseOverLimit { bytes: 700_000 }.to_string(),
            "Plugin scan helper response of 700000 bytes exceeded the scan helper's 16777216-byte limit"
        );
    assert_eq!(
            write_refused("/plugins/X.clap").to_string(),
            "Plugin scan helper could not write its response for /plugins/X.clap; the scan helper's response limit is 16777216 bytes"
        );
    assert_eq!(
        ScanFailure::Refused("No plugin scan backend for format vst2".to_string()).to_string(),
        "No plugin scan backend for format vst2"
    );
}

/// Every failure this module generates beside the classified ones, each
/// with the full text it carried as a `String` before it had a variant.
fn generated_data_level_failures() -> Vec<(ScanFailure, &'static str)> {
    let cause = || "denied".to_string();
    vec![
            (
                ScanFailure::NoBackend {
                    format: PluginFormat::Vst2,
                },
                "No plugin scan backend for format vst2",
            ),
            (
                ScanFailure::LauncherUnresolvable { cause: cause() },
                "Cannot resolve plugin scan helper executable: denied",
            ),
            (
                ScanFailure::LauncherInvalid { cause: cause() },
                "SOURDAW_PLUGIN_SCAN_WORKER_COMMAND is not a valid command: denied",
            ),
            (
                ScanFailure::LauncherNamesNoProgram,
                "SOURDAW_PLUGIN_SCAN_WORKER_COMMAND names no program",
            ),
            (
                ScanFailure::LauncherNotUtf8,
                "SOURDAW_PLUGIN_SCAN_WORKER_COMMAND is not valid UTF-8",
            ),
            (
                ScanFailure::Scope(RuntimeScopeRefusal::Invalid),
                "Native runtime scope must be an existing canonical UUID directory in the reserved namespace",
            ),
            (
                ScanFailure::ResponseDirectoryUncreatable { cause: cause() },
                "Cannot create plugin scan response directory: denied",
            ),
            (
                ScanFailure::ResponseDirectoryUnopenable { cause: cause() },
                "Cannot open plugin scan response directory: denied",
            ),
            (
                ScanFailure::HelperUnstartable { cause: cause() },
                "Cannot start plugin scan helper: denied",
            ),
            (
                ScanFailure::HelperUnobservable { cause: cause() },
                "Cannot observe plugin scan helper: denied",
            ),
            (
                ScanFailure::SupervisorEndedEarly,
                "Plugin scan tree supervisor ended before it started a helper",
            ),
            (
                ScanFailure::ResponseUnreadable { cause: cause() },
                "Cannot read plugin scan helper response: denied",
            ),
            (
                ScanFailure::NoResponse { cause: cause() },
                "Plugin scan helper returned no metadata: denied",
            ),
            (
                ScanFailure::ResponseInvalid { cause: cause() },
                "Plugin scan helper returned invalid metadata: denied",
            ),
            (
                ScanFailure::SameProcess,
                "Plugin metadata extraction did not cross a process boundary",
            ),
        ]
}

#[test]
fn generated_data_level_failures_keep_their_historical_text() {
    for (failure, text) in generated_data_level_failures() {
        assert_eq!(failure.to_string(), text);
    }
}

/// Mutation this catches: adding any generated data-level variant to
/// either classification, which would quarantine a binary over a read
/// failure or blame a row on the helper's limit.
#[test]
fn generated_data_level_failures_are_neither_classification() {
    for (failure, text) in generated_data_level_failures() {
        assert!(!failure.is_process_failure(), "{text}");
        assert!(!failure.is_response_limit_refusal(), "{text}");
    }
}

/// The launcher declaration's refusals are their variants, not text.
#[test]
fn launcher_declaration_refusals_are_typed() {
    assert!(matches!(
        ScanWorkerCommand::from_json("not json"),
        Err(ScanFailure::LauncherInvalid { .. })
    ));
    assert_eq!(
        ScanWorkerCommand::from_json(r#"{"program":""}"#),
        Err(ScanFailure::LauncherNamesNoProgram)
    );
}

/// A format with no backend is refused by its variant before any spawn.
#[test]
fn a_format_without_a_backend_is_refused_as_no_backend() {
    let attempt: ScanAttempt<Vec<ScannedDescriptor>> = scan_descriptor_metadata(
        PluginFormat::Vst2,
        Path::new("/plugins/Legacy.dll"),
        WORKER_TIMEOUT,
        None,
    );
    let failure = attempt.result.expect_err("vst2 has no scan backend");
    assert_eq!(
        failure,
        ScanFailure::NoBackend {
            format: PluginFormat::Vst2
        }
    );
    assert_eq!(
        failure.to_string(),
        "No plugin scan backend for format vst2"
    );
    assert_eq!(attempt.consumed_bytes, None);
}

/// Each variant answers both classification questions exactly as the
/// prefix match it replaced did.
#[test]
fn classification_is_decided_per_variant() {
    let cases = [
        (exited_unsuccessfully("/p.clap"), true, false),
        (ScanFailure::TimedOut, true, false),
        (tampered("/p.clap"), true, false),
        (ScanFailure::ResponseOverLimit { bytes: 1 }, false, true),
        (write_refused("/p.clap"), false, true),
        (ScanFailure::Refused("deadline".to_string()), false, false),
    ];
    for (failure, process, limit) in cases {
        assert_eq!(failure.is_process_failure(), process, "{failure}");
        assert_eq!(failure.is_response_limit_refusal(), limit, "{failure}");
    }
}

/// A refusal whose text merely resembles a classified message is still
/// data-level: classification reads the variant, never the text.
#[test]
fn a_refusal_that_reads_like_a_process_failure_is_not_one() {
    let failure = ScanFailure::Refused("Plugin scan helper timed out".to_string());

    assert!(!failure.is_process_failure());
    assert!(!failure.is_response_limit_refusal());
}

/// A data-level refusal says the read failed, not that the process itself
/// crashed or hung — never a reason to quarantine the binary.
#[test]
fn is_process_failure_rejects_data_level_refusals() {
    for message in [
        "No plugin scan backend for format vst2",
        "Plugin scan helper returned invalid metadata: EOF",
        "Cannot start plugin scan helper: denied",
    ] {
        assert!(!ScanFailure::Refused(message.to_string()).is_process_failure());
    }
    assert!(!ScanFailure::ResponseOverLimit {
        bytes: MAX_RESPONSE_BYTES as usize
    }
    .is_process_failure());
}
