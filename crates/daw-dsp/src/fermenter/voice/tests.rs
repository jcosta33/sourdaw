//! Voice rendering and per-note expression tests.

use super::{note_frequency, AdsrTimes, FilterMode, ModMatrix, Voice, VoiceParams, Wavetable};

/// The sampler's source buffer is one second of 440 Hz sampled at 44.1 kHz,
/// so tests render at that rate and read pitch directly off the playback.
const SAMPLE_RATE: f32 = 44_100.0;
const BLOCK: usize = 128;
/// Blocks discarded before a measurement window: past the amp attack and
/// the Karplus-Strong pluck noise, but leaving the sampler's decaying
/// source buffer most of its second.
const WARMUP_BLOCKS: usize = 20;
/// Blocks in a measurement window — 0.19 s, dozens of periods even at
/// 880 Hz, so the autocorrelation estimate is far tighter than the bands.
const MEASURE_BLOCKS: usize = 60;
/// Warmup and window for the post-bend segment: shorter than the neutral
/// one so the sampler variant measures before the doubled rate exhausts
/// its one-second source buffer.
const BEND_MEASURE_PAD: usize = 20;
const BEND_MEASURE_BLOCKS: usize = 40;

/// A voice mid-note on `engine`, envelopes held at sustain, configured the
/// way `Layer::note_on_with_channel` does it: engine set, then note-on,
/// then the KS excitation the string engine needs.
fn sounding_voice(engine: u8, note: u8) -> Voice {
    let mut voice = Voice::new(SAMPLE_RATE);
    voice.set_envelopes(
        AdsrTimes {
            attack: 0.001,
            decay: 5.0,
            sustain: 1.0,
            release: 0.3,
        },
        AdsrTimes {
            attack: 0.001,
            decay: 5.0,
            sustain: 0.0,
            release: 0.3,
        },
    );
    voice.note_on(note, 0, 0.8, note_frequency(note), SAMPLE_RATE);
    voice.set_engine(engine, SAMPLE_RATE);
    if engine == 3 {
        voice.set_ks_damping(0.0);
        voice.excite_ks(SAMPLE_RATE, 0.9);
    }
    voice
}

/// Render `blocks` blocks of a sounding voice at the given coarse/fine
/// offsets and return the left channel.
fn render_left(
    voice: &mut Voice,
    tables: &[Wavetable],
    blocks: usize,
    coarse: f32,
    fine: f32,
) -> Vec<f32> {
    let mod_matrix = ModMatrix::new();
    let params = VoiceParams {
        tables,
        base_cutoff: 18_000.0,
        resonance: 0.5,
        filter_mode: FilterMode::Lowpass,
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 0.8,
        osc_coarse: coarse,
        osc_fine: fine,
        filter_model: 0,
        mseg_to_filter: 0.0,
        seq_rate: 4.0,
        seq_to_pitch: 0.0,
        per_voice_drive: 0.0,
        warp_mode: 0,
        warp_amount: 0.0,
        audio_mod_rate: 0.0,
        audio_mod_depth: 0.0,
        audio_mod_target: 0,
        chaos_amount: 0.0,
        chaos_speed: 1.0,
    };
    let mut left = vec![0.0f32; BLOCK];
    let mut right = vec![0.0f32; BLOCK];
    let mut out = Vec::with_capacity(blocks * BLOCK);
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        voice.render(&mut left, &mut right, &params);
        out.extend_from_slice(&left);
    }
    out
}

