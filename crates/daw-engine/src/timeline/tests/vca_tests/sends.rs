use super::*;

#[test]
fn vca_no_audio_path() {
    // A VCA-only graph owns no audio path and publishes no strip meter.
    let mut vca_only = TimelineGraph::new();
    vca_only.add_vca(TimelineVca::new(100));
    assert_eq!(vca_only.vca_count(), 1);
    assert!(vca_only.is_empty());
    let mut peaks = [StripPeak {
        track_id: 0,
        peak: 0.0,
    }; MAX_TIMELINE_TRACKS];
    assert_eq!(vca_only.publish_strip_peaks(64, 64, &mut peaks), 0);

    // Baseline graph without any VCA.
    let sample_vals: Vec<f32> = (0..64).map(|i| (i as f32 + 1.0) * 0.013_7).collect();
    let build_base = || {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.add_bus(TimelineBus::new(10)).is_none());
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    1,
                    sample_vals.clone().into(),
                    sample_vals.iter().map(|s| -*s).collect::<Vec<_>>().into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 64,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            )
            .is_none());
        assert!(graph
            .add_send(1, 10, SendTap::PostFader, 0.5, zero_delay())
            .is_none());
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.75,
                shape: RampShape::Step,
            }),
        );
        graph.automate(
            AutomationTarget::TrackPan(1),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.35,
                shape: RampShape::Step,
            }),
        );
        assert!(graph.insert_track_device(
            1,
            ChainEntry {
                effect_id: 7,
                kind: DeviceKind::Effect,
            },
            0,
        ));
        graph.compensate(0, &mut FixedLatencyDevices { latency: 12 });
        graph
    };

    let mut baseline = build_base();
    let (base_l, base_r) = render_block(&mut baseline, 0, 64);
    let base_depth = baseline.master_summing_depth();
    let base_track_delay = baseline.track(1).unwrap().output_delay_frames();
    let base_bus_delay = baseline.bus(10).unwrap().output_delay_frames();

    // Graph with an unassigned unity VCA: bit-identical and identical PDC.
    let mut with_unassigned = build_base();
    with_unassigned.add_vca(TimelineVca::new(100));
    with_unassigned.compensate(0, &mut FixedLatencyDevices { latency: 12 });
    let (unassigned_l, unassigned_r) = render_block(&mut with_unassigned, 0, 64);
    assert_eq!(with_unassigned.master_summing_depth(), base_depth);
    assert_eq!(
        with_unassigned.track(1).unwrap().output_delay_frames(),
        base_track_delay
    );
    assert_eq!(
        with_unassigned.bus(10).unwrap().output_delay_frames(),
        base_bus_delay
    );
    for i in 0..64 {
        assert_eq!(unassigned_l[i].to_bits(), base_l[i].to_bits());
        assert_eq!(unassigned_r[i].to_bits(), base_r[i].to_bits());
    }

    // Graph with unity VCA assigned to both track and bus: still bit-identical
    // and only track 1 appears in strip peaks (VCAs have no meter feed).
    let mut with_assigned = build_base();
    with_assigned.add_vca(TimelineVca::new(100));
    with_assigned.set_track_vca(1, Some(100));
    with_assigned.set_bus_vca(10, Some(100));
    with_assigned.compensate(0, &mut FixedLatencyDevices { latency: 12 });
    let (assigned_l, assigned_r) = render_block(&mut with_assigned, 0, 64);
    assert_eq!(with_assigned.master_summing_depth(), base_depth);
    assert_eq!(with_assigned.publish_strip_peaks(64, 64, &mut peaks), 1);
    assert_eq!(peaks[0].track_id, 1);
    for i in 0..64 {
        assert_eq!(assigned_l[i].to_bits(), base_l[i].to_bits());
        assert_eq!(assigned_r[i].to_bits(), base_r[i].to_bits());
    }
}

