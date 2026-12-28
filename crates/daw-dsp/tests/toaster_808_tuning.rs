//! Measure the resonator pitch in the PCM produced by Toaster note-on.

use daw_dsp::toaster::engine::ToasterEngine;

const BLOCK: usize = 128;
const KICK_808: f32 = 13.0;

fn render(engine: &mut ToasterEngine, frames: usize) -> Vec<f32> {
    let mut left = [0.0; BLOCK];
    let mut right = [0.0; BLOCK];
    let mut pcm = Vec::with_capacity(frames);
    while pcm.len() < frames {
        let count = (frames - pcm.len()).min(BLOCK);
        engine.process_block(&mut left[..count], &mut right[..count]);
        pcm.extend_from_slice(&left[..count]);
    }
    pcm
}

fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .map(|sample| sample.abs())
        .fold(0.0, f32::max)
}

fn resonator_hz(pcm: &[f32], sample_rate: f32, window: (f32, f32)) -> f32 {
    // Ignore the trigger transient. Taper the ringing portion before scanning it
    // so that energy at the window edges does not look like a harmonic.
    let start = (window.0 * sample_rate) as usize;
    let end = (window.1 * sample_rate) as usize;
    let stride = (sample_rate / 6_000.0) as usize;
    let taper = std::f64::consts::TAU / ((end - start) as f64 / stride as f64);
    let samples = pcm[start..end]
        .iter()
        .step_by(stride)
        .enumerate()
        .map(|(index, &sample)| f64::from(sample) * (0.5 - 0.5 * (taper * index as f64).cos()))
        .collect::<Vec<_>>();
    let radians_per_hz = std::f64::consts::TAU * stride as f64 / f64::from(sample_rate);
    let mut loudest = 0.0;
    let mut resonator_hz = 0.0;
    for step in 32..=5_600 {
        let hz = f64::from(step) / 4.0;
        let coeff = 2.0 * (radians_per_hz * hz).cos();
        let (mut last, mut previous) = (0.0, 0.0);
        for &sample in &samples {
            (last, previous) = (sample + coeff * last - previous, last);
        }
        let power = last * last + previous * previous - coeff * last * previous;
        if power > loudest {
            loudest = power;
            resonator_hz = hz as f32;
        }
    }
    resonator_hz
}

fn configured_engine(sample_rate: f32, engine_type: f32, tune: f32, enabled: f32) -> ToasterEngine {
    let mut engine = ToasterEngine::new(sample_rate, 1);
    engine.set_pad_param(0, "engine_type", engine_type);
    engine.set_pad_param(0, "resonator_tuning", enabled);
    engine.set_pad_param(0, "tune", tune);
    engine
}

#[test]
fn toaster_808_tuning_moves_the_kick_resonance_at_a_factory_offset() {
    let sample_rate = 48_000.0;
    for (factory, tune, decay, drive) in [
        ("SP-Twelve Crust", -2.0, 0.5, 1.5),
        ("Trap Dough", -3.0, 0.8, 2.0),
        ("DnB Roller", -5.0, 0.6, 1.0),
    ] {
        let hear = |offset| {
            let mut engine = configured_engine(sample_rate, KICK_808, offset, 1.0);
            engine.set_pad_param(0, "decay", decay);
            engine.set_pad_param(0, "drive", drive);
            engine.note_on(0, 100.0, 60);
            let pcm = render(&mut engine, sample_rate as usize / 2);
            let onset = peak(&pcm[..2_400]);
            let tail = peak(&pcm[19_200..]);
            assert!(onset > 0.1 && tail > 0.01);
            (resonator_hz(&pcm, sample_rate, (0.010, 0.290)), onset, tail)
        };
        let (neutral_hz, neutral_onset, neutral_tail) = hear(0.0);
        let (tuned_hz, tuned_onset, tuned_tail) = hear(tune);
        let cents = 1_200.0 * (tuned_hz / neutral_hz).log2();
        eprintln!("{factory}: {neutral_hz:.2}->{tuned_hz:.2} Hz, {cents:+.0} cents");
        assert!(
            (cents - 100.0 * tune).abs() < 75.0,
            "{factory}: expected {tune} semitones, measured {neutral_hz:.2} -> {tuned_hz:.2} Hz ({cents:.1} cents)"
        );
        assert!((0.7..1.3).contains(&(tuned_onset / neutral_onset)));
        assert!((0.7..1.3).contains(&(tuned_tail / neutral_tail)));
    }
}

