//! VST3 audio processing and parameter/event output helpers for the emitter fixture.

use vst3::ComRef;
use vst3::Steinberg::Vst::{
    BusDirection, Event, Event_::EventTypes_, IAudioProcessorTrait, IEventListTrait,
    IParamValueQueueTrait, IParameterChanges, IParameterChangesTrait, ParamID, ParamValue,
    ProcessData, ProcessSetup, SpeakerArr, SpeakerArrangement, SymbolicSampleSizes_,
};
use vst3::Steinberg::{int32, kInvalidArgument, kResultFalse, kResultOk, tresult, uint32, TBool};

use super::{
    held_as_f32, is_direction, Emitter, ABOVE_RANGE_PARAM_ID, BELOW_RANGE_PARAM_ID,
    CHANNEL_NOTES_PARAM_ID, DRIVE_CEILING, DRIVE_MARKER_PITCH, DRIVE_PARAM_ID, EMITTED_DELAY_FRAMES,
    EMITTED_TRANSPOSE, EMPTY_CLAIM_PARAM_ID, EXTRA_REPORTS_PARAM_ID, EXTRA_REPORT_BASE_ID,
    EXTRA_REPORT_COUNT, FLOOD_NOTES, FLOOD_PARAM_ID, MALFORMED_PARAM_ID, METER_PARAM_ID,
    MODULATED_PARAM_ID, QUIET_VELOCITY, REFUSED_REPORT, REFUSE_PARAM_ID, REMAPPED_PARAM_ID,
    WELL_FORMED_PITCH,
};

/// The last value one call's input list carries for `param_id`, if any.
///
/// # Safety
/// `changes` must be the live input list of the current `process` call.
unsafe fn last_written(
    changes: ComRef<'_, IParameterChanges>,
    param_id: ParamID,
) -> Option<ParamValue> {
    let mut written = None;
    // SAFETY: the list is live for this call.
    let count = unsafe { changes.getParameterCount() };
    for index in 0..count {
        // SAFETY: `index` is below the count the list reported.
        let queue = unsafe { changes.getParameterData(index) };
        // SAFETY: a queue pointer the list just handed out, live for the call.
        let Some(queue) = (unsafe { ComRef::from_raw(queue) }) else {
            continue;
        };
        // SAFETY: a live queue.
        if unsafe { queue.getParameterId() } != param_id {
            continue;
        }
        // SAFETY: a live queue.
        let points = unsafe { queue.getPointCount() };
        if points <= 0 {
            continue;
        }
        let (mut offset, mut value) = (0, 0.0);
        // SAFETY: `points - 1` is the last point; both out parameters are locals.
        let read = unsafe { queue.getPoint(points - 1, &mut offset, &mut value) };
        if read == kResultOk {
            written = Some(value);
        }
    }
    written
}

/// Claim an output queue for `id` and add no point to it.
///
/// # Safety
/// `changes` must be the live output list of the current `process` call.
unsafe fn claim_without_point(changes: ComRef<'_, IParameterChanges>, id: ParamID) {
    let mut index = 0;
    // SAFETY: the list is live; `id` and `index` are locals.
    unsafe { changes.addParameterData(&id, &mut index) };
}

/// Add one value at the head of the block to an output list.
///
/// # Safety
/// `changes` must be the live output list of the current `process` call.
unsafe fn report(changes: ComRef<'_, IParameterChanges>, id: ParamID, value: ParamValue) {
    let mut index = 0;
    // SAFETY: the list is live; `id` and `index` are locals.
    let queue = unsafe { changes.addParameterData(&id, &mut index) };
    // SAFETY: a queue pointer the list just handed out, live for the call.
    if let Some(queue) = unsafe { ComRef::from_raw(queue) } {
        // SAFETY: a live queue; `index` is a local.
        unsafe { queue.addPoint(0, value, &mut index) };
    }
}

