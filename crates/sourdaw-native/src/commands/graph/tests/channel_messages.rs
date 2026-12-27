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

fn chase_midi_channel_batch(
    track_id: &str,
    device_id: &str,
    channel: i16,
    message: Value,
) -> GraphBatchPayload {
    midi_batch(json!([{
        "kind": "chase-midi-channel",
        "trackId": track_id,
        "deviceId": device_id,
        "channel": channel,
        "message": message,
    }]))
}

#[test]
fn chase_midi_channel_maps_onto_a_chase_op_not_a_live_message() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let batch = chase_midi_channel_batch(
        "t1",
        "d1",
        2,
        json!({ "kind": "control-change", "controller": 64, "value": 127 }),
    );

    let mapped = map_wire_batch(&batch, &mut registry).expect("a chase maps");

    assert_eq!(mapped.ops.len(), 1);
    let GraphCommand::ChaseMidi(plugin_id, event) = &mapped.ops[0] else {
        panic!("chase-midi-channel must map onto ChaseMidi");
    };
    assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
    assert_eq!(
        event.message,
        MidiChannelMessage::ControlChange {
            controller: 64,
            value: 127
        }
    );
    assert_eq!(event.channel, 2);
    assert_eq!(event.frame_offset, 0);
}

#[test]
fn chase_midi_channel_refuses_a_number_midi_has_no_room_for_by_name() {
    for (message, channel, expected) in [
        (
            json!({ "kind": "control-change", "controller": 1, "value": 64 }),
            16,
            "channel 16 has no address in the note store",
        ),
        (
            json!({ "kind": "control-change", "controller": 128, "value": 0 }),
            0,
            "controller 128 is outside 0..=127",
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
        let batch = chase_midi_channel_batch("t1", "d1", channel, message);

        let refusal = map_wire_batch(&batch, &mut registry)
            .expect_err("a message MIDI cannot carry is refused");

        assert!(
            refusal.contains("chase-midi-channel: ") && refusal.contains(expected),
            "refusal must name the command and the number: {refusal}"
        );
    }
}

#[test]
fn chase_midi_channel_refuses_a_channel_mode_message_by_name() {
    for controller in 120..=127 {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = chase_midi_channel_batch(
            "t1",
            "d1",
            0,
            json!({ "kind": "control-change", "controller": controller, "value": 0 }),
        );

        let refusal = map_wire_batch(&batch, &mut registry)
            .expect_err("a chase never carries a channel mode message");

        assert!(
            refusal.contains("chase-midi-channel: ")
                && refusal.contains(&format!("controller {controller}"))
                && refusal.contains("channel mode message"),
            "refusal must name the command and the controller: {refusal}"
        );
    }
}

#[test]
fn chase_midi_channel_admits_the_last_controller_below_channel_mode() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let batch = chase_midi_channel_batch(
        "t1",
        "d1",
        0,
        json!({ "kind": "control-change", "controller": 119, "value": 5 }),
    );

    let mapped = map_wire_batch(&batch, &mut registry).expect("controller 119 is chased");

    assert_eq!(mapped.ops.len(), 1);
}

#[test]
fn chase_midi_channel_refuses_a_device_that_is_not_a_hosted_plugin_by_name() {
    let message = json!({ "kind": "control-change", "controller": 1, "value": 64 });
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
    let refusal = map_wire_batch(
        &chase_midi_channel_batch("t1", "d-ferm", 0, message),
        &mut registry,
    )
    .expect_err("a built-in takes no raw channel message");

    assert!(
        refusal.contains("chase-midi-channel: device 'd-ferm' is not a hosted plugin"),
        "{refusal}"
    );
}

#[test]
fn chase_midi_channel_admits_grand_boule_and_levain_builtins() {
    for (device_id, builtin, controller, value) in [
        ("d-gb", BuiltinEffectType::GrandBoule, 64, 127),
        ("d-levain", BuiltinEffectType::Levain, 11, 80),
    ] {
        let mut registry = registry_with_builtin_device("t1", device_id, builtin);
        let batch = chase_midi_channel_batch(
            "t1",
            device_id,
            2,
            json!({ "kind": "control-change", "controller": controller, "value": value }),
        );

        let mapped = map_wire_batch(&batch, &mut registry).expect(
            "chase-midi-channel must admit built-in instruments that take stored controllers",
        );

        assert_eq!(mapped.ops.len(), 1);
        let GraphCommand::ChaseMidi(plugin_id, event) = &mapped.ops[0] else {
            panic!("chase-midi-channel must map onto ChaseMidi");
        };
        assert_eq!(*plugin_id, IMMEDIATE_PARAM_EFFECT_ID);
        assert_eq!(event.channel, 2);
        assert_eq!(
            event.message,
            MidiChannelMessage::ControlChange { controller, value }
        );
    }
}

fn release_live_holds_batch(fields: Value) -> GraphBatchPayload {
    let mut command = json!({ "kind": "release-live-holds" });
    for (name, value) in fields.as_object().expect("fields are an object") {
        command[name] = value.clone();
    }
    midi_batch(json!([command]))
}

