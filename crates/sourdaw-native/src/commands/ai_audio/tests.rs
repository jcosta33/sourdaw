use super::*;

fn request(samples: Vec<f32>, sample_rate: u32, strength: f64) -> DenoisePcm {
    DenoisePcm {
        samples,
        sample_rate,
        channels: 1,
        strength,
    }
}

/// An arbitrary buffer with material well below any plausible threshold:
/// a quiet "noise" head followed by louder content, signs mixed.
fn arbitrary_buffer() -> Vec<f32> {
    (0..4096)
        .map(|i| {
            let quiet = 0.01 * ((i % 7) as f32 - 3.0);
            let loud = 0.8 * ((i % 5) as f32 - 2.0);
            if i < 2048 {
                quiet
            } else {
                quiet + loud
            }
        })
        .collect()
}

/// Strength 0 must pass every sample through bit-exact: a curve that
/// multiplied sub-threshold samples below unity would attenuate quiet
/// material instead of passing the dry signal.
#[test]
fn strength_zero_is_a_bit_exact_pass_through() {
    let input = arbitrary_buffer();
    let result = denoise_audio_blocking(request(input.clone(), 48_000, 0.0)).unwrap();
    assert_eq!(result.samples.len(), input.len());
    for (out, original) in result.samples.iter().zip(input.iter()) {
        assert_eq!(out.to_bits(), original.to_bits());
    }
}

/// A clip shorter than the 0.5 s analysis window must average over the
/// samples that exist; dividing by the nominal window length would
/// underestimate the floor. 1 000 samples at constant ±0.5 have a true
/// mean power of 0.25, i.e. a floor of exactly 10·log10(0.25) dB.
#[test]
fn short_clip_noise_floor_matches_the_true_power_of_what_was_summed() {
    let samples: Vec<f32> = (0..1000)
        .map(|i| if i % 2 == 0 { 0.5 } else { -0.5 })
        .collect();
    let result = denoise_audio_blocking(request(samples, 48_000, 0.0)).unwrap();
    let expected_db = 10.0 * 0.25_f64.log10();
    assert!(
        (result.noise_floor_db - expected_db).abs() < 1e-9,
        "noise_floor_db = {}, expected {}",
        result.noise_floor_db,
        expected_db
    );
}

#[test]
fn estimate_noise_power_averages_over_the_samples_actually_summed() {
    // Shorter than the window: mean over the 4 real samples, not the
    // nominal 23 552-sample window at 48 kHz.
    let power = estimate_noise_power(&[0.5, -0.5, 0.5, -0.5], 48_000, 1);
    assert!((power - 0.25).abs() < 1e-9);
    // Longer than the window: only the window is summed and divided by.
    let long: Vec<f32> = vec![0.5; 30_000];
    let power = estimate_noise_power(&long, 48_000, 1);
    assert!((power - 0.25).abs() < 1e-9);
}

/// Pin the curve at a mid strength so it cannot drift silently.
/// `0.5^2.5 = 1 / (4 * sqrt(2))`.
#[test]
fn expander_gain_is_pinned_at_mid_strength() {
    assert_eq!(expander_gain(0.0, 0.5), 0.0);
    assert!((expander_gain(0.5, 0.5) - 0.176_776_7).abs() < 1e-6);
    assert_eq!(expander_gain(1.0, 0.5), 1.0);
}

/// Pin the shipped-strength depth: every call site passes strength 0.7,
/// and material at the estimated noise floor sits at
/// `ratio = 1 / sqrt(1 + 3 * 0.7)`. The curve must attenuate it by
/// about −17.2 dB — a gate depth that is audible as a denoise.
#[test]
fn shipped_strength_depth_at_the_noise_floor_is_pinned() {
    let noise_floor_ratio = 1.0 / (1.0_f32 + 3.0 * 0.7).sqrt();
    let gain_db = 20.0 * expander_gain(noise_floor_ratio, 0.7).log10();
    assert!(
        (gain_db - (-17.19)).abs() < 0.05,
        "noise-floor gain at strength 0.7 = {gain_db} dB, expected about -17.19 dB"
    );
}

/// The curve must meet unity at ratio 1 for every strength and be monotone
/// in both arguments.
#[test]
fn expander_gain_is_continuous_at_the_threshold_and_monotone() {
    for i in 0..=10 {
        let strength = i as f32 / 10.0;
        assert_eq!(expander_gain(1.0, strength), 1.0);
    }
    // Non-decreasing in ratio at fixed strength.
    let mut previous = expander_gain(0.0, 0.7);
    for i in 1..=100 {
        let gain = expander_gain(i as f32 / 100.0, 0.7);
        assert!(gain >= previous);
        previous = gain;
    }
    // Non-increasing in strength at fixed ratio.
    let mut previous = expander_gain(0.3, 0.0);
    for i in 1..=100 {
        let gain = expander_gain(0.3, i as f32 / 100.0);
        assert!(gain <= previous);
        previous = gain;
    }
    // Silence stays silence at full strength; no residual gain floor.
    assert_eq!(expander_gain(0.0, 1.0), 0.0);
}