/// Normalized-autocorrelation pitch estimate, the same probe
/// `tests/fermenter_karplus_glide.rs` uses: the lag maximizing correlation
/// inside a ±25% window around `expected`.
fn estimated_frequency(samples: &[f32], expected: f32) -> f32 {
    let min_lag = (SAMPLE_RATE / (expected * 1.25)) as usize;
    let max_lag = (SAMPLE_RATE / (expected * 0.8)) as usize;
    let mut best_lag = min_lag;
    let mut best_correlation = f32::NEG_INFINITY;
    for lag in min_lag..=max_lag {
        let mut product_sum = 0.0;
        let mut leading_energy = 0.0;
        let mut trailing_energy = 0.0;
        for index in 0..samples.len() - lag {
            let leading = samples[index];
            let trailing = samples[index + lag];
            product_sum += leading * trailing;
            leading_energy += leading * leading;
            trailing_energy += trailing * trailing;
        }
        let normalization = (leading_energy * trailing_energy).sqrt();
        if normalization <= f32::EPSILON {
            continue;
        }
        let correlation = product_sum / normalization;
        if correlation > best_correlation {
            best_correlation = correlation;
            best_lag = lag;
        }
    }
    SAMPLE_RATE / best_lag as f32
}

/// Render a fresh voice for `blocks`, then estimate its pitch over the
/// post-warmup window, searching around `expected` hertz.
fn measured_pitch(
    engine: u8,
    note: u8,
    tables: &[Wavetable],
    blocks: usize,
    coarse: f32,
    fine: f32,
    expected: f32,
) -> f32 {
    let mut voice = sounding_voice(engine, note);
    let rendered = render_left(&mut voice, tables, WARMUP_BLOCKS + blocks, coarse, fine);
    estimated_frequency(&rendered[WARMUP_BLOCKS * BLOCK..], expected)
}

fn assert_ratio(measured: f32, neutral: f32, expected: f64, tolerance: f64, context: &str) {
    let ratio = measured / neutral;
    let octaves = ((ratio as f64) / expected).log2().abs();
    assert!(
        octaves < tolerance,
        "{context}: measured {measured:.2} Hz against neutral {neutral:.2} Hz is a \
         {ratio:.4}x ratio, expected {expected:.4}x (off by {octaves:.4} octaves)"
    );
}

#[test]
fn note_on_clears_expression_so_a_recycled_voice_starts_neutral() {
    let mut voice = Voice::new(48_000.0);
    voice.note_on(69, 0, 0.8, note_frequency(69), 48_000.0);
    voice.set_expression(12.0, 1.0, -1.0);
    assert_eq!(voice.expr_bend_semitones, 12.0);
    assert_eq!(voice.expr_pressure, 1.0);
    assert_eq!(voice.expr_slide, -1.0);

    // Voice stealing hands the same struct to a different MIDI note, so a
    // stale bend would detune an unrelated note (audit MD-2).
    voice.note_on(60, 0, 0.8, note_frequency(60), 48_000.0);
    assert_eq!(voice.expr_bend_semitones, 0.0);
    assert_eq!(voice.expr_pressure, 0.0);
    assert_eq!(voice.expr_slide, 0.0);
}

#[test]
fn set_expression_clamps_to_the_documented_ranges() {
    let mut voice = Voice::new(48_000.0);
    voice.set_expression(500.0, 4.0, 9.0);
    assert_eq!(voice.expr_bend_semitones, 96.0);
    assert_eq!(voice.expr_pressure, 1.0);
    assert_eq!(voice.expr_slide, 1.0);

    voice.set_expression(-500.0, -4.0, -9.0);
    assert_eq!(voice.expr_bend_semitones, -96.0);
    assert_eq!(voice.expr_pressure, 0.0);
    assert_eq!(voice.expr_slide, -1.0);
}

// ── Pitch controls must reach every engine (#3712) ─────────────────────
//
// String (3) read `current_freq` and Sampler (6) a rate frozen at note-on,
// so Coarse/Fine and pitch modulation rendered bit-identically at any
// setting on those two engines. Every assertion here measures the rendered
// frequency, so a pitch control that fails to reach the engine fails the
// band, not a state read.

