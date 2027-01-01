use super::super::render::{pan_frame, stereo_pan_gains};
use super::super::*;
use super::support::*;

#[test]
fn a_send_bus_runs_its_own_insert_chain_over_what_reaches_it() {
    let mut graph = graph_with_constant_clip(1, 1.0, 4);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
        .is_none());
    let mut devices = TestDevices {
        scaler_id: 7,
        factor: 0.5,
        generator_id: usize::MAX,
        emits: 0.0,
    };

    // A bus with no insert is a gain and a routing hop: the send arrives at
    // the master untouched, and there is nowhere to put the reverb the send
    // was routed there for.
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut devices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4]);

    assert!(graph.insert_bus_device(50, effect(7), 0));
    assert_eq!(
        graph.bus(50).map(|bus| chain_ids(bus.device_chain())),
        Some(vec![7])
    );
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut devices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![1.5; 4],
        "the track's own output plus a send the bus's insert halved"
    );

    // And the splice is reversible without unloading the effect.
    assert!(graph.remove_bus_device(50, 7));
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut devices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4]);
}

#[test]
fn a_bus_sends_into_another_bus_from_the_tap_it_names_in_the_same_block() {
    for (tap, with_fader_down) in [(SendTap::PreFader, 0.5), (SendTap::PostFader, 0.0)] {
        let mut graph = bus_sending_graph(tap, 0.5);
        assert_eq!(graph.bus_send_tap(50, 51), Some(tap));

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![1.5; 4],
            "{tap:?}: bus A's own output plus its send through bus B, from the first block"
        );

        // With A's fader down only what B received is left in the mix: a
        // pre-fader send taps ahead of the fader and keeps its level, a
        // post-fader one follows the fader to silence.
        pull_bus_fader_down(&mut graph, 50);
        left.fill(0.0);
        right.fill(0.0);
        graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![with_fader_down; 4],
            "{tap:?} with A's fader down"
        );
        assert_eq!(right, vec![with_fader_down; 4]);
    }
}

/// A bus's taps sit where a track's do: the pre-fader send survives the
/// bus's mute, and the solo gate closes ahead of it. See
/// `the_solo_gate_closes_ahead_of_the_send_taps_and_the_mute_deliberately_does_not`.
#[test]
fn a_bus_send_meets_the_mute_and_the_solo_gate_where_a_tracks_does() {
    let mut graph = bus_sending_graph(SendTap::PreFader, 0.5);
    let mut left = vec![0.0; GATE_PROBE_BLOCK];
    let mut right = vec![0.0; GATE_PROBE_BLOCK];

    graph.set_bus_mute(50, true);
    render_blocks(&mut graph, 0, GATE_PROBE_BLOCK, 2, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; GATE_PROBE_BLOCK],
        "the muted bus still feeds its pre-fader send"
    );

    graph.set_bus_mute(50, false);
    graph.set_bus_solo_gate(50, true);
    render_blocks(
        &mut graph,
        2 * GATE_PROBE_BLOCK as u64,
        GATE_PROBE_BLOCK,
        2,
        &mut left,
        &mut right,
    );
    assert_eq!(
        left,
        vec![0.0; GATE_PROBE_BLOCK],
        "a solo-gated bus feeds nothing, its sends included"
    );
}

/// A post-fader send taps after the mute, so a muted bus feeds nothing
/// through it — the other half of the pre-fader row above.
#[test]
fn a_muted_bus_feeds_nothing_through_its_post_fader_send() {
    let mut graph = bus_sending_graph(SendTap::PostFader, 0.5);
    let mut left = vec![0.0; GATE_PROBE_BLOCK];
    let mut right = vec![0.0; GATE_PROBE_BLOCK];

    graph.set_bus_mute(50, true);
    render_blocks(&mut graph, 0, GATE_PROBE_BLOCK, 2, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.0; GATE_PROBE_BLOCK],
        "the muted bus and its post-fader send are both silent"
    );
    assert_eq!(right, vec![0.0; GATE_PROBE_BLOCK]);
}

