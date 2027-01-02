use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use daw_engine::{
    engine_handle_for_command_capture, AudioDeviceDescriptor, AudioDeviceInventory,
    BufferSizeRange, EngineOpenOptions, OutputDeviceFallbackNotice, OutputFallbackReason,
    RequestedAudioDevice, MACOS_AGGREGATE_DEVICE_HINT,
};
use serde_json::{json, Value};

use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::engine_lifecycle::{
    get_audio_device_status, set_preferred_buffer_frames, set_preferred_input_device,
    set_preferred_output_device, AudioDeviceDescriptorDto, AudioDeviceInventoryDto,
    AudioDeviceStatus, InputOutputClockWarningDto, OutputDeviceFallbackNoticeDto,
    OutputFallbackReasonDto, ReconfigureBufferOutcome, ReconfigureDeviceOutcome,
    ReconfigureDeviceResult, RequestedAudioDeviceDto,
};
use crate::commands::graph::{apply_graph_commands, start_engine_if_needed_with};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;

use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin,
    slot_holds_an_engine,
};

fn one_strip_batch() -> Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "T",
            "state": {
                "gain": 1.0,
                "pan": 0,
                "muted": false,
                "soloGated": false,
                "vcaMultiplier": 1,
            },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true,
        }],
    })
}

fn select_output(
    device: Option<RequestedAudioDeviceDto>,
    state: &AppState,
    crumbs: &CrumbsState,
) -> ReconfigureDeviceResult {
    block_on_test(set_preferred_output_device(
        device,
        state,
        crumbs,
        &NoWindowHost,
    ))
}

fn select_input(
    device: Option<RequestedAudioDeviceDto>,
    state: &AppState,
    crumbs: &CrumbsState,
) -> ReconfigureDeviceResult {
    block_on_test(set_preferred_input_device(
        device,
        state,
        crumbs,
        &NoWindowHost,
    ))
}

#[test]
fn changing_preferred_output_device_updates_preference_retires_engine_and_validates_id() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let applied = block_on_test(apply_graph_commands(one_strip_batch(), &state, &crumbs))
        .expect("setup batch resolves");
    assert_eq!(applied["application"], "applied");

    insert_engine_owned_plugin(&state, "b", engine_owned_runtime("Plugin B"));
    insert_engine_owned_plugin(&state, "a", engine_owned_runtime("Plugin A"));

    let invalid = select_output(
        Some(RequestedAudioDeviceDto {
            id: "   ".to_string(),
            name: Some("Blank".to_string()),
        }),
        &state,
        &crumbs,
    );
    assert_eq!(invalid.outcome, ReconfigureDeviceOutcome::InvalidDeviceId);
    assert!(slot_holds_an_engine(&state));
    assert!(state
        .preferred_output_device
        .lock()
        .expect("preferred output lock")
        .is_none());

    let result = select_output(
        Some(RequestedAudioDeviceDto {
            id: "out-usb".to_string(),
            name: Some("USB Out".to_string()),
        }),
        &state,
        &crumbs,
    );
    assert_eq!(
        result,
        ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::Applied,
            retired_instance_ids: vec!["a".to_string(), "b".to_string()],
            clock_drift_warning: None,
        }
    );
    assert_eq!(
        *state
            .preferred_output_device
            .lock()
            .expect("preferred output lock"),
        Some(RequestedAudioDevice {
            id: "out-usb".to_string(),
            name: Some("USB Out".to_string()),
        })
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(!state.graph.lock().expect("registry lock").holds_strip("t1"));

    let unchanged = select_output(
        Some(RequestedAudioDeviceDto {
            id: "out-usb".to_string(),
            name: Some("USB Out".to_string()),
        }),
        &state,
        &crumbs,
    );
    assert_eq!(unchanged.outcome, ReconfigureDeviceOutcome::Unchanged);
}

