use super::super::pan_law::{pan_law_compensation_gain, PanLaw};
use super::super::render::{pan_frame, stereo_pan_gains, stereo_pan_gains_with_law};
use super::super::*;
use super::support::*;

#[test]
fn pan_law_from_db_accepts_only_supported_values_and_exposes_exact_deltas() {
    assert_eq!(PanLaw::default(), PanLaw::Minus3Db);

    assert_eq!(PanLaw::from_db(0.0), Some(PanLaw::ZeroDb));
    assert_eq!(PanLaw::from_db(-0.0), Some(PanLaw::ZeroDb));
    assert_eq!(PanLaw::from_db(-3.0), Some(PanLaw::Minus3Db));
    assert_eq!(PanLaw::from_db(-4.5), Some(PanLaw::Minus4Point5Db));
    assert_eq!(PanLaw::from_db(-6.0), Some(PanLaw::Minus6Db));

    assert_eq!(PanLaw::ZeroDb.db(), 0.0);
    assert_eq!(PanLaw::Minus3Db.db(), -3.0);
    assert_eq!(PanLaw::Minus4Point5Db.db(), -4.5);
    assert_eq!(PanLaw::Minus6Db.db(), -6.0);

    assert_eq!(PanLaw::ZeroDb.center_delta_db(), 3.0);
    assert_eq!(PanLaw::Minus3Db.center_delta_db(), 0.0);
    assert_eq!(PanLaw::Minus4Point5Db.center_delta_db(), -1.5);
    assert_eq!(PanLaw::Minus6Db.center_delta_db(), -3.0);

    for invalid in [
        f64::NAN,
        f64::INFINITY,
        f64::NEG_INFINITY,
        -2.0,
        3.0,
        -3.0001,
        -4.5001,
        -1.5,
    ] {
        assert_eq!(
            PanLaw::from_db(invalid),
            None,
            "unexpectedly accepted {invalid}"
        );
    }
}

#[test]
fn pan_law_reference_table_and_minus_3db_bit_identity() {
    let laws = [
        PanLaw::ZeroDb,
        PanLaw::Minus3Db,
        PanLaw::Minus4Point5Db,
        PanLaw::Minus6Db,
    ];
    let pans = [-1.0f32, -0.5, 0.0, 0.5, 1.0];

    for pan in [-1.5f32, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5] {
        let base = stereo_pan_gains(pan);
        let with_zero_delta = stereo_pan_gains_with_law(pan, PanLaw::Minus3Db.center_delta_db());
        assert_eq!(
            (
                with_zero_delta.0.to_bits(),
                with_zero_delta.1.to_bits(),
                with_zero_delta.2.to_bits(),
                with_zero_delta.3.to_bits(),
            ),
            (
                base.0.to_bits(),
                base.1.to_bits(),
                base.2.to_bits(),
                base.3.to_bits(),
            ),
            "-3 dB pan law must be bit-identical to stereo_pan_gains at pan={pan}"
        );
    }

    let inputs = [(1.0f32, 1.0f32), (1.0f32, 0.25f32)];
    for law in laws {
        let delta_db = law.center_delta_db();
        for &pan in &pans {
            let expected_scale = if delta_db == 0.0 || pan.abs() >= 1.0 {
                1.0
            } else {
                let weight = (pan * std::f32::consts::FRAC_PI_2).cos();
                10.0f32.powf((delta_db * weight) / 20.0)
            };
            let actual_scale = pan_law_compensation_gain(pan, delta_db);
            assert!(
                (actual_scale - expected_scale).abs() < 1e-7,
                "law={law:?} pan={pan}: got scale {actual_scale}, expected {expected_scale}"
            );

            let gains = stereo_pan_gains_with_law(pan, delta_db);
            for &(in_left, in_right) in &inputs {
                let mut graph = TimelineGraph::new();
                graph.set_pan_law(law, None, 48_000.0);
                assert!(graph.add_track(TimelineTrack::new(1)).is_none());
                assert!(graph
                    .add_clip(
                        1,
                        TimelineClip::new(
                            1,
                            vec![in_left; 4].into(),
                            vec![in_right; 4].into(),
                            placement(0, 0, 4),
                            ClipPlayback::at_gain(1.0),
                        )
                    )
                    .is_none());
                graph.automate(
                    AutomationTarget::TrackPan(1),
                    AutomationWrite::Replace(ramp(0, 0, pan, RampShape::Step)),
                );

                let mut left = vec![0.0; 4];
                let mut right = vec![0.0; 4];
                graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);

                let (expected_l, expected_r) = pan_frame(gains, in_left, in_right);
                for frame in 0..4 {
                    assert!(
                        (left[frame] - expected_l).abs() < 1e-6
                            && (right[frame] - expected_r).abs() < 1e-6,
                        "law={law:?} pan={pan} input=({in_left}, {in_right}) frame={frame}: \
                         got ({}, {}), expected ({expected_l}, {expected_r})",
                        left[frame],
                        right[frame]
                    );
                }
            }
        }
    }
}

