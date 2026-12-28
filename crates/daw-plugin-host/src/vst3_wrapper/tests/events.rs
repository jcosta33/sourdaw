//! MIDI event translation and transport context.

use super::*;

// ── Events ──────────────────────────────────────────────────────────────

/// The plugin's own bus declaration is the answer. An effect with no event input
/// must not be handed notes just because the engine's slot assumes every plugin
/// takes them.
#[test]
fn a_plugin_without_an_event_input_is_never_handed_notes() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert!(!wrapper.accepts_midi());

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[host_note(60, 100, 0, true, 0)],
        &[],
    );

    assert!(state.notes.lock().expect("notes mutex").is_empty());
}

#[test]
fn a_plugin_with_an_event_input_receives_the_notes_it_is_sent() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert!(wrapper.accepts_midi());

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[
            host_note(60, 100, 1, true, 0),
            host_note(60, 0, 1, false, 0),
        ],
        &[],
    );

    assert_eq!(
        *state.notes.lock().expect("notes mutex"),
        vec![(1, 60, true, 0), (1, 60, false, 0)]
    );
}

/// The host's own stamp reaches the plugin as the event's sample offset, so a
/// note written a third of the way into a block sounds there rather than at the
/// block's head. Without it every note in a block collapses onto frame zero and
/// the timing a producer wrote is lost between the engine and the plugin.
#[test]
fn a_notes_frame_offset_reaches_the_plugin_as_its_sample_offset() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 128);

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 128], &[1.0; 128]],
        &mut [&mut [0.0; 128], &mut [0.0; 128]],
        128,
        &[
            host_note(60, 100, 1, true, 31),
            host_note(60, 0, 1, false, 96),
        ],
        &[],
    );

    assert_eq!(
        *state.notes.lock().expect("notes mutex"),
        vec![(1, 60, true, 31), (1, 60, false, 96)]
    );
}

/// The slot hands a wrapper up to one engine block of events per call and then
/// counts them delivered. Every one of them — the note-offs past the old
/// 64-event cut included — must be in the `inputEvents` list the plugin reads,
/// in order, with its sample offset.
#[test]
fn every_event_of_a_full_engine_block_reaches_the_plugins_event_list() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 256);
    let notes: Vec<HostMidiEvent> = (0..MAX_MIDI_EVENTS_PER_BLOCK as u32)
        .map(|index| host_note(index as u8, 100, 1, index % 2 == 0, index))
        .collect();
    assert!(
        !notes[65].is_note_on,
        "the block carries a note-off past index 64"
    );

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 256], &[1.0; 256]],
        &mut [&mut [0.0; 256], &mut [0.0; 256]],
        256,
        &notes,
        &[],
    );

    let expected: Vec<(i16, i16, bool, int32)> = notes
        .iter()
        .map(|note| {
            (
                note.channel,
                i16::from(note.note),
                note.is_note_on,
                note.frame_offset as int32,
            )
        })
        .collect();
    assert_eq!(*state.notes.lock().expect("notes mutex"), expected);
}

// ── Transport ───────────────────────────────────────────────────────────

/// A null process context is VST3 for "the host has no timeline". Sending a
/// zeroed one instead tells the plugin it is stopped at zero BPM, which is a
/// different and false statement.
#[test]
fn the_transport_is_absent_until_the_host_supplies_one() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);
    assert!(!state.saw_process_context.load(Ordering::Acquire));

    wrapper.set_transport(HostTransport {
        tempo: 132.0,
        time_sig_num: 3,
        time_sig_denom: 4,
        is_playing: true,
        song_pos_beats: 8.0,
        song_pos_seconds: 4.0,
    });
    render(&mut wrapper, 1.0, 8);

    assert!(state.saw_process_context.load(Ordering::Acquire));
    assert_eq!(
        f64::from_bits(state.saw_tempo.load(Ordering::Acquire)),
        132.0
    );
}
