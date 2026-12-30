//! Which event lists each CLAP process call carries and how their order merges.

use super::super::host_events::host_parameter_event;
use super::super::host_events::BlockHostWrites;
use super::super::host_events::EMPTY_INPUT_EVENTS;
use super::super::host_events::MAX_PARAMETER_EVENTS;
use super::super::instance::ClapWrapper;
use super::super::layout::ClapProcessPorts;
use crate::clap_midi_events::fill_midi_scratch;
use crate::clap_midi_events::ClapInputMidiEvent;
use crate::traits::ClapAuxOutputs;
use crate::traits::ClapDetectorBinding;
use crate::traits::HostMidiEvent;
use crate::traits::HostParameterUpdate;
use crate::traits::MAX_MIDI_EVENTS_PER_BLOCK;
use clap_sys::events::clap_event_header;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_input_events;
use std::ffi::c_void;
use std::ptr;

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

    pub(in crate::clap_wrapper) fn process_with_ports(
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
        super::merge_event_order(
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
}

/// Refill `order` with the block's input list in non-decreasing time: a stable
/// merge of the parameter values and the MIDI events (keys and channel
/// messages), each already in time order, naming an event by its unmerged
/// index — parameter `i` as `i`, MIDI event `j` as `parameters.len() + j`. At
/// one time the parameter value goes first, so a key or a controller acts with
/// the value written for its own sample. `order` was reserved at both lists'
/// capacities together, so the pushes never reallocate.
pub(in crate::clap_wrapper) fn merge_event_order(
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
pub(in crate::clap_wrapper) fn event_order_scratch() -> Vec<u32> {
    Vec::with_capacity(MAX_PARAMETER_EVENTS + MAX_MIDI_EVENTS_PER_BLOCK)
}
