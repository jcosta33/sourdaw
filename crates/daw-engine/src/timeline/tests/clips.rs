use super::super::*;
use super::support::*;
use std::sync::Arc;

#[test]
fn a_trimmed_clip_renders_the_window_its_placement_names_and_keeps_its_material() {
    let material: Arc<[f32]> = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0].into();
    let mut clip = TimelineClip::new(
        9,
        material,
        [].into(),
        placement(0, 2, 3),
        ClipPlayback::at_gain(1.0),
    );
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    clip.render_into(0, 4, &mut left, &mut right);
    assert_eq!(left, vec![2.0, 3.0, 4.0, 0.0]);

    // Retrimming moves the window only. A destructive trim would have
    // consumed or rewritten the material and could not produce the later
    // samples afterwards.
    clip.placement = placement(0, 5, 3);
    left.fill(0.0);
    right.fill(0.0);
    clip.render_into(0, 4, &mut left, &mut right);
    assert_eq!(left, vec![5.0, 6.0, 7.0, 0.0]);
    assert_eq!(right, left);
}

#[test]
fn a_placement_reaching_past_its_material_renders_silence_rather_than_stale_samples() {
    let clip = TimelineClip::new(
        9,
        vec![1.0, 1.0].into(),
        [].into(),
        placement(0, 0, 6),
        ClipPlayback::at_gain(1.0),
    );
    let mut left = vec![0.0; 6];
    let mut right = vec![0.0; 6];
    clip.render_into(0, 6, &mut left, &mut right);

    assert_eq!(left, vec![1.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
}

#[test]
fn a_clip_sums_into_the_span_it_names_and_leaves_the_rest_of_the_block_alone() {
    let clip = TimelineClip::new(
        9,
        vec![1.0; 8].into(),
        [].into(),
        placement(3, 0, 2),
        ClipPlayback::at_gain(0.5),
    );
    let mut left = vec![0.0; 8];
    let mut right = vec![0.0; 8];
    clip.render_into(0, 8, &mut left, &mut right);
    assert_eq!(left, vec![0.0, 0.0, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0]);

    // A block the clip's span does not reach is untouched.
    let mut later_left = vec![0.0; 8];
    let mut later_right = vec![0.0; 8];
    clip.render_into(8, 8, &mut later_left, &mut later_right);
    assert_eq!(later_left, vec![0.0; 8]);
    assert_eq!(later_right, vec![0.0; 8]);
}

#[test]
fn a_clip_fades_both_edges_at_the_anti_click_floor_it_was_given() {
    let mut clip = TimelineClip::new(
        9,
        vec![1.0; 8].into(),
        [].into(),
        placement(0, 0, 8),
        ClipPlayback::anti_click(1.0, 2),
    );
    let mut left = vec![0.0; 8];
    let mut right = vec![0.0; 8];
    clip.render_into(0, 8, &mut left, &mut right);

    // Starting and stopping on a full-scale sample steps the output, and a
    // step is a click. Without the floor every one of these would be 1.0.
    assert_eq!(left, vec![0.0, 0.5, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5]);
    assert_eq!(right, left);

    // A user's own fade replaces the floor when it is longer, and is held
    // to the floor when it is shorter.
    clip.playback.fade = ClipFade {
        fade_in_frames: Some(4),
        fade_out_frames: Some(1),
        micro_fade_frames: 2,
    };
    left.fill(0.0);
    right.fill(0.0);
    clip.render_into(0, 8, &mut left, &mut right);
    assert_eq!(left, vec![0.0, 0.25, 0.5, 0.75, 1.0, 1.0, 1.0, 0.5]);

    // And a fade authored longer than the clip cannot swallow it: neither
    // edge takes more than half the audible span.
    clip.playback.fade = ClipFade {
        fade_in_frames: Some(100),
        fade_out_frames: Some(100),
        micro_fade_frames: 2,
    };
    left.fill(0.0);
    right.fill(0.0);
    clip.render_into(0, 8, &mut left, &mut right);
    assert_eq!(left, vec![0.0, 0.25, 0.5, 0.75, 1.0, 0.75, 0.5, 0.25]);
}

#[test]
fn windows_cut_in_place_render_exactly_the_parent_clip_at_every_cut() {
    // Unity, and 1.37 on a 44.1 kHz source in a 48 kHz engine, which the
    // mapper composes into one source rate.
    let rates = [1.0, (1.37 * (44_100.0 / 48_000.0)) as f32];
    // Inside the fade in, mid-body, and inside the fade out.
    let cuts = [150, 500, 850];
    for rate in rates {
        let parent = faded_parent(rate);
        let frames = 1_100;
        let expected = render_clips(&[parent.whole()], frames);
        assert!(expected.iter().any(|sample| sample.abs() > 0.1));
        for cut in cuts {
            let parts = [
                parent.window(0, cut, parent.start_frame),
                parent.window(cut, 1_000, parent.start_frame + cut),
            ];
            assert_eq!(
                render_clips(&parts, frames),
                expected,
                "rate {rate}, cut at parent frame {cut}"
            );
        }
        // All three cuts at once: the parts of a clip the seam cuts more
        // than once still sum to the parent.
        let parts = [
            parent.window(0, 150, parent.start_frame),
            parent.window(150, 500, parent.start_frame + 150),
            parent.window(500, 850, parent.start_frame + 500),
            parent.window(850, 1_000, parent.start_frame + 850),
        ];
        assert_eq!(render_clips(&parts, frames), expected, "rate {rate}");
    }
}

#[test]
fn a_wrapped_window_renders_the_parents_frames_moved_to_where_it_sounds() {
    // 100 ms of fade out at 48 kHz, and a 20 ms tail inside it that a
    // seam wraps to the loop start: the tail keeps the fade's level where
    // the parent had it rather than restarting near full level.
    let parent = WindowedParent {
        material: ramp_material(30_000),
        start_frame: 4_000,
        source_offset_frames: 300,
        length_frames: 24_000,
        playback: ClipPlayback {
            gain: 0.8,
            fade: ClipFade {
                fade_in_frames: Some(0),
                fade_out_frames: Some(4_800),
                micro_fade_frames: 96,
            },
            playback_rate: (44_100.0 / 48_000.0) as f32,
        },
    };
    let (from, to, at_frame) = (23_040, 24_000, 1_000);
    let whole = render_clips(&[parent.whole()], 30_000);
    let wrapped = render_clips(&[parent.window(from, to, at_frame)], 30_000);

    let heard = (parent.start_frame + from) as usize..(parent.start_frame + to) as usize;
    let moved = at_frame as usize..(at_frame + to - from) as usize;
    assert_eq!(wrapped[moved.clone()], whole[heard]);
    assert!(wrapped[moved.clone()].iter().any(|&sample| sample != 0.0));
    assert!(wrapped[..moved.start].iter().all(|&sample| sample == 0.0));
    assert!(wrapped[moved.end..].iter().all(|&sample| sample == 0.0));
}

#[test]
fn a_window_reaching_past_its_parent_is_refused() {
    let parent = faded_parent(1.0);
    let clip = TimelineClip::new(
        2,
        Arc::clone(&parent.material),
        [].into(),
        placement(0, 0, 200),
        parent.playback,
    );
    assert!(clip
        .with_window(ClipWindow {
            parent_offset: 801,
            parent_length: 1_000,
            closing_fade_frames: 0,
        })
        .is_none());
}

#[test]
fn a_suppressed_edge_does_not_re_fade_a_sound_that_is_already_running() {
    // The second iteration of a loop continues the first without a break.
    // Fading in there is an audible dip, not an anti-click, so the caller
    // suppresses that edge and the renderer must honour it.
    let clip = TimelineClip::new(
        9,
        vec![1.0; 8].into(),
        [].into(),
        placement(0, 0, 8),
        ClipPlayback {
            gain: 1.0,
            fade: ClipFade {
                fade_in_frames: None,
                fade_out_frames: Some(0),
                micro_fade_frames: 2,
            },
            playback_rate: 1.0,
        },
    );
    let mut left = vec![0.0; 8];
    let mut right = vec![0.0; 8];
    clip.render_into(0, 8, &mut left, &mut right);

    assert_eq!(left, vec![1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5]);
}

#[test]
fn a_clip_rate_reads_its_material_faster_or_slower_across_the_span_it_names() {
    let material: Arc<[f32]> = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0].into();
    let mut clip = TimelineClip::new(
        9,
        material,
        [].into(),
        placement(0, 0, 4),
        ClipPlayback {
            gain: 1.0,
            fade: ClipFade::NONE,
            playback_rate: 2.0,
        },
    );
    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    clip.render_into(0, 4, &mut left, &mut right);

    // The placement's length is timeline frames, not source frames: four
    // frames sound, and the rate decides how much material they consume.
    assert_eq!(left, vec![0.0, 2.0, 4.0, 6.0]);

    // Below unity the read lands between frames and is interpolated.
    clip.playback.playback_rate = 0.5;
    left.fill(0.0);
    right.fill(0.0);
    clip.render_into(0, 4, &mut left, &mut right);
    assert_eq!(left, vec![0.0, 0.5, 1.0, 1.5]);

    // Unity is the untouched read, bit for bit.
    clip.playback.playback_rate = 1.0;
    left.fill(0.0);
    right.fill(0.0);
    clip.render_into(0, 4, &mut left, &mut right);
    assert_eq!(left, vec![0.0, 1.0, 2.0, 3.0]);
}

#[test]
fn a_clip_playback_the_renderer_cannot_read_is_refused_rather_than_guessed() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());

    // Zero source frames per rendered frame has no reading, and rounding it
    // to unity would play the material at a rate nobody asked for.
    let stalled = ClipPlayback {
        gain: 1.0,
        fade: ClipFade::NONE,
        playback_rate: 0.0,
    };
    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                stalled
            )
        )
        .is_some());
    assert_eq!(graph.diagnostics().invalid_clip_playbacks, 1);
    assert_eq!(graph.track(1).map(|track| track.clips.len()), Some(0));

    assert!(graph
        .add_clip(
            1,
            TimelineClip::new(
                9,
                vec![1.0; 4].into(),
                [].into(),
                placement(0, 0, 4),
                ClipPlayback::at_gain(1.0)
            )
        )
        .is_none());
    graph.set_clip_playback(
        1,
        9,
        ClipPlayback {
            gain: 1.0,
            fade: ClipFade::NONE,
            playback_rate: f32::NAN,
        },
    );
    assert_eq!(graph.diagnostics().invalid_clip_playbacks, 2);
    assert_eq!(
        graph
            .clip_playback(1, 9)
            .map(|playback| playback.playback_rate),
        Some(1.0),
        "the clip keeps the playback it already had"
    );
}

