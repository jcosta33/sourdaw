//! A `schedule-midi` carries control change, pitch bend and channel pressure
//! beside its notes (#7297): each maps onto the store at its own frame as the
//! message the producer wrote, and a number MIDI has no room for is refused by
//! name.

use super::*;

fn channel_message(time: f64, channel: u8, message: Value) -> Value {
    json!({ "time": time, "channel": channel, "message": message })
}

#[test]
fn schedule_midi_maps_channel_messages_beside_the_notes_at_their_frames() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let samples = TimelineSamplePool::default();
    let batch = schedule_midi_batch(
        "t1",
        "d1",
        json!([
            channel_message(
                0.25,
                2,
                json!({ "kind": "control-change", "controller": 64, "value": 127 })
            ),
            note_at(0.25, 60, 2),
            channel_message(0.5, 2, json!({ "kind": "pitch-bend", "value": 16_383 })),
            channel_message(0.75, 2, json!({ "kind": "channel-pressure", "value": 90 })),
        ]),
    );

    let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
        .expect("channel messages on a registered hosted device map");

    let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
        panic!("schedule-midi must map onto ScheduleMidiNotes");
    };
    let mapped: Vec<(u64, i16, MidiChannelMessage)> = notes
        .iter()
        .map(|note| (note.at_frame, note.event.channel, note.event.message))
        .collect();
    assert_eq!(
        mapped,
        vec![
            (
                12_000,
                2,
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 127
                }
            ),
            (12_000, 2, MidiChannelMessage::Note),
            (24_000, 2, MidiChannelMessage::PitchBend { value: 16_383 }),
            (36_000, 2, MidiChannelMessage::ChannelPressure { value: 90 }),
        ]
    );
    assert!(notes[1].event.is_note_on && notes[1].event.note == 60);
}

#[test]
fn schedule_midi_refuses_a_channel_message_midi_has_no_room_for() {
    let samples = TimelineSamplePool::default();

    for (message, channel, expected) in [
        (
            json!({ "kind": "control-change", "controller": 1, "value": 64 }),
            16,
            "channel 16 has no address in the note store",
        ),
        (
            json!({ "kind": "control-change", "controller": 128, "value": 0 }),
            0,
            "schedule-midi: controller 128 is outside 0..=127",
        ),
        (
            json!({ "kind": "control-change", "controller": 1, "value": 128 }),
            0,
            "schedule-midi: controller value 128 is outside 0..=127",
        ),
        (
            json!({ "kind": "pitch-bend", "value": 16_384 }),
            0,
            "schedule-midi: pitch bend 16384 is outside 0..=16383",
        ),
        (
            json!({ "kind": "channel-pressure", "value": 200 }),
            0,
            "schedule-midi: channel pressure 200 is outside 0..=127",
        ),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch =
            schedule_midi_batch("t1", "d1", json!([channel_message(0.0, channel, message)]));

        let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect_err("a message MIDI cannot carry is refused");

        assert!(
            refusal.contains(expected),
            "refusal must name the number: {refusal}"
        );
    }
}

/// One live channel message batch, spelled the way a producer spells one.
fn send_midi_channel_batch(
    track_id: &str,
    device_id: &str,
    channel: i16,
    message: Value,
) -> GraphBatchPayload {
    midi_batch(json!([{
        "kind": "send-midi-channel",
        "trackId": track_id,
        "deviceId": device_id,
        "channel": channel,
        "message": message,
    }]))
}

fn map_wire_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
) -> Result<MappedBatch, String> {
    map_unbound_batch(batch, registry, &TimelineSamplePool::default(), 48_000.0)
}

#[test]
fn send_midi_channel_maps_onto_an_immediate_channel_message_at_the_block_head() {
    for (message, expected) in [
        (
            json!({ "kind": "control-change", "controller": 1, "value": 90 }),
            MidiChannelMessage::ControlChange {
                controller: 1,
                value: 90,
            },
        ),
        (
            json!({ "kind": "pitch-bend", "value": 12_000 }),
            MidiChannelMessage::PitchBend { value: 12_000 },
        ),
        (
            json!({ "kind": "channel-pressure", "value": 77 }),
            MidiChannelMessage::ChannelPressure { value: 77 },
        ),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_channel_batch("t1", "d1", 3, message);

        let mapped = map_wire_batch(&batch, &mut registry).expect("a live message maps");

        assert_eq!(mapped.ops.len(), 1);
        let GraphCommand::SendMidiNote(plugin_id, event) = &mapped.ops[0] else {
            panic!("send-midi-channel must map onto SendMidiNote");
        };
        assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
        assert_eq!(event.message, expected);
        assert_eq!(event.channel, 3);
        assert_eq!(event.frame_offset, 0);
        assert_eq!(event.probability_cutoff, PROBABILITY_CUTOFF_RANGE);
    }
}

