//! Timeline-span rendering, stamping and the transport position the spans read.

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::device_chain::TrackDeviceChain;
use crate::scheduler::devices::parameters::apply_builtin_param;
use crate::scheduler::devices::parameters::take_cleared_grinder_model;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ReleaseScope;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::DeviceParamTarget;
use crate::timeline::LoopPass;
use crate::timeline::MonitorInput;

/// Timeline spans one callback can be split into.
///
/// A callback renders at most [`MAX_CALLBACK_FRAMES`] frames and the engine
/// honours no loop region shorter than
/// [`crate::transport_map::MIN_LOOP_FRAMES`], so a callback holds at most
/// `MAX_CALLBACK_FRAMES / MIN_LOOP_FRAMES` seams and one more span than that.
/// Deriving the bound rather than writing a number keeps it true when either
/// constant moves.
pub(in crate::scheduler) const MAX_TIMELINE_SPANS_PER_BLOCK: usize =
    1 + MAX_CALLBACK_FRAMES.div_ceil(crate::transport_map::MIN_LOOP_FRAMES as usize);

/// One contiguous stretch of a callback that occupies one stretch of the
/// timeline. Two of them differ when a loop seam falls inside the callback.
#[derive(Clone, Copy, Debug, Default)]
pub(in crate::scheduler) struct TimelineSpan {
    /// Absolute timeline frame this span's first sample sits on.
    pub(in crate::scheduler) block_start: u64,
    /// Where the span starts inside the callback's buffers.
    pub(in crate::scheduler) offset: usize,
    pub(in crate::scheduler) frames: usize,
}

impl AudioScheduler {
    /// Land every time-stamped device-parameter change the span
    /// `block_start..block_start + frames` has reached.
    ///
    /// A hosted plugin is handed each change at the sample that renders its
    /// frame, through the same frame of reference
    /// [`ActiveEffect::enqueue_due_midi_notes`] stamps notes in: a chain
    /// device's offsets run from the span's first frame, a master insert's
    /// from the callback's, `span_offset` being where the span begins inside
    /// the callback. A stamp the playhead has already passed lands at the
    /// head of its span: offset 0 for a chain device, the span's own offset in
    /// the callback for a master insert. Several stamps for one parameter in one span are each delivered,
    /// in stamp order, because the queue pops them that way.
    ///
    /// A built-in owns its own parameter smoothing and holds no per-sample
    /// event list, so its changes apply once at the span boundary.
    pub(in crate::scheduler) fn apply_due_device_params(
        &mut self,
        block_start: u64,
        frames: usize,
        span_offset: usize,
    ) {
        if frames == 0 {
            return;
        }

        let last_frame = block_start + (frames - 1) as u64;
        #[cfg(test)]
        let mut visits = 0;
        // An automated write moves a self-reporting body's figure exactly as a
        // written one does. This runs inside `process_block`, past the block's
        // `update_graph`, so the pass it dirties is the next block's: the graph
        // stays aimed at the previous figure for one block and then re-aims,
        // which is the same bound a hosted plugin's republished figure takes.
        let mut moved_latency = false;
        let mut work_index = 0;
        while work_index < self.parameter_work.slots.len() {
            let slot = self.parameter_work.slots[work_index];
            debug_assert!(
                slot < self.effects.len(),
                "parameter work points beyond the effect table"
            );
            #[cfg(test)]
            {
                visits += 1;
            }
            let holds_model = self.effects[slot].instance.holds_grinder_model();
            if holds_model && (self.pending_retirement.is_some() || self.retired_tx.slots() <= 1) {
                work_index += 1;
                continue;
            }
            let mut retired_model = None;
            let effect = &mut self.effects[slot];
            let receives_no_block = effect.receives_no_block();
            let stamp_base = effect.stamp_base(span_offset);
            let mut wrote_builtin = false;
            while let Some(event) = effect.pending_params.pop_due(last_frame) {
                match (&mut effect.instance, event.param) {
                    // A hosted plugin only ever receives a write through a
                    // process call, so a stamp queued on one no block reaches
                    // is never drained: it holds the plugin's
                    // pending-parameter queue non-empty, and a non-empty queue
                    // refuses the plugin's state read (so a project save skips
                    // its chunk) and every parameter poll (so its cache
                    // freezes). Neither condition has to end on its own — a
                    // detached effect stays detached until some chain claims it
                    // again, which may be never — so the write can freeze the
                    // instance for the rest of its life. The stamp is therefore
                    // popped and dropped, on the same contract a bypassed or
                    // detached device's `pending_midi` follows in the chain
                    // arms and in the detached sweep: queued where nothing
                    // consumes it is discarded, never banked.
                    //
                    // A `Builtin` stamp is deliberately not dropped. A built-in
                    // holds its parameters in its own body, written here and
                    // needing no process call to receive them, so the value has
                    // to be current the moment the effect is un-bypassed or
                    // placed on a chain again. A hosted plugin cannot be
                    // written to at all until it is handed a block — that is
                    // the whole of the asymmetry.
                    //
                    // Which is also why a body the callback runs into
                    // discarded scratch ([`ActiveEffect::runs_discarded`])
                    // never reaches this arm: it *is* handed a block, so its
                    // queue drains on that block exactly as a chain member's
                    // does.
                    (PluginCore::Native(_), DeviceParamTarget::Hosted { .. })
                        if receives_no_block => {}
                    (PluginCore::Native(plugin), DeviceParamTarget::Hosted { id }) => {
                        let sample_offset =
                            stamp_base + event.at_frame.saturating_sub(block_start) as u32;
                        if !plugin.apply_parameter_on_audio_thread(id, event.value, sample_offset) {
                            self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                        }
                    }
                    (instance, DeviceParamTarget::Builtin(param)) => {
                        let old = take_cleared_grinder_model(instance, param, event.value as f32);
                        if old.is_some() {
                            retired_model = old;
                        }
                        if apply_builtin_param(instance, param, event.value as f32) {
                            wrote_builtin = true;
                        } else {
                            self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                        }
                    }
                    // A stamp addressed at the other kind of body: the mapper
                    // resolves the address from the device it is written at, so
                    // this is a producer that lost track of what the effect id
                    // holds, not a value the engine may guess at.
                    _ => {
                        self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                    }
                }
            }
            if wrote_builtin {
                moved_latency |= effect.refresh_declared_latency();
            }
            if effect.pending_params.is_empty() {
                self.parameter_work.remove(slot);
            } else {
                work_index += 1;
            }
            if let Some(model) = retired_model {
                let mut retired = RetiredGraphObjects::removed(None, None);
                retired.grinder_model = Some(model);
                if !self.retire(retired) {
                    break;
                }
            }
        }
        self.pdc_dirty |= moved_latency;
        #[cfg(test)]
        {
            self.rt_work.parameter_table_visits += visits;
        }
    }

