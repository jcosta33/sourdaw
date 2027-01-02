//! The single admission/mapping pipeline: `map_command` chooses the owning
//! domain handler and mutates only its working registry clone.
pub(super) mod admission;
pub(super) mod clips;
pub(super) mod detectors;
pub(super) mod devices;
pub(super) mod midi;
pub(super) mod midi_scheduling;
pub(super) mod mixer;
pub(super) mod preview;
pub(super) mod routing;
pub(super) mod strips;
pub(super) mod transport;
pub(super) mod units;

pub(super) use admission::*;
pub(super) use clips::*;
pub(super) use detectors::*;
pub(super) use preview::*;
pub(super) use routing::*;
#[cfg(test)]
pub(super) use units::*;

pub(super) use super::values::MappedBatch;

use super::device::{AttachedCrumbs, HostedInstances, MapEnv};
use super::ledger::QueueBudgets;
use super::registry::GraphRegistry;
use super::wire::GraphCommandPayload;
use crate::commands::engine_transport::TransportMapsApplied;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::GraphCommand;

pub(in crate::commands::graph) struct MappingContext<'a> {
    pub(in crate::commands::graph) registry: &'a mut GraphRegistry,
    pub(in crate::commands::graph) sample_rate: f32,
    pub(in crate::commands::graph) hosted: &'a mut HostedInstances,
    pub(in crate::commands::graph) attached_crumbs: &'a mut AttachedCrumbs,
    pub(in crate::commands::graph) levain_banks: &'a mut LevainBankStore,
    pub(in crate::commands::graph) ops: &'a mut Vec<GraphCommand>,
    pub(in crate::commands::graph) budgets: &'a mut QueueBudgets,
    pub(in crate::commands::graph) touched: &'a mut Vec<String>,
}

pub(in crate::commands::graph) struct MapAccumulators<'a> {
    pub(in crate::commands::graph) budgets: &'a mut QueueBudgets,
    pub(in crate::commands::graph) touched: &'a mut Vec<String>,
    pub(in crate::commands::graph) transport_applied: &'a mut Option<TransportMapsApplied>,
}

