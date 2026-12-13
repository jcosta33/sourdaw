use assert_no_alloc::assert_no_alloc;
use daw_dsp::toaster::{engine::ToasterEngine, engines::DrumEngineType, pad::FM_KICK_WIRE_ID};

#[cfg(debug_assertions)]
#[global_allocator]
static ALLOCATOR: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;

const FRAMES: usize = 128;
const SAMPLE_RATE: f32 = 48_000.0;
const PAD: u8 = 0;
const NOTE: u8 = 60;
const DRIVE_LOCK_ID: u32 = 8;
const SOUND_LOCK_ID: u32 = 16;

fn engine_for(sample_rate: f32, kind: DrumEngineType, drive: f32, enabled: bool) -> ToasterEngine {
    let mut engine = ToasterEngine::new(sample_rate, 1);
    if enabled {
        engine.set_param("circuit_crunch", 1.0);
    }
    let wire_id = match kind {
        DrumEngineType::Conga808Low => 32.0,
        DrumEngineType::Conga808High => 33.0,
        DrumEngineType::FmKick => FM_KICK_WIRE_ID as f32,
        _ => kind as u8 as f32,
    };
    engine.set_pad_param(PAD, "engine_type", wire_id);
    engine.set_pad_param(PAD, "drive", drive);
    engine
}

