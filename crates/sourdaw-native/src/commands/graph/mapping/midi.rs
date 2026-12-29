use super::super::registry::{DeviceOrigin, GraphRegistry};
use super::super::wire::{
    MidiChannelEventPayload, MidiChannelMessagePayload, MidiNotePayload, ScheduledMidiPayload,
    MAX_MIDI_CONTROLLER_VALUE, MIDI_CHANNELS, NOTES_PER_CHANNEL,
};
use super::units::{finite, seconds_to_frames};
use super::MappingContext;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::midi::note_store::TimedMidiNote;
use daw_engine::midi_fx::{probability_percent_to_cutoff, PROBABILITY_CUTOFF_RANGE};
use daw_engine::plugin_slot::{MidiChannelMessage, MidiNoteEvent, PITCH_BEND_MAX};
use daw_engine::scheduler::GraphCommand;

/// Resolve the engine plugin id a device's MIDI addresses, or refuse by name.
///
/// The same lookup and the same two refusals `write-device-parameter` makes,
/// under whichever command name is asking: a device the registry does not hold,
/// and one held on a different strip than the command claims. Then a third that
/// command has no need of: a device holding no note store.
///
/// That third one reads [`DeviceEntry::note_sink`], because *store presence is
/// decided at registration* rather than by what the device does with what
/// lands in it. Every engine-owned device is registered by an
/// `AddHostedPlugin`, which attaches a note store unconditionally — a hosted
/// reverb or a CLAP note effect gets one exactly as an instrument does, and so
/// does a Crumbs slot, which `commands::crumbs::register_crumbs_slot`
/// registers the same way. The drain reaches every hosted slot, and
/// the wrapper decides from there: CLAP hands every plugin the events, so a
/// reverb ignores them and a note effect reads them while its note output
/// has no route in this host; VST3 withholds them from a plugin with no
/// event input bus (`stage_midi`). Neither is a refusal the mapping makes.
/// A built-in is an `AddDetachedEffect`, which carries a store exactly when
/// the type sounds notes.
///
/// So ownership no longer stands in for store presence: a built-in instrument
/// holds one while a built-in effect does not, and the registered type is what
/// parts them. Scheduling at a device with no store spends a whole batch the
/// store side can answer only as a count on the audio thread, which is why the
/// refusal is taken here.
pub(in crate::commands::graph) fn midi_device_plugin_id(
    registry: &GraphRegistry,
    track_id: &str,
    device_id: &str,
    command: &'static str,
) -> Result<usize, GraphRefusal> {
    let device = registry
        .devices
        .get(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command,
            device_id: device_id.to_string(),
        })?;
    if device.strip_id != track_id {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command,
            device_id: device_id.to_string(),
            strip_id: track_id.to_string(),
        });
    }
    if !device.note_sink() {
        return Err(GraphRefusal::NoNoteStore {
            command,
            device_id: device_id.to_string(),
        });
    }
    Ok(device.native_effect_id)
}

/// The fixed acceptance cutoff a scheduled note carries.
///
/// Absent probability is the always-plays cutoff, which is exactly what the
/// live `send_plugin_midi` path writes; a stated one goes through the shared
/// converter, so this wire and a MIDI FX chain agree on what a chance means.
pub(in crate::commands::graph) fn scheduled_probability_cutoff(
    probability: Option<f64>,
) -> Result<u64, GraphRefusal> {
    let Some(probability) = probability else {
        return Ok(PROBABILITY_CUTOFF_RANGE);
    };
    let probability = finite(probability, "schedule-midi probability")?;
    if !(0.0..=1.0).contains(&probability) {
        return Err(GraphRefusal::ProbabilityOutOfRange { probability });
    }
    Ok(probability_percent_to_cutoff(probability * 100.0))
}

/// Refuse a note address the engine's sounding set cannot hold, naming the
/// field, the value and the command that carried it.
///
/// Checked here rather than left to the engine, which answers on the audio
/// thread and can only report a refusal as a count. A note the set cannot
/// address is never tracked as sounding, so nothing would ever release it —
/// which is the same reason a stored note and a live one both come through
/// here.
pub(in crate::commands::graph) fn check_note_address(
    note: u8,
    channel: i16,
    command: &'static str,
) -> Result<(), GraphRefusal> {
    check_channel_address(channel, command)?;
    if note >= NOTES_PER_CHANNEL {
        return Err(GraphRefusal::NoteUnaddressable { command, note });
    }
    Ok(())
}

