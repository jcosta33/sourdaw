use assert_no_alloc::assert_no_alloc;
use daw_dsp::toaster::{engine::ToasterEngine, engines::DrumEngineType};

#[cfg(debug_assertions)]
#[global_allocator]
static ALLOCATOR: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;

const SAMPLE_RATE: f32 = 48_000.0;
const QUANTUM: usize = 128;
const BLOCKS: usize = 256;
const PAD: u8 = 0;
const NOTE: u8 = 60;
const VELOCITY: f32 = 112.0;
const HIT_LOCK_ID: u32 = 6;
const TONE_LOCK_ID: u32 = 7;
const SOUND_LOCK_ID: u32 = 16;

fn engine_for(
    sample_rate: f32,
    kind: DrumEngineType,
    hit: f32,
    tone: f32,
    shaping: f32,
) -> ToasterEngine {
    let mut engine = ToasterEngine::new(sample_rate, 1);
    engine.set_param("percussion_shaping", shaping);
    engine.set_pad_param(PAD, "engine_type", kind as u8 as f32);
    engine.set_pad_param(PAD, "decay", hit);
    engine.set_pad_param(PAD, "tone", tone);
    engine
}

fn fm_engine(sample_rate: f32, tone: f32, amount: Option<f32>, shaping: f32) -> ToasterEngine {
    let mut engine = engine_for(sample_rate, DrumEngineType::FmPerc, 0.005, tone, shaping);
    engine.set_pad_param(PAD, "base_freq", 235.0);
    engine.set_pad_param(PAD, "mod_ratio", 2.71);
    engine.set_pad_param(PAD, "feedback", 0.12);
    if let Some(amount) = amount {
        engine.set_pad_param(PAD, "mod_amount", amount);
    }
    engine
}

fn render(engine: &mut ToasterEngine) -> Vec<f32> {
    let mut pcm = Vec::with_capacity(BLOCKS * QUANTUM);
    let mut left = [0.0; QUANTUM];
    let mut right = [0.0; QUANTUM];
    for _ in 0..BLOCKS {
        assert_no_alloc(|| engine.process_block(&mut left, &mut right));
        assert_eq!(left.map(f32::to_bits), right.map(f32::to_bits));
        pcm.extend_from_slice(&left);
    }
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    assert!(peak(&pcm) > 0.0, "the pad must sound");
    pcm
}

fn strike(engine: &mut ToasterEngine, velocity: f32) -> Vec<f32> {
    assert_no_alloc(|| engine.note_on(PAD, velocity, NOTE));
    render(engine)
}

fn assert_same_pcm(actual: &[f32], expected: &[f32], context: &str) {
    assert_eq!(actual.len(), expected.len());
    assert!(
        actual
            .iter()
            .zip(expected)
            .all(|(a, b)| a.to_bits() == b.to_bits()),
        "{context}"
    );
}

fn energy(pcm: &[f32]) -> f64 {
    pcm.iter().map(|&x| f64::from(x).powi(2)).sum()
}

fn peak(pcm: &[f32]) -> f32 {
    pcm.iter().fold(0.0, |peak, sample| peak.max(sample.abs()))
}

// First-difference energy weights higher frequencies. Dividing by signal energy
// makes the measurement invariant to a constant gain.
fn brightness(pcm: &[f32]) -> f64 {
    let differences: f64 = pcm
        .windows(2)
        .map(|frame| (f64::from(frame[1]) - f64::from(frame[0])).powi(2))
        .sum();
    (differences + f64::from(pcm[0]).powi(2)) / energy(pcm)
}

#[test]
fn circuit_hit_controls_the_tail_at_both_rates() {
    for kind in [DrumEngineType::Clave808, DrumEngineType::Rimshot808] {
        for rate in [44_100.0, SAMPLE_RATE] {
            for velocity in [36.0, VELOCITY] {
                let short = strike(&mut engine_for(rate, kind, 0.0, 0.5, 1.0), velocity);
                let neutral = strike(&mut engine_for(rate, kind, 0.5, 0.5, 1.0), velocity);
                let long = strike(&mut engine_for(rate, kind, 1.0, 0.5, 1.0), velocity);
                let boundary = (rate * 0.015) as usize;
                let tail = |pcm: &[f32]| energy(&pcm[boundary..]) / energy(&pcm[..boundary]);
                let [short, neutral, long] = [tail(&short), tail(&neutral), tail(&long)];
                assert!(
                    short * 1.25 < neutral && neutral * 1.25 < long,
                    "{kind:?} at {rate} Hz, velocity {velocity}: {short:.6} {neutral:.6} {long:.6}"
                );
            }
        }
    }
}

