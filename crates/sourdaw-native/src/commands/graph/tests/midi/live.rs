use crate::commands::graph::registry::*;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::BuiltinEffectType;
use std::sync::Arc;
use crate::commands::graph::tests::support::{map_unbound_batch, only_control_op, only_note_op, registry_with_builtin_device, registry_with_hosted_device, send_midi_control_batch, send_midi_note_batch};


/// A live note names the strip its device is on, and a producer that lost
/// track of which strip that is is told rather than played on the wrong one.
#[test]
fn send_midi_note_at_a_device_on_another_strip_is_refused() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    registry.strips.insert(
        "t2".to_string(),
        StripEntry {
            native_id: 2,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: Vec::new(),
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    let batch = send_midi_note_batch("t2", "d1", 60, 100, 0, true);

    let refusal = map_unbound_batch(
        &batch,
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect_err("a device held on another strip is refused");

    assert!(
        refusal.contains("send-midi-note: device 'd1' is not on strip 't2'"),
        "refusal must name the strip the device is not on: {refusal}"
    );
}


/// A live note past MIDI's own range is refused control-side, naming the
/// field and the value. The engine could only answer such a note as a count
/// on the audio thread, and an unaddressable one is never tracked as
/// sounding — so nothing would ever release the key it pressed.
///
/// The top of every range maps first, because it is what tells a bound from
/// an off-by-one: a check that refused `>=` its own maximum would refuse
/// the loudest note on the highest key of the last channel, and no refusal
/// drawn from past that range would ever say so.
#[test]
fn send_midi_note_past_the_midi_range_is_refused_naming_field_and_value() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let mapped = map_unbound_batch(
        &send_midi_note_batch("t1", "d1", 127, 127, 15, true),
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect("the top of MIDI's own range is inside it");

    let (_, event) = only_note_op(&mapped.ops);
    assert_eq!(event.note, 127, "note 127 is a key, not an overflow");
    assert_eq!(
        event.velocity, 127,
        "velocity 127 is full scale, not past it"
    );
    assert_eq!(
        event.channel, 15,
        "channel 15 is the sixteenth, not past it"
    );

    for (note, velocity, expected) in [
        (
            128,
            100,
            "send-midi-note: note 128 has no address in the note store",
        ),
        (60, 128, "send-midi-note: velocity 128 is outside 0..=127"),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_note_batch("t1", "d1", note, velocity, 0, true);

        let refusal = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect_err("a note past MIDI's range is refused");

        assert!(
            refusal.contains(expected),
            "refusal must name the field and the value: {refusal}"
        );
    }
}


/// A controller past MIDI's own range is refused control-side, naming the
/// command, the field and the value.
///
/// The top of every range maps first, for the reason
/// [`send_midi_note_past_the_midi_range_is_refused_naming_field_and_value`]
/// states: a check written `>=` its own maximum would refuse a damper
/// pressed to the floor on the last channel, and no refusal taken from past
/// the range could tell that apart from a correct bound.
#[test]
fn send_midi_control_past_the_midi_range_is_refused_naming_field_and_value() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let mapped = map_unbound_batch(
        &send_midi_control_batch("t1", "d1", 127, 127, 15),
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect("the top of MIDI's own range is inside it");

    let (_, event) = only_control_op(&mapped.ops);
    assert_eq!(
        event.controller, 127,
        "controller 127 is a controller, not an overflow"
    );
    assert_eq!(event.value, 127, "value 127 is full scale, not past it");
    assert_eq!(
        event.channel, 15,
        "channel 15 is the sixteenth, not past it"
    );

    for (controller, value, channel, expected) in [
        (
            128,
            100,
            0,
            "send-midi-control: controller 128 is outside 0..=127",
        ),
        (
            64,
            128,
            0,
            "send-midi-control: value 128 is outside 0..=127",
        ),
        (
            64,
            100,
            16,
            "send-midi-control: channel 16 has no address in the note store",
        ),
        (
            64,
            100,
            -1,
            "send-midi-control: channel -1 has no address in the note store",
        ),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_control_batch("t1", "d1", controller, value, channel);

        let refusal = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect_err("a controller past MIDI's range is refused");

        assert!(
            refusal.contains(expected),
            "refusal must name the command, the field and the value: {refusal}"
        );
    }
}


/// A controller aimed at a device the registry cannot voice notes through
/// is refused exactly where a live note aimed at one is: both resolve their
/// device through `midi_device_plugin_id`, so a controller must never reach
/// an instrument a note could not.
///
/// Both refusals it can draw, because they sit on different lines of that
/// resolution: a device the registry has never heard of, and one it holds
/// with no note store.
#[test]
fn send_midi_control_at_an_unknown_device_is_refused() {
    for (device_id, expected) in [
        ("d-nobody", "send-midi-control: unknown device 'd-nobody'"),
        (
            "d-knead",
            "send-midi-control: device 'd-knead' holds no note store",
        ),
    ] {
        let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);
        let batch = send_midi_control_batch("t1", device_id, 64, 127, 0);

        let refusal = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect_err("a controller at a device that voices no notes is refused");

        assert!(
            refusal.contains(expected),
            "refusal must name the command and the device: {refusal}"
        );
    }
}