const CUT_PARENT_FRAMES: u64 = 800;
/// Drawn fades of 400 frames at each end of an 800-frame parent.
const DRAWN_FADES: ClipFade = ClipFade {
    fade_in_frames: Some(400),
    fade_out_frames: Some(400),
    micro_fade_frames: 0,
};

/// The frames a window of a constant parent prints, past its own end.
fn print_window(
    fade: ClipFade,
    parent_offset: u64,
    window_length: u64,
    closing_fade_frames: u64,
) -> Vec<f32> {
    let clip = TimelineClip::new(
        9,
        vec![0.5; CUT_PARENT_FRAMES as usize].into(),
        [].into(),
        placement(0, 0, window_length),
        ClipPlayback {
            gain: 1.0,
            fade,
            playback_rate: 1.0,
        },
    )
    .with_window(ClipWindow {
        parent_offset,
        parent_length: CUT_PARENT_FRAMES,
        closing_fade_frames,
    })
    .expect("the window sits inside its parent");
    let mut left = vec![0.0; CUT_PARENT_FRAMES as usize];
    let mut right = vec![0.0; CUT_PARENT_FRAMES as usize];
    clip.render_into(0, CUT_PARENT_FRAMES as usize, &mut left, &mut right);
    assert_eq!(left, right);
    left
}

