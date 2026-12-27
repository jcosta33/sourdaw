//! Worker arguments, roles, launch commands and format backend registry..

use super::support::*;
use super::*;

/// The direct form: the application binary scanning its own argv.
#[test]
fn the_marker_is_found_directly_after_the_executable() {
    assert_eq!(
        worker_role(&args(&[
            "/app",
            WORKER_ARGUMENT,
            "clap",
            "/p.clap",
            "/out.json"
        ])),
        Some(WorkerRole::Extract {
            format: PluginFormat::Clap,
            plugin_id: None,
            plugin_path: &OsString::from("/p.clap"),
            response_path: &OsString::from("/out.json"),
        })
    );
}

/// The Electron form: a runtime executable that is handed its script first.
/// Without this the leaf process would decide it is not a worker at all,
/// run the host's entry point instead, and every scan would time out.
#[test]
fn the_marker_is_found_after_a_runtime_argument() {
    assert_eq!(
        worker_role(&args(&[
            "/electron",
            "/shell/scanWorker.js",
            INSTANCE_WORKER_ARGUMENT,
            "clap",
            "/p.clap",
            "org.example.plugin",
            "/out.json",
        ])),
        Some(WorkerRole::Extract {
            format: PluginFormat::Clap,
            plugin_id: Some("org.example.plugin"),
            plugin_path: &OsString::from("/p.clap"),
            response_path: &OsString::from("/out.json"),
        })
    );
}

/// The instance worker without its plugin selector is the invocation a
/// stale host would send, and instantiating the bundle's first plugin as a
/// guess is exactly the behavior the selector exists to remove.
#[test]
fn an_instance_worker_invocation_without_a_plugin_id_is_malformed() {
    assert_eq!(
        worker_role(&args(&[
            "/app",
            INSTANCE_WORKER_ARGUMENT,
            "clap",
            "/p.clap",
            "/out.json"
        ])),
        Some(WorkerRole::Malformed)
    );
}

/// Non-UTF-8 bytes in the plugin id are refused, not lossily decoded: the
/// id becomes the CString handed to `create_plugin`, and a lossy decode
/// would ask the bundle for a plugin that does not exist.
#[cfg(unix)]
#[test]
fn an_instance_worker_invocation_whose_plugin_id_is_not_utf8_is_malformed() {
    use std::os::unix::ffi::OsStringExt;

    let arguments = vec![
        OsString::from("/app"),
        OsString::from(INSTANCE_WORKER_ARGUMENT),
        OsString::from("clap"),
        OsString::from("/p.clap"),
        OsString::from_vec(vec![0x70, 0x6c, 0x75, 0x67, 0xff, 0x69, 0x6e]),
        OsString::from("/out.json"),
    ];

    assert_eq!(worker_role(&arguments), Some(WorkerRole::Malformed));
}

#[test]
fn arguments_without_the_marker_are_not_a_worker() {
    assert_eq!(worker_role(&args(&["/app"])), None);
    assert_eq!(worker_role(&args(&["/app", "/shell/main.js"])), None);
}

/// An executable whose own path spells the marker must not be able to claim
/// the role — index 0 is never searched.
#[test]
fn the_executable_path_cannot_claim_the_worker_role() {
    assert_eq!(
        worker_role(&args(&[WORKER_ARGUMENT, "clap", "/p.clap", "/out.json"])),
        None
    );
}

#[test]
fn a_worker_invocation_with_the_wrong_argument_count_is_malformed() {
    assert_eq!(
        worker_role(&args(&["/app", WORKER_ARGUMENT, "clap", "/p.clap"])),
        Some(WorkerRole::Malformed)
    );
    assert_eq!(
        worker_role(&args(&[
            "/app",
            WORKER_ARGUMENT,
            "clap",
            "/p.clap",
            "/out.json",
            "extra"
        ])),
        Some(WorkerRole::Malformed)
    );
}

/// The pre-format arity, which is now one argument short. Pinned because it
/// is the invocation a stale host would send, and reading `/p.clap` as the
/// format has to fail rather than fall through to CLAP.
#[test]
fn a_worker_invocation_that_omits_the_format_is_malformed() {
    assert_eq!(
        worker_role(&args(&["/app", WORKER_ARGUMENT, "/p.clap", "/out.json"])),
        Some(WorkerRole::Malformed)
    );
}

/// A format value the registry does not know is refused rather than
/// defaulted. Defaulting would run the CLAP extractor — a dlopen and an
/// entry-point call — against a file nobody claimed was a CLAP plugin.
#[test]
fn a_worker_invocation_naming_an_unknown_format_is_malformed() {
    assert_eq!(
        worker_role(&args(&[
            "/app",
            WORKER_ARGUMENT,
            "mystery",
            "/p.clap",
            "/out.json"
        ])),
        Some(WorkerRole::Malformed)
    );
    assert_eq!(
        worker_role(&args(&[
            "/app",
            WORKER_ARGUMENT,
            "",
            "/p.clap",
            "/out.json"
        ])),
        Some(WorkerRole::Malformed)
    );
}

