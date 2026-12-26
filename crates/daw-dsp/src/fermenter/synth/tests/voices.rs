//! Layer routing, mute/solo, ceiling, and note-off voice tests.

use crate::fermenter::synth::MasterSynth;

#[test]
fn note_on_triggers_all_playable_active_layers() {
    let mut synth = MasterSynth::new(48_000.0, 8);

    synth.set_param("num_layers", 2.0);
    synth.set_param("active_layer", 0.0);
    synth.note_on(60, 100);

    assert_eq!(synth.active_voice_count(), 2);
}

#[test]
fn note_on_skips_muted_layers_and_honors_solo() {
    let mut synth = MasterSynth::new(48_000.0, 8);

    synth.set_param("num_layers", 3.0);
    synth.set_param("active_layer", 1.0);
    synth.set_param("layer_mute", 1.0);
    synth.set_param("active_layer", 2.0);
    synth.set_param("layer_solo", 1.0);
    synth.set_param("active_layer", 0.0);
    synth.note_on(60, 100);

    assert_eq!(synth.active_voice_count(), 1);
}

#[test]
fn global_ceiling_retires_hidden_voices_before_audible_ones() {
    let mut synth = MasterSynth::new(48_000.0, 2);
    synth.set_param("num_layers", 2.0);
    synth.note_on(60, 100);

    synth.set_param("active_layer", 1.0);
    synth.set_param("layer_mute", 1.0);
    synth.note_on(61, 100);

    let audible_notes: Vec<u8> = synth.layers[0]
        .voices
        .iter()
        .filter(|voice| voice.is_active())
        .map(|voice| voice.note)
        .collect();
    assert_eq!(audible_notes, vec![60, 61]);
    assert_eq!(synth.layers[1].active_voice_count(), 0);
    assert_eq!(synth.layers[1].fading_steal_tail_count(), 0);
}

#[test]
fn note_off_releases_all_playable_layers_for_note() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];

    synth.set_param("num_layers", 2.0);
    synth.set_param("amp_release", 0.001);
    synth.note_on(60, 100);
    assert_eq!(synth.active_voice_count(), 2);

    synth.note_off(60);
    for _ in 0..4 {
        synth.process_block(&mut left, &mut right, &[]);
    }

    assert_eq!(synth.active_voice_count(), 0);
}