/// Copy the main input to the main output and answer the input's peak.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn pass_audio(data: &ProcessData) -> f32 {
    if data.numSamples <= 0
        || data.numInputs < 1
        || data.numOutputs < 1
        || data.inputs.is_null()
        || data.outputs.is_null()
    {
        return 0.0;
    }
    let frames = data.numSamples as usize;
    // SAFETY: the input bus array holds `numInputs` entries.
    let input = unsafe { &*data.inputs };
    // SAFETY: the output bus array holds `numOutputs` entries.
    let output = unsafe { &*data.outputs };
    // SAFETY: the 32-bit arm, the only size this class accepts.
    let in_table = unsafe { input.__field0.channelBuffers32 };
    // SAFETY: as above, for the output bus.
    let out_table = unsafe { output.__field0.channelBuffers32 };
    if in_table.is_null() || out_table.is_null() {
        return 0.0;
    }
    let channels = input.numChannels.min(output.numChannels).max(0) as usize;
    let mut peak = 0.0f32;
    for channel in 0..channels {
        // SAFETY: `channel` is inside both channel tables.
        let in_slot = unsafe { in_table.add(channel) };
        // SAFETY: as above, for the output table.
        let out_slot = unsafe { out_table.add(channel) };
        // SAFETY: an initialised entry of the input table.
        let source = unsafe { *in_slot };
        // SAFETY: an initialised entry of the output table.
        let target = unsafe { *out_slot };
        if source.is_null() || target.is_null() {
            continue;
        }
        // SAFETY: the host's channel buffer holds `numSamples` frames.
        let source = unsafe { std::slice::from_raw_parts(source, frames) };
        // SAFETY: as above, for the output buffer.
        let target = unsafe { std::slice::from_raw_parts_mut(target, frames) };
        target.copy_from_slice(source);
        peak = source
            .iter()
            .fold(peak, |peak, sample| peak.max(sample.abs()));
    }
    peak
}

/// Emit one note-on, exactly as given, into the current call's output list.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_note(data: &ProcessData, pitch: i16, velocity: f32, sample_offset: int32) {
    // SAFETY: forwarded from the caller.
    unsafe { emit_note_on_channel(data, 0, pitch, velocity, sample_offset) };
}

/// [`emit_note`] on the given channel, valid or not.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_note_on_channel(
    data: &ProcessData,
    channel: i16,
    pitch: i16,
    velocity: f32,
    sample_offset: int32,
) {
    // SAFETY: the output list is live for this call, or null.
    let Some(outputs) = (unsafe { ComRef::from_raw(data.outputEvents) }) else {
        return;
    };
    // SAFETY: `Event` is plain C data; zero is valid for every arm.
    let mut event: Event = unsafe { std::mem::zeroed() };
    event.r#type = EventTypes_::kNoteOnEvent as u16;
    event.sampleOffset = sample_offset;
    event.__field0.noteOn.channel = channel;
    event.__field0.noteOn.pitch = pitch;
    event.__field0.noteOn.velocity = velocity;
    // SAFETY: a live list; `event` is a local the host copies.
    unsafe { outputs.addEvent(&mut event) };
}

/// Emit the note-on that marks a `Drive` write.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_drive_marker(data: &ProcessData) {
    // SAFETY: forwarded from the caller.
    unsafe { emit_note(data, DRIVE_MARKER_PITCH, 1.0, 0) };
}

/// Emit one note of every malformed shape, then the well-formed ones.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_malformed_notes(data: &ProcessData) {
    let past_block = data.numSamples.max(1);
    let notes = [
        (WELL_FORMED_PITCH, f32::NAN, 0),
        (WELL_FORMED_PITCH, f32::INFINITY, 0),
        (128, 1.0, 0),
        (-1, 1.0, 0),
        (WELL_FORMED_PITCH, 1.0, past_block),
        (WELL_FORMED_PITCH, 1.0, -1),
        (WELL_FORMED_PITCH, QUIET_VELOCITY, 0),
        (WELL_FORMED_PITCH, 1.0, past_block - 1),
    ];
    for (pitch, velocity, sample_offset) in notes {
        // SAFETY: forwarded from the caller.
        unsafe { emit_note(data, pitch, velocity, sample_offset) };
    }
}

