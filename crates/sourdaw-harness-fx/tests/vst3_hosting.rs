//! VST3 hosting rules observed at the plugin-facing boundary: purpose-built
//! classes of the dylib `cargo test` just built, loaded as a `.vst3` bundle
//! through the real module loader and `Vst3Wrapper`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

mod support;

use daw_plugin_host::vst3_wrapper::decode_state as decode_vst3_container;
use daw_plugin_host::{
    take_pending_process_refusal_signal, take_pending_service_change_signal, AudioPlugin,
    HostParameterUpdate, HostedPluginRuntime, PluginHostRequest, ProcessMode, ServiceChange,
    Vst3Wrapper,
};
use sourdaw_harness_fx::state::decode;
use sourdaw_harness_fx::{
    ADDED_PARAM_ID, ADD_PARAMETER_PARAM_ID, GAIN_DEFAULT, GAIN_PARAM_ID, LATENCY_FRAMES,
    LEVEL_PARAM_ID, LOG_ACTIVATE, LOG_BUS_ARRANGEMENTS, LOG_BUS_INFO, LOG_DEACTIVATE,
    LOG_SETUP_PROCESSING, RESTART_FOREVER_PARAM_ID, SURROUND_OUTPUT_PARAM_ID,
    VST3_ALTERNATING_START_CLASS_ID, VST3_MONO_COPY_CLASS_ID, VST3_PROCESSOR_TRUTH_CLASS_ID,
    VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID, VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID,
    VST3_RECONFIGURING_CLASS_ID, VST3_RECONFIGURING_INSTRUMENT_CLASS_ID, VST3_SLOW_START_CLASS_ID,
    VST3_SLOW_START_REFUSALS, VST3_START_REFUSED_CLASS_ID, WIDEN_OUTPUT_PARAM_ID,
};
use std::sync::{Arc, Mutex};
use support::InstalledPlugin;

const BLOCK_FRAMES: usize = 64;

/// The process-refusal hint is process-wide, so every test here that raises
/// or reads it takes this first.
static REFUSAL_HINT: Mutex<()> = Mutex::new(());

fn refusal_hint_guard() -> std::sync::MutexGuard<'static, ()> {
    let guard = REFUSAL_HINT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    take_pending_process_refusal_signal();
    take_pending_service_change_signal();
    guard
}

/// A left and a right channel no sum or copy of one can pass for the other.
fn distinct_pair() -> (Vec<f32>, Vec<f32>) {
    let left = (0..BLOCK_FRAMES).map(|frame| frame as f32 / 64.0).collect();
    let right = (0..BLOCK_FRAMES)
        .map(|frame| -0.25 - frame as f32 / 128.0)
        .collect();
    (left, right)
}

/// One block of `left`/`right` through the plugin, returning both outputs.
fn process(plugin: &mut Vst3Wrapper, left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let inputs: [&[f32]; 2] = [left, right];
    let (mut out_left, mut out_right) = (vec![0.0f32; BLOCK_FRAMES], vec![0.0f32; BLOCK_FRAMES]);
    {
        let mut outputs: [&mut [f32]; 2] = [&mut out_left, &mut out_right];
        plugin.process_with_parameter_updates(&inputs, &mut outputs, BLOCK_FRAMES, &[]);
    }
    (out_left, out_right)
}

fn average(left: &[f32], right: &[f32]) -> Vec<f32> {
    left.iter()
        .zip(right)
        .map(|(left, right)| 0.5 * (left + right))
        .collect()
}

// ── A mono main input on a stereo slot (#6561) ──────────────────────────

/// The mono-input copy class hears the pair's average on its one input, and
/// its mono output is fanned to both channels — so each output channel is
/// exactly what the plugin was fed.
#[test]
fn a_mono_input_hears_the_average_of_the_stereo_pair() {
    let plugin = InstalledPlugin::create("vst3-mono-downmix");
    let mut wrapper = plugin.vst3_class(&VST3_MONO_COPY_CLASS_ID, ProcessMode::Realtime);
    let silence = vec![0.0f32; BLOCK_FRAMES];
    let tone: Vec<f32> = (0..BLOCK_FRAMES)
        .map(|frame| (frame as f32 / 8.0).sin())
        .collect();
    let inverted: Vec<f32> = tone.iter().map(|sample| -sample).collect();

    for (case, left, right) in [
        ("left only", &tone, &silence),
        ("right only", &silence, &tone),
        ("anti-phase", &tone, &inverted),
    ] {
        let (out_left, out_right) = process(&mut wrapper, left, right);

        let expected = average(left, right);
        assert_eq!(out_left, expected, "{case}: the plugin's one input");
        assert_eq!(out_right, expected, "{case}: the mono output fans to both");
    }
    let (heard, _) = process(&mut wrapper, &silence, &tone);
    assert!(
        heard.iter().any(|sample| *sample != 0.0),
        "a right-only signal must reach a mono input"
    );
}

