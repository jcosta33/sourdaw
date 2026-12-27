//! The CLAP audio processing path, transport, processing gate and write retention.

use super::host_events::capture_host_write_events;
use super::host_events::host_parameter_event;
use super::host_events::BlockHostWrites;
use super::host_events::HostWriteCapture;
use super::host_events::NotingHeldReports;
use super::host_events::EMPTY_INPUT_EVENTS;
use super::host_events::MAX_PARAMETER_EVENTS;
use super::instance::ClapWrapper;
use super::layout::copy_inputs_to_outputs;
use super::layout::fill_detector_scratch;
use super::layout::fill_input_scratch;
use super::layout::read_output_scratch;
use super::layout::silence_outputs;
use super::layout::sum_aux_output;
use super::layout::ClapProcessPorts;
use super::layout::MAX_BUFFER;
use crate::clap_midi_events::fill_midi_scratch;
use crate::clap_midi_events::ClapInputMidiEvent;
use crate::traits::signal_pending_process_refusal;
use crate::traits::signal_pending_service_change;
use crate::traits::ClapAuxOutputs;
use crate::traits::ClapDetectorBinding;
use crate::traits::HostMidiEvent;
use crate::traits::HostParameterUpdate;
use crate::traits::HostTransport;
use crate::traits::ProcessingGate;
use crate::traits::MAX_MIDI_EVENTS_PER_BLOCK;
use clap_sys::events::clap_event_header;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_event_transport;
use clap_sys::events::clap_input_events;
use clap_sys::events::CLAP_CORE_EVENT_SPACE_ID;
use clap_sys::events::CLAP_EVENT_TRANSPORT;
use clap_sys::events::CLAP_TRANSPORT_HAS_BEATS_TIMELINE;
use clap_sys::events::CLAP_TRANSPORT_HAS_SECONDS_TIMELINE;
use clap_sys::events::CLAP_TRANSPORT_HAS_TEMPO;
use clap_sys::events::CLAP_TRANSPORT_HAS_TIME_SIGNATURE;
use clap_sys::events::CLAP_TRANSPORT_IS_PLAYING;
use clap_sys::fixedpoint::CLAP_BEATTIME_FACTOR;
use clap_sys::fixedpoint::CLAP_SECTIME_FACTOR;
use clap_sys::plugin::clap_plugin;
use clap_sys::process::clap_process;
use clap_sys::process::clap_process_status;
use clap_sys::process::CLAP_PROCESS_ERROR;
use clap_sys::process::CLAP_PROCESS_TAIL;
use std::cell::Cell;
use std::ffi::c_void;
use std::mem;
use std::ptr;
use std::sync::Arc;

impl ClapWrapper {
    /// Process audio with MIDI note events.
    ///
    /// RT-safe: reuses `self.midi_scratch` (preallocated in `new`), which holds
    /// [`MAX_MIDI_EVENTS_PER_BLOCK`] events — a full engine block.
    pub fn process_with_midi(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
    ) {
        self.process_with_midi_and_parameters(inputs, outputs, num_samples, midi_events, &[]);
    }

    /// Process audio with pending CLAP parameter value events.
    pub fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.process_with_midi_and_parameters(inputs, outputs, num_samples, &[], parameter_updates);
    }
}