/// `cut` sounds `parent`'s frames until the last `closing` of its
/// `length`, ramps them to zero over those, and is silent after.
fn assert_closes(cut: &[f32], parent: &[f32], length: usize, closing: usize) {
    let ramp_start = length - closing;
    assert_eq!(cut[..ramp_start], parent[..ramp_start]);
    for frame in ramp_start..length {
        let expected = parent[frame] * (length - frame) as f32 / closing as f32;
        assert!(
            (cut[frame] - expected).abs() < 1e-7,
            "frame {frame}: {} against {expected}",
            cut[frame]
        );
    }
    assert!(cut[length..].iter().all(|sample| *sample == 0.0));
}

#[test]
fn a_closing_fade_leaves_the_drawn_fades_of_the_parent_until_it_begins() {
    let parent = print_window(DRAWN_FADES, 0, CUT_PARENT_FRAMES, 0);
    assert_eq!((parent[200], parent[400], parent[600]), (0.25, 0.5, 0.25));
    // Inside the drawn fade-out, inside the drawn fade-in, and late in
    // the fade-out.
    for length in [600, 300, 700] {
        let cut = print_window(DRAWN_FADES, 0, length as u64, 144);
        assert_closes(&cut, &parent, length, 144);
        assert!(cut[length - 1] < 0.005, "{length}: {}", cut[length - 1]);
    }
}