/// A stereo input is still handed both channels apart: the reconfiguring class
/// starts stereo in, mono out, and copies its input's first channel — which
/// must be the left channel alone, not a downmix.
#[test]
fn a_stereo_input_is_handed_each_channel_unmixed() {
    let plugin = InstalledPlugin::create("vst3-stereo-unmixed");
    let mut wrapper = plugin.vst3_class(&VST3_RECONFIGURING_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    let (out_left, out_right) = process(&mut wrapper, &left, &right);

    assert_eq!(out_left, left);
    assert_eq!(out_right, left, "the mono output fans to both channels");
}

// ── Restart requests that change the component (#6563) ──────────────────

/// The reconfiguring class's lifecycle log, read through its state chunk.
fn lifecycle_log(wrapper: &Vst3Wrapper) -> Vec<u8> {
    let (component, _controller) =
        decode_vst3_container(&wrapper.get_state().expect("the probe reports its log")).unwrap();
    component
}

#[test]
fn detector_state_setter_trace_distinguishes_owner_and_worker_per_instance() {
    use daw_plugin_host::vst3_wrapper::encode_state;
    use sourdaw_harness_fx::VST3_DETECTOR_CLASS_ID;

    let plugin = InstalledPlugin::create("vst3-state-setter-thread-trace");
    let mut traced = plugin.vst3_class(&VST3_DETECTOR_CLASS_ID, ProcessMode::Realtime);
    let mut unarmed = plugin.vst3_class(&VST3_DETECTOR_CLASS_ID, ProcessMode::Realtime);
    let traced_before = lifecycle_log(&traced);
    let unarmed_before = lifecycle_log(&unarmed);
    // The fixture wire protocol arms one instance and encodes each setter as
    // component/view/editor followed by owner/worker.
    let arm = encode_state(b"sourdaw:vst3:setter-trace:v1", b"editor");
    let near_arm = encode_state(b"sourdaw:vst3:setter-trace:v1x", b"editor");
    let ordinary = encode_state(b"ordinary component state", b"editor");

    traced.set_state(&arm).unwrap();
    unarmed.set_state(&near_arm).unwrap();
    assert_eq!(&lifecycle_log(&traced)[traced_before.len()..], b"CoVoEo");
    assert_eq!(lifecycle_log(&unarmed), unarmed_before);

    let owner = std::thread::current().id();
    let (worker, traced_result, unarmed_result) = std::thread::scope(|scope| {
        scope
            .spawn(|| {
                (
                    std::thread::current().id(),
                    traced.set_state(&ordinary),
                    unarmed.set_state(&ordinary),
                )
            })
            .join()
            .unwrap()
    });
    assert_ne!(worker, owner);
    traced_result.unwrap();
    unarmed_result.unwrap();
    assert_eq!(
        &lifecycle_log(&traced)[traced_before.len()..],
        b"CoVoEoCwVwEw"
    );
    assert_eq!(lifecycle_log(&unarmed), unarmed_before);

    traced.set_state(&ordinary).unwrap();
    assert_eq!(
        &lifecycle_log(&traced)[traced_before.len()..],
        b"CoVoEoCwVwEwCoVoEo"
    );
    assert_eq!(lifecycle_log(&unarmed), unarmed_before);
}

/// The ordered phases of a restart, folding consecutive calls of the same
/// kind together. An arrangement call separates the two bus description reads.
fn cycle_shape(calls: &[u8]) -> Vec<u8> {
    let mut shape: Vec<u8> = Vec::new();
    for call in calls {
        if shape.last() != Some(call) {
            shape.push(*call);
        }
    }
    shape
}

fn wrapper_recording_requests(
    plugin: &InstalledPlugin,
) -> (Vst3Wrapper, Arc<Mutex<Vec<PluginHostRequest>>>) {
    let wrapper = plugin.vst3_class(&VST3_RECONFIGURING_CLASS_ID, ProcessMode::Realtime);
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    assert!(
        wrapper.set_plugin_host_request_notifier(Box::new(move |request| {
            recorded.lock().unwrap().push(request);
        }))
    );
    (wrapper, requests)
}

/// `kIoChanged` after the output widens to stereo: the handler only records
/// it, blocks keep the geometry they had until the control path runs the
/// cycle. While deactivated, the cycle reads the buses, negotiates the
/// arrangement, checks the endpoint descriptions again, and sets up
/// processing before reactivation lets the new layout carry audio.
#[test]
fn a_bus_change_is_answered_by_a_reactivation_that_adopts_the_new_layout() {
    let plugin = InstalledPlugin::create("vst3-io-changed");
    let (mut wrapper, requests) = wrapper_recording_requests(&plugin);
    let (left, right) = distinct_pair();

    wrapper.set_parameter(WIDEN_OUTPUT_PARAM_ID, 1.0);
    let before_cycle = lifecycle_log(&wrapper);

    assert_eq!(
        *requests.lock().unwrap(),
        [PluginHostRequest::ComponentRestart]
    );
    assert_eq!(
        process(&mut wrapper, &left, &right),
        (left.clone(), left.clone()),
        "until the cycle runs, blocks use the layout the plugin agreed at activation"
    );
    assert_eq!(
        lifecycle_log(&wrapper),
        before_cycle,
        "neither the handler nor a block runs any part of the cycle"
    );

    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));

    let log = lifecycle_log(&wrapper);
    assert_eq!(
        cycle_shape(&log[before_cycle.len()..]),
        [
            LOG_DEACTIVATE,
            LOG_BUS_INFO,
            LOG_BUS_ARRANGEMENTS,
            LOG_BUS_INFO,
            LOG_SETUP_PROCESSING,
            LOG_ACTIVATE
        ]
    );
    assert_eq!(
        process(&mut wrapper, &left, &right),
        (left, right),
        "the stereo output the plugin moved to reaches both channels"
    );
    assert_eq!(
        wrapper.apply_component_restart().ok(),
        Some(false),
        "one request, one cycle"
    );
}

