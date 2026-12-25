//! Holds the Fermenter panel's calculated waveform lines to the engine that sounds them.
//!
//! The panel works the oscillator shapes out in TypeScript. This test renders the same cases with the
//! engine's public oscillators and warp and compares them with the fixture that the TypeScript spec
//! (`src/modules/Fermenter/models/__tests__/FermenterWaveEngine.spec.ts`) reads. After an intended engine
//! change, write the fixture anew:
//!
//! ```sh
//! SOURDAW_CAPTURE_FERMENTER_WAVE=1 cargo test --package daw-dsp --test fermenter_wave_model
//! ```
//!
//! The whole-voice cases below cover what the fixture's cases take for granted about `Voice::render`: which
//! oscillator a patch plays, and which phase the warp is handed.

use daw_dsp::fermenter::additive::AdditiveEngine;
use daw_dsp::fermenter::envelope::AdsrTimes;
use daw_dsp::fermenter::filter::FilterMode;
use daw_dsp::fermenter::fm::FmEngine;
use daw_dsp::fermenter::modulation::ModMatrix;
use daw_dsp::fermenter::oscillator::{PolyBlepOsc, Wavetable, WavetableOsc};
use daw_dsp::fermenter::spectral::SpectralWarp;
use daw_dsp::fermenter::voice::{Voice, VoiceParams};
use serde_json::{json, Value};

const SAMPLE_RATE: f32 = 48_000.0;
/// The reference note of the panel's lines, A2.
const FREQUENCY: f32 = 110.0;
const NOTE: u8 = 45;
/// Two periods of the reference note.
const SAMPLES: usize = 873;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/modules/Fermenter/models/__tests__/fixtures/fermenterWaveEngine.json"
);
const CAPTURE: &str = "SOURDAW_CAPTURE_FERMENTER_WAVE";

const WAVETABLE: u8 = 0;
const ANALOG: u8 = 1;
const FM: u8 = 2;
const ADDITIVE: u8 = 5;

const SYNC: u8 = 1;
const QUANTIZE: u8 = 2;
const FORMANT: u8 = 5;

fn tables() -> Vec<Wavetable> {
    vec![
        Wavetable::sine(),
        Wavetable::saw(),
        Wavetable::square(),
        Wavetable::triangle(),
    ]
}

/// The 64 samples the fixture keeps: the ones either side of every jump and corner of the analog shapes
/// (pulse widths 0.05, 0.5 and 0.95, both periods), and an even spread over the rest.
fn kept_samples() -> Vec<usize> {
    let mut kept = vec![
        0, 1, 20, 21, 217, 218, 413, 414, 434, 435, 436, 437, 457, 653, 850, 871, 872,
    ];
    kept.extend((0..47).map(|step| step * 18 + 9));
    kept.sort_unstable();
    kept.dedup();
    assert_eq!(kept.len(), 64, "the kept samples must be distinct");
    kept
}

/// One case, described by the patch fields the TypeScript side overrides on its default patch.
struct Case {
    name: String,
    patch: Value,
}

fn number(patch: &Value, field: &str, otherwise: f32) -> f32 {
    patch
        .get(field)
        .and_then(Value::as_f64)
        .map_or(otherwise, |value| value as f32)
}

