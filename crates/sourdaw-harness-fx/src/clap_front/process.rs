//! CLAP audio processing and parameter/note event dispatch.

use crate::clap_gui::COMMAND_PARAM_ID;
use crate::echo::{Echo, GainPoints, CHANNELS};
use clap_sys::events::{
    clap_event_note, clap_event_param_value, clap_input_events, CLAP_CORE_EVENT_SPACE_ID,
    CLAP_EVENT_NOTE_OFF, CLAP_EVENT_NOTE_ON, CLAP_EVENT_PARAM_VALUE,
};
use clap_sys::plugin::clap_plugin;
use clap_sys::process::{
    clap_process, clap_process_status, CLAP_PROCESS_CONTINUE, CLAP_PROCESS_ERROR,
};
use std::mem::size_of;
use std::sync::atomic::Ordering;

use super::descriptors::{
    detector_row, AuxOutputOrder, ClapInstance, GAIN_PARAM_ID, LATENCY_SELECTION_PARAM_ID,
    ORIGINAL_INSTRUMENT_OUTPUT,
};
use super::instance_of;

/// Render the block, applying each parameter write on the sample its event's
/// `time` names. Allocation- and
/// lock-free — pointer arithmetic over host-owned buffers only — save for a
/// `Command` the editor class carries out (see [`crate::clap_gui`]).
pub(super) unsafe extern "C" fn process(
    plugin: *const clap_plugin,
    process: *const clap_process,
) -> clap_process_status {
    if process.is_null() {
        return CLAP_PROCESS_ERROR;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return CLAP_PROCESS_ERROR;
    };
    // SAFETY: `process` is valid for the duration of this call.
    let process = unsafe { &*process };
    if !super::ENTRY_ACTIVE.load(Ordering::Relaxed) {
        super::PROCESS_WHILE_DEINITED.fetch_add(1, Ordering::Relaxed);
    }
    instance.echo.record_block_frames(process.frames_count);
    if instance.process_calls.this_call_fails() {
        return CLAP_PROCESS_ERROR;
    }
    if instance.detector {
        // SAFETY: the host gives this class the bus tables it declared.
        return unsafe { render_detector(process, instance.reordered_detector_inputs) };
    }
    // SAFETY: `in_events` is valid for the duration of this call.
    let mut gain_points = unsafe { read_parameter_events(instance, process.in_events) };
    if instance.instrument {
        // SAFETY: the event list and bus tables are valid for this call.
        unsafe { render_notes(instance, &mut gain_points, process) };
    } else {
        // SAFETY: the bus tables are valid for the duration of this call.
        unsafe { render_block(&instance.echo, &mut gain_points, process) };
    }
    // A block with no bus to render still ends on its last point.
    gain_points.apply_all(&instance.echo);
    CLAP_PROCESS_CONTINUE
}

/// Collect the list's `Gain` points, each at its event's `time`, and carry out
/// any editor `Command` at once.
///
/// # Safety
/// `in_events`, when non-null, must be a live `clap_input_events`.
pub(super) unsafe fn read_parameter_events(
    instance: &ClapInstance,
    in_events: *const clap_input_events,
) -> GainPoints {
    let mut gain_points = GainPoints::new();
    if in_events.is_null() {
        return gain_points;
    }
    // SAFETY: the caller guarantees the list is live.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return gain_points;
    };
    // SAFETY: the list's own callbacks, called on the list they belong to.
    let count = unsafe { size(in_events) };
    for index in 0..count {
        // SAFETY: as above; `index` is below the list's own count.
        let header = unsafe { get(in_events, index) };
        if header.is_null() {
            continue;
        }
        // SAFETY: a non-null header the list handed out is readable.
        let header_ref = unsafe { &*header };
        if header_ref.space_id != CLAP_CORE_EVENT_SPACE_ID
            || header_ref.type_ != CLAP_EVENT_PARAM_VALUE
            || (header_ref.size as usize) < size_of::<clap_event_param_value>()
        {
            continue;
        }
        // SAFETY: a core-space param-value event of at least that size is a
        // `clap_event_param_value`.
        let event = unsafe { &*(header as *const clap_event_param_value) };
        if event.param_id == GAIN_PARAM_ID {
            gain_points.push(header_ref.time, event.value);
        } else if event.param_id == LATENCY_SELECTION_PARAM_ID && instance.variable_delay {
            instance.select_latency(event.value);
        } else if event.param_id == COMMAND_PARAM_ID {
            if let Some(gui) = instance.gui.as_ref() {
                gui.run_command(event.value);
            }
        }
    }
    gain_points
}