/// `kReloadComponent` after the plugin publishes another parameter: the same
/// cycle runs, and the parameter list is asked to be read again.
#[test]
fn a_reload_reactivates_and_asks_for_a_parameter_rescan() {
    let plugin = InstalledPlugin::create("vst3-reload");
    let (mut wrapper, requests) = wrapper_recording_requests(&plugin);

    wrapper.set_parameter(ADD_PARAMETER_PARAM_ID, 1.0);
    let before_cycle = lifecycle_log(&wrapper);
    assert!(
        !wrapper.take_parameters_rescan(),
        "the rescan follows the cycle"
    );

    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));

    let log = lifecycle_log(&wrapper);
    let shape = cycle_shape(&log[before_cycle.len()..]);
    assert_eq!(shape.first(), Some(&LOG_DEACTIVATE));
    assert_eq!(shape.last(), Some(&LOG_ACTIVATE));
    assert_eq!(
        *requests.lock().unwrap(),
        [
            PluginHostRequest::ComponentRestart,
            PluginHostRequest::ParametersRescan
        ]
    );
    assert!(wrapper.take_parameters_rescan());
    assert!(wrapper
        .get_parameters()
        .iter()
        .any(|parameter| parameter.id == ADDED_PARAM_ID));
}

/// A six-channel output no stereo slot can carry is refused by name, and the
/// slot passes its effect's dry signal rather than running on the two-channel
/// geometry it had before.
#[test]
fn a_bus_change_the_host_cannot_route_takes_the_slot_out_of_service() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-io-unroutable");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);
    let (left, right) = distinct_pair();

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 1.0);
    let refusal = wrapper
        .apply_component_restart()
        .expect_err("six output channels cannot be routed")
        .to_string();
    assert!(
        take_pending_process_refusal_signal(),
        "the refusal wakes the control path's failure reporter"
    );

    assert!(
        refusal.contains("Sourdaw Harness Fx Reconfiguring")
            && refusal.contains("main output bus runs 6 channels"),
        "{refusal}"
    );
    assert!(!wrapper.is_activated());
    assert!(wrapper.has_passed_a_block_unprocessed());
    assert_eq!(
        process(&mut wrapper, &left, &right),
        (left, right),
        "an effect out of service passes its dry input"
    );

    assert_eq!(wrapper.reactivate_for_latency().ok(), Some(0));
    assert!(
        !wrapper.is_activated(),
        "a latency change does not bring back a layout the host refused"
    );

    let report = wrapper
        .take_layout_refusal_report()
        .expect("a standing refusal is reported");
    assert!(
        report.contains("Sourdaw Harness Fx Reconfiguring")
            && report.ends_with("its blocks pass through unprocessed"),
        "{report}"
    );
    assert_eq!(
        wrapper.take_layout_refusal_report(),
        None,
        "the refusal is reported once"
    );
}

