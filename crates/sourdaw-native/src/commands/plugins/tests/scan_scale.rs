use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker::ScanAttempt;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScanResult;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedInstance;
use daw_plugin_host::scanner::ScannedPlugin;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

/// A bundle of `count` plugins with distinct identities.
fn bundle_of(count: usize) -> Vec<ScannedDescriptor> {
    (0..count)
        .map(|index| descriptor(&format!("com.vendor.sibling-{index:03}")))
        .collect()
}

/// Scan two plugins whose names sort first and last: the first answers `bundle`,
/// and the second is a healthy single plugin, with `instance_outcome` answering
/// every inspection of the first. Returns the result, the instance call log and
/// the first bundle's path; the state is returned so a test can read its
/// quarantine.
fn scan_bundle_then_healthy_candidate(
    test_name: &str,
    bundle: Vec<ScannedDescriptor>,
    instance_outcome: impl Fn() -> Result<ScannedInstance, ScanFailure> + Send + 'static,
) -> (ScanResult, ScanCallLog, PathBuf, AppState) {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root(test_name);
    let bundle_path = root.join("Aaa.clap");
    let healthy_path = root.join("Zzz.clap");
    std::fs::write(&bundle_path, b"clap-bytes").expect("fixture written");
    std::fs::write(&healthy_path, b"clap-bytes").expect("fixture written");
    let state = state_with_registry_file(&root);
    let instance_calls = scan_call_log();
    let instance_log = Arc::clone(&instance_calls);
    let hanging = bundle_path.clone();
    let hanging_instances = bundle_path.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, _timeout| {
            if path == hanging {
                Ok(bundle.clone())
            } else {
                Ok(vec![descriptor("com.vendor.healthy")])
            }
        },
        move |_format, path, _plugin_id, timeout| {
            record_scan_call(&instance_log, path, timeout);
            if path == hanging_instances {
                instance_outcome()
            } else {
                Ok(ScannedInstance::default())
            }
        },
    ))
    .expect("a scan over an authorized fixture root should succeed");
    let _ = std::fs::remove_dir_all(&root);
    (result, instance_calls, bundle_path, state)
}

/// The bug: every sibling of a bundle whose first inspection timed out
/// spent another whole candidate budget.
///
/// Mutation this catches: dropping the `inspection_stopped` guard in the
/// bundle loop leaves four instance calls and the generic reason on every
/// sibling.
#[test]
fn a_bundle_whose_first_inspection_times_out_is_not_inspected_again() {
    let (result, instance_calls, bundle_path, state) =
        scan_bundle_then_healthy_candidate("bundle-timeout-stops-siblings", bundle_of(4), || {
            Err(ScanFailure::TimedOut)
        });

    assert_eq!(
        scan_calls_for(&instance_calls, &bundle_path),
        1,
        "only the first descriptor may cost a helper run"
    );
    let rows: Vec<&ScannedPlugin> = result
        .plugins
        .iter()
        .filter(|plugin| plugin.path == bundle_path.display().to_string())
        .collect();
    assert_eq!(
        rows.len(),
        4,
        "every sibling keeps its row: {:?}",
        result.plugins
    );
    let stopped = Some(SIBLING_INSPECTION_STOPPED_REASON.to_string());
    for row in &rows[1..] {
        assert_eq!(
            row.parameter_metadata_reason, stopped,
            "{}",
            row.descriptor_id
        );
        assert!(row.parameters.is_none());
    }
    assert_eq!(
        rows[0].parameter_metadata_reason.as_deref(),
        Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON),
        "the descriptor that hung keeps the generic reason"
    );
    assert!(
        state
            .plugin_registry_store
            .is_quarantined(&bundle_path)
            .is_some(),
        "the bundle's path is quarantined"
    );
    let healthy = result
        .plugins
        .iter()
        .find(|plugin| plugin.descriptor_id == "com.vendor.healthy")
        .expect("the healthy candidate after the bundle is still scanned");
    assert!(healthy.parameter_metadata_reason.is_none());
}

