//! Sectioned output: a retained sectioned render prints the same samples as the
//! one-shot render, across a section boundary and across held instrument notes.

use super::support::*;
use super::*;

/// The impulse the sectioned tests put just before one section boundary, and
/// the programme length that carries the effect's echo into the next section.
const SECTIONED_IMPULSE_FRAME: usize = OFFLINE_SECTION_FRAMES - 128;
const SECTIONED_EFFECT_FRAMES: usize = OFFLINE_SECTION_FRAMES + 4_096;

/// A stateful hosted effect whose impulse lands late in the first section and
/// whose echo lands in the second prints sample-for-sample what the one-shot
/// render prints, for both the untrimmed and the compensation-trimmed head.
fn a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-effect-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    // A stereo-distinct impulse, so the right channel cannot pass by copying
    // the left: the effect's per-channel law must print each independently.
    {
        let mut samples = state.timeline_samples.lock().expect("samples");
        samples.insert(
            "sectioned-stereo-impulse".to_string(),
            TimelineSample {
                left: vec![1.0, 0.0, 0.0, 0.0].into(),
                right: vec![-0.5, 0.0, 0.0, 0.0].into(),
                sample_rate: EXPORT_RATE as f32,
            },
        );
    }
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        clip("t1", "sectioned-stereo-impulse", SECTIONED_IMPULSE_FRAME, 4),
    ]);

    // What the impulse track must print in each channel, before and after a
    // trimmed head. The fixture's effect is per-channel: y[n] = g*(x[n-L] +
    // 0.5*x[n-L-E]), so the right impulse's -0.5 is the analytic expectation.
    let mut dry_left = vec![0.0f32; SECTIONED_EFFECT_FRAMES + LATENCY_FRAMES];
    let mut dry_right = vec![0.0f32; SECTIONED_EFFECT_FRAMES + LATENCY_FRAMES];
    dry_left[SECTIONED_IMPULSE_FRAME] = 1.0;
    dry_right[SECTIONED_IMPULSE_FRAME] = -0.5;
    let raw_left = through_the_effect(&dry_left, |_| LIVE_GAIN as f32);
    let raw_right = through_the_effect(&dry_right, |_| LIVE_GAIN as f32);
    const {
        assert!(
            SECTIONED_IMPULSE_FRAME + LATENCY_FRAMES + ECHO_FRAMES > OFFLINE_SECTION_FRAMES,
            "the echo must land in the next section"
        );
    };

    for head in [
        OfflineRenderHead::EngineFrameZero,
        OfflineRenderHead::MasterCompensationTrimmed,
    ] {
        let label = match head {
            OfflineRenderHead::EngineFrameZero => "untrimmed",
            OfflineRenderHead::MasterCompensationTrimmed => "trimmed",
        };
        let (one_left, one_right) = render_frames_stereo_from(
            batch_json.clone(),
            SECTIONED_EFFECT_FRAMES as u32,
            head,
            &state,
            &ui,
            &seams,
            None,
        )
        .expect("the one-shot print renders");
        let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
            batch_json.clone(),
            SECTIONED_EFFECT_FRAMES as u32,
            head,
            &state,
            &ui,
            &seams,
            &sectioned_render_id(label),
        )
        .expect("the sectioned print renders");

        assert_eq!(sectioned_left.len(), SECTIONED_EFFECT_FRAMES);
        assert_eq!(sectioned_right.len(), SECTIONED_EFFECT_FRAMES);
        assert_frames_equal(&sectioned_left, &one_left);
        assert_frames_equal(&sectioned_right, &one_right);
        let expected_left = match head {
            OfflineRenderHead::EngineFrameZero => &raw_left[..SECTIONED_EFFECT_FRAMES],
            OfflineRenderHead::MasterCompensationTrimmed => {
                &raw_left[LATENCY_FRAMES..LATENCY_FRAMES + SECTIONED_EFFECT_FRAMES]
            }
        };
        let expected_right = match head {
            OfflineRenderHead::EngineFrameZero => &raw_right[..SECTIONED_EFFECT_FRAMES],
            OfflineRenderHead::MasterCompensationTrimmed => {
                &raw_right[LATENCY_FRAMES..LATENCY_FRAMES + SECTIONED_EFFECT_FRAMES]
            }
        };
        assert_frames_equal(&sectioned_left, expected_left);
        assert_frames_equal(&sectioned_right, expected_right);
    }
}

