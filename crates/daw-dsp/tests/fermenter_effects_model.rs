//! Holds the pictures of the Fermenter panel's Effects tab to the engine that sounds them.
//!
//! The panel works out what each effect does in TypeScript. This test measures the engine's public effects,
//! and a whole voice for the voice drive, and compares the results with the fixture that the TypeScript spec
//! (`src/modules/Fermenter/models/__tests__/FermenterEffectsEngine.spec.ts`) reads. After an intended engine
//! change, write the fixture anew:
//!
//! ```sh
//! SOURDAW_CAPTURE_FERMENTER_EFFECTS=1 cargo test --package daw-dsp --test fermenter_effects_model
//! ```

use daw_dsp::fermenter::effects::{
    Compressor, CompressorSettings, Distortion, StereoChorus, StereoDelay, StereoPhaser,
};
use daw_dsp::fermenter::envelope::AdsrTimes;
use daw_dsp::fermenter::filter::FilterMode;
use daw_dsp::fermenter::modulation::ModMatrix;
use daw_dsp::fermenter::oscillator::Wavetable;
use daw_dsp::fermenter::voice::{Voice, VoiceParams};
use serde_json::{json, Value};

const SAMPLE_RATE: f32 = 48_000.0;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/modules/Fermenter/models/__tests__/fixtures/fermenterEffectsEngine.json"
);
const CAPTURE: &str = "SOURDAW_CAPTURE_FERMENTER_EFFECTS";

fn rounded(value: f32) -> f64 {
    (f64::from(value) * 1e6).round() / 1e6
}