#[test]
fn pan_automation_ramp_applies_center_compensation_mid_ramp() {
    for law in [PanLaw::Minus6Db, PanLaw::ZeroDb] {
        let mut graph = graph_with_constant_clip(1, 1.0, 6);
        graph.set_pan_law(law, None, 48_000.0);
        // Frame 0: -1.0 (Step), frames 1..=5: ramp -1.0 -> +1.0 over 4 frames,
        // so frame 1 is -1.0, frame 2 is -0.5, frame 3 is 0.0, frame 4 is +0.5, frame 5 is +1.0.
        graph.automate(
            AutomationTarget::TrackPan(1),
            AutomationWrite::Append(ramp(0, 0, -1.0, RampShape::Step)),
        );
        graph.automate(
            AutomationTarget::TrackPan(1),
            AutomationWrite::Append(ramp(1, 4, 1.0, RampShape::Linear)),
        );

        let mut left = vec![0.0; 6];
        let mut right = vec![0.0; 6];
        graph.render(0, 6, true, &mut NoDevices, &mut left, &mut right);

        // Hard left at frame 0 and 1: dual mono folds into left = 2.0, right = 0.0, no center compensation.
        assert!((left[1] - 2.0).abs() < 1e-6, "frame 1 left={}", left[1]);
        assert!(right[1].abs() < 1e-6, "frame 1 right={}", right[1]);

        // Mid-ramp (frame 3, pan == 0.0): exact center compensation applied to both channels.
        let center_gain = 10.0f32.powf(law.center_delta_db() / 20.0);
        assert!(
            (left[3] - center_gain).abs() < 1e-6 && (right[3] - center_gain).abs() < 1e-6,
            "law={law:?} mid-ramp center: got ({}, {}), expected ({center_gain}, {center_gain})",
            left[3],
            right[3]
        );

        // Hard right at frame 5: dual mono folds into left = 0.0, right = 2.0, no center compensation.
        assert!(left[5].abs() < 1e-6, "frame 5 left={}", left[5]);
        assert!((right[5] - 2.0).abs() < 1e-6, "frame 5 right={}", right[5]);
    }
}

#[test]
fn pan_law_bypass_keeps_centered_track_at_unity_while_siblings_follow_project_law() {
    for law in [PanLaw::Minus6Db, PanLaw::ZeroDb] {
        let mut graph = TimelineGraph::new();
        graph.set_pan_law(law, None, 48_000.0);

        // Track 1 (normal, left-only material) and Track 2 (bypassed, right-only material)
        // both sit at center pan so their channels stay disjoint at the master sum.
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    1,
                    vec![1.0; 4].into(),
                    vec![0.0; 4].into(),
                    placement(0, 0, 4),
                    ClipPlayback::at_gain(1.0),
                )
            )
            .is_none());

        assert!(graph.add_track(TimelineTrack::new(2)).is_none());
        assert!(graph
            .add_clip(
                2,
                TimelineClip::new(
                    2,
                    vec![0.0; 4].into(),
                    vec![1.0; 4].into(),
                    placement(0, 0, 4),
                    ClipPlayback::at_gain(1.0),
                )
            )
            .is_none());
        graph.set_track_pan_law_bypass(2, true);

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);

        let compensated = 10.0f32.powf(law.center_delta_db() / 20.0);
        for frame in 0..4 {
            assert!(
                (left[frame] - compensated).abs() < 1e-6,
                "law={law:?} frame={frame}: non-bypassed track should get {compensated}, got {}",
                left[frame]
            );
            assert_eq!(
                right[frame], 1.0,
                "law={law:?} frame={frame}: bypassed track must stay at unity 1.0"
            );
        }
    }
}