/// The oscillator's samples and the phase the voice hands the warp with each of them.
fn oscillator(patch: &Value) -> (Vec<f32>, Vec<f32>) {
    let engine = number(patch, "oscEngine", 0.0) as u8;
    let waveform = number(patch, "oscWaveform", 1.0) as usize;
    let unison = number(patch, "unisonVoices", 1.0) > 1.0;
    let mut phases = vec![0.0f32; SAMPLES];

    let samples: Vec<f32> = match engine {
        WAVETABLE | ANALOG if engine == WAVETABLE || unison => {
            let tables = tables();
            let mut osc = WavetableOsc::new();
            osc.set_waveform(waveform);
            phases
                .iter_mut()
                .map(|phase| {
                    let sample = osc.tick(FREQUENCY, SAMPLE_RATE, &tables);
                    // Analog with unison reads the bank while the warp asks the idle analog oscillator.
                    if engine == WAVETABLE {
                        *phase = osc.phase();
                    }
                    sample
                })
                .collect()
        }
        ANALOG => {
            let mut osc = PolyBlepOsc::new();
            osc.set_waveform(waveform);
            osc.set_pulse_width(number(patch, "pulseWidth", 0.5));
            phases
                .iter_mut()
                .map(|phase| {
                    let sample = osc.tick(FREQUENCY, SAMPLE_RATE);
                    *phase = osc.phase();
                    sample
                })
                .collect()
        }
        FM => fm_samples(patch),
        ADDITIVE => additive_samples(patch),
        other => panic!("engine {other} has no calculated shape"),
    };

    (samples, phases)
}

fn fm_samples(patch: &Value) -> Vec<f32> {
    let mut fm = FmEngine::new();
    fm.set_algorithm(number(patch, "fmAlgorithm", 0.0) as u8);
    let defaults = [(1.0, 1.0), (2.0, 0.8), (3.0, 0.5), (4.0, 0.3)];
    for (op, (ratio, level)) in defaults.into_iter().enumerate() {
        fm.set_ratio(op, number(patch, &format!("fmRatio{}", op + 1), ratio));
        fm.set_level(op, number(patch, &format!("fmLevel{}", op + 1), level));
    }
    fm.set_feedback(0, number(patch, "fmFeedback", 0.0));
    fm.set_mod_amount(number(patch, "fmModAmount", 1.0));

    (0..SAMPLES)
        .map(|_| fm.tick(FREQUENCY, SAMPLE_RATE))
        .collect()
}

fn additive_samples(patch: &Value) -> Vec<f32> {
    let mut additive = AdditiveEngine::new();
    additive.set_num_partials(number(patch, "additivePartials", 32.0) as usize);
    additive.set_tilt(number(patch, "additiveTilt", 0.0));
    additive.set_odd_emphasis(number(patch, "additiveOdd", 0.0));
    additive.set_inharmonicity(number(patch, "additiveInharm", 0.0));

    (0..SAMPLES)
        .map(|_| additive.tick(FREQUENCY, SAMPLE_RATE))
        .collect()
}

/// The warp as `Voice::render` runs it on a one-signal oscillator: one warp over left then right, whose
/// mean goes to the filter.
fn warped(samples: &[f32], phases: &[f32], mode: u8, amount: f32) -> Vec<f32> {
    if mode == 0 || amount <= 0.001 {
        return samples.to_vec();
    }
    let mut warp = SpectralWarp::new();
    warp.set_mode(mode);
    warp.set_amount(amount);
    samples
        .iter()
        .zip(phases)
        .map(|(&sample, &phase)| {
            let left = warp.process(sample, phase);
            let right = warp.process(sample, phase);
            (left + right) * 0.5
        })
        .collect()
}

/// `patch` with `extra` fields on top.
fn with(patch: &Value, extra: Value) -> Value {
    let mut merged = patch.clone();
    if let (Some(fields), Value::Object(extra)) = (merged.as_object_mut(), extra) {
        fields.extend(extra);
    }
    merged
}

fn case(name: impl Into<String>, patch: Value) -> Case {
    Case {
        name: name.into(),
        patch,
    }
}