    /// Render the timeline into the engine's stereo pair.
    ///
    /// An empty graph is skipped entirely, so an engine with no tracks and no
    /// buses renders exactly what it did before the timeline existed.
    ///
    /// Clips sound only while the transport plays. The playhead stands still
    /// otherwise, so a clip under a parked playhead would re-render the same
    /// span every callback. The rest of the graph keeps running on a stopped
    /// transport — device chains, sends, buses and the master sum — exactly as
    /// the master insert chain below does, so what was already sounding drains
    /// its tail instead of being cut off.
    pub(in crate::scheduler) fn render_timeline(
        &mut self,
        block_start: u64,
        frames: usize,
        left: &mut [f32],
        right: &mut [f32],
        monitor: Option<MonitorInput<'_>>,
    ) {
        if frames == 0 || self.timeline.is_empty() {
            return;
        }

        let Self {
            timeline,
            effects,
            effect_index,
            midi_rt_diagnostics,
            transport,
            sample_rate,
            loop_pass,
            ..
        } = self;
        let mut devices = TrackDeviceChain {
            effects,
            effect_index,
            midi_rt_diagnostics,
            transport: *transport,
            sample_rate: *sample_rate,
        };

        timeline.render_on_pass(
            block_start,
            frames,
            transport.is_playing.then_some(*loop_pass),
            monitor,
            &mut devices,
            &mut left[..frames],
            &mut right[..frames],
        );
    }

    /// Re-derive the plugin-visible transport for the frame a span starts on.
    ///
    /// Only a scheduler holding maps does this. Without them the flat scalars
    /// stand exactly where the last transport command left them, which is the
    /// behaviour every caller had before the maps existed — the offline
    /// renderer's determinism above all. With them, tempo, meter and beat
    /// position are functions of the playhead again, so a device whose clock
    /// is the transport (the arpeggiator's step timer, a hosted plugin's
    /// sync) hears the tempo the arrangement actually has at that frame.
    ///
    /// Two binary searches and a multiply. Nothing allocates.
    #[inline]
    pub(in crate::scheduler) fn refresh_transport_at(&mut self, frame: u64) {
        let Some(maps) = self.transport_maps.as_ref() else {
            return;
        };
        let sample_rate = f64::from(self.sample_rate);
        let (time_sig_num, time_sig_denom) = maps.time_signature.at(frame);
        self.transport.tempo = maps.tempo.tempo_at(frame);
        self.transport.time_sig_num = time_sig_num;
        self.transport.time_sig_denom = time_sig_denom;
        self.transport.song_pos_seconds = frame as f64 / sample_rate;
        self.transport.song_pos_beats = maps.tempo.beats_at(frame, sample_rate);
    }

    /// How many of `remaining` frames the playhead can render before it
    /// reaches the loop end.
    ///
    /// A stopped transport never wraps: the playhead stands still, so the
    /// whole callback is one span. Neither does a playhead already at or past
    /// the loop end — playing out of a region rather than being yanked back
    /// into it is what a locate past the loop end means in every DAW that
    /// allows one.
    pub(in crate::scheduler) fn frames_until_loop_end(
        &self,
        block_start: u64,
        remaining: usize,
    ) -> usize {
        if !self.transport.is_playing {
            return remaining;
        }
        let Some(end) = self.loop_region.active_end() else {
            return remaining;
        };
        if block_start >= end {
            return remaining;
        }
        ((end - block_start) as usize).min(remaining)
    }

