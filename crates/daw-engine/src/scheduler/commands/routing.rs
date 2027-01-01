//! Track, bus, send and VCA routing handlers over the timeline graph.

use crate::pdc::CompensationDelay;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::ChainEntry;
use crate::timeline::ClapAuxReturnRoutes;
use crate::timeline::DetectorRoute;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineTrack;
use crate::timeline::TimelineVca;

impl AudioScheduler {
    /// Add a track built on the control thread. A colliding id or a full graph
    /// hands the track back to the retirement channel untouched.
    pub(in crate::scheduler) fn handle_add_track(
        &mut self,
        track: Box<TimelineTrack>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.add_track(track).map(|rejected| {
            RetiredGraphObjects::timeline(RetiredTimelineObject::Track { _track: rejected })
        })
    }

    /// Remove a track and retire it with every clip it owns. Its device-chain
    /// effects survive as detached — they process nothing until they are
    /// placed again or removed, rather than falling back onto the master mix.
    pub(in crate::scheduler) fn handle_remove_track(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        let placed_on = EffectPlacement::Track(id);
        self.timeline.remove_track(id).map(|track| {
            // The track's devices outlive it, so anything that was
            // on its chain has to stop processing rather than fall
            // back onto the master mix. Only a placement that
            // names this track is cleared: an effect's placement
            // is single-valued, so detaching one that some other
            // chain is running would silence a live device.
            for entry in track.device_chain() {
                if let Some(slot) = self.effect_index.lookup(entry.effect_id) {
                    if self.effects[slot].placement == placed_on {
                        self.place_effect(entry.effect_id, EffectPlacement::Detached);
                    }
                }
            }
            RetiredGraphObjects::timeline(RetiredTimelineObject::Track { _track: track })
        })
    }

    pub(in crate::scheduler) fn handle_set_clap_aux_returns(
        &mut self,
        routes: ClapAuxReturnRoutes,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_clap_aux_returns(routes);
        None
    }

    pub(in crate::scheduler) fn handle_set_detector_route(
        &mut self,
        route: Option<DetectorRoute>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_detector_route(route);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_output(
        &mut self,
        id: usize,
        target: RouteTarget,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_output(id, target);
        None
    }

    /// Include the native capture feed at this track's input.
    pub(in crate::scheduler) fn handle_set_track_input_monitoring(
        &mut self,
        id: usize,
        enabled: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_input_monitoring(id, enabled);
        None
    }

    pub(in crate::scheduler) fn handle_release_track_input_carrier(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.release_track_input_carrier(id);
        None
    }

    /// Close or open the post-fader mute gate.
    pub(in crate::scheduler) fn handle_set_track_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_mute(id, muted);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_pan_law_bypass(
        &mut self,
        id: usize,
        bypassed: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_pan_law_bypass(id, bypassed);
        None
    }

    /// Close or open the pre-fader solo gate — the gate that silences the
    /// tracks the engineer is *not* soloing. Separate from the mute because it
    /// acts at a different point of the strip and for a different reason; see
    /// [`crate::timeline::TimelineTrack`].
    pub(in crate::scheduler) fn handle_set_track_solo_gate(
        &mut self,
        id: usize,
        gated: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_solo_gate(id, gated);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_direct_output_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_direct_output_muted(id, muted);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_solo(
        &mut self,
        id: usize,
        soloed: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_solo(id, soloed);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_solo_safe(
        &mut self,
        id: usize,
        solo_safe: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_solo_safe(id, solo_safe);
        None
    }

    pub(in crate::scheduler) fn handle_set_track_vca(
        &mut self,
        track_id: usize,
        vca_id: Option<usize>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_track_vca(track_id, vca_id);
        None
    }

    /// Splice an effect into a track's device chain at `index`, clamped to the
    /// chain's length. The effect itself is added by `AddEffect`/`AddPlugin`;
    /// this is the ordering and the splice point.
    ///
    /// `hold` is the line that holds a generator back to the depth of the
    /// strip's input — `Some` exactly for a `Generator` entry, built on the
    /// control thread by [`ChainEntry::input_hold`] because the audio thread
    /// may neither build one nor free one. The entry and its line
    /// travel together, so no caller can splice an instrument onto a group
    /// without the line that aligns it. A line this splice displaces, and one
    /// a refused splice never installs, leave over the retirement channel.
    pub(in crate::scheduler) fn handle_insert_track_device(
        &mut self,
        track_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    ) -> Option<RetiredGraphObjects> {
        // Only claim the effect when the chain actually took it: a
        // refused splice must leave the effect where it was rather
        // than silence it — and must hand its line back rather than
        // free it here.
        let spliced = if !self.effect_id_exists(entry.effect_id) {
            self.timeline.record_unknown_target();
            false
        } else if self.timeline.insert_track_device(track_id, entry, index) {
            self.place_effect(entry.effect_id, EffectPlacement::Track(track_id));
            true
        } else {
            false
        };
        self.spare_input_hold(entry.effect_id, spliced, hold)
            .map(|delay| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: delay })
            })
    }

