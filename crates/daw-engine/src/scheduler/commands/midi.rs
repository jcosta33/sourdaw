//! MIDI command handlers over the scheduler and its MIDI owners.

use crate::midi::note_store::TimedMidiNote;
use crate::midi::stored_pedals::LiveHolds;
use crate::midi_fx::MidiFx;
use crate::midi_fx::MidiFxParam;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
use crate::scheduler::engine::AudioScheduler;

impl AudioScheduler {
    /// Add a user MIDI FX, already built control-side
    /// ([`MidiFxKind::build`]), to an effect's fixed-capacity chain.
    ///
    /// The command owns the instance from the push to the apply, on the same
    /// contract as [`GraphCommand::AddPlugin`]: the audio thread installs it
    /// into a reserved slot or retires it — an unknown effect id and a full
    /// chain ([`crate::midi_fx::MIDI_FX_CHAIN_CAPACITY`]) both refuse the
    /// whole command — and never constructs or frees one.
    pub(in crate::scheduler) fn handle_add_midi_fx(
        &mut self,
        id: usize,
        fx: Box<dyn MidiFx>,
    ) -> Option<RetiredGraphObjects> {
        // The instance was built on the control thread; this arm
        // only moves it into a reserved slot or hands it back.
        // An unknown id retires it the same way a
        // full chain does — dropping the box here would free it
        // inside the deadline.
        let Some(effect) = self.effect_mut(id) else {
            return Some(RetiredGraphObjects::midi_fx(fx));
        };
        match effect.midi_fx.try_install(fx) {
            Ok(_) => None,
            Err(refused) => {
                self.timeline.record_capacity_refusal();
                Some(RetiredGraphObjects::midi_fx(refused))
            }
        }
    }

    /// Take the instance at one chain slot out of its effect, handing it to
    /// the retirement channel; the slot, not a chain position, is the address
    /// `SetMidiFxParam` and this command share.
    pub(in crate::scheduler) fn handle_remove_midi_fx(
        &mut self,
        id: usize,
        index: usize,
    ) -> Option<RetiredGraphObjects> {
        // `take` hands the boxed instance to the retirement
        // channel without dropping it; an empty slot or an
        // unknown id frees nothing, like every removal arm.
        self.effect_mut(id)
            .and_then(|effect| effect.midi_fx.take(index))
            .map(RetiredGraphObjects::midi_fx)
    }

    /// Set one parameter of one chained MIDI FX, addressed without a name:
    /// the name-to-address resolution happened control-side
    /// ([`MidiFxParam::from_name`]), where an unmapped name is refused rather
    /// than ignored on the audio thread after the fact.
    pub(in crate::scheduler) fn handle_set_midi_fx_param(
        &mut self,
        id: usize,
        index: usize,
        param: MidiFxParam,
        value: f32,
    ) -> Option<RetiredGraphObjects> {
        if let Some(fx) = self
            .effect_mut(id)
            .and_then(|effect| effect.midi_fx.get_mut(index))
        {
            fx.set_param(param, value);
        }
        None
    }

