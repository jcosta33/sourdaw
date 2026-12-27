//! Retained MIDI events across declined blocks and unserved-block accounting.

use super::support::*;
use super::*;

/// The issue's own interleaving: the note-off is queued while a control
/// operation holds the access seam, so the block is bypassed and the
/// scheduler's clear takes the buffer. Once access is released, the off is
/// delivered exactly once, and the runtime holds no active note.
#[test]
fn a_note_off_queued_while_control_owns_the_seam_is_delivered_once_access_is_released() {
    let (mut slot, shared, notes) = seam_recording_slot();

    render_block_with_events(&mut slot, &[engine_note(60, 100, 0, true, 0)]);
    assert_eq!(
        *notes.lock().expect("the note log"),
        vec![(60, 100, 0, true, 0)],
        "the note-on is delivered while the seam is free"
    );

    // Non-RT control owns the seam for the duration of this guard.
    let _control_guard = shared
        .try_claim_control()
        .expect("the control path takes a free seam");

    render_block_with_events(&mut slot, &[engine_note(60, 100, 0, false, 0)]);
    assert_eq!(
        notes.lock().expect("the note log").len(),
        1,
        "the bypassed block invokes no runtime and delivers nothing"
    );
    drop(_control_guard);

    render_block_with_events(&mut slot, &[]);
    assert_eq!(
        *notes.lock().expect("the note log"),
        vec![(60, 100, 0, true, 0), (60, 100, 0, false, 0)],
        "the held note-off is delivered once access is back, and no active note remains"
    );
}

/// Two bypassed blocks in a row each owe their events, and the recovery
/// owes each of them once: held twice is a stuck key released twice as
/// well as a double-delivered off, and lost once is the original defect.
#[test]
fn two_declined_blocks_deliver_their_events_once_in_order() {
    let (mut slot, shared, notes) = seam_recording_slot();

    render_block_with_events(&mut slot, &[engine_note(60, 100, 0, true, 0)]);

    let _control_guard = shared.try_claim_control().expect("a free seam");
    render_block_with_events(&mut slot, &[engine_note(60, 100, 0, false, 0)]);
    render_block_with_events(&mut slot, &[engine_note(62, 100, 0, true, 0)]);
    drop(_control_guard);

    render_block_with_events(&mut slot, &[]);
    assert_eq!(
        *notes.lock().expect("the note log"),
        vec![
            (60, 100, 0, true, 0),
            (60, 100, 0, false, 0),
            (62, 100, 0, true, 0),
        ],
        "each bypassed block's events are delivered once, in arrival order"
    );
}

/// A full engine block of note-ons, each identified by its velocity.
fn full_block_of_held_notes(first_velocity: u8) -> Vec<MidiNoteEvent> {
    (0..MIDI_EVENT_BUFFER_CAPACITY)
        .map(|index| engine_note(60, first_velocity + index as u8, 0, true, index as u32))
        .collect()
}

/// A bypassed block at full capacity fills the retention queue exactly, and
/// the first block the plugin receives hands every retained event over,
/// oldest first, before anything else.
#[test]
fn a_full_bypassed_block_is_delivered_whole_once_access_is_released() {
    let (mut slot, shared, notes) = seam_recording_slot();
    let held = full_block_of_held_notes(1);

    let control_guard = shared.try_claim_control().expect("a free seam");
    render_block_with_events(&mut slot, &held);
    drop(control_guard);
    render_block_with_events(&mut slot, &[]);

    let identities: Vec<u8> = notes
        .lock()
        .expect("the note log")
        .iter()
        .map(|note| note.1)
        .collect();
    let expected: Vec<u8> = held.iter().map(|note| note.velocity).collect();
    assert_eq!(identities, expected, "every retained event, in order");
    assert_eq!(shared.dropped_note_events(), 0, "nothing was dropped");
}

/// The retention queue is one engine block deep. A second bypassed block
/// arriving while it is full has nowhere to go, and those events are lost:
/// the loss must be counted, never silent.
#[test]
fn events_a_full_retention_queue_cannot_hold_are_counted_as_dropped() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (mut slot, shared, notes) = seam_recording_slot();
    let first = full_block_of_held_notes(1);
    let overflow = [
        engine_note(62, 100, 0, true, 0),
        engine_note(62, 0, 0, false, 5),
    ];

    let control_guard = shared.try_claim_control().expect("a free seam");
    render_block_with_events(&mut slot, &first);
    render_block_with_events(&mut slot, &overflow);
    drop(control_guard);
    render_block_with_events(&mut slot, &[]);

    assert_eq!(
        notes.lock().expect("the note log").len(),
        MIDI_EVENT_BUFFER_CAPACITY,
        "the queue delivers the block it holds"
    );
    assert_eq!(
        shared.dropped_note_events(),
        overflow.len() as u64,
        "each event the queue could not hold is counted"
    );
}

/// Both process entries count a block they could not hand the plugin, and
/// neither counts one they did. Mutation: drop either
/// `record_unserved_block` call — its count stays behind.
#[test]
fn a_block_the_slot_could_not_serve_is_counted_and_a_served_one_is_not() {
    let (mut slot, shared, _notes) = seam_recording_slot();
    render_block_with_events(&mut slot, &[]);
    let mut left = [0.25f32; 64];
    let mut right = [0.25f32; 64];
    slot.process_audio(&mut left, &mut right, 64);
    assert_eq!(shared.unserved_blocks(), 0, "both blocks were served");

    let guard = shared
        .try_claim_control()
        .expect("the control path takes a free seam");
    render_block_with_events(&mut slot, &[]);
    // The served block above left the plugin's output in both buffers.
    left.fill(0.25);
    right.fill(0.25);
    slot.process_audio(&mut left, &mut right, 64);
    drop(guard);

    assert_eq!(shared.unserved_blocks(), 2);
    assert!(
        left.iter().chain(&right).all(|sample| *sample == 0.25),
        "an unserved block passes through untouched"
    );
}

/// The count is an atomic add on the audio thread, never an allocation.
#[cfg(debug_assertions)]
#[test]
fn counting_an_unserved_block_never_allocates() {
    let (mut slot, shared, _notes) = seam_recording_slot();
    let guard = shared
        .try_claim_control()
        .expect("the control path takes a free seam");
    let mut left = [0.5f32; 64];
    let mut right = [0.5f32; 64];
    assert_no_alloc::assert_no_alloc(|| {
        slot.process_audio(&mut left, &mut right, 64);
        slot.process_with_events(&mut left, &mut right, 64, &[], &TransportState::default());
    });
    drop(guard);
    assert_eq!(shared.unserved_blocks(), 2);
}
