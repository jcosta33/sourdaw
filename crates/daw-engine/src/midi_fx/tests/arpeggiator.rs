use super::super::arpeggiator::ARPEGGIATOR_ACTIVE_NOTE_CAPACITY;
use super::super::*;
use super::note_on;
use crate::plugin_slot::{MidiNoteEvent, TransportState};

fn playing_at(beat: f64) -> TransportState {
    TransportState {
        is_playing: true,
        song_pos_beats: beat,
        ..TransportState::default()
    }
}

fn note_off(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        is_note_on: false,
        voice_id: None,
        ..note_on(note)
    }
}

/// Advance the arp one block at the given beat with no new input and
/// return the emitted (note, is_note_on) pairs in order.
fn step_at(arpeggiator: &mut Arpeggiator, beat: f64) -> Vec<(u8, bool)> {
    let mut events = MidiEventBuffer::new();
    arpeggiator.process_midi(&mut events, &playing_at(beat), 48_000.0, 128);
    events
        .iter()
        .map(|event| (event.note, event.is_note_on))
        .collect()
}

fn hold_chord(arpeggiator: &mut Arpeggiator, notes: &[u8], beat: f64) -> Vec<(u8, bool)> {
    let mut events = MidiEventBuffer::new();
    for note in notes {
        assert!(events.try_push(note_on(*note)));
    }
    arpeggiator.process_midi(&mut events, &playing_at(beat), 48_000.0, 128);
    events
        .iter()
        .map(|event| (event.note, event.is_note_on))
        .collect()
}

#[test]
fn scheduler_arpeggiator_drops_newest_active_notes_after_fixed_capacity() {
    let mut arpeggiator = Arpeggiator::default();
    let mut events = MidiEventBuffer::new();

    for note in 60..=76 {
        assert!(events.try_push(note_on(note)));
    }

    arpeggiator.process_midi(&mut events, &TransportState::default(), 48_000.0, 128);

    assert_eq!(
        arpeggiator.active_notes.capacity(),
        ARPEGGIATOR_ACTIVE_NOTE_CAPACITY
    );
    assert_eq!(
        arpeggiator.active_notes.len(),
        ARPEGGIATOR_ACTIVE_NOTE_CAPACITY
    );
    assert!(arpeggiator.active_notes.contains(&75));
    assert!(!arpeggiator.active_notes.contains(&76));
}

/// Regression (#1838 F7): the arp emitted note-ons and nothing else, so
/// every arpeggiated note sounded forever. Each step must first release
/// the previous step's pitch.
#[test]
fn each_step_releases_the_previous_pitch_before_sounding_the_next() {
    let mut arpeggiator = Arpeggiator::default();

    assert_eq!(
        hold_chord(&mut arpeggiator, &[60, 64, 67], 0.0),
        vec![(60, true)]
    );
    assert_eq!(
        step_at(&mut arpeggiator, 0.25),
        vec![(60, false), (64, true)]
    );
    assert_eq!(
        step_at(&mut arpeggiator, 0.5),
        vec![(64, false), (67, true)]
    );
}

/// Regression (#1838 F7): Up incremented before the first emit and so
/// skipped the lowest held note.
#[test]
fn up_starts_at_the_lowest_held_note_and_down_at_the_highest() {
    let mut up = Arpeggiator::default();
    assert_eq!(hold_chord(&mut up, &[60, 64, 67], 0.0), vec![(60, true)]);

    let mut down = Arpeggiator::default();
    down.set_param(MidiFxParam::ArpMode, 1.0);
    assert_eq!(hold_chord(&mut down, &[60, 64, 67], 0.0), vec![(67, true)]);
}

#[test]
fn up_down_walks_the_pattern_without_repeating_endpoints() {
    let mut arpeggiator = Arpeggiator::default();
    arpeggiator.set_param(MidiFxParam::ArpMode, 2.0);

    let mut sequence = vec![hold_chord(&mut arpeggiator, &[60, 64, 67], 0.0)[0].0];
    for step in 1..6 {
        let emitted = step_at(&mut arpeggiator, 0.25 * f64::from(step));
        sequence.push(emitted.last().expect("every step emits a note-on").0);
    }

    assert_eq!(sequence, vec![60, 64, 67, 64, 60, 64]);
}

/// Regression (#1838 F7): releasing the chord left the last arpeggiated
/// note sounding with no note-off ever coming.
#[test]
fn releasing_the_chord_releases_the_sounding_note() {
    let mut arpeggiator = Arpeggiator::default();
    assert_eq!(hold_chord(&mut arpeggiator, &[60], 0.0), vec![(60, true)]);

    let mut events = MidiEventBuffer::new();
    assert!(events.try_push(note_off(60)));
    arpeggiator.process_midi(&mut events, &playing_at(0.1), 48_000.0, 128);

    assert_eq!(
        events
            .iter()
            .map(|e| (e.note, e.is_note_on))
            .collect::<Vec<_>>(),
        vec![(60, false)]
    );
}

