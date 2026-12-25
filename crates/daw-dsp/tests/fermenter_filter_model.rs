//! Holds the Fermenter panel's calculated filter response to the engine that sounds it.
//!
//! The panel works the response of the six filter models out in TypeScript. This test measures the engine's
//! public filters, and a few whole voices, and compares the results with the fixture that the TypeScript spec
//! (`src/modules/Fermenter/models/__tests__/FermenterFilterEngine.spec.ts`) reads. After an intended engine
//! change, write the fixture anew:
//!
//! ```sh
//! SOURDAW_CAPTURE_FERMENTER_FILTER=1 cargo test --package daw-dsp --test fermenter_filter_model
//! ```
//!
//! The ladders' states are measured, not assumed: an engine change that stops one ringing turns this red, and
//! the fixture written anew then turns the TypeScript spec red until the calculation follows.

use daw_dsp::fermenter::envelope::AdsrTimes;
use daw_dsp::fermenter::filter::{
    DiodeLadder, FilterMode, FormantFilter, MoogLadder, Ms20Filter, SemFilter, SvfFilter,
};
use daw_dsp::fermenter::modulation::ModMatrix;
use daw_dsp::fermenter::oscillator::Wavetable;
use daw_dsp::fermenter::voice::{Voice, VoiceParams};
use serde_json::{json, Value};

const SAMPLE_RATE: f32 = 48_000.0;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/modules/Fermenter/models/__tests__/fixtures/fermenterFilterEngine.json"
);
const CAPTURE: &str = "SOURDAW_CAPTURE_FERMENTER_FILTER";

const SVF: u8 = 0;
const MOOG: u8 = 1;
const DIODE: u8 = 2;
const FORMANT: u8 = 3;
const MS20: u8 = 4;
const SEM: u8 = 5;

/// How far either side of a ladder's measured threshold the states are compared, as a share of it.
const THRESHOLD_MARGIN: f32 = 0.02;

/// A filter setting as the filters receive it.
#[derive(Clone, Copy, Debug)]
struct Setting {
    model: u8,
    mode: u8,
    cutoff: f32,
    resonance: f32,
}

impl Setting {
    fn new(model: u8, cutoff: f32, resonance: f32) -> Self {
        Self {
            model,
            mode: 0,
            cutoff,
            resonance,
        }
    }

    /// The patch fields the TypeScript side calculates this setting from.
    fn patch(&self) -> Value {
        json!({
            "filterModel": self.model,
            "filterMode": self.mode,
            "filterCutoff": self.cutoff,
            "filterResonance": self.resonance,
        })
    }
}

fn filter_mode(mode: u8) -> FilterMode {
    match mode {
        0 => FilterMode::Lowpass,
        1 => FilterMode::Highpass,
        2 => FilterMode::Bandpass,
        _ => FilterMode::Notch,
    }
}

/// The public filter of a setting, with the type and cutoff mapped as `Voice::render` maps them. The voice
/// cases below hold these mappings to the voice itself.
fn filter(setting: Setting) -> Box<dyn FnMut(f32) -> f32> {
    let Setting {
        model,
        mode,
        cutoff,
        resonance,
    } = setting;
    match model {
        SVF => {
            let mut filter = SvfFilter::new();
            filter.set_mode(filter_mode(mode));
            Box::new(move |x| filter.process(x, cutoff, resonance, SAMPLE_RATE))
        }
        MOOG => {
            let mut filter = MoogLadder::new();
            Box::new(move |x| filter.process(x, cutoff, resonance, SAMPLE_RATE))
        }
        DIODE => {
            let mut filter = DiodeLadder::new();
            Box::new(move |x| filter.process(x, cutoff, resonance, SAMPLE_RATE))
        }
        FORMANT => {
            let mut filter = FormantFilter::new();
            let morph = cutoff / 5000.0 * 4.0;
            Box::new(move |x| filter.process(x, morph, resonance, SAMPLE_RATE))
        }
        MS20 => {
            let mut filter = Ms20Filter::new();
            Box::new(move |x| filter.process(x, cutoff, resonance, SAMPLE_RATE))
        }
        SEM => {
            let mut filter = SemFilter::new();
            let morph = f32::from(mode) / 3.0;
            Box::new(move |x| filter.process(x, cutoff, resonance, morph, SAMPLE_RATE))
        }
        other => panic!("there is no filter model {other}"),
    }
}