/// A format Sourdaw recognises but has no scan backend for. The walk refuses
/// these before a candidate exists, so an invocation naming one is a caller
/// error — and the worker must not answer it by loading the file through
/// some other format's extractor.
#[test]
fn a_worker_invocation_naming_a_format_with_no_backend_is_malformed() {
    for format in ["vst2", "au"] {
        assert_eq!(
            worker_role(&args(&[
                "/app",
                WORKER_ARGUMENT,
                format,
                "/p.plugin",
                "/out.json"
            ])),
            Some(WorkerRole::Malformed),
            "{format} has no scan backend and must not reach an extractor"
        );
    }
}

/// Non-UTF-8 bytes in the format argument are refused, not lossily decoded.
#[cfg(unix)]
#[test]
fn a_worker_invocation_whose_format_is_not_utf8_is_malformed() {
    use std::os::unix::ffi::OsStringExt;

    let arguments = vec![
        OsString::from("/app"),
        OsString::from(WORKER_ARGUMENT),
        OsString::from_vec(vec![0x63, 0x6c, 0x61, 0xff, 0x70]),
        OsString::from("/p.clap"),
        OsString::from("/out.json"),
    ];

    assert_eq!(worker_role(&arguments), Some(WorkerRole::Malformed));
}

/// The registry is the dispatch. This fails the moment a format is
/// registered without the rest of the packet that makes it real.
#[test]
fn only_the_hosted_formats_have_a_registered_scan_backend() {
    assert!(scan_backend(PluginFormat::Clap).is_some());
    assert!(scan_backend(PluginFormat::Vst3).is_some());
    assert!(scan_backend(PluginFormat::Vst2).is_none());
    assert!(scan_backend(PluginFormat::AudioUnit).is_none());
}

/// Two registries answer "can this format be scanned?" — the walk asks
/// `scan_support` to decide whether a file is even a candidate, and this
/// file asks `scan_backend` to decide what to do with one. Nothing made them
/// agree.
///
/// Disagreeing either way is a user-visible fault with no error attached to
/// it. A format the walk collects and this file has no backend for produces
/// a spawn refusal for every bundle the user owns. A format this file has a
/// backend for and the walk refuses is a working host the user is told is
/// not implemented, and the backend is never reached to contradict it.
#[test]
fn the_two_scan_registries_agree_about_every_format() {
    for format in PluginFormat::ALL {
        assert_eq!(
            scan_backend(format).is_some(),
            matches!(format.scan_support(), FormatScanSupport::Extractor),
            "{} is scannable according to one registry and not the other",
            format.wire_name()
        );
    }
}

/// A format with no backend is refused before a process is spawned, with a
/// reason — the child's refusal is an exit code and carries none.
#[test]
fn scanning_a_format_with_no_backend_refuses_without_spawning_a_worker() {
    let refusal = scan_descriptor_metadata(
        PluginFormat::Vst2,
        Path::new("/plugins/Vendor.vst"),
        Duration::from_millis(1),
        None,
    )
    .result
    .expect_err("a format with no scan backend must be refused");

    assert_eq!(
        refusal.to_string(),
        "No plugin scan backend for format vst2"
    );
}

#[test]
fn a_declared_launch_command_carries_its_arguments_and_environment() {
    let command = ScanWorkerCommand::from_json(
        r#"{"program":"/electron","args":["/shell/scanWorker.js"],"env":{"RUN_AS_NODE":"1"}}"#,
    )
    .expect("a well-formed command should parse");

    assert_eq!(command.program, PathBuf::from("/electron"));
    assert_eq!(command.args, vec!["/shell/scanWorker.js".to_string()]);
    assert_eq!(
        command.env.get("RUN_AS_NODE").map(String::as_str),
        Some("1")
    );
}

#[test]
fn a_declared_launch_command_may_omit_its_arguments_and_environment() {
    let command =
        ScanWorkerCommand::from_json(r#"{"program":"/app"}"#).expect("program alone is enough");

    assert!(command.args.is_empty());
    assert!(command.env.is_empty());
}

/// Falling back to re-execution here would launch the wrong program once
/// per plugin and report every one of them as a broken plugin.
#[test]
fn an_unusable_launch_command_is_refused_rather_than_ignored() {
    assert!(ScanWorkerCommand::from_json("not json").is_err());
    assert!(ScanWorkerCommand::from_json(r#"{"program":""}"#).is_err());
    assert!(ScanWorkerCommand::from_json(r#"{"args":["/shell/scanWorker.js"]}"#).is_err());
}
