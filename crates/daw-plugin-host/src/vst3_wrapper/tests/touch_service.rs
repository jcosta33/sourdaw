//! Live Touch eligibility follows the VST3 instance's current processing service.

use super::*;

fn render_runtime(runtime: &mut HostedRuntime) {
    runtime.process(
        &[&[0.0; 8], &[0.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
    );
}

fn assert_fresh_touch(runtime: &mut HostedRuntime, state: &FakeState) {
    assert!(runtime.accepts_live_parameter_touch());
    assert!(runtime.acquire_parameter_on_audio_thread(1_000));
    state.parameter_points.lock().expect("points").clear();
    runtime.process_with_parameter_updates(
        &[&[0.0; 8], &[0.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[HostParameterUpdate {
            param_id: 1_000,
            value: 0.7,
            sample_offset: 0,
        }],
    );
    assert_eq!(
        *state.parameter_points.lock().expect("points"),
        vec![(1_000, 0, 0.7)]
    );
}

#[test]
fn a_refused_processing_start_disallows_touch_until_a_real_block_recovers() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut runtime = HostedRuntime::Vst3(load(&state, COMBINED_CID));
    let processing = runtime.processing_gate();
    assert!(runtime.is_activated());
    assert!(!runtime.accepts_live_parameter_touch());

    render_runtime(&mut runtime);
    assert!(processing.wants_processing());
    assert!(!processing.is_processing());
    let start_calls = state.set_processing_calls.load(Ordering::Acquire);
    assert!(!runtime.accepts_live_parameter_touch());
    assert_eq!(
        state.set_processing_calls.load(Ordering::Acquire),
        start_calls
    );
    assert_eq!(state.process_calls.load(Ordering::Acquire), 0);

    state
        .refuses_processing_start
        .store(false, Ordering::Release);
    render_runtime(&mut runtime);
    assert!(runtime.accepts_live_parameter_touch());
    processing.request_stop();
    assert!(processing.is_processing());
    assert!(!runtime.accepts_live_parameter_touch());
    render_runtime(&mut runtime);
    processing.request_start();
    assert!(!runtime.accepts_live_parameter_touch());
    render_runtime(&mut runtime);

    assert_fresh_touch(&mut runtime, &state);
}

#[test]
fn a_layout_refusal_disallows_touch_while_the_component_remains_active() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 0.0, 8);
    assert!(wrapper.accepts_live_parameter_touch());
    let topology = |ports: &[AudioPort]| {
        ports
            .iter()
            .map(|port| (port.direction, port.role, port.channels, port.connection))
            .collect::<Vec<_>>()
    };
    let ports = wrapper.audio_ports().expect("active ports");
    assert!(ports.iter().all(|port| port.availability.is_ok()));
    let previous_topology = topology(ports);
    state.refuses_deactivation.store(true, Ordering::Release);
    state.request_io_changed();
    wrapper
        .apply_component_restart()
        .expect_err("the component refuses deactivation for its layout restart");
    assert!(wrapper.is_activated());
    assert_eq!(
        wrapper.audio_ports(),
        Err(AudioPortLayoutUnavailable::Inactive)
    );
    assert!(!wrapper.accepts_live_parameter_touch());
    let process_calls = state.process_calls.load(Ordering::Acquire);
    render(&mut wrapper, 0.0, 8);
    assert_eq!(state.process_calls.load(Ordering::Acquire), process_calls);

    state.refuses_deactivation.store(false, Ordering::Release);
    state.request_io_changed();
    wrapper
        .apply_component_restart()
        .expect("the layout restart recovers");
    let ports = wrapper.audio_ports().expect("recovered active ports");
    assert!(ports.iter().all(|port| port.availability.is_ok()));
    assert_eq!(topology(ports), previous_topology);
    assert!(!wrapper.accepts_live_parameter_touch());
    render(&mut wrapper, 0.0, 8);

    let mut runtime = HostedRuntime::Vst3(wrapper);
    assert_fresh_touch(&mut runtime, &state);
}
