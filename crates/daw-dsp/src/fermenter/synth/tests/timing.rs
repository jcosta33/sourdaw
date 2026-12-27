//! MIDI event offset, ordering, and event-split timing tests.

use super::{block_energy, note_off_event, note_on_event, sample_difference};
use crate::fermenter::synth::{MasterSynth, MidiEvent, MIDI_EVENT_NOTE_EXPRESSION};

/// Index of the first sample that is not exactly zero, or `None` for silence.
fn first_sounding_sample(left: &[f32], right: &[f32]) -> Option<usize> {
    (0..left.len().min(right.len())).find(|&index| left[index] != 0.0 || right[index] != 0.0)
}

#[test]
fn note_event_renders_finite_non_silent_audio() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    let events = [note_on_event(60, 0)];

    synth.process_block(&mut left, &mut right, &events);

    assert!(left
        .iter()
        .chain(right.iter())
        .all(|sample| sample.is_finite()));
    assert!(block_energy(&left, &right) > 0.001);
}

#[test]
fn note_event_offset_delays_render_until_event_sample() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    let events = [note_on_event(60, 64)];

    synth.process_block(&mut left, &mut right, &events);

    assert_eq!(block_energy(&left[..64], &right[..64]), 0.0);
    assert!(block_energy(&left[64..], &right[64..]) > 0.001);
}

#[test]
fn multiple_note_events_in_one_block_honor_their_offsets() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    let events = [note_on_event(60, 32), note_on_event(67, 96)];

    synth.process_block(&mut left, &mut right, &events);

    assert_eq!(block_energy(&left[..32], &right[..32]), 0.0);
    assert!(block_energy(&left[32..96], &right[32..96]) > 0.001);
    assert!(block_energy(&left[96..], &right[96..]) > 0.001);
    assert_eq!(synth.active_voice_count(), 2);
}

#[test]
fn note_onset_lands_on_the_requested_sample_for_offsets_that_are_not_block_multiples() {
    // 0 exercises the "event at the very first sample" path; 127 the last.
    // 37 and 101 are the point of the whole exercise — a block-quantised
    // implementation cannot produce them.
    for offset in [0_u32, 1, 37, 64, 101, 127] {
        let mut synth = MasterSynth::new(48_000.0, 8);
        let mut left = [0.0; 128];
        let mut right = [0.0; 128];

        synth.process_block(&mut left, &mut right, &[note_on_event(60, offset)]);

        assert_eq!(
            first_sounding_sample(&left, &right),
            Some(offset as usize),
            "note requested at sample {offset} did not start there"
        );
    }
}

#[test]
fn an_offset_render_is_the_zero_offset_render_shifted_by_exactly_that_many_samples() {
    // The onset index alone would still pass if the offset only gated *when*
    // the voice starts while the oscillator kept free-running from frame 0.
    // Sample-for-sample equality of the shifted window pins that the voice
    // itself starts at the offset.
    const OFFSET: usize = 37;
    let mut aligned_left = [0.0; 128];
    let mut aligned_right = [0.0; 128];
    MasterSynth::new(48_000.0, 8).process_block(
        &mut aligned_left,
        &mut aligned_right,
        &[note_on_event(60, 0)],
    );

    let mut offset_left = [0.0; 128];
    let mut offset_right = [0.0; 128];
    MasterSynth::new(48_000.0, 8).process_block(
        &mut offset_left,
        &mut offset_right,
        &[note_on_event(60, OFFSET as u32)],
    );

    assert_eq!(&offset_left[..OFFSET], &[0.0; OFFSET]);
    assert_eq!(&offset_right[..OFFSET], &[0.0; OFFSET]);
    assert_eq!(&offset_left[OFFSET..], &aligned_left[..128 - OFFSET]);
    assert_eq!(&offset_right[OFFSET..], &aligned_right[..128 - OFFSET]);
}