#[test]
fn a_closing_fade_closes_a_clip_with_no_fades_of_its_own() {
    let parent = print_window(ClipFade::NONE, 0, CUT_PARENT_FRAMES, 0);

    let cut = print_window(ClipFade::NONE, 0, 600, 144);

    assert_eq!(cut[455], 0.5);
    assert_closes(&cut, &parent, 600, 144);
}

#[test]
fn a_closing_fade_longer_than_its_window_is_held_to_the_window() {
    let parent = print_window(ClipFade::NONE, 0, CUT_PARENT_FRAMES, 0);

    let cut = print_window(ClipFade::NONE, 0, 96, 144);

    assert_eq!(cut[0], 0.5);
    assert_closes(&cut, &parent, 96, 96);
}

#[test]
fn a_closing_fade_ends_at_the_windows_end_wherever_the_window_starts_in_its_parent() {
    let cut = print_window(ClipFade::NONE, 100, 500, 50);

    assert_eq!(cut[449], 0.5);
    assert_eq!(cut[475], 0.25);
    assert_eq!(cut[500], 0.0);
}

#[test]
fn a_window_without_a_closing_fade_sounds_the_parents_frames_unchanged() {
    let parent = print_window(DRAWN_FADES, 0, CUT_PARENT_FRAMES, 0);

    let cut = print_window(DRAWN_FADES, 0, 600, 0);

    assert_eq!(cut[..600], parent[..600]);
    assert!(cut[600..].iter().all(|sample| *sample == 0.0));
}

#[test]
fn fractional_clip_fade_interval_validates_its_wire_values() {
    let crossing = ClipFadeInterval::new(-0.5, 3.5, 0.0, 1.0).unwrap();
    assert_eq!(
        crossing,
        ClipFadeInterval::new(-0.5, 3.5, 0.0, 1.0).unwrap()
    );
    assert_ne!(
        crossing,
        ClipFadeInterval::new(-0.5, 3.5, 0.0, 0.5).unwrap()
    );
    for (start, end, start_gain, end_gain) in [
        (f64::NAN, 1.0, 0.0, 1.0),
        (0.0, f64::INFINITY, 0.0, 1.0),
        (1.0, 1.0, 0.0, 1.0),
        (2.0, 1.0, 0.0, 1.0),
        (-9_007_199_254_740_994.0, 1.0, 0.0, 1.0),
        (0.0, 1.0, f32::NAN, 1.0),
        (0.0, 1.0, 0.0, 1.01),
    ] {
        assert!(ClipFadeInterval::new(start, end, start_gain, end_gain).is_none());
    }
}

