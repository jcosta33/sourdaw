//! True dual-channel stereo filtering for Fermenter unison and granular voices.
//!
//! Previously `Voice::render` summed stereo oscillator channels to mono before
//! running a single filter instance, then multiplied the filtered mono signal
//! by the unfiltered pre-filter L/R amplitude ratio (`|osc_l| / (|osc_l| +
//! |osc_r|)`). That division/multiplication acted as an unfiltered AM ring
//! modulator whenever L and R crossed zero asynchronously, generating >5 kHz
//! intermodulation fizz even under a 400 Hz low-pass filter.
//!
//! Stereo oscillator branches (`unison_voices > 1` and granular) now run
//! independent left and right filter banks so the filtered pair preserves its
//! stereo image without post-filter amplitude re-balancing.

use daw_dsp::fermenter::FermenterInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
/// Decay the default smoothed `reverb_mix` (0.2) below the 0.001 bypass floor
/// and settle smoothed `cutoff` / `resonance` before measuring.
const WARMUP_BLOCKS: usize = 512;
const ANALYSIS_BLOCKS: usize = 32;
const FFT_SIZE: usize = ANALYSIS_BLOCKS * BLOCK;

const NOTE_A2: u8 = 45;
const VELOCITY: u8 = 127;

struct Stereo {
    left: Vec<f32>,
    right: Vec<f32>,
}

fn configure_bare_fermenter(instance: &mut FermenterInstance) {
    instance.set_param("osc_level", 0.8);
    instance.set_param("osc_coarse", 0.0);
    instance.set_param("osc_fine", 0.0);
    instance.set_param("osc_waveform", 1.0);
    instance.set_param("engine", 0.0);
    instance.set_param("unison_voices", 1.0);
    instance.set_param("unison_detune", 0.0);
    instance.set_param("unison_spread", 0.5);
    instance.set_param("noise_level", 0.0);
    instance.set_param("drift", 0.0);
    instance.set_param("voice_drive", 0.0);
    instance.set_param("filter_drive", 0.0);
    instance.set_param("filter_model", 0.0);
    instance.set_param("filter_mode", 0.0);
    instance.set_param("filter_keytrack", 0.0);
    instance.set_param("mod_env_to_filter", 0.0);
    instance.set_param("mod_lfo_to_pitch", 0.0);
    instance.set_param("lfo_filter_amount", 0.0);
    instance.set_param("mseg_to_filter", 0.0);
    instance.set_param("seq_to_pitch", 0.0);
    instance.set_param("chaos_amount", 0.0);
    instance.set_param("warp_amount", 0.0);
    instance.set_param("audio_mod_depth", 0.0);

    instance.set_param("amp_attack", 0.001);
    instance.set_param("amp_decay", 5.0);
    instance.set_param("amp_sustain", 1.0);
    instance.set_param("amp_release", 5.0);

    instance.set_param("dist_mix", 0.0);
    instance.set_param("comp_mix", 0.0);
    instance.set_param("delay_mix", 0.0);
    instance.set_param("chorus_mix", 0.0);
    instance.set_param("phaser_mix", 0.0);
    instance.set_param("reverb_mix", 0.0);
    instance.set_param("eq_low_gain", 0.0);
    instance.set_param("eq_mid_gain", 0.0);
    instance.set_param("eq_high_gain", 0.0);
    instance.set_param("master_gain", 1.0);
    instance.set_param("stereo_width", 1.0);
    instance.set_param("layer_pan", 0.0);
}

fn render_blocks(instance: &mut FermenterInstance, blocks: usize) -> Stereo {
    let mut stereo = Stereo {
        left: Vec::with_capacity(blocks * BLOCK),
        right: Vec::with_capacity(blocks * BLOCK),
    };
    for _ in 0..blocks {
        let left_ptr = instance.process(BLOCK as u32);
        let right_ptr = instance.get_right_ptr();
        // SAFETY: `process` renders into `left_buf` sized at
        // `FERMENTER_BLOCK_FRAMES` (128) floats in `FermenterInstance::new`,
        // which matches `BLOCK`, and nothing mutates the instance during the read.
        let left = unsafe { std::slice::from_raw_parts(left_ptr, BLOCK) };
        // SAFETY: `get_right_ptr` returns `right_buf`, allocated at
        // `FERMENTER_BLOCK_FRAMES` (128) floats in `FermenterInstance::new` and
        // populated by `process` above.
        let right = unsafe { std::slice::from_raw_parts(right_ptr, BLOCK) };
        stereo.left.extend_from_slice(left);
        stereo.right.extend_from_slice(right);
    }
    stereo
}