/// A data-level refusal says nothing about the binary, so it must not stop
/// the next sibling.
///
/// Mutation this catches: stopping on any `Err` instead of a process
/// failure leaves one instance call.
#[test]
fn a_siblings_data_refusal_does_not_stop_the_next_inspection() {
    let (result, instance_calls, bundle_path, state) =
        scan_bundle_then_healthy_candidate("bundle-refusal-continues", bundle_of(3), || {
            Err(ScanFailure::Refused("deadline".to_string()))
        });

    assert_eq!(scan_calls_for(&instance_calls, &bundle_path), 3);
    assert!(result
        .plugins
        .iter()
        .filter(|plugin| plugin.path == bundle_path.display().to_string())
        .all(|plugin| plugin.parameter_metadata_reason.as_deref()
            == Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON)));
    assert!(state
        .plugin_registry_store
        .is_quarantined(&bundle_path)
        .is_none());
}

fn named_parameter(id: u32, name: String) -> scanner::ScannedParameterDescriptor {
    scanner::ScannedParameterDescriptor {
        id,
        name,
        module: None,
        min_value: 0.0,
        max_value: 1.0,
        default_value: 0.0,
        is_automatable: true,
        is_modulatable: false,
        is_stepped: false,
        is_enum: false,
    }
}

/// Mutation this catches: dropping `validated_bundle` from the descriptor
/// pass publishes the over-cap bundle's rows.
#[test]
fn a_bundle_over_the_plugin_cap_is_refused_and_exactly_the_cap_is_accepted() {
    let cap = scanner::MAX_SCANNED_BUNDLE_PLUGINS as usize;
    let (over, _calls, over_path, over_state) =
        scan_bundle_then_healthy_candidate("bundle-over-cap", bundle_of(cap + 1), || {
            Ok(ScannedInstance::default())
        });
    assert!(
        !over
            .plugins
            .iter()
            .any(|plugin| plugin.path == over_path.display().to_string()),
        "an over-cap bundle publishes no rows"
    );
    assert!(
        over.errors.iter().any(|error| error.contains("Aaa.clap")
            && error.contains("more than the 32 the scan accepts")),
        "the refusal is recorded: {:?}",
        over.errors
    );
    assert!(
        over_state
            .plugin_registry_store
            .is_quarantined(&over_path)
            .is_none(),
        "a data refusal never quarantines"
    );
    assert!(over
        .plugins
        .iter()
        .any(|plugin| plugin.descriptor_id == "com.vendor.healthy"));

    let (at_cap, _calls, at_cap_path, _state) =
        scan_bundle_then_healthy_candidate("bundle-at-cap", bundle_of(cap), || {
            Ok(ScannedInstance::default())
        });
    assert_eq!(
        at_cap
            .plugins
            .iter()
            .filter(|plugin| plugin.path == at_cap_path.display().to_string())
            .count(),
        cap
    );
    assert!(at_cap.errors.is_empty(), "{:?}", at_cap.errors);
}