#[test]
fn a_sectioned_clap_hosted_effect_print_matches_the_one_shot_across_the_boundary() {
    a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_hosted_effect_print_matches_the_one_shot_across_the_boundary() {
    a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(Format::Vst3);
}

/// A hosted instrument's held note sounds at its exact level through a section
/// boundary, prints what the one-shot prints, and stops at its note-off in the
/// second section.
fn a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-instrument-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    const NOTE_ON: usize = 1_024;
    const NOTE_OFF: usize = OFFLINE_SECTION_FRAMES + 2_048;
    const FRAMES: usize = OFFLINE_SECTION_FRAMES + 4_096;
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(vec![
            note(NOTE_ON, 60, 127, true),
            note(NOTE_OFF, 60, 127, false),
        ]),
    ]);

    let (one_left, one_right) = render_frames_stereo_from(
        batch_json.clone(),
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the one-shot print renders");
    let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
        batch_json,
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &sectioned_render_id("instrument"),
    )
    .expect("the sectioned print renders");

    assert_frames_equal(&sectioned_left, &one_left);
    assert_frames_equal(&sectioned_right, &one_right);
    let mut expected = vec![0.0f32; FRAMES];
    expected[NOTE_ON..NOTE_OFF].fill(instrument_level(format, 127));
    assert_frames_equal(&sectioned_left, &expected);
    assert_frames_equal(&sectioned_right, &expected);
    assert_ne!(
        sectioned_left[OFFLINE_SECTION_FRAMES], 0.0,
        "the held note sounds across the section boundary"
    );
}

#[test]
fn a_sectioned_clap_hosted_instrument_print_holds_a_note_across_the_boundary() {
    a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_hosted_instrument_print_holds_a_note_across_the_boundary() {
    a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(Format::Vst3);
}

/// A hosted instrument holding one note across four full sections and into a
/// fifth: the note-on is inside the first section, the note-off inside the
/// fifth, so every pull continues the same held state and prints the same
/// level in both channels as one-shot.
fn a_sectioned_hosted_instrument_holds_a_note_across_four_sections_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-instrument-four-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    const NOTE_ON: usize = 1_024;
    const NOTE_OFF: usize = OFFLINE_SECTION_FRAMES * 4 + 2_048;
    const FRAMES: usize = OFFLINE_SECTION_FRAMES * 4 + 4_096;
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(vec![
            note(NOTE_ON, 60, 127, true),
            note(NOTE_OFF, 60, 127, false),
        ]),
    ]);

    let (one_left, one_right) = render_frames_stereo_from(
        batch_json.clone(),
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the one-shot print renders");
    let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
        batch_json,
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &sectioned_render_id("instrument-four"),
    )
    .expect("the four-section print renders");

    assert_frames_equal(&sectioned_left, &one_left);
    assert_frames_equal(&sectioned_right, &one_right);
    let mut expected = vec![0.0f32; FRAMES];
    expected[NOTE_ON..NOTE_OFF].fill(instrument_level(format, 127));
    assert_frames_equal(&sectioned_left, &expected);
    assert_frames_equal(&sectioned_right, &expected);
    for section in 1..=4 {
        assert_ne!(
            sectioned_left[OFFLINE_SECTION_FRAMES * section],
            0.0,
            "the held note sounds into section {}",
            section + 1
        );
    }
}

#[test]
fn a_sectioned_clap_instrument_holds_a_note_across_four_sections() {
    a_sectioned_hosted_instrument_holds_a_note_across_four_sections_in(Format::Clap);
}