fn assert_all_finite(samples: &[f32], channel: &str) {
    for (idx, sample) in samples.iter().enumerate() {
        assert!(
            sample.is_finite(),
            "{channel} produced a non-finite sample at index {idx}: {sample}"
        );
    }
}

fn rms(samples: &[f32]) -> f32 {
    let mean_sq = samples
        .iter()
        .map(|&s| f64::from(s) * f64::from(s))
        .sum::<f64>()
        / samples.len() as f64;
    mean_sq.sqrt() as f32
}

fn stereo_width_ratio(stereo: &Stereo) -> f32 {
    let diff: Vec<f32> = stereo
        .left
        .iter()
        .zip(stereo.right.iter())
        .map(|(l, r)| l - r)
        .collect();
    let sum: Vec<f32> = stereo
        .left
        .iter()
        .zip(stereo.right.iter())
        .map(|(l, r)| l + r)
        .collect();
    rms(&diff) / rms(&sum)
}

fn mean_abs_diff(stereo: &Stereo) -> f32 {
    let total: f64 = stereo
        .left
        .iter()
        .zip(stereo.right.iter())
        .map(|(l, r)| f64::from((l - r).abs()))
        .sum();
    (total / stereo.left.len() as f64) as f32
}

fn peak_abs_diff(stereo: &Stereo) -> f32 {
    stereo
        .left
        .iter()
        .zip(stereo.right.iter())
        .fold(0.0_f32, |worst, (l, r)| worst.max((l - r).abs()))
}

struct BandMetrics {
    low_rms: f32,
    high_to_low_db: f32,
}

/// Hann-windowed radix-2 FFT band metrics over a `FFT_SIZE` (4096) window.
fn measure_bands(
    samples: &[f32],
    sample_rate: f32,
    low_max_hz: f32,
    high_min_hz: f32,
) -> BandMetrics {
    let n = FFT_SIZE;
    assert!(
        samples.len() >= n,
        "expected at least {n} samples for FFT analysis, got {}",
        samples.len()
    );

    let mut re = vec![0.0_f64; n];
    let mut im = vec![0.0_f64; n];
    let mut window_energy = 0.0_f64;
    for (i, (&sample, slot)) in samples[..n].iter().zip(re.iter_mut()).enumerate() {
        let w = 0.5 * (1.0 - (std::f64::consts::TAU * i as f64 / n as f64).cos());
        window_energy += w * w;
        *slot = f64::from(sample) * w;
    }

    let mut j = 0_usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }

    let mut len = 2_usize;
    while len <= n {
        let half = len / 2;
        let angle_step = -std::f64::consts::TAU / len as f64;
        for start in (0..n).step_by(len) {
            for k in 0..half {
                let angle = angle_step * k as f64;
                let (sin_a, cos_a) = angle.sin_cos();
                let even = start + k;
                let odd = even + half;
                let tr = re[odd] * cos_a - im[odd] * sin_a;
                let ti = re[odd] * sin_a + im[odd] * cos_a;
                re[odd] = re[even] - tr;
                im[odd] = im[even] - ti;
                re[even] += tr;
                im[even] += ti;
            }
        }
        len <<= 1;
    }

    let mut low_energy = 0.0_f64;
    let mut high_energy = 0.0_f64;
    let nyquist_bin = n / 2;
    for k in 1..=nyquist_bin {
        let freq = k as f64 * f64::from(sample_rate) / n as f64;
        let mag_sq = re[k] * re[k] + im[k] * im[k];
        if freq <= f64::from(low_max_hz) {
            low_energy += mag_sq;
        } else if freq >= f64::from(high_min_hz) {
            high_energy += mag_sq;
        }
    }

    let low_rms = ((2.0 * low_energy) / (n as f64 * window_energy)).sqrt() as f32;
    let ratio_db = if low_energy > 0.0 {
        (10.0 * (high_energy.max(1e-30) / low_energy).log10()) as f32
    } else {
        0.0
    };
    BandMetrics {
        low_rms,
        high_to_low_db: ratio_db,
    }
}