#[test]
fn event_splits_do_not_accelerate_block_rate_parameter_smoothing() {
    let mut uninterrupted = MasterSynth::new(48_000.0, 8);
    let mut split = MasterSynth::new(48_000.0, 8);
    for synth in [&mut uninterrupted, &mut split] {
        synth.note_on(60, 100);
        synth.set_param("cutoff", 750.0);
        synth.set_param("resonance", 8.0);
        synth.set_param("lfo_rate", 12.0);
    }

    let mut uninterrupted_left = [0.0; 128];
    let mut uninterrupted_right = [0.0; 128];
    uninterrupted.process_block(&mut uninterrupted_left, &mut uninterrupted_right, &[]);

    let inert_events = [
        note_off_event(1, 17),
        note_off_event(2, 37),
        note_off_event(3, 73),
        note_off_event(4, 101),
    ];
    let mut split_left = [0.0; 128];
    let mut split_right = [0.0; 128];
    split.process_block(&mut split_left, &mut split_right, &inert_events);

    assert_eq!(split_left, uninterrupted_left);
    assert_eq!(split_right, uninterrupted_right);
}

#[test]
fn a_note_on_and_note_off_on_the_same_sample_are_applied_in_the_order_given() {
    // The same two events at the same offset, in the two possible orders.
    // Events are applied in list order and never sorted, so the last one
    // wins: on-then-off releases the voice before it sounds, off-then-on is
    // a legato retrigger that does sound. An implementation that reordered
    // them — or sorted the list unstably — would give one answer for both.
    fn render(events: [MidiEvent; 2]) -> f32 {
        let mut synth = MasterSynth::new(48_000.0, 8);
        let mut left = [0.0; 128];
        let mut right = [0.0; 128];
        synth.process_block(&mut left, &mut right, &events);
        block_energy(&left[64..], &right[64..])
    }

    let released = render([note_on_event(60, 64), note_off_event(60, 64)]);
    let retriggered = render([note_off_event(60, 64), note_on_event(60, 64)]);

    assert_eq!(released, 0.0, "on-then-off left the voice sounding");
    assert!(
        retriggered > 0.001,
        "off-then-on silenced the retrigger ({retriggered})"
    );
}

#[test]
fn an_out_of_order_event_applies_at_the_cursor_instead_of_rewriting_rendered_audio() {
    // The caller owns ordering; the engine's contract is only that it never
    // renders a sample twice. An event behind the cursor lands at the cursor.
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];

    synth.process_block(
        &mut left,
        &mut right,
        &[note_on_event(60, 96), note_on_event(67, 32)],
    );

    assert_eq!(first_sounding_sample(&left, &right), Some(96));
    assert_eq!(synth.active_voice_count(), 2);
}

#[test]
fn an_expression_event_reaches_the_voice_started_earlier_in_the_same_block() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut plain_left = [0.0; 512];
    let mut plain_right = [0.0; 512];
    synth.process_block(&mut plain_left, &mut plain_right, &[note_on_event(60, 32)]);

    let mut bent = MasterSynth::new(48_000.0, 8);
    let mut bent_left = [0.0; 512];
    let mut bent_right = [0.0; 512];
    let events = [
        note_on_event(60, 32),
        MidiEvent {
            kind: MIDI_EVENT_NOTE_EXPRESSION,
            note: 60,
            channel: Some(0),
            bend_semitones: 2.0,
            offset: 64,
            ..MidiEvent::default()
        },
    ];

    bent.process_block(&mut bent_left, &mut bent_right, &events);

    // Identical up to the expression offset, divergent after it.
    assert_eq!(&bent_left[..64], &plain_left[..64]);
    assert!(
        sample_difference(
            &plain_left[64..],
            &plain_right[64..],
            &bent_left[64..],
            &bent_right[64..]
        ) > 0.01,
        "a 2-semitone bend at offset 64 did not change the rendered voice"
    );
}
