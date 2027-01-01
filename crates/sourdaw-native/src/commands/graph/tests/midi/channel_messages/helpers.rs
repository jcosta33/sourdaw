use crate::commands::graph::mapping::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{map_unbound_batch, midi_batch};
use crate::commands::graph::wire::*;
use crate::state::TimelineSamplePool;
use daw_engine::midi::stored_pedals::LiveHolds;
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use serde_json::Value;

pub(super) fn channel_message(time: f64, channel: u8, message: Value) -> Value {
    json!({ "time": time, "channel": channel, "message": message })
}

/// One live channel message batch, spelled the way a producer spells one.
pub(super) fn send_midi_channel_batch(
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

pub(super) fn map_wire_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
) -> Result<MappedBatch, String> {
    map_unbound_batch(batch, registry, &TimelineSamplePool::default(), 48_000.0)
}

pub(super) fn chase_midi_channel_batch(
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

pub(super) fn release_live_holds_batch(fields: Value) -> GraphBatchPayload {
    let mut command = json!({ "kind": "release-live-holds" });
    for (name, value) in fields.as_object().expect("fields are an object") {
        command[name] = value.clone();
    }
    midi_batch(json!([command]))
}

pub(super) fn mapped_release(fields: Value) -> (u16, LiveHolds) {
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
