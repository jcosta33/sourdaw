use super::super::strips::{GATE_SMOOTHING, GATE_TIME_CONSTANT_SEC};
use super::super::*;
use super::support::*;

#[test]
fn the_solo_gate_closes_ahead_of_the_send_taps_and_the_mute_deliberately_does_not() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PreFader, 1.0, uncompensated())
        .is_none());

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4], "the track's output plus its cue send");

    // Mute is post-fader by design: the cue send keeps feeding its bus
    // while the engineer pulls the fader down, which is the whole reason
    // a pre-fader send exists. The mute declicks, so the seam frame
    // still carries the level the gate stood at and the send keeps its
    // whole copy of it; what the track owes the master glides away.
    graph.set_track_mute(1, true);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 2.0, "the mute edge must not step");
    assert!(
        (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
        "the track's own arm glides to silence while the send stays whole"
    );
    let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
    let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
    render_blocks(
        &mut graph,
        8,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![1.0; GATE_PROBE_BLOCK],
        "the muted track still feeds its bus"
    );

    // Solo-in-place has to silence the track *and* its sends, so soloing
    // one track does not go on playing every other track's reverb tail.
    // A gate folded into the mute would leave the send standing at 1.0.
    graph.set_track_mute(1, false);
    graph.set_track_solo_gate(1, true);
    assert!(graph.track(1).expect("the track").is_solo_gated());
    render_blocks(
        &mut graph,
        8 + 2 * GATE_PROBE_BLOCK as u64,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![0.0; GATE_PROBE_BLOCK],
        "a solo-gated track feeds nothing"
    );

    // The two reasons are independent: releasing solo restores the tap
    // without clearing a mute the user pressed. Both glides settle, so
    // what is left is exactly the bus the reopened send feeds.
    graph.set_track_mute(1, true);
    graph.set_track_solo_gate(1, false);
    render_blocks(
        &mut graph,
        8 + 4 * GATE_PROBE_BLOCK as u64,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![1.0; GATE_PROBE_BLOCK],
        "the released send feeds its bus and the mute holds the track"
    );
    assert!(graph.track(1).expect("the track").is_muted());
}

#[test]
fn bus_strip_mute_silences_the_sends_that_feed_it() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
        .is_none());

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![2.0; 4], "the track's output plus its send");

    graph.set_bus_mute(50, true);
    assert!(graph.bus(50).expect("the bus").is_muted());
    left.fill(0.0);
    right.fill(0.0);
    graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 2.0, "the mute edge must not step");
    assert!(
        (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
        "the bus's arm glides to silence while the track stays whole"
    );
    let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
    let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
    render_blocks(
        &mut graph,
        8,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![1.0; GATE_PROBE_BLOCK],
        "the muted bus contributes exact silence"
    );
}

#[test]
fn bus_strip_pan_folds_stereo_like_a_track() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                vec![0.0; 4].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    graph.set_track_output(1, RouteTarget::Bus(50));

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.0; 4], "a centred bus is an identity");
    assert_eq!(right, vec![0.0; 4]);

    graph.automate(
        AutomationTarget::BusPan(50),
        AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 0,
            value: 1.0,
            shape: RampShape::Step,
        }),
    );
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert!(left.iter().all(|sample| sample.abs() < 1e-6), "{left:?}");
    assert_eq!(
        right,
        vec![1.0; 4],
        "hard right folds the left into the right"
    );
}

/// The reference level the Web Audio strip matches (#4686): a mono source
/// plays to both outputs, then the stereo-input law folds it, so a centred
/// mono clip is unity in each ear rather than 3.01 dB down.
#[test]
fn a_mono_clip_plays_dual_mono_through_the_stereo_pan_law() {
    let mut graph = graph_with_constant_clip(1, 1.0, 4);
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.0; 4]);
    assert_eq!(right, vec![1.0; 4]);

    graph.automate(
        AutomationTarget::TrackPan(1),
        AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 0,
            value: 0.5,
            shape: RampShape::Step,
        }),
    );
    left.fill(0.0);
    right.fill(0.0);
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    let angle = 0.5 * std::f32::consts::FRAC_PI_2;
    for frame in 0..4 {
        assert!((left[frame] - angle.cos()).abs() < 1e-6, "{left:?}");
        assert!(
            (right[frame] - (1.0 + angle.sin())).abs() < 1e-6,
            "{right:?}"
        );
    }
}