/// The engine is the sounding note, so the neutral pitch a ratio is taken
/// against is the note the voice was started on — at neutral offsets the
/// string and the sampler's 440 Hz source both measure their base pitch.
#[test]
fn string_engine_reaches_the_computed_pitch_coarse_and_fine() {
    let tables: [Wavetable; 0] = [];
    let neutral = measured_pitch(3, 69, &tables, MEASURE_BLOCKS, 0.0, 0.0, 440.0);

    let up_an_octave = measured_pitch(3, 69, &tables, MEASURE_BLOCKS, 12.0, 0.0, 880.0);
    assert_ratio(up_an_octave, neutral, 2.0, 0.02, "String Coarse +12");

    let up_a_semitone = measured_pitch(3, 69, &tables, MEASURE_BLOCKS, 0.0, 100.0, 466.16);
    assert_ratio(up_a_semitone, neutral, 1.059_463, 0.015, "String Fine +100");
}

#[test]
fn string_engine_follows_a_bend_on_a_held_note() {
    let tables: [Wavetable; 0] = [];
    let mut voice = sounding_voice(3, 69);

    let before = {
        let rendered = render_left(
            &mut voice,
            &tables,
            WARMUP_BLOCKS + MEASURE_BLOCKS,
            0.0,
            0.0,
        );
        estimated_frequency(&rendered[WARMUP_BLOCKS * BLOCK..], 440.0)
    };

    // The note stays held; only the member-channel bend moves. The bend is
    // a fifth, not an octave: an octave's new period is an integer
    // multiple of the old one, and an autocorrelation search can mistake
    // the unbent signal's half-period lobe for the bent pitch. No integer
    // multiple exists at +7 semitones.
    voice.set_expression(7.0, 0.0, 0.0);
    let after = {
        let rendered = render_left(
            &mut voice,
            &tables,
            BEND_MEASURE_PAD + BEND_MEASURE_BLOCKS,
            0.0,
            0.0,
        );
        estimated_frequency(&rendered[BEND_MEASURE_PAD * BLOCK..], 659.26)
    };

    assert_ratio(after, before, 1.498_307, 0.02, "String held-note bend +7");
}

#[test]
fn sampler_engine_reaches_the_computed_pitch_coarse_and_fine() {
    // Note 60 is the sampler's unity trigger ratio, so at neutral offsets
    // its 440 Hz source plays at exactly 440 Hz.
    let tables: [Wavetable; 0] = [];
    let neutral = measured_pitch(6, 60, &tables, MEASURE_BLOCKS, 0.0, 0.0, 440.0);

    let up_an_octave = measured_pitch(6, 60, &tables, MEASURE_BLOCKS, 12.0, 0.0, 880.0);
    assert_ratio(up_an_octave, neutral, 2.0, 0.02, "Sampler Coarse +12");

    let up_a_semitone = measured_pitch(6, 60, &tables, MEASURE_BLOCKS, 0.0, 100.0, 466.16);
    assert_ratio(
        up_a_semitone,
        neutral,
        1.059_463,
        0.015,
        "Sampler Fine +100",
    );
}

#[test]
fn sampler_engine_follows_a_bend_on_a_held_note() {
    let tables: [Wavetable; 0] = [];
    let mut voice = sounding_voice(6, 60);

    let before = {
        let rendered = render_left(
            &mut voice,
            &tables,
            WARMUP_BLOCKS + MEASURE_BLOCKS,
            0.0,
            0.0,
        );
        estimated_frequency(&rendered[WARMUP_BLOCKS * BLOCK..], 440.0)
    };

    voice.set_expression(7.0, 0.0, 0.0);
    let after = {
        let rendered = render_left(
            &mut voice,
            &tables,
            BEND_MEASURE_PAD + BEND_MEASURE_BLOCKS,
            0.0,
            0.0,
        );
        estimated_frequency(&rendered[BEND_MEASURE_PAD * BLOCK..], 659.26)
    };

    assert_ratio(after, before, 1.498_307, 0.02, "Sampler held-note bend +7");
}