#[test]
fn vca_post_fader_send_scaling() {
    // Build an isolated probe graph where Track 1 (base fader 0.5, clip 1.0)
    // feeds direct output (via Bus 30), a pre-fader send (Bus 10), and a
    // post-fader send (Bus 20). Muting two of the three buses at a time
    // measures each path independently with zero algebraic aliasing.
    let build_track_probe = |vca_gain: f32, active_bus: usize| {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
        assert!(graph.add_bus(TimelineBus::new(20)).is_none()); // post-fader
        assert!(graph.add_bus(TimelineBus::new(30)).is_none()); // direct output
        assert!(graph.add_clip(1, constant_clip(1, 1.0, 256)).is_none());
        graph.set_track_output(1, RouteTarget::Bus(30));
        assert!(graph
            .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(graph
            .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
            .is_none());
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        );
        graph.add_vca(TimelineVca::with_state(100, vca_gain, false, false));
        graph.set_track_vca(1, Some(100));
        for bus_id in [10, 20, 30] {
            if bus_id != active_bus {
                graph.set_bus_mute(bus_id, true);
                graph.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
            }
        }
        graph
    };

    // At VCA = 0.5: pre-fader = 1.0 (untouched), post-fader = 0.25, direct = 0.25.
    for (bus_id, expected) in [(10, 1.0), (20, 0.25), (30, 0.25)] {
        let mut g = build_track_probe(0.5, bus_id);
        let (left, _) = render_block(&mut g, 0, 16);
        assert!(
            (left[0] - expected).abs() < 1e-6,
            "bus {bus_id} at VCA 0.5: expected {expected}, got {}",
            left[0]
        );
        // Member track's own base fader must remain untouched at 0.5.
        assert_eq!(g.track(1).unwrap().gain().value(), 0.5);

        // Dynamic VCA gain update to 0.0: pre-fader stays 1.0, post-fader & direct -> 0.0.
        g.set_vca_gain(100, 0.0);
        let expected_zero = if bus_id == 10 { 1.0 } else { 0.0 };
        let (left_zero, _) = render_block(&mut g, 16, 16);
        assert!(
            (left_zero[0] - expected_zero).abs() < 1e-6,
            "bus {bus_id} at VCA 0.0: expected {expected_zero}, got {}",
            left_zero[0]
        );
        assert_eq!(g.track(1).unwrap().gain().value(), 0.5);
    }

    // Sample-accurate VCA gain ramp across two member tracks isolated by L/R:
    // Track 1 feeds Left only (1.0, 0.0), Track 2 feeds Right only (0.0, 0.5).
    let mut ramp_graph = TimelineGraph::new();
    assert!(ramp_graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(ramp_graph.add_track(TimelineTrack::new(2)).is_none());
    assert!(ramp_graph
        .add_clip(
            1,
            TimelineClip::new(
                1,
                vec![1.0; 64].into(),
                vec![0.0; 64].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        )
        .is_none());
    assert!(ramp_graph
        .add_clip(
            2,
            TimelineClip::new(
                2,
                vec![0.0; 64].into(),
                vec![0.5; 64].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        )
        .is_none());
    ramp_graph.add_vca(TimelineVca::with_state(100, 0.0, false, false));
    ramp_graph.set_track_vca(1, Some(100));
    ramp_graph.set_track_vca(2, Some(100));
    ramp_graph.automate(
        AutomationTarget::VcaGain(100),
        AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 8,
            value: 1.0,
            shape: RampShape::Linear,
        }),
    );
    let (left, right) = render_block(&mut ramp_graph, 0, 16);
    for frame in 0..=8 {
        let expected_l = frame as f32 / 8.0;
        let expected_r = 0.5 * (frame as f32 / 8.0);
        assert!(
            (left[frame] - expected_l).abs() < 1e-5,
            "L frame {frame}: expected {expected_l}, got {}",
            left[frame]
        );
        assert!(
            (right[frame] - expected_r).abs() < 1e-5,
            "R frame {frame}: expected {expected_r}, got {}",
            right[frame]
        );
    }
    assert!((left[12] - 1.0).abs() < 1e-5);
    assert!((right[12] - 0.5).abs() < 1e-5);

    // Hold / seek cancels pending VCA automation cleanly.
    ramp_graph.automate(
        AutomationTarget::VcaGain(100),
        AutomationWrite::Append(AutomationEvent {
            at_frame: 32,
            duration_frames: 0,
            value: 0.25,
            shape: RampShape::Step,
        }),
    );
    ramp_graph.hold_automation(20);
    let (left, right) = render_block(&mut ramp_graph, 32, 8);
    assert!((left[0] - 1.0).abs() < 1e-5);
    assert!((right[0] - 0.5).abs() < 1e-5);

    // Bus VCA assignment: isolate Bus 10 direct (via Bus 40), Bus 20 pre-fader,
    // and Bus 30 post-fader independently.
    for (active_bus, expected) in [(20, 1.0), (30, 0.25), (40, 0.25)] {
        let mut bus_graph = TimelineGraph::new();
        assert!(bus_graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(bus_graph.add_bus(TimelineBus::new(10)).is_none());
        assert!(bus_graph.add_bus(TimelineBus::new(20)).is_none()); // pre-fader from bus 10
        assert!(bus_graph.add_bus(TimelineBus::new(30)).is_none()); // post-fader from bus 10
        assert!(bus_graph.add_bus(TimelineBus::new(40)).is_none()); // direct output of bus 10
        assert!(bus_graph.add_clip(1, constant_clip(1, 1.0, 64)).is_none());
        bus_graph.set_track_output(1, RouteTarget::Bus(10));
        bus_graph.set_bus_output(10, RouteTarget::Bus(40));
        assert!(bus_graph
            .add_bus_send(10, 20, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(bus_graph
            .add_bus_send(10, 30, SendTap::PostFader, 1.0, zero_delay())
            .is_none());
        bus_graph.add_vca(TimelineVca::with_state(200, 0.25, false, false));
        bus_graph.set_bus_vca(10, Some(200));
        for bus_id in [20, 30, 40] {
            if bus_id != active_bus {
                bus_graph.set_bus_mute(bus_id, true);
                bus_graph.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
            }
        }
        let (left, _) = render_block(&mut bus_graph, 0, 16);
        assert!(
            (left[0] - expected).abs() < 1e-6,
            "bus VCA probe {active_bus}: expected {expected}, got {}",
            left[0]
        );
    }
}