    /// Take an effect out of a track's chain. The effect stays registered and
    /// returns to its home placement — the master insert chain for an effect
    /// body, and detached for an instrument body and for a hosted plugin: an
    /// instrument runs nowhere until a chain takes it again, because the
    /// master chain runs effects only, and a hosted plugin's lifetime belongs
    /// to the load that registered it and must not land on the whole mix
    /// because the user took it off one track.
    pub(in crate::scheduler) fn handle_remove_track_device(
        &mut self,
        track_id: usize,
        effect_id: usize,
    ) -> Option<RetiredGraphObjects> {
        if self.timeline.remove_track_device(track_id, effect_id) {
            self.timeline.clear_clap_aux_return_for_effect(effect_id);
            // Return it to its home only when its placement is
            // the one this track owns, for the reason given on
            // `RemoveTrack`.
            self.release_effect(effect_id, EffectPlacement::Track(track_id));
        }
        None
    }

    /// Take an effect out of a track's chain and retire it in the same drain
    /// step.
    ///
    /// The graph transport's remove: a `RemoveTrackDevice` followed by a
    /// separate retirement would return the effect to the master chain for
    /// any block a callback rendered between the two commands, running a
    /// deleted strip device over the whole mix. This variant removes and
    /// retires atomically, so a graph-owned effect is never observable on the
    /// master chain. The retirement crosses the retirement channel exactly as
    /// `RemovePlugin`'s does — the final drop stays off the callback thread.
    pub(in crate::scheduler) fn handle_remove_track_device_retired(
        &mut self,
        track_id: usize,
        effect_id: usize,
    ) -> Option<RetiredGraphObjects> {
        // Retire only what this chain actually held: retiring on a
        // refused removal could final-drop an effect another chain
        // is running.
        if self.timeline.remove_track_device(track_id, effect_id) {
            self.timeline.clear_clap_aux_return_for_effect(effect_id);
            self.remove_effect(effect_id)
                .map(RetiredGraphObjects::effect)
        } else {
            None
        }
    }