#[test]
fn output_and_input_device_changes_refuse_while_recording_is_active() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let take = crumbs::insert_active_take_for_test(&crumbs, "sampler-1");
    assert_eq!(
        select_output(
            Some(RequestedAudioDeviceDto {
                id: "out-2".to_string(),
                name: None,
            }),
            &state,
            &crumbs,
        )
        .outcome,
        ReconfigureDeviceOutcome::RefusedWhileRecording
    );
    assert_eq!(
        select_input(
            Some(RequestedAudioDeviceDto {
                id: "in-2".to_string(),
                name: None,
            }),
            &state,
            &crumbs,
        )
        .outcome,
        ReconfigureDeviceOutcome::RefusedWhileRecording
    );
    take.complete.store(true, Ordering::Release);

    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .register_capture_consumer(7)
        .expect("capture consumer registers");

    assert_eq!(
        select_output(
            Some(RequestedAudioDeviceDto {
                id: "out-2".to_string(),
                name: None,
            }),
            &state,
            &crumbs,
        )
        .outcome,
        ReconfigureDeviceOutcome::RefusedWhileRecording
    );
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .unregister_capture_consumer(7)
        .expect("capture consumer unregisters");

    let active_take = Arc::new(AtomicBool::new(true));
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .push_active_project_take_for_test(Arc::clone(&active_take));

    assert_eq!(
        select_input(
            Some(RequestedAudioDeviceDto {
                id: "in-2".to_string(),
                name: None,
            }),
            &state,
            &crumbs,
        )
        .outcome,
        ReconfigureDeviceOutcome::RefusedWhileRecording
    );
    assert!(slot_holds_an_engine(&state));
    assert!(state
        .preferred_output_device
        .lock()
        .expect("preferred output lock")
        .is_none());
    assert!(state
        .preferred_input_device
        .lock()
        .expect("preferred input lock")
        .is_none());

    active_take.store(false, Ordering::Release);
    assert_eq!(
        select_input(
            Some(RequestedAudioDeviceDto {
                id: "in-2".to_string(),
                name: Some("Mic 2".to_string()),
            }),
            &state,
            &crumbs,
        )
        .outcome,
        ReconfigureDeviceOutcome::Applied
    );
    assert!(!slot_holds_an_engine(&state));
}

#[test]
fn separate_input_and_output_devices_warn_and_allow_while_matching_devices_clear_warning() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .set_negotiated_devices_for_test(
            None,
            Some("out-main".to_string()),
            Some("Main Interface".to_string()),
            None,
            None,
        );

    let separate = select_input(
        Some(RequestedAudioDeviceDto {
            id: "in-usb".to_string(),
            name: Some("USB Mic".to_string()),
        }),
        &state,
        &crumbs,
    );
    let expected_hint = cfg!(target_os = "macos").then(|| MACOS_AGGREGATE_DEVICE_HINT.to_string());
    assert_eq!(
        separate,
        ReconfigureDeviceResult {
            outcome: ReconfigureDeviceOutcome::Applied,
            retired_instance_ids: Vec::new(),
            clock_drift_warning: Some(InputOutputClockWarningDto {
                output_device_id: "out-main".to_string(),
                output_device_name: Some("Main Interface".to_string()),
                input_device_id: "in-usb".to_string(),
                input_device_name: Some("USB Mic".to_string()),
                aggregate_device_hint: expected_hint.clone(),
            }),
        }
    );

    let _restarted = fill_slot_with_capture_engine(&state);
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .set_negotiated_devices_for_test(
            None,
            Some("out-main".to_string()),
            Some("Main Interface".to_string()),
            None,
            Some(RequestedAudioDevice {
                id: "in-usb".to_string(),
                name: Some("USB Mic".to_string()),
            }),
        );

    let matched = select_input(
        Some(RequestedAudioDeviceDto {
            id: "out-main".to_string(),
            name: Some("Main Interface".to_string()),
        }),
        &state,
        &crumbs,
    );
    assert_eq!(matched.outcome, ReconfigureDeviceOutcome::Applied);
    assert_eq!(matched.clock_drift_warning, None);
}

