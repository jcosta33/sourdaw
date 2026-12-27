use super::*;

#[test]
fn vca_mute_cascade_without_mutating_member_flag_and_unassign_restores_immediately() {
    // Isolate direct, pre-fader, and post-fader during VCA mute.
    for (active_bus, expected_muted) in [(10, 1.0), (20, 0.0), (30, 0.0)] {
        let mut probe = TimelineGraph::new();
        assert!(probe.add_track(TimelineTrack::new(1)).is_none());
        assert!(probe.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
        assert!(probe.add_bus(TimelineBus::new(20)).is_none()); // post-fader
        assert!(probe.add_bus(TimelineBus::new(30)).is_none()); // direct
        assert!(probe.add_clip(1, constant_clip(1, 1.0, 8192)).is_none());
        probe.set_track_output(1, RouteTarget::Bus(30));
        assert!(probe
            .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(probe
            .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
            .is_none());
        probe.add_vca(TimelineVca::with_state(100, 1.0, true, false));
        probe.set_track_vca(1, Some(100));
        for bus_id in [10, 20, 30] {
            if bus_id != active_bus {
                probe.set_bus_mute(bus_id, true);
                probe.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
            }
        }
        let mut f = 0u64;
        let (left, _) = render_until_gates_settle(&mut probe, &mut f, 128);
        assert!(
            (left[127] - expected_muted).abs() < 1e-6,
            "muted VCA probe bus {active_bus}: expected {expected_muted}, got {}",
            left[127]
        );
    }

    // Track 1 (Left-only 1.0, unmuted) and Track 2 (Right-only 0.5, individually muted)
    // share VCA 100 so Track 1 and Track 2 are isolated on separate channels.
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph.add_track(TimelineTrack::new(2)).is_none());
    assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
    assert!(graph.add_bus(TimelineBus::new(20)).is_none()); // post-fader
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                1,
                vec![1.0; 32_768].into(),
                vec![0.0; 32_768].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 32_768,
                },
                ClipPlayback::at_gain(1.0),
            ),
        )
        .is_none());
    assert!(graph
        .add_clip(
            2,
            TimelineClip::new(
                2,
                vec![0.0; 32_768].into(),
                vec![0.5; 32_768].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 32_768,
                },
                ClipPlayback::at_gain(1.0),
            ),
        )
        .is_none());
    assert!(graph
        .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
        .is_none());
    assert!(graph
        .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
        .is_none());

    graph.add_vca(TimelineVca::new(100));
    graph.set_track_vca(1, Some(100));
    graph.set_track_vca(2, Some(100));
    graph.set_track_mute(2, true);

    let mut frame = 0u64;
    graph.set_vca_mute(100, true);
    assert!(!graph.track(1).unwrap().is_muted());
    assert_eq!(graph.track_effective_muted(1), Some(true));
    assert!(graph.track(2).unwrap().is_muted());
    assert_eq!(graph.track_effective_muted(2), Some(true));

    let (left, right) = render_until_gates_settle(&mut graph, &mut frame, 128);
    assert!((left[127] - 1.0).abs() < 1e-6, "got {}", left[127]);
    assert!((right[127] - 0.0).abs() < 1e-6, "got {}", right[127]);

    // Un-assigning track 1 while VCA is still muted restores effective mute
    // immediately: sample 0 holds pre-unassign level (no click step), sample 1
    // already rises above it, and after settling full level (3.0) is restored.
    graph.set_track_vca(1, None);
    assert!(!graph.track(1).unwrap().is_muted());
    assert_eq!(graph.track_effective_muted(1), Some(false));
    let (immediate_l, _) = render_block(&mut graph, frame, 128);
    frame += 128;
    assert!(
        (immediate_l[0] - 1.0).abs() < 1e-6,
        "sample 0 must hold pre-unassign level with no step discontinuity, got {}",
        immediate_l[0]
    );
    assert!(
        immediate_l[1] > immediate_l[0],
        "sample 1 must begin opening immediately, got {} vs {}",
        immediate_l[1],
        immediate_l[0]
    );
    let (settled_l, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    assert!(
        (settled_l[127] - 3.0).abs() < 1e-6,
        "got {}",
        settled_l[127]
    );

    // Individual mute on track 2 is preserved in both flag AND rendered audio
    // when VCA mute turns off.
    graph.set_vca_mute(100, false);
    assert!(graph.track(2).unwrap().is_muted());
    assert_eq!(graph.track_effective_muted(2), Some(true));
    let (_, right_after_unmute) = render_until_gates_settle(&mut graph, &mut frame, 128);
    assert!(
        (right_after_unmute[127] - 0.0).abs() < 1e-6,
        "individually muted track 2 must stay silent in audio after VCA unmute, got {}",
        right_after_unmute[127]
    );

    // Removing a muted VCA clears assignment and restores unmuted members.
    graph.set_track_vca(1, Some(100));
    graph.set_vca_mute(100, true);
    let _ = render_until_gates_settle(&mut graph, &mut frame, 128);
    graph.remove_vca(100);
    assert_eq!(graph.track(1).unwrap().vca_id(), None);
    assert_eq!(graph.track_effective_muted(1), Some(false));
    let (after_remove, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    assert!(
        (after_remove[127] - 3.0).abs() < 1e-6,
        "got {}",
        after_remove[127]
    );

    // TimelineBus VCA mute cascade + unassign restore.
    let mut bus_graph = TimelineGraph::new();
    assert!(bus_graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(bus_graph.add_bus(TimelineBus::new(10)).is_none());
    assert!(bus_graph
        .add_clip(1, constant_clip(1, 0.75, 16_384))
        .is_none());
    bus_graph.set_track_output(1, RouteTarget::Bus(10));
    bus_graph.add_vca(TimelineVca::with_state(200, 1.0, true, false));
    bus_graph.set_bus_vca(10, Some(200));
    assert!(!bus_graph.bus(10).unwrap().is_muted());
    assert_eq!(bus_graph.bus_effective_muted(10), Some(true));
    let mut bf = 0u64;
    let (bus_muted, _) = render_until_gates_settle(&mut bus_graph, &mut bf, 128);
    assert!((bus_muted[127] - 0.0).abs() < 1e-6);

    bus_graph.set_bus_vca(10, None);
    assert_eq!(bus_graph.bus_effective_muted(10), Some(false));
    let (bus_restored, _) = render_until_gates_settle(&mut bus_graph, &mut bf, 128);
    assert!((bus_restored[127] - 0.75).abs() < 1e-6);
}

#[test]
fn vca_solo_cascade_without_mutating_member_flag_and_respects_solo_safe() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none()); // VCA member
    assert!(graph.add_track(TimelineTrack::new(2)).is_none()); // non-member
    assert!(graph.add_track(TimelineTrack::new(3)).is_none()); // solo-safe non-member
    assert!(graph.add_track(TimelineTrack::new(4)).is_none()); // individually soloed member
    assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // solo-safe return bus
    assert!(graph.add_bus(TimelineBus::new(11)).is_none()); // non-solo-safe bus
                                                            // Distinct powers of two so every combination has a unique sum:
                                                            // T1 = 1.0, T1->B10 = 1.0, T2 = 0.5, T2->B10 = 0.5, T3 = 0.25, T4 = 0.125, T5->B11 = 0.0625.
    assert!(graph.add_track(TimelineTrack::new(5)).is_none());
    assert!(graph.add_clip(1, constant_clip(1, 1.0, 32_768)).is_none());
    assert!(graph.add_clip(2, constant_clip(2, 0.5, 32_768)).is_none());
    assert!(graph.add_clip(3, constant_clip(3, 0.25, 32_768)).is_none());
    assert!(graph.add_clip(4, constant_clip(4, 0.125, 32_768)).is_none());
    assert!(graph
        .add_clip(5, constant_clip(5, 0.0625, 32_768))
        .is_none());
    graph.set_track_output(5, RouteTarget::Bus(11));
    assert!(graph
        .add_send(2, 10, SendTap::PreFader, 1.0, zero_delay())
        .is_none());
    assert!(graph
        .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
        .is_none());

    graph.add_vca(TimelineVca::new(100));
    graph.set_track_vca(1, Some(100));
    graph.set_track_vca(4, Some(100));
    graph.set_track_solo_safe(3, true);
    graph.set_bus_solo_safe(10, true);
    graph.set_vca_solo(100, true);

    // 1 & 2: Member flags NOT mutated; non-solo-safe Bus 11 is solo-gated.
    assert!(!graph.track(1).unwrap().is_soloed());
    assert_eq!(graph.track_effective_soloed(1), Some(true));
    assert_eq!(graph.track_effective_solo_gated(1), Some(false));
    assert_eq!(graph.track_effective_solo_gated(2), Some(true));
    assert_eq!(graph.track_effective_solo_gated(3), Some(false));
    assert_eq!(graph.bus_effective_solo_gated(10), Some(false));
    assert_eq!(graph.bus_effective_solo_gated(11), Some(true));

    let mut frame = 0u64;
    let (left, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    // T1 (1.0) + B10 from T1 (1.0) + T3 solo-safe (0.25) + T4 (0.125) = 2.375.
    // T2 (0.5), T2->B10 (0.5), and non-solo-safe B11 (0.0625) are silenced.
    assert!((left[127] - 2.375).abs() < 1e-5, "got {}", left[127]);

    // 3: explicit_solo_gated == true overrides solo_safe == true at audio level.
    graph.set_track_solo_gate(3, true);
    assert_eq!(graph.track_effective_solo_gated(3), Some(true));
    let (left_override, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    assert!(
        (left_override[127] - 2.125).abs() < 1e-5,
        "explicit_solo_gated must override solo_safe, got {}",
        left_override[127]
    );
    graph.set_track_solo_gate(3, false);

    // 4: Pre-existing member solo survives VCA solo off at audio level.
    graph.set_track_solo(4, true);
    graph.set_vca_solo(100, false);
    assert!(graph.track(4).unwrap().is_soloed());
    assert_eq!(graph.track_effective_solo_gated(1), Some(true));
    let (left_t4_only, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    // T3 solo-safe (0.25) + T4 individually soloed (0.125) = 0.375.
    assert!(
        (left_t4_only[127] - 0.375).abs() < 1e-5,
        "got {}",
        left_t4_only[127]
    );

    // 5: Un-assigning a member from a soloed VCA silences it at audio level.
    graph.set_track_solo(4, false);
    graph.set_vca_solo(100, true);
    let _ = render_until_gates_settle(&mut graph, &mut frame, 128);
    graph.set_track_vca(1, None);
    assert_eq!(graph.track_effective_solo_gated(1), Some(true));
    let (left_unassigned, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
    // Only T3 solo-safe (0.25) + T4 (0.125) = 0.375 remain audible.
    assert!(
        (left_unassigned[127] - 0.375).abs() < 1e-5,
        "got {}",
        left_unassigned[127]
    );

    // 6: Empty soloed VCA silences non-solo-safe strips at audio level.
    let mut empty_vca = TimelineGraph::new();
    assert!(empty_vca.add_track(TimelineTrack::new(1)).is_none());
    assert!(empty_vca
        .add_clip(1, constant_clip(1, 0.75, 8192))
        .is_none());
    empty_vca.add_vca(TimelineVca::with_state(100, 1.0, false, true));
    let mut ef = 0u64;
    let (empty_l, _) = render_until_gates_settle(&mut empty_vca, &mut ef, 128);
    assert!(
        (empty_l[127] - 0.0).abs() < 1e-6,
        "empty soloed VCA must silence non-solo-safe strips, got {}",
        empty_l[127]
    );

    // 7: Soloed VCA + muted member keeps pre-fader send alive while silencing direct + post-fader.
    let mut solo_muted = TimelineGraph::new();
    assert!(solo_muted.add_track(TimelineTrack::new(1)).is_none());
    assert!(solo_muted.add_bus(TimelineBus::new(10)).is_none()); // pre-fader, solo-safe
    assert!(solo_muted.add_bus(TimelineBus::new(20)).is_none()); // post-fader, solo-safe
    assert!(solo_muted
        .add_clip(1, constant_clip(1, 0.5, 8192))
        .is_none());
    assert!(solo_muted
        .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
        .is_none());
    assert!(solo_muted
        .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
        .is_none());
    solo_muted.set_bus_solo_safe(10, true);
    solo_muted.set_bus_solo_safe(20, true);
    solo_muted.add_vca(TimelineVca::with_state(100, 1.0, false, true));
    solo_muted.set_track_vca(1, Some(100));
    solo_muted.set_track_mute(1, true);
    let mut smf = 0u64;
    let (sm_l, _) = render_until_gates_settle(&mut solo_muted, &mut smf, 128);
    // Only pre-fader bus 10 (0.5) sounds; direct and post-fader bus 20 are muted.
    assert!((sm_l[127] - 0.5).abs() < 1e-6, "got {}", sm_l[127]);

    // 8: Track routed to a VCA-soloed bus stays audible at audio level.
    let mut route_graph = TimelineGraph::new();
    assert!(route_graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(route_graph.add_bus(TimelineBus::new(10)).is_none());
    assert!(route_graph
        .add_clip(1, constant_clip(1, 0.6, 8192))
        .is_none());
    route_graph.set_track_output(1, RouteTarget::Bus(10));
    route_graph.add_vca(TimelineVca::with_state(100, 1.0, false, true));
    route_graph.set_bus_vca(10, Some(100));
    assert_eq!(route_graph.bus_effective_soloed(10), Some(true));
    assert_eq!(route_graph.track_effective_solo_gated(1), Some(false));
    let mut rf = 0u64;
    let (route_l, _) = render_until_gates_settle(&mut route_graph, &mut rf, 128);
    assert!(
        (route_l[127] - 0.6).abs() < 1e-6,
        "track feeding VCA-soloed bus must remain audible, got {}",
        route_l[127]
    );
}

#[test]
fn vca_diagnostics_and_refusals() {
    let mut graph = TimelineGraph::new();
    // Invalid initial gain ignored without inserting.
    graph.add_vca(TimelineVca::with_state(999, -0.5, false, false));
    graph.add_vca(TimelineVca::with_state(998, f32::NAN, false, false));
    assert_eq!(graph.vca_count(), 0);

    for id in 0..MAX_TIMELINE_VCAS {
        graph.add_vca(TimelineVca::new(id));
    }
    assert_eq!(graph.vca_count(), MAX_TIMELINE_VCAS);

    // Duplicate id and capacity overflow.
    graph.add_vca(TimelineVca::new(0));
    graph.add_vca(TimelineVca::new(MAX_TIMELINE_VCAS));
    assert_eq!(graph.diagnostics().id_collisions, 1);
    assert_eq!(graph.diagnostics().capacity_refusals, 1);

    // Non-finite / negative set_vca_gain leaves state intact.
    graph.set_vca_gain(0, 0.5);
    graph.set_vca_gain(0, -1.0);
    graph.set_vca_gain(0, f32::INFINITY);
    assert_eq!(graph.vca(0).unwrap().gain().value(), 0.5);

    // Unknown targets counted cleanly.
    let missing = MAX_TIMELINE_VCAS + 10;
    graph.remove_vca(missing);
    graph.set_vca_gain(missing, 1.0);
    graph.set_vca_mute(missing, true);
    graph.set_vca_solo(missing, true);
    graph.set_track_vca(missing, Some(0));
    graph.set_bus_vca(missing, Some(0));
    graph.set_track_solo(missing, true);
    graph.set_track_solo_safe(missing, true);
    graph.set_bus_solo(missing, true);
    graph.set_bus_solo_safe(missing, true);
    assert_eq!(graph.diagnostics().unknown_targets, 10);
}
