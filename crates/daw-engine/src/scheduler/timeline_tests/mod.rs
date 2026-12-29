//! Timeline behaviour that only a rendered block can show: the command path,
//! the playhead, the scheduler's device table, the retirement channel and the
//! master chain. Timeline logic that stands on its own — ramp interpolation,
//! the parameter queues, clip trim math, the chain's own guards — is tested in
//! `timeline.rs` beside the code that defines it; the integration tests that
//! need the whole block pipeline live here deliberately.

mod channel_messages;
mod clips;
mod compensation;
mod compensation_bus_sends;
mod compensation_generators;
mod compensation_routes;
mod detached_drain;
mod device_params;
mod dry_lines;
mod effect_placement;
mod hosted_params;
mod hosted_touch;
mod loop_pass;
mod master_fader;
mod midi_clears;
mod midi_live;
mod midi_releases;
mod midi_scheduled;
mod routing;
mod support;
mod tempo_maps;
mod transport;

use crate::scheduler::tests::support::*;

// @generated-imports-begin
use std::any::Any;

use crate::midi::note_store::MidiNoteStore;
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::release_note;
use crate::timeline::TimelineTrack;
use crate::transport_map::LoopRegion;
// @generated-imports-end