#[test]
fn fractional_clip_fade_interval_holds_endpoints_and_keeps_legacy_opposite_edge() {
    let playback = ClipPlayback {
        gain: 1.0,
        fade: ClipFade {
            fade_in_frames: Some(0),
            fade_out_frames: Some(2),
            micro_fade_frames: 2,
        },
        playback_rate: 1.0,
    };
    let clip = TimelineClip::new(
        1,
        vec![1.0; 8].into(),
        [].into(),
        placement(0, 0, 8),
        playback,
    )
    .with_fade_intervals(ClipFadeInterval::new(1.5, 5.5, 0.0, 1.0), None);
    let mut left = [0.0; 8];
    let mut right = [0.0; 8];
    clip.render_into(0, 8, &mut left, &mut right);
    assert_eq!(left, [0.0, 0.0, 0.125, 0.375, 0.625, 0.875, 1.0, 0.5]);
    assert_eq!(right, left);
}

#[test]
fn fractional_clip_fade_interval_tail_keeps_legacy_head() {
    let playback = ClipPlayback::anti_click(1.0, 2);
    let clip = TimelineClip::new(
        1,
        vec![1.0; 8].into(),
        [].into(),
        placement(0, 0, 8),
        playback,
    )
    .with_fade_intervals(None, ClipFadeInterval::new(-0.5, 3.5, 1.0, 0.0));
    let mut left = [0.0; 8];
    let mut right = [0.0; 8];
    clip.render_into(0, 8, &mut left, &mut right);
    assert_eq!(left, [0.0, 0.3125, 0.375, 0.125, 0.0, 0.0, 0.0, 0.0]);
    assert_eq!(right, left);
}

#[test]
fn fractional_clip_fade_interval_windowed_and_resident_keep_parent_and_crop_gains() {
    let playback = ClipPlayback::at_gain(1.0);
    let place = placement(0, 0, 4);
    let window = ClipWindow {
        parent_offset: 2,
        parent_length: 8,
        closing_fade_frames: 2,
    };
    let crossing = ClipFadeInterval::new(1.5, 5.5, 0.0, 1.0).unwrap();
    let resident = TimelineClip::new(1, vec![1.0; 8].into(), [].into(), place, playback)
        .with_window(window)
        .unwrap()
        .with_fade_intervals(Some(crossing), None);
    let (windowed, mut reader) = TimelineClip::new_windowed(2, place, playback, 17, 8).unwrap();
    let mut windowed = windowed
        .with_window(window)
        .unwrap()
        .with_fade_intervals(Some(crossing), None);
    windowed.prime_windows(0, 4, LoopPass::Entry, 1);
    let request = reader.next_request().expect("requested PCM window");
    reader
        .complete(request, request.source_revision, |pcm| {
            pcm.fill([1.0, 1.0]);
            Ok(pcm.len())
        })
        .unwrap();
    let mut resident_left = [0.0; 4];
    let mut resident_right = [0.0; 4];
    resident.render_into(0, 4, &mut resident_left, &mut resident_right);
    let mut cached_left = [0.0; 4];
    let mut cached_right = [0.0; 4];
    windowed.render_on_span(
        0,
        4,
        LoopPass::Entry,
        1,
        &mut cached_left,
        &mut cached_right,
    );
    assert_eq!(resident_left, [0.125, 0.375, 0.625, 0.4375]);
    assert_eq!(resident_right, resident_left);
    assert_eq!(cached_left, resident_left);
    assert_eq!(cached_right, resident_left);
}