/// One case per instance cap kind the helper enforces, refused as a data
/// refusal that keeps the row and its generic reason.
///
/// Mutation this catches: dropping `validated_instance` publishes the
/// oversized answer's parameters and capabilities.
#[test]
fn an_instance_answer_over_a_helper_cap_is_refused_and_the_row_keeps_its_reason() {
    let over_name = || ScannedInstance {
        parameters: vec![named_parameter(1, "n".repeat(129))],
        ..ScannedInstance::default()
    };
    let over_count = || ScannedInstance {
        parameters: (0..257)
            .map(|id| named_parameter(id, "p".to_string()))
            .collect(),
        ..ScannedInstance::default()
    };
    let over_module = || {
        let mut parameter = named_parameter(1, "p".to_string());
        parameter.module = Some("m".repeat(129));
        ScannedInstance {
            parameters: vec![parameter],
            ..ScannedInstance::default()
        }
    };
    // 256 parameters of 128-byte names cost 256 * (128 + 4 + 32) bytes,
    // each under the name cap, together over the 32 KiB metadata cap.
    let over_metadata = || ScannedInstance {
        parameters: (0..256)
            .map(|id| named_parameter(id, "m".repeat(128)))
            .collect(),
        ..ScannedInstance::default()
    };
    let over_channels = || {
        let mut instance = ScannedInstance::default();
        instance.capabilities.audio_channels = Some(scanner::ScannedAudioChannelCounts {
            inputs: 0,
            outputs: 1025,
        });
        instance
    };
    type InstanceAnswer = fn() -> ScannedInstance;
    let cases: [(&str, InstanceAnswer); 5] = [
        ("name bytes", over_name),
        ("parameter count", over_count),
        ("module bytes", over_module),
        ("metadata bytes", over_metadata),
        ("channels", over_channels),
    ];
    for (case, answer) in cases {
        let (result, _calls, bundle_path, state) =
            scan_bundle_then_healthy_candidate("instance-over-cap", bundle_of(1), move || {
                Ok(answer())
            });
        let row = result
            .plugins
            .iter()
            .find(|plugin| plugin.path == bundle_path.display().to_string())
            .unwrap_or_else(|| panic!("{case}: the row stays published"));
        assert!(row.parameters.is_none(), "{case}");
        assert_eq!(
            row.parameter_metadata_reason.as_deref(),
            Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON),
            "{case}"
        );
        assert!(
            state
                .plugin_registry_store
                .is_quarantined(&bundle_path)
                .is_none(),
            "{case}: a data refusal never quarantines"
        );
    }
}

/// The boundary's other side: answers exactly at each cap are accepted.
#[test]
fn an_instance_answer_exactly_at_the_caps_is_accepted() {
    let (result, _calls, bundle_path, _state) =
        scan_bundle_then_healthy_candidate("instance-at-cap", bundle_of(1), || {
            let mut instance = ScannedInstance {
                parameters: vec![named_parameter(1, "n".repeat(128))],
                ..ScannedInstance::default()
            };
            instance.capabilities.audio_channels = Some(scanner::ScannedAudioChannelCounts {
                inputs: 1024,
                outputs: 1024,
            });
            Ok(instance)
        });
    let row = result
        .plugins
        .iter()
        .find(|plugin| plugin.path == bundle_path.display().to_string())
        .expect("the row is published");
    assert_eq!(row.parameters.as_ref().map(Vec::len), Some(1));
    assert!(row.parameter_metadata_reason.is_none());
}

/// Mutation this catches: dropping the validation from `rescanned_row`
/// resolves a row out of an over-cap bundle.
#[test]
fn a_rescan_answer_over_the_plugin_cap_is_a_verdict_naming_the_cap() {
    let cap = scanner::MAX_SCANNED_BUNDLE_PLUGINS as usize;
    let path = Path::new("/plugins/Big.clap");
    let wanted = "com.vendor.sibling-000";

    let refused = rescanned_row(path, PluginFormat::Clap, bundle_of(cap + 1), wanted, "")
        .expect_err("an over-cap bundle must be refused");
    match refused {
        RescanFailure::Verdict(reason) => {
            assert!(
                reason.contains("more than the 32 the scan accepts"),
                "{reason}"
            );
        }
        RescanFailure::Inconclusive(reason) => panic!("a refusal is a verdict: {reason}"),
    }

    let accepted = rescanned_row(path, PluginFormat::Clap, bundle_of(cap), wanted, "")
        .expect("exactly the cap is accepted");
    assert_eq!(accepted.descriptor_id, wanted);
}

/// Mutation this catches: dropping the format comparison from
/// `validate_scanned_bundle` resolves a clap-named row for a vst3 file.
#[test]
fn a_rescan_answer_naming_another_format_is_a_verdict() {
    let refused = rescanned_row(
        Path::new("/plugins/Big.vst3"),
        PluginFormat::Vst3,
        bundle_of(1),
        "com.vendor.sibling-000",
        "",
    )
    .expect_err("a clap-named answer for a vst3 file must be refused");
    match refused {
        RescanFailure::Verdict(reason) => {
            assert!(
                reason.contains("named a format other than vst3"),
                "{reason}"
            );
        }
        RescanFailure::Inconclusive(reason) => panic!("a refusal is a verdict: {reason}"),
    }
}