#[allow(clippy::too_many_lines)]
pub(in crate::commands::graph) fn map_command(
    command: &GraphCommandPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    timeline_lease: Option<&str>,
    env: MapEnv<'_>,
    accumulators: MapAccumulators<'_>,
) -> Result<(), GraphRefusal> {
    let MapEnv {
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
    } = env;
    let MapAccumulators {
        budgets,
        touched,
        transport_applied,
    } = accumulators;
    match command {
        GraphCommandPayload::CreateTrackStrip {
            track_id,
            name: _,
            state,
            devices,
            honor_muted,
            contributes_audio,
            bypass_pan_law,
        } => {
            let ctx = MappingContext {
                registry,
                sample_rate,
                hosted,
                attached_crumbs,
                levain_banks,
                ops,
                budgets,
                touched,
            };
            strips::create_track_strip(
                ctx,
                track_id,
                state,
                devices,
                honor_muted,
                contributes_audio,
                bypass_pan_law,
            )
        }
        GraphCommandPayload::CreateBusStrip {
            bus_id,
            name: _,
            state,
            devices,
            honor_muted,
            contributes_audio,
        } => {
            let ctx = MappingContext {
                registry,
                sample_rate,
                hosted,
                attached_crumbs,
                levain_banks,
                ops,
                budgets,
                touched,
            };
            strips::create_bus_strip(ctx, bus_id, state, devices, honor_muted, contributes_audio)
        }
        GraphCommandPayload::ConnectClapAuxReturn {
            source_track_id,
            bus_id,
            source,
        } => routing::connect_clap_aux_return_command(
            registry,
            hosted,
            ops,
            source_track_id,
            bus_id,
            source,
        ),
        GraphCommandPayload::DisconnectClapAuxReturn {
            bus_id,
            engine_incarnation,
        } => routing::disconnect_clap_aux_return(registry, hosted, ops, bus_id, engine_incarnation),
        GraphCommandPayload::DisconnectLiveClapAuxReturn {
            bus_id,
            engine_incarnation,
            connected_batch,
            extra,
        } => routing::disconnect_live_clap_aux_return(
            registry,
            hosted,
            ops,
            bus_id,
            engine_incarnation,
            connected_batch,
            extra,
        ),
        GraphCommandPayload::ConnectVst3AuxReturn {
            source_track_id,
            bus_id,
            source,
        } => routing::connect_vst3_aux_return_command(
            registry,
            hosted,
            ops,
            source_track_id,
            bus_id,
            source,
        ),
        GraphCommandPayload::DisconnectVst3AuxReturn {
            bus_id,
            engine_incarnation,
        } => routing::disconnect_clap_aux_return(registry, hosted, ops, bus_id, engine_incarnation),
        GraphCommandPayload::DisconnectLiveVst3AuxReturn {
            bus_id,
            engine_incarnation,
            connected_batch,
            extra,
        } => routing::disconnect_live_clap_aux_return(
            registry,
            hosted,
            ops,
            bus_id,
            engine_incarnation,
            connected_batch,
            extra,
        ),
        GraphCommandPayload::ConnectClapDetector {
            source_strip_id,
            source_channel,
            target,
        } => detectors::connect_clap_detector(
            registry,
            hosted,
            ops,
            source_strip_id,
            source_channel,
            target,
        ),
        GraphCommandPayload::ConnectVst3Detector {
            source_strip_id,
            source_channel,
            target,
        } => detectors::connect_vst3_detector(
            registry,
            hosted,
            ops,
            source_strip_id,
            source_channel,
            target,
        ),
        GraphCommandPayload::DisconnectClapDetector { target } => {
            detectors::disconnect_clap_detector(registry, hosted, ops, target)
        }
        GraphCommandPayload::DisconnectVst3Detector { target } => {
            detectors::disconnect_vst3_detector(registry, hosted, ops, target)
        }
        GraphCommandPayload::SetTrackOutput { track_id, target } => {
            routing::set_track_output(registry, ops, track_id, target)
        }
        GraphCommandPayload::SetTrackInputMonitoring { track_id, enabled } => {
            strips::set_track_input_monitoring(registry, ops, track_id, enabled)
        }
        GraphCommandPayload::ReleaseTrackInputCarrier { track_id } => {
            strips::release_track_input_carrier(registry, ops, track_id)
        }
        GraphCommandPayload::AddSend {
            track_id,
            bus_id,
            tap,
            level,
            solo_gated,
        } => routing::add_send(registry, ops, track_id, bus_id, tap, level, solo_gated),
        GraphCommandPayload::RemoveSend { track_id, bus_id } => {
            routing::remove_send(registry, ops, track_id, bus_id)
        }
        GraphCommandPayload::InsertDevice {
            track_id,
            device,
            index,
        } => {
            let ctx = MappingContext {
                registry,
                sample_rate,
                hosted,
                attached_crumbs,
                levain_banks,
                ops,
                budgets,
                touched,
            };
            devices::insert_device(ctx, track_id, device, index)
        }
        GraphCommandPayload::RemoveDevice {
            track_id,
            device_id,
        } => devices::remove_device(registry, ops, budgets, touched, track_id, device_id),
        GraphCommandPayload::WriteParameter { target, write } => {
            mixer::map_parameter_write(target, write, registry, sample_rate, budgets, ops)
        }
        GraphCommandPayload::SetStripVcaMultiplier {
            track_id,
            multiplier,
        } => mixer::set_strip_vca_multiplier(registry, track_id, multiplier),
        GraphCommandPayload::CreateVcaTrack {
            vca_id,
            name: _,
            gain,
            muted,
            soloed,
        } => mixer::create_vca_track(registry, ops, vca_id, gain, muted, soloed),
        GraphCommandPayload::RemoveVcaTrack { vca_id } => {
            mixer::remove_vca_track(registry, ops, budgets, vca_id)
        }
        GraphCommandPayload::SetVcaMultiplier { vca_id, multiplier } => {
            mixer::set_vca_multiplier(registry, ops, budgets, vca_id, multiplier)
        }
        GraphCommandPayload::SetVcaMute { vca_id, muted } => {
            mixer::set_vca_mute(registry, ops, vca_id, muted)
        }
        GraphCommandPayload::SetVcaSolo { vca_id, soloed } => {
            mixer::set_vca_solo(registry, ops, vca_id, soloed)
        }
        GraphCommandPayload::SetStripVcaAssignment { track_id, vca_id } => {
            mixer::set_strip_vca_assignment(registry, ops, track_id, vca_id)
        }
        GraphCommandPayload::SetStripSolo { track_id, soloed } => {
            mixer::set_strip_solo(registry, ops, track_id, soloed)
        }
        GraphCommandPayload::SetStripSoloSafe {
            track_id,
            solo_safe,
        } => mixer::set_strip_solo_safe(registry, ops, track_id, solo_safe),
        GraphCommandPayload::HostedParameterTouch { target, touch } => {
            devices::hosted_parameter_touch(registry, ops, hosted, target, touch)
        }
        GraphCommandPayload::WriteDeviceParameter { target, write } => {
            devices::write_device_parameter(registry, sample_rate, ops, budgets, target, write)
        }
        GraphCommandPayload::SetGrinderModel {
            track_id,
            device_id,
            request_id: _,
            model_json: _,
            values,
            reset_parameter_ids,
        } => devices::set_grinder_model(
            registry,
            ops,
            budgets,
            track_id,
            device_id,
            values,
            reset_parameter_ids,
        ),
        GraphCommandPayload::SetDeviceParameters {
            track_id,
            device_id,
            values,
        } => devices::set_device_parameters(registry, ops, budgets, track_id, device_id, values),
        GraphCommandPayload::SetDeviceBypass {
            track_id,
            device_id,
            bypassed,
        } => devices::set_device_bypass(registry, ops, track_id, device_id, bypassed),
        GraphCommandPayload::SetDeviceModAssignments {
            track_id,
            device_id,
            assignments,
        } => devices::set_device_mod_assignments(
            registry,
            ops,
            budgets,
            track_id,
            device_id,
            assignments,
        ),
        GraphCommandPayload::StartGrandBoulePreview {
            target,
            strike_id,
            note,
            velocity,
        } => preview::start_grand_boule_preview(registry, ops, target, strike_id, note, velocity),
        GraphCommandPayload::ReleaseGrandBoulePreview { target, strike_id } => {
            preview::release_grand_boule_preview(registry, ops, target, strike_id)
        }
        GraphCommandPayload::ScheduleMidi {
            track_id,
            device_id,
            probability_seed,
            notes,
        } => {
            let ctx = MappingContext {
                registry,
                sample_rate,
                hosted,
                attached_crumbs,
                levain_banks,
                ops,
                budgets,
                touched,
            };
            midi::schedule_midi(ctx, track_id, device_id, probability_seed, notes)
        }
        GraphCommandPayload::SendMidiNote {
            track_id,
            device_id,
            note,
            velocity,
            channel,
            voice_id,
            is_note_on,
        } => {
            let ctx = MappingContext {
                registry,
                sample_rate,
                hosted,
                attached_crumbs,
                levain_banks,
                ops,
                budgets,
                touched,
            };
            let live_note = midi_scheduling::LiveMidiNote {
                note: *note,
                velocity: *velocity,
                channel: *channel,
                is_note_on: *is_note_on,
                voice_id: *voice_id,
            };
            midi_scheduling::send_midi_note(ctx, track_id, device_id, live_note)
        }
        GraphCommandPayload::SendMidiChannel {
            track_id,
            device_id,
            channel,
            message,
        } => {
            midi_scheduling::send_midi_channel(registry, ops, track_id, device_id, channel, message)
        }
        GraphCommandPayload::ChaseMidiChannel {
            track_id,
            device_id,
            channel,
            message,
        } => midi_scheduling::chase_midi_channel(
            registry, ops, track_id, device_id, channel, message,
        ),
        GraphCommandPayload::ReleaseLiveHolds(payload) => {
            midi_scheduling::release_live_holds(ops, payload)
        }
        GraphCommandPayload::SendMidiControl {
            track_id,
            device_id,
            controller,
            value,
            channel,
        } => midi_scheduling::send_midi_control(
            registry, ops, track_id, device_id, controller, value, channel,
        ),
        GraphCommandPayload::ClearMidi {
            track_id,
            device_id,
            from_time,
            to_time,
        } => midi_scheduling::clear_midi(
            registry,
            sample_rate,
            ops,
            track_id,
            device_id,
            from_time,
            to_time,
        ),
        GraphCommandPayload::ScheduleClip { playback } => clips::map_schedule_clip(
            playback,
            registry,
            samples,
            timeline_lease,
            sample_rate,
            ops,
        ),
        GraphCommandPayload::ClearClips { track_id } => {
            clips::map_clear_clips(track_id, registry, ops)
        }
        GraphCommandPayload::SetTransport {
            playing,
            position_seconds,
            locate,
        } => transport::set_transport(sample_rate, ops, budgets, playing, position_seconds, locate),
        GraphCommandPayload::SetMonitorShadow { shadowed } => {
            transport::set_monitor_shadow(ops, shadowed)
        }
        GraphCommandPayload::SetMasterGain { gain } => {
            transport::set_master_gain(sample_rate, ops, gain)
        }
        GraphCommandPayload::SetPanLaw {
            pan_law_db,
            smoothed,
        } => transport::set_pan_law(ops, pan_law_db, smoothed),
        GraphCommandPayload::SetTransportMaps { maps, .. } => {
            *transport_applied = Some(transport::set_transport_maps(sample_rate, ops, maps)?);
            Ok(())
        }
    }
}