/// The refused layout is published to the slot once with the line naming it,
/// again as back in service once a restart the host can route lands, and the
/// hint that wakes the visit rises on both transitions.
#[test]
fn a_refused_layout_is_published_once_and_again_when_the_slot_recovers() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-io-unroutable-service");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 1.0);
    wrapper
        .apply_component_restart()
        .expect_err("six output channels cannot be routed");
    assert!(
        take_pending_service_change_signal(),
        "the refusal wakes the service visit"
    );

    let reason = match wrapper.take_service_change() {
        Some(ServiceChange::OutOfService { reason }) => Some(reason),
        _ => None,
    }
    .expect("a standing refusal is published as out of service");
    assert!(
        reason.contains("Sourdaw Harness Fx Reconfiguring")
            && reason.contains("main output bus runs 6 channels")
            && reason.ends_with("its blocks pass through unprocessed"),
        "{reason}"
    );
    assert_eq!(
        wrapper.take_service_change(),
        None,
        "the same refusal is published once"
    );

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 0.0);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(
        take_pending_service_change_signal(),
        "the recovery wakes the service visit"
    );
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// A plugin that declines `setProcessing` is published as out of service by
/// the block that finds it so, and not again by the blocks after it.
#[test]
fn a_refused_start_of_processing_is_published_once() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-start-refused-service");
    let mut wrapper = plugin.vst3_class(&VST3_START_REFUSED_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    assert_eq!(
        wrapper.take_service_change(),
        None,
        "served until a block says otherwise"
    );
    process(&mut wrapper, &left, &right);
    process(&mut wrapper, &left, &right);

    assert!(
        take_pending_service_change_signal(),
        "the refused start wakes the service visit"
    );
    let reason = match wrapper.take_service_change() {
        Some(ServiceChange::OutOfService { reason }) => Some(reason),
        _ => None,
    }
    .expect("a refused start is published as out of service");
    assert_eq!(
        reason,
        "it refused to start processing; its blocks pass through unprocessed"
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// The control path's reporter is what takes the refusal's one report, so a
/// slot out of service says so in the running app and only once.
#[test]
fn the_reporter_reports_a_refused_layout_once() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-io-unroutable-reported");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 1.0);
    wrapper
        .apply_component_restart()
        .expect_err("six output channels cannot be routed");
    wrapper.report_plugin_observations();

    assert_eq!(
        wrapper.take_layout_refusal_report(),
        None,
        "the reporter already took the refusal's report"
    );
}

/// An engine write carried by a block the slot skips while out of service
/// waits for the processor: once a restart the host can route brings the
/// slot back, the first block the plugin is handed carries it.
#[test]
fn a_write_made_while_out_of_service_lands_once_the_slot_recovers() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-io-recovers");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);
    let (left, right) = distinct_pair();
    let (unity, _) = process(&mut wrapper, &left, &right);

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 1.0);
    wrapper
        .apply_component_restart()
        .expect_err("six output channels cannot be routed");
    let level = HostParameterUpdate {
        param_id: LEVEL_PARAM_ID,
        value: 0.5,
        sample_offset: 0,
    };
    let inputs: [&[f32]; 2] = [&left, &right];
    let (mut skipped_left, mut skipped_right) =
        (vec![0.0f32; BLOCK_FRAMES], vec![0.0f32; BLOCK_FRAMES]);
    let mut outputs: [&mut [f32]; 2] = [&mut skipped_left, &mut skipped_right];
    wrapper.process_with_parameter_updates(&inputs, &mut outputs, BLOCK_FRAMES, &[level]);
    process(&mut wrapper, &left, &right);

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 0.0);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(wrapper.is_activated());

    let halved: Vec<f32> = unity.iter().map(|sample| sample * 0.5).collect();
    let (out_left, out_right) = process(&mut wrapper, &left, &right);
    assert_eq!(
        out_left, halved,
        "the write made out of service reached the processor"
    );
    assert_eq!(out_right, halved);
}

/// The same refusal on a class the factory lists as an instrument silences
/// the slot: an instrument has no dry signal of its own, and passing what it
/// was fed would play routed audio out of a voice slot at unity.
#[test]
fn an_instrument_whose_bus_change_cannot_be_routed_falls_silent() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-io-unroutable-instrument");
    let mut wrapper = plugin.vst3_class(
        &VST3_RECONFIGURING_INSTRUMENT_CLASS_ID,
        ProcessMode::Realtime,
    );
    let (left, right) = distinct_pair();

    wrapper.set_parameter(SURROUND_OUTPUT_PARAM_ID, 1.0);
    wrapper
        .apply_component_restart()
        .expect_err("six output channels cannot be routed");

    let silence = vec![0.0f32; BLOCK_FRAMES];
    assert_eq!(
        process(&mut wrapper, &left, &right),
        (silence.clone(), silence),
        "an instrument out of service is silenced, never fed through"
    );
}

/// A plugin that asks for another bus restart from inside every activation
/// is chased only so far: one call runs a bounded number of cycles, drops the
/// last ask, and the next call has nothing to run.
#[test]
fn a_plugin_that_asks_for_a_restart_on_every_activation_is_cycled_a_bounded_number_of_times() {
    let plugin = InstalledPlugin::create("vst3-io-restart-forever");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);
    let activations = |wrapper: &Vst3Wrapper| {
        lifecycle_log(wrapper)
            .iter()
            .filter(|call| **call == LOG_ACTIVATE)
            .count()
    };

    wrapper.set_parameter(RESTART_FOREVER_PARAM_ID, 1.0);
    let before = activations(&wrapper);

    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert_eq!(
        activations(&wrapper) - before,
        4,
        "one call runs the bounded number of reactivations"
    );
    assert!(wrapper.is_activated());

    assert_eq!(wrapper.apply_component_restart().ok(), Some(false));
    assert_eq!(
        activations(&wrapper) - before,
        4,
        "the dropped ask runs no cycle"
    );
}

