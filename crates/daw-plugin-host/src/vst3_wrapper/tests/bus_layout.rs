//! Initial bus geometry, programme bindings, and scratch mapping.

use super::*;

// ── Bus geometry ────────────────────────────────────────────────────────

/// The ordinary case, pinned so the shapes below read as differences from it:
/// one stereo bus in each direction, both fed by the host's own scratch.
#[test]
fn a_stereo_effect_is_handed_one_fed_stereo_bus_in_each_direction() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// A plugin whose main output is mono must be told it has one output channel.
/// Claiming two while it only ever writes one is how a host reads a channel the
/// plugin never touched and calls the result audio.
#[test]
fn a_mono_output_plugin_is_handed_exactly_one_output_channel() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kMono)],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(1)]);
    assert!(
        output.iter().all(|sample| (*sample - 1.0).abs() < 1e-6),
        "the accepted mono channel never reached the host's pair: {output:?}"
    );
}

/// An instrument declares no audio input bus at all. Handing it one anyway
/// states a bus its own declaration denies, and `numInputs` is what a plugin
/// loops over.
#[test]
fn an_instrument_with_no_audio_input_is_handed_no_input_bus() {
    let state = FakeState::with_buses(Vec::new(), vec![FakeBus::main(SpeakerArr::kStereo)]);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert!(
        state.observed_inputs().is_empty(),
        "an instrument was handed an audio input bus it never declared"
    );
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// Every bus the plugin declared has to be passed, or the plugin indexes past
/// the end of the host's own array. The sidechain this host has no signal for is
/// passed empty and flagged silent — a null buffer without the flag is an
/// invitation to read it.
#[test]
fn a_sidechain_bus_is_declared_to_the_plugin_and_flagged_silent() {
    use crate::traits::{
        AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortRole,
        AudioPortUnavailable,
    };

    let mut control_voltage = FakeBus::aux(SpeakerArr::kMono);
    control_voltage.flags = BusFlags_::kIsControlVoltage as uint32;
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo), control_voltage],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let ports = wrapper
        .audio_ports()
        .expect("the activated component answers");
    let summary: Vec<_> = ports
        .iter()
        .take(3)
        .map(|port| {
            let identity = port.availability.as_ref().expect("usable VST3 port");
            assert!(matches!(identity, AudioPortIdentity::Vst3Live(_)));
            (
                port.direction,
                port.role.unwrap(),
                port.channels.unwrap(),
                port.connection,
            )
        })
        .collect();
    use AudioPortConnection::{Disconnected, Programme};
    use AudioPortDirection::{Input, Output};
    use AudioPortRole::{Auxiliary, Main};
    assert_eq!(
        summary,
        [
            (Input, Main, 2, Programme),
            (Input, Auxiliary, 1, Disconnected),
            (Output, Main, 2, Programme),
        ]
    );
    assert_eq!(ports[1].name.as_deref(), Some("Detector"));
    assert_ne!(
        ports[0].availability.as_ref().unwrap(),
        ports[1].availability.as_ref().unwrap(),
    );
    assert_eq!(ports.len(), 4);
    assert_eq!(
        ports[3].availability,
        Err(AudioPortUnavailable::UnsupportedLayout)
    );

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2), unfed(1)]);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(1)]);
}

#[test]
fn a_nonfirst_vst3_programme_binding_delivers_distinct_pcm() {
    use crate::traits::AudioPortConnection::{Disconnected, Programme};

    let state = FakeState::with_buses(
        vec![
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::main(SpeakerArr::kStereo),
        ],
        vec![
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_parameter(GAIN_PARAM, 0.5);
    let left = [0.75, 0.0, -0.5, 0.0];
    let right = [-0.25, 0.5, 0.0, -0.75];
    let mut out_left = [STALE_SAMPLE; 4];
    let mut out_right = [STALE_SAMPLE; 4];
    wrapper.process(
        &[&left, &right],
        &mut [&mut out_left, &mut out_right],
        left.len(),
    );

    assert_eq!(out_left, [0.375, 0.0, -0.25, 0.0], "programme return L");
    assert_eq!(out_right, [-0.125, 0.25, 0.0, -0.375], "programme return R");
    assert_eq!(state.observed_inputs(), vec![unfed(1), fed(2)]);
    assert_eq!(state.observed_outputs(), vec![unfed(1), fed(2)]);
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));

    let ports = wrapper.audio_ports().expect("stable active ports");
    assert_eq!(
        ports.iter().map(|port| port.connection).collect::<Vec<_>>(),
        [Disconnected, Programme, Disconnected, Programme],
    );
    assert!(ports.iter().all(|port| port.availability.is_ok()));
}