/// A post-fader send taps after the panner, on a bus exactly as on a
/// track: what it carries is the panned pair, not the centred one.
#[test]
fn a_post_fader_send_carries_its_strips_pan_from_a_bus_as_from_a_track() {
    const PAN: f32 = 0.5;
    const LEVEL: f32 = 0.5;
    let pan_to = |target: AutomationTarget| {
        (
            target,
            AutomationWrite::Append(ramp(0, 0, PAN, RampShape::Step)),
        )
    };
    // The strip's own panned output plus a copy of it at the send level:
    // a send tapped ahead of the panner would add an unpanned copy instead.
    let (panned_left, panned_right) = pan_frame(stereo_pan_gains(PAN), 1.0, 1.0);
    let expected_left = panned_left * (1.0 + LEVEL);
    let expected_right = panned_right * (1.0 + LEVEL);

    let mut from_bus = bus_sending_graph(SendTap::PostFader, LEVEL);
    let (target, write) = pan_to(AutomationTarget::BusPan(50));
    from_bus.automate(target, write);

    let mut from_track = graph_with_constant_clip(1, 1.0, 4);
    assert!(from_track.add_bus(TimelineBus::new(51)).is_none());
    assert!(from_track
        .add_send(1, 51, SendTap::PostFader, LEVEL, uncompensated())
        .is_none());
    let (target, write) = pan_to(AutomationTarget::TrackPan(1));
    from_track.automate(target, write);

    for (graph, source) in [(&mut from_bus, "bus"), (&mut from_track, "track")] {
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        for frame in 0..4 {
            assert!(
                (left[frame] - expected_left).abs() < 1e-6
                    && (right[frame] - expected_right).abs() < 1e-6,
                "{source}: expected ({expected_left}, {expected_right}), got ({}, {})",
                left[frame],
                right[frame]
            );
        }
    }
}

/// A bus send's level is a mixer parameter like any other, so a locate
/// keeps the change the playhead passed and drops the window beyond it,
/// and a stop holds it where it stands. See
/// `a_locate_drops_the_window_beyond_it_and_keeps_what_the_playhead_passed`.
#[test]
fn a_bus_send_level_takes_the_locate_and_the_stop_laws() {
    let mut diagnostics = TimelineRtDiagnostics::new();
    let target = AutomationTarget::BusSendLevel {
        source_bus_id: 50,
        bus_id: 51,
    };
    let send_level = |graph: &mut TimelineGraph| -> RampedParam {
        graph
            .bus_mut(50)
            .expect("bus A")
            .sends
            .iter()
            .find(|send| send.bus_id == 51)
            .expect("the send into bus B")
            .level
    };

    let mut located = bus_sending_graph(SendTap::PreFader, 1.0);
    located.automate(
        target,
        AutomationWrite::Append(ramp(4, 0, 0.5, RampShape::Step)),
    );
    located.automate(
        target,
        AutomationWrite::Append(ramp(12, 0, 0.25, RampShape::Step)),
    );
    located.seek(8);
    let mut level = send_level(&mut located);
    assert_eq!(level.value_at(8, &mut diagnostics), 0.5);
    assert_eq!(level.value_at(100, &mut diagnostics), 0.5);

    // The stop law `a_graph_transport_stop_drops_the_automation_window_the_stop_made_stale`
    // pins for a fader: a change stamped past the stop must not fire later.
    let mut stopped = bus_sending_graph(SendTap::PreFader, 1.0);
    stopped.automate(
        target,
        AutomationWrite::Append(ramp(8, 0, 0.25, RampShape::Step)),
    );
    stopped.hold_automation(4);
    let mut level = send_level(&mut stopped);
    assert_eq!(level.value_at(4, &mut diagnostics), 1.0);
    assert_eq!(
        level.value_at(100, &mut diagnostics),
        1.0,
        "a stop drops the send change stamped past it"
    );
}

