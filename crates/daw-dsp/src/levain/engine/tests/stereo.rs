use super::support::*;

fn interleaved_stereo_sine(frames: u32, left_hz: f32, right_hz: f32) -> Vec<f32> {
    let mut data = Vec::with_capacity(frames as usize * 2);
    for frame in 0..frames {
        let t = frame as f32 / SAMPLE_RATE;
        let left = if left_hz > 0.0 {
            (std::f32::consts::TAU * left_hz * t).sin()
        } else {
            0.0
        };
        let right = if right_hz > 0.0 {
            (std::f32::consts::TAU * right_hz * t).sin()
        } else {
            0.0
        };
        data.push(left);
        data.push(right);
    }
    data
}

fn stereo_loop_zone(sample_id: u32, frames: u32) -> Zone {
    Zone {
        id: 0,
        key: KeyRange { lo: 0, hi: 127 },
        vel: VelRange { lo: 0, hi: 127 },
        articulation: 0,
        rr_pos: 0,
        rr_len: 1,
        mic: 0,
        is_release: false,
        sample: SampleRef {
            sample_id,
            root_key: 60,
            tune_cents: 0,
            start: 0,
            end: frames,
            loop_mode: LoopMode::Forward,
            loop_start: 0,
            loop_end: frames,
            loop_crossfade: 0,
        },
        amp_env: AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.2,
        },
        gain_db: 0.0,
    }
}

fn upload_chunked_sample(
    engine: &mut LevainEngine,
    data: &[f32],
    frames: u32,
    channels: u8,
) -> u32 {
    let sample_id = engine
        .begin_sample(frames, channels, SAMPLE_RATE)
        .expect("chunked sample should begin");
    let mut written = 0usize;
    while written < data.len() {
        let (ptr, window) = engine
            .sample_write_window(sample_id)
            .expect("write window should be open");
        assert!(window > 0, "write window must advance before seal");
        let count = window.min(data.len() - written);
        // SAFETY: `ptr` points to at least `window` spare floats reserved by
        // `begin_sample`, `data[written..]` has at least `count` floats, and
        // `count <= window`, so the write stays within the unaliased spare region.
        unsafe {
            std::ptr::copy_nonoverlapping(data[written..].as_ptr(), ptr, count);
        }
        // SAFETY: the copy above initialized `count` floats at `ptr`, and
        // `count <= window` with nothing touching the staged bank in between.
        let committed = unsafe { engine.commit_sample_frames(sample_id, count) };
        assert!(committed);
        written += count;
    }
    assert!(engine.seal_sample(sample_id), "chunked sample should seal");
    sample_id
}

fn build_stereo_engine(
    instrument_id: &str,
    data: Vec<f32>,
    frames: u32,
    channels: u8,
    chunked: bool,
) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("humanize", 0.0);
    engine.set_param("ensemble_timing", 0.0);
    engine.begin_sample_bank(instrument_id);
    let sample_id = if chunked {
        upload_chunked_sample(&mut engine, &data, frames, channels)
    } else {
        engine
            .add_sample(data, frames, channels, SAMPLE_RATE)
            .expect("test sample should fit the bank")
    };
    engine.add_zone(stereo_loop_zone(sample_id, frames));
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");
    assert!(engine.commit_sample_bank());
    engine
}

#[test]
fn stereo_sample_through_violin_realism_tone_and_mpe_slide_preserves_channels() {
    // 12,000 frames x 2 channels = 24,000 floats, crossing LEVAIN_SAMPLE_CHUNK_FLOATS
    // on the chunked upload path while remaining an exact whole-cycle multiple
    // of both 220 Hz and 660 Hz at 48 kHz.
    const FRAMES: u32 = 12_000;

    for chunked in [false, true] {
        let data = interleaved_stereo_sine(FRAMES, 220.0, 660.0);
        let mut engine = build_stereo_engine("violin-1", data, FRAMES, 2, chunked);
        engine.set_param("mic_0_pan", 0.0);
        engine.set_param("tone", 0.85);
        engine.note_on_with_channel(60, 100, 2);
        engine.note_expression(60, 2, 0.0, 0.0, 0.6);

        let (left, right) = render_stereo(&mut engine, 60);
        let left_window = &left[2_400..7_200];
        let right_window = &right[2_400..7_200];

        let l_220 = tone_amplitude(left_window, 220.0);
        let l_660 = tone_amplitude(left_window, 660.0);
        let r_220 = tone_amplitude(right_window, 220.0);
        let r_660 = tone_amplitude(right_window, 660.0);

        assert!(
            l_220 > 0.1 && l_220 > l_660 * 10.0,
            "chunked={chunked}: expected 220 Hz dominant on left, got l_220={l_220}, l_660={l_660}"
        );
        assert!(
            r_660 > 0.1 && r_660 > r_220 * 10.0,
            "chunked={chunked}: expected 660 Hz dominant on right, got r_660={r_660}, r_220={r_220}"
        );
    }
}

