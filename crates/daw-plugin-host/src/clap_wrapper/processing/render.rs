//! The CLAP process call on the audio thread and the observations it records.

use super::super::host_events::capture_host_write_events;
use super::super::host_events::BlockHostWrites;
use super::super::host_events::HostWriteCapture;
use super::super::host_events::NotingHeldReports;
use super::super::host_events::MAX_PARAMETER_EVENTS;
use super::super::instance::ClapWrapper;
use super::super::layout::copy_inputs_to_outputs;
use super::super::layout::fill_detector_scratch;
use super::super::layout::fill_input_scratch;
use super::super::layout::read_output_scratch;
use super::super::layout::silence_outputs;
use super::super::layout::sum_aux_output;
use super::super::layout::ClapProcessPorts;
use super::super::layout::MAX_BUFFER;
use super::process_failed;
use crate::traits::signal_pending_process_refusal;
use crate::traits::signal_pending_service_change;
use clap_sys::events::clap_event_transport;
use clap_sys::events::clap_input_events;
use clap_sys::process::clap_process;
use clap_sys::process::clap_process_status;
use clap_sys::process::CLAP_PROCESS_TAIL;
use std::cell::Cell;
use std::ptr;

impl ClapWrapper {
    /// Internal process method that accepts a custom input events list.
    ///
    /// `host_writes` names the parameter values `in_events` carries, so their
    /// echoes are not captured as plugin edits.
    ///
    /// RT-safe: uses preallocated `input_scratch`/`output_scratch`. Stack-allocates pointer
    /// arrays. No heap allocation on the hot path.
    pub(in crate::clap_wrapper) fn process_audio_internal(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        in_events: &clap_input_events,
        host_writes: BlockHostWrites,
        ports: ClapProcessPorts<'_>,
    ) {
        if !self.activated || self.plugin.is_null() {
            self.keep_unhanded_writes(host_writes);
            copy_inputs_to_outputs(inputs, outputs, num_samples);
            return;
        }

        // This is the audio thread, or an offline instance's render thread —
        // CLAP's [audio-thread] either way — which is the only thread CLAP allows to
        // enter or leave the processing state — so this is where the control
        // thread's intent is carried out.
        self.sync_processing_state();

        if !self.processing.is_processing() {
            // Either the plugin refused to start, or a stop has been requested
            // and performed. Either way it must not be handed a block.
            if !self.processing.wants_processing() {
                if self.start_refusal_signalled {
                    // The host stopped what the plugin refused to start: the
                    // control path retracts the out-of-service line.
                    self.start_refusal_signalled = false;
                    signal_pending_service_change();
                }
            } else if !self.start_refusal_signalled {
                self.start_refusal_signalled = true;
                self.processing_start_refused = true;
                signal_pending_service_change();
            }
            self.keep_unhanded_writes(host_writes);
            copy_inputs_to_outputs(inputs, outputs, num_samples);
            return;
        }

        let n_samp = num_samples.min(MAX_BUFFER);

        // A plugin that declares no audio ports processes no audio: hand the
        // block back untouched and still call process — a note effect owes the
        // host its output events, and it still gets the timeline. Feeding such
        // a plugin a stereo pair and copying its untouched scratch out would
        // silently mute the track.
        if self.audio.input_buffers.is_empty() && self.audio.output_buffers.is_empty() {
            if let Some(process_fn) = self.plugin_callback(|plugin_ref| plugin_ref.process) {
                // A null transport tells the plugin the host has no timeline,
                // which is only the truth while none has been supplied.
                let transport = if self.has_transport {
                    &*self.transport_scratch as *const clap_event_transport
                } else {
                    ptr::null()
                };
                // SAFETY: `host_writes` describes `parameter_scratch` or nothing, and
                // nothing touches `parameter_scratch` while this block runs.
                let written = unsafe { host_writes.as_slice() };
                let mut capture = HostWriteCapture {
                    queue: &self.parameter_events,
                    written,
                    moved: Cell::new(0),
                    own: [const { Cell::new(None) }; MAX_PARAMETER_EVENTS],
                };
                let captured = capture_host_write_events(&mut capture);
                let mut noting = NotingHeldReports::new(captured, self.held_host_writes.waiting());
                let out_events = noting.list();
                let process_data = clap_process {
                    steady_time: self.steady_time,
                    frames_count: n_samp as u32,
                    transport,
                    audio_inputs: ptr::null(),
                    audio_outputs: ptr::null_mut(),
                    audio_inputs_count: 0,
                    audio_outputs_count: 0,
                    in_events,
                    out_events: &out_events,
                };
                // SAFETY: the instance's `process`, read only when `self.plugin` is
                // non-null, on the audio thread of an activated, processing plugin;
                // `process_data` and everything it points to outlive the call.
                let status = unsafe { process_fn(self.plugin, &process_data) };
                let moved = capture.moved.get();
                let reported_held = noting.reported.get();
                if process_failed(status) {
                    capture.forward_own_values();
                }
                self.advance_steady_time(n_samp);
                // Whatever the status: the report is newer than a write that
                // did not fit this block.
                self.held_host_writes.discard_marked(reported_held);
                self.held_host_writes.finish_call(!process_failed(status));
                if process_failed(status) {
                    // A plugin with no audio ports wrote no audio to invalidate:
                    // the block passes through its slot either way, and the
                    // failure costs only the output events this call was made
                    // for. Its parameter writes go to a later block.
                    self.keep_failed_writes(host_writes, moved);
                    self.latch_process_refusal();
                } else {
                    self.observe_tail_status(status);
                }
            }
            copy_inputs_to_outputs(inputs, outputs, num_samples);
            return;
        }

        // Copy the engine's channels into the declared input scratch. The
        // engine's bus is stereo; a plugin declaring more channels gets the
        // rest as the silence they were zeroed to at load, and one declaring
        // fewer reads the leading channels. No allocation on the RT path.
        fill_input_scratch(&mut self.audio, inputs, n_samp);
        fill_detector_scratch(&mut self.audio, ports.detector, n_samp);
        // Zero the whole output scratch: the plugin is not obliged to write
        // every channel it was handed, and the previous block's audio must not
        // leak into this one.
        self.audio.output_scratch.fill(0.0);

        // SAFETY: non-null (checked at entry); the live instance owned by `self`.
        let plugin_ref = unsafe { &*self.plugin };
        let process_fn = match plugin_ref.process {
            Some(f) => f,
            None => return,
        };

        // The buffer tables were built at load against this same scratch,
        // so this only names them — no per-block pointer arithmetic.
        let input_buffers = self.audio.input_buffers.as_ptr();
        let output_buffers = self.audio.output_buffers.as_mut_ptr();

        // A null transport tells the plugin the host has no timeline, so it
        // is only sent while that is actually true. Once the host supplies
        // one, the preallocated event is passed by pointer — the plugin
        // reads it during this call and never retains it.
        let transport = if self.has_transport {
            &*self.transport_scratch as *const clap_event_transport
        } else {
            ptr::null()
        };

        // SAFETY: `host_writes` describes `parameter_scratch` or nothing, and
        // nothing touches `parameter_scratch` while this block runs.
        let written = unsafe { host_writes.as_slice() };
        let mut capture = HostWriteCapture {
            queue: &self.parameter_events,
            written,
            moved: Cell::new(0),
            own: [const { Cell::new(None) }; MAX_PARAMETER_EVENTS],
        };
        let captured = capture_host_write_events(&mut capture);
        let mut noting = NotingHeldReports::new(captured, self.held_host_writes.waiting());
        let out_events = noting.list();
        let process_data = clap_process {
            steady_time: self.steady_time,
            frames_count: n_samp as u32,
            transport,
            audio_inputs: input_buffers,
            audio_outputs: output_buffers,
            audio_inputs_count: self.audio.input_buffers.len() as u32,
            audio_outputs_count: self.audio.output_buffers.len() as u32,
            in_events,
            out_events: &out_events,
        };

        // SAFETY: the instance's `process`, matched as `Some`, on the thread that runs
        // its blocks (CLAP's audio thread, offline included), for an activated,
        // processing plugin. The buffer tables match its declared ports
        // and point into scratch sized for `MAX_BUFFER >= n_samp` frames, and every
        // pointer in `process_data` outlives the call.
        let status = unsafe { process_fn(self.plugin, &process_data) };
        let moved = capture.moved.get();
        let reported_held = noting.reported.get();
        if process_failed(status) {
            capture.forward_own_values();
        }
        self.advance_steady_time(n_samp);
        // Whatever the status, as in the portless path above.
        self.held_host_writes.discard_marked(reported_held);
        self.held_host_writes.finish_call(!process_failed(status));

        if process_failed(status) {
            self.keep_failed_writes(host_writes, moved);
            self.latch_process_refusal();
            // CLAP defines the error as "the plugin failed to process, and
            // the output buffers are in an undefined state", so the output
            // scratch is not audio and is never copied out. What reaches the
            // bus instead is the failed-slot policy: only an effect with a
            // valid dry input passes it, because muting a crashed EQ takes
            // the track with it. An instrument falls silent even when it
            // declares an input port — the Surge XT shape, where routed audio
            // feeds the oscillators — and its slot is a synth voice, not a
            // path that signal was ever meant to travel through.
            //
            // What the plugin calls itself decides that; the input bus only
            // stands in when the descriptor says nothing, and a plugin with
            // no input bus has no dry signal to pass whatever it claims.
            //
            // The failure invalidates the scratch, not the caller's
            // `inputs` — `fill_input_scratch` copies out of them — so this
            // block's dry signal is still there to pass.
            //
            // A hard switch, not a ramp.
            if self.is_instrument || self.audio.input_buffers.is_empty() {
                silence_outputs(outputs, n_samp);
            } else {
                copy_inputs_to_outputs(inputs, outputs, num_samples);
            }
            return;
        }

        self.observe_tail_status(status);

        if ports.auxiliary.iter().any(Option::is_some) && !self.has_pending_latency_change() {
            for auxiliary in ports.auxiliary.into_iter().flatten() {
                sum_aux_output(&self.audio, auxiliary, n_samp);
            }
        }

        if self.audio.output_buffers.is_empty() {
            // A successful process with no declared output bus is an
            // input-only analyzer: it taps the signal and produces none of
            // its own, so the dry block continues past it — the same rule
            // the VST3 backend applies when no output bus exists. Leaving
            // the caller's buffers alone here mutes the track, because the
            // slot copies its zeroed scratch back over them.
            copy_inputs_to_outputs(inputs, outputs, num_samples);
        } else {
            read_output_scratch(&self.audio, outputs, n_samp);
        }
    }