fn cases() -> Vec<Case> {
    let mut cases = Vec::new();

    let mut shapes = Vec::new();
    for waveform in 0..4 {
        shapes.push((
            format!("wavetable waveform {waveform}"),
            json!({ "oscEngine": WAVETABLE, "oscWaveform": waveform }),
        ));
    }
    for waveform in [0, 1, 3] {
        shapes.push((
            format!("analog waveform {waveform}"),
            json!({ "oscEngine": ANALOG, "oscWaveform": waveform }),
        ));
    }
    for width in [0.05, 0.5, 0.95] {
        shapes.push((
            format!("analog square, width {width}"),
            json!({ "oscEngine": ANALOG, "oscWaveform": 2, "pulseWidth": width }),
        ));
    }
    for (shape, patch) in &shapes {
        for mode in 0..=6 {
            for amount in [0.0, 0.0005, 0.42, 1.0] {
                cases.push(case(
                    format!("{shape}, warp {mode} at {amount}"),
                    with(patch, json!({ "warpMode": mode, "warpAmount": amount })),
                ));
            }
        }
    }

    for algorithm in 0..8 {
        for feedback in [0.0, 0.6] {
            cases.push(case(
                format!("FM algorithm {algorithm}, feedback {feedback}"),
                json!({ "oscEngine": FM, "fmAlgorithm": algorithm, "fmFeedback": feedback }),
            ));
        }
    }
    cases.push(case(
        "FM with uneven ratios and a deeper amount",
        json!({
            "oscEngine": FM,
            "fmAlgorithm": 2,
            "fmRatio2": 1.5,
            "fmRatio3": 3.7,
            "fmLevel4": 0.9,
            "fmModAmount": 2.5,
        }),
    ));

    let additive = [
        ("as it starts", json!({})),
        (
            "tilted up",
            json!({ "additivePartials": 8, "additiveTilt": 3 }),
        ),
        ("tilted down", json!({ "additiveTilt": -4 })),
        ("odd only", json!({ "additiveOdd": 1 })),
        (
            "half odd and inharmonic",
            json!({ "additiveOdd": 0.5, "additiveInharm": 0.02 }),
        ),
        (
            "stretched past Nyquist",
            json!({ "additivePartials": 64, "additiveTilt": 6, "additiveInharm": 0.1 }),
        ),
    ];
    for (label, patch) in additive {
        cases.push(case(
            format!("additive, {label}"),
            with(&patch, json!({ "oscEngine": ADDITIVE })),
        ));
    }

    // Where the warp's phase stands still, and where Analog leaves its own oscillator for the bank.
    let standing = [
        ("FM", json!({ "oscEngine": FM })),
        ("additive", json!({ "oscEngine": ADDITIVE })),
        (
            "analog sine in unison",
            json!({ "oscEngine": ANALOG, "oscWaveform": 0, "unisonVoices": 2 }),
        ),
        (
            "analog square in unison",
            json!({ "oscEngine": ANALOG, "oscWaveform": 2, "pulseWidth": 0.2, "unisonVoices": 7 }),
        ),
        (
            "wavetable in unison",
            json!({ "oscEngine": WAVETABLE, "oscWaveform": 0, "unisonVoices": 2 }),
        ),
    ];
    for (label, patch) in &standing {
        for mode in [SYNC, QUANTIZE, FORMANT] {
            cases.push(case(
                format!("{label}, warp {mode}"),
                with(patch, json!({ "warpMode": mode, "warpAmount": 0.42 })),
            ));
        }
    }

    cases
}

/// Every case rendered, with identical signals stored once.
fn rendered_fixture() -> Value {
    let kept = kept_samples();
    let mut signals: Vec<Vec<f64>> = Vec::new();
    let mut entries = Vec::new();

    for case in cases() {
        let (samples, phases) = oscillator(&case.patch);
        let mode = number(&case.patch, "warpMode", 0.0) as u8;
        let amount = number(&case.patch, "warpAmount", 0.0);
        let output = warped(&samples, &phases, mode, amount);
        let signal: Vec<f64> = kept
            .iter()
            .map(|&index| (f64::from(output[index]) * 1e6).round() / 1e6)
            .collect();

        let at = signals
            .iter()
            .position(|stored| *stored == signal)
            .unwrap_or_else(|| {
                signals.push(signal);
                signals.len() - 1
            });
        entries.push(json!({ "name": case.name, "patch": case.patch, "signal": at }));
    }

    json!({ "indices": kept, "cases": entries, "signals": signals })
}