fn high_to_low_db(samples: &[f32], sample_rate: f32, low_max_hz: f32, high_min_hz: f32) -> f32 {
    measure_bands(samples, sample_rate, low_max_hz, high_min_hz).high_to_low_db
}

#[test]
fn unison_lowpass_suppresses_high_frequency_intermodulation_fizz() {
    let cases = [
        (7.0_f32, 20.0_f32, 400.0_f32, -50.0_f32),
        (7.0, 20.0, 1_500.0, -40.0),
        (4.0, 15.0, 400.0, -50.0),
    ];

    for (voices, detune, cutoff, max_high_db) in cases {
        let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
        configure_bare_fermenter(&mut instance);
        instance.set_param("engine", 0.0);
        instance.set_param("osc_waveform", 1.0);
        instance.set_param("unison_voices", voices);
        instance.set_param("unison_detune", detune);
        instance.set_param("unison_spread", 1.0);
        instance.set_param("filter_model", 0.0);
        instance.set_param("filter_mode", 0.0);
        instance.set_param("cutoff", cutoff);
        instance.set_param("resonance", 0.707);
        instance.note_on(NOTE_A2, VELOCITY);

        let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
        let stereo = render_blocks(&mut instance, ANALYSIS_BLOCKS);

        assert_all_finite(&stereo.left, "unison left");
        assert_all_finite(&stereo.right, "unison right");

        let left_bands = measure_bands(&stereo.left, SAMPLE_RATE, 1_000.0, 5_000.0);
        let right_bands = measure_bands(&stereo.right, SAMPLE_RATE, 1_000.0, 5_000.0);
        let width = stereo_width_ratio(&stereo);

        assert!(
            left_bands.low_rms > 0.01 && right_bands.low_rms > 0.01,
            "voices={voices}, detune={detune}, cutoff={cutoff}: below-1kHz RMS \
             too low (L={:.5}, R={:.5})",
            left_bands.low_rms,
            right_bands.low_rms
        );
        assert!(
            left_bands.high_to_low_db < max_high_db && right_bands.high_to_low_db < max_high_db,
            "voices={voices}, detune={detune}, cutoff={cutoff}: >5kHz vs <1kHz \
             too high (L={:.2} dB, R={:.2} dB, limit={max_high_db} dB)",
            left_bands.high_to_low_db,
            right_bands.high_to_low_db
        );
        assert!(
            width > 0.05,
            "voices={voices}, detune={detune}, cutoff={cutoff}: stereo width \
             ratio {width:.4} must exceed 0.05"
        );
    }
}

#[test]
fn all_filter_models_render_clean_stereo_unison() {
    for model in 0..=5_u8 {
        let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
        configure_bare_fermenter(&mut instance);
        instance.set_param("engine", 0.0);
        instance.set_param("osc_waveform", 1.0);
        instance.set_param("unison_voices", 7.0);
        instance.set_param("unison_detune", 20.0);
        instance.set_param("unison_spread", 1.0);
        instance.set_param("filter_model", f32::from(model));
        instance.set_param("filter_mode", 0.0);
        instance.set_param("cutoff", 400.0);
        instance.set_param("resonance", 0.707);
        instance.note_on(NOTE_A2, VELOCITY);

        let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
        let stereo = render_blocks(&mut instance, ANALYSIS_BLOCKS);

        assert_all_finite(&stereo.left, &format!("model {model} left"));
        assert_all_finite(&stereo.right, &format!("model {model} right"));

        let left_rms = rms(&stereo.left);
        let right_rms = rms(&stereo.right);
        assert!(
            left_rms > 1e-3 && right_rms > 1e-3,
            "model {model}: fell silent (L RMS={left_rms:.6}, R RMS={right_rms:.6})"
        );

        let peak_diff = peak_abs_diff(&stereo);
        assert!(
            peak_diff > 1e-3,
            "model {model}: lost stereo width (peak |L-R|={peak_diff:.6})"
        );

        if matches!(model, 0 | 1 | 2 | 5) {
            let left_db = high_to_low_db(&stereo.left, SAMPLE_RATE, 1_000.0, 5_000.0);
            let right_db = high_to_low_db(&stereo.right, SAMPLE_RATE, 1_000.0, 5_000.0);
            assert!(
                left_db < -45.0 && right_db < -45.0,
                "model {model}: >5kHz vs <1kHz too high (L={left_db:.2} dB, R={right_db:.2} dB)"
            );
        }
    }
}