// ── A host parameter write the plugin takes (#6592) ─────────────────────

/// A plugin whose controller refuses host writes and reads every value back
/// from its processor: a write to an instance no engine is running reaches
/// the processor at once, so the next read and the saved state both hold it.
#[test]
fn a_write_to_an_idle_instance_whose_processor_is_the_truth_lands() {
    let plugin = InstalledPlugin::create("vst3-processor-truth-write");
    let mut wrapper = plugin.vst3_class(&VST3_PROCESSOR_TRUTH_CLASS_ID, ProcessMode::Realtime);

    wrapper.set_parameter(GAIN_PARAM_ID, 0.25);

    let gain = wrapper
        .get_parameters()
        .into_iter()
        .find(|parameter| parameter.id == GAIN_PARAM_ID)
        .expect("the class publishes Gain")
        .value;
    assert_eq!(gain, 0.25);
    let (component, _controller) = decode_vst3_container(&wrapper.get_state().unwrap()).unwrap();
    assert_eq!(decode(&component).unwrap().gain, 0.25);
}

/// A write the flush delivered is taken off the queue: a preset loaded
/// afterwards keeps its own value through the next block instead of having
/// the already-delivered write played back over it.
#[test]
fn a_flushed_write_is_not_delivered_again_over_a_later_preset() {
    let plugin = InstalledPlugin::create("vst3-processor-truth-flush-settles");
    let preset = {
        let mut donor = plugin.vst3_class(&VST3_PROCESSOR_TRUTH_CLASS_ID, ProcessMode::Realtime);
        donor.set_parameter(GAIN_PARAM_ID, 0.7);
        donor.get_state().unwrap()
    };
    let mut wrapper = plugin.vst3_class(&VST3_PROCESSOR_TRUTH_CLASS_ID, ProcessMode::Realtime);

    wrapper.set_parameter(GAIN_PARAM_ID, 0.25);
    wrapper.set_state(&preset).unwrap();
    let (left, right) = distinct_pair();
    process(&mut wrapper, &left, &right);

    let (component, _controller) = decode_vst3_container(&wrapper.get_state().unwrap()).unwrap();
    assert_eq!(decode(&component).unwrap().gain, 0.7);
}

/// An engine write carried by a block whose processing start the plugin
/// refused is not lost with that block: it reaches the processor on the first
/// block the plugin does process.
#[test]
fn a_write_in_a_block_the_plugin_refused_to_start_lands_on_its_first_processed_block() {
    let plugin = InstalledPlugin::create("vst3-processor-truth-late-start");
    let mut wrapper = plugin.vst3_class(
        &VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID,
        ProcessMode::Realtime,
    );
    let (left, right) = distinct_pair();
    let gain = |wrapper: &Vst3Wrapper| {
        wrapper
            .get_parameters()
            .into_iter()
            .find(|parameter| parameter.id == GAIN_PARAM_ID)
            .expect("the class publishes Gain")
            .value
    };
    let block = |wrapper: &mut Vst3Wrapper, updates: &[HostParameterUpdate]| {
        let inputs: [&[f32]; 2] = [&left, &right];
        let (mut out_left, mut out_right) =
            (vec![0.0f32; BLOCK_FRAMES], vec![0.0f32; BLOCK_FRAMES]);
        let mut outputs: [&mut [f32]; 2] = [&mut out_left, &mut out_right];
        wrapper.process_with_parameter_updates(&inputs, &mut outputs, BLOCK_FRAMES, updates);
    };

    block(
        &mut wrapper,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM_ID,
            value: 0.25,
            sample_offset: 0,
        }],
    );
    assert_ne!(
        gain(&wrapper),
        0.25,
        "the refused block reached no processor"
    );

    block(&mut wrapper, &[]);
    assert_eq!(gain(&wrapper), 0.25);
}