#[test]
fn circuit_tone_changes_brightness_without_raising_the_peak() {
    for kind in [DrumEngineType::Clave808, DrumEngineType::Rimshot808] {
        for rate in [44_100.0, SAMPLE_RATE] {
            for velocity in [36.0, VELOCITY] {
                let dark = strike(&mut engine_for(rate, kind, 0.5, 0.0, 1.0), velocity);
                let neutral = strike(&mut engine_for(rate, kind, 0.5, 0.5, 1.0), velocity);
                let bright = strike(&mut engine_for(rate, kind, 0.5, 1.0, 1.0), velocity);
                assert!(peak(&dark) <= peak(&neutral) && peak(&bright) <= peak(&neutral));
                let [dark, neutral, bright] = [&dark, &neutral, &bright].map(|pcm| brightness(pcm));
                assert!(
                    dark * 1.05 < neutral && neutral * 1.05 < bright,
                    "{kind:?} at {rate} Hz, velocity {velocity}: {dark:.6} {neutral:.6} {bright:.6}"
                );
            }
        }
    }
}

#[test]
fn explicit_fm_amount_anchors_the_neutral_tone_and_keeps_both_endpoints_bounded() {
    for rate in [44_100.0, SAMPLE_RATE] {
        let authored =
            |tone, amount, shaping| strike(&mut fm_engine(rate, tone, amount, shaping), VELOCITY);
        let legacy = authored(0.95, Some(2.3), 0.0);
        let neutral = authored(0.5, Some(2.3), 1.0);
        let dark = authored(0.0, Some(2.3), 1.0);
        let bright = authored(1.0, Some(2.3), 1.0);
        let attack = (rate * 0.025) as usize;
        let spectrum = [&dark, &neutral, &bright].map(|pcm| brightness(&pcm[..attack]));
        assert_same_pcm(
            &neutral,
            &legacy,
            "neutral must preserve authored FM exactly",
        );
        assert!(
            spectrum[0] * 1.05 < spectrum[1] && spectrum[1] * 1.05 < spectrum[2],
            "explicit FM amount must still respond to Tone at {rate} Hz: {spectrum:?}"
        );
        for (tone, amount) in [(0.0, 0.0), (1.0, 8.0)] {
            let edge = authored(tone, Some(amount), 0.0);
            assert_same_pcm(
                &authored(tone, Some(2.3), 1.0),
                &edge,
                "Tone reaches the legal FM amount edge",
            );
            assert_same_pcm(
                &authored(tone, Some(amount), 1.0),
                &edge,
                "explicit FM amount at a legal edge remains bounded",
            );
            assert_same_pcm(
                &authored(0.5, Some(amount), 1.0),
                &edge,
                "explicit FM amount at a legal edge remains the neutral anchor",
            );
        }
        for tone in [0.0, 0.29, 0.5, 1.0] {
            assert_same_pcm(
                &authored(tone, None, 1.0),
                &authored(tone, None, 0.0),
                "without an explicit amount, Tone keeps its former FM map",
            );
        }
    }
}

#[test]
fn legacy_circuit_knobs_stay_inert_and_shaped_neutral_is_bit_exact() {
    for kind in [DrumEngineType::Clave808, DrumEngineType::Rimshot808] {
        for rate in [44_100.0, SAMPLE_RATE] {
            let authored = |hit, tone, shaping| {
                strike(&mut engine_for(rate, kind, hit, tone, shaping), VELOCITY)
            };
            let legacy = authored(0.17, 0.91, 0.0);
            assert_same_pcm(&authored(0.5, 0.5, 1.0), &legacy, "shaped neutral");
            assert_same_pcm(&authored(0.91, 0.04, 0.0), &legacy, "legacy kit");
            assert_same_pcm(&authored(0.91, 0.04, 0.5), &legacy, "invalid wire mode");
        }
    }
}