#[test]
fn granular_lowpass_preserves_stereo_without_post_filter_fizz() {
    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    configure_bare_fermenter(&mut instance);
    instance.set_param("engine", 4.0);
    instance.set_param("grain_pan_spread", 1.0);
    instance.set_param("unison_voices", 1.0);
    instance.set_param("filter_model", 0.0);
    instance.set_param("filter_mode", 0.0);
    instance.set_param("cutoff", 400.0);
    instance.set_param("resonance", 0.707);
    instance.note_on(NOTE_A2, VELOCITY);

    let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
    let stereo = render_blocks(&mut instance, ANALYSIS_BLOCKS);

    assert_all_finite(&stereo.left, "granular left");
    assert_all_finite(&stereo.right, "granular right");

    let left_rms = rms(&stereo.left);
    let right_rms = rms(&stereo.right);
    assert!(
        left_rms > 1e-3 && right_rms > 1e-3,
        "granular fell silent (L RMS={left_rms:.6}, R RMS={right_rms:.6})"
    );

    let side = mean_abs_diff(&stereo);
    assert!(
        side > 1e-3,
        "granular lost stereo width (mean |L-R|={side:.6})"
    );

    let left_db = high_to_low_db(&stereo.left, SAMPLE_RATE, 1_000.0, 5_000.0);
    let right_db = high_to_low_db(&stereo.right, SAMPLE_RATE, 1_000.0, 5_000.0);
    assert!(
        left_db < -50.0 && right_db < -50.0,
        "granular >5kHz vs <1kHz too high (L={left_db:.2} dB, R={right_db:.2} dB)"
    );
}

#[test]
fn mono_voice_renders_identical_left_and_right_channels() {
    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    configure_bare_fermenter(&mut instance);
    instance.set_param("engine", 0.0);
    instance.set_param("osc_waveform", 1.0);
    instance.set_param("unison_voices", 1.0);
    instance.set_param("filter_model", 0.0);
    instance.set_param("filter_mode", 0.0);
    instance.set_param("cutoff", 400.0);
    instance.set_param("resonance", 0.707);
    instance.note_on(NOTE_A2, VELOCITY);

    let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
    let stereo = render_blocks(&mut instance, ANALYSIS_BLOCKS);

    assert_all_finite(&stereo.left, "mono left");
    assert_all_finite(&stereo.right, "mono right");

    let left_rms = rms(&stereo.left);
    assert!(
        left_rms > 1e-3,
        "mono voice fell silent (RMS={left_rms:.6})"
    );

    let peak_diff = peak_abs_diff(&stereo);
    assert!(
        peak_diff == 0.0,
        "mono voice channels must be bit-identical, peak |L-R|={peak_diff:.9}"
    );

    let left_db = high_to_low_db(&stereo.left, SAMPLE_RATE, 1_000.0, 5_000.0);
    assert!(
        left_db < -50.0,
        "mono voice >5kHz vs <1kHz too high ({left_db:.2} dB)"
    );
}