/// A plugin that refuses its first start and accepts the next is published
/// out of service by the refused block and back in service by the block that
/// starts it, each once.
#[test]
fn a_refused_start_that_later_succeeds_is_published_back_in_service_once() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-late-start-service");
    let mut wrapper = plugin.vst3_class(
        &VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID,
        ProcessMode::Realtime,
    );
    let (left, right) = distinct_pair();

    process(&mut wrapper, &left, &right);
    assert!(
        take_pending_service_change_signal(),
        "the refused start wakes the service visit"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    assert_eq!(wrapper.take_service_change(), None);

    process(&mut wrapper, &left, &right);
    assert!(
        take_pending_service_change_signal(),
        "the start that succeeds wakes the service visit"
    );
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// A stop requested after a refusal leaves the plugin unprocessed, which is
/// not the host taking it out of service.
#[test]
fn a_requested_stop_after_a_refused_start_is_not_out_of_service() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-start-refused-then-stopped");
    let mut wrapper = plugin.vst3_class(&VST3_START_REFUSED_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    process(&mut wrapper, &left, &right);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    wrapper.processing_gate().request_stop();
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// Repeated refused blocks within one episode wake the service visit only once,
/// even after the first block's hint and change have been consumed.
#[test]
fn repeated_refused_blocks_within_one_episode_raise_the_service_hint_once() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-repeated-refusal-service");
    let mut wrapper = plugin.vst3_class(&VST3_START_REFUSED_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    process(&mut wrapper, &left, &right);
    assert!(
        take_pending_service_change_signal(),
        "the first refused block raises the service hint"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    process(&mut wrapper, &left, &right);
    assert!(
        !take_pending_service_change_signal(),
        "a repeated refused block in the same episode does not raise the service hint again"
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// A refusal after a recovery without a host stop (via latency reactivation,
/// which requests a fresh start without clearing `start_refusal_signalled`)
/// wakes the service visit and publishes out of service again. The
/// repeated-block hint check lives in
/// `repeated_refused_blocks_within_one_episode_raise_the_service_hint_once`.
#[test]
fn a_second_refusal_after_a_recovery_is_published_once_more() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-second-refusal-service");
    let mut wrapper = plugin.vst3_class(&VST3_ALTERNATING_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    process(&mut wrapper, &left, &right);
    assert!(take_pending_service_change_signal());
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    process(&mut wrapper, &left, &right);
    assert!(take_pending_service_change_signal());
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );

    wrapper
        .reactivate_for_latency()
        .expect("reactivation should succeed");
    assert!(
        !take_pending_service_change_signal(),
        "reactivation without a host stop block does not raise the service hint"
    );
    process(&mut wrapper, &left, &right);

    assert!(
        take_pending_service_change_signal(),
        "a refusal after a no-stop recovery wakes the service visit again"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    assert_eq!(wrapper.take_service_change(), None);
}

/// A stop the host requests after a refusal retracts the out-of-service line:
/// the stop wakes the service visit, so the later start the plugin accepts has
/// nothing left to publish.
#[test]
fn a_stop_after_a_refusal_publishes_the_recovery() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-stop-after-refusal-service");
    let mut wrapper = plugin.vst3_class(&VST3_ALTERNATING_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    process(&mut wrapper, &left, &right);
    assert!(take_pending_service_change_signal());
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    wrapper.processing_gate().request_stop();
    process(&mut wrapper, &left, &right);
    wrapper.processing_gate().request_start();
    process(&mut wrapper, &left, &right);

    assert!(
        take_pending_service_change_signal(),
        "the stop after a refusal wakes the service visit"
    );
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// Process enough blocks to spend one refusal episode's whole retry budget on
/// the slow-start class, which refuses exactly that many starts.
fn spend_the_refusal_budget(wrapper: &mut Vst3Wrapper, left: &[f32], right: &[f32]) {
    for _ in 0..VST3_SLOW_START_REFUSALS {
        process(wrapper, left, right);
    }
    assert!(
        !wrapper.processing_gate().is_processing(),
        "every start in the budget was refused"
    );
}

/// Inside one refusal episode the host stops asking once the retry budget is
/// spent, even though the next start it asked for would have been accepted. A
/// start requested again with no stop before it is the same episode.
#[test]
fn a_refusal_episode_stops_asking_once_its_retry_budget_is_spent() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-slow-start-capped");
    let mut wrapper = plugin.vst3_class(&VST3_SLOW_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    spend_the_refusal_budget(&mut wrapper, &left, &right);
    wrapper.processing_gate().request_start();
    for _ in 0..4 {
        process(&mut wrapper, &left, &right);
    }

    assert!(
        !wrapper.processing_gate().is_processing(),
        "a spent budget asks the plugin no more starts in the same episode"
    );
}

/// A start the host requests after stopping a plugin whose refusals spent the
/// retry budget opens a new episode: the plugin is asked again and processes
/// once it accepts.
#[test]
fn a_restart_after_a_spent_refusal_budget_asks_the_plugin_again() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-slow-start-restarted");
    let mut wrapper = plugin.vst3_class(&VST3_SLOW_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    spend_the_refusal_budget(&mut wrapper, &left, &right);
    wrapper.processing_gate().request_stop();
    process(&mut wrapper, &left, &right);
    wrapper.processing_gate().request_start();
    process(&mut wrapper, &left, &right);

    assert!(
        wrapper.processing_gate().is_processing(),
        "the restart asks the plugin to start again, and it accepts"
    );
}

/// A stop and a start with no block between them — an unload cancelled before
/// the audio thread visits, or a recovery from an unresponsive verdict — still
/// open a new refusal episode.
#[test]
fn a_restart_with_no_block_between_stop_and_start_opens_a_new_refusal_budget() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-slow-start-restarted-unvisited");
    let mut wrapper = plugin.vst3_class(&VST3_SLOW_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    spend_the_refusal_budget(&mut wrapper, &left, &right);
    wrapper.processing_gate().request_stop();
    wrapper.processing_gate().request_start();
    process(&mut wrapper, &left, &right);

    assert!(
        wrapper.processing_gate().is_processing(),
        "the restart asks the plugin to start again, and it accepts"
    );
}

/// The reactivation a latency change runs restarts processing, which opens a
/// new refusal episode for a plugin whose refusals spent the last one.
#[test]
fn a_latency_resetup_after_a_spent_refusal_budget_asks_the_plugin_again() {
    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-slow-start-latency-resetup");
    let mut wrapper = plugin.vst3_class(&VST3_SLOW_START_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();

    spend_the_refusal_budget(&mut wrapper, &left, &right);
    wrapper
        .reactivate_for_latency()
        .expect("the class accepts the re-setup");
    process(&mut wrapper, &left, &right);

    assert!(
        wrapper.processing_gate().is_processing(),
        "the re-setup asks the plugin to start again, and it accepts"
    );
}

/// The idle flush enters the processing state for its one call and leaves it
/// again, so the first real block starts processing normally rather than
/// asking a plugin already in that state to enter it twice.
#[test]
fn an_idle_flush_leaves_the_processing_state_it_entered() {
    let plugin = InstalledPlugin::create("vst3-idle-flush-stops");
    let (mut wrapper, _requests) = wrapper_recording_requests(&plugin);
    let (left, right) = distinct_pair();

    wrapper.set_parameter(LEVEL_PARAM_ID, 0.5);

    let halved: Vec<f32> = left.iter().map(|sample| sample * 0.5).collect();
    assert_eq!(
        process(&mut wrapper, &left, &right),
        (halved.clone(), halved),
        "the first block is processed, at the level the flush delivered"
    );
}

/// A plugin that declines to enter the processing state for the flush is not
/// handed the flush's `process` call.
#[test]
fn an_idle_flush_the_plugin_declines_to_start_calls_no_process() {
    let plugin = InstalledPlugin::create("vst3-idle-flush-declined");
    let mut wrapper = plugin.vst3_class(&VST3_START_REFUSED_CLASS_ID, ProcessMode::Realtime);

    wrapper.set_parameter(GAIN_PARAM_ID, 0.25);

    let (component, _controller) = decode_vst3_container(&wrapper.get_state().unwrap()).unwrap();
    assert_eq!(decode(&component).unwrap().gain, GAIN_DEFAULT);
}

/// A write whose flush the processor refuses stays queued for the processor's
/// next block, rather than being dropped with the failed call.
#[test]
fn a_write_whose_flush_the_processor_refuses_lands_on_the_next_block() {
    let plugin = InstalledPlugin::create("vst3-processor-truth-refused-flush");
    let mut wrapper = plugin.vst3_class(
        &VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID,
        ProcessMode::Realtime,
    );
    let gain = |wrapper: &Vst3Wrapper| {
        wrapper
            .get_parameters()
            .into_iter()
            .find(|parameter| parameter.id == GAIN_PARAM_ID)
            .expect("the class publishes Gain")
            .value
    };

    // The class fails its third `process` call; each idle write is one flush.
    wrapper.set_parameter(GAIN_PARAM_ID, 0.1);
    wrapper.set_parameter(GAIN_PARAM_ID, 0.2);
    wrapper.set_parameter(GAIN_PARAM_ID, 0.25);
    assert_eq!(gain(&wrapper), 0.2, "the refused flush did not land");

    let silence = vec![0.0f32; BLOCK_FRAMES];
    process(&mut wrapper, &silence, &silence);

    assert_eq!(
        gain(&wrapper),
        0.25,
        "the held write reaches the next block"
    );
}

#[test]
fn inactive_bus_tables_match_the_declared_rows_across_io_restart() {
    use sourdaw_harness_fx::VST3_DETECTOR_CLASS_ID;

    let _hint = refusal_hint_guard();
    let plugin = InstalledPlugin::create("vst3-inactive-bus-tables");
    let mut wrapper = plugin.vst3_class(&VST3_DETECTOR_CLASS_ID, ProcessMode::Realtime);
    let (left, right) = distinct_pair();
    let half = |samples: &[f32]| {
        samples
            .iter()
            .map(|sample| sample * 0.5)
            .collect::<Vec<_>>()
    };
    let expected = (half(&left), half(&right));

    wrapper.set_parameter(LEVEL_PARAM_ID, 0.5);
    assert_eq!(
        process(&mut wrapper, &left, &right),
        expected,
        "the processor rejects the initial block unless every inactive row has its full table"
    );

    wrapper.set_parameter(WIDEN_OUTPUT_PARAM_ID, 1.0);
    assert!(wrapper.apply_component_restart().unwrap());
    assert_eq!(
        process(&mut wrapper, &left, &right),
        expected,
        "the widening inactive output requires all six slots after restart"
    );
}

#[test]
fn a_latency_reactivation_silences_the_old_detector_token_until_fresh_selection() {
    use daw_plugin_host::traits::{AudioPortIdentity, Vst3LiveAudioPortId};
    use daw_plugin_host::{HostedDetectorBinding, HostedRuntime};
    use sourdaw_harness_fx::VST3_DETECTOR_CLASS_ID;

    let plugin = InstalledPlugin::create("vst3-detector-latency-restart");
    let mut runtime =
        HostedRuntime::from(plugin.vst3_class(&VST3_DETECTOR_CLASS_ID, ProcessMode::Realtime));
    let wrapper = match &mut runtime {
        HostedRuntime::Vst3(wrapper) => Some(wrapper),
        HostedRuntime::Clap(_) => None,
    }
    .expect("the runtime was constructed from a VST3 wrapper");
    wrapper.set_parameter(LEVEL_PARAM_ID, 0.5);
    let key_b = |runtime: &HostedRuntime| {
        runtime
            .audio_ports()
            .unwrap()
            .iter()
            .find(|port| port.name.as_deref() == Some("Key B"))
            .and_then(|port| match port.availability {
                Ok(AudioPortIdentity::Vst3Live(identity)) => Some(identity),
                _ => None,
            })
            .expect("the fixture declares Key B with a live VST3 identity")
    };
    let programme = [[0.125; 8], [-0.25; 8]];
    let mut key = [0.0; 8];
    key[3] = 0.0625;
    key[5] = -0.125;
    let render = |runtime: &mut HostedRuntime, identity: Vst3LiveAudioPortId| {
        let mut left = [0.0; 8];
        let mut right = [0.0; 8];
        runtime.process_with_detector(
            &[&programme[0], &programme[1]],
            &mut [&mut left, &mut right],
            8,
            &[],
            &[],
            Some((HostedDetectorBinding::Vst3(identity.token()), &key)),
        );
        [left, right]
    };

    let selected = key_b(&runtime);
    let active = runtime
        .prepare_vst3_detector_input(selected)
        .unwrap()
        .unwrap()
        .identity();
    let scaled = [[0.0625; 8], [-0.125; 8]];
    let mut wet = scaled;
    wet[1][3] = 0.125;
    wet[1][5] = -0.625;
    assert_eq!(render(&mut runtime, active), wet);

    let wrapper = match &mut runtime {
        HostedRuntime::Vst3(wrapper) => Some(wrapper),
        HostedRuntime::Clap(_) => None,
    }
    .expect("the runtime was constructed from a VST3 wrapper");
    assert_eq!(wrapper.reactivate_for_latency().unwrap(), 0);
    assert_eq!(render(&mut runtime, active), scaled);
    assert!(runtime
        .prepare_vst3_detector_input(active)
        .unwrap()
        .is_none());

    let selected = key_b(&runtime);
    let fresh = runtime
        .prepare_vst3_detector_input(selected)
        .unwrap()
        .unwrap()
        .identity();
    assert_eq!(
        render(&mut runtime, active),
        scaled,
        "the selected detector still requires real zero-filled scratch when its token is stale"
    );
    assert_eq!(render(&mut runtime, fresh), wet);
}

/// `setProcessing` answering the SDK's default `kNotImplemented` is a plugin
/// that processes, not one that refused: its blocks are rendered.
#[test]
fn a_plugin_whose_set_processing_is_not_implemented_still_processes() {
    let plugin = InstalledPlugin::create("vst3-processing-unimplemented");
    let mut wrapper = plugin.vst3_class(&VST3_PROCESSOR_TRUTH_CLASS_ID, ProcessMode::Realtime);
    let mut impulse = vec![0.0f32; BLOCK_FRAMES];
    impulse[0] = 1.0;
    let silence = vec![0.0f32; BLOCK_FRAMES];

    let (first, _) = process(&mut wrapper, &impulse, &impulse);
    let (second, _) = process(&mut wrapper, &silence, &silence);

    assert!(!wrapper.has_passed_a_block_unprocessed());
    assert_ne!(first, impulse, "a processed block is not the dry input");
    assert_eq!(
        second[LATENCY_FRAMES - BLOCK_FRAMES],
        0.5,
        "the impulse returns at the latency, at the default gain"
    );
}
