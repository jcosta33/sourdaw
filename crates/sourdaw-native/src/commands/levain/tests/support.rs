use daw_dsp::levain::LevainInstance;
use serde_json::{json, Value};

use super::super::store::LevainBankStore;

pub(super) const BANK: &str = "strings@1";
pub(super) const SAMPLE: &str = "a3.wav";
pub(super) const NOTE: u8 = 69;
pub(super) const VELOCITY: u8 = 100;
pub(super) const RUN_FRAMES: usize = 128;

/// One second of a 440 Hz sine at `rate`, mono, with 5 ms fades so the
/// material has no edge transient of its own to mistake for content.
pub(super) fn sine(rate: u32) -> Vec<f32> {
    let frames = rate as usize;
    let fade = (rate as f32 * 0.005) as usize;
    (0..frames)
        .map(|frame| {
            let phase = std::f32::consts::TAU * 440.0 * (frame as f32) / (rate as f32);
            let gain = (frame.min(frames - 1 - frame) as f32 / fade as f32).min(1.0);
            phase.sin() * gain
        })
        .collect()
}

pub(super) fn pcm_bytes(samples: &[f32]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect()
}

/// The one-zone layout every case here commits: full key and velocity
/// range, no loop, and an envelope that opens instantly so a render of a
/// few runs already carries the sample.
pub(super) fn one_zone_layout(sample_id: &str) -> Value {
    json!({
        "zones": [{
            "sampleId": sample_id,
            "articulationId": 0,
            "rootNote": NOTE,
            "loKey": 0,
            "hiKey": 127,
            "loVel": 0,
            "hiVel": 127,
            "rrPos": 0,
            "rrLen": 1,
            "micId": 0,
            "isRelease": false,
            "loopMode": "none",
            "loopStart": 0,
            "loopEnd": 0,
            "loopCrossfade": 0,
            "gainDb": 0.0,
            "attack": 0.0,
            "decay": 0.0,
            "sustain": 1.0,
            "release": 0.05
        }],
        "legatoTransitions": [],
        "numArticulations": 1,
        "numMics": 1
    })
}

/// A store holding one committed mono bank authored at `rate`.
pub(super) fn committed_bank(rate: u32) -> LevainBankStore {
    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");
    store
        .add_sample(BANK, SAMPLE, f64::from(rate), 1, &pcm_bytes(&sine(rate)))
        .expect("the bank takes its one sample");
    store
        .commit(
            BANK,
            serde_json::from_value(one_zone_layout(SAMPLE)).expect("the layout reads"),
        )
        .expect("the bank commits");
    store
}

/// `frames` rendered from `instance`, driven the way the native body drives
/// it: one `process` call per run, reading both channel buffers after it.
pub(super) fn render(instance: &mut LevainInstance, frames: usize) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut rendered = 0;
    while rendered < frames {
        let run = (frames - rendered).min(RUN_FRAMES);
        let rendered_left = instance.process(run as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: `rendered_left` is the instrument's own left buffer,
        // sized at `LEVAIN_BLOCK_FRAMES` by its constructor and never
        // resized; `run` is at most `RUN_FRAMES`, well inside that, and
        // nothing mutates the instrument between the render and this read.
        left.extend_from_slice(unsafe { std::slice::from_raw_parts(rendered_left, run) });
        // SAFETY: `rendered_right` is the instrument's separate right
        // buffer, sized and left untouched exactly as the left one above.
        right.extend_from_slice(unsafe { std::slice::from_raw_parts(rendered_right, run) });
        rendered += run;
    }
    (left, right)
}

pub(super) fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0_f32, |loudest, sample| loudest.max(sample.abs()))
}

/// The frequency implied by the rising zero crossings in `samples`,
/// rendered at `rate`.
pub(super) fn implied_frequency(samples: &[f32], rate: f32) -> f32 {
    let mut first = None;
    let mut last = 0usize;
    let mut crossings = 0usize;
    for index in 1..samples.len() {
        if samples[index - 1] <= 0.0 && samples[index] > 0.0 {
            if first.is_none() {
                first = Some(index);
            }
            last = index;
            crossings += 1;
        }
    }
    let first = first.expect("the rendered material crosses zero at least once");
    assert!(
        crossings > 2,
        "the rendered material has too few crossings to imply a frequency"
    );
    (crossings - 1) as f32 * rate / (last - first) as f32
}

pub(super) fn within_one_percent(measured: f32, expected: f32) -> bool {
    (measured - expected).abs() / expected < 0.01
}

/// Why a build refused. `LevainInstance` carries no `Debug`, so
/// `expect_err` is unavailable and the refusal is taken by pattern.
pub(super) fn build_refusal_at(store: &mut LevainBankStore, rate: f32, why: &str) -> String {
    match store.build_instance(BANK, rate) {
        Ok(_) => panic!("{why}"),
        Err(refusal) => refusal.to_string(),
    }
}

pub(super) fn build_refusal(store: &mut LevainBankStore, why: &str) -> String {
    build_refusal_at(store, 48_000.0, why)
}
