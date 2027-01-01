use super::super::resample::resample_interleaved;

#[test]
fn resample_interleaved_keeps_channel_identity() {
    const FRAMES: usize = 4_410;
    let mut input = vec![0.0_f32; FRAMES * 2];
    for frame in 0..FRAMES {
        input[frame * 2] = frame as f32 / FRAMES as f32;
    }

    let (converted, frames) =
        resample_interleaved(&input, 2, 44_100, 48_000).expect("the conversion runs");

    assert_eq!(
        frames as usize,
        (FRAMES as f64 * 48_000.0 / 44_100.0).round() as usize,
        "the conversion answered a frame count the loop-point scaling would disagree with"
    );
    assert_eq!(converted.len(), frames as usize * 2);
    assert!(
        converted
            .iter()
            .skip(1)
            .step_by(2)
            .all(|sample| *sample == 0.0),
        "the silent right channel picked up material, so the channels were crossed"
    );
    let left: Vec<f32> = converted.iter().step_by(2).copied().collect();
    let middle = &left[left.len() / 20..left.len() - left.len() / 20];
    assert!(
        middle.windows(2).all(|pair| pair[1] >= pair[0]),
        "the converted ramp is not monotonic, so the left channel is not the ramp it was"
    );
}

/// The rates the startup-delay case authors at and converts to, and how
/// long its material stays silent before it opens.
const TRIM_SOURCE_RATE: u32 = 44_100;
const TRIM_TARGET_RATE: u32 = 48_000;
const TRIM_ONSET_FRAMES: usize = 200;
/// What counts as material rather than the floor around it.
const AUDIBLE: f32 = 0.01;

/// `frames` of mono material at [`TRIM_SOURCE_RATE`]: silence until
/// [`TRIM_ONSET_FRAMES`], then a 440 Hz tone opening over a 5 ms fade.
///
/// The tone starts at its own peak so the fade alone decides when the
/// material clears [`AUDIBLE`]. Starting it at a zero crossing would put
/// the onset several frames past the silence for a reason that has nothing
/// to do with the conversion, and this case is about where the onset moves.
fn delayed_onset(frames: usize) -> Vec<f32> {
    let fade = (TRIM_SOURCE_RATE as f32 * 0.005) as usize;
    (0..frames)
        .map(|frame| {
            if frame < TRIM_ONSET_FRAMES {
                return 0.0;
            }
            let voiced = frame - TRIM_ONSET_FRAMES;
            let phase = std::f32::consts::TAU * 440.0 * (voiced as f32) / (TRIM_SOURCE_RATE as f32);
            phase.cos() * (voiced as f32 / fade as f32).min(1.0)
        })
        .collect()
}

/// The first frame of `samples` that clears [`AUDIBLE`].
fn onset(samples: &[f32]) -> usize {
    samples
        .iter()
        .position(|sample| sample.abs() > AUDIBLE)
        .expect("the material becomes audible somewhere")
}

fn converted_frames_for(frames: usize) -> usize {
    (frames as f64 * f64::from(TRIM_TARGET_RATE) / f64::from(TRIM_SOURCE_RATE)).round() as usize
}

/// A conversion trims the resampler's startup delay at every clip length,
/// so material keeps its place in time.
///
/// 700 frames is shorter than the resampler's 1024-frame chunk and 4096 is
/// several of them. The crate's own `process_all_into_buffer` trims the
/// delay only inside its whole-chunk loop, so the short clip is the one
/// that comes back with the interpolator's warm-up at its head — and, once
/// the caller cuts it to the frame count the loop points are scaled by,
/// with exactly that much real material missing off its tail.
#[test]
fn a_conversion_trims_the_startup_delay_at_every_clip_length() {
    for frames in [700_usize, 4_096] {
        let material = delayed_onset(frames);
        assert!(
            onset(&material).abs_diff(TRIM_ONSET_FRAMES) <= 4,
            "the fixture's own onset is frame {}, not the {TRIM_ONSET_FRAMES} the case \
                 measures the shift against",
            onset(&material)
        );

        let (converted, converted_frames) =
            resample_interleaved(&material, 1, TRIM_SOURCE_RATE, TRIM_TARGET_RATE)
                .expect("the conversion runs");

        let expected_frames = converted_frames_for(frames);
        assert_eq!(
            converted_frames as usize, expected_frames,
            "a {frames}-frame clip answered a frame count the loop-point scaling disagrees with"
        );
        assert_eq!(converted.len(), expected_frames);

        let expected_onset = converted_frames_for(TRIM_ONSET_FRAMES);
        assert!(
            onset(&converted).abs_diff(expected_onset) <= 4,
            "a {frames}-frame clip converted with its onset at frame {}, not the \
                 {expected_onset} its place in time puts it at: the startup delay was not trimmed",
            onset(&converted)
        );
    }
}