#[test]
fn mid_note_unison_activation_stays_finite_and_widens_cleanly() {
    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    configure_bare_fermenter(&mut instance);
    instance.set_param("engine", 0.0);
    instance.set_param("osc_waveform", 1.0);
    instance.set_param("unison_voices", 1.0);
    instance.set_param("filter_model", 0.0);
    instance.set_param("filter_mode", 0.0);
    instance.set_param("cutoff", 400.0);
    instance.set_param("resonance", 0.707);
    instance.note_on(NOTE_A2, VELOCITY);

    let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
    let mono_tail = render_blocks(&mut instance, 8);
    assert!(
        rms(&mono_tail.left) > 1e-3,
        "pre-unison segment must be audible"
    );
    assert_eq!(
        peak_abs_diff(&mono_tail),
        0.0,
        "pre-unison segment must start mono"
    );

    instance.set_param("unison_voices", 7.0);
    instance.set_param("unison_detune", 20.0);
    instance.set_param("unison_spread", 1.0);

    let post_switch = render_blocks(&mut instance, 64);
    assert_all_finite(&post_switch.left, "post-switch left");
    assert_all_finite(&post_switch.right, "post-switch right");

    let peak = post_switch
        .left
        .iter()
        .chain(post_switch.right.iter())
        .fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(
        peak < 4.0,
        "mid-note unison activation spiked to peak {peak:.4}"
    );

    let tail_start = 32 * BLOCK;
    let tail = Stereo {
        left: post_switch.left[tail_start..].to_vec(),
        right: post_switch.right[tail_start..].to_vec(),
    };
    let side = mean_abs_diff(&tail);
    assert!(
        side > 1e-3,
        "mid-note unison activation did not widen cleanly (mean |L-R|={side:.6})"
    );

    let left_db = high_to_low_db(&tail.left, SAMPLE_RATE, 1_000.0, 5_000.0);
    let right_db = high_to_low_db(&tail.right, SAMPLE_RATE, 1_000.0, 5_000.0);
    assert!(
        left_db < -50.0 && right_db < -50.0,
        "mid-note unison >5kHz vs <1kHz too high (L={left_db:.2} dB, R={right_db:.2} dB)"
    );
}

#[test]
fn mid_note_filter_mode_change_updates_both_stereo_channels() {
    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    configure_bare_fermenter(&mut instance);
    instance.set_param("engine", 0.0);
    instance.set_param("osc_waveform", 1.0);
    instance.set_param("unison_voices", 7.0);
    instance.set_param("unison_detune", 20.0);
    instance.set_param("unison_spread", 1.0);
    instance.set_param("filter_model", 0.0);
    instance.set_param("filter_mode", 0.0);
    instance.set_param("cutoff", 1_500.0);
    instance.set_param("resonance", 0.707);
    instance.note_on(NOTE_A2, VELOCITY);

    let _ = render_blocks(&mut instance, WARMUP_BLOCKS);
    let lowpass = render_blocks(&mut instance, ANALYSIS_BLOCKS);

    assert_all_finite(&lowpass.left, "lowpass left");
    assert_all_finite(&lowpass.right, "lowpass right");
    let lp_left_db = high_to_low_db(&lowpass.left, SAMPLE_RATE, 1_000.0, 5_000.0);
    let lp_right_db = high_to_low_db(&lowpass.right, SAMPLE_RATE, 1_000.0, 5_000.0);
    assert!(
        lp_left_db < -40.0 && lp_right_db < -40.0,
        "lowpass segment >5kHz vs <1kHz too high (L={lp_left_db:.2} dB, R={lp_right_db:.2} dB)"
    );

    instance.set_param("filter_mode", 1.0);
    let _ = render_blocks(&mut instance, 16);
    let highpass = render_blocks(&mut instance, ANALYSIS_BLOCKS);

    assert_all_finite(&highpass.left, "highpass left");
    assert_all_finite(&highpass.right, "highpass right");
    let hp_left_rms = rms(&highpass.left);
    let hp_right_rms = rms(&highpass.right);
    assert!(
        hp_left_rms > 1e-3 && hp_right_rms > 1e-3,
        "highpass segment fell silent (L RMS={hp_left_rms:.6}, R RMS={hp_right_rms:.6})"
    );
    let hp_left_db = high_to_low_db(&highpass.left, SAMPLE_RATE, 1_000.0, 5_000.0);
    let hp_right_db = high_to_low_db(&highpass.right, SAMPLE_RATE, 1_000.0, 5_000.0);
    assert!(
        hp_left_db > -15.0 && hp_right_db > -15.0,
        "mid-note filter_mode=HP did not update both channels \
         (L={hp_left_db:.2} dB, R={hp_right_db:.2} dB)"
    );
}