/// The amplitude and angle sum of one frequency of a signal, fed sample by sample.
struct Bin {
    step: (f64, f64),
    phasor: (f64, f64),
    sum: (f64, f64),
}

impl Bin {
    fn new(frequency: f64) -> Self {
        let angle = std::f64::consts::TAU * frequency / f64::from(SAMPLE_RATE);
        Self {
            step: (angle.cos(), -angle.sin()),
            phasor: (1.0, 0.0),
            sum: (0.0, 0.0),
        }
    }

    fn push(&mut self, sample: f64) {
        self.sum.0 += sample * self.phasor.0;
        self.sum.1 += sample * self.phasor.1;
        let (re, im) = self.phasor;
        self.phasor = (
            re * self.step.0 - im * self.step.1,
            re * self.step.1 + im * self.step.0,
        );
    }

    fn magnitude(&self) -> f64 {
        self.sum.0.hypot(self.sum.1)
    }
}

/// Small enough for every saturating stage to be linear.
const IMPULSE: f32 = 1e-4;
const BLOCK: usize = 4_096;
const LONGEST_RESPONSE: usize = 1 << 19;

/// The levels in dB of a filter's response to a very quiet impulse, which has to die away while measured.
fn response(setting: Setting, frequencies: &[f64]) -> Vec<f64> {
    let mut process = filter(setting);
    let mut bins: Vec<Bin> = frequencies.iter().map(|&f| Bin::new(f)).collect();
    let mut died = false;

    for block in 0..LONGEST_RESPONSE / BLOCK {
        let mut peak = 0.0f32;
        for frame in 0..BLOCK {
            let input = if block == 0 && frame == 0 {
                IMPULSE
            } else {
                0.0
            };
            let output = process(input);
            peak = peak.max(output.abs());
            for bin in &mut bins {
                bin.push(f64::from(output));
            }
        }
        if peak < IMPULSE * 1e-9 {
            died = true;
            break;
        }
    }
    assert!(died, "the impulse has not died away: {setting:?}");

    bins.iter()
        .map(|bin| 20.0 * (bin.magnitude() / f64::from(IMPULSE)).log10())
        .collect()
}

fn frequencies() -> Vec<f64> {
    (0..48)
        .map(|at| (20.0 * 1000f64.powf(f64::from(at) / 47.0) * 100.0).round() / 100.0)
        .collect()
}

/// Settings whose impulse dies away. The voice sends no resonance below 0.5, so the diode ladder's settling
/// settings, all at 0.2 or lower, reach the filter only through its public `process`.
fn response_settings() -> Vec<Setting> {
    let mut settings = Vec::new();

    for model in [SVF, SEM] {
        for mode in 0..4 {
            for cutoff in [100.0, 1_000.0, 10_000.0] {
                for resonance in [0.5, 2.0, 8.0] {
                    settings.push(Setting {
                        mode,
                        ..Setting::new(model, cutoff, resonance)
                    });
                }
            }
        }
    }
    for cutoff in [100.0, 1_000.0, 10_000.0, 20_000.0] {
        for resonance in [0.5, 2.0, 8.0, 20.0] {
            settings.push(Setting::new(MS20, cutoff, resonance));
        }
    }
    // Each vowel, halfway between each pair, and past the last one.
    for cutoff in [
        20.0, 625.0, 1_250.0, 1_875.0, 2_500.0, 3_125.0, 3_750.0, 4_375.0, 5_000.0, 12_000.0,
    ] {
        for resonance in [0.5, 2.0, 8.0] {
            settings.push(Setting::new(FORMANT, cutoff, resonance));
        }
    }
    for cutoff in [100.0, 1_000.0, 5_000.0] {
        for resonance in [0.5, 1.0, 2.0] {
            settings.push(Setting::new(MOOG, cutoff, resonance));
        }
    }
    for cutoff in [100.0, 200.0, 1_000.0] {
        for resonance in [0.0, 0.1, 0.2] {
            settings.push(Setting::new(DIODE, cutoff, resonance));
        }
    }
    settings.push(Setting::new(DIODE, 5_000.0, 0.1));
    settings.push(Setting::new(DIODE, 11_000.0, 0.0));

    settings
}