/// The channel half of [`check_note_address`], on its own.
///
/// A controller carries a channel and no note, so it needs this half and not
/// the other. Factored rather than restated so one wire cannot start admitting
/// a channel the other refuses.
pub(in crate::commands::graph) fn check_channel_address(
    channel: i16,
    command: &'static str,
) -> Result<(), GraphRefusal> {
    if !(0..i16::from(MIDI_CHANNELS)).contains(&channel) {
        return Err(GraphRefusal::ChannelUnaddressable { command, channel });
    }
    Ok(())
}

/// Map one wire note onto the event the store holds.
pub(in crate::commands::graph) fn map_midi_note(
    note: &MidiNotePayload,
    probability_seed: u32,
    sample_rate: f32,
) -> Result<TimedMidiNote, GraphRefusal> {
    check_note_address(note.note, i16::from(note.channel), "schedule-midi")?;
    Ok(TimedMidiNote {
        at_frame: seconds_to_frames(note.time, sample_rate, "schedule-midi time")?,
        event: MidiNoteEvent {
            note: note.note,
            velocity: note.velocity,
            channel: i16::from(note.channel),
            is_note_on: note.is_note_on,
            // Written by delivery, from the note's frame and the first frame of
            // the span that renders it.
            frame_offset: 0,
            probability_cutoff: scheduled_probability_cutoff(note.probability)?,
            project_probability_seed: probability_seed,
            clip_id_hash: note.clip_id_hash.unwrap_or(0),
            event_id_hash: note.event_id_hash.unwrap_or(0),
            absolute_occurrence_index: note.absolute_occurrence_index.unwrap_or(0),
            articulation_id: note.articulation_id,
            message: MidiChannelMessage::Note,
        },
    })
}

/// Map one wire channel message onto the event the store holds.
///
/// A number MIDI has no room for is refused by name rather than masked, for
/// the reason a note on no channel is: the instrument would read a different
/// message from the one the producer wrote.
pub(in crate::commands::graph) fn map_midi_channel_message(
    payload: &MidiChannelEventPayload,
    sample_rate: f32,
) -> Result<TimedMidiNote, GraphRefusal> {
    let event = build_channel_event(i16::from(payload.channel), payload.message, "schedule-midi")?;
    Ok(TimedMidiNote {
        at_frame: seconds_to_frames(payload.time, sample_rate, "schedule-midi time")?,
        event,
    })
}

/// The event one wire channel message is, with no frame of its own: stamped at
/// the head of the block that renders it.
pub(in crate::commands::graph) fn build_channel_event(
    channel: i16,
    message: MidiChannelMessagePayload,
    command: &'static str,
) -> Result<MidiNoteEvent, GraphRefusal> {
    check_channel_address(channel, command)?;
    let message = match message {
        MidiChannelMessagePayload::ControlChange { controller, value } => {
            check_seven_bit(command, "controller", controller)?;
            check_seven_bit(command, "controller value", value)?;
            MidiChannelMessage::ControlChange { controller, value }
        }
        MidiChannelMessagePayload::PitchBend { value } => {
            if value > PITCH_BEND_MAX {
                return Err(GraphRefusal::ChannelMessageOutOfRange {
                    command,
                    what: "pitch bend",
                    value,
                    max: PITCH_BEND_MAX,
                });
            }
            MidiChannelMessage::PitchBend { value }
        }
        MidiChannelMessagePayload::ChannelPressure { value } => {
            check_seven_bit(command, "channel pressure", value)?;
            MidiChannelMessage::ChannelPressure { value }
        }
    };
    Ok(MidiNoteEvent::channel_message(channel, message))
}

/// Controllers 120 through 127 are channel mode messages; they act on the
/// instrument rather than describe state, so a chase refuses them.
pub(in crate::commands::graph) fn refuse_chased_channel_mode(
    event: &MidiNoteEvent,
    command: &'static str,
) -> Result<(), GraphRefusal> {
    match event.message {
        MidiChannelMessage::ControlChange { controller, .. }
            if (120..=127).contains(&controller) =>
        {
            Err(GraphRefusal::ChasedChannelMode {
                command,
                controller: u16::from(controller),
            })
        }
        _ => Ok(()),
    }
}