/// Regression (#1838 F7): `transport.is_playing` was never consulted; a
/// stopped transport must silence the arp instead of freezing its last
/// note-on.
#[test]
fn stopping_the_transport_releases_the_sounding_note() {
    let mut arpeggiator = Arpeggiator::default();
    assert_eq!(hold_chord(&mut arpeggiator, &[60], 0.0), vec![(60, true)]);

    let mut events = MidiEventBuffer::new();
    arpeggiator.process_midi(&mut events, &TransportState::default(), 48_000.0, 128);

    assert_eq!(
        events
            .iter()
            .map(|e| (e.note, e.is_note_on))
            .collect::<Vec<_>>(),
        vec![(60, false)]
    );
}

#[test]
fn emitted_steps_inherit_the_held_notes_velocity_and_channel() {
    let mut arpeggiator = Arpeggiator::default();
    let mut events = MidiEventBuffer::new();
    assert!(events.try_push(MidiNoteEvent {
        velocity: 37,
        channel: 5,
        ..note_on(60)
        voice_id: None,
    }));

    arpeggiator.process_midi(&mut events, &playing_at(0.0), 48_000.0, 128);

    let emitted = events.as_slice()[0];
    assert_eq!(
        (
            emitted.note,
            emitted.velocity,
            emitted.channel,
            emitted.is_note_on
        ),
        (60, 37, 5, true)
    );
}

/// Regression (#1838 F7): `"rate"` fed a division unvalidated; zero,
/// negative and non-finite values must clamp instead of poisoning the
/// step timer.
#[test]
fn rate_clamps_to_a_positive_finite_range() {
    let mut arpeggiator = Arpeggiator::default();

    arpeggiator.set_param(MidiFxParam::RateBeats, 0.0);
    assert_eq!(arpeggiator.rate_beats, ARPEGGIATOR_MIN_RATE_BEATS);

    arpeggiator.set_param(MidiFxParam::RateBeats, -3.0);
    assert_eq!(arpeggiator.rate_beats, ARPEGGIATOR_MIN_RATE_BEATS);

    arpeggiator.set_param(MidiFxParam::RateBeats, f32::NAN);
    assert_eq!(arpeggiator.rate_beats, ARPEGGIATOR_MIN_RATE_BEATS);

    arpeggiator.set_param(MidiFxParam::RateBeats, 64.0);
    assert_eq!(arpeggiator.rate_beats, ARPEGGIATOR_MAX_RATE_BEATS);
}

/// Regression (#1838 F7): `octave_range` was written by `set_param` and
/// never read; the pattern must actually span the configured octaves.
#[test]
fn octave_range_expands_the_pattern_upward() {
    let mut arpeggiator = Arpeggiator::default();
    arpeggiator.set_param(MidiFxParam::OctaveRange, 2.0);

    assert_eq!(hold_chord(&mut arpeggiator, &[60], 0.0), vec![(60, true)]);
    assert_eq!(
        step_at(&mut arpeggiator, 0.25),
        vec![(60, false), (72, true)]
    );
    assert_eq!(
        step_at(&mut arpeggiator, 0.5),
        vec![(72, false), (60, true)]
    );
}

/// Regression (#1838 F7): Random was `step * 17 % len` — a fixed-stride
/// rotation. It must stay deterministic for reproducible renders but
/// cover the held notes without an audible constant stride.
#[test]
fn random_is_deterministic_across_runs_and_covers_the_chord() {
    let chord = [60u8, 64, 67, 71];
    let sequence = |arpeggiator: &mut Arpeggiator| {
        let mut emitted = vec![hold_chord(arpeggiator, &chord, 0.0)[0].0];
        for step in 1..32 {
            let step_events = step_at(arpeggiator, 0.25 * f64::from(step));
            emitted.push(step_events.last().expect("step emits").0);
        }
        emitted
    };

    let mut first = Arpeggiator::default();
    first.set_param(MidiFxParam::ArpMode, 3.0);
    let mut second = Arpeggiator::default();
    second.set_param(MidiFxParam::ArpMode, 3.0);

    let first_run = sequence(&mut first);
    assert_eq!(first_run, sequence(&mut second));
    for note in chord {
        assert!(first_run.contains(&note), "note {note} never played");
    }

    // The sequence is a replay contract: pinned literally so any change
    // to the selection formula — including a revert to the old
    // `step * 17 % len` rotation, whose output for this chord is the
    // period-4 cycle starting 64,67,71,60 — fails here.
    assert_eq!(
        first_run,
        vec![
            71, 67, 67, 67, 71, 60, 60, 60, 64, 71, 71, 60, 60, 64, 60, 60, 71, 60, 67, 71, 67, 60,
            71, 60, 60, 71, 60, 60, 60, 71, 71, 71
        ]
    );
}

/// Regression (#1838 F7 adjacent): a rewind (loop wrap or relocate) left
/// `last_beat_step` ahead of the playhead and the arp stalled silent
/// until the position was passed again.
#[test]
fn a_rewind_retriggers_instead_of_stalling() {
    let mut arpeggiator = Arpeggiator::default();
    assert_eq!(
        hold_chord(&mut arpeggiator, &[60, 64], 4.0),
        vec![(60, true)]
    );

    let emitted = step_at(&mut arpeggiator, 0.0);
    assert_eq!(emitted, vec![(60, false), (64, true)]);
}