/// Engines 0 and 1 always consumed the computed pitch; the fix must not
/// have moved them. Coarse +12 stays an octave on both.
#[test]
fn wavetable_and_polyblep_engines_keep_responding_to_coarse() {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];

    for engine in [0_u8, 1] {
        let neutral = measured_pitch(engine, 69, &tables, MEASURE_BLOCKS, 0.0, 0.0, 440.0);
        let octave = measured_pitch(engine, 69, &tables, MEASURE_BLOCKS, 12.0, 0.0, 880.0);
        let label = format!("Coarse +12 on engine {engine}");
        assert_ratio(octave, neutral, 2.0, 0.02, &label);
    }
}

// ── FM must render even when a unison count is retained (#3713) ────────
//
// The unison bank owns WavetableOsc voices, but the render branch took
// `has_unison` before it ever looked at the engine — so a patch that was
// wavetable with Voices 2 and then switched to FM kept rendering the
// wavetable bank under FM's operator controls. The panel hides unison on
// FM without resetting the stored count, so the retained state must not
// capture the render.

/// Render `blocks` blocks of a sounding voice and return both channels.
fn render_stereo(voice: &mut Voice, tables: &[Wavetable], blocks: usize) -> (Vec<f32>, Vec<f32>) {
    let mod_matrix = ModMatrix::new();
    let params = VoiceParams {
        tables,
        base_cutoff: 18_000.0,
        resonance: 0.5,
        filter_mode: FilterMode::Lowpass,
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 0.8,
        osc_coarse: 0.0,
        osc_fine: 0.0,
        filter_model: 0,
        mseg_to_filter: 0.0,
        seq_rate: 4.0,
        seq_to_pitch: 0.0,
        per_voice_drive: 0.0,
        warp_mode: 0,
        warp_amount: 0.0,
        audio_mod_rate: 0.0,
        audio_mod_depth: 0.0,
        audio_mod_target: 0,
        chaos_amount: 0.0,
        chaos_speed: 1.0,
    };
    let mut left = vec![0.0f32; BLOCK];
    let mut right = vec![0.0f32; BLOCK];
    let mut out_l = Vec::with_capacity(blocks * BLOCK);
    let mut out_r = Vec::with_capacity(blocks * BLOCK);
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        voice.render(&mut left, &mut right, &params);
        out_l.extend_from_slice(&left);
        out_r.extend_from_slice(&right);
    }
    (out_l, out_r)
}

fn peak_delta(a: &[f32], b: &[f32]) -> f32 {
    a.iter()
        .zip(b)
        .map(|(x, y)| (x - y).abs())
        .fold(0.0_f32, f32::max)
}

#[test]
fn switching_a_unison_patch_to_fm_still_renders_fm() {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];
    let total_blocks = WARMUP_BLOCKS + MEASURE_BLOCKS;

    // The patch the defect starts from: wavetable, two detuned panned
    // voices. The unison bank is the only stereo source in the oscillator
    // stage, so its render must come out hard-panned.
    let mut voice = sounding_voice(0, 69);
    voice.set_unison(2, 15.0, 0.8);
    let (wavetable_l, wavetable_r) = render_stereo(&mut voice, &tables, total_blocks);
    let bank_stereo_width = peak_delta(&wavetable_l, &wavetable_r);
    assert!(
        bank_stereo_width > 0.01,
        "fixture: the unison bank at spread 0.8 must render stereo, width {bank_stereo_width}"
    );

    // A twin voice follows the wavetable-unison path all the way, so the
    // switched render can be checked against what the bank *would* have
    // produced — including the envelope state the first render left.
    let mut bank_twin = sounding_voice(0, 69);
    bank_twin.set_unison(2, 15.0, 0.8);
    let _ = render_stereo(&mut bank_twin, &tables, total_blocks);
    let (continued_l, _) = render_stereo(&mut bank_twin, &tables, total_blocks);

    // The defect: switch the same voice to FM with the stored count still
    // at 2 and render again.
    voice.set_engine(2, SAMPLE_RATE);
    let (switched_l, switched_r) = render_stereo(&mut voice, &tables, total_blocks);

    // FM renders as one mono signal, so the pan the bank would have
    // applied must be gone — left and right are the same expression on
    // the mono path, and equal to the last bit.
    let switched_width = peak_delta(&switched_l, &switched_r);
    assert!(
        switched_width == 0.0,
        "FM with a retained unison count must render mono FM, not the panned \
         wavetable bank: stereo width {switched_width}"
    );

    // And the switch must actually change the sound rather than mute or
    // pass through: not the bank's continuation.
    let against_bank = peak_delta(&switched_l, &continued_l);
    assert!(
        against_bank > 0.1,
        "the engine switch must hand rendering to FM: peak delta {against_bank}"
    );

    // Positive control: FM that never saw a unison bank still sounds, on
    // the same mono path.
    let mut fm_voice = sounding_voice(2, 69);
    let (fm_l, fm_r) = render_stereo(&mut fm_voice, &tables, total_blocks);
    assert!(
        fm_l.iter().fold(0.0_f32, |peak, s| peak.max(s.abs())) > 0.01,
        "fixture: plain FM at one voice must render audible output"
    );
    assert!(peak_delta(&fm_l, &fm_r) == 0.0, "plain FM must render mono");
}

