//! The hosted Grand Boule instrument body.
//!
//! Its preview vocabulary and runtime constants live beside it in `constants`,
//! which this module imports so the body and its tests keep one shared view.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_DAMPER_ENGAGED_POSITION;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_MAX_VOICES;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_PREVIEW_EVENT_CAPACITY;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::midi_rules::member_channel;
use crate::scheduler::midi_rules::CC_ALL_NOTES_OFF;
use crate::scheduler::midi_rules::CC_ALL_SOUND_OFF;
use crate::scheduler::midi_rules::CC_RESET_ALL_CONTROLLERS;
use crate::scheduler::midi_rules::CC_SOSTENUTO_PEDAL;
use crate::scheduler::midi_rules::CC_SUSTAIN_PEDAL;
use crate::scheduler::midi_rules::CC_UNA_CORDA_PEDAL;
use crate::scheduler::midi_rules::MIDI_CONTROLLER_FULL_SCALE;
use crate::scheduler::midi_rules::MIDI_SWITCH_THRESHOLD;
use crate::scheduler::midi_rules::MIDI_VELOCITY_FULL_SCALE;
use crate::timeline::BuiltinParamName;
use daw_dsp::grand_boule::GrandBouleInstance;
use daw_dsp::primitives::ProcessLifecycle;
use std::num::NonZeroU32;

pub(in crate::scheduler) mod constants;

/// The Grand Boule piano, hosted as a built-in instrument body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's voice
/// pool and its two channel buffers would set the size of every command the
/// engine sends.
///
/// This hosts the model and the three pedals. The instrument renders from its
/// modal engine unaided. The pedals arrive as
/// controller messages over [`GraphCommand::SendMidiControl`] and are applied
/// by [`Self::control_change`], so a hosted piano sustains what a pedal was
/// meant to hold.
pub struct GrandBouleBody {
    instance: GrandBouleInstance,
    /// Held strikes each reserve one release slot in the DSP queue. An
    /// attack spends two slots (its own event and its eventual release), a
    /// release converts a reservation to an event, and a render empties the
    /// queued events while keeping the held reservations.
    held_preview_strikes: [NonZeroU32; GRAND_BOULE_PREVIEW_EVENT_CAPACITY],
    held_preview_count: usize,
    pending_preview_count: usize,
    /// The damper position this body last took, as the instrument holds it.
    ///
    /// Kept here because the instrument exposes no reading of it, and
    /// [`Self::silence_pedal_held_voices`] has to know whether a pedal is
    /// holding the strings before it decides how a stop silences them. Written
    /// by every route that moves the pedal, so the two cannot drift.
    damper_position: f32,
    /// Whether this body's sostenuto pedal is engaged, kept for the reason
    /// above: a capture standing holds a released key exactly as the damper
    /// does.
    sostenuto_engaged: bool,
    sample_rate: f32,
    settle_frames_remaining: usize,
    #[cfg(test)]
    pub(in crate::scheduler) rested_runs: u64,
}