    /// Charge one processed block to the activation's steady sample clock.
    ///
    /// Saturating because CLAP types `steady_time` as a signed 64-bit frame
    /// count and requires it to be increasing: at 48 kHz the saturation point is
    /// six million years away, and wrapping into negatives there would hand a
    /// plugin a counter that ran backwards.
    pub(in crate::clap_wrapper) fn advance_steady_time(&mut self, frames: usize) {
        self.steady_time = self.steady_time.saturating_add(frames as i64);
    }

    /// Record what a successful process status said about the plugin's tail.
    ///
    /// Audio thread. `CLAP_PROCESS_TAIL` is the plugin entering tail mode: the
    /// status whose answer is "rely upon the plugin's tail to determine if the
    /// plugin should continue to process". Every other success answers the
    /// question one way or another — `CONTINUE`, `CONTINUE_IF_NOT_QUIET` and
    /// `SLEEP` all describe a plugin that is not deferring to its tail — so the
    /// observation tracks the last status, it does not latch. Only a *success*
    /// updates it: CLAP defines the error as output the host must discard, so an
    /// error reports nothing about the tail and the last observation stands.
    pub(in crate::clap_wrapper) fn observe_tail_status(&mut self, status: clap_process_status) {
        self.tail_mode_reported = status == CLAP_PROCESS_TAIL;
    }

    /// Record a process failure, and wake the control path the first time.
    ///
    /// Audio thread. The store happens on the first failing block only: a plugin
    /// failing every block latches once and then costs one bool test, and the
    /// control path is told once about news it can only report once.
    pub(in crate::clap_wrapper) fn latch_process_refusal(&mut self) {
        if self.process_refused {
            return;
        }
        self.process_refused = true;
        signal_pending_process_refusal();
    }

    /// Count channel messages the note port does not take, and wake the
    /// control path on the first ones. Audio thread.
    pub(in crate::clap_wrapper) fn count_withheld_midi(&mut self, withheld: u32) {
        if withheld == 0 {
            return;
        }
        if self.withheld_midi == 0 {
            signal_pending_process_refusal();
        }
        self.withheld_midi = self.withheld_midi.saturating_add(withheld);
    }
}