#[test]
fn a_bus_send_follows_its_level_automation() {
    let mut graph = bus_sending_graph(SendTap::PreFader, 1.0);
    // A's own output out of the way, so every sample is B's: the send.
    pull_bus_fader_down(&mut graph, 50);
    let target = AutomationTarget::BusSendLevel {
        source_bus_id: 50,
        bus_id: 51,
    };
    graph.automate(
        target,
        AutomationWrite::Append(ramp(0, 0, 0.25, RampShape::Step)),
    );
    graph.automate(
        target,
        AutomationWrite::Append(ramp(4, 4, 0.75, RampShape::Linear)),
    );

    let mut left = vec![0.0; 8];
    let mut right = vec![0.0; 8];
    graph.render(0, 8, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.25, 0.25, 0.25, 0.25, 0.25, 0.375, 0.5, 0.625],
        "bus B carries the send at the level its lane writes, frame by frame"
    );
    left.fill(0.0);
    right.fill(0.0);
    graph.render(8, 8, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![0.75; 8], "and holds where the ramp landed");
    assert_eq!(graph.diagnostics().unknown_targets, 0);
}

#[test]
fn a_bus_send_that_would_close_a_cycle_is_refused_and_counted() {
    let mut graph = bus_sending_graph(SendTap::PostFader, 0.5);

    // B back into A by a send, B back into A by its output, and A into
    // itself: each closes a loop over the A → B send.
    assert!(graph
        .add_bus_send(51, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_some());
    assert_eq!(graph.bus_send_tap(51, 50), None);
    graph.set_bus_output(51, RouteTarget::Bus(50));
    assert_eq!(graph.bus(51).expect("bus B").output(), RouteTarget::Master);
    assert!(graph
        .add_bus_send(50, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_some());
    assert_eq!(graph.diagnostics().routing_cycles_refused, 3);

    // The refusals left the acyclic mix exactly as it was.
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.5; 4]);

    // And the other way round: B already feeding A by its output refuses
    // a send from A into B.
    let mut routed = graph_with_constant_clip(1, 1.0, 4);
    assert!(routed.add_bus(TimelineBus::new(50)).is_none());
    assert!(routed.add_bus(TimelineBus::new(51)).is_none());
    routed.set_bus_output(51, RouteTarget::Bus(50));
    assert!(routed
        .add_bus_send(50, 51, SendTap::PreFader, 0.5, uncompensated())
        .is_some());
    assert_eq!(routed.diagnostics().routing_cycles_refused, 1);
}