/// The engine plugin id of a device the engine hosts as a plugin, refused by
/// name for a built-in body or a sampler: raw channel messages are for the
/// instruments that read them.
pub(in crate::commands::graph) fn hosted_device_plugin_id(
    registry: &GraphRegistry,
    track_id: &str,
    device_id: &str,
    command: &'static str,
) -> Result<usize, GraphRefusal> {
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, command)?;
    let hosted = registry
        .devices
        .get(device_id)
        .is_some_and(|device| device.origin == DeviceOrigin::Hosted);
    if !hosted {
        return Err(GraphRefusal::NotHostedDevice {
            command,
            device_id: device_id.to_string(),
        });
    }
    Ok(plugin_id)
}

/// The engine plugin id of a device that accepts chased channel state: any
/// hosted plugin, or a built-in body that takes stored controllers
/// ([`BuiltinEffectType::takes_stored_controllers`]).
pub(in crate::commands::graph) fn chase_midi_device_plugin_id(
    registry: &GraphRegistry,
    track_id: &str,
    device_id: &str,
    command: &'static str,
) -> Result<usize, GraphRefusal> {
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, command)?;
    let accepts_chase = registry
        .devices
        .get(device_id)
        .is_some_and(|device| match device.origin {
            DeviceOrigin::Hosted => true,
            DeviceOrigin::Builtin(builtin) => builtin.takes_stored_controllers(),
            DeviceOrigin::Crumbs => false,
        });
    if !accepts_chase {
        return Err(GraphRefusal::NotHostedDevice {
            command,
            device_id: device_id.to_string(),
        });
    }
    Ok(plugin_id)
}

pub(in crate::commands::graph) fn check_seven_bit(
    command: &'static str,
    what: &'static str,
    value: u8,
) -> Result<(), GraphRefusal> {
    if value > MAX_MIDI_CONTROLLER_VALUE {
        return Err(GraphRefusal::ChannelMessageOutOfRange {
            command,
            what,
            value: u16::from(value),
            max: u16::from(MAX_MIDI_CONTROLLER_VALUE),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn schedule_midi(
    ctx: MappingContext<'_>,
    track_id: &String,
    device_id: &String,
    probability_seed: &u32,
    notes: &Vec<ScheduledMidiPayload>,
) -> Result<(), GraphRefusal> {
    let MappingContext {
        registry,
        sample_rate,
        hosted,
        ops,
        ..
    } = ctx;
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "schedule-midi")?;
    // The store's ceiling, checked here because the store can only
    // answer a batch past it with a refusal counted on the audio
    // thread. Exactly the ceiling fits; one more does not. The live
    // engine's store is the fixed live reserve; an offline render
    // sizes its stores from the batch, up to the offline ceiling.
    let ceiling = hosted.note_batch_ceiling();
    if notes.len() > ceiling {
        return Err(GraphRefusal::MidiNoteCeiling {
            notes: notes.len(),
            ceiling,
        });
    }
    let mut mapped = notes
        .iter()
        .map(|entry| match entry {
            ScheduledMidiPayload::Note(note) => map_midi_note(note, *probability_seed, sample_rate),
            ScheduledMidiPayload::Channel(message) => {
                map_midi_channel_message(message, sample_rate)
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    // The store refuses an unordered batch: sorting runs on the audio
    // thread only by allocating, so it belongs on this side of the ring
    // exactly as it does in `EngineHandle::schedule_midi_notes`. Stable,
    // so two notes written for one sample keep the order the producer
    // wrote them in — the only order it can express for that pair.
    mapped.sort_by_key(|note| note.at_frame);
    // No budget charge: budgets bound the parameter stamps a queue
    // holds, and scheduled MIDI is bounded by the store's own capacity
    // instead.
    ops.push(GraphCommand::ScheduleMidiNotes {
        plugin_id,
        notes: mapped.into_boxed_slice(),
    });
    Ok(())
}