    /// Splice an effect into a *bus's* device chain, on the same contract as
    /// [`GraphCommand::InsertTrackDevice`], `hold` included: a bus hosts an
    /// instrument on the same terms a track does. A send bus that cannot host
    /// a reverb is not a send bus.
    pub(in crate::scheduler) fn handle_insert_bus_device(
        &mut self,
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    ) -> Option<RetiredGraphObjects> {
        let spliced = if !self.effect_id_exists(entry.effect_id) {
            self.timeline.record_unknown_target();
            false
        } else if self.timeline.insert_bus_device(bus_id, entry, index) {
            self.place_effect(entry.effect_id, EffectPlacement::Bus(bus_id));
            true
        } else {
            false
        };
        self.spare_input_hold(entry.effect_id, spliced, hold)
            .map(|delay| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: delay })
            })
    }

    /// Take an effect out of a bus's chain, on the same contract as
    /// [`GraphCommand::RemoveTrackDevice`]: the effect stays registered and
    /// returns to its home placement.
    pub(in crate::scheduler) fn handle_remove_bus_device(
        &mut self,
        bus_id: usize,
        effect_id: usize,
    ) -> Option<RetiredGraphObjects> {
        if self.timeline.remove_bus_device(bus_id, effect_id) {
            self.release_effect(effect_id, EffectPlacement::Bus(bus_id));
        }
        None
    }

    /// Take an effect out of a bus's chain and retire it in the same drain
    /// step, on the same contract as
    /// [`GraphCommand::RemoveTrackDeviceRetired`].
    pub(in crate::scheduler) fn handle_remove_bus_device_retired(
        &mut self,
        bus_id: usize,
        effect_id: usize,
    ) -> Option<RetiredGraphObjects> {
        if self.timeline.remove_bus_device(bus_id, effect_id) {
            self.remove_effect(effect_id)
                .map(RetiredGraphObjects::effect)
        } else {
            None
        }
    }

    /// Add a send from a track to a bus at the given tap. A pre-fader send
    /// taps ahead of the fader and the mute; a post-fader send taps after the
    /// panner.
    ///
    /// `delay` is the send's own plugin delay compensation, built on the
    /// control thread on the same contract as every other owning payload here.
    /// A refused send hands it straight back to the retirement channel.
    pub(in crate::scheduler) fn handle_add_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .add_send(track_id, bus_id, tap, level, delay)
            .map(|refused| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: refused })
            })
    }

    pub(in crate::scheduler) fn handle_remove_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.remove_send(track_id, bus_id).map(|removed| {
            RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: removed })
        })
    }

    /// Add a send from the bus `source_bus_id` into the bus `bus_id`, on the
    /// contract [`GraphCommand::AddSend`] gives a track's: the same taps, the
    /// same owned compensation delay, and the same cycle refusal.
    pub(in crate::scheduler) fn handle_add_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .add_bus_send(source_bus_id, bus_id, tap, level, delay)
            .map(|refused| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: refused })
            })
    }

    pub(in crate::scheduler) fn handle_remove_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .remove_bus_send(source_bus_id, bus_id)
            .map(|removed| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: removed })
            })
    }

    pub(in crate::scheduler) fn handle_set_send_solo_gate(
        &mut self,
        track_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .set_send_solo_gate(track_id, bus_id, gated, settled);
        None
    }

    pub(in crate::scheduler) fn handle_set_bus_send_solo_gate(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .set_bus_send_solo_gate(source_bus_id, bus_id, gated, settled);
        None
    }

    pub(in crate::scheduler) fn handle_add_bus(
        &mut self,
        bus: Box<TimelineBus>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.add_bus(bus).map(|rejected| {
            RetiredGraphObjects::timeline(RetiredTimelineObject::Bus { _bus: rejected })
        })
    }

    pub(in crate::scheduler) fn handle_remove_bus(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        let placed_on = EffectPlacement::Bus(id);
        self.timeline.remove_bus(id).map(|bus| {
            // A bus's inserts outlive it exactly as a track's do:
            // they stop processing rather than falling back onto
            // the master mix.
            for entry in bus.device_chain() {
                if let Some(slot) = self.effect_index.lookup(entry.effect_id) {
                    if self.effects[slot].placement == placed_on {
                        self.place_effect(entry.effect_id, EffectPlacement::Detached);
                    }
                }
            }
            RetiredGraphObjects::timeline(RetiredTimelineObject::Bus { _bus: bus })
        })
    }

    pub(in crate::scheduler) fn handle_set_bus_output(
        &mut self,
        id: usize,
        target: RouteTarget,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_output(id, target);
        None
    }

    /// Close or open the post-fader mute gate on a bus.
    pub(in crate::scheduler) fn handle_set_bus_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_mute(id, muted);
        None
    }

    /// Close or open a bus's pre-fader solo gate — the same law as
    /// [`GraphCommand::SetTrackSoloGate`]. See
    /// [`crate::timeline::TimelineBus`].
    pub(in crate::scheduler) fn handle_set_bus_solo_gate(
        &mut self,
        id: usize,
        gated: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_solo_gate(id, gated);
        None
    }

    pub(in crate::scheduler) fn handle_set_bus_direct_output_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_direct_output_muted(id, muted);
        None
    }

    pub(in crate::scheduler) fn handle_set_bus_solo(
        &mut self,
        id: usize,
        soloed: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_solo(id, soloed);
        None
    }

    pub(in crate::scheduler) fn handle_set_bus_solo_safe(
        &mut self,
        id: usize,
        solo_safe: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_solo_safe(id, solo_safe);
        None
    }

    pub(in crate::scheduler) fn handle_set_bus_vca(
        &mut self,
        bus_id: usize,
        vca_id: Option<usize>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_bus_vca(bus_id, vca_id);
        None
    }

    pub(in crate::scheduler) fn handle_add_vca(
        &mut self,
        vca: TimelineVca,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.add_vca(vca);
        None
    }

    pub(in crate::scheduler) fn handle_remove_vca(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.remove_vca(id);
        None
    }

    /// Set immediate VCA gain and clear any active or pending `VcaGain` automation.
    pub(in crate::scheduler) fn handle_set_vca_gain(
        &mut self,
        id: usize,
        gain: f32,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_vca_gain(id, gain);
        None
    }

    pub(in crate::scheduler) fn handle_set_vca_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_vca_mute(id, muted);
        None
    }

    pub(in crate::scheduler) fn handle_set_vca_solo(
        &mut self,
        id: usize,
        soloed: bool,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_vca_solo(id, soloed);
        None
    }
}