/// Both taps of a bus send, with a ramp moving its level, render on the
/// callback without touching the heap: the sends are held apart from the
/// bus slice for the pass and put back, which must neither allocate nor
/// free.
#[cfg(debug_assertions)]
#[test]
fn a_bus_send_renders_without_allocating() {
    use assert_no_alloc::assert_no_alloc;

    let mut graph = bus_sending_graph(SendTap::PreFader, 0.5);
    assert!(graph.add_bus(TimelineBus::new(52)).is_none());
    assert!(graph
        .add_bus_send(50, 52, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    graph.automate(
        AutomationTarget::BusSendLevel {
            source_bus_id: 50,
            bus_id: 51,
        },
        AutomationWrite::Append(ramp(512, 256, 1.0, RampShape::Linear)),
    );
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

    assert_no_alloc(|| {
        graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    });
    assert_eq!(
        graph.bus_send_tap(50, 52),
        Some(SendTap::PostFader),
        "the sends are back on their bus after the pass"
    );
}

/// A generator's own material leaves its strip through the strip's fader,
/// its sends and its mute — the whole reason a sampler belongs on a track
/// chain rather than on the master insert chain.
///
/// The track carries no clip, so every sample asserted here is the
/// generator's. Homed on the master chain instead, the same material would
/// arrive past all three: the fader would not scale it, the send would not
/// carry it, and the mute would not silence it.
#[test]
fn a_hosted_generator_is_summed_through_its_strips_fader_and_mute() {
    const FRAMES: usize = 4;

    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph.insert_track_device(1, generator(11), 0));
    // No scaler on this chain: `usize::MAX` is an id no entry carries, so
    // `run_device` is a no-op and the only material is the generator's.
    let mut devices = TestDevices {
        scaler_id: usize::MAX,
        factor: 1.0,
        generator_id: 11,
        emits: 0.5,
    };

    let mut left = vec![0.0; FRAMES];
    let mut right = vec![0.0; FRAMES];
    graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; FRAMES],
        "at unity the generator's own material reaches the mix whole"
    );

    // The fader scales it, because the chain runs ahead of the gain.
    graph.automate(
        AutomationTarget::TrackGain(1),
        AutomationWrite::Append(ramp(0, 0, 0.25, RampShape::Step)),
    );
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.125; FRAMES],
        "the strip's fader has to scale the generator like anything else on the chain"
    );
    assert_eq!(right, vec![0.125; FRAMES]);

    // A post-fader send carries that same faded material to a bus.
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
        .is_none());
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.25; FRAMES],
        "the track's faded generator output plus the same material through its send"
    );

    // And the mute silences it. The gate glides rather than stepping, so
    // the assertion is taken once it has settled.
    graph.set_track_mute(1, true);
    let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
    let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
    let mut start = FRAMES as u64;
    for _ in 0..2 {
        settled_left.fill(0.0);
        settled_right.fill(0.0);
        graph.render(
            start,
            GATE_PROBE_BLOCK,
            true,
            &mut devices,
            &mut settled_left,
            &mut settled_right,
        );
        start += GATE_PROBE_BLOCK as u64;
    }
    assert_eq!(
        settled_left,
        vec![0.0; GATE_PROBE_BLOCK],
        "a muted strip contributes exact silence, its generator included"
    );
    assert_eq!(settled_right, vec![0.0; GATE_PROBE_BLOCK]);
}

#[test]
fn a_generator_joins_the_chain_and_what_follows_it_processes_the_sum() {
    let mut graph = graph_with_constant_clip(1, 1.0, 4);
    assert!(graph.insert_track_device(1, generator(11), 0));
    assert!(graph.insert_track_device(1, effect(7), 1));
    let mut devices = TestDevices {
        scaler_id: 7,
        factor: 0.5,
        generator_id: 11,
        emits: 0.5,
    };

    // The generator accumulates into the chain rather than displacing it,
    // and the effect behind it sees the sum: (1.0 + 0.5) * 0.5. Run in
    // place, as a strictly serial chain must, the generator would have
    // erased the clip and left 0.5 * 0.5.
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut devices, &mut left, &mut right);
    assert_eq!(left, vec![0.75; 4]);
    assert_eq!(right, vec![0.75; 4]);
}

#[test]
fn a_direct_output_muted_feeder_delivers_wet_send_and_zero_dry_signal() {
    let mut graph = TimelineGraph::new();
    let track = TimelineTrack::new_with_initial_gates(
        1,
        InitialStripGates {
            direct_output_muted: true,
            ..Default::default()
        },
    );
    assert!(track.is_direct_output_muted());
    assert!(graph.add_track(track).is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert_eq!(graph.send_is_solo_gated(1, 50), Some(false));

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; 4],
        "only the wet return signal reaches master; dry direct signal is exact zero"
    );
    assert_eq!(right, vec![0.5; 4]);
}