// ── Time-domain warp phase must move on every engine (#9395) ────────────
//
// Sync and Formant read an oscillator's phase. On several engines that phase
// belonged to an oscillator the render branch had not ticked, so it stayed at
// zero for the whole note: Sync became gain*(1 - amount) and Formant became
// gain*(1 + 0.5*amount). These probes render the audio and compare it with a
// fresh identical voice whose warp is off.

const WARP_SYNC: u8 = 1;
const WARP_FORMANT: u8 = 5;

/// Render the measurement window of a fresh voice for one engine and unison
/// count, with the chosen time-domain warp.
fn render_warped(engine: u8, unison_voices: usize, warp_mode: u8, warp_amount: f32) -> Vec<f32> {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];
    let mut voice = sounding_voice(engine, 69);
    voice.set_unison(unison_voices, 15.0, 0.5);
    let mod_matrix = ModMatrix::new();
    let params = VoiceParams {
        tables: &tables,
        base_cutoff: 18_000.0,
        resonance: 0.5,
        filter_mode: FilterMode::Lowpass,
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 0.8,
        osc_coarse: 0.0,
        osc_fine: 0.0,
        filter_model: 0,
        mseg_to_filter: 0.0,
        seq_rate: 4.0,
        seq_to_pitch: 0.0,
        per_voice_drive: 0.0,
        warp_mode,
        warp_amount,
        audio_mod_rate: 0.0,
        audio_mod_depth: 0.0,
        audio_mod_target: 0,
        chaos_amount: 0.0,
        chaos_speed: 1.0,
    };
    let mut left = vec![0.0f32; BLOCK];
    let mut right = vec![0.0f32; BLOCK];
    let mut out = Vec::with_capacity((WARMUP_BLOCKS + MEASURE_BLOCKS) * BLOCK);
    for _ in 0..WARMUP_BLOCKS + MEASURE_BLOCKS {
        left.fill(0.0);
        right.fill(0.0);
        voice.render(&mut left, &mut right, &params);
        out.extend_from_slice(&left);
    }
    out
}

fn warp_rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

fn warp_rms_difference(left: &[f32], right: &[f32]) -> f32 {
    assert_eq!(left.len(), right.len());
    (left
        .iter()
        .zip(right)
        .map(|(a, b)| {
            let difference = a - b;
            difference * difference
        })
        .sum::<f32>()
        / left.len() as f32)
        .sqrt()
}

