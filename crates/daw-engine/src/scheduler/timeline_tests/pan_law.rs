//! Rendered-block tests for project pan law scheduling, smoothing, and per-track bypass.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::PanLaw;
use crate::timeline::RouteTarget;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[test]
fn live_set_pan_law_glides_smoothly_without_a_single_sample_jump_and_settles() {
    const BLOCK: usize = 4_096;
    const TOTAL_BLOCKS: usize = 4;

    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, BLOCK * (TOTAL_BLOCKS + 1));

    // Baseline is -3 dB (center gain = 1.0).
    let (baseline_l, baseline_r) = harness.render(4);
    assert_eq!(baseline_l, vec![1.0; 4]);
    assert_eq!(baseline_r, vec![1.0; 4]);

    // Switch live to -6 dB with 5 ms exponential smoothing.
    harness.send(GraphCommand::SetPanLaw {
        pan_law: PanLaw::Minus6Db,
        smoothing: Some(0.005),
    });

    let (first_l, first_r) = harness.render(BLOCK);
    assert_eq!(first_l, first_r);
    // First sample must carry the previous -3 dB level (no step on sample 0).
    assert_eq!(
        first_l[0], 1.0,
        "first sample after SetPanLaw must not jump"
    );

    let target_gain = 10.0f32.powf(PanLaw::Minus6Db.center_delta_db() / 20.0);
    // Output must descend monotonically toward target_gain.
    let mut previous = first_l[0];
    for (index, &sample) in first_l.iter().enumerate() {
        assert!(
            sample <= previous && sample >= target_gain - 1e-6,
            "sample {index} broke monotonic glide: prev={previous}, cur={sample}, target={target_gain}"
        );
        previous = sample;
    }
    assert!(
        first_l[1] < first_l[0],
        "glide must begin moving on sample 1"
    );
    // One time constant at 48 kHz is 240 frames (~63.2% of -3 dB delta = ~-1.896 dB).
    let one_tc_delta_db = -3.0 * (1.0 - 1.0 / std::f32::consts::E);
    let expected_at_tc = 10.0f32.powf(one_tc_delta_db / 20.0);
    assert!(
        (first_l[240] - expected_at_tc).abs() < 1e-3,
        "at 5 ms (240 samples), expected ~{expected_at_tc}, got {}",
        first_l[240]
    );

    // Render well past settling and confirm exact target is reached.
    let mut settled_l = Vec::new();
    for _ in 1..TOTAL_BLOCKS {
        let (block_l, _) = harness.render(BLOCK);
        settled_l = block_l;
    }
    assert!(
        settled_l
            .iter()
            .all(|&sample| (sample - target_gain).abs() < 1e-7),
        "pan law must settle onto exact target {target_gain}, last sample was {:?}",
        settled_l.last()
    );
}

#[test]
fn unsmooth_set_pan_law_snaps_immediately_for_tracks_and_buses() {
    let mut harness = Harness::new(16);
    harness.playing();

    // Track 1 plays left=1.0 -> Bus 50 (centered), so Bus 50 receives the pan law.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![1.0; 16].into(),
            vec![1.0; 16].into(),
            placement(0, 0, 16),
            crate::timeline::ClipPlayback::at_gain(1.0),
        ),
    ));
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));

    harness.send(GraphCommand::SetPanLaw {
        pan_law: PanLaw::ZeroDb,
        smoothing: None,
    });

    let (left, right) = harness.render(4);
    // Both track 1 and bus 50 are centered under +3 dB delta each => 10^(3/20) * 10^(3/20) = 10^(6/20).
    let expected = 10.0f32.powf(3.0 / 20.0) * 10.0f32.powf(3.0 / 20.0);
    for frame in 0..4 {
        assert!(
            (left[frame] - expected).abs() < 1e-5 && (right[frame] - expected).abs() < 1e-5,
            "frame {frame}: expected {expected}, got ({}, {})",
            left[frame],
            right[frame]
        );
    }
}

#[test]
fn set_track_pan_law_bypass_command_toggles_bypass_per_track() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 16);
    harness.send(GraphCommand::SetPanLaw {
        pan_law: PanLaw::Minus6Db,
        smoothing: None,
    });
    harness.send(GraphCommand::SetTrackPanLawBypass(1, true));

    let (bypassed_l, bypassed_r) = harness.render(4);
    assert_eq!(bypassed_l, vec![1.0; 4]);
    assert_eq!(bypassed_r, vec![1.0; 4]);

    harness.send(GraphCommand::SetTrackPanLawBypass(1, false));
    let (compensated_l, compensated_r) = harness.render(4);
    let expected = 10.0f32.powf(-3.0 / 20.0);
    for frame in 0..4 {
        assert!((compensated_l[frame] - expected).abs() < 1e-6);
        assert!((compensated_r[frame] - expected).abs() < 1e-6);
    }
}