#[test]
fn bus_strip_solo_gate_silences_like_a_track() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    assert!(graph
        .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
        .is_none());

    graph.set_bus_solo_gate(50, true);
    assert!(graph.bus(50).expect("the bus").is_solo_gated());
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 2.0, "the solo edge must not step");
    assert!(
        (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
        "the bus's arm glides to silence while the track stays whole"
    );
    let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
    let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
    render_blocks(
        &mut graph,
        4,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![1.0; GATE_PROBE_BLOCK],
        "a solo-gated bus contributes exact silence"
    );

    graph.set_bus_mute(50, true);
    graph.set_bus_solo_gate(50, false);
    // The solo glide reopens while the mute glide closes; settled, what
    // holds the bus is the mute the user pressed.
    render_blocks(
        &mut graph,
        4 + 2 * GATE_PROBE_BLOCK as u64,
        GATE_PROBE_BLOCK,
        2,
        &mut settled_left,
        &mut settled_right,
    );
    assert_eq!(
        settled_left,
        vec![1.0; GATE_PROBE_BLOCK],
        "releasing solo leaves a mute the user pressed"
    );
    assert!(graph.bus(50).expect("the bus").is_muted());
}

/// The spelled-out [`GATE_SMOOTHING`] figure stays the per-frame
/// coefficient the web engine's `setTargetAtTime(…, 0.005)` recursion runs
/// at the engine's 48 kHz block rate, so a native gate and the web gate
/// beside it glide on one curve.
#[test]
fn the_gate_coefficient_is_the_one_pole_the_web_time_constant_names() {
    let expected = gate_smoothing();
    assert!(
        // The runtime figure carries its own `exp` rounding, so the pin
        // sits an order above an ulp and far below anything audible.
        (GATE_SMOOTHING - expected).abs() < 1e-7,
        "GATE_SMOOTHING is {GATE_SMOOTHING}, but the 5 ms one-pole at 48 kHz is {expected}"
    );
}

/// The mute edge is a glide, not a step: the frame the toggle lands on
/// still carries the level the gate stood at, then the descent follows
/// the web curve sample for sample, standing at 1/e one 5 ms time
/// constant in. A block-boundary fill fails this on its first frame.
#[test]
fn a_closing_mute_gate_glides_instead_of_stepping() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, vec![1.0; 512], "the open gate is the untouched strip");

    graph.set_track_mute(1, true);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);

    assert_eq!(left[0], 1.0, "the mute edge must not step");
    for (index, sample) in left.iter().enumerate() {
        let expected = gate_closed_after(index);
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
        );
    }
    assert!(
        left.windows(2).all(|pair| pair[0] > pair[1]),
        "the descent is monotonic"
    );
    let tau_frame = (GATE_TIME_CONSTANT_SEC * 48_000.0) as usize;
    assert!(
        (left[tau_frame] - 1.0 / std::f32::consts::E).abs() < 1e-3,
        "one time constant in the gate stands at {}, not 1/e",
        left[tau_frame]
    );
}

/// The reopen edge glides back out of silence the same way, and settles
/// exactly open again — the untouched path the strip was on before the
/// toggle, not one multiplied by an asymptote that never arrived.
#[test]
fn a_reopening_mute_gate_glides_back_without_a_step() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];

    graph.set_track_mute(1, true);
    render_blocks(&mut graph, 0, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "the settled gate is exact silence");

    graph.set_track_mute(1, false);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(8_192, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 0.0, "the reopen edge must not step out of silence");
    for (index, sample) in left.iter().enumerate() {
        let expected = 1.0 - gate_closed_after(index);
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
        );
    }

    render_blocks(&mut graph, 8_704, 512, 16, &mut left, &mut right);
    assert_eq!(
        left,
        vec![1.0; 512],
        "the settled-open gate is the untouched path again"
    );
}