#[test]
fn an_unreadable_vst3_programme_descriptor_retains_legacy_pcm() {
    use crate::traits::{AudioPortConnection::LegacyProgramme, AudioPortUnavailable};

    let state = FakeState::with_buses(
        vec![FakeBus::undescribed(SpeakerArr::kStereo)],
        vec![FakeBus::undescribed(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_parameter(GAIN_PARAM, 0.5);
    assert_eq!(render(&mut wrapper, -0.75, 4), [-0.375; 4]);
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);

    let ports = wrapper
        .audio_ports()
        .expect("layout count remains readable");
    assert_eq!(ports.len(), 2);
    for port in ports {
        assert_eq!(
            port.availability,
            Err(AudioPortUnavailable::UnreadableMetadata)
        );
        assert_eq!(port.connection, LegacyProgramme);
    }
}

/// Stating the host's own width on the main pair is the whole reason
/// `setBusArrangements` is called: a surround-capable plugin left on its
/// shipped default runs a bus the engine's slots cannot fill.
#[test]
fn a_surround_capable_plugin_that_accepts_stereo_runs_stereo() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SIX_CHANNELS)],
        vec![FakeBus::main(SIX_CHANNELS)],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let ports = wrapper.audio_ports().expect("negotiated main ports");
    assert_eq!(ports.len(), 2);
    for port in ports {
        assert_eq!(
            port.channels,
            Some(2),
            "the six-channel declaration negotiated stereo"
        );
        assert!(port.availability.is_ok());
    }
    render(&mut wrapper, 1.0, 8);

    assert!(
        state.arrangement_requests.load(Ordering::Acquire) > 0,
        "the host never stated an arrangement, so the plugin kept its own"
    );
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// A plugin that will not leave its surround main bus has nowhere for the host's
/// two channels to go. Refusing it at load is the only honest outcome: handing
/// it two pointers while telling it six channels is a read into memory this host
/// never allocated.
#[test]
fn a_plugin_that_refuses_every_arrangement_the_host_can_feed_is_refused_at_load() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SIX_CHANNELS)],
    );
    state.refuses_arrangements.store(true, Ordering::Release);

    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("six output channels cannot be fed");

    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnfeedableMainBus { name, channels: 6, .. })
                if name == "Fake Plugin"
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused every main audio bus arrangement this host can feed: \
         its main output bus runs 6 channels, and the host carries mono or stereo"
    );
    assert!(
        state.arrangement_requests.load(Ordering::Acquire) > 0,
        "the host refused the plugin without ever offering it a width"
    );
}

/// A plugin that declares a second `kMain` bus wider than the host's stereo
/// scratch must keep only its first `kMain` bus as main: the second bus stays
/// unmapped and flagged silent, even when the plugin refuses arrangement changes,
/// so the audio thread never points a 6-channel bus at the 2-pointer stack array.
#[test]
fn a_second_surround_main_bus_is_unfed_and_flagged_silent() {
    for refuses_arrangements in [true, false] {
        let state = FakeState::with_buses(
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus::main(SIX_CHANNELS),
            ],
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus::main(SIX_CHANNELS),
            ],
        );
        state
            .refuses_arrangements
            .store(refuses_arrangements, Ordering::Release);
        let mut wrapper = load(&state, COMBINED_CID);

        render(&mut wrapper, 1.0, 8);

        assert_eq!(
            wrapper.bus_layout.inputs,
            vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 6,
                    is_main: false,
                    default_active: true,
                    channels_known: true,
                },
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            wrapper.bus_layout.outputs,
            vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 6,
                    is_main: false,
                    default_active: true,
                    channels_known: true,
                },
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.observed_inputs(),
            vec![fed(2), unfed(6)],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.observed_outputs(),
            vec![fed(2), unfed(6)],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.active_buses(BusDirections_::kInput as int32),
            vec![true, false],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.active_buses(BusDirections_::kOutput as int32),
            vec![true, false],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.audio_bus_activations(),
            vec![
                (BusDirections_::kInput as int32, 0, true),
                (BusDirections_::kInput as int32, 1, false),
                (BusDirections_::kOutput as int32, 0, true),
                (BusDirections_::kOutput as int32, 1, false),
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert!(
            !state.active_null_buffer_violation.load(Ordering::Acquire),
            "an active bus with channels > 0 received a null channelBuffers32 pointer \
             (refuses_arrangements={refuses_arrangements})"
        );
    }
}

/// A plugin that declares two stereo `kMain` output buses gets the host's output
/// scratch only on bus zero; bus one is explicitly deactivated so a compliant
/// plugin with `kDefaultActive` outputs never writes through a null pointer or
/// aliases the main output scratch.
#[test]
fn a_second_stereo_main_output_bus_does_not_alias_output_scratch() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert_eq!(
        wrapper.bus_layout.outputs,
        vec![
            BusGeometry {
                channels: 2,
                is_main: true,
                default_active: true,
                channels_known: true,
            },
            BusGeometry {
                channels: 2,
                is_main: false,
                default_active: true,
                channels_known: true,
            },
        ]
    );
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );
    assert_eq!(
        state.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, true),
            (BusDirections_::kOutput as int32, 0, true),
            (BusDirections_::kOutput as int32, 1, false),
        ]
    );
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}
