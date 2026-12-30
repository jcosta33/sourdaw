//! The built-in sampler voices keys only. A controller, a wheel or a pressure
//! message reaching its slot is no key, and must never act as one — least of
//! all as a release of key 0.

use super::support::*;
use super::*;

const FRAMES: usize = 512;

fn render(slot: &mut CrumbsPluginSlot, events: &[MidiNoteEvent]) -> Vec<f32> {
    let mut left = vec![0.0f32; FRAMES];
    let mut right = vec![0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        events,
        &TransportState::default(),
    );
    left
}

/// Key 0 held, then two blocks: one carrying channel messages, one without.
fn render_key_zero_then(events: &[MidiNoteEvent]) -> Vec<f32> {
    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    queue_a_loaded_sample(&mut tx);
    render(&mut slot, &[engine_note(0, 100, 0, true, 0)]);
    let mut output = render(&mut slot, events);
    output.extend(render(&mut slot, &[]));
    output
}

#[test]
fn channel_messages_leave_a_held_crumbs_key_zero_sounding() {
    let messages = [
        MidiChannelMessage::ControlChange {
            controller: 1,
            value: 90,
        },
        MidiChannelMessage::PitchBend { value: 12_000 },
        MidiChannelMessage::ChannelPressure { value: 70 },
    ]
    .map(|message| MidiNoteEvent::channel_message(0, message));

    let untouched = render_key_zero_then(&[]);
    assert!(
        untouched.iter().any(|&sample| sample != 0.0),
        "key 0 sounds, or this test proves nothing"
    );
    assert_eq!(
        render_key_zero_then(&messages),
        untouched,
        "no channel message releases or alters the held key"
    );
}

fn engine_note_with_voice(
    note: u8,
    velocity: u8,
    channel: i16,
    voice_id: u32,
    is_note_on: bool,
) -> MidiNoteEvent {
    let mut event = engine_note(note, velocity, channel, is_note_on, 0);
    event.voice_id = Some(voice_id);
    event
}

#[test]
fn voice_scoped_release_leaves_another_sources_same_channel_and_pitch_voice_sounding() {
    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    queue_a_loaded_sample(&mut tx);
    tx.push(CrumbsCommand::SetParam {
        param: daw_dsp::crumbs::types::CrumbsParam::Release,
        value: 0.0,
    })
    .unwrap();

    render(
        &mut slot,
        &[
            engine_note_with_voice(60, 100, 2, 101, true),
            engine_note_with_voice(60, 100, 2, 202, true),
        ],
    );
    let after_first_release = render(
        &mut slot,
        &[engine_note_with_voice(60, 0, 2, 101, false)],
    );
    assert!(
        after_first_release.iter().any(|&sample| sample != 0.0),
        "releasing one source voice must leave the other same-channel pitch sounding"
    );

    let mut after_second_release = render(
        &mut slot,
        &[engine_note_with_voice(60, 0, 2, 202, false)],
    );
    after_second_release.extend(render(&mut slot, &[]));
    assert_eq!(
        after_second_release,
        vec![0.0; after_second_release.len()],
        "releasing the last source voice must silence the key"
    );
}
