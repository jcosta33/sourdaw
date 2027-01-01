use super::super::registry::GraphRegistry;
use super::super::wire::{
    LiveHoldPayload, MidiChannelMessagePayload, ReleaseLiveHoldsPayload, MAX_MIDI_CONTROLLER,
    MAX_MIDI_CONTROLLER_VALUE, MAX_MIDI_VELOCITY,
};
use super::midi::{
    build_channel_event, chase_midi_device_plugin_id, check_channel_address, check_note_address,
    hosted_device_plugin_id, midi_device_plugin_id, refuse_chased_channel_mode,
};
use super::units::seconds_to_frames;
use super::MappingContext;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::midi::stored_pedals::LiveHolds;
use daw_engine::midi_fx::PROBABILITY_CUTOFF_RANGE;
use daw_engine::plugin_slot::{MidiChannelMessage, MidiControlEvent, MidiNoteEvent};
use daw_engine::scheduler::GraphCommand;

/// The channel mask and holds a release names, refused by name where it names
/// nothing or a channel the wire has no room for.
pub(in crate::commands::graph) fn map_release_live_holds(
    payload: &ReleaseLiveHoldsPayload,
) -> Result<(u16, LiveHolds), GraphRefusal> {
    let channels = match payload.channel {
        None => u16::MAX,
        Some(channel) => {
            check_channel_address(channel, "release-live-holds")?;
            1u16 << channel
        }
    };
    let holds = match &payload.holds {
        None => LiveHolds::ALL,
        Some(named) if named.is_empty() => return Err(GraphRefusal::NoLiveHoldNamed),
        Some(named) => named
            .iter()
            .fold(LiveHolds::default(), |holds, hold| match hold {
                LiveHoldPayload::Sustain => LiveHolds {
                    sustain: true,
                    ..holds
                },
                LiveHoldPayload::Sostenuto => LiveHolds {
                    sostenuto: true,
                    ..holds
                },
                LiveHoldPayload::Soft => LiveHolds {
                    soft: true,
                    ..holds
                },
                LiveHoldPayload::Wheel => LiveHolds {
                    wheel: true,
                    ..holds
                },
            }),
    };
    Ok((channels, holds))
}

pub(super) struct LiveMidiNote {
    pub note: u8,
    pub velocity: u8,
    pub channel: i16,
    pub is_note_on: bool,
    pub voice_id: Option<u32>,
}

pub(super) fn send_midi_note(
    ctx: MappingContext<'_>,
    track_id: &str,
    device_id: &str,
    live_note: LiveMidiNote,
) -> Result<(), GraphRefusal> {
    let LiveMidiNote {
        note,
        velocity,
        channel,
        is_note_on,
        voice_id,
    } = live_note;
    let MappingContext { registry, ops, .. } = ctx;
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "send-midi-note")?;
    if velocity > MAX_MIDI_VELOCITY {
        return Err(GraphRefusal::VelocityOutOfRange { velocity });
    }
    check_note_address(note, channel, "send-midi-note")?;
    // No budget charge: budgets bound the parameter stamps a queue
    // holds, and a live note waits in no queue. Its only capacity is
    // the block-local MIDI buffer the engine drains every callback,
    // whose overflow the engine counts itself.
    ops.push(GraphCommand::SendMidiNote(
        plugin_id,
        MidiNoteEvent {
            note,
            velocity,
            channel,
            is_note_on,
            // The head of the next block: a live note names no frame to
            // be stamped against.
            frame_offset: 0,
            // A live note always plays. Chance is arrangement material,
            // and belongs to the notes a producer wrote.
            probability_cutoff: PROBABILITY_CUTOFF_RANGE,
            project_probability_seed: 0,
            clip_id_hash: 0,
            event_id_hash: 0,
            absolute_occurrence_index: 0,
            articulation_id: None,
            message: MidiChannelMessage::Note,
            voice_id,
        },
    ));
    Ok(())
}

pub(in crate::commands::graph) fn send_midi_channel(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    device_id: &str,
    channel: &i16,
    message: &MidiChannelMessagePayload,
) -> Result<(), GraphRefusal> {
    let plugin_id = hosted_device_plugin_id(registry, track_id, device_id, "send-midi-channel")?;
    let event = build_channel_event(*channel, *message, "send-midi-channel")?;
    // No budget charge, for the reason `send-midi-note` states.
    ops.push(GraphCommand::SendMidiNote(plugin_id, event));
    Ok(())
}

pub(in crate::commands::graph) fn chase_midi_channel(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    device_id: &str,
    channel: &i16,
    message: &MidiChannelMessagePayload,
) -> Result<(), GraphRefusal> {
    let plugin_id =
        chase_midi_device_plugin_id(registry, track_id, device_id, "chase-midi-channel")?;
    let event = build_channel_event(*channel, *message, "chase-midi-channel")?;
    refuse_chased_channel_mode(&event, "chase-midi-channel")?;
    ops.push(GraphCommand::ChaseMidi(plugin_id, event));
    Ok(())
}

pub(in crate::commands::graph) fn release_live_holds(
    ops: &mut Vec<GraphCommand>,
    payload: &ReleaseLiveHoldsPayload,
) -> Result<(), GraphRefusal> {
    let (channels, holds) = map_release_live_holds(payload)?;
    // No budget charge, for the reason `send-midi-note` states. It
    // names no strip or device either: live input reaches exactly one
    // target at a time and `send-midi-channel`, the only payload that
    // sets a live claim, has one producer, so every device's claims
    // are that input's.
    ops.push(GraphCommand::ReleaseLiveHolds { channels, holds });
    Ok(())
}

pub(in crate::commands::graph) fn send_midi_control(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    device_id: &str,
    controller: &u8,
    value: &u8,
    channel: &i16,
) -> Result<(), GraphRefusal> {
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "send-midi-control")?;
    if *controller > MAX_MIDI_CONTROLLER {
        return Err(GraphRefusal::ControllerOutOfRange {
            controller: *controller,
        });
    }
    if *value > MAX_MIDI_CONTROLLER_VALUE {
        return Err(GraphRefusal::ControllerValueOutOfRange { value: *value });
    }
    check_channel_address(*channel, "send-midi-control")?;
    // No budget charge, for the reason `send-midi-note` states and one
    // more: a controller waits in no queue at all. The engine applies
    // it to the instance on the drain rather than pushing it into the
    // block-local MIDI buffer, so it has no capacity to overflow.
    ops.push(GraphCommand::SendMidiControl(
        plugin_id,
        MidiControlEvent {
            controller: *controller,
            value: *value,
            channel: *channel,
        },
    ));
    Ok(())
}

pub(in crate::commands::graph) fn clear_midi(
    registry: &mut GraphRegistry,
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    device_id: &str,
    from_time: &f64,
    to_time: &Option<f64>,
) -> Result<(), GraphRefusal> {
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "clear-midi")?;
    let from_frame = seconds_to_frames(*from_time, sample_rate, "clear-midi from time")?;
    let to_frame = match to_time {
        Some(to_time) => seconds_to_frames(*to_time, sample_rate, "clear-midi to time")?,
        // An absent end is the end of the store, so `0` with no end
        // clears it whole.
        None => u64::MAX,
    };
    if from_frame > to_frame {
        return Err(GraphRefusal::ClearWindowInverted {
            from_frame,
            to_frame,
        });
    }
    ops.push(GraphCommand::ClearMidiNotes {
        plugin_id,
        from_frame,
        to_frame,
    });
    Ok(())
}