#[test]
fn toaster_808_tuning_tracks_octaves_and_remains_bounded_at_supported_rates() {
    let mut mismatches = Vec::new();
    for sample_rate in [44_100.0, 48_000.0, 96_000.0] {
        for (name, engine_type, window) in [
            ("kick", 13.0, (0.010, 0.290)),
            ("low tom", 20.0, (0.008, 0.160)),
            ("mid tom", 21.0, (0.004, 0.090)),
            ("high tom", 22.0, (0.001, 0.045)),
        ] {
            let hear = |tune| {
                let mut engine = configured_engine(sample_rate, engine_type, tune, 1.0);
                engine.note_on(0, 100.0, 60);
                let pcm = render(&mut engine, sample_rate as usize * 2);
                assert!(pcm.iter().all(|sample| sample.is_finite()));
                (
                    resonator_hz(&pcm, sample_rate, window),
                    peak(&pcm),
                    peak(&pcm[(sample_rate as usize * 3 / 2)..]),
                )
            };
            let (neutral_hz, neutral_peak, neutral_tail) = hear(0.0);
            for tune in [-24.0, -12.0, 12.0, 24.0] {
                let (hz, peak, tail) = hear(tune);
                let cents = 1_200.0 * (hz / neutral_hz).log2();
                eprintln!("{sample_rate:.0} {name} {tune:+.0}  {neutral_hz:.2}->{hz:.2} Hz, {cents:+.0} cents, peak {neutral_peak:.4}->{peak:.4}, tail {neutral_tail:.4}->{tail:.4}");
                if (cents - 100.0 * tune).abs() >= 85.0
                    || !(0.45..1.4).contains(&(peak / neutral_peak))
                    || peak < 0.01
                    || tail >= peak * 0.15
                {
                    mismatches.push(format!("{sample_rate:.0} {name} {tune:+.0}: {cents:.1} cents, peak {peak:.4}, tail {tail:.4}"));
                }
            }
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

fn play_hit(engine: &mut ToasterEngine, midi_note: u8) -> Vec<f32> {
    engine.note_on(0, 100.0, midi_note);
    render(engine, 12_288)
}

fn assert_same_pcm(left: &[f32], right: &[f32]) {
    assert_eq!(left.len(), right.len());
    assert!(
        left.iter()
            .zip(right)
            .all(|(a, b)| a.to_bits() == b.to_bits()),
        "hits did not render bit-identical PCM"
    );
}

#[test]
fn toaster_808_tuning_preserves_legacy_pcm_and_stays_scoped_to_the_808s() {
    for engine_type in [13.0, 20.0, 21.0, 22.0] {
        let sample_rate = 48_000.0;
        let neutral = play_hit(
            &mut configured_engine(sample_rate, engine_type, 0.0, 0.0),
            60,
        );
        assert!(peak(&neutral) > 0.1);
        for (tune, mode, note) in [
            (0.0, 1.0, 60),
            (-5.0, 0.0, 72),
            (12.0, 0.75, 60),
            (f32::NAN, 1.0, 60),
        ] {
            let hit = play_hit(
                &mut configured_engine(sample_rate, engine_type, tune, mode),
                note,
            );
            assert_same_pcm(&hit, &neutral);
        }
    }

    let generic_tom = 5.0;
    let legacy = play_hit(&mut configured_engine(48_000.0, generic_tom, 7.0, 0.0), 60);
    let authored = play_hit(&mut configured_engine(48_000.0, generic_tom, 7.0, 1.0), 60);
    assert!(peak(&legacy) > 0.01);
    assert_same_pcm(&authored, &legacy);
}

#[test]
fn toaster_808_tuning_by_id_and_note_offset_apply_on_the_next_hit() {
    const HIGH_TOM: f32 = 22.0;
    let mut automated = configured_engine(48_000.0, HIGH_TOM, 0.0, 1.0);
    let mut named = configured_engine(48_000.0, HIGH_TOM, 0.0, 1.0);
    let mut transposed = configured_engine(48_000.0, HIGH_TOM, 0.0, 1.0);
    for engine in [&mut automated, &mut named, &mut transposed] {
        engine.set_pad_param(0, "decay", 0.0);
    }
    let onset = |engine: &mut ToasterEngine| {
        engine.note_on(0, 100.0, 60);
        render(engine, 2_400)
    };
    let neutral = onset(&mut automated);
    assert_same_pcm(&onset(&mut named), &neutral);
    assert_same_pcm(&onset(&mut transposed), &neutral);
    automated.set_pad_param_by_id(0, 5, 12.0);
    named.set_pad_param(0, "tune", 12.0);
    // At the minimum tom decay, a full second ends the voice before the
    // next hit takes the first reusable slot.
    let tail = render(&mut transposed, 48_000);
    assert!(peak(&tail[..2_400]) > 0.0001);
    assert_eq!(peak(&tail[47_000..]), 0.0);
    assert_same_pcm(&render(&mut automated, 48_000), &tail);
    assert_same_pcm(&render(&mut named, 48_000), &tail);
    let tuned = play_hit(&mut automated, 60);
    assert_ne!(&tuned[..neutral.len()], &neutral);
    assert_same_pcm(&tuned, &play_hit(&mut named, 60));
    assert_same_pcm(&tuned, &play_hit(&mut transposed, 72));

    // A live legacy kit replacement clears the mode even with a nonzero
    // tune and the same engine. The recycled voice must forget its old tune.
    automated.set_pad_param(0, "engine_type", HIGH_TOM);
    automated.set_pad_param(0, "resonator_tuning", 0.0);
    render(&mut automated, 48_000);
    assert_same_pcm(&onset(&mut automated), &neutral);
}

#[test]
fn toaster_808_tuning_sound_and_pitch_locks_affect_only_the_scheduled_hit() {
    let mut locked = configured_engine(48_000.0, 5.0, 0.0, 1.0);
    let mut plain = configured_engine(48_000.0, 5.0, 0.0, 1.0);
    let mut reference = configured_engine(48_000.0, 22.0, -12.0, 1.0);
    for engine in [&mut locked, &mut plain, &mut reference] {
        engine.set_pad_param(0, "decay", 0.0);
    }
    locked.set_pad_param_lock_by_id(0, 5, -12.0);
    locked.set_pad_param_lock_by_id(0, 16, 22.0);

    let tuned = play_hit(&mut locked, 60);
    assert!(peak(&tuned) > 0.1);
    assert_same_pcm(&tuned, &play_hit(&mut reference, 60));
    render(&mut locked, 48_000);
    assert_same_pcm(&play_hit(&mut locked, 60), &play_hit(&mut plain, 60));
}

#[test]
fn toaster_808_tuning_keeps_decay_and_accent_on_a_tuned_voice() {
    for engine_type in [13.0, 20.0, 21.0, 22.0] {
        let measure = |decay, velocity| {
            let mut engine = configured_engine(48_000.0, engine_type, 12.0, 1.0);
            engine.set_pad_param(0, "decay", decay);
            engine.note_on(0, velocity, 60);
            let pcm = render(&mut engine, 19_200);
            (peak(&pcm[..2_400]), peak(&pcm[9_600..]))
        };
        let (soft_onset, _) = measure(1.0, 64.0);
        let (loud_onset, long_tail) = measure(1.0, 127.0);
        let (_, short_tail) = measure(0.0, 127.0);
        assert!(soft_onset > 0.05 && loud_onset > 1.2 * soft_onset);
        assert!(long_tail > 0.001 && long_tail > 2.0 * short_tail);
    }
}