fn hit(engine: &mut ToasterEngine, velocity: f32) -> Vec<f32> {
    let mut pcm = Vec::with_capacity(128 * FRAMES * 2);
    assert_no_alloc(|| engine.note_on(PAD, velocity, NOTE));
    let mut left = [0.0; FRAMES];
    let mut right = [0.0; FRAMES];
    for _ in 0..128 {
        assert_no_alloc(|| engine.process_block(&mut left, &mut right));
        pcm.extend_from_slice(&left);
        pcm.extend_from_slice(&right);
    }
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    pcm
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

fn peak(pcm: &[f32]) -> f32 {
    pcm.iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}

fn power(pcm: &[f32]) -> f64 {
    pcm.iter().map(|&sample| f64::from(sample).powi(2)).sum()
}

/// Residual after removing a constant gain. A volume trim alone cannot pass.
fn relative_shape_change(dry: &[f32], driven: &[f32]) -> f64 {
    let cross_power: f64 = dry
        .iter()
        .zip(driven)
        .map(|(&a, &b)| f64::from(a) * f64::from(b))
        .sum();
    let gain = cross_power / power(dry);
    let residual: f64 = dry
        .iter()
        .zip(driven)
        .map(|(&a, &b)| (f64::from(b) - gain * f64::from(a)).powi(2))
        .sum();
    (residual / power(driven)).sqrt()
}

#[test]
fn circuit_crunch_shapes_circuit_voices_and_fm_kick_at_both_velocities_and_sample_rates() {
    for kind in DrumEngineType::ALL {
        if kind.index() < DrumEngineType::Kick808.index() {
            continue;
        }
        for sample_rate in [44_100.0, SAMPLE_RATE] {
            let mut driven_powers = [0.0; 2];
            for (index, velocity) in [36.0, 112.0].into_iter().enumerate() {
                let dry = hit(&mut engine_for(sample_rate, kind, 0.0, false), velocity);
                let driven = hit(&mut engine_for(sample_rate, kind, 8.0, true), velocity);
                let context = format!("{kind:?} at {sample_rate} Hz, velocity {velocity}");
                assert!(
                    peak(&dry) > 0.0 && peak(&driven) > 0.0,
                    "{context} must sound"
                );
                assert!(peak(&driven) <= peak(&dry), "{context} peak increased");
                let shape_change = relative_shape_change(&dry, &driven);
                assert!(
                    shape_change > 0.003,
                    "{context}: shape residual {shape_change}"
                );
                driven_powers[index] = power(&driven);
            }
            assert!(
                driven_powers[1] > driven_powers[0] * 2.0,
                "{kind:?} at {sample_rate} Hz lost its velocity contrast"
            );
        }
    }
}

#[test]
fn circuit_crunch_preserves_legacy_zero_and_existing_drive_curves_bit_for_bit() {
    for kind in DrumEngineType::ALL {
        let dry = hit(&mut engine_for(SAMPLE_RATE, kind, 0.0, false), 112.0);
        let zero = hit(&mut engine_for(SAMPLE_RATE, kind, 0.0, true), 112.0);
        let legacy = hit(&mut engine_for(SAMPLE_RATE, kind, 8.0, false), 112.0);
        assert!(peak(&dry) > 0.0, "{kind:?} must sound");
        assert_same_pcm(&zero, &dry, &format!("{kind:?} zero must bypass exactly"));
        if kind.index() < DrumEngineType::Kick808.index() {
            let enabled = hit(&mut engine_for(SAMPLE_RATE, kind, 8.0, true), 112.0);
            assert!(legacy != dry, "{kind:?} already has a drive curve");
            assert_same_pcm(
                &enabled,
                &legacy,
                &format!("{kind:?} must keep its drive curve"),
            );
        } else {
            assert_same_pcm(
                &legacy,
                &dry,
                &format!("{kind:?} saved legacy drive was inert"),
            );
        }
    }
}

#[test]
fn conga_sound_lock_uses_the_wire_variant_for_one_hit() {
    let mut locked = engine_for(SAMPLE_RATE, DrumEngineType::Conga808Low, 0.0, true);
    let mut reference = engine_for(SAMPLE_RATE, DrumEngineType::Conga808High, 0.0, true);

    locked.set_pad_param_lock_by_id(PAD, SOUND_LOCK_ID, 33.0);
    assert_same_pcm(
        &hit(&mut locked, 112.0),
        &hit(&mut reference, 112.0),
        "a high conga lock on a low conga must sound like an authored high conga",
    );

    reference.set_pad_param(PAD, "engine_type", 32.0);
    assert_same_pcm(
        &hit(&mut locked, 112.0),
        &hit(&mut reference, 112.0),
        "the next hit must return to the low conga",
    );
}

#[test]
fn circuit_crunch_reads_the_sound_and_drive_locks_for_one_hit_and_clears_when_a_legacy_kit_loads() {
    let mut engine = engine_for(SAMPLE_RATE, DrumEngineType::Kick, 0.0, true);
    let mut reference = engine_for(SAMPLE_RATE, DrumEngineType::Kick808, 8.0, true);
    engine.set_pad_param_lock_by_id(PAD, DRIVE_LOCK_ID, 8.0);
    engine.set_pad_param_lock_by_id(PAD, SOUND_LOCK_ID, DrumEngineType::Kick808 as u8 as f32);
    let locked = hit(&mut engine, 112.0);
    let authored = hit(&mut reference, 112.0);
    let legacy = hit(
        &mut engine_for(SAMPLE_RATE, DrumEngineType::Kick808, 8.0, false),
        112.0,
    );
    assert_same_pcm(
        &locked,
        &authored,
        "the two staged locks must sound like authoring that pad",
    );
    assert!(
        locked != legacy,
        "the sound lock moved into a Crunch-capable engine"
    );

    for instrument in [&mut engine, &mut reference] {
        instrument.note_off(PAD);
        let mut left = [0.0; FRAMES];
        let mut right = [0.0; FRAMES];
        for _ in 0..12 {
            instrument.process_block(&mut left, &mut right);
        }
    }
    reference.set_pad_param(PAD, "engine_type", DrumEngineType::Kick as u8 as f32);
    reference.set_pad_param(PAD, "drive", 0.0);
    assert_same_pcm(
        &hit(&mut engine, 112.0),
        &hit(&mut reference, 112.0),
        "the next hit must reuse the voice with the base pad's engine and drive",
    );

    // Compare the same history in both engines so any lingering tail cancels.
    for instrument in [&mut engine, &mut reference] {
        instrument.set_pad_param(PAD, "engine_type", DrumEngineType::Kick808 as u8 as f32);
        instrument.set_pad_param(PAD, "drive", 8.0);
    }
    engine.set_param("circuit_crunch", 0.0);
    assert!(
        hit(&mut engine, 112.0) != hit(&mut reference, 112.0),
        "loading a legacy kit must clear the Crunch switch before the next hit"
    );
}

#[test]
fn circuit_crunch_stays_with_a_ringing_voice_after_a_kit_change() {
    let mut switched = engine_for(SAMPLE_RATE, DrumEngineType::Kick808, 8.0, true);
    let mut unchanged = engine_for(SAMPLE_RATE, DrumEngineType::Kick808, 8.0, true);
    for engine in [&mut switched, &mut unchanged] {
        engine.note_on(PAD, 112.0, NOTE);
    }
    switched.set_param("circuit_crunch", 0.0);
    switched.set_pad_param(PAD, "drive", 0.0);

    let mut switched_l = [0.0; FRAMES];
    let mut switched_r = [0.0; FRAMES];
    let mut unchanged_l = [0.0; FRAMES];
    let mut unchanged_r = [0.0; FRAMES];
    switched.process_block(&mut switched_l, &mut switched_r);
    unchanged.process_block(&mut unchanged_l, &mut unchanged_r);
    assert!(peak(&unchanged_l) > 0.0);
    assert_same_pcm(
        &switched_l,
        &unchanged_l,
        "left must retain its sound at trigger",
    );
    assert_same_pcm(
        &switched_r,
        &unchanged_r,
        "right must retain its sound at trigger",
    );
}