    /// Move the playhead past a rendered span, closing the loop seam when the
    /// span ended on it.
    ///
    /// The wrap is not a locate. `TimelineGraph::seek` drops every queued
    /// automation write stamped at or after its target, which on a wrap would
    /// be the entire region — so the second pass round a loop would run with
    /// the automation the first pass consumed *and* the automation it had not
    /// reached yet both gone. Leaving the queue alone is strictly better: a
    /// write the first pass never reached is still stamped ahead of the
    /// playhead and lands again on the next pass. What the first pass did
    /// consume cannot be replayed from here — the graph holds a window, not a
    /// curve — so `loop_wraps` is published for the control thread that owns
    /// the curve to re-arm it.
    ///
    /// `next` is recorded with the seam because it is the one frame nothing can
    /// recover afterwards: the span just rendered walked every frame below it,
    /// while the published playhead is already back at the loop start by the
    /// time any snapshot is read.
    pub(in crate::scheduler) fn advance_playhead(
        &mut self,
        block_start: u64,
        span_frames: usize,
        seam_offset: usize,
    ) {
        if !self.transport.is_playing {
            return;
        }
        let next = block_start.saturating_add(span_frames as u64);
        match self.loop_region.active_end() {
            Some(end) if block_start < end && next >= end => {
                self.playhead_frames = self.loop_region.start_frame;
                self.loop_wraps = self.loop_wraps.wrapping_add(1);
                self.last_wrap_frame = next;
                self.loop_pass = LoopPass::AfterWrap;
                self.timeline.advance_window_playback_epoch();
                // The wrap takes the playhead back over the loop, so a
                // stored note whose note-off lies past the seam never gets
                // one. Releasing on the seam is where a musician hears the
                // loop close. A live key is not the arrangement's to close: no
                // DAW takes a player's hands off the keyboard at a loop
                // boundary, so the live set is left alone.
                self.release_sounding_notes(seam_offset, ReleaseScope::Stored);
                // A pedal the store pressed with its lift past the seam would
                // stay down through a pass where the arrangement has it up, so
                // the seam lifts it too, after those note-offs.
                self.owe_stored_pedal_lifts();
                self.pay_owed_pedal_lifts_at(seam_offset);
            }
            _ => self.playhead_frames = next,
        }
    }

    /// Render the timeline stages of one callback, split at the loop seam.
    ///
    /// Returns the spans the callback was split into, so the stages that run
    /// *after* the master insert chain can be applied against the timeline
    /// frames each span actually occupies rather than against the callback's
    /// first frame.
    ///
    /// The final span is never split, whatever the loop region says. That is
    /// what makes this walk total — it always consumes the rest of the
    /// callback — without depending on [`crate::transport_map::MIN_LOOP_FRAMES`]
    /// being enforced anywhere else.
    pub(in crate::scheduler) fn render_timeline_spans(
        &mut self,
        frames: usize,
        left: &mut [f32],
        right: &mut [f32],
        monitor: Option<MonitorInput<'_>>,
    ) -> ([TimelineSpan; MAX_TIMELINE_SPANS_PER_BLOCK], usize) {
        let mut spans = [TimelineSpan::default(); MAX_TIMELINE_SPANS_PER_BLOCK];
        let mut count = 0;
        let mut offset = 0;

        while offset < frames {
            let block_start = self.playhead_frames;
            let remaining = frames - offset;
            let span_frames = if count + 1 == MAX_TIMELINE_SPANS_PER_BLOCK {
                remaining
            } else {
                self.frames_until_loop_end(block_start, remaining)
            };

            self.refresh_transport_at(block_start);
            self.apply_due_device_params(block_start, span_frames, offset);
            self.apply_due_midi_notes(block_start, span_frames, offset);
            let end = offset + span_frames;
            self.render_timeline(
                block_start,
                span_frames,
                &mut left[offset..end],
                &mut right[offset..end],
                monitor.as_ref().map(|input| MonitorInput {
                    left: &input.left[offset..end],
                    right: &input.right[offset..end],
                }),
            );

            spans[count] = TimelineSpan {
                block_start,
                offset,
                frames: span_frames,
            };
            count += 1;
            offset += span_frames;
            // Where the next span begins inside this callback, which is where
            // a loop wrap's releases are stamped for a master insert. A wrap
            // on the callback's last span puts that one frame past the buffer,
            // so it lands on the buffer's final sample instead — the nearest
            // frame that exists, and the only one a plugin may be handed.
            let seam_offset = offset.min(frames - 1);
            let wraps = self.loop_wraps;
            self.advance_playhead(block_start, span_frames, seam_offset);
            if offset == frames && self.loop_wraps != wraps {
                let next_span =
                    self.frames_until_loop_end(self.playhead_frames, MAX_CALLBACK_FRAMES);
                self.timeline
                    .prime_windowed_clips(self.playhead_frames, next_span, self.loop_pass);
            }
        }

        (spans, count)
    }
}
