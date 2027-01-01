//! The single exhaustive graph command dispatch.

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::engine::AudioScheduler;

impl AudioScheduler {
    /// Apply one drained command to the graph, returning anything the command
    /// gave up for reclamation off the callback thread.
    pub(in crate::scheduler) fn apply_command(
        &mut self,
        cmd: GraphCommand,
    ) -> Option<RetiredGraphObjects> {
        match cmd {
            GraphCommand::AddEffect(id, instance, notes) => {
                self.handle_add_effect(id, instance, notes)
            }
            GraphCommand::AddDetachedEffect(id, instance, notes) => {
                self.handle_add_detached_effect(id, instance, notes)
            }
            GraphCommand::RemovePlugin(id) => self.handle_remove_plugin(id),
            GraphCommand::SetGrinderModel { effect_id, update } => {
                self.handle_set_grinder_model(effect_id, update)
            }
            GraphCommand::SetParam(id, param, value) => self.handle_set_param(id, param, value),
            GraphCommand::ClearModAssignments(id) => self.handle_clear_mod_assignments(id),
            GraphCommand::AddModAssignment {
                effect_id,
                source_id,
                target_param,
                amount,
            } => self.handle_add_mod_assignment(effect_id, source_id, target_param, amount),
            GraphCommand::SetBypass(id, bypassed) => self.handle_set_bypass(id, bypassed),
            GraphCommand::SetEffectLatency {
                effect_id,
                latency_frames,
                dry_delay,
            } => self.handle_set_effect_latency(effect_id, latency_frames, dry_delay),
            GraphCommand::AddPlugin(id, plugin, store) => self.handle_add_plugin(id, plugin, store),
            GraphCommand::AddHostedPlugin(id, plugin, store) => {
                self.handle_add_hosted_plugin(id, plugin, store)
            }
            GraphCommand::AddMidiFx(id, fx) => self.handle_add_midi_fx(id, fx),
            GraphCommand::RemoveMidiFx(id, index) => self.handle_remove_midi_fx(id, index),
            GraphCommand::SetMidiFxParam(id, index, param, value) => {
                self.handle_set_midi_fx_param(id, index, param, value)
            }
            GraphCommand::SendMidiNote(id, event) => self.handle_send_midi_note(id, event),
            GraphCommand::ChaseMidi(id, event) => self.handle_chase_midi(id, event),
            GraphCommand::ReleaseLiveHolds { channels, holds } => {
                self.handle_release_live_holds(channels, holds)
            }
            GraphCommand::SendGrandBoulePreview(id, event) => {
                self.handle_send_grand_boule_preview(id, event)
            }
            GraphCommand::SendMidiControl(id, event) => self.handle_send_midi_control(id, event),
            GraphCommand::ScheduleMidiNotes { plugin_id, notes } => {
                self.handle_schedule_midi_notes(plugin_id, notes)
            }
            GraphCommand::ClearMidiNotes {
                plugin_id,
                from_frame,
                to_frame,
            } => self.handle_clear_midi_notes(plugin_id, from_frame, to_frame),
            GraphCommand::SetTransport(state) => self.handle_set_transport(state),
            GraphCommand::SetTransportPlayback {
                is_playing,
                song_pos_seconds,
            } => self.handle_set_transport_playback(is_playing, song_pos_seconds),
            GraphCommand::SetTransportMaps(maps) => self.handle_set_transport_maps(maps),
            GraphCommand::InstallTransportMaps {
                maps,
                region,
                authored_loop,
                mode,
            } => self.handle_install_transport_maps(maps, region, authored_loop, mode),
            GraphCommand::SetLoopRegion(region) => self.handle_set_loop_region(region),
            GraphCommand::SetMonitorShadow(shadowed) => self.handle_set_monitor_shadow(shadowed),
            GraphCommand::AddTrack(track) => self.handle_add_track(track),
            GraphCommand::RemoveTrack(id) => self.handle_remove_track(id),
            GraphCommand::SetClapAuxReturns(routes) => self.handle_set_clap_aux_returns(routes),
            GraphCommand::SetDetectorRoute(route) => self.handle_set_detector_route(route),
            GraphCommand::SetTrackOutput(id, target) => self.handle_set_track_output(id, target),
            GraphCommand::SetTrackInputMonitoring(id, enabled) => {
                self.handle_set_track_input_monitoring(id, enabled)
            }
            GraphCommand::ReleaseTrackInputCarrier(id) => {
                self.handle_release_track_input_carrier(id)
            }
            GraphCommand::SetTrackMute(id, muted) => self.handle_set_track_mute(id, muted),
            GraphCommand::SetTrackPanLawBypass(id, bypassed) => {
                self.handle_set_track_pan_law_bypass(id, bypassed)
            }
            GraphCommand::SetTrackSoloGate(id, gated) => self.handle_set_track_solo_gate(id, gated),
            GraphCommand::SetTrackDirectOutputMute(id, muted) => {
                self.handle_set_track_direct_output_mute(id, muted)
            }
            GraphCommand::SetTrackSolo(id, soloed) => self.handle_set_track_solo(id, soloed),
            GraphCommand::SetTrackSoloSafe(id, solo_safe) => {
                self.handle_set_track_solo_safe(id, solo_safe)
            }
            GraphCommand::SetTrackVca(track_id, vca_id) => {
                self.handle_set_track_vca(track_id, vca_id)
            }
            GraphCommand::InsertTrackDevice {
                track_id,
                entry,
                index,
                hold,
            } => self.handle_insert_track_device(track_id, entry, index, hold),
            GraphCommand::RemoveTrackDevice {
                track_id,
                effect_id,
            } => self.handle_remove_track_device(track_id, effect_id),
            GraphCommand::RemoveTrackDeviceRetired {
                track_id,
                effect_id,
            } => self.handle_remove_track_device_retired(track_id, effect_id),
            GraphCommand::InsertBusDevice {
                bus_id,
                entry,
                index,
                hold,
            } => self.handle_insert_bus_device(bus_id, entry, index, hold),
            GraphCommand::RemoveBusDevice { bus_id, effect_id } => {
                self.handle_remove_bus_device(bus_id, effect_id)
            }
            GraphCommand::RemoveBusDeviceRetired { bus_id, effect_id } => {
                self.handle_remove_bus_device_retired(bus_id, effect_id)
            }
            GraphCommand::AddSend {
                track_id,
                bus_id,
                tap,
                level,
                delay,
            } => self.handle_add_send(track_id, bus_id, tap, level, delay),
            GraphCommand::SetSendSoloGate {
                track_id,
                bus_id,
                gated,
                settled,
            } => self.handle_set_send_solo_gate(track_id, bus_id, gated, settled),
            GraphCommand::RemoveSend { track_id, bus_id } => {
                self.handle_remove_send(track_id, bus_id)
            }
            GraphCommand::AddBusSend {
                source_bus_id,
                bus_id,
                tap,
                level,
                delay,
            } => self.handle_add_bus_send(source_bus_id, bus_id, tap, level, delay),
            GraphCommand::SetBusSendSoloGate {
                source_bus_id,
                bus_id,
                gated,
                settled,
            } => self.handle_set_bus_send_solo_gate(source_bus_id, bus_id, gated, settled),
            GraphCommand::RemoveBusSend {
                source_bus_id,
                bus_id,
            } => self.handle_remove_bus_send(source_bus_id, bus_id),
            GraphCommand::AddBus(bus) => self.handle_add_bus(bus),
            GraphCommand::RemoveBus(id) => self.handle_remove_bus(id),
            GraphCommand::SetBusOutput(id, target) => self.handle_set_bus_output(id, target),
            GraphCommand::SetBusMute(id, muted) => self.handle_set_bus_mute(id, muted),
            GraphCommand::SetBusSoloGate(id, gated) => self.handle_set_bus_solo_gate(id, gated),
            GraphCommand::SetBusDirectOutputMute(id, muted) => {
                self.handle_set_bus_direct_output_mute(id, muted)
            }
            GraphCommand::SetBusSolo(id, soloed) => self.handle_set_bus_solo(id, soloed),
            GraphCommand::SetBusSoloSafe(id, solo_safe) => {
                self.handle_set_bus_solo_safe(id, solo_safe)
            }
            GraphCommand::SetBusVca(bus_id, vca_id) => self.handle_set_bus_vca(bus_id, vca_id),
            GraphCommand::AddVca(vca) => self.handle_add_vca(vca),
            GraphCommand::RemoveVca(id) => self.handle_remove_vca(id),
            GraphCommand::SetVcaGain(id, gain) => self.handle_set_vca_gain(id, gain),
            GraphCommand::SetVcaMute(id, muted) => self.handle_set_vca_mute(id, muted),
            GraphCommand::SetVcaSolo(id, soloed) => self.handle_set_vca_solo(id, soloed),
            GraphCommand::AddClip(track_id, clip) => self.handle_add_clip(track_id, clip),
            GraphCommand::RemoveClip(track_id, clip_id) => {
                self.handle_remove_clip(track_id, clip_id)
            }
            GraphCommand::SetClipPlacement(track_id, clip_id, placement) => {
                self.handle_set_clip_placement(track_id, clip_id, placement)
            }
            GraphCommand::SetClipPlayback(track_id, clip_id, playback) => {
                self.handle_set_clip_playback(track_id, clip_id, playback)
            }
            GraphCommand::SeekFrames(frame) => self.handle_seek_frames(frame),
            GraphCommand::AutomateParam { target, write } => {
                self.handle_automate_param(target, write)
            }
            GraphCommand::SetMasterGain { value, smoothing } => {
                self.handle_set_master_gain(value, smoothing)
            }
            GraphCommand::SetPanLaw { pan_law, smoothing } => {
                self.handle_set_pan_law(pan_law, smoothing)
            }
            GraphCommand::HoldDeviceParam {
                effect_id,
                param,
                at_frame,
            } => self.handle_hold_device_param(effect_id, param, at_frame),
            GraphCommand::HostedParameterTouch {
                effect_id,
                request,
                receipt,
            } => self.handle_hosted_parameter_touch(effect_id, request, receipt),
            GraphCommand::AutomateDeviceParam {
                effect_id,
                param,
                value,
                at_frame,
            } => self.handle_automate_device_param(effect_id, param, value, at_frame),
            GraphCommand::RegisterCaptureConsumer(id) => self.handle_register_capture_consumer(id),
            GraphCommand::UnregisterCaptureConsumer(id) => {
                self.handle_unregister_capture_consumer(id)
            }
            GraphCommand::BeginBatch { .. } => {
                // A loose fence is consumed by `update_graph` before it
                // reaches here; a fence inside a batch body is a producer
                // bug (the single producer never nests them). Consuming it
                // as a no-op keeps the announced count honest.
                debug_assert!(false, "a batch fence must not nest inside a batch");
                None
            }
            GraphCommand::SwapCommandChannel {
                commands,
                retired_tx,
            } => self.handle_swap_command_channel(commands, retired_tx),
        }
    }
}