#[test]
fn a_solo_gated_sibling_send_stays_silent_while_allowed_send_plays() {
    let mut graph = TimelineGraph::new();
    assert!(graph
        .add_track(TimelineTrack::new_with_initial_gates(
            1,
            InitialStripGates {
                direct_output_muted: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_send(1, 51, SendTap::PostFader, 0.25, uncompensated())
        .is_none());
    graph.set_send_solo_gate(1, 51, true, true);
    assert_eq!(graph.send_is_solo_gated(1, 50), Some(false));
    assert_eq!(graph.send_is_solo_gated(1, 51), Some(true));

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; 4],
        "only the open send contributes; the settled solo-gated sibling send is exact zero"
    );
    assert_eq!(right, vec![0.5; 4]);
}

#[test]
fn a_muted_direct_output_muted_feeder_keeps_pre_fader_send_alive_and_silences_post_fader() {
    let mut graph = TimelineGraph::new();
    assert!(graph
        .add_track(TimelineTrack::new_with_initial_gates(
            1,
            InitialStripGates {
                muted: true,
                direct_output_muted: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PreFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_send(1, 51, SendTap::PostFader, 0.25, uncompensated())
        .is_none());

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; 4],
        "mute still silences the post-fader send while the pre-fader send feeds the soloed return"
    );
    assert_eq!(right, vec![0.5; 4]);
}

#[test]
fn chained_returns_audition_soloed_downstream_bus_without_dry_or_sibling_leak() {
    let mut graph = TimelineGraph::new();
    assert!(graph
        .add_track(TimelineTrack::new_with_initial_gates(
            1,
            InitialStripGates {
                direct_output_muted: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    // Bus A (50) has direct output muted; Bus B (51) is the soloed return;
    // Bus C (52) is an unmuted open sibling return to catch any send leak.
    assert!(graph
        .add_bus(TimelineBus::new_with_initial_gates(
            50,
            InitialStripGates {
                direct_output_muted: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph.add_bus(TimelineBus::new(52)).is_none());
    assert!(graph.bus(50).expect("bus A").is_direct_output_muted());

    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_send(1, 52, SendTap::PostFader, 0.25, uncompensated())
        .is_none());
    graph.set_send_solo_gate(1, 52, true, true);

    assert!(graph
        .add_bus_send(50, 51, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_bus_send(50, 52, SendTap::PostFader, 0.125, uncompensated())
        .is_none());
    graph.set_bus_send_solo_gate(50, 52, true, true);
    assert_eq!(graph.bus_send_is_solo_gated(50, 51), Some(false));
    assert_eq!(graph.bus_send_is_solo_gated(50, 52), Some(true));

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.25; 4],
        "signal flows Track -> Bus A -> Bus B -> master (1.0 * 0.5 * 0.5) with zero dry or sibling leak"
    );
    assert_eq!(right, vec![0.25; 4]);
}

#[test]
fn mid_playback_direct_output_mute_and_send_solo_gate_glide_and_settle() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());

    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.5; 512]);

    graph.set_track_direct_output_muted(1, true);
    graph.set_send_solo_gate(1, 50, true, false);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left[0], 1.5,
        "closing direct output and send gates must not step"
    );
    for (index, sample) in left.iter().take(16).enumerate() {
        let expected = 1.5 * gate_closed_after(index);
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index}: expected {expected}, got {sample}"
        );
    }
    assert!(left.windows(2).all(|pair| pair[0] > pair[1]));

    render_blocks(&mut graph, 1_024, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "closed gates settle to exact silence");
    assert_eq!(right, vec![0.0; 512]);

    graph.set_track_direct_output_muted(1, false);
    graph.set_send_solo_gate(1, 50, false, false);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(9_216, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left[0], 0.0,
        "reopening direct output and send gates must not step"
    );
    for (index, sample) in left.iter().take(16).enumerate() {
        let expected = 1.5 * (1.0 - gate_closed_after(index));
        assert!(
            (sample - expected).abs() < 1e-4,
            "reopen frame {index}: expected {expected}, got {sample}"
        );
    }

    render_blocks(&mut graph, 9_728, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![1.5; 512], "reopened gates settle to exact unity");
    assert_eq!(right, vec![1.5; 512]);
}

