//! VST3 audio processor implementation and block rendering helpers for the harness fixture.

use crate::clap_front::GAIN_PARAM_ID;
use crate::echo::{Echo, GainPoints, CHANNELS, ECHO_FRAMES, LATENCY_FRAMES};
use crate::note_voice::NoteVoice;
use std::ptr;
use std::sync::atomic::Ordering;
use vst3::Steinberg::Vst::{
    BusDirection, Event, Event_::EventTypes_, IAudioProcessorTrait, IEventListTrait,
    IParamValueQueueTrait, IParameterChangesTrait, ProcessData, ProcessSetup, SpeakerArr,
    SpeakerArrangement, SymbolicSampleSizes_,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, TBool,
};
use vst3::ComRef;

use super::component::{is_direction, Vst3Echo};

impl IAudioProcessorTrait for Vst3Echo {
    unsafe fn setBusArrangements(
        &self,
        inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        let expected_inputs = if self.instrument { 0 } else { 1 };
        if num_ins != expected_inputs || num_outs != 1 || outputs.is_null() {
            return kResultFalse;
        }
        if !self.instrument && inputs.is_null() {
            return kResultFalse;
        }
        let input = if self.instrument {
            SpeakerArr::kStereo
        } else {
            // SAFETY: the input array holds the one arrangement its count declares.
            unsafe { *inputs }
        };
        // SAFETY: the output array holds the one arrangement its count declares.
        let output = unsafe { *outputs };
        if input == SpeakerArr::kStereo && output == SpeakerArr::kStereo {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getBusArrangement(
        &self,
        direction: BusDirection,
        index: int32,
        arrangement: *mut SpeakerArrangement,
    ) -> tresult {
        if !is_direction(direction)
            || index != 0
            || arrangement.is_null()
            || !self.has_audio_bus(direction)
        {
            return kInvalidArgument;
        }
        // SAFETY: `arrangement` is a valid out parameter.
        unsafe { *arrangement = SpeakerArr::kStereo };
        kResultOk
    }

    unsafe fn canProcessSampleSize(&self, symbolic_sample_size: int32) -> tresult {
        if symbolic_sample_size == SymbolicSampleSizes_::kSample32 as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getLatencySamples(&self) -> uint32 {
        if self.instrument {
            return 0;
        }
        LATENCY_FRAMES as uint32
    }

    unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
        if setup.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: the host passes a live setup for this call.
        let setup = unsafe { &*setup };
        if setup.symbolicSampleSize != SymbolicSampleSizes_::kSample32 as int32 {
            return kResultFalse;
        }
        self.echo.record_configured_mode(setup.processMode);
        kResultOk
    }

    unsafe fn setProcessing(&self, state: TBool) -> tresult {
        if state != 0 && self.refuses_to_start_processing {
            return kResultFalse;
        }
        if state != 0 && self.refusing_first_start.swap(false, Ordering::Relaxed) {
            return kResultFalse;
        }
        if state != 0 && self.start_refusals_left.load(Ordering::Relaxed) > 0 {
            self.start_refusals_left.fetch_sub(1, Ordering::Relaxed);
            return kResultFalse;
        }
        if state != 0
            && self.refuses_alternate_starts
            && self
                .start_requests
                .fetch_add(1, Ordering::Relaxed)
                .is_multiple_of(2)
        {
            return kResultFalse;
        }
        if self.controller_defers_to_processor {
            // `AudioEffect::setProcessing`'s own answer in the SDK.
            return kNotImplemented;
        }
        kResultOk
    }

    /// Render the block, applying each `Gain` point on the sample its
    /// `sampleOffset` names. Allocation- and lock-free: pointer arithmetic over
    /// host-owned buffers only.
    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: the host passes a live `ProcessData` for this call.
        let data = unsafe { &*data };
        if self.process_calls.this_call_fails() {
            return kResultFalse;
        }
        self.echo.record_block_mode(data.processMode);
        // SAFETY: every pointer inside `data` is valid for this call.
        let mut gain_points = unsafe { read_parameter_changes(data) };
        if self.instrument {
            // SAFETY: as above.
            unsafe { render_notes(&self.echo, &self.voice, &mut gain_points, data) };
        } else {
            // SAFETY: as above.
            unsafe { render_block(&self.echo, &mut gain_points, data) };
        }
        // A block with no bus to render — a parameter flush — still ends on
        // its last point.
        gain_points.apply_all(&self.echo);
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        if self.instrument {
            return 0;
        }
        ECHO_FRAMES as uint32
    }
}

/// Collect every `Gain` point of the block, each at its own `sampleOffset`.
///
/// # Safety
/// `data.inputParameterChanges`, when non-null, must be live for this call.
unsafe fn read_parameter_changes(data: &ProcessData) -> GainPoints {
    let mut gain_points = GainPoints::new();
    // SAFETY: the caller guarantees the list is live.
    let Some(changes) = (unsafe { ComRef::from_raw(data.inputParameterChanges) }) else {
        return gain_points;
    };
    // SAFETY: the list is live for this call.
    let parameter_count = unsafe { changes.getParameterCount() };
    for index in 0..parameter_count {
        // SAFETY: the list is live for this call.
        let queue_pointer = unsafe { changes.getParameterData(index) };
        // SAFETY: a queue the live list hands out is live for this call.
        let Some(queue) = (unsafe { ComRef::from_raw(queue_pointer) }) else {
            continue;
        };
        // SAFETY: the queue is live for this call.
        if unsafe { queue.getParameterId() } != GAIN_PARAM_ID {
            continue;
        }
        // SAFETY: the queue is live for this call.
        let points = unsafe { queue.getPointCount() };
        for point in 0..points {
            let mut offset = 0;
            let mut value = 0.0;
            // SAFETY: the queue is live and the out-pointers are local.
            let read = unsafe { queue.getPoint(point, &mut offset, &mut value) };
            if read == kResultOk {
                gain_points.push(offset.max(0) as u32, value);
            }
        }
    }
    gain_points
}

/// # Safety
/// The bus arrays `data` names must be valid for its `numSamples`.
unsafe fn render_block(echo: &Echo, gain_points: &mut GainPoints, data: &ProcessData) {
    if data.numOutputs < 1 || data.outputs.is_null() {
        return;
    }
    // SAFETY: the caller guarantees the output bus array is valid.
    let output = unsafe { &*data.outputs };
    // SAFETY: reading the union's 32-bit arm, which is what this plugin
    // accepted in `canProcessSampleSize`.
    let out_channels = unsafe { output.__field0.channelBuffers32 };
    if out_channels.is_null() || (output.numChannels as usize) < CHANNELS {
        return;
    }
    let in_channels = if data.numInputs < 1 || data.inputs.is_null() {
        ptr::null_mut()
    } else {
        // SAFETY: as above, for the input bus array.
        let input = unsafe { &*data.inputs };
        if (input.numChannels as usize) < CHANNELS {
            ptr::null_mut()
        } else {
            // SAFETY: as above.
            unsafe { input.__field0.channelBuffers32 }
        }
    };

    for frame in 0..data.numSamples.max(0) as usize {
        let mut sample_in = [0.0; CHANNELS];
        if !in_channels.is_null() {
            for (channel, sample) in sample_in.iter_mut().enumerate() {
                // SAFETY: `channel < CHANNELS <= numChannels`, so the entry is
                // inside the channel table.
                let entry = unsafe { in_channels.add(channel) };
                // SAFETY: `entry` is a table slot, as above.
                let channel_buffer = unsafe { *entry };
                // SAFETY: `frame < numSamples`.
                let source = unsafe { channel_buffer.add(frame) };
                // SAFETY: `source` is inside the channel buffer, as above.
                *sample = unsafe { *source };
            }
        }
        gain_points.apply_due(echo, frame as u32);
        let sample_out = echo.next_frame(sample_in);
        for (channel, sample) in sample_out.iter().enumerate() {
            // SAFETY: as above, for the output bus.
            let entry = unsafe { out_channels.add(channel) };
            // SAFETY: `entry` is a table slot, as above.
            let channel_buffer = unsafe { *entry };
            // SAFETY: `frame < numSamples`, as above.
            let target = unsafe { channel_buffer.add(frame) };
            // SAFETY: `target` is inside the output channel buffer.
            unsafe { *target = *sample };
        }
    }
}

/// Render the block of the instrument class: the voice's level in both
/// channels, each note applied on the sample its event names.
///
/// # Safety
/// `data.inputEvents`, when non-null, must be live for this call and the output
/// bus array `data` names must be valid for its `numSamples`.
unsafe fn render_notes(
    echo: &Echo,
    voice: &NoteVoice,
    gain_points: &mut GainPoints,
    data: &ProcessData,
) {
    if data.numOutputs < 1 || data.outputs.is_null() {
        return;
    }
    // SAFETY: the caller guarantees the output bus array is valid.
    let output = unsafe { &*data.outputs };
    // SAFETY: reading the union's 32-bit arm, which is what this plugin
    // accepted in `canProcessSampleSize`.
    let out_channels = unsafe { output.__field0.channelBuffers32 };
    if out_channels.is_null() || (output.numChannels as usize) < CHANNELS {
        return;
    }
    // SAFETY: the caller guarantees the list is live, or null.
    let events = unsafe { ComRef::from_raw(data.inputEvents) };
    // SAFETY: the list is live for this call.
    let count = events.map_or(0, |events| unsafe { events.getEventCount() });
    let mut next_event = 0;
    // SAFETY: `Event` is a plain `repr(C)` POD for which zero is valid.
    let mut event: Event = unsafe { std::mem::zeroed() };
    let mut pending = false;
    for frame in 0..data.numSamples.max(0) {
        gain_points.apply_due(echo, frame as u32);
        while next_event < count || pending {
            if !pending {
                let Some(events) = events else { break };
                // SAFETY: `next_event` is below the list's own count and
                // `event` is a local out parameter.
                if unsafe { events.getEvent(next_event, &mut event) } != kResultOk {
                    next_event += 1;
                    continue;
                }
                next_event += 1;
                pending = true;
            }
            if event.sampleOffset > frame {
                break;
            }
            pending = false;
            if event.r#type == EventTypes_::kNoteOnEvent as u16 {
                // SAFETY: the type tag says the note-on arm is the live one.
                let note = unsafe { event.__field0.noteOn };
                voice.note_on(note.pitch, note.velocity);
            } else if event.r#type == EventTypes_::kNoteOffEvent as u16 {
                // SAFETY: the type tag says the note-off arm is the live one.
                let note = unsafe { event.__field0.noteOff };
                voice.note_off(note.pitch);
            }
        }
        let level = voice.level(echo.gain() as f32);
        for channel in 0..CHANNELS {
            // SAFETY: `channel < CHANNELS <= numChannels`, inside the channel table.
            let entry = unsafe { out_channels.add(channel) };
            // SAFETY: `entry` is a table slot, as above.
            let channel_buffer = unsafe { *entry };
            // SAFETY: `frame < numSamples`.
            let target = unsafe { channel_buffer.add(frame as usize) };
            // SAFETY: `target` is inside the output channel buffer.
            unsafe { *target = level };
        }
    }
}