fn mapped_release(fields: Value) -> (u16, LiveHolds) {
    let mapped = map_wire_batch(
        &release_live_holds_batch(fields),
        &mut GraphRegistry::default(),
    )
    .expect("a release maps with no strip or device in the registry");
    assert_eq!(mapped.ops.len(), 1);
    let GraphCommand::ReleaseLiveHolds { channels, holds } = &mapped.ops[0] else {
        panic!("release-live-holds must map onto ReleaseLiveHolds");
    };
    (*channels, *holds)
}

#[test]
fn release_live_holds_defaults_to_every_channel_and_every_hold() {
    assert_eq!(mapped_release(json!({})), (u16::MAX, LiveHolds::ALL));
}

#[test]
fn release_live_holds_names_one_channel_by_its_bit() {
    for channel in 0..16u32 {
        assert_eq!(
            mapped_release(json!({ "channel": channel })),
            (1u16 << channel, LiveHolds::ALL),
            "channel {channel}"
        );
    }
}

#[test]
fn release_live_holds_names_each_hold_on_its_own() {
    for (name, expected) in [
        (
            "sustain",
            LiveHolds {
                sustain: true,
                ..LiveHolds::default()
            },
        ),
        (
            "sostenuto",
            LiveHolds {
                sostenuto: true,
                ..LiveHolds::default()
            },
        ),
        (
            "soft",
            LiveHolds {
                soft: true,
                ..LiveHolds::default()
            },
        ),
        (
            "wheel",
            LiveHolds {
                wheel: true,
                ..LiveHolds::default()
            },
        ),
    ] {
        assert_eq!(
            mapped_release(json!({ "holds": [name] })),
            (u16::MAX, expected),
            "{name}"
        );
    }
    assert_eq!(
        mapped_release(json!({ "holds": ["sustain", "wheel"] })).1,
        LiveHolds {
            sustain: true,
            wheel: true,
            ..LiveHolds::default()
        }
    );
}

#[test]
fn release_live_holds_refuses_a_channel_the_wire_has_no_room_for_by_name() {
    for channel in [16, -1] {
        let refusal = map_wire_batch(
            &release_live_holds_batch(json!({ "channel": channel })),
            &mut GraphRegistry::default(),
        )
        .expect_err("a channel outside 0..=15 is refused");
        assert!(
            refusal.contains(&format!(
                "release-live-holds: channel {channel} has no address in the note store"
            )),
            "{refusal}"
        );
    }
}

#[test]
fn release_live_holds_refuses_an_empty_list_of_holds_by_name() {
    let refusal = map_wire_batch(
        &release_live_holds_batch(json!({ "holds": [] })),
        &mut GraphRegistry::default(),
    )
    .expect_err("an empty list names no hold");
    assert!(
        refusal.contains("release-live-holds: holds is empty"),
        "{refusal}"
    );
}

#[test]
fn release_live_holds_fails_to_decode_an_unknown_hold_or_field() {
    for fields in [
        json!({ "holds": ["pitch"] }),
        json!({ "holds": ["Sustain"] }),
        json!({ "trackId": "t1" }),
        json!({ "deviceId": "d1" }),
    ] {
        let mut command = json!({ "kind": "release-live-holds" });
        for (name, value) in fields.as_object().expect("fields are an object") {
            command[name] = value.clone();
        }
        let decoded = serde_json::from_value::<GraphBatchPayload>(
            json!({ "schemaVersion": 1, "commands": [command] }),
        );
        assert!(decoded.is_err(), "{fields} must not decode");
    }
}

/// The wire carries a non-note message to the instrument as a live note
/// only through `send-midi-channel`; any other payload mapping onto
/// `SendMidiNote` with one would send the player's hands somewhere the
/// release's one-target reasoning does not cover.
#[test]
fn only_send_midi_channel_maps_a_non_note_message_onto_a_live_note_command() {
    let control = json!({ "kind": "control-change", "controller": 64, "value": 127 });
    let commands = [
        json!({
            "kind": "send-midi-note", "trackId": "t1", "deviceId": "d1",
            "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true,
        }),
        json!({
            "kind": "send-midi-control", "trackId": "t1", "deviceId": "d1",
            "controller": 64, "value": 127, "channel": 0,
        }),
        json!({
            "kind": "schedule-midi", "trackId": "t1", "deviceId": "d1",
            "probabilitySeed": MIDI_PROBABILITY_SEED,
            "notes": [note_at(0.0, 60, 0), channel_message(0.0, 0, control.clone())],
        }),
        json!({
            "kind": "send-midi-channel", "trackId": "t1", "deviceId": "d1",
            "channel": 0, "message": control,
        }),
        json!({ "kind": "release-live-holds" }),
    ];
    let mut non_note_live = Vec::new();
    for command in commands {
        let kind = command["kind"].as_str().expect("a kind").to_string();
        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_wire_batch(&midi_batch(json!([command])), &mut registry)
            .expect("a representative payload maps");
        assert!(!mapped.ops.is_empty(), "{kind} maps to something");
        for op in &mapped.ops {
            if let GraphCommand::SendMidiNote(_, event) = op {
                if event.message != MidiChannelMessage::Note {
                    non_note_live.push(kind.clone());
                }
            }
        }
    }
    assert_eq!(non_note_live, vec!["send-midi-channel".to_string()]);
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