#[test]
fn send_midi_channel_refuses_a_number_midi_has_no_room_for_by_name() {
    for (message, channel, expected) in [
        (
            json!({ "kind": "control-change", "controller": 1, "value": 64 }),
            16,
            "channel 16 has no address in the note store",
        ),
        (
            json!({ "kind": "control-change", "controller": 1, "value": 64 }),
            -1,
            "channel -1 has no address in the note store",
        ),
        (
            json!({ "kind": "control-change", "controller": 128, "value": 0 }),
            0,
            "controller 128 is outside 0..=127",
        ),
        (
            json!({ "kind": "control-change", "controller": 1, "value": 128 }),
            0,
            "controller value 128 is outside 0..=127",
        ),
        (
            json!({ "kind": "pitch-bend", "value": 16_384 }),
            0,
            "pitch bend 16384 is outside 0..=16383",
        ),
        (
            json!({ "kind": "channel-pressure", "value": 200 }),
            0,
            "channel pressure 200 is outside 0..=127",
        ),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_channel_batch("t1", "d1", channel, message);

        let refusal = map_wire_batch(&batch, &mut registry)
            .expect_err("a message MIDI cannot carry is refused");

        assert!(
            refusal.contains("send-midi-channel: ") && refusal.contains(expected),
            "refusal must name the command and the number: {refusal}"
        );
    }
}

#[test]
fn send_midi_channel_refuses_a_device_that_is_not_a_hosted_plugin_by_name() {
    let message = json!({ "kind": "control-change", "controller": 1, "value": 64 });
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
    let refusal = map_wire_batch(
        &send_midi_channel_batch("t1", "d-ferm", 0, message.clone()),
        &mut registry,
    )
    .expect_err("a built-in takes no raw channel message");
    assert!(
        refusal.contains(
            "send-midi-channel: device 'd-ferm' is not a hosted plugin; \
             a built-in body takes no channel messages"
        ),
        "{refusal}"
    );

    let mut registry = registry_with_hosted_device("t1", "d1");
    let refusal = map_wire_batch(
        &send_midi_channel_batch("t1", "d-nobody", 0, message),
        &mut registry,
    )
    .expect_err("an unknown device is refused");
    assert!(
        refusal.contains("send-midi-channel: unknown device 'd-nobody'"),
        "{refusal}"
    );
}

#[test]
fn send_midi_channel_refuses_a_hosted_device_on_another_strip_by_name() {
    let message = json!({ "kind": "control-change", "controller": 1, "value": 64 });
    let mut registry = registry_with_hosted_device("t1", "d1");

    let refusal = map_wire_batch(
        &send_midi_channel_batch("t2", "d1", 0, message),
        &mut registry,
    )
    .expect_err("a device addressed through a strip that does not carry it is refused");

    assert!(
        refusal.contains("send-midi-channel: device 'd1' is not on strip 't2'"),
        "{refusal}"
    );
}

#[test]
fn send_midi_channel_refuses_a_crumbs_slot_as_not_a_hosted_plugin_by_name() {
    let message = json!({ "kind": "control-change", "controller": 1, "value": 64 });
    let mut registry = registry_with_hosted_device("t1", "d-crumbs");
    registry
        .devices
        .get_mut("d-crumbs")
        .expect("the fixture registers the device")
        .origin = DeviceOrigin::Crumbs;

    let refusal = map_wire_batch(
        &send_midi_channel_batch("t1", "d-crumbs", 0, message),
        &mut registry,
    )
    .expect_err("a Crumbs sampler takes no raw channel message");

    assert!(
        refusal.contains("send-midi-channel: device 'd-crumbs' is not a hosted plugin"),
        "{refusal}"
    );
}