    /// Play one note at the head of the next block this plugin is handed.
    ///
    /// The live path: a note struck on a keyboard has no timeline position to
    /// stamp it against, so it is delivered as soon as the plugin renders and
    /// its `frame_offset` is zero. A note that does have a position is written
    /// with [`GraphCommand::ScheduleMidiNotes`] instead.
    ///
    /// The note joins the device's live sounding set, and a stop or a locate
    /// releases it exactly as it releases a stored note, rather than leaving
    /// the key down for the rest of the session. A loop wrap does not: the
    /// seam strands a scheduled note-off and strands nothing a player's hands
    /// are on, and no DAW cuts live input where a region starts again.
    ///
    /// A device nothing hands a block to keeps the release it owes instead of
    /// spending it on a buffer discarded unread, and pays it at the head of
    /// the first block it is handed once it runs again.
    ///
    /// The channel and note are still not checked against the addresses that
    /// set refuses. An unaddressable one is sounded and simply not tracked,
    /// which is the law `ActiveEffect::enqueue_midi` states: such a note-on
    /// reaches the base member channel, and only a note-off naming that
    /// channel lifts it.
    ///
    /// A channel message sent this way is the player's own controller, bend or
    /// pressure. A pedal it presses is the player's foot: noted apart from the
    /// stored pedals, once the instrument has been handed it, so no stop,
    /// locate or wrap lifts it; the player's lift, Reset All Controllers and
    /// All Notes Off end the claim ([`StoredPedals::queue_live`]). A press a
    /// bypass discarded or a full buffer shed claims nothing. A lift or Reset
    /// All Controllers the device refuses still ends the claim, and each pedal
    /// it covered that the instrument has down from a live press is lifted at
    /// the head of the first block the device is next handed. A refused bend
    /// is owed the same way as the channel's latest refused position, and a
    /// refused Reset All Controllers owes a centred one
    /// ([`StoredPedals::refuse_live`]). A queue a bypass or a removal discards
    /// before the device reads it owes the same.
    ///
    /// A controller or channel pressure the device refuses, a discard takes
    /// or a full buffer sheds is owed as its latest value
    /// ([`LiveControllers`]), except the pedals, the channel mode messages and
    /// the parameter family (6, 38, 96 to 101), which are messages to a state
    /// machine and are never replayed as a latest value. Input that stops
    /// reaching the device lifts nothing on its own: [`GraphCommand::ReleaseLiveHolds`]
    /// lets the player's holds go.
    pub(in crate::scheduler) fn handle_send_midi_note(
        &mut self,
        id: usize,
        event: MidiNoteEvent,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                // A lift or bend a refused message left owed goes
                // ahead of whatever the player sends next.
                effect.send_live_message(event, &mut self.midi_rt_diagnostics);
                self.pending_midi_work.insert(slot);
            }
        }
        None
    }

    pub(in crate::scheduler) fn handle_chase_midi(
        &mut self,
        id: usize,
        event: MidiNoteEvent,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                effect.bank_chase(event, &mut self.midi_rt_diagnostics);
            }
        }
        None
    }

    /// Let go the pedals and the wheel the player holds live on every hosted
    /// instrument, for the MIDI channels whose bit is set in `channels` (bit
    /// `n` is channel `n`) and the holds `holds` names.
    ///
    /// For each channel and pedal selected, the player's hold is their claim
    /// on it: a standing one, or a live press still queued. It is let go as
    /// if the player had sent that pedal's lift (CC value 0) through
    /// [`GraphCommand::SendMidiNote`]: owed releases are paid first, then the lift is
    /// queued, or refused and owed when the device receives no block, and
    /// paid at the first block it is handed again. Where the player holds
    /// nothing, nothing is sent: a stored press the player does not hold is
    /// the store's, and a stop lifts it. Where stored playback holds the pedal
    /// too, only the claim ends and no lift is sent, so the arrangement's own
    /// press stays down until its lift, or the next edge, raises it.
    ///
    /// The wheel is let go the same way, as a centred bend, where the
    /// latest position known (queued, owed, or the player's claim) is off
    /// centre; an owed bend is replaced by the centred one.
    ///
    /// It is processed at its place in the drain, so a live press or bend sent
    /// after it lands after it and supersedes it.
    ///
    /// There is no device address, deliberately. Live input reaches exactly one
    /// target at a time, and the only channel message that sets a live claim
    /// is the native `send-midi-channel` mapping, which has one producer in the
    /// app, that single input target. Releasing every device's live claims
    /// therefore releases exactly that input's holds, and a device address
    /// could be stale after a sink move or a teardown.
    pub(in crate::scheduler) fn handle_release_live_holds(
        &mut self,
        channels: u16,
        holds: LiveHolds,
    ) -> Option<RetiredGraphObjects> {
        for slot in 0..self.effects.len() {
            let effect = &mut self.effects[slot];
            if effect.release_live_holds(channels, holds, &mut self.midi_rt_diagnostics) {
                self.pending_midi_work.insert(slot);
            }
        }
        None
    }

    /// Address a Grand Boule preview to the exact registered effect ID.
    /// Preview events land in graph command order at the head of the body's
    /// next rendered block, before the ordinary MIDI appended at render time.
    pub(in crate::scheduler) fn handle_send_grand_boule_preview(
        &mut self,
        id: usize,
        event: GrandBoulePreviewEvent,
    ) -> Option<RetiredGraphObjects> {
        let slot = self.effect_index.lookup(id)?;
        let effect = &mut self.effects[slot];
        if matches!(event, GrandBoulePreviewEvent::Attack { .. }) && effect.receives_no_block() {
            return None;
        }
        // An admitted strike is owned by this body. Its release
        // waits in the body's queue if bypass or detachment
        // prevents the next render.
        effect
            .instance
            .enqueue_grand_boule_preview(event, &mut self.midi_rt_diagnostics);
        None
    }

    /// Apply one live controller message to this plugin.
    ///
    /// The live path for a pedal on a built-in body. A hosted instrument takes
    /// its live controllers as raw channel messages over
    /// [`GraphCommand::SendMidiNote`] instead.
    ///
    /// Nothing is queued. A controller is a state write on the instance rather
    /// than a sounded event, so it applies at the head of the block that drains
    /// this command — ahead of every note that block renders, which is what
    /// makes a damper pressed before a key sustain the note that key sounds.
    ///
    /// A stop or a locate is answered where its release is paid
    /// ([`AudioScheduler::pay_owed_releases`]), which calls each body's
    /// [`PluginCore::silence_pedal_held_voices`]: that kills the voices of a
    /// Grand Boule whose damper or sostenuto is engaged and otherwise leaves
    /// the release to the note-offs already queued. Read there rather than at
    /// the edge precisely because this command reaches a body receiving no
    /// block, so a pedal can move between the two. Pedals keep the positions
    /// the player's foot holds — only Reset All Controllers (CC121, sent by
    /// the renderer's panic) lifts them.
    pub(in crate::scheduler) fn handle_send_midi_control(
        &mut self,
        id: usize,
        event: MidiControlEvent,
    ) -> Option<RetiredGraphObjects> {
        // Nothing is queued: a controller is a state write on the
        // instance, not a frame-stamped event, so it applies here,
        // at the head of this block. A controller and a note sent
        // in the same callback therefore have no frame order
        // between them — the controller lands at the block head
        // whichever was pushed first. A note-off sent ahead of a
        // pedal press in one callback is consequently held rather
        // than released, which is the tie-break this placement
        // buys and the cost it charges.
        //
        // A body nothing will hand a block to takes the write all
        // the same, on the state-write law the `Builtin` stamp
        // states below: a built-in holds its controllers in its own
        // body and needs no process call to receive them, so the
        // value has to be current the moment the device is
        // un-bypassed or placed on a chain again. The discard law
        // [`ActiveEffect::enqueue_midi`] follows is about queued
        // events, which are read out of a buffer nobody hands a
        // skipped device; a controller is not queued. Dropping it
        // here would resume a body on a pedal the player has since
        // let go of, with no message left anywhere to lift it.
        if let Some(slot) = self.effect_index.lookup(id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                effect.rest_gate.wake();
                effect.instance.control_change(event);
                if effect
                    .instance
                    .builtin_type()
                    .is_some_and(BuiltinEffectType::takes_stored_controllers)
                {
                    let live_event = MidiNoteEvent::channel_message(
                        event.channel,
                        MidiChannelMessage::ControlChange {
                            controller: event.controller,
                            value: event.value,
                        },
                    );
                    if effect.stored_pedals.apply_live_control(&live_event) {
                        let pedals = &effect.stored_pedals;
                        let old_prefix = effect.spared_midi_prefix;
                        let mut read_index = 0usize;
                        let mut removed_in_prefix = 0usize;
                        effect.pending_midi.retain_mut(|queued| {
                            let keep = !pedals.live_control_supersedes(&live_event, queued);
                            if !keep && read_index < old_prefix {
                                removed_in_prefix += 1;
                            }
                            read_index += 1;
                            keep
                        });
                        effect.spared_midi_prefix = old_prefix.saturating_sub(removed_in_prefix);
                        effect.stored_pedals.clear_superseded_queued_state(
                            &live_event,
                            effect.pending_midi.as_slice(),
                        );
                    }
                }
            }
        }
        None
    }

    /// Write a batch of timeline-addressed notes into a plugin's note store.
    ///
    /// The batch is built control-side and lands whole or not at all: a plugin
    /// with no store, or a batch past the store's free capacity, is refused
    /// and counted rather than stored in part. The box leaves over the
    /// retirement channel, because the audio thread may not free one.
    pub(in crate::scheduler) fn handle_schedule_midi_notes(
        &mut self,
        plugin_id: usize,
        notes: Box<[TimedMidiNote]>,
    ) -> Option<RetiredGraphObjects> {
        self.schedule_midi_notes(plugin_id, &notes);
        // The batch was copied into the store; the box itself is a
        // control-side allocation and leaves the way every other
        // one does.
        Some(RetiredGraphObjects::midi_notes(notes))
    }

    /// Drop every stored note in the half-open frame window
    /// `from_frame..to_frame`. `0..u64::MAX` clears the plugin's store.
    pub(in crate::scheduler) fn handle_clear_midi_notes(
        &mut self,
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    ) -> Option<RetiredGraphObjects> {
        self.clear_midi_notes(plugin_id, from_frame, to_frame);
        None
    }
}