/// A held sine through a whole voice with the setting's filter, measured once it has settled.
fn voice_amplitude(setting: Setting, note: u8) -> f64 {
    const SETTLE: usize = 48_000;
    const MEASURED: usize = 16_384;

    let tables = vec![Wavetable::sine()];
    let mut mod_matrix = ModMatrix::new();
    for slot in &mut mod_matrix.slots {
        slot.amount = 0.0;
    }
    let envelope = || AdsrTimes {
        attack: 0.001,
        decay: 0.001,
        sustain: 1.0,
        release: 1.0,
    };

    let mut voice = Voice::new(SAMPLE_RATE);
    voice.set_engine(0, SAMPLE_RATE);
    voice.set_waveform(0);
    voice.note_on(note, 0, 1.0, note_frequency(note), SAMPLE_RATE);
    voice.set_envelopes(envelope(), envelope());

    let params = VoiceParams {
        tables: &tables,
        base_cutoff: setting.cutoff,
        resonance: setting.resonance,
        filter_mode: filter_mode(setting.mode),
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 1e-3,
        osc_coarse: 0.0,
        osc_fine: 0.0,
        filter_model: setting.model,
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

    let mut left = vec![0.0f32; SETTLE + MEASURED];
    let mut right = vec![0.0f32; SETTLE + MEASURED];
    for (left, right) in left.chunks_mut(128).zip(right.chunks_mut(128)) {
        voice.render(left, right, &params);
    }

    let mut bin = Bin::new(f64::from(note_frequency(note)));
    for (at, &sample) in left[SETTLE..].iter().enumerate() {
        let window = 0.5 - 0.5 * (std::f64::consts::TAU * at as f64 / MEASURED as f64).cos();
        bin.push(f64::from(sample) * window);
    }
    bin.magnitude()
}

fn note_frequency(note: u8) -> f32 {
    440.0 * 2.0f32.powf((f32::from(note) - 69.0) / 12.0)
}

/// Settings as a patch stores them, some outside what the voice passes on, each with the notes measured.
fn voice_cases() -> Vec<(&'static str, Setting, Vec<u8>)> {
    let with_mode = |mode, setting: Setting| Setting { mode, ..setting };
    vec![
        (
            "cutoff above the range",
            Setting::new(SVF, 30_000.0, 1.0),
            vec![125],
        ),
        (
            "cutoff below the range",
            Setting::new(SVF, 5.0, 1.0),
            vec![33],
        ),
        (
            "resonance below the range",
            Setting::new(SVF, 1_000.0, 0.1),
            vec![83],
        ),
        (
            "resonance above the range",
            Setting::new(SVF, 1_000.0, 30.0),
            vec![83],
        ),
        ("Moog", Setting::new(MOOG, 1_000.0, 2.0), vec![69, 83]),
        (
            "formant between vowels",
            Setting::new(FORMANT, 3_000.0, 2.0),
            vec![61, 95],
        ),
        (
            "formant past the last vowel",
            Setting::new(FORMANT, 12_000.0, 2.0),
            vec![64, 77],
        ),
        ("MS-20", Setting::new(MS20, 1_000.0, 8.0), vec![69, 83]),
        ("SEM type 0", Setting::new(SEM, 1_000.0, 1.0), vec![69, 95]),
        (
            "SEM type 1",
            with_mode(1, Setting::new(SEM, 1_000.0, 1.0)),
            vec![69, 95],
        ),
        (
            "SEM type 2",
            with_mode(2, Setting::new(SEM, 1_000.0, 1.0)),
            vec![69, 95],
        ),
        (
            "SEM type 3",
            with_mode(3, Setting::new(SEM, 1_000.0, 1.0)),
            vec![69, 95],
        ),
        (
            "SVF type 1",
            with_mode(1, Setting::new(SVF, 1_000.0, 2.0)),
            vec![69, 95],
        ),
    ]
}

/// The voice's gain around the filter is the same for every setting, so a reference setting with a known
/// response takes it out.
fn voice_levels(setting: Setting, notes: &[u8]) -> (Vec<f64>, Vec<f64>) {
    let reference = Setting::new(SVF, 20_000.0, 0.5);
    let frequencies: Vec<f64> = notes
        .iter()
        .map(|&note| f64::from(note_frequency(note)))
        .collect();
    let reference_levels = response(reference, &frequencies);
    let levels = notes
        .iter()
        .zip(reference_levels)
        .map(|(&note, reference_level)| {
            let ratio = voice_amplitude(setting, note) / voice_amplitude(reference, note);
            20.0 * ratio.log10() + reference_level
        })
        .collect();

    (frequencies, levels)
}

const START: f32 = 1e-6;

/// A filter at rest can hold a last-bit residue for good in single precision, far below this.
const RESIDUE: f32 = 1e-20;

/// Whether the filter still rings at the same strength or more long after a very quiet impulse.
fn rings_on(setting: Setting) -> bool {
    const LENGTH: usize = 1 << 19;

    let mut process = filter(setting);
    let (mut earlier, mut later) = (0.0f32, 0.0f32);
    for frame in 0..LENGTH {
        let output = process(if frame == 0 { START } else { 0.0 }).abs();
        if frame >= LENGTH / 4 * 3 {
            later = later.max(output);
        } else if frame >= LENGTH / 2 {
            earlier = earlier.max(output);
        }
    }

    later > RESIDUE && later >= earlier * 0.9
}

/// The resonance at which a ladder starts to ring on, found by halving.
fn threshold(model: u8, cutoff: f32) -> f32 {
    let (mut rests, mut rings) = (0.0f32, if model == MOOG { 4.0 } else { 1.0 });
    assert!(
        rings_on(Setting::new(model, cutoff, rings)),
        "model {model} at {cutoff} Hz never rings"
    );
    for _ in 0..20 {
        let middle = (rests + rings) / 2.0;
        if rings_on(Setting::new(model, cutoff, middle)) {
            rings = middle;
        } else {
            rests = middle;
        }
    }
    rings
}

/// The frequency a ladder rings at while it grows out of a very quiet impulse, from its rising zero
/// crossings over the second half of the growth.
fn ringing_frequency(setting: Setting) -> f64 {
    let mut process = filter(setting);
    let mut grown = Vec::new();
    for frame in 0..1 << 19 {
        let output = f64::from(process(if frame == 0 { 1e-9 } else { 0.0 }));
        grown.push(output);
        if output.abs() > 1e-4 {
            break;
        }
    }

    let crossings: Vec<f64> = grown[grown.len() / 2..]
        .windows(2)
        .enumerate()
        .filter(|(_, pair)| pair[0] < 0.0 && pair[1] >= 0.0)
        .map(|(at, pair)| at as f64 + pair[0] / (pair[0] - pair[1]))
        .collect();
    assert!(
        crossings.len() > 3,
        "too few periods to measure: {setting:?}"
    );
    let span = crossings[crossings.len() - 1] - crossings[0];

    (crossings.len() - 1) as f64 * f64::from(SAMPLE_RATE) / span
}

struct Ladders {
    states: Vec<Value>,
    ringing: Vec<Value>,
}

fn ladders() -> Ladders {
    let mut states = Vec::new();
    let mut ringing = Vec::new();
    let state = |setting: Setting| {
        let mut entry = setting.patch();
        entry["ringsOn"] = json!(rings_on(setting));
        entry
    };

    let moog_cutoffs = vec![20.0, 200.0, 1_000.0, 5_000.0, 11_000.0, 13_000.0, 20_000.0];
    // Above a quarter of the sample rate a single diode stage rings on its own.
    let diode_cutoffs = vec![
        20.0, 200.0, 1_000.0, 5_000.0, 11_000.0, 11_900.0, 12_100.0, 13_000.0, 20_000.0,
    ];
    let moog_resonances = vec![0.5, 1.0, 2.0, 3.0, 4.0, 8.0, 20.0];
    let diode_resonances = vec![0.0, 0.02, 0.1, 0.2, 0.5, 1.0, 8.0];

    for (model, cutoffs, resonances) in [
        (MOOG, moog_cutoffs, moog_resonances),
        (DIODE, diode_cutoffs, diode_resonances),
    ] {
        for cutoff in cutoffs {
            let edge =
                (model == MOOG || cutoff < SAMPLE_RATE / 4.0).then(|| threshold(model, cutoff));
            for &resonance in &resonances {
                let too_close =
                    edge.is_some_and(|edge| (resonance / edge - 1.0).abs() < THRESHOLD_MARGIN);
                if !too_close {
                    states.push(state(Setting::new(model, cutoff, resonance)));
                }
            }
            let Some(edge) = edge else {
                continue;
            };
            let above = Setting::new(model, cutoff, edge * (1.0 + THRESHOLD_MARGIN));
            states.push(state(Setting::new(
                model,
                cutoff,
                edge * (1.0 - THRESHOLD_MARGIN),
            )));
            states.push(state(above));
            let mut entry = above.patch();
            entry["frequency"] = json!(ringing_frequency(above));
            ringing.push(entry);
        }
    }

    Ladders { states, ringing }
}

fn rounded(levels: &[f64]) -> Vec<f64> {
    levels
        .iter()
        .map(|level| (level * 1e4).round() / 1e4)
        .collect()
}

fn measured_fixture() -> Value {
    let frequencies = frequencies();
    let responses: Vec<Value> = response_settings()
        .into_iter()
        .map(|setting| {
            json!({
                "name": format!(
                    "model {} type {}, {} Hz, resonance {}",
                    setting.model, setting.mode, setting.cutoff, setting.resonance
                ),
                "setting": setting.patch(),
                "levels": rounded(&response(setting, &frequencies)),
            })
        })
        .collect();
    let voices: Vec<Value> = voice_cases()
        .into_iter()
        .map(|(name, setting, notes)| {
            let (measured_at, levels) = voice_levels(setting, &notes);
            json!({
                "name": name,
                "setting": setting.patch(),
                "frequencies": measured_at,
                "levels": rounded(&levels),
            })
        })
        .collect();
    let Ladders { states, ringing } = ladders();

    json!({
        "frequencies": frequencies,
        "responses": responses,
        "voices": voices,
        "states": states,
        "ringing": ringing,
    })
}

/// Equal in shape, names and states; numbers within the room another maths library needs. Levels this far
/// down are rounding noise of single precision and are not held to each other.
fn assert_matches(committed: &Value, fresh: &Value, at: &str) {
    match (committed, fresh) {
        (Value::Number(stored), Value::Number(measured)) => {
            let (stored, measured) = (stored.as_f64().unwrap(), measured.as_f64().unwrap());
            let room = 0.01f64.max(measured.abs() * 1e-4);
            assert!(
                (stored - measured).abs() <= room || (stored < -100.0 && measured < -100.0),
                "{at}: the fixture holds {stored}, the engine gives {measured}"
            );
        }
        (Value::Array(stored), Value::Array(measured)) => {
            assert_eq!(stored.len(), measured.len(), "{at}");
            for (index, (stored, measured)) in stored.iter().zip(measured).enumerate() {
                assert_matches(stored, measured, &format!("{at}[{index}]"));
            }
        }
        (Value::Object(stored), Value::Object(measured)) => {
            assert_eq!(stored.len(), measured.len(), "{at}");
            for (key, measured) in measured {
                assert_matches(&stored[key], measured, &format!("{at}.{key}"));
            }
        }
        _ => assert_eq!(committed, fresh, "{at}"),
    }
}

#[test]
fn the_committed_fixture_is_what_the_engine_does() {
    let measured = measured_fixture();
    if std::env::var_os(CAPTURE).is_some() {
        std::fs::write(FIXTURE, format!("{measured}\n")).expect("write the fixture");
        return;
    }

    let committed: Value = serde_json::from_str(
        &std::fs::read_to_string(FIXTURE).expect("read the committed fixture"),
    )
    .expect("parse the committed fixture");
    assert_matches(&committed, &measured, "fixture");
}