#[test]
fn percussion_shaping_leaves_other_percussion_engines_alone() {
    for kind in [
        DrumEngineType::Clave,
        DrumEngineType::Rim,
        DrumEngineType::Cowbell808,
        DrumEngineType::Maracas808,
    ] {
        let legacy = strike(&mut engine_for(SAMPLE_RATE, kind, 1.0, 0.0, 0.0), VELOCITY);
        let shaped = strike(&mut engine_for(SAMPLE_RATE, kind, 1.0, 0.0, 1.0), VELOCITY);
        assert_same_pcm(&shaped, &legacy, &format!("{kind:?} must stay unchanged"));
    }
}

#[test]
fn an_fm_tone_lock_bends_the_amount_for_one_hit() {
    let mut engine = fm_engine(SAMPLE_RATE, 0.5, Some(2.0), 1.0);
    engine.set_pad_param_lock_by_id(PAD, TONE_LOCK_ID, 0.75);
    let locked = strike(&mut engine, VELOCITY);

    // Tone 0.75 puts the depth halfway between the authored 2 and the maximum 8.
    let explicit_bright = strike(&mut fm_engine(SAMPLE_RATE, 0.5, Some(5.0), 0.0), VELOCITY);
    assert_same_pcm(
        &locked,
        &explicit_bright,
        "the FM override uses the locked Tone",
    );

    let neutral = strike(&mut fm_engine(SAMPLE_RATE, 0.5, Some(2.0), 0.0), VELOCITY);
    assert_same_pcm(
        &strike(&mut engine, VELOCITY),
        &neutral,
        "the next hit uses the pad's neutral authored amount",
    );
}

#[test]
fn numeric_locks_snapshot_hit_tone_and_sound_and_legacy_reuses_a_clean_voice() {
    let mut locked = engine_for(SAMPLE_RATE, DrumEngineType::Rimshot808, 0.5, 0.5, 1.0);
    let mut authored = engine_for(SAMPLE_RATE, DrumEngineType::Clave808, 1.0, 0.0, 1.0);
    locked.set_pad_param_lock_by_id(PAD, HIT_LOCK_ID, 1.0);
    locked.set_pad_param_lock_by_id(PAD, TONE_LOCK_ID, 0.0);
    locked.set_pad_param_lock_by_id(PAD, SOUND_LOCK_ID, 24.0);
    assert_no_alloc(|| locked.note_on(PAD, VELOCITY, NOTE));
    assert_no_alloc(|| authored.note_on(PAD, VELOCITY, NOTE));

    locked.set_param("percussion_shaping", 0.0);
    locked.set_pad_param(PAD, "decay", 0.07);
    locked.set_pad_param(PAD, "tone", 0.93);
    // Release the hits while their circuit filter states still carry a signal.
    locked.note_off(PAD);
    authored.note_off(PAD);
    assert_same_pcm(
        &render(&mut locked),
        &render(&mut authored),
        "kit and pad changes do not change the ringing locked hit",
    );

    let mut legacy = engine_for(SAMPLE_RATE, DrumEngineType::Rimshot808, 0.07, 0.93, 0.0);
    assert_same_pcm(
        &strike(&mut locked, VELOCITY),
        &strike(&mut legacy, VELOCITY),
        "the next hit must use the base sound and legacy mode",
    );

    let mut fresh = engine_for(SAMPLE_RATE, DrumEngineType::Clave808, 0.6, 0.2, 1.0);
    locked.set_param("percussion_shaping", 1.0);
    locked.set_pad_param(PAD, "engine_type", 24.0);
    locked.set_pad_param(PAD, "decay", 0.6);
    locked.set_pad_param(PAD, "tone", 0.2);
    assert_same_pcm(
        &strike(&mut locked, VELOCITY),
        &strike(&mut fresh, VELOCITY),
        "reusing the shaped circuit voice must reset the Tone filter state",
    );
}