#[test]
fn the_committed_fixture_is_what_the_engine_renders() {
    let rendered = rendered_fixture();
    if std::env::var_os(CAPTURE).is_some() {
        std::fs::write(FIXTURE, format!("{rendered}\n")).expect("write the fixture");
        return;
    }

    let committed: Value = serde_json::from_str(
        &std::fs::read_to_string(FIXTURE).expect("read the committed fixture"),
    )
    .expect("parse the committed fixture");
    assert_eq!(committed["indices"], rendered["indices"]);
    assert_eq!(committed["cases"], rendered["cases"]);

    let signals = |fixture: &Value| -> Vec<Vec<f64>> {
        serde_json::from_value(fixture["signals"].clone()).expect("signals are lists of numbers")
    };
    let (committed, rendered) = (signals(&committed), signals(&rendered));
    assert_eq!(committed.len(), rendered.len());
    for (at, (stored, fresh)) in committed.iter().zip(&rendered).enumerate() {
        assert_eq!(stored.len(), fresh.len(), "signal {at}");
        for (point, (&stored, &fresh)) in stored.iter().zip(fresh).enumerate() {
            // Room for the sixth decimal to round the other way under another maths library.
            assert!(
                (stored - fresh).abs() < 5e-6,
                "signal {at}, point {point}: the fixture holds {stored}, the engine renders {fresh}"
            );
        }
    }
}

/// What a whole voice renders for the reference note, with the filter left as a linear stage.
struct Patch {
    engine: u8,
    waveform: u8,
    unison: usize,
    pulse_width: f32,
    warp_mode: u8,
    warp_amount: f32,
    /// Grains and unison voices panned to the middle.
    centred: bool,
}

impl Patch {
    fn of(engine: u8) -> Self {
        Self {
            engine,
            waveform: 0,
            unison: 1,
            pulse_width: 0.5,
            warp_mode: 0,
            warp_amount: 0.0,
            centred: false,
        }
    }
}

/// Blocks rendered per voice: long enough for every engine to sound.
const BLOCKS: usize = 40;
const BLOCK: usize = 128;

/// One held note, set up in the order `Layer::note_on_with_channel` uses.
fn voice_render(patch: &Patch) -> Vec<f32> {
    let tables = tables();
    let mod_matrix = ModMatrix::new();
    let envelope = || AdsrTimes {
        attack: 0.001,
        decay: 5.0,
        sustain: 1.0,
        release: 1.0,
    };

    let mut voice = Voice::new(SAMPLE_RATE);
    voice.set_engine(patch.engine, SAMPLE_RATE);
    let spread = if patch.centred { 0.0 } else { 0.7 };
    voice.set_unison(patch.unison, 15.0, spread);
    if patch.centred {
        // The engine's own grain settings with no pan spread.
        voice.set_granular_params(20.0, 50.0, 0.0, 0.1, 0.0, 0.0);
    }
    voice.set_waveform(patch.waveform);
    voice.set_pulse_width(patch.pulse_width);
    voice.configure_fm(0, &[1.0, 2.0, 3.0, 4.0], &[1.0, 0.8, 0.5, 0.3], 0.0, 1.0);
    voice.note_on(NOTE, 0, 1.0, FREQUENCY, SAMPLE_RATE);
    voice.set_envelopes(envelope(), envelope());
    if patch.engine == 3 {
        voice.excite_ks(SAMPLE_RATE, 0.7);
    }

    let params = VoiceParams {
        tables: &tables,
        base_cutoff: 5_000.0,
        resonance: 1.0,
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
        warp_mode: patch.warp_mode,
        warp_amount: patch.warp_amount,
        audio_mod_rate: 0.0,
        audio_mod_depth: 0.0,
        audio_mod_target: 0,
        chaos_amount: 0.0,
        chaos_speed: 1.0,
    };

    let mut left = vec![0.0f32; BLOCKS * BLOCK];
    let mut right = vec![0.0f32; BLOCKS * BLOCK];
    for (left, right) in left.chunks_mut(BLOCK).zip(right.chunks_mut(BLOCK)) {
        voice.render(left, right, &params);
    }
    left.extend(right);
    left
}

fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0, |highest, sample| highest.max(sample.abs()))
}

/// The largest distance between `warped` and `dry` scaled by `gain`, as a share of the dry peak.
fn distance_from_gain(warped: &[f32], dry: &[f32], gain: f32) -> f32 {
    let furthest = warped
        .iter()
        .zip(dry)
        .fold(0.0f32, |furthest, (&warped, &dry)| {
            furthest.max((warped - dry * gain).abs())
        });
    furthest / peak(dry)
}

/// Sync and Formant read the phase. Handed a phase that stays at 0, Sync is the gain `1 - amount` and
/// Formant the gain `1 + amount / 2`; returns how far each render is from that gain.
fn distance_from_standing_phase(patch: Patch) -> (f32, f32) {
    const AMOUNT: f32 = 0.42;
    let dry = voice_render(&patch);
    assert!(
        peak(&dry) > 0.01,
        "engine {} is silent, so it proves nothing",
        patch.engine
    );

    let sync = voice_render(&Patch {
        warp_mode: SYNC,
        warp_amount: AMOUNT,
        ..patch
    });
    let formant = voice_render(&Patch {
        warp_mode: FORMANT,
        warp_amount: AMOUNT,
        ..patch
    });

    (
        distance_from_gain(&sync, &dry, 1.0 - AMOUNT),
        distance_from_gain(&formant, &dry, 1.0 + AMOUNT * 0.5),
    )
}

/// The panel draws this standing phase because it is what sounds. When the engine hands these engines a
/// moving phase, this fails, and the panel's calculation has to follow.
#[test]
fn the_warp_phase_stands_still_where_the_voice_does_not_read_its_own_oscillator() {
    let standing = [
        ("analog in unison", ANALOG, 2),
        ("FM", FM, 1),
        ("string", 3, 1),
        ("granular", 4, 1),
        ("additive", ADDITIVE, 1),
        ("sampler", 6, 1),
    ];
    for (name, engine, unison) in standing {
        // Centred: the voice restores a left/right balance only above a fixed threshold, so scaling a
        // stereo signal moves samples across it.
        let (sync, formant) = distance_from_standing_phase(Patch {
            unison,
            centred: true,
            ..Patch::of(engine)
        });
        assert!(
            sync < 1e-4,
            "{name}: Sync is not a plain fade, off by {sync}"
        );
        assert!(
            formant < 1e-4,
            "{name}: Formant is not a plain rise, off by {formant}"
        );
    }
}

#[test]
fn the_warp_phase_moves_with_the_wavetable_and_the_single_analog_oscillator() {
    for (name, engine, unison) in [
        ("wavetable", WAVETABLE, 1),
        ("wavetable in unison", WAVETABLE, 2),
        ("analog", ANALOG, 1),
    ] {
        let (sync, formant) = distance_from_standing_phase(Patch {
            unison,
            ..Patch::of(engine)
        });
        assert!(sync > 0.05, "{name}: Sync sounds like a plain fade");
        assert!(formant > 0.05, "{name}: Formant sounds like a plain rise");
    }
}

#[test]
fn analog_with_unison_plays_the_wavetable_bank() {
    let square = |engine, unison, pulse_width| {
        voice_render(&Patch {
            waveform: 2,
            unison,
            pulse_width,
            ..Patch::of(engine)
        })
    };

    let bank = square(WAVETABLE, 2, 0.5);
    assert!(peak(&bank) > 0.01, "the bank is silent");
    assert_eq!(square(ANALOG, 2, 0.5), bank);
    assert_eq!(square(ANALOG, 2, 0.1), bank, "pulse width reached the bank");
    // One analog voice is a different oscillator, and the width reaches it.
    assert_ne!(square(ANALOG, 1, 0.5), square(WAVETABLE, 1, 0.5));
    assert_ne!(square(ANALOG, 1, 0.1), square(ANALOG, 1, 0.5));
}
