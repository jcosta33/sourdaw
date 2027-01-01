use super::super::*;
use super::support::*;

#[test]
fn a_vacated_graph_can_render_without_detector_scratch() {
    let mut graph = TimelineGraph::vacated();
    let mut left = [0.25; 4];
    let mut right = [-0.5; 4];
    graph.render(0, 4, false, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, [0.25; 4]);
    assert_eq!(right, [-0.5; 4]);
}

#[test]
fn an_effect_one_chain_already_claims_is_refused_by_every_other_chain() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph.add_track(TimelineTrack::new(2)).is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph.insert_track_device(1, effect(7), 0));

    // One instance on two chains would run its state over two unrelated
    // streams interleaved, and the effect's placement could only name one
    // of the strips that hold it. A bus chain is a chain like any other, so
    // it is bound by the same rule and not by a second one.
    assert!(!graph.insert_track_device(2, effect(7), 0));
    assert!(!graph.insert_track_device(1, effect(7), 0));
    assert!(!graph.insert_bus_device(50, effect(7), 0));
    assert_eq!(graph.diagnostics().id_collisions, 3);
    assert_eq!(
        graph.track(1).map(|track| chain_ids(track.device_chain())),
        Some(vec![7])
    );
    assert_eq!(
        graph.track(2).map(|track| chain_ids(track.device_chain())),
        Some(Vec::new())
    );
    assert_eq!(
        graph.bus(50).map(|bus| chain_ids(bus.device_chain())),
        Some(Vec::new())
    );

    // Freed by the strip that holds it, the effect is available again —
    // including to a bus.
    assert!(graph.remove_track_device(1, 7));
    assert!(graph.insert_bus_device(50, effect(7), 0));
    assert!(!graph.insert_track_device(2, effect(7), 0));
}

#[test]
fn a_send_whose_bus_is_gone_is_counted_once_and_leaves_the_track_alone() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 8].into(),
                [].into(),
                placement(0, 0, 8),
                ClipPlayback::at_gain(1.0)
            )
        )
        .is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
        .is_none());

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4], "the track's output plus its send");
    assert_eq!(graph.diagnostics().unresolved_send_buses, 0);

    // The send now names a bus that is gone. Every other command in this
    // file diagnoses a target it cannot resolve; a send resolves its
    // target at render time, so this is the only place it can be seen.
    drop(graph.remove_bus(50));
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.0; 4], "the track itself is unaffected");
    assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

    // A send that stays dead is one event, not one per callback.
    left.fill(0.0);
    right.fill(0.0);
    graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.0; 4]);
    assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

    // Restoring the bus makes the send live again, and losing it a second
    // time is a second event.
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4]);
    assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

    drop(graph.remove_bus(50));
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(graph.diagnostics().unresolved_send_buses, 2);
}