/// A digitally silent clip comes back silent at any strength: the
/// threshold is 0 and `envelope < threshold` never admits a sample.
#[test]
fn digital_silence_stays_silent_at_full_strength() {
    let result = denoise_audio_blocking(request(vec![0.0; 2048], 48_000, 1.0)).unwrap();
    assert!(result.samples.iter().all(|s| *s == 0.0));
}

/// Amplitude of the tone at `frequency` over a window holding an
/// integer number of its cycles.
fn tone_amplitude(samples: &[f32], sample_rate: f64, frequency: f64) -> f64 {
    let mut real = 0.0_f64;
    let mut imaginary = 0.0_f64;
    for (index, sample) in samples.iter().enumerate() {
        let phase = 2.0 * std::f64::consts::PI * frequency * index as f64 / sample_rate;
        real += *sample as f64 * phase.cos();
        imaginary += *sample as f64 * phase.sin();
    }
    2.0 * real.hypot(imaginary) / samples.len() as f64
}

/// A sub-threshold sine is attenuated with low harmonic distortion: the
/// gain must ride the smoothed envelope, not the instantaneous `|x|`.
#[test]
fn sub_threshold_sine_is_attenuated_not_distorted() {
    let sample_rate = 48_000_u32;
    let frequency = 480.0_f64;
    let amplitude = 0.1_f32;
    let samples: Vec<f32> = (0..48_000)
        .map(|i| {
            amplitude
                * (2.0 * std::f64::consts::PI * frequency * i as f64 / sample_rate as f64).sin()
                    as f32
        })
        .collect();

    // The clip is its own noise estimate: threshold = rms * sqrt(3.1),
    // so the whole sine sits below the threshold at strength 0.7.
    let result = denoise_audio_blocking(request(samples, sample_rate, 0.7)).unwrap();

    // Analyze the second half only: past the follower's settling and an
    // integer 240 cycles of the fundamental.
    let window = &result.samples[24_000..48_000];
    let fundamental = tone_amplitude(window, sample_rate as f64, frequency);
    let mut harmonic_power = 0.0_f64;
    for harmonic in 2..=5 {
        let level = tone_amplitude(window, sample_rate as f64, frequency * harmonic as f64);
        harmonic_power += level * level;
    }
    let thd = harmonic_power.sqrt() / fundamental;

    assert!(
        thd < 0.05,
        "THD of a sub-threshold sine = {:.4} ({:.1}%), must stay under 5%",
        thd,
        thd * 100.0
    );
    // The expander still works: the tone is well below unity but not
    // gated to nothing (envelope rides near the peak, above the floor
    // RMS, so the depth here is shallower than the noise-floor pin).
    assert!(
        fundamental < 0.6 * amplitude as f64 && fundamental > 0.1 * amplitude as f64,
        "fundamental after denoise = {fundamental}"
    );
}

/// Full-path depth pin, mirrored sample-for-sample by the browser
/// fallback: a constant-level ±0.01 clip is its own noise floor, the
/// envelope settles at 0.01, and the steady-state gain at strength 0.7 is
/// `(1 / sqrt(3.1))^3.5 ≈ 0.1382` (−17.2 dB).
#[test]
fn steady_state_depth_at_the_noise_floor_matches_the_pin_through_the_full_path() {
    let samples: Vec<f32> = (0..4800)
        .map(|i| if i % 2 == 0 { 0.01 } else { -0.01 })
        .collect();
    let result = denoise_audio_blocking(request(samples, 48_000, 0.7)).unwrap();
    let tail = result.samples[4799].abs();
    let expected = 0.01 * 0.138_16_f32;
    assert!(
        (tail - expected).abs() < 0.02 * expected,
        "steady-state output level = {tail}, expected about {expected}"
    );
}

/// The async command is a `spawn_blocking` wrapper around the same body.
#[tokio::test]
async fn async_command_matches_the_blocking_body() {
    let input = arbitrary_buffer();
    let from_command = denoise_audio(
        DenoiseRequest {
            sample_rate: 48_000,
            channels: 1,
            strength: 0.6,
        },
        encode_denoise_pcm(&input),
    )
    .await
    .unwrap();
    let from_body = denoise_audio_blocking(request(input, 48_000, 0.6)).unwrap();
    assert_eq!(from_command.samples, encode_denoise_pcm(&from_body.samples));
    assert_eq!(from_command.noise_floor_db, from_body.noise_floor_db);
}

