//! Holds the Fermenter panel's EQ picture to the engine that sounds it.
//!
//! The panel works out the three bands' response in TypeScript. This test measures the engine's public EQ and
//! compares the result with the fixture that the TypeScript spec
//! (`src/modules/Fermenter/models/__tests__/FermenterEqEngine.spec.ts`) reads. After an intended engine
//! change, write the fixture anew:
//!
//! ```sh
//! SOURDAW_CAPTURE_FERMENTER_EQ=1 cargo test --package daw-dsp --test fermenter_eq_model
//! ```

use daw_dsp::fermenter::effects::ParametricEq;
use serde_json::{json, Value};

const SAMPLE_RATE: f32 = 48_000.0;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/modules/Fermenter/models/__tests__/fixtures/fermenterEqEngine.json"
);
const CAPTURE: &str = "SOURDAW_CAPTURE_FERMENTER_EQ";

/// Frequency in Hz, gain in dB and Q of the low, mid and high band.
type Bands = [(f32, f32, f32); 3];

const CASES: [Bands; 4] = [
    // One boost, the other bands flat.
    [
        (100.0, 12.0, 1.0),
        (1_000.0, 0.0, 1.0),
        (8_000.0, 0.0, 1.0),
    ],
    // All three at once, narrow and wide.
    [
        (100.0, -9.0, 0.5),
        (1_000.0, 18.0, 4.0),
        (8_000.0, -24.0, 2.0),
    ],
    // Only the mid band is past the threshold the engine skips a band at.
    [
        (200.0, 0.1, 1.0),
        (1_000.0, 0.2, 1.0),
        (5_000.0, -0.1, 1.0),
    ],
    // Values beyond every clamp.
    [
        (5.0, 40.0, 0.01),
        (1_000.0, 0.0, 1.0),
        (30_000.0, -30.0, 50.0),
    ],
];

fn rounded(value: f32) -> f64 {
    (f64::from(value) * 1e6).round() / 1e6
}

/// The level at each frequency of the EQ's answer to one pulse.
fn levels_db(bands: Bands, frequencies: &[f64]) -> Vec<f64> {
    let mut eq = ParametricEq::new();
    for (index, (frequency, gain, q)) in bands.into_iter().enumerate() {
        eq.set_band(index, frequency, gain, q, SAMPLE_RATE);
    }
    let mut left = vec![0.0f32; 1 << 17];
    let mut right = vec![0.0f32; 1 << 17];
    left[0] = 1.0;
    right[0] = 1.0;
    eq.process_block(&mut left, &mut right);

    frequencies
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
        .collect()
}

fn measured_fixture() -> Value {
    let frequencies: Vec<f64> = (0..48)
        .map(|at| (20.0 * 1000f64.powf(f64::from(at) / 47.0) * 100.0).round() / 100.0)
        .collect();
    let cases: Vec<Value> = CASES
        .into_iter()
        .map(|bands| {
            json!({
                "bands": bands
                    .iter()
                    .map(|&(frequency, gain, q)| json!({
                        "frequency": rounded(frequency),
                        "gain": rounded(gain),
                        "q": rounded(q),
                    }))
                    .collect::<Vec<_>>(),
                "frequencies": frequencies,
                "levelsDb": levels_db(bands, &frequencies),
            })
        })
        .collect();
    json!({ "cases": cases })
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
fn the_committed_eq_fixture_is_what_the_engine_does() {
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