/// Emit [`FLOOD_NOTES`] note-ons at frame 0.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_flood(data: &ProcessData) {
    for _ in 0..FLOOD_NOTES {
        // SAFETY: forwarded from the caller.
        unsafe { emit_note(data, DRIVE_MARKER_PITCH, 1.0, 0) };
    }
}

/// Emit every note of the input list an octave up and a frame later.
///
/// # Safety
/// `data` must be the live `ProcessData` of the current call.
unsafe fn emit_notes(data: &ProcessData) {
    // SAFETY: the input list is live for this call, or null.
    let Some(inputs) = (unsafe { ComRef::from_raw(data.inputEvents) }) else {
        return;
    };
    // SAFETY: the output list is live for this call, or null.
    let Some(outputs) = (unsafe { ComRef::from_raw(data.outputEvents) }) else {
        return;
    };
    // SAFETY: a live list.
    let count = unsafe { inputs.getEventCount() };
    for index in 0..count {
        // SAFETY: `Event` is plain C data; zero is valid for every arm.
        let mut event: Event = unsafe { std::mem::zeroed() };
        // SAFETY: `index` is below the count; `event` is a local.
        if unsafe { inputs.getEvent(index, &mut event) } != kResultOk {
            continue;
        }
        if event.r#type == EventTypes_::kNoteOnEvent as u16 {
            // SAFETY: the type tag names the `noteOn` arm.
            unsafe { event.__field0.noteOn.pitch += EMITTED_TRANSPOSE };
        } else if event.r#type == EventTypes_::kNoteOffEvent as u16 {
            // SAFETY: the type tag names the `noteOff` arm.
            unsafe { event.__field0.noteOff.pitch += EMITTED_TRANSPOSE };
        } else {
            continue;
        }
        event.sampleOffset += EMITTED_DELAY_FRAMES;
        // SAFETY: a live list; `event` is a local the host copies.
        unsafe { outputs.addEvent(&mut event) };
    }
}

impl IAudioProcessorTrait for Emitter {
    unsafe fn setBusArrangements(
        &self,
        inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        if num_ins != 1 || num_outs != 1 || inputs.is_null() || outputs.is_null() {
            return kResultFalse;
        }
        // SAFETY: the input array holds the one arrangement its count declares.
        let input = unsafe { *inputs };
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
        if !is_direction(direction) || index != 0 || arrangement.is_null() {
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
        0
    }

    unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
        if setup.is_null() {
            kInvalidArgument
        } else {
            kResultOk
        }
    }

    unsafe fn setProcessing(&self, _state: TBool) -> tresult {
        kResultOk
    }

    /// Allocation- and lock-free.
    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: the host passes a live `ProcessData` for this call.
        let data = unsafe { &*data };