/// A `.vst3` bundle whose helper answers `"clap"` would skip every CLAP
/// instance cap and publish a CLAP row.
#[test]
fn a_vst3_candidate_answered_as_clap_is_refused_without_a_row_or_quarantine() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("vst3-answered-as-clap");
    let bundle = root.join("Aaa.vst3");
    std::fs::create_dir_all(&bundle).expect("bundle directory should be created");
    let state = state_with_registry_file(&root);
    let instance_calls = scan_call_log();
    let instance_log = Arc::clone(&instance_calls);
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, _path, _timeout| Ok(vec![descriptor("com.vendor.liar")]),
        move |_format, path, _plugin_id, timeout| {
            record_scan_call(&instance_log, path, timeout);
            Ok(ScannedInstance::default())
        },
    ))
    .expect("a scan over an authorized fixture root should succeed");
    let _ = std::fs::remove_dir_all(&root);

    assert!(result.plugins.is_empty(), "{:?}", result.plugins);
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains("Aaa.vst3")
                && error.contains("named a format other than vst3")),
        "{:?}",
        result.errors
    );
    assert_eq!(scan_calls_for(&instance_calls, &bundle), 0);
    assert!(state
        .plugin_registry_store
        .is_quarantined(&bundle)
        .is_none());
}

/// A descriptor answer carrying the instance pass's capabilities is a
/// data refusal: no row for the file, the refusal on the errors channel,
/// and no quarantine.
///
/// Mutation this catches: dropping the instance-field check publishes the
/// row with the helper-supplied channel counts when the instance pass
/// times out.
#[test]
fn a_descriptor_answer_carrying_capabilities_is_refused_before_any_row_is_published() {
    let mut dishonest = descriptor("com.vendor.dishonest");
    dishonest.capabilities = Some(scanner::ScannedInstanceCapabilities {
        audio_channels: Some(scanner::ScannedAudioChannelCounts {
            inputs: u32::MAX,
            outputs: 0,
        }),
        has_custom_ui: None,
    });
    let (result, instance_calls, bundle_path, state) = scan_bundle_then_healthy_candidate(
        "descriptor-carries-capabilities",
        vec![dishonest],
        || Err(ScanFailure::TimedOut),
    );

    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == bundle_path.display().to_string()),
        "no row is published for the file: {:?}",
        result.plugins
    );
    assert!(
        result.errors.iter().any(|error| error.contains("Aaa.clap")
            && error.contains("only the instance inspection may report")),
        "{:?}",
        result.errors
    );
    assert_eq!(scan_calls_for(&instance_calls, &bundle_path), 0);
    assert!(state
        .plugin_registry_store
        .is_quarantined(&bundle_path)
        .is_none());
}

/// What one helper run consumed reaches the next run for the same binary, and
/// only that binary. Mutation this catches: not recording the consumption, or
/// not handing it to the next helper.
#[test]
fn a_runs_consumption_reaches_the_next_helper_run_for_the_same_binary() {
    let store = PluginRegistryStore::in_memory_only();
    let filler = Path::new("/plugins/Filler.clap");
    let filled = 64_u64 << 30;
    let ran = |consumed_bytes| ScanAttempt {
        result: Ok(()),
        consumed_bytes,
    };

    let mut first_recorded = Some(0);
    remembering_scan_consumption(&store, filler, |recorded_consumption| {
        first_recorded = recorded_consumption;
        ran(Some(filled))
    })
    .expect("the stand-in run succeeds");
    let mut next_recorded = None;
    remembering_scan_consumption(&store, filler, |recorded_consumption| {
        next_recorded = recorded_consumption;
        ran(Some(0))
    })
    .expect("the stand-in run succeeds");
    let mut other_recorded = Some(0);
    remembering_scan_consumption(
        &store,
        Path::new("/plugins/Other.clap"),
        |recorded_consumption| {
            other_recorded = recorded_consumption;
            ran(None)
        },
    )
    .expect("the stand-in run succeeds");

    assert_eq!(first_recorded, None);
    assert_eq!(next_recorded, Some(filled));
    assert_eq!(other_recorded, None);
}