impl ClapWrapper {
    /// Process audio with MIDI and CLAP parameter events.
    ///
    /// RT-safe: reuses preallocated MIDI and parameter scratch vectors. Values beyond
    /// the fixed capacities are ignored by this block; the engine-side pending queue
    /// is sized to this same bound, so accepted parameter updates fit here.
    ///
    /// Each update's `sample_offset` becomes its event's `time`, and the plugin
    /// reads parameter values and notes as one list in non-decreasing time, as
    /// CLAP requires of `in_events`. Both slices arrive in non-decreasing time
    /// already; at one time a parameter value is listed ahead of a note, so a
    /// note sounds with the value written for its own sample.
    ///
    /// This block's own writes keep the first `MAX_PARAMETER_EVENTS` slots
    /// they always had; any past that are ignored. Writes held from blocks the
    /// plugin was not handed or failed take the room left over, at time 0
    /// ahead of the block's own. A held write for a parameter this block
    /// writes at sample 0 is dropped, because the block's value replaces it
    /// before any sample uses it; one the block writes only later still leads
    /// the list, so the samples before that write run on it. A held write that
    /// does not fit stays held for the next processed block. A failed call's
    /// write is carried only once a later call has succeeded.
    pub fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.process_with_detector(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
            None,
        );
    }

    pub(crate) fn process_with_detector(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(ClapDetectorBinding, &[f32])>,
    ) {
        self.process_with_ports(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
            ClapProcessPorts {
                detector,
                auxiliary: [None, None],
            },
        );
    }

    pub(crate) fn process_with_aux_outputs(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        auxiliary: ClapAuxOutputs<'_>,
    ) {
        let auxiliary = auxiliary.map(|destination| {
            destination.and_then(|output| {
                let current = self.audio.aux_return_allowed
                    && output.binding.layout == self.audio.generation
                    && output
                        .binding
                        .channels
                        .iter()
                        .all(|channel| *channel < self.audio.output_channel_ptrs.len());
                if !current {
                    *output.activation_invalidated = true;
                }
                (current && output.mix_enabled).then_some(output)
            })
        });
        self.process_with_ports(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
            ClapProcessPorts {
                detector: None,
                auxiliary,
            },
        );
    }

    pub(super) fn process_with_ports(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        ports: ClapProcessPorts<'_>,
    ) {
        if self.plugin.is_null()
            || (midi_events.is_empty()
                && parameter_updates.is_empty()
                && self.held_host_writes.is_empty())
        {
            self.process_audio_internal(
                inputs,
                outputs,
                num_samples,
                &EMPTY_INPUT_EVENTS,
                BlockHostWrites::NONE,
                ports,
            );
            return;
        }

        let withheld = fill_midi_scratch(&mut self.midi_scratch, midi_events, self.note_port);
        // An inactive instance is handed nothing, so its port withholds nothing.
        if self.activated {
            self.count_withheld_midi(withheld);
        }
        self.parameter_scratch.clear();
        let block_writes = &parameter_updates[..parameter_updates.len().min(MAX_PARAMETER_EVENTS)];
        self.held_host_writes.discard_superseded(block_writes);
        let room = MAX_PARAMETER_EVENTS - block_writes.len();
        let scratch = &mut self.parameter_scratch;
        let mut resends = 0u64;
        self.held_host_writes.release(|write, from_failed_call| {
            if scratch.len() == room {
                return false;
            }
            if from_failed_call {
                resends |= 1 << scratch.len();
            }
            scratch.push(host_parameter_event(write));
            true
        });
        self.held_host_writes
            .discard_overridden_by_block(block_writes);
        for update in block_writes {
            self.parameter_scratch.push(host_parameter_event(update));
        }
        merge_event_order(
            &mut self.event_order_scratch,
            &self.parameter_scratch,
            &self.midi_scratch,
        );

        // Raw pointer into the scratch vec — safe because process_audio_internal
        // does not touch event scratch (it only uses input_scratch/output_scratch/plugin).
        let midi_events_ptr: *const ClapInputMidiEvent = self.midi_scratch.as_ptr();
        let midi_events_count = self.midi_scratch.len() as u32;
        let parameter_events_ptr: *const clap_event_param_value = self.parameter_scratch.as_ptr();
        let parameter_events_count = self.parameter_scratch.len() as u32;
        let event_order_ptr: *const u32 = self.event_order_scratch.as_ptr();

        struct EventListCtx {
            pub(super) midi_events: *const ClapInputMidiEvent,
            pub(super) midi_count: u32,
            pub(super) parameter_events: *const clap_event_param_value,
            pub(super) parameter_count: u32,
            /// `midi_count + parameter_count` entries, each naming an event by
            /// the unmerged index: parameters first, then notes.
            pub(super) order: *const u32,
        }

        unsafe extern "C" fn event_list_size(list: *const clap_input_events) -> u32 {
            // SAFETY: the plugin calls `size` only on the list handed to the
            // `process` call below, a live stack `clap_input_events` for its duration.
            let ctx = unsafe { (*list).ctx } as *const EventListCtx;
            // SAFETY: that list's `ctx` is the stack `EventListCtx` below, which
            // outlives the `process` call.
            let midi_count = unsafe { (*ctx).midi_count };
            // SAFETY: as above — the live stack `EventListCtx`.
            let parameter_count = unsafe { (*ctx).parameter_count };
            midi_count + parameter_count
        }

        unsafe extern "C" fn event_list_get(
            list: *const clap_input_events,
            index: u32,
        ) -> *const clap_event_header {
            // SAFETY: the plugin calls `get` only on the list handed to the
            // `process` call below, a live stack `clap_input_events` for its duration.
            let ctx = unsafe { (*list).ctx } as *const EventListCtx;
            // SAFETY: that list's `ctx` is the stack `EventListCtx` below, which
            // outlives the `process` call.
            let parameter_count = unsafe { (*ctx).parameter_count };
            // SAFETY: as above — the live stack `EventListCtx`.
            let midi_count = unsafe { (*ctx).midi_count };
            if index >= parameter_count + midi_count {
                return ptr::null();
            }
            // SAFETY: as above — the live stack `EventListCtx`.
            let order = unsafe { (*ctx).order };
            // SAFETY: `order` is `event_order_scratch.as_ptr()`, filled with
            // exactly `parameter_count + midi_count` entries, and `index` is below that.
            let entry = unsafe { order.add(index as usize) };
            // SAFETY: `entry` points at an initialised element of
            // `event_order_scratch`, untouched while `process` runs.
            let index = unsafe { *entry };
            if index < parameter_count {
                // SAFETY: as above — the live stack `EventListCtx`.
                let parameter_events = unsafe { (*ctx).parameter_events };
                // SAFETY: `parameter_events` is `parameter_scratch.as_ptr()` with
                // `parameter_count == len`, and `index < parameter_count`.
                let event = unsafe { parameter_events.add(index as usize) };
                // SAFETY: `event` points at an initialised element of `parameter_scratch`,
                // untouched while `process` runs.
                return unsafe { &(*event).header as *const clap_event_header };
            }

            let midi_index = index - parameter_count;
            if midi_index >= midi_count {
                return ptr::null();
            }
            // SAFETY: as above — the live stack `EventListCtx`.
            let midi_events = unsafe { (*ctx).midi_events };
            // SAFETY: `midi_events` is `midi_scratch.as_ptr()` with `midi_count == len`,
            // and `midi_index < midi_count`.
            let event = unsafe { midi_events.add(midi_index as usize) };
            // SAFETY: `event` points at an initialised element of `midi_scratch`,
            // untouched while `process` runs.
            unsafe { (*event).header() }
        }

        let mut ctx = EventListCtx {
            midi_events: midi_events_ptr,
            midi_count: midi_events_count,
            parameter_events: parameter_events_ptr,
            parameter_count: parameter_events_count,
            order: event_order_ptr,
        };
        let input_events = clap_input_events {
            ctx: &mut ctx as *mut EventListCtx as *mut c_void,
            size: Some(event_list_size),
            get: Some(event_list_get),
        };

        let host_writes = BlockHostWrites {
            events: parameter_events_ptr,
            count: parameter_events_count as usize,
            resends,
        };
        self.process_audio_internal(
            inputs,
            outputs,
            num_samples,
            &input_events,
            host_writes,
            ports,
        );
    }

    /// The processing gate shared with this plugin's runtime owner. Clone it to
    /// request a stop, or to observe whether one has been carried out, without
    /// holding the wrapper.
    pub fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    /// Supply the host timeline the next block hands the plugin.
    ///
    /// Refills the preallocated transport event in place, so this is safe to
    /// call from the audio thread immediately before `process`.
    pub fn set_transport(&mut self, transport: HostTransport) {
        fill_transport_event(&mut self.transport_scratch, transport);
        self.has_transport = true;
    }

    /// Carry out whatever processing-state transition the control thread asked
    /// for. **Audio thread only** — it is the caller's thread affinity that
    /// makes these CLAP calls legal.
    ///
    /// The runtime owner also calls this on a block it will not process, so an
    /// instance on its way out still leaves the processing state on the right
    /// thread.
    pub fn sync_processing_state(&mut self) {
        let wants = self.processing.wants_processing();
        if wants == self.processing.is_processing() {
            return;
        }

        if wants {
            let started = match self.plugin_callback(|plugin_ref| plugin_ref.start_processing) {
                // A plugin with no callback is always free to process; one that
                // is not loaded at all is not.
                // SAFETY: the instance's own callback, read by `plugin_callback` only
                // when `self.plugin` is non-null; this fn runs on the audio thread,
                // where CLAP places `start_processing`, on an activated instance.
                Some(start_processing) => unsafe { start_processing(self.plugin) },
                None => !self.plugin.is_null(),
            };
            if started {
                self.processing.mark_started();
                if self.start_refusal_signalled {
                    // A refused start has now succeeded: the slot is served
                    // again, and the control path publishes it.
                    self.start_refusal_signalled = false;
                    signal_pending_service_change();
                }
            }
            return;
        }

        if let Some(stop_processing) = self.plugin_callback(|plugin_ref| plugin_ref.stop_processing)
        {
            // SAFETY: the instance's own callback, read only when `self.plugin` is
            // non-null; called on the audio thread, where CLAP places
            // `stop_processing`, while the gate says the plugin is processing.
            unsafe { stop_processing(self.plugin) };
        }
        self.processing.mark_stopped();
    }

    /// Read one optional callback off the loaded plugin, or `None` when nothing
    /// is loaded. Keeps the null check in one place instead of at each use.
    pub(super) fn plugin_callback<Callback>(
        &self,
        select: impl FnOnce(&clap_plugin) -> Option<Callback>,
    ) -> Option<Callback> {
        if self.plugin.is_null() {
            return None;
        }
        // SAFETY: non-null (checked above); the live instance created in `new` and
        // owned by `self` until drop, so it outlives this borrow.
        select(unsafe { &*self.plugin })
    }

    /// Leave the processing state from a thread that is not the audio thread.
    ///
    /// Only correct when no further block will ever arrive — an unload, or a
    /// deactivate/reactivate cycle that holds the wrapper exclusively — because
    /// CLAP requires processing to have stopped before `deactivate`, and by then
    /// the audio thread has no way to do it. Prefer
    /// `ProcessingGate::request_stop` plus a block; this counts every time it
    /// has to step in, so the deviation stays visible.
    pub fn force_stop_processing_off_audio_thread(&mut self) {
        self.processing.request_stop();

        if !self.processing.is_processing() {
            // The audio thread already stopped it, or it never started.
            return;
        }

        if !self.plugin.is_null() {
            // SAFETY: non-null (checked above); the live instance owned by `self`.
            if let Some(stop_processing) = unsafe { (*self.plugin).stop_processing } {
                // SAFETY: the instance's own callback, matched as `Some`, on a plugin
                // still processing. Off the audio thread is the deviation documented
                // above; `&mut self` excludes a concurrent `process` on this instance.
                unsafe { stop_processing(self.plugin) };
            }
        }
        self.processing.mark_stopped();
        self.processing.count_off_audio_thread_stop();
    }

    /// Internal process method that accepts a custom input events list.
    ///
    /// `host_writes` names the parameter values `in_events` carries, so their
    /// echoes are not captured as plugin edits.
    ///
    /// RT-safe: uses preallocated `input_scratch`/`output_scratch`. Stack-allocates pointer
    /// arrays. No heap allocation on the hot path.
    pub(super) fn process_audio_internal(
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
        // host its output events, and it still gets the timeline. This used to
        // feed such a plugin a stereo pair and copy its untouched scratch out,
        // silently muting the track.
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
            // bus instead is what ADR 0021 DG-003 decides for a failed slot:
            // only an effect with a valid dry input passes it, because
            // muting a crashed EQ takes the track with it. An instrument
            // falls silent even when it declares an input port — the
            // Surge XT shape, where routed audio feeds the oscillators — and
            // its slot is a synth voice, not a path that signal was ever
            // meant to travel through.
            //
            // What the plugin calls itself decides that; the input bus only
            // stands in when the descriptor says nothing, and a plugin with
            // no input bus has no dry signal to pass whatever it claims.
            //
            // The failure invalidates the scratch, not the caller's
            // `inputs` — `fill_input_scratch` copies out of them — so this
            // block's dry signal is still there to pass.
            //
            // A hard switch, like the bypass paths above: DG-003's ramp into
            // the failure signal is failure-policy machinery that arrives
            // with the rest of that policy.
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

    /// Keep the writes of a block the plugin was not handed for the next one.
    /// `host_writes` carries every write the block admitted, led by the held
    /// writes that fitted beside them, and a resend among those stays one. A
    /// write a later one in the list replaces is skipped, so a parameter there
    /// is no room for is counted once. **Audio thread.**
    pub(super) fn keep_unhanded_writes(&mut self, host_writes: BlockHostWrites) {
        // SAFETY: `host_writes` describes `parameter_scratch` or nothing, and
        // the loop below writes only `held_host_writes`, never the scratch.
        let written = unsafe { host_writes.as_slice() };
        let dropped_before = self.held_host_writes.dropped;
        for (index, write) in written.iter().enumerate() {
            let replaced = written[index + 1..]
                .iter()
                .any(|later| later.param_id == write.param_id);
            if replaced {
                continue;
            }
            let resend = host_writes.resends & (1 << index) != 0;
            self.held_host_writes
                .hold(write.param_id, write.value, resend);
        }
        self.signal_first_dropped_write(dropped_before);
    }

    /// Settle the writes of a failed call, leaving out those `moved` marks by
    /// index: a resend has had its second attempt and is counted as lost, and
    /// every other write waits for a success. **Audio thread.**
    pub(super) fn keep_failed_writes(&mut self, host_writes: BlockHostWrites, moved: u64) {
        // SAFETY: as in `keep_unhanded_writes`.
        let written = unsafe { host_writes.as_slice() };
        let dropped_before = self.held_host_writes.dropped;
        for (index, write) in written.iter().enumerate() {
            if moved & (1 << index) != 0 {
                continue;
            }
            if host_writes.resends & (1 << index) != 0 {
                self.held_host_writes.dropped = self.held_host_writes.dropped.saturating_add(1);
                continue;
            }
            // Only a later write that is itself kept replaces this one.
            let replaced = written
                .iter()
                .enumerate()
                .skip(index + 1)
                .any(|(later, other)| {
                    other.param_id == write.param_id && moved & (1 << later) == 0
                });
            if replaced {
                continue;
            }
            self.held_host_writes
                .hold(write.param_id, write.value, true);
        }
        self.signal_first_dropped_write(dropped_before);
    }

    /// Wake the control path to report the first lost write. **RT-safe.**
    pub(super) fn signal_first_dropped_write(&self, dropped_before: u32) {
        if dropped_before == 0 && self.held_host_writes.dropped != 0 {
            signal_pending_process_refusal();
        }
    }

    /// Charge one processed block to the activation's steady sample clock.
    ///
    /// Saturating because CLAP types `steady_time` as a signed 64-bit frame
    /// count and requires it to be increasing: at 48 kHz the saturation point is
    /// six million years away, and wrapping into negatives there would hand a
    /// plugin a counter that ran backwards.
    pub(super) fn advance_steady_time(&mut self, frames: usize) {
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
    pub(super) fn observe_tail_status(&mut self, status: clap_process_status) {
        self.tail_mode_reported = status == CLAP_PROCESS_TAIL;
    }

    /// Record a process failure, and wake the control path the first time.
    ///
    /// Audio thread. The store happens on the first failing block only: a plugin
    /// failing every block latches once and then costs one bool test, and the
    /// control path is told once about news it can only report once.
    pub(super) fn latch_process_refusal(&mut self) {
        if self.process_refused {
            return;
        }
        self.process_refused = true;
        signal_pending_process_refusal();
    }

    /// Count channel messages the note port does not take, and wake the
    /// control path on the first ones. Audio thread.
    pub(super) fn count_withheld_midi(&mut self, withheld: u32) {
        if withheld == 0 {
            return;
        }
        if self.withheld_midi == 0 {
            signal_pending_process_refusal();
        }
        self.withheld_midi = self.withheld_midi.saturating_add(withheld);
    }

    /// One line per kind of value the plugin never took, each the first
    /// time it is asked after such a loss. **Control path only.**
    pub fn take_dropped_value_reports(&mut self) -> Vec<String> {
        let mut reports = Vec::new();
        let held = &mut self.held_host_writes;
        if held.dropped > 0 && !held.dropped_reported {
            held.dropped_reported = true;
            reports.push(format!(
                "[CLAP] '{}': {} parameter writes so far were never taken by the plugin",
                self.name, held.dropped
            ));
        }
        if self.withheld_midi > 0 && !self.withheld_midi_reported {
            self.withheld_midi_reported = true;
            reports.push(format!(
                "[CLAP] '{}' takes no MIDI on its note port; {} controller, pitch-bend and pressure messages were withheld from it",
                self.name, self.withheld_midi
            ));
        }
        reports
    }

    /// Say which values the plugin never took. Apart from the other
    /// observations because `Drop` says these too: what it counts there has no
    /// reporting visit left.
    pub(super) fn report_dropped_values(&mut self) {
        for report in self.take_dropped_value_reports() {
            eprintln!("{report}");
        }
    }

    /// Say out loud what the audio thread recorded.
    ///
    /// The audio thread cannot report anything itself — it may not allocate or
    /// take the I/O lock — so what it saw is left as a flag for the control path
    /// to read. Latched, so a plugin that fails every block still produces one
    /// line.
    pub(super) fn report_plugin_observations(&mut self) {
        self.report_dropped_values();
        if !self.process_refused || self.process_refusal_reported {
            return;
        }
        self.process_refusal_reported = true;
        eprintln!(
            "[CLAP] '{}' failed a process call; the host did not use its output for those blocks",
            self.name
        );
    }
}

/// Whether a process status means the block's output is not the plugin's.
///
/// CLAP defines every other status as a success: `CONTINUE`,
/// `CONTINUE_IF_NOT_QUIET`, `TAIL` and `SLEEP` all describe whether the plugin
/// still has something to add. `TAIL` is recorded as the tail-mode observation
/// (`observe_tail_status`); this host changes nothing about its pumping for any
/// of them because it processes continuously.
pub(super) fn process_failed(status: clap_process_status) -> bool {
    status == CLAP_PROCESS_ERROR
}

/// A zeroed transport event with only its header filled, used as the
/// preallocated slot the audio thread refills in place.
pub(super) fn empty_transport_event() -> clap_event_transport {
    // SAFETY: `clap_event_transport` is a C struct of integers and floats, for all
    // of which all-zero bytes are valid.
    let mut transport: clap_event_transport = unsafe { mem::zeroed() };
    transport.header = clap_event_header {
        size: mem::size_of::<clap_event_transport>() as u32,
        time: 0,
        space_id: CLAP_CORE_EVENT_SPACE_ID,
        type_: CLAP_EVENT_TRANSPORT,
        flags: 0,
    };
    transport
}

/// Refill `order` with the block's input list in non-decreasing time: a stable
/// merge of the parameter values and the MIDI events (keys and channel
/// messages), each already in time order, naming an event by its unmerged
/// index — parameter `i` as `i`, MIDI event `j` as `parameters.len() + j`. At
/// one time the parameter value goes first, so a key or a controller acts with
/// the value written for its own sample. `order` was reserved at both lists'
/// capacities together, so the pushes never reallocate.
pub(super) fn merge_event_order(
    order: &mut Vec<u32>,
    parameters: &[clap_event_param_value],
    midi: &[ClapInputMidiEvent],
) {
    order.clear();
    let (mut parameter, mut event) = (0, 0);
    while parameter < parameters.len() || event < midi.len() {
        let parameter_first = event == midi.len()
            || (parameter < parameters.len()
                && parameters[parameter].header.time <= midi[event].time());
        if parameter_first {
            order.push(parameter as u32);
            parameter += 1;
        } else {
            order.push((parameters.len() + event) as u32);
            event += 1;
        }
    }
}

/// An empty merge-order scratch reserved for a full block of parameter values
/// and MIDI events, so `merge_event_order` never grows it on the audio thread.
pub(super) fn event_order_scratch() -> Vec<u32> {
    Vec::with_capacity(MAX_PARAMETER_EVENTS + MAX_MIDI_EVENTS_PER_BLOCK)
}

/// Refill a preallocated transport event from the host timeline.
///
/// Writes every field in place — no allocation, safe to call from the audio
/// thread. Beat and second positions are CLAP fixed point, and the flags say
/// which fields carry meaning so a plugin does not read a zero as a real value.
pub(super) fn fill_transport_event(target: &mut clap_event_transport, source: HostTransport) {
    let mut flags = CLAP_TRANSPORT_HAS_TEMPO
        | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
        | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
        | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE;
    if source.is_playing {
        flags |= CLAP_TRANSPORT_IS_PLAYING;
    }

    target.flags = flags;
    target.tempo = source.tempo;
    target.tempo_inc = 0.0;
    target.tsig_num = source.time_sig_num;
    target.tsig_denom = source.time_sig_denom;
    target.song_pos_beats = (source.song_pos_beats * CLAP_BEATTIME_FACTOR as f64) as i64;
    target.song_pos_seconds = (source.song_pos_seconds * CLAP_SECTIME_FACTOR as f64) as i64;
    // Loop and bar reporting are not modelled by the host yet; the flags above
    // deliberately omit CLAP_TRANSPORT_IS_LOOP_ACTIVE so these read as absent
    // rather than as a loop from bar zero to bar zero.
    target.loop_start_beats = 0;
    target.loop_end_beats = 0;
    target.loop_start_seconds = 0;
    target.loop_end_seconds = 0;
    target.bar_start = 0;
    target.bar_number = 0;
}
