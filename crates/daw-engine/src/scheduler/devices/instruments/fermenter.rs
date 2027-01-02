//! The hosted Fermenter instrument body and its telemetry.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::scheduler::midi_rules::member_channel;
use crate::timeline::BuiltinParamName;
use daw_dsp::fermenter::FermenterInstance;
use daw_dsp::fermenter::FERMENTER_BLOCK_FRAMES;
use daw_dsp::primitives::ProcessLifecycle;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// Note-voices one hosted Fermenter can sound at once.
///
/// The figure the web runtime builds its own instance with, so a strip that
/// moves between the two runtimes steals voices at the same point rather than
/// sounding different under load.
pub(in crate::scheduler::devices) const FERMENTER_MAX_VOICES: u32 = 32;
/// The Fermenter synthesizer, hosted as a built-in instrument body.
///
/// Boxed inside [`PluginCore`] because a `GraphCommand` is moved through a
/// fixed-size ring: inline, this body's voice pool would set the size of every
/// command the engine sends.
///
/// [`FERMENTER_BLOCK_FRAMES`] is [`FermenterInstance`]'s own constant, imported
/// from `daw-dsp` rather than redeclared here so the two crates cannot drift:
/// its channel buffers are exactly this long and `process` clamps its argument
/// to them without saying so, so a longer ask renders this many frames and
/// leaves the rest of the block silent. The host — [`FermenterBody::process`]
/// below — is what splits a callback into runs this size; the number is the
/// instrument's, not a choice made here.
pub struct FermenterBody {
    instance: FermenterInstance,
    telemetry: Arc<FermenterTelemetry>,
    /// The left-channel window being filled for the next publish.
    telemetry_scope: [f32; FERMENTER_TELEMETRY_SCOPE_FRAMES],
    /// How many frames of that window have been written.
    telemetry_filled: usize,
    telemetry_peak_l: f32,
    telemetry_peak_r: f32,
    telemetry_silent: bool,
    #[cfg(test)]
    pub(in crate::scheduler) rested_runs: u64,
}