#[test]
fn audio_device_status_surfaces_granted_devices_fallback_notice_and_clock_warning() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let fallback = OutputDeviceFallbackNotice {
        requested_device_id: "out-gone".to_string(),
        requested_device_name: Some("Gone DAC".to_string()),
        granted_device_id: Some("out-default".to_string()),
        granted_device_name: Some("Built-in".to_string()),
        reason: OutputFallbackReason::DeviceMissing,
    };
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .set_negotiated_devices_for_test(
            Some(RequestedAudioDevice {
                id: "out-gone".to_string(),
                name: Some("Gone DAC".to_string()),
            }),
            Some("out-default".to_string()),
            Some("Built-in".to_string()),
            Some(fallback.clone()),
            Some(RequestedAudioDevice {
                id: "in-usb".to_string(),
                name: Some("USB Mic".to_string()),
            }),
        );

    let expected_hint = cfg!(target_os = "macos").then(|| MACOS_AGGREGATE_DEVICE_HINT.to_string());
    assert_eq!(
        get_audio_device_status(&state),
        AudioDeviceStatus {
            running: true,
            requested_output_device: Some(RequestedAudioDeviceDto {
                id: "out-gone".to_string(),
                name: Some("Gone DAC".to_string()),
            }),
            granted_output_device_id: Some("out-default".to_string()),
            granted_output_device_name: Some("Built-in".to_string()),
            output_fallback_notice: Some(OutputDeviceFallbackNoticeDto {
                requested_device_id: "out-gone".to_string(),
                requested_device_name: Some("Gone DAC".to_string()),
                granted_device_id: Some("out-default".to_string()),
                granted_device_name: Some("Built-in".to_string()),
                reason: OutputFallbackReasonDto::DeviceMissing,
            }),
            requested_input_device: Some(RequestedAudioDeviceDto {
                id: "in-usb".to_string(),
                name: Some("USB Mic".to_string()),
            }),
            clock_drift_warning: Some(InputOutputClockWarningDto {
                output_device_id: "out-default".to_string(),
                output_device_name: Some("Built-in".to_string()),
                input_device_id: "in-usb".to_string(),
                input_device_name: Some("USB Mic".to_string()),
                aggregate_device_hint: expected_hint,
            }),
            requested_sample_rate: None,
            granted_sample_rate: Some(48_000),
            supported_sample_rates: Vec::new(),
        }
    );

    // Drive the real bootstrap path with a missing preferred output device and
    // verify fallback notice persistence, preference clearing, and no auto-revert.
    let bootstrap_state = AppState::default();
    let bootstrap_crumbs = CrumbsState::default();
    let missing_requested = RequestedAudioDevice {
        id: "out-missing".to_string(),
        name: Some("Missing DAC".to_string()),
    };
    *bootstrap_state
        .preferred_output_device
        .lock()
        .expect("preferred output lock") = Some(missing_requested.clone());

    let mut recorded_options: Vec<EngineOpenOptions> = Vec::new();
    let mut kept_commands = Vec::new();
    start_engine_if_needed_with(&bootstrap_state, 0, false, |options| {
        recorded_options.push(options.clone());
        let (mut handle, commands, _retired) =
            engine_handle_for_command_capture(64).map_err(|e| e.to_string())?;
        kept_commands.push(commands);
        handle.set_negotiated_devices_for_test(
            options.requested_output_device,
            Some("out-default".to_string()),
            Some("Built-in".to_string()),
            Some(OutputDeviceFallbackNotice {
                requested_device_id: "out-missing".to_string(),
                requested_device_name: Some("Missing DAC".to_string()),
                granted_device_id: Some("out-default".to_string()),
                granted_device_name: Some("Built-in".to_string()),
                reason: OutputFallbackReason::DeviceMissing,
            }),
            options.requested_input_device,
        );
        Ok(handle)
    })
    .expect("bootstrap succeeds on fallback");

    assert_eq!(recorded_options.len(), 1);
    assert_eq!(
        recorded_options[0].requested_output_device,
        Some(missing_requested)
    );
    assert!(bootstrap_state
        .preferred_output_device
        .lock()
        .expect("preferred output lock")
        .is_none());
    let persisted_notice = OutputDeviceFallbackNoticeDto {
        requested_device_id: "out-missing".to_string(),
        requested_device_name: Some("Missing DAC".to_string()),
        granted_device_id: Some("out-default".to_string()),
        granted_device_name: Some("Built-in".to_string()),
        reason: OutputFallbackReasonDto::DeviceMissing,
    };
    assert_eq!(
        bootstrap_state
            .output_fallback_notice
            .lock()
            .expect("fallback notice lock")
            .as_ref()
            .map(Into::into),
        Some(persisted_notice.clone())
    );

    let buf = block_on_test(set_preferred_buffer_frames(
        Some(256),
        &bootstrap_state,
        &bootstrap_crumbs,
        &NoWindowHost,
    ));
    assert_eq!(buf.outcome, ReconfigureBufferOutcome::Applied);
    assert_eq!(
        get_audio_device_status(&bootstrap_state),
        AudioDeviceStatus {
            running: false,
            requested_output_device: None,
            granted_output_device_id: None,
            granted_output_device_name: None,
            output_fallback_notice: Some(persisted_notice),
            requested_input_device: None,
            clock_drift_warning: None,
            requested_sample_rate: None,
            granted_sample_rate: None,
            supported_sample_rates: Vec::new(),
        }
    );

    start_engine_if_needed_with(&bootstrap_state, 0, false, |options| {
        recorded_options.push(options);
        let (handle, commands, _retired) =
            engine_handle_for_command_capture(64).map_err(|e| e.to_string())?;
        kept_commands.push(commands);
        Ok(handle)
    })
    .expect("second bootstrap succeeds without auto-revert");
    assert_eq!(recorded_options.len(), 2);
    assert_eq!(recorded_options[1].requested_output_device, None);

    let explicit_reset = select_output(None, &bootstrap_state, &bootstrap_crumbs);
    assert_eq!(explicit_reset.outcome, ReconfigureDeviceOutcome::Applied);
    assert!(bootstrap_state
        .output_fallback_notice
        .lock()
        .expect("fallback notice lock")
        .is_none());
}