impl GrandBouleBody {
    /// Build the instrument on the control thread — it allocates its voice
    /// pool and its channel buffers, neither of which the audio thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            instance: GrandBouleInstance::new(sample_rate, GRAND_BOULE_MAX_VOICES),
            held_preview_strikes: [NonZeroU32::MIN; GRAND_BOULE_PREVIEW_EVENT_CAPACITY],
            held_preview_count: 0,
            pending_preview_count: 0,
            damper_position: 0.0,
            sostenuto_engaged: false,
            sample_rate,
            settle_frames_remaining: 0,
            #[cfg(test)]
            rested_runs: 0,
        }
    }

    #[inline]
    fn settle_frames_for_rate(sample_rate: f32) -> usize {
        (sample_rate.max(1.0) * 0.5).ceil() as usize
    }

    pub(in crate::scheduler::devices) fn enqueue_preview(
        &mut self,
        event: GrandBoulePreviewEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        match event {
            GrandBoulePreviewEvent::Attack {
                strike_id,
                note,
                velocity,
            } => {
                if self.held_preview_strikes[..self.held_preview_count].contains(&strike_id) {
                    return;
                }
                if self.held_preview_count + self.pending_preview_count + 2
                    > GRAND_BOULE_PREVIEW_EVENT_CAPACITY
                    || !self
                        .instance
                        .push_preview_note_on(strike_id.get(), note, velocity, 0)
                {
                    diagnostics.record_scheduler_event_buffer_overflow(1);
                    return;
                }
                self.held_preview_strikes[self.held_preview_count] = strike_id;
                self.held_preview_count += 1;
                self.pending_preview_count += 1;
            }
            GrandBoulePreviewEvent::Release { strike_id } => {
                let Some(index) = self.held_preview_strikes[..self.held_preview_count]
                    .iter()
                    .position(|held| *held == strike_id)
                else {
                    return;
                };
                self.enqueue_preview_release(index, diagnostics);
            }
        }
    }

    pub(in crate::scheduler::devices) fn enqueue_preview_release(
        &mut self,
        index: usize,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        let strike_id = self.held_preview_strikes[index];
        if !self.instance.push_preview_note_off(strike_id.get(), 0) {
            diagnostics.record_scheduler_event_buffer_overflow(1);
            return false;
        }
        self.held_preview_count -= 1;
        self.held_preview_strikes[index] = self.held_preview_strikes[self.held_preview_count];
        self.pending_preview_count += 1;
        true
    }

    pub(in crate::scheduler::devices) fn release_held_previews(
        &mut self,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        for index in (0..self.held_preview_count).rev() {
            if !self.enqueue_preview_release(index, diagnostics) {
                break;
            }
        }
    }

    /// Render this instrument's material for the block and sum it into the
    /// pair, delivering each queued note on the sample it was stamped for.
    ///
    /// Summed rather than written because an instrument is a generator: what
    /// it produces joins whatever already stands at its place in the chain.
    ///
    /// The block is split into runs of at most [`GRAND_BOULE_RUN_FRAMES`],
    /// each one a whole `process` call with its own events rebased onto the
    /// run's first frame. The run is kept although the instrument now takes a
    /// sample offset because it is the web runtime's block-rate control
    /// quantum — the CC smoother's advance and the damper rebuild it feeds —
    /// and matching it keeps a hosted render and a worklet render
    /// bit-identical for a span on the absolute grid.
    ///
    /// The residual is the one [`GRAND_BOULE_RUN_FRAMES`] states: this block is
    /// one span, and the runs are counted from that span's own frame 0, so a
    /// span starting off the absolute grid advances that block-rate control on
    /// a phase of its own. Note timing is unaffected — a stamped note sounds on
    /// its own frame on every span.
    ///
    /// Nothing here allocates: the runs write into buffers the instrument
    /// already owns, and the events are pushed into its fixed block list.
    #[cfg(test)]
    pub(in crate::scheduler::devices) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        events: &[MidiNoteEvent],
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        self.process_with_resting(left, right, frames, events, diagnostics, true);
    }

    pub(in crate::scheduler::devices) fn process_with_resting(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        events: &[MidiNoteEvent],
        diagnostics: &mut ActiveMidiRtDiagnostics,
        resting_enabled: bool,
    ) {
        let mut next_event = 0;
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(GRAND_BOULE_RUN_FRAMES);
            while let Some(event) = events.get(next_event) {
                // The last run takes everything still queued: an event stamped
                // past the block it was handed with would otherwise fall
                // through every run and never sound at all.
                let at = (event.frame_offset as usize).min(frames - 1);
                if at >= run_end {
                    break;
                }
                // Non-decreasing by the block's own contract; saturating so a
                // producer that broke it lands its event on the first frame of
                // the run that reaches it — late by up to one run — rather
                // than panicking on the callback.
                self.push_event(event, at.saturating_sub(rendered) as u32, diagnostics);
                next_event += 1;
            }
            if resting_enabled
                && self.pending_preview_count == 0
                && self.settle_frames_remaining == 0
                && self.instance.lifecycle_state() == ProcessLifecycle::SLEEP_CODE
            {
                #[cfg(test)]
                {
                    self.rested_runs += 1;
                }
            } else {
                let run_frames = run_end - rendered;
                self.settle_frames_remaining =
                    self.settle_frames_remaining.saturating_sub(run_frames);
                self.render_run(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            }
            rendered = run_end;
        }
    }

    /// Queue one note on the instrument at `offset` samples into the run about
    /// to render.
    ///
    /// A note-off narrows to the member channel its note-on sounded on, so
    /// releasing one key cannot silence a different note holding the same
    /// pitch on another channel. A channel MIDI has no address for narrows to
    /// nothing, and the note-off then releases every voice at that pitch, for
    /// the reason given on [`FermenterBody::push_event`]: a key nothing can
    /// ever lift is the one outcome worse than releasing more than was asked.
    pub(in crate::scheduler::devices) fn push_event(
        &mut self,
        event: &MidiNoteEvent,
        offset: u32,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        match event.message {
            MidiChannelMessage::Note => {
                let channel = member_channel(event.channel);
                let queued = match (event.is_note_on, channel) {
                    // An unaddressable channel still sounds: the key went down, and
                    // the base member channel is where a note with no channel of its
                    // own belongs.
                    (true, channel) => self.instance.push_note_on(
                        event.note,
                        f32::from(event.velocity) / MIDI_VELOCITY_FULL_SCALE,
                        channel.unwrap_or(0),
                        offset,
                    ),
                    (false, Some(channel)) => self
                        .instance
                        .push_note_off_on_channel(event.note, channel, offset),
                    (false, None) => self.instance.push_note_off(event.note, offset),
                };
                // Preview admission reserves the whole ordinary MIDI buffer in the
                // instrument's run queue. Count a refusal if those capacities drift.
                if !queued {
                    diagnostics.record_scheduler_event_buffer_overflow(1);
                }
            }
            MidiChannelMessage::ControlChange { controller, value } => {
                self.settle_frames_remaining = Self::settle_frames_for_rate(self.sample_rate);
                match controller {
                    CC_SUSTAIN_PEDAL => {
                        let position = f32::from(value) / MIDI_CONTROLLER_FULL_SCALE;
                        if self.instance.push_sustain(position, offset) {
                            self.damper_position = position;
                        } else {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                    }
                    CC_SOSTENUTO_PEDAL => {
                        let engaged = value >= MIDI_SWITCH_THRESHOLD;
                        if self.instance.push_sostenuto(engaged, offset) {
                            self.sostenuto_engaged = engaged;
                        } else {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                    }
                    CC_UNA_CORDA_PEDAL => {
                        if !self
                            .instance
                            .push_una_corda(value >= MIDI_SWITCH_THRESHOLD, offset)
                        {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                    }
                    CC_RESET_ALL_CONTROLLERS => {
                        if self.instance.push_sustain(0.0, offset) {
                            self.damper_position = 0.0;
                        } else {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                        if self.instance.push_sostenuto(false, offset) {
                            self.sostenuto_engaged = false;
                        } else {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                        if !self.instance.push_una_corda(false, offset) {
                            diagnostics.record_scheduler_event_buffer_overflow(1);
                        }
                    }
                    _ => {}
                }
            }
            MidiChannelMessage::PitchBend { .. } | MidiChannelMessage::ChannelPressure { .. } => {}
        }
    }

    /// Apply one controller message to the instrument's pedals.
    ///
    /// CC64 is continuous, not a switch: the position travels as the `0..1`
    /// fraction of full scale, so half pedalling reaches the damper curve the
    /// way a pianist plays it. A latch at 64 would flatten every intermediate
    /// position a continuous controller sends into fully down. CC66 and CC67
    /// are switches, which is what those two pedals physically are, and they
    /// engage from the 64 the MIDI specification sets for a switch controller.
    /// Any other controller is ignored: this body advertises exactly the three
    /// pedals it has.
    ///
    /// The channel is not consulted. The body is one piano, and a pedal belongs
    /// to the instrument rather than to a voice, so a damper pressed on any
    /// channel holds every string the instrument is sounding — which is what
    /// the mechanism physically does.
    ///
    /// The three channel-mode messages a panic is made of are answered too. A
    /// note-off cannot discharge them here: with the damper down or a sostenuto
    /// capture standing, the instrument's `note_off` routes to `release_key`
    /// and the voice goes on ringing, so a panic built out of note-offs alone
    /// leaves a pedalled piano sounding. All Sound Off and All Notes Off
    /// therefore kill every voice outright — the instrument offers nothing
    /// gentler that a held pedal cannot veto, and silence is what a panic is
    /// asking for. Reset All Controllers lifts the pedals, which is the state
    /// that made the kill necessary.
    pub(in crate::scheduler::devices) fn control_change(&mut self, event: MidiControlEvent) {
        self.settle_frames_remaining = Self::settle_frames_for_rate(self.sample_rate);
        match event.controller {
            CC_SUSTAIN_PEDAL => {
                self.set_sustain(f32::from(event.value) / MIDI_CONTROLLER_FULL_SCALE)
            }
            CC_SOSTENUTO_PEDAL => self.set_sostenuto(event.value >= MIDI_SWITCH_THRESHOLD),
            CC_UNA_CORDA_PEDAL => self
                .instance
                .set_una_corda(event.value >= MIDI_SWITCH_THRESHOLD),
            CC_ALL_SOUND_OFF | CC_ALL_NOTES_OFF => self.all_notes_off(),
            CC_RESET_ALL_CONTROLLERS => self.reset_controllers(),
            _ => {}
        }
    }

    pub(in crate::scheduler::devices) fn all_notes_off(&mut self) {
        self.instance.all_notes_off();
        self.held_preview_count = 0;
        self.pending_preview_count = 0;
    }

    /// Lift all three pedals.
    ///
    /// Reset All Controllers alone (CC121). A pedal is a held state with no
    /// message coming to end it, and CC121 is the one message that says every
    /// held controller is now released — which is why the panic sequence sends
    /// it behind All Sound Off, and why nothing else in this engine lifts a
    /// pedal the player is standing on
    /// ([`AudioScheduler::release_sounding_notes`]).
    pub(in crate::scheduler::devices) fn reset_controllers(&mut self) {
        self.set_sustain(0.0);
        self.set_sostenuto(false);
        self.instance.set_una_corda(false);
    }

    /// Move the damper, remembering where it now stands.
    pub(in crate::scheduler::devices) fn set_sustain(&mut self, position: f32) {
        self.damper_position = position;
        self.instance.set_sustain(position);
    }

    /// Move the sostenuto pedal, remembering whether it now holds.
    pub(in crate::scheduler::devices) fn set_sostenuto(&mut self, engaged: bool) {
        self.sostenuto_engaged = engaged;
        self.instance.set_sostenuto(engaged);
    }

    /// Whether a pedal is holding the strings up, so a key going down keeps
    /// sounding after the player lets it go.
    ///
    /// The threshold is the instrument's own reading of the damper
    /// (`GrandBouleEngine::set_sustain`): a half-pedalled damper below it is
    /// not engaged, and the una corda pedal never holds a key at all — it
    /// re-aims the hammers.
    pub(in crate::scheduler::devices) fn holds_released_keys(&self) -> bool {
        self.damper_position > GRAND_BOULE_DAMPER_ENGAGED_POSITION || self.sostenuto_engaged
    }

    /// Silence the instrument at a stop or a locate without touching the
    /// pedals.
    ///
    /// A pedalled piano has no soft release available: with the damper down or
    /// a sostenuto capture standing, the instrument's `note_off` routes to
    /// `release_key` and the strings go on ringing, so the note-offs the stop
    /// queues cannot discharge it. The voices are therefore killed outright,
    /// which is exactly what the Web Audio carrier's own stop does
    /// (`stopAllScheduled`) — parity, not a new artefact.
    ///
    /// The pedals are deliberately left where they are, and lifting them here
    /// would be worse than leaving them: the player's foot has not moved, and
    /// an upward damper crossing fires the instrument's pedal-down thump on the
    /// next press it would otherwise have swallowed.
    ///
    /// Nothing happens on an unpedalled body: its queued note-offs damp the
    /// strings the way the player's own hands would, and that soft release is
    /// the better sound.
    ///
    /// Answers whether the kill ran. A killed instrument is left holding
    /// nothing, so the caller spends the note-offs it owes only when it did
    /// not — see [`AudioScheduler::pay_owed_releases`], which asks this at the
    /// payment rather than at the edge because a pedal can move between the
    /// two.
    pub(in crate::scheduler::devices) fn silence_pedal_held_voices(&mut self) -> bool {
        if !self.holds_released_keys() {
            return false;
        }
        self.all_notes_off();
        true
    }

    /// Render one run into the instrument's own buffers and sum them out.
    pub(in crate::scheduler::devices) fn render_run(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let frames = left.len();
        // The right pointer is derived after the render, never before: the
        // render takes a mutable reborrow of each buffer and writes through
        // it, which under the aliasing model retires any pointer derived from
        // an earlier shared borrow of that buffer. Derived afterwards, both
        // pointers stay valid until the next mutation of the instance.
        let rendered_left = self.instance.process(frames as u32);
        self.pending_preview_count = 0;
        let rendered_right = self.instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instrument's own channel buffers, which `GrandBouleInstance::new`
        // sizes at `daw_dsp::grand_boule::GRAND_BOULE_BLOCK_FRAMES` and no
        // method resizes. `frames` is one run's length, so
        // `frames <= GRAND_BOULE_RUN_FRAMES <= GRAND_BOULE_BLOCK_FRAMES` and
        // each slice lies inside the allocation it names. The two buffers are
        // separate heap allocations, so the pair of slices aliases nothing.
        // Nothing mutates the instrument between the render and this copy.
        let rendered_left = unsafe { std::slice::from_raw_parts(rendered_left, frames) };
        // SAFETY: `rendered_right` names the instrument's separate right
        // buffer, sized and bounded exactly as the left one above, and nothing
        // mutates the instrument before this copy.
        let rendered_right = unsafe { std::slice::from_raw_parts(rendered_right, frames) };
        for (out, sample) in left.iter_mut().zip(rendered_left) {
            *out += *sample;
        }
        for (out, sample) in right.iter_mut().zip(rendered_right) {
            *out += *sample;
        }
    }

    /// Write one of the instrument's own parameters by name.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]) and the instrument resolves it by comparison,
    /// allocating nothing.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        self.settle_frames_remaining = Self::settle_frames_for_rate(self.sample_rate);
        self.instance.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// Applied in the order the record was collected, with no key brought
    /// forward: the instrument has no selection that routes the writes behind
    /// it, so every entry addresses the one instrument whichever order they
    /// arrive in — the ordering law [`FermenterBody::load_patch`] obeys has no
    /// counterpart here to obey.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in patch {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.set_param(name, *value);
        }
    }
}

#[cfg(test)]
mod tests;
