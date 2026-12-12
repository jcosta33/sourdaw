//! Overlapping chord tones need independent attacks when legato is disabled.

#![allow(clippy::panic, reason = "tests fail with descriptive messages")]

use daw_dsp::levain::legato::{LegatoEngine, LegatoResult};
use daw_dsp::levain::types::Dynamic;

const CHORD: [u8; 4] = [60, 64, 67, 71];
const STAGGER_FRAMES: usize = 480;

#[test]
fn disabling_legato_gives_every_overlapping_chord_tone_a_normal_attack() {
    let mut engine = LegatoEngine::new(48_000.0);
    engine.enabled = false;

    for (voice_index, note) in CHORD.into_iter().enumerate() {
        engine.advance(STAGGER_FRAMES);
        let result = engine.note_on(note, 100, voice_index, Dynamic::MF);
        assert!(
            matches!(result, LegatoResult::Normal),
            "chord tone {note} did not receive a normal attack"
        );
    }
}

#[test]
fn enabled_legato_reuses_held_voices_for_the_same_overlapping_chord() {
    let mut engine = LegatoEngine::new(48_000.0);
    engine.advance(STAGGER_FRAMES);
    assert!(matches!(
        engine.note_on(CHORD[0], 100, 0, Dynamic::MF),
        LegatoResult::Normal
    ));

    for (voice_index, note) in CHORD.into_iter().enumerate().skip(1) {
        engine.advance(STAGGER_FRAMES);
        let result = engine.note_on(note, 100, voice_index, Dynamic::MF);
        match result {
            LegatoResult::SyntheticGlide {
                from_note,
                from_voice,
                ..
            } => {
                assert_eq!(from_note, CHORD[voice_index - 1]);
                assert_eq!(from_voice, voice_index - 1);
            }
            LegatoResult::Normal => panic!("chord tone {note} incorrectly started a normal attack"),
            LegatoResult::TrueTransition { .. } => {
                panic!("chord tone {note} unexpectedly found a recorded transition")
            }
        }
    }
}