#[test]
fn audio_device_inventory_dto_maps_outputs_and_inputs_accurately() {
    let inventory = AudioDeviceInventory {
        outputs: vec![AudioDeviceDescriptor {
            id: "out-usb".to_string(),
            name: "USB Interface Out".to_string(),
            is_default: true,
            supported_buffer_size_range: BufferSizeRange::new(64, 2048, 64),
            supported_sample_rates: vec![44_100, 48_000, 96_000],
        }],
        inputs: vec![AudioDeviceDescriptor {
            id: "in-mic".to_string(),
            name: "Condenser Mic".to_string(),
            is_default: false,
            supported_buffer_size_range: None,
            supported_sample_rates: vec![48_000],
        }],
    };

    assert_eq!(
        AudioDeviceInventoryDto::from(inventory),
        AudioDeviceInventoryDto {
            outputs: vec![AudioDeviceDescriptorDto {
                id: "out-usb".to_string(),
                name: "USB Interface Out".to_string(),
                is_default: true,
                supported_min_buffer_frames: Some(64),
                supported_max_buffer_frames: Some(2048),
                supported_step_buffer_frames: Some(64),
                supported_sample_rates: vec![44_100, 48_000, 96_000],
            }],
            inputs: vec![AudioDeviceDescriptorDto {
                id: "in-mic".to_string(),
                name: "Condenser Mic".to_string(),
                is_default: false,
                supported_min_buffer_frames: None,
                supported_max_buffer_frames: None,
                supported_step_buffer_frames: None,
                supported_sample_rates: vec![48_000],
            }],
        }
    );
}