/// The left channel of a held A4 through a whole voice with its filter wide open, once it has settled.
fn voice_output(drive: f32) -> Vec<f32> {
    const SETTLE: usize = 48_000;
    const MEASURED: usize = 128;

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
    voice.note_on(69, 0, 1.0, 440.0, SAMPLE_RATE);
    voice.set_envelopes(envelope(), envelope());

    let params = VoiceParams {
        tables: &tables,
        base_cutoff: 20_000.0,
        resonance: 0.5,
        filter_mode: FilterMode::Lowpass,
        filter_drive: 0.0,
        filter_keytrack: 0.0,
        lfo_rate: 0.0,
        lfo_shape: 0,
        lfo_filter_amount: 0.0,
        mod_matrix: &mod_matrix,
        sample_rate: SAMPLE_RATE,
        osc_level: 1.0,
        osc_coarse: 0.0,
        osc_fine: 0.0,
        filter_model: 0,
        mseg_to_filter: 0.0,
        seq_rate: 4.0,
        seq_to_pitch: 0.0,
        per_voice_drive: drive,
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
    left.split_off(SETTLE)
}

/// The same moment of the same voice without drive and with it.
fn voice_cases() -> Vec<Value> {
    let dry = voice_output(0.0);
    [0.0005f32, 0.5, 3.0, 10.0]
        .into_iter()
        .map(|drive| {
            let driven = voice_output(drive);
            json!({
                "drive": rounded(drive),
                "inputs": dry.iter().step_by(4).map(|&x| rounded(x)).collect::<Vec<_>>(),
                "outputs": driven.iter().step_by(4).map(|&x| rounded(x)).collect::<Vec<_>>(),
            })
        })
        .collect()
}

/// A level held until the tone filter has settled on it.
fn distortion_output(input: f32, drive: f32, tone: f32, mix: f32) -> f32 {
    let mut distortion = Distortion::new();
    let mut left = vec![input; 2_048];
    let mut right = vec![input; 2_048];
    distortion.process_block(&mut left, &mut right, drive, tone, mix);
    left[left.len() - 1]
}

fn distortion_cases() -> Vec<Value> {
    let inputs: Vec<f32> = (-8..=8).map(|step| step as f32 / 8.0).collect();
    [
        (0.0f32, 0.5f32, 1.0f32),
        (1.0, 0.5, 1.0),
        (3.0, 0.0, 0.5),
        (3.0, 1.0, 0.5),
        (10.0, 0.5, 1.0),
    ]
    .into_iter()
    .map(|(drive, tone, mix)| {
        json!({
            "drive": rounded(drive),
            "tone": rounded(tone),
            "mix": rounded(mix),
            "inputs": inputs.iter().map(|&x| rounded(x)).collect::<Vec<_>>(),
            "outputs": inputs
                .iter()
                .map(|&x| rounded(distortion_output(x, drive, tone, mix)))
                .collect::<Vec<_>>(),
        })
    })
    .collect()
}

/// The level in dB a held level comes out at once the detector has settled on it.
fn compressor_output_db(input_db: f32, settings: CompressorSettings) -> f32 {
    let input = 10.0f32.powf(input_db / 20.0);
    let mut compressor = Compressor::new();
    let mut left = vec![input; 24_000];
    let mut right = vec![input; 24_000];
    compressor.process_block(&mut left, &mut right, settings, SAMPLE_RATE);
    20.0 * left[left.len() - 1].log10()
}

fn compressor_cases() -> Vec<Value> {
    let inputs: Vec<f32> = (0..=12).map(|step| -60.0 + step as f32 * 5.0).collect();
    [
        (-20.0f32, 4.0f32, 1.0f32),
        (-20.0, 4.0, 0.5),
        (-60.0, 20.0, 1.0),
        (-10.0, 1.0, 1.0),
        (-33.0, 2.5, 0.8),
    ]
    .into_iter()
    .map(|(threshold, ratio, mix)| {
        let settings = CompressorSettings {
            threshold,
            ratio,
            attack: 0.1,
            release: 10.0,
            mix,
        };
        json!({
            "threshold": rounded(threshold),
            "ratio": rounded(ratio),
            "mix": rounded(mix),
            "inputsDb": inputs.iter().map(|&x| rounded(x)).collect::<Vec<_>>(),
            "outputsDb": inputs
                .iter()
                .map(|&x| rounded(compressor_output_db(x, settings)))
                .collect::<Vec<_>>(),
        })
    })
    .collect()
}

/// A delay length a hair off a whole sample splits a repeat over one more sample at each pass, so a repeat is
/// summed this far either side: more than the twentieth spreads, and far from the next, 4800 samples on at least.
const ECHO_REACH: usize = 32;
const DELAY_SPAN: usize = 96_000;

/// The dry sample and the repeats of one pulse on both sides, over two seconds.
fn delay_cases() -> Vec<Value> {
    [
        (375.0f32, 0.35f32, 0.3f32),
        (100.0, 0.8, 1.0),
        (500.0, 0.0, 0.5),
        (1_200.0, 0.95, 0.6),
    ]
    .into_iter()
    .map(|(time, feedback, mix)| {
        let mut delay = StereoDelay::new(SAMPLE_RATE);
        let mut left = vec![0.0f32; DELAY_SPAN + ECHO_REACH + 1];
        let mut right = left.clone();
        left[0] = 1.0;
        right[0] = 1.0;
        delay.process_block(&mut left, &mut right, time, feedback, mix);
        let period = (time * SAMPLE_RATE / 1_000.0).round() as usize;
        let pulses: Vec<Value> = (0..=DELAY_SPAN / period)
            .filter_map(|repeat| {
                let frame = repeat * period;
                let level: f32 = left[frame.saturating_sub(ECHO_REACH)..=frame + ECHO_REACH]
                    .iter()
                    .sum();
                (repeat == 0 || level >= 0.005).then(|| {
                    json!({
                        "ms": rounded(frame as f32 * 1_000.0 / SAMPLE_RATE),
                        "level": rounded(level),
                    })
                })
            })
            .collect();
        json!({
            "time": rounded(time),
            "feedback": rounded(feedback),
            "mix": rounded(mix),
            "pulses": pulses,
        })
    })
    .collect()
}

/// The chorus's delay over two seconds, read off a ramp: a fully wet ramp comes out as many samples low as
/// the tap stands behind.
fn chorus_cases() -> Vec<Value> {
    [(1.2f32, 0.4f32), (0.5, 1.0), (5.0, 0.0)]
        .into_iter()
        .map(|(rate, depth)| {
            let ramp: Vec<f32> = (0..96_000).map(|frame| frame as f32).collect();
            let mut left = ramp.clone();
            let mut right = ramp;
            StereoChorus::new(SAMPLE_RATE).process_block(&mut left, &mut right, rate, depth, 1.0);
            let frames: Vec<usize> = (1..40).map(|step| step * 2_400).collect();
            let delay_ms = |channel: &[f32], frame: usize| {
                rounded((frame as f32 - channel[frame]) * 1_000.0 / SAMPLE_RATE)
            };
            json!({
                "rate": rounded(rate),
                "depth": rounded(depth),
                "atSeconds": frames
                    .iter()
                    .map(|&frame| rounded(frame as f32 / SAMPLE_RATE))
                    .collect::<Vec<_>>(),
                "leftMs": frames.iter().map(|&frame| delay_ms(&left, frame)).collect::<Vec<_>>(),
                "rightMs": frames.iter().map(|&frame| delay_ms(&right, frame)).collect::<Vec<_>>(),
            })
        })
        .collect()
}

/// The phaser's level in the middle of its sweep: a rate of zero holds the left side there.
fn phaser_cases() -> Vec<Value> {
    let frequencies: Vec<f64> = (0..48)
        .map(|at| (20.0 * 1000f64.powf(f64::from(at) / 47.0) * 100.0).round() / 100.0)
        .collect();
    [(0.5f32, 0.5f32), (0.0, 0.4), (1.0, 0.7)]
        .into_iter()
        .map(|(depth, mix)| {
            let mut left = vec![0.0f32; 1 << 14];
            let mut right = vec![0.0f32; 1 << 14];
            left[0] = 1.0;
            right[0] = 1.0;
            StereoPhaser::new(SAMPLE_RATE).process_block(&mut left, &mut right, 0.0, depth, mix);
            let levels: Vec<f64> = frequencies
                .iter()
                .map(|&frequency| {
                    let step = std::f64::consts::TAU * frequency / f64::from(SAMPLE_RATE);
                    let (re, im) = left.iter().enumerate().fold((0.0, 0.0), |sum, (at, &x)| {
                        let angle = step * at as f64;
                        (
                            sum.0 + f64::from(x) * angle.cos(),
                            sum.1 - f64::from(x) * angle.sin(),
                        )
                    });
                    (20.0 * f64::hypot(re, im).max(1e-6).log10() * 1e4).round() / 1e4
                })
                .collect();
            json!({
                "depth": rounded(depth),
                "mix": rounded(mix),
                "frequencies": frequencies,
                "levelsDb": levels,
            })
        })
        .collect()
}

fn measured_fixture() -> Value {
    json!({
        "voice": voice_cases(),
        "distortion": distortion_cases(),
        "compressor": compressor_cases(),
        "delay": delay_cases(),
        "chorus": chorus_cases(),
        "phaser": phaser_cases(),
    })
}

/// Equal in shape and names; numbers within the room another maths library needs.
fn assert_matches(committed: &Value, fresh: &Value, at: &str) {
    match (committed, fresh) {
        (Value::Number(stored), Value::Number(measured)) => {
            let (stored, measured) = (stored.as_f64().unwrap(), measured.as_f64().unwrap());
            let room = 0.01f64.max(measured.abs() * 1e-4);
            assert!(
                (stored - measured).abs() <= room,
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
fn the_committed_effects_fixture_is_what_the_engine_does() {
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