/// # Safety
/// The bus tables `process` names must be valid for its `frames_count`.
unsafe fn render_block(echo: &Echo, gain_points: &mut GainPoints, process: &clap_process) {
    if process.audio_outputs.is_null() || process.audio_outputs_count == 0 {
        return;
    }
    // SAFETY: the caller guarantees the output table is valid.
    let output = unsafe { &*process.audio_outputs };
    if output.data32.is_null() || (output.channel_count as usize) < CHANNELS {
        return;
    }
    let input = if process.audio_inputs.is_null() || process.audio_inputs_count == 0 {
        None
    } else {
        // SAFETY: the caller guarantees the input table is valid.
        Some(unsafe { &*process.audio_inputs })
    }
    .filter(|input| !input.data32.is_null() && input.channel_count as usize >= CHANNELS);

    for frame in 0..process.frames_count as usize {
        let mut sample_in = [0.0; CHANNELS];
        if let Some(input) = input {
            for (channel, sample) in sample_in.iter_mut().enumerate() {
                // SAFETY: `channel < CHANNELS <= channel_count`, so the entry
                // is inside the channel table.
                let entry = unsafe { input.data32.add(channel) };
                // SAFETY: `entry` is a table slot, as above.
                let channel_buffer = unsafe { *entry };
                // SAFETY: `frame < frames_count`.
                let source = unsafe { channel_buffer.add(frame) };
                // SAFETY: `source` is inside the channel buffer, as above.
                *sample = unsafe { *source };
            }
        }
        gain_points.apply_due(echo, frame as u32);
        let sample_out = echo.next_frame(sample_in);
        for (channel, sample) in sample_out.iter().enumerate() {
            // SAFETY: as above, for the output bus.
            let entry = unsafe { output.data32.add(channel) };
            // SAFETY: `entry` is a table slot, as above.
            let channel_buffer = unsafe { *entry };
            // SAFETY: `frame < frames_count`, as above.
            let target = unsafe { channel_buffer.add(frame) };
            // SAFETY: `target` is inside the output channel buffer.
            unsafe { *target = *sample };
        }
    }
}

/// Return the main channels at unity plus the independently weighted
/// alternate (left) and selected (right) detector inputs.
///
/// # Safety
/// The process bus tables and their frames are live for this call.
unsafe fn render_detector(process: &clap_process, reordered: bool) -> clap_process_status {
    if process.audio_inputs_count != 3 || process.audio_outputs_count != 1 {
        return CLAP_PROCESS_ERROR;
    }
    // SAFETY: this class declares three inputs and one output.
    let inputs = unsafe { std::slice::from_raw_parts(process.audio_inputs, 3) };
    // SAFETY: the host supplies the one output bus this class declares.
    let output = unsafe { &*process.audio_outputs };
    let frames = process.frames_count as usize;
    // SAFETY: the declared main input has two channels.
    let programme_channels = unsafe { std::slice::from_raw_parts(inputs[0].data32, 2) };
    // SAFETY: the declared main output has two channel pointers.
    let output_channels = unsafe { std::slice::from_raw_parts(output.data32, 2) };
    let alternate = detector_row(1, reordered);
    let selected = detector_row(2, reordered);
    for (channel, (detector, gain)) in [(&inputs[alternate], 2.0), (&inputs[selected], 4.0)]
        .into_iter()
        .enumerate()
    {
        // SAFETY: each detector bus declares one channel.
        let detector_channel = unsafe { *detector.data32 };
        // SAFETY: the host supplies `frames` in each programme channel.
        let programme = unsafe { std::slice::from_raw_parts(programme_channels[channel], frames) };
        // SAFETY: the detector bus is mono and its one channel holds `frames`.
        let detector = unsafe { std::slice::from_raw_parts(detector_channel, frames) };
        // SAFETY: the host supplies a distinct output scratch for these frames.
        let result = unsafe { std::slice::from_raw_parts_mut(output_channels[channel], frames) };
        for ((result, programme), detector) in result.iter_mut().zip(programme).zip(detector) {
            *result = *programme + gain * detector;
        }
    }
    CLAP_PROCESS_CONTINUE
}