#[test]
fn denoise_frame_ceiling_preserves_stereo_duration() {
    let stereo_frames = MAX_DENOISE_FRAMES / 2 + 1;
    assert_eq!(
        denoise_pcm_frame_count(stereo_frames * 2 * BYTES_PER_SAMPLE, 2).unwrap(),
        stereo_frames
    );

    for channels in [1, 2] {
        let byte_len = (MAX_DENOISE_FRAMES + 1) * channels * BYTES_PER_SAMPLE;
        let error = denoise_pcm_frame_count(byte_len, channels as u32)
            .expect_err("frames above the ceiling must be rejected");
        assert!(matches!(
            error,
            DenoiseError::FrameCeilingExceeded { frames } if frames == MAX_DENOISE_FRAMES + 1
        ));
        assert_eq!(
            error.to_string(),
            "Denoise clip length 28800001 frames exceeds the 28800000-frame ceiling"
        );
    }
}

#[test]
fn denoise_pcm_round_trip_is_little_endian() {
    let bytes = [0_u8, 0, 0x80, 0x3f, 0, 0, 0x80, 0xbf];
    let decoded = decode_denoise_pcm(&bytes, 1).unwrap();
    assert_eq!(decoded, vec![1.0, -1.0]);
    assert_eq!(encode_denoise_pcm(&decoded), bytes);
}

#[tokio::test]
async fn unaligned_payload_is_a_command_error() {
    let error = denoise_audio(
        DenoiseRequest {
            sample_rate: 48_000,
            channels: 1,
            strength: 0.0,
        },
        vec![0, 1, 2],
    )
    .await
    .expect_err("unaligned bytes must be a command error");
    assert_eq!(
        error,
        "Denoise PCM byte length 3 is not a whole number of f32 samples"
    );
    assert_eq!(
        denoise_pcm_sample_count(3).expect_err("the napi pre-check refuses the same bytes"),
        error
    );
}

#[test]
fn stereo_denoise_preserves_distinct_channel_planes() {
    let left = vec![0.01, -0.02, 0.03, -0.04];
    let right = vec![0.4, 0.3, -0.2, -0.1];
    let samples = [left.clone(), right.clone()].concat();
    let result = denoise_audio_blocking(DenoisePcm {
        samples,
        sample_rate: 48_000,
        channels: 2,
        strength: 0.0,
    })
    .unwrap();

    assert_eq!(&result.samples[..left.len()], left);
    assert_eq!(&result.samples[left.len()..], right);
}

#[test]
fn stereo_noise_floor_is_shared_across_both_channel_window_heads() {
    let sample_rate = 48_000;
    let hop = 1024;
    let counted_frames = (sample_rate as f64 * 0.5 / hop as f64) as usize * hop;
    let frames = 30_000;
    let mut left = vec![0.01_f32; frames];
    left[counted_frames..].fill(0.9);
    let mut right = vec![1.0_f32; frames];
    right[counted_frames..].fill(0.2);
    let samples = [left.clone(), right.clone()].concat();
    let result = denoise_audio_blocking(DenoisePcm {
        samples,
        sample_rate,
        channels: 2,
        strength: 0.0,
    })
    .unwrap();
    let summed_power: f64 = left[..counted_frames]
        .iter()
        .chain(&right[..counted_frames])
        .map(|sample| (*sample as f64).powi(2))
        .sum();
    let expected_power = summed_power / (counted_frames * 2) as f64;
    let expected_db = 10.0 * expected_power.log10();

    assert!(
        (result.noise_floor_db - expected_db).abs() < 1e-9,
        "noise_floor_db = {}, expected {expected_db}",
        result.noise_floor_db
    );
}

#[test]
fn stereo_channels_use_independent_envelopes() {
    let channel: Vec<f32> = (0..4800)
        .map(|index| if index % 2 == 0 { 0.01 } else { -0.01 })
        .collect();
    let result = denoise_audio_blocking(DenoisePcm {
        samples: [channel.clone(), channel.clone()].concat(),
        sample_rate: 48_000,
        channels: 2,
        strength: 0.7,
    })
    .unwrap();

    assert_eq!(
        &result.samples[..channel.len()],
        &result.samples[channel.len()..]
    );
}

#[tokio::test]
async fn channel_count_must_divide_the_sample_count() {
    let error = denoise_audio(
        DenoiseRequest {
            sample_rate: 48_000,
            channels: 2,
            strength: 0.0,
        },
        encode_denoise_pcm(&[0.1, 0.2, 0.3]),
    )
    .await
    .expect_err("odd stereo sample count must be a command error");

    assert_eq!(
        error,
        "Denoise sample count 3 must be divisible by channel count 2"
    );
}

#[tokio::test]
async fn zero_channels_is_a_command_error() {
    let error = denoise_audio(
        DenoiseRequest {
            sample_rate: 48_000,
            channels: 0,
            strength: 0.0,
        },
        encode_denoise_pcm(&[0.1, 0.2]),
    )
    .await
    .expect_err("zero channels must be a command error");

    assert_eq!(error, "Denoise channel count must be at least 1");
}