/// Sync at full amount must still make sound on every engine: with a frozen
/// phase it is exactly `input * (1 - 1) == 0`. Wavetable and one-voice Analog
/// are the positive controls that already worked.
#[test]
fn time_domain_sync_keeps_sounding_on_every_engine() {
    let mut silent = Vec::new();
    for engine in 0..=6 {
        for unison_voices in [1_usize, 4] {
            let label = format!("engine {engine}, unison {unison_voices}");
            let baseline = render_warped(engine, unison_voices, 0, 0.0);
            let baseline_rms = warp_rms(&baseline[WARMUP_BLOCKS * BLOCK..]);
            assert!(
                baseline_rms > 1e-3,
                "fixture: {label} must sound with warp off; RMS {baseline_rms}"
            );

            let sync = render_warped(engine, unison_voices, WARP_SYNC, 1.0);
            let sync_rms = warp_rms(&sync[WARMUP_BLOCKS * BLOCK..]);
            if sync_rms < baseline_rms * 0.05 {
                silent.push(format!(
                    "{label}: Sync RMS {sync_rms:.6} against warp-off RMS {baseline_rms:.6}"
                ));
            }
        }
    }

    assert!(
        silent.is_empty(),
        "Sync at amount 1.0 collapsed to silence, so its phase never moved: {}",
        silent.join("; ")
    );
}

/// Formant at full amount must change the timbre, not merely raise gain. With
/// a frozen phase at zero it is exactly `input * 1.5`; a moving phase
/// modulates the input instead. The comparison is rendered audio against the
/// same voice with warp off, scaled by that frozen-phase gain.
#[test]
fn time_domain_formant_changes_the_tone_on_every_engine() {
    let mut gain_only = Vec::new();
    for engine in 0..=6 {
        for unison_voices in [1_usize, 4] {
            let label = format!("engine {engine}, unison {unison_voices}");
            let baseline = render_warped(engine, unison_voices, 0, 0.0);
            let baseline_window = &baseline[WARMUP_BLOCKS * BLOCK..];
            let baseline_rms = warp_rms(baseline_window);
            assert!(
                baseline_rms > 1e-3,
                "fixture: {label} must sound with warp off; RMS {baseline_rms}"
            );

            let formant = render_warped(engine, unison_voices, WARP_FORMANT, 1.0);
            let formant_window = &formant[WARMUP_BLOCKS * BLOCK..];
            let formant_rms = warp_rms(formant_window);
            assert!(
                formant_rms > 1e-4,
                "fixture: {label} Formant must sound; RMS {formant_rms}"
            );

            let frozen_phase: Vec<f32> =
                baseline_window.iter().map(|sample| sample * 1.5).collect();
            let difference_rms = warp_rms_difference(formant_window, &frozen_phase);
            if difference_rms < baseline_rms * 0.02 {
                gain_only.push(format!(
                    "{label}: difference RMS {difference_rms:.6} against warp-off RMS \
                     {baseline_rms:.6}"
                ));
            }
        }
    }

    assert!(
        gain_only.is_empty(),
        "Formant at amount 1.0 was only a 1.5x gain, so its phase never moved: {}",
        gain_only.join("; ")
    );
}

// ── Filter Resonance and Cutoff must use their whole knob travel (#9397) ──
//
// The panel and descriptor draw Resonance over 0.5–20 (Q) and Cutoff over
// 20 Hz–20 kHz on a logarithmic control. Three model laws ignored the top of
// that travel: Moog's ladder clamped Q to 4, Diode's clamped it to 1 (so the
// default of 1 was already its maximum), and Formant mapped cutoff linearly
// to 5000 Hz, pinning every value above it to "U". These probes render the
// same note through the voice and require audio to differ at every step of
// the travel; the models whose laws already used the full span stay in the
// loop as controls.