/// Render the block of the instrument class: the voice's level in both
/// channels, each note applied on the sample its event names.
///
/// # Safety
/// The event list and the bus tables `process` names must be valid for its
/// `frames_count`.
unsafe fn render_notes(
    instance: &ClapInstance,
    gain_points: &mut GainPoints,
    process: &clap_process,
) {
    if process.audio_outputs.is_null() || process.audio_outputs_count == 0 {
        return;
    }
    // SAFETY: the caller guarantees the output table is valid.
    let outputs = unsafe {
        std::slice::from_raw_parts(process.audio_outputs, process.audio_outputs_count as usize)
    };
    let tags = instance.auxiliary_outputs.map_or(
        ORIGINAL_INSTRUMENT_OUTPUT.as_slice(),
        AuxOutputOrder::outputs,
    );
    let events = if process.in_events.is_null() {
        None
    } else {
        // SAFETY: the caller guarantees the list is live.
        Some(unsafe { &*process.in_events })
    };
    let (count, get) = match events.and_then(|events| Some((events.size?, events.get?))) {
        // SAFETY: the list's own callback, called on the list it belongs to.
        Some((size, get)) => (unsafe { size(process.in_events) }, Some(get)),
        None => (0, None),
    };
    let mut next_event = 0;
    for frame in 0..process.frames_count {
        gain_points.apply_due(&instance.echo, frame);
        while let Some(get) = get.filter(|_| next_event < count) {
            // SAFETY: as above; `next_event` is below the list's own count.
            let header = unsafe { get(process.in_events, next_event) };
            // SAFETY: a non-null header the list handed out is readable.
            let Some(header_ref) = (unsafe { header.as_ref() }) else {
                next_event += 1;
                continue;
            };
            if header_ref.time > frame {
                break;
            }
            next_event += 1;
            if header_ref.space_id != CLAP_CORE_EVENT_SPACE_ID
                || (header_ref.size as usize) < size_of::<clap_event_note>()
            {
                continue;
            }
            // SAFETY: a core-space note event of at least that size is a
            // `clap_event_note`.
            let note = unsafe { &*(header as *const clap_event_note) };
            match header_ref.type_ {
                CLAP_EVENT_NOTE_ON => {
                    instance.voice.note_on(note.key, note.velocity as f32);
                    instance.aux_phase.set(0);
                }
                CLAP_EVENT_NOTE_OFF => instance.voice.note_off(note.key),
                _ => {}
            }
        }
        let mut level = instance.voice.level(instance.echo.gain() as f32);
        if instance.auxiliary_outputs.is_some() {
            // A period co-prime to the callback block makes a repeated block audible.
            let phase = instance.aux_phase.get();
            instance
                .aux_phase
                .set(if phase == 112 { 0 } else { phase + 1 });
            if phase >= 56 {
                level = -level;
            }
        }
        for (output, (_, _, tag)) in outputs.iter().zip(tags) {
            if output.data32.is_null() || (output.channel_count as usize) < tag.len() {
                continue;
            }
            for (channel, factor) in tag.iter().enumerate() {
                // SAFETY: the checked output has all declared channel pointers.
                let channel_ptr = unsafe { output.data32.add(channel) };
                // SAFETY: the live CLAP output table owns this channel pointer.
                let samples = unsafe { *channel_ptr };
                // SAFETY: frame is below the frame count the output buffer holds.
                let sample = unsafe { samples.add(frame as usize) };
                // SAFETY: the host granted this output channel for the process block.
                unsafe { *sample = level * factor };
            }
        }
    }
}