impl FermenterBody {
    /// Build the instrument on the control thread — it allocates its voice
    /// pool and its channel buffers, neither of which the audio thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            instance: FermenterInstance::new(sample_rate, FERMENTER_MAX_VOICES),
            telemetry: Arc::new(FermenterTelemetry::default()),
            telemetry_scope: [0.0; FERMENTER_TELEMETRY_SCOPE_FRAMES],
            telemetry_filled: 0,
            telemetry_peak_l: 0.0,
            telemetry_peak_r: 0.0,
            telemetry_silent: true,
            #[cfg(test)]
            rested_runs: 0,
        }
    }

    /// A second handle on this body's telemetry channel.
    ///
    /// Taken control-side before the body crosses the ring
    /// ([`PluginCore::fermenter_telemetry`]), because afterwards the body
    /// belongs to the audio thread and nothing on this side can reach it again.
    pub(in crate::scheduler::devices) fn telemetry(&self) -> Arc<FermenterTelemetry> {
        Arc::clone(&self.telemetry)
    }

    /// End the window being accumulated and publish the silence a bypass
    /// leaves at the instrument's output.
    ///
    /// Called on the audio thread from the command drain when a Fermenter
    /// enters bypass. The body is skipped while bypassed, so without this its
    /// last active window would remain on the meter for as long as the bypass
    /// holds. Ending the window first keeps samples from before the bypass out
    /// of the first window completed after it is lifted.
    ///
    /// The same body writes these atomics here and in [`Self::record_telemetry`],
    /// both on the audio thread, so the single-writer invariant is unchanged.
    /// Nothing here allocates: it clears fixed fields and publishes with a
    /// bounded set of integer stores.
    pub(in crate::scheduler::devices) fn silence_telemetry(&mut self) {
        self.telemetry_filled = 0;
        self.telemetry_peak_l = 0.0;
        self.telemetry_peak_r = 0.0;
        let silence = [0.0; FERMENTER_TELEMETRY_SCOPE_FRAMES];
        self.telemetry.publish(0, 0.0, 0.0, &silence);
        self.telemetry_silent = true;
    }

    /// Render this instrument's material for the block and sum it into the
    /// pair, delivering each queued note on the sample it was stamped for.
    ///
    /// Summed rather than written because an instrument is a generator: what
    /// it produces joins whatever already stands at its place in the chain.
    ///
    /// The block is split into runs of at most [`FERMENTER_BLOCK_FRAMES`],
    /// each one a whole `process` call with its own events rebased onto the
    /// run's first frame. A single call for a longer block would render one
    /// run's worth and leave the remainder of the callback silent, and every
    /// event stamped past that run would sound at the wrong time or not at
    /// all.
    ///
    /// A run shorter than a full [`FERMENTER_BLOCK_FRAMES`] is still a whole
    /// block to the instrument, which advances its per-block smoothers —
    /// cutoff, resonance, LFO rate, the effect smoothers — one exponential
    /// step per call, at a coefficient that assumes a full run. So a callback
    /// the run size does not divide, and a loop seam splitting one callback at
    /// a frame that is not a multiple of the run, each cost one extra step: a
    /// smoothed parameter settles slightly faster across a seam, or on a
    /// device buffer that is not a multiple of 128, than it does under the
    /// worklet's fixed quantum. Note timing is unaffected — every scheduled
    /// note lands on the sample it was stamped for either way — and parity
    /// with the worklet is exact for a callback of whole runs with no seam in
    /// it.
    ///
    /// Holding a short run's frames back to fill the next call would buy that
    /// parity at a price a DAW does not pay: those frames would render ahead
    /// of the events belonging to them, which moves a note off the sample it
    /// was written for to save a parameter a few milliseconds of settling.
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
            let run = (frames - rendered).min(FERMENTER_BLOCK_FRAMES);
            let run_end = rendered + run;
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
                && run == FERMENTER_BLOCK_FRAMES
                && self.instance.lifecycle_state() == ProcessLifecycle::SLEEP_CODE
            {
                self.instance.advance_silence();
                if !self.telemetry_silent {
                    self.record_silent_telemetry(run);
                }
                #[cfg(test)]
                {
                    self.rested_runs += 1;
                }
            } else {
                self.telemetry_silent = false;
                self.render_run(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            }
            rendered = run_end;
        }
    }

    fn record_silent_telemetry(&mut self, frames: usize) {
        for _ in 0..frames {
            self.telemetry_scope[self.telemetry_filled] = 0.0;
            self.telemetry_filled += 1;
            if self.telemetry_filled == FERMENTER_TELEMETRY_SCOPE_FRAMES {
                self.telemetry.publish(
                    0,
                    self.telemetry_peak_l,
                    self.telemetry_peak_r,
                    &self.telemetry_scope,
                );
                if self.telemetry_peak_l == 0.0 && self.telemetry_peak_r == 0.0 {
                    self.telemetry_silent = true;
                }
                self.telemetry_filled = 0;
                self.telemetry_peak_l = 0.0;
                self.telemetry_peak_r = 0.0;
            }
        }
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
        let rendered_right = self.instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instrument's own channel buffers, which `FermenterInstance::new`
        // sizes at daw-dsp's own `FERMENTER_BLOCK_FRAMES` (imported above) and
        // no method resizes; `frames` is bounded by that same constant in
        // `process` above, so each slice is inside the allocation it names.
        // The two buffers are separate heap allocations, so the pair of
        // slices aliases nothing. Nothing mutates the instrument between the
        // render and this copy.
        let rendered_left = unsafe { std::slice::from_raw_parts(rendered_left, frames) };
        // SAFETY: `rendered_right` names the instrument's separate right
        // buffer, sized and bounded exactly as the left one above, and nothing
        // mutates the instrument before this copy.
        let rendered_right = unsafe { std::slice::from_raw_parts(rendered_right, frames) };
        self.record_telemetry(rendered_left, rendered_right);
        for (out, sample) in left.iter_mut().zip(rendered_left) {
            *out += *sample;
        }
        for (out, sample) in right.iter_mut().zip(rendered_right) {
            *out += *sample;
        }
    }

    /// Feed one rendered run into the fixed telemetry window.
    ///
    /// The window is the instrument's own rendered signal, not the chain sum:
    /// 128 consecutive left-channel samples with the largest absolute left and
    /// right samples over the same frames. It spans runs and callbacks, so a
    /// callback or a loop seam shorter than a window cannot change what a
    /// window means. Each completed window publishes the instrument's own
    /// sounding-voice count after that render; once the tail has ended and the
    /// instrument renders zeros, the next completed window publishes zeros.
    ///
    /// Nothing here allocates: the window is a fixed array on the body and the
    /// publish is a bounded set of integer stores.
    pub(in crate::scheduler::devices) fn record_telemetry(
        &mut self,
        rendered_left: &[f32],
        rendered_right: &[f32],
    ) {
        for (sample_l, sample_r) in rendered_left.iter().zip(rendered_right) {
            self.telemetry_scope[self.telemetry_filled] = *sample_l;
            self.telemetry_peak_l = self.telemetry_peak_l.max(sample_l.abs());
            self.telemetry_peak_r = self.telemetry_peak_r.max(sample_r.abs());
            self.telemetry_filled += 1;
            if self.telemetry_filled == FERMENTER_TELEMETRY_SCOPE_FRAMES {
                let active_voices = self.instance.active_voices();
                self.telemetry.publish(
                    active_voices,
                    self.telemetry_peak_l,
                    self.telemetry_peak_r,
                    &self.telemetry_scope,
                );
                self.telemetry_filled = 0;
                self.telemetry_peak_l = 0.0;
                self.telemetry_peak_r = 0.0;
            }
        }
    }

    /// Queue one note on the instrument at `offset` samples into the next run.
    ///
    /// A note-off narrows to the member channel its note-on sounded on, so
    /// releasing one key cannot silence a different note holding the same
    /// pitch on another channel. A channel MIDI has no address for narrows to
    /// nothing, and the note-off then releases every voice at that pitch: the
    /// live path deliberately does not check the channel it is handed
    /// ([`GraphCommand::SendMidiNote`]), and a key nothing can ever lift is
    /// the one outcome worse than releasing more than was asked.
    pub(in crate::scheduler::devices) fn push_event(
        &mut self,
        event: &MidiNoteEvent,
        offset: u32,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        // Fermenter takes notes alone.
        if !event.is_note() {
            return;
        }
        let channel = member_channel(event.channel);
        let queued = match (event.is_note_on, channel) {
            // An unaddressable channel still sounds: the key went down, and
            // the base member channel is where a note with no channel of its
            // own belongs.
            (true, channel) => {
                self.instance
                    .push_note_on(event.note, event.velocity, channel.unwrap_or(0), offset)
            }
            (false, Some(channel)) => self
                .instance
                .push_note_off_on_channel(event.note, channel, offset),
            (false, None) => self.instance.push_note_off(event.note, offset),
        };
        // Unreachable as the two capacities stand: a block carries at most
        // `MIDI_EVENT_BUFFER_CAPACITY` events and the instrument's own list
        // takes twice that per run, emptying on every `process`. The count is
        // kept as a guard against either capacity moving, not because a
        // refusal can happen today.
        if !queued {
            diagnostics.record_scheduler_event_buffer_overflow(1);
        }
    }

    /// Write one of the instrument's own parameters by name.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]) and the instrument resolves it by comparison,
    /// allocating nothing.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        self.instance.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// [`LAYER_ROUTING_KEY`] is applied before the writes it routes: a patch
    /// is an unordered record, so applied anywhere else it could send an
    /// arbitrary later write to a layer the author never aimed it at. It
    /// goes first rather than last because the selection outlives the patch
    /// — the instance keeps it, and every later live `SetParam` is routed by
    /// it, so a patch written to one layer while the instance selects
    /// another would put patch-time and live-time writes on different
    /// layers with the producer believing both landed together.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Fermenter.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.set_param(name, value);
        }
    }
}