        // SAFETY: the input list is live for this call, or null.
        let inputs = unsafe { ComRef::from_raw(data.inputParameterChanges) };
        // SAFETY: the current call's live input list.
        let written = inputs.and_then(|changes| unsafe { last_written(changes, DRIVE_PARAM_ID) });
        // SAFETY: as above.
        let refuse = inputs.and_then(|changes| unsafe { last_written(changes, REFUSE_PARAM_ID) });
        // SAFETY: as above.
        let flood = inputs.and_then(|changes| unsafe { last_written(changes, FLOOD_PARAM_ID) });
        // SAFETY: as above.
        let malformed =
            inputs.and_then(|changes| unsafe { last_written(changes, MALFORMED_PARAM_ID) });
        if flood.is_some() {
            // SAFETY: the current call's live `ProcessData`.
            unsafe { emit_flood(data) };
        }
        if malformed.is_some() {
            // SAFETY: the current call's live `ProcessData`.
            unsafe { emit_malformed_notes(data) };
        }
        // SAFETY: as above.
        let extra =
            inputs.and_then(|changes| unsafe { last_written(changes, EXTRA_REPORTS_PARAM_ID) });
        // SAFETY: as above.
        let above =
            inputs.and_then(|changes| unsafe { last_written(changes, ABOVE_RANGE_PARAM_ID) });
        // SAFETY: as above.
        let below =
            inputs.and_then(|changes| unsafe { last_written(changes, BELOW_RANGE_PARAM_ID) });
        // SAFETY: as above.
        let channels =
            inputs.and_then(|changes| unsafe { last_written(changes, CHANNEL_NOTES_PARAM_ID) });
        // SAFETY: as above.
        let remapped =
            inputs.and_then(|changes| unsafe { last_written(changes, REMAPPED_PARAM_ID) });
        if channels.is_some() {
            for (pitch, channel) in [(1, 16), (2, -1), (3, 0), (4, 15)] {
                // SAFETY: the current call's live `ProcessData`.
                unsafe { emit_note_on_channel(data, channel, pitch, 1.0, 0) };
            }
        }
        if extra.is_some() {
            // SAFETY: the output list is live for this call, or null.
            if let Some(changes) = unsafe { ComRef::from_raw(data.outputParameterChanges) } {
                for index in 0..EXTRA_REPORT_COUNT {
                    // SAFETY: the current call's live output list.
                    unsafe { report(changes, EXTRA_REPORT_BASE_ID + index, 0.5) };
                }
            }
        }
        if refuse.is_some() {
            // SAFETY: the output list is live for this call, or null.
            if let Some(changes) = unsafe { ComRef::from_raw(data.outputParameterChanges) } {
                // SAFETY: the current call's live output list.
                unsafe { report(changes, MODULATED_PARAM_ID, REFUSED_REPORT) };
            }
            // SAFETY: the current call's live `ProcessData`.
            unsafe { emit_drive_marker(data) };
            // SAFETY: as above.
            unsafe { emit_notes(data) };
            return kResultFalse;
        }
        // SAFETY: the current call's live `ProcessData`.
        let peak = unsafe { pass_audio(data) };

        // SAFETY: the output list is live for this call, or null.
        if let Some(changes) = unsafe { ComRef::from_raw(data.outputParameterChanges) } {
            if let Some(value) = written.map(|value| value.min(DRIVE_CEILING)) {
                // SAFETY: the current call's live output list.
                unsafe { report(changes, DRIVE_PARAM_ID, held_as_f32(value)) };
                // SAFETY: as above.
                unsafe { report(changes, MODULATED_PARAM_ID, value * 0.5) };
                // SAFETY: as above.
                unsafe { claim_without_point(changes, EMPTY_CLAIM_PARAM_ID) };
            }
            // After the echo, so it replaces the point at the same offset.
            if above.is_some() {
                // SAFETY: the current call's live output list.
                unsafe { report(changes, DRIVE_PARAM_ID, 1.5) };
            }
            if below.is_some() {
                // SAFETY: the current call's live output list.
                unsafe { report(changes, DRIVE_PARAM_ID, -0.5) };
            }
            if let Some(value) = remapped {
                // SAFETY: the current call's live output list.
                unsafe { report(changes, MODULATED_PARAM_ID, value * 0.25) };
            }
            // SAFETY: as above.
            unsafe { report(changes, METER_PARAM_ID, f64::from(peak.min(1.0))) };
        }

        if written.is_some() {
            // SAFETY: the current call's live `ProcessData`.
            unsafe { emit_drive_marker(data) };
        }
        // SAFETY: the current call's live `ProcessData`.
        unsafe { emit_notes(data) };
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        0
    }
}