/// Render one note through `filter_model` at the given cutoff and resonance.
fn render_filter(
    tables: &[Wavetable],
    filter_model: u8,
    base_cutoff: f32,
    resonance: f32,
    blocks: usize,
) -> Vec<f32> {
    let mut voice = sounding_voice(0, 69);
    let mod_matrix = ModMatrix::new();
    let params = VoiceParams {
        tables,
        base_cutoff,
        resonance,
        filter_mode: FilterMode::Lowpass,
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 0.8,
        osc_coarse: 0.0,
        osc_fine: 0.0,
        filter_model,
        mseg_to_filter: 0.0,
        seq_rate: 4.0,
        seq_to_pitch: 0.0,
        per_voice_drive: 0.0,
        warp_mode: 0,
        warp_amount: 0.0,
        audio_mod_rate: 0.0,
        audio_mod_depth: 0.0,
        audio_mod_target: 0,
        chaos_amount: 0.0,
        chaos_speed: 1.0,
    };
    let mut left = vec![0.0f32; BLOCK];
    let mut right = vec![0.0f32; BLOCK];
    let mut out = Vec::with_capacity(blocks * BLOCK);
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        voice.render(&mut left, &mut right, &params);
        out.extend_from_slice(&left);
    }
    out
}

#[test]
fn filter_knob_travel_resonance_stays_live_through_the_whole_travel() {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];
    const FILTER_MODELS: [&str; 6] = ["SVF", "Moog", "Diode", "Formant", "MS-20", "SEM"];
    let blocks = WARMUP_BLOCKS + MEASURE_BLOCKS;

    for (model, name) in FILTER_MODELS.iter().enumerate() {
        let levels = [0.5_f32, 1.0, 4.0, 10.0, 20.0];
        let renders: Vec<Vec<f32>> = levels
            .iter()
            .map(|resonance| render_filter(&tables, model as u8, 1_000.0, *resonance, blocks))
            .collect();
        for (index, pair) in renders.windows(2).enumerate() {
            let delta = peak_delta(&pair[0], &pair[1]);
            assert!(
                delta > 1e-4,
                "{name}: Resonance {} and {} must sound different, peak delta {delta}",
                levels[index],
                levels[index + 1]
            );
        }
    }
}

#[test]
fn filter_knob_travel_formant_cutoff_stays_live_across_the_span() {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];
    let blocks = WARMUP_BLOCKS + MEASURE_BLOCKS;
    let cutoffs = [
        20.0_f32,
        200.0,
        (20.0_f32 * 20_000.0).sqrt(),
        2_000.0,
        5_000.0,
        10_000.0,
        20_000.0,
    ];
    let renders: Vec<Vec<f32>> = cutoffs
        .iter()
        .map(|cutoff| render_filter(&tables, 3, *cutoff, 1.0, blocks))
        .collect();

    for (index, pair) in renders.windows(2).enumerate() {
        let delta = peak_delta(&pair[0], &pair[1]);
        assert!(
            delta > 1e-4,
            "Formant: Cutoff {} Hz and {} Hz must sound different, peak delta {delta}",
            cutoffs[index],
            cutoffs[index + 1]
        );
    }
}

#[test]
fn filter_knob_travel_default_and_top_resonance_stay_audible() {
    let tables = [
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ];
    const FILTER_MODELS: [&str; 6] = ["SVF", "Moog", "Diode", "Formant", "MS-20", "SEM"];
    let blocks = WARMUP_BLOCKS + MEASURE_BLOCKS;

    for (model, name) in FILTER_MODELS.iter().enumerate() {
        for resonance in [1.0_f32, 20.0] {
            let rendered = render_filter(&tables, model as u8, 1_000.0, resonance, blocks);
            let window = &rendered[WARMUP_BLOCKS * BLOCK..];
            let rms = (window.iter().map(|sample| sample * sample).sum::<f32>()
                / window.len() as f32)
                .sqrt();
            assert!(
                window.iter().all(|sample| sample.is_finite()),
                "{name}: Resonance {resonance} produced a non-finite sample"
            );
            assert!(
                rms > 1e-3,
                "{name}: Resonance {resonance} fell silent; RMS {rms}"
            );
        }
    }
}