/// The patch key that aims every per-layer parameter write: `active_layer`
/// selects the layer, so a patch applies it before the writes it routes and
/// every later live write then addresses the same layer.
///
/// The instrument bounds the selection by its own layer capacity, not by
/// `num_layers` — the two never read each other — so a selection past the
/// count is a patch defect that the render leaves inaudible, not something
/// this ordering can repair.
///
/// Named here because [`BuiltinEffectType::patch_precedence`] returns it as
/// the Fermenter's whole precedence law, and [`precedence_first`] is what
/// orders a patch around whatever a body's `patch_precedence` names; the
/// instrument's own `set_param` is the only other place the word means
/// anything.
/// The fixed number of frames one Fermenter telemetry window covers.
pub const FERMENTER_TELEMETRY_SCOPE_FRAMES: usize = 128;

/// One coherent-enough reading of what a Fermenter rendered, in plain numbers.
///
/// `active_voices` is the instrument's own sounding-voice count after the
/// window rendered. `peak_l` and `peak_r` are the largest absolute instrument
/// output sample in the same window, and `scope` is its 128 consecutive
/// left-channel samples.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FermenterReading {
    pub active_voices: u32,
    pub peak_l: f32,
    pub peak_r: f32,
    pub scope: [f32; FERMENTER_TELEMETRY_SCOPE_FRAMES],
}

