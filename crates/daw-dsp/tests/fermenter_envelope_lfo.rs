//! Holds the Fermenter panel's envelope and LFO pictures to the engine that sounds them.
//!
//! The panel works both shapes out in TypeScript. This test reads them from the engine's public `Envelope` and
//! `Lfo` and compares the readings with the fixture that the TypeScript spec
//! (`src/modules/Fermenter/models/__tests__/FermenterEnvelopeLfoEngine.spec.ts`) reads. After an intended
//! engine change, write the fixture anew:
//!
//! ```sh
//! SOURDAW_CAPTURE_FERMENTER_ENVELOPE=1 cargo test --package daw-dsp --test fermenter_envelope_lfo
//! ```

use daw_dsp::fermenter::envelope::Envelope;
use daw_dsp::fermenter::lfo::{Lfo, LfoShape};
use serde_json::{json, Value};

const SAMPLE_RATE: f32 = 48_000.0;
const POINTS: u32 = 16;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/modules/Fermenter/models/__tests__/fixtures/fermenterEnvelopeLfo.json"
);
const CAPTURE: &str = "SOURDAW_CAPTURE_FERMENTER_ENVELOPE";
/// How far a reading may move before the fixture counts as stale.
const TOLERANCE: f64 = 1e-6;

/// Attack, decay, sustain and release. The attacks stay short of 0.7 s: past it the engine's level stops
/// short of the 0.999 that ends an attack, which the picture does not draw.
const SETTINGS: [(f32, f32, f32, f32); 3] = [
    (0.001, 0.001, 0.7, 0.001),
    (0.05, 0.1, 0.3, 0.2),
    (0.4, 0.4, 0.5, 5.0),
];

/// Reads `POINTS` levels from an envelope in one stage, evenly over `time * ln(1000)`, each with the share of
/// that length it was really read at.
fn stage(envelope: &mut Envelope, time: f32) -> Vec<Value> {
    let length = f64::from(time) * f64::from(SAMPLE_RATE) * 1000_f64.ln();
    let mut ticked = 0_u64;

    (1..=POINTS)
        .map(|point| {
            let until = (length * f64::from(point) / f64::from(POINTS)).round() as u64;
            while ticked < until {
                envelope.tick();
                ticked += 1;
            }
            json!({ "share": ticked as f64 / length, "level": envelope.get_level() })
        })
        .collect()
}

fn started(attack: f32, decay: f32, sustain: f32, release: f32) -> Envelope {
    let mut envelope = Envelope::new(SAMPLE_RATE);
    envelope.set_params(attack, decay, sustain, release);
    envelope.note_on();
    envelope
}

fn envelope_readings((attack, decay, sustain, release): (f32, f32, f32, f32)) -> Value {
    // With the sustain at the top, nothing moves the level after the attack has ended.
    let attack_levels = stage(&mut started(attack, 5.0, 1.0, release), attack);

    let mut decaying = started(0.001, decay, sustain, release);
    while decaying.get_level() < 1.0 {
        decaying.tick();
    }
    let decay_levels = stage(&mut decaying, decay);

    let mut releasing = started(0.001, 0.001, sustain, release);
    for _ in 0..2_000 {
        releasing.tick();
    }
    assert_eq!(releasing.get_level(), sustain, "the release starts at the sustain");
    releasing.note_off();
    let release_levels = stage(&mut releasing, release);

    json!({
        "attack": attack,
        "decay": decay,
        "sustain": sustain,
        "release": release,
        "attackLevels": attack_levels,
        "decayLevels": decay_levels,
        "releaseLevels": release_levels,
    })
}

/// One cycle of a shape read at `POINTS` phases: at a sample rate of `POINTS` and a rate of 1 Hz each tick moves
/// the phase by exactly one of them. `atRest` is the value a rate of 0 Hz holds.
fn lfo_readings(number: u8, shape: LfoShape) -> Value {
    let mut lfo = Lfo::new();
    lfo.set_shape(shape);
    let values: Vec<Value> = (1..=POINTS)
        .map(|point| {
            let value = lfo.tick(1.0, POINTS as f32);
            json!({ "phase": f64::from(point % POINTS) / f64::from(POINTS), "value": value })
        })
        .collect();

    lfo.reset();
    json!({ "shape": number, "values": values, "atRest": lfo.tick(0.0, SAMPLE_RATE) })
}

fn readings() -> Value {
    let shapes = [
        LfoShape::Sine,
        LfoShape::Triangle,
        LfoShape::Saw,
        LfoShape::Square,
    ];

    json!({
        "envelopes": SETTINGS.map(envelope_readings),
        "lfo": (0_u8..).zip(shapes).map(|(number, shape)| lfo_readings(number, shape)).collect::<Vec<_>>(),
    })
}

fn assert_close(read: &Value, stored: &Value, at: &str) {
    match (read, stored) {
        (Value::Number(read), Value::Number(stored)) => {
            let difference = (read.as_f64().unwrap() - stored.as_f64().unwrap()).abs();
            assert!(difference <= TOLERANCE, "{at}: read {read}, stored {stored}");
        }
        (Value::Array(read), Value::Array(stored)) => {
            assert_eq!(read.len(), stored.len(), "{at}: a different number of readings");
            for (index, (read, stored)) in read.iter().zip(stored).enumerate() {
                assert_close(read, stored, &format!("{at}[{index}]"));
            }
        }
        (Value::Object(read), Value::Object(stored)) => {
            assert_eq!(read.len(), stored.len(), "{at}: different fields");
            for (key, read) in read {
                assert_close(read, &stored[key], &format!("{at}.{key}"));
            }
        }
        _ => panic!("{at}: read {read}, stored {stored}"),
    }
}

#[test]
fn the_fixture_holds_what_the_engine_plays() {
    let read = readings();
    if std::env::var_os(CAPTURE).is_some() {
        let text = format!("{}\n", serde_json::to_string_pretty(&read).unwrap());
        std::fs::write(FIXTURE, text).unwrap();
        return;
    }

    let text = std::fs::read_to_string(FIXTURE)
        .unwrap_or_else(|error| panic!("{FIXTURE}: {error}. Capture it with {CAPTURE}=1."));
    assert_close(&read, &serde_json::from_str(&text).unwrap(), "fixture");
}