/// The solo gate rides the same curve at its own point on the strip, so
/// soloing glides instead of stepping and settles exactly silent.
#[test]
fn a_closing_solo_gate_glides_like_the_mute() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

    graph.set_track_solo_gate(1, true);
    left.fill(0.0);
    right.fill(0.0);
    graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 1.0, "the solo edge must not step");
    for (index, sample) in left.iter().take(8).enumerate() {
        let expected = gate_closed_after(index);
        assert!(
            (sample - expected).abs() < 1e-4,
            "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
        );
    }
    render_blocks(&mut graph, 1_024, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "the settled gate is exact silence");
}

/// A gate left shut holds exact silence — the steady state the block fill
/// it replaced guaranteed — rather than an asymptote that never lands.
/// The snap is what makes that true, so the assertion reads frames far
/// past the ~70 ms the 5 ms time constant needs to get within epsilon.
#[test]
fn a_settled_shut_gate_holds_exact_silence() {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];

    graph.set_track_mute(1, true);
    graph.set_track_solo_gate(1, true);
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left[0], 1.0, "even two closing gates start from no step");
    render_blocks(&mut graph, 512, 512, 16, &mut left, &mut right);
    assert_eq!(left, vec![0.0; 512], "exact silence, no residual");
    assert_eq!(right, vec![0.0; 512], "exact silence, no residual");
}

/// A strip whose gates are never toggled passes its clip through
/// unchanged: the settled-open gate is not a multiply at all, so the
/// un-gated path stays bit-identical to the strip without one.
#[test]
fn an_untouched_gate_leaves_the_strip_bit_identical() {
    const FRAMES: usize = 64;
    let content: Vec<f32> = (0..FRAMES)
        .map(|index| index as f32 * 0.031_25 - 1.0)
        .collect();
    let side: Vec<f32> = (0..FRAMES)
        .map(|index| 1.0 - index as f32 * 0.031_25)
        .collect();
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                content.clone().into(),
                side.clone().into(),
                placement(0, 0, FRAMES as u64),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());

    let mut left = vec![0.0; FRAMES];
    let mut right = vec![0.0; FRAMES];
    graph.render(0, FRAMES, true, &mut NoDevices, &mut left, &mut right);
    assert_eq!(left, content, "the open gate never touched the samples");
    assert_eq!(right, side, "the open gate never touched the samples");
}

/// The glide runs on the audio callback, so the block a toggle lands on
/// renders under the crate's allocation guard: the ramp is the two levels
/// the strip already owns, and nothing along the seam path may grow.
#[cfg(debug_assertions)]
#[test]
fn the_gate_glide_renders_without_allocating() {
    use assert_no_alloc::assert_no_alloc;

    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    // Through the bus, so all four gates sit on the rendered path.
    graph.set_track_output(1, RouteTarget::Bus(50));
    let mut left = vec![0.0; 512];
    let mut right = vec![0.0; 512];
    graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

    graph.set_track_mute(1, true);
    assert_no_alloc(|| {
        graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
    });
    // A reversal mid-glide renders the same way.
    graph.set_track_mute(1, false);
    graph.set_track_solo_gate(1, true);
    assert_no_alloc(|| {
        graph.render(1_024, 512, true, &mut NoDevices, &mut left, &mut right);
    });
    graph.set_track_solo_gate(1, false);
    graph.set_bus_mute(50, true);
    assert_no_alloc(|| {
        graph.render(1_536, 512, true, &mut NoDevices, &mut left, &mut right);
    });
    graph.set_bus_mute(50, false);
    graph.set_bus_solo_gate(50, true);
    assert_no_alloc(|| {
        graph.render(2_048, 512, true, &mut NoDevices, &mut left, &mut right);
    });
}