impl Default for FermenterReading {
    fn default() -> Self {
        Self {
            active_voices: 0,
            peak_l: 0.0,
            peak_r: 0.0,
            scope: [0.0; FERMENTER_TELEMETRY_SCOPE_FRAMES],
        }
    }
}

/// Where a Fermenter publishes what it just rendered, for a reader on another
/// thread.
///
/// This is the real-time-to-control seam for a body whose meter and voice count
/// the panel displays. One writer — a [`FermenterBody`] on the audio thread,
/// after each complete 128-frame window it renders and when the command drain
/// puts it into bypass — and any number of readers on the command thread
/// ([`GraphRegistry::fermenter_readings`]). Atomics only: no lock a
/// callback could be made to wait on, and no allocation, because a publish
/// happens inside the render callback.
///
/// A read may tear across fields — a voice count beside a peak from the
/// previous window. That is accepted rather than fenced, for the reason
/// [`ScoringTelemetry`] states: this is a meter and not project truth, the
/// worst a torn read shows is one frame of a meter, and nothing downstream
/// stores it or decides anything from it.
///
/// The `f32` fields travel as `f32::to_bits`, because the platform's atomics
/// are integer-width: there is no `AtomicF32` in `core`, and a bit-pattern
/// round trip is exact for every value the instrument can produce.
#[derive(Debug)]
pub struct FermenterTelemetry {
    active_voices: AtomicU32,
    peak_l: AtomicU32,
    peak_r: AtomicU32,
    scope: [AtomicU32; FERMENTER_TELEMETRY_SCOPE_FRAMES],
}

impl Default for FermenterTelemetry {
    fn default() -> Self {
        Self {
            active_voices: AtomicU32::new(0),
            peak_l: AtomicU32::new(0),
            peak_r: AtomicU32::new(0),
            scope: std::array::from_fn(|_| AtomicU32::new(0)),
        }
    }
}

impl FermenterTelemetry {
    /// Publish one completed window's reading.
    ///
    /// `Relaxed` throughout: the fields carry no ordering claim about one
    /// another (see the struct doc on tearing), and there is no other memory
    /// whose visibility this publish is meant to release.
    ///
    /// Real-time safe — a bounded number of integer stores, no allocation, no
    /// lock.
    pub fn publish(
        &self,
        active_voices: u32,
        peak_l: f32,
        peak_r: f32,
        scope: &[f32; FERMENTER_TELEMETRY_SCOPE_FRAMES],
    ) {
        self.active_voices.store(active_voices, Ordering::Relaxed);
        self.peak_l.store(peak_l.to_bits(), Ordering::Relaxed);
        self.peak_r.store(peak_r.to_bits(), Ordering::Relaxed);
        for (slot, sample) in self.scope.iter().zip(scope) {
            slot.store(sample.to_bits(), Ordering::Relaxed);
        }
    }

    /// Read the window once, as one value.
    pub fn snapshot(&self) -> FermenterReading {
        FermenterReading {
            active_voices: self.active_voices.load(Ordering::Relaxed),
            peak_l: f32::from_bits(self.peak_l.load(Ordering::Relaxed)),
            peak_r: f32::from_bits(self.peak_r.load(Ordering::Relaxed)),
            scope: std::array::from_fn(|index| {
                f32::from_bits(self.scope[index].load(Ordering::Relaxed))
            }),
        }
    }
}

#[cfg(test)]
mod tests;