#[test]
fn transitioning_from_full_solo_gate_to_send_audition_produces_zero_dry_or_sibling_burst() {
    let mut graph = TimelineGraph::new();
    assert!(graph
        .add_track(TimelineTrack::new_with_initial_gates(
            1,
            InitialStripGates {
                solo_gated: true,
                solo_gate_authoritative: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; GATE_PROBE_FRAMES as usize].into(),
                [].into(),
                placement(0, 0, GATE_PROBE_FRAMES),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_send(1, 51, SendTap::PostFader, 0.25, uncompensated())
        .is_none());

    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "track starts settled solo-gated");

    // Transition in one block from full solo-gate to send-audition:
    // solo gate opens, direct output mutes, and sibling send closes (unsettled).
    graph.set_track_solo_gate(1, false);
    graph.set_track_direct_output_muted(1, true);
    graph.set_send_solo_gate(1, 51, true, false);

    left.fill(0.0);
    right.fill(0.0);
    graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 0.0);
    for (index, sample) in left.iter().enumerate() {
        let expected = 0.5 * (1.0 - gate_closed_after(index));
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index}: expected pure allowed-send fade-in {expected}, got {sample}"
        );
    }

    render_blocks(&mut graph, 1_024, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.5; 512]);
    assert_eq!(right, vec![0.5; 512]);
}

#[test]
fn transitioning_from_send_audition_to_full_solo_gate_produces_zero_dry_or_sibling_burst() {
    let mut graph = TimelineGraph::new();
    assert!(graph
        .add_track(TimelineTrack::new_with_initial_gates(
            1,
            InitialStripGates {
                direct_output_muted: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; GATE_PROBE_FRAMES as usize].into(),
                [].into(),
                placement(0, 0, GATE_PROBE_FRAMES),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_send(1, 51, SendTap::PostFader, 0.25, uncompensated())
        .is_none());
    graph.set_send_solo_gate(1, 51, true, true);

    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(
        left,
        vec![0.5; 512],
        "track starts settled in send-audition"
    );

    // Transition in one block from send-audition to full solo-gate:
    // solo gate closes while direct output and sibling send un-mute/un-gate.
    // Closed gates must stay held at 0.0 until solo_gate finishes settling.
    graph.set_track_solo_gate(1, true);
    graph.set_track_direct_output_muted(1, false);
    graph.set_send_solo_gate(1, 51, false, false);

    for block in 0..2 {
        left.fill(0.0);
        right.fill(0.0);
        let block_start = 512 + block as u64 * 512;
        graph.render(
            block_start,
            512,
            true,
            &mut NoDevices,
            &mut left,
            &mut right,
        );
        for (index, sample) in left.iter().enumerate() {
            let expected = 0.5 * gate_closed_after(block * 512 + index);
            assert!(
                (sample - expected).abs() < 1e-4,
                "block {block} frame {index}: expected pure allowed-send fade-out {expected}, got {sample}"
            );
        }
    }

    render_blocks(&mut graph, 1_536, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512]);
    assert_eq!(right, vec![0.0; 512]);
}

#[test]
fn bus_feeder_transitioning_from_full_solo_gate_to_send_audition_produces_zero_dry_or_sibling_burst(
) {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph
        .add_bus(TimelineBus::new_with_initial_gates(
            50,
            InitialStripGates {
                solo_gated: true,
                solo_gate_authoritative: true,
                ..Default::default()
            },
        ))
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph.add_bus(TimelineBus::new(52)).is_none());
    graph.set_track_output(1, RouteTarget::Bus(50));
    assert!(graph
        .add_bus_send(50, 51, SendTap::PostFader, 0.5, uncompensated())
        .is_none());
    assert!(graph
        .add_bus_send(50, 52, SendTap::PostFader, 0.25, uncompensated())
        .is_none());

    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "bus starts settled solo-gated");

    graph.set_bus_solo_gate(50, false);
    graph.set_bus_direct_output_muted(50, true);
    graph.set_bus_send_solo_gate(50, 52, true, false);

    left.fill(0.0);
    right.fill(0.0);
    graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 0.0);
    for (index, sample) in left.iter().enumerate() {
        let expected = 0.5 * (1.0 - gate_closed_after(index));
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index}: expected pure allowed bus-send fade-in {expected}, got {sample}"
        );
    }

    render_blocks(&mut graph, 1_024, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.5; 512]);
    assert_eq!(right, vec![0.5; 512]);
}