#[test]
fn l_only_and_r_only_stereo_samples_stay_isolated_on_marimba() {
    let l_only = interleaved_stereo_sine(SAMPLE_FRAMES, 220.0, 0.0);
    let mut engine_l = build_stereo_engine("marimba", l_only, SAMPLE_FRAMES, 2, false);
    engine_l.set_param("mic_0_pan", 0.0);
    engine_l.note_on(60, 100);
    let (left, right) = render_stereo(&mut engine_l, 20);
    assert!(rms(&left) > 0.1, "L-only sample must sound on left");
    assert_eq!(peak(&right), 0.0, "L-only sample must stay silent on right");

    let r_only = interleaved_stereo_sine(SAMPLE_FRAMES, 0.0, 660.0);
    let mut engine_r = build_stereo_engine("marimba", r_only, SAMPLE_FRAMES, 2, false);
    engine_r.set_param("mic_0_pan", 0.0);
    engine_r.note_on(60, 100);
    let (left, right) = render_stereo(&mut engine_r, 20);
    assert_eq!(peak(&left), 0.0, "R-only sample must stay silent on left");
    assert!(rms(&right) > 0.1, "R-only sample must sound on right");
}

#[test]
fn anticorrelated_stereo_sample_does_not_cancel_at_center_pan() {
    let mut data = Vec::with_capacity(SAMPLE_FRAMES as usize * 2);
    for frame in 0..SAMPLE_FRAMES {
        let s = (std::f32::consts::TAU * 220.0 * frame as f32 / SAMPLE_RATE).sin();
        data.push(s);
        data.push(-s);
    }
    let mut engine = build_stereo_engine("marimba", data, SAMPLE_FRAMES, 2, false);
    engine.set_param("mic_0_pan", 0.0);
    engine.note_on(60, 100);

    let (left, right) = render_stereo(&mut engine, 20);
    assert!(rms(&left[1024..]) > 0.1, "left collapsed to silence");
    assert!(rms(&right[1024..]) > 0.1, "right collapsed to silence");
    for (idx, (&l, &r)) in left.iter().zip(right.iter()).enumerate() {
        assert!(
            (l + r).abs() < 1e-6,
            "sample {idx} lost anti-correlation: l={l}, r={r}"
        );
    }
}

#[test]
fn panning_stereo_sample_hard_left_or_right_isolates_that_channel() {
    let data = interleaved_stereo_sine(SAMPLE_FRAMES, 220.0, 660.0);
    let mut engine_l = build_stereo_engine("marimba", data.clone(), SAMPLE_FRAMES, 2, false);
    engine_l.set_param("mic_0_pan", -1.0);
    engine_l.note_on(60, 100);
    let (left, right) = render_stereo(&mut engine_l, 60);
    assert!(tone_amplitude(&left[2_400..7_200], 220.0) > 0.1);
    assert!(
        tone_amplitude(&left[2_400..7_200], 660.0) < 1e-5,
        "hard-left pan must not sum right into left"
    );
    assert_eq!(peak(&right), 0.0);

    let mut engine_r = build_stereo_engine("marimba", data, SAMPLE_FRAMES, 2, false);
    engine_r.set_param("mic_0_pan", 1.0);
    engine_r.note_on(60, 100);
    let (left, right) = render_stereo(&mut engine_r, 60);
    assert_eq!(peak(&left), 0.0);
    assert!(tone_amplitude(&right[2_400..7_200], 660.0) > 0.1);
    assert!(
        tone_amplitude(&right[2_400..7_200], 220.0) < 1e-5,
        "hard-right pan must not sum left into right"
    );
}

#[test]
fn mono_sample_at_center_pan_renders_identical_left_and_right() {
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (std::f32::consts::TAU * 220.0 * frame as f32 / SAMPLE_RATE).sin())
        .collect();
    let mut engine = build_stereo_engine("violin-1", data, SAMPLE_FRAMES, 1, false);
    engine.set_param("mic_0_pan", 0.0);
    engine.set_param("tone", 0.85);
    engine.note_on_with_channel(60, 100, 2);
    engine.note_expression(60, 2, 0.0, 0.0, 0.6);

    let (left, right) = render_stereo(&mut engine, 20);
    assert!(rms(&left) > 0.1);
    assert_eq!(
        left, right,
        "mono sample at center pan must render identical L and R"
    );
}
