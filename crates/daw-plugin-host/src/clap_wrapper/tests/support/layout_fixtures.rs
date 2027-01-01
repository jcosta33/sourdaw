//! Declared audio buffer, auxiliary output and analyzer fixtures.

use super::*;

/// What the stub plugin's process saw in the buffer tables of one block.
#[derive(Clone, Copy, Default)]
pub(crate) struct CapturedBuffers {
    pub(crate) input_count: u32,
    pub(crate) output_count: u32,
    pub(crate) first_input_channels: u32,
    pub(crate) first_output_channels: u32,
    pub(crate) second_input_channels: u32,
}

pub(crate) static CAPTURED_BUFFERS: std::sync::Mutex<Option<CapturedBuffers>> =
    std::sync::Mutex::new(None);

pub(crate) static BUFFER_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Fills declared output channel `channel` with a constant so the engine's
/// copy-back can be observed, and records the buffer table shape.
pub(crate) unsafe extern "C" fn stub_process_buffer_capturing(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct, unwritten for this call.
    let process = unsafe { &*process };
    let captured = CapturedBuffers {
        input_count: process.audio_inputs_count,
        output_count: process.audio_outputs_count,
        first_input_channels: if process.audio_inputs_count > 0 {
            // SAFETY: a non-zero count means `audio_inputs` heads that many rows.
            unsafe { (*process.audio_inputs).channel_count }
        } else {
            0
        },
        first_output_channels: if process.audio_outputs_count > 0 {
            // SAFETY: a non-zero count means `audio_outputs` heads that many rows.
            unsafe { (*process.audio_outputs).channel_count }
        } else {
            0
        },
        second_input_channels: if process.audio_inputs_count > 1 {
            // SAFETY: a count above one means row 1 exists.
            let second = unsafe { process.audio_inputs.add(1) };
            // SAFETY: row 1 of the host's live input table.
            unsafe { (*second).channel_count }
        } else {
            0
        },
    };
    *CAPTURED_BUFFERS.lock().unwrap() = Some(captured);
    for buffer_index in 0..process.audio_outputs_count {
        // SAFETY: `buffer_index < audio_outputs_count`, the table's row count.
        let row = unsafe { process.audio_outputs.add(buffer_index as usize) };
        // SAFETY: a live row of the host's output table, which no one else touches
        // during `process`.
        let buffer = unsafe { &mut *row };
        for channel in 0..buffer.channel_count {
            // `data32` is an array of per-channel pointers; the samples
            // live behind each entry, exactly as a plugin reads them.
            // SAFETY: `channel < channel_count`, the row's pointer-array length.
            let channel_pointer = unsafe { buffer.data32.add(channel as usize) };
            // SAFETY: a live entry of that pointer array.
            let channel_data = unsafe { *channel_pointer };
            // SAFETY: each channel is `MAX_BUFFER >= frames_count` host-owned samples.
            let samples = unsafe {
                std::slice::from_raw_parts_mut(channel_data, process.frames_count as usize)
            };
            samples.fill((channel + 1) as f32);
        }
    }
    CLAP_PROCESS_CONTINUE
}

pub(crate) fn buffer_capturing_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_buffer_capturing);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

pub(crate) fn captured_buffers() -> CapturedBuffers {
    CAPTURED_BUFFERS
        .lock()
        .unwrap()
        .expect("stub plugin should have processed at least one block")
}

/// Records that the plugin processed, and fills every declared output
/// channel with its port-distinct constant.
pub(crate) unsafe extern "C" fn stub_process_port_distinct_output(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct, unwritten for this call.
    let process = unsafe { &*process };
    for buffer_index in 0..process.audio_outputs_count {
        // SAFETY: `buffer_index < audio_outputs_count`, the table's row count.
        let row = unsafe { process.audio_outputs.add(buffer_index as usize) };
        // SAFETY: a live row of the host's output table, which no one else touches
        // during `process`.
        let buffer = unsafe { &mut *row };
        for channel in 0..buffer.channel_count {
            // SAFETY: `channel < channel_count`, the row's pointer-array length.
            let channel_pointer = unsafe { buffer.data32.add(channel as usize) };
            // SAFETY: a live entry of that pointer array.
            let channel_data = unsafe { *channel_pointer };
            // SAFETY: each channel is `MAX_BUFFER >= frames_count` host-owned samples.
            let samples = unsafe {
                std::slice::from_raw_parts_mut(channel_data, process.frames_count as usize)
            };
            samples.fill(((buffer_index + 1) * 10 + channel) as f32);
        }
    }
    CLAP_PROCESS_CONTINUE
}

pub(crate) fn port_distinct_output_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_port_distinct_output);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// What the signal-inspecting stub saw, shared across the analyzer and
/// generator tests and serialised by `BUFFER_TEST_LOCK` like the other
/// capture statics.
pub(crate) static INSPECTED_SAW: std::sync::Mutex<Option<(f32, f32)>> = std::sync::Mutex::new(None);

pub(crate) static INSPECTED_PROCESS_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A plugin that inspects its input port's first frame and writes no audio
/// of its own, answering CONTINUE like a healthy plugin. The declared bus
/// layout makes it an input-only analyzer (`[2]` in, nothing out) or a
/// zero-input generator (nothing in, `[2]` out).
pub(crate) unsafe extern "C" fn stub_process_signal_inspecting(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    INSPECTED_PROCESS_CALLS.fetch_add(1, Ordering::Relaxed);
    // SAFETY: the host hands a live process struct, unwritten for this call.
    let process = unsafe { &*process };
    *CAPTURED_BUFFERS.lock().unwrap() = Some(CapturedBuffers {
        input_count: process.audio_inputs_count,
        output_count: process.audio_outputs_count,
        ..CapturedBuffers::default()
    });
    if process.audio_inputs_count > 0 {
        // SAFETY: a non-zero count means `audio_inputs` heads a live row.
        let buffer = unsafe { &*process.audio_inputs };
        if buffer.channel_count >= 2 {
            // SAFETY: the row's channel-pointer array has `channel_count >= 2` entries.
            let left_channel = unsafe { *buffer.data32 };
            // SAFETY: each channel holds at least one host-owned sample.
            let left = unsafe { *left_channel };
            // SAFETY: entry 1 exists, as `channel_count >= 2`.
            let right_pointer = unsafe { buffer.data32.add(1) };
            // SAFETY: a live entry of the pointer array.
            let right_channel = unsafe { *right_pointer };
            // SAFETY: each channel holds at least one host-owned sample.
            let right = unsafe { *right_channel };
            *INSPECTED_SAW.lock().unwrap() = Some((left, right));
        }
    }
    CLAP_PROCESS_CONTINUE
}

pub(crate) fn signal_inspecting_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_signal_inspecting);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// A plugin's port description, answering the runtime's audio-ports query
/// with an asymmetric layout: stereo programme and mono detector inputs,
/// and a mono main output followed by two auxiliary outputs with a duplicate ID.
pub(crate) unsafe extern "C" fn stub_audio_port_count(
    _plugin: *const clap_plugin,
    is_input: bool,
) -> u32 {
    if is_input {
        2
    } else {
        3
    }
}

pub(crate) unsafe extern "C" fn stub_audio_port_get(
    _plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_audio_port_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    let (id, label, channel_count): (u32, &[u8], u32) = match (is_input, index) {
        (true, 0) => (91, b"Main In", 2),
        (true, 1) => (42, b"Detector", 1),
        (false, 0) => (91, b"Main Out", 1),
        (false, 1) => (28, b"First Aux", 2),
        (false, 2) => (28, b"Second Aux", 1),
        _ => return false,
    };
    let mut name = [0; clap_sys::string_sizes::CLAP_NAME_SIZE];
    for (slot, byte) in name.iter_mut().zip(label) {
        *slot = *byte as std::os::raw::c_char;
    }
    // SAFETY: non-null (checked above); the host passes a live, writable out-param.
    unsafe {
        *info = clap_audio_port_info {
            id,
            name,
            flags: if index == 0 {
                CLAP_AUDIO_PORT_IS_MAIN
            } else {
                0
            },
            channel_count,
            port_type: ptr::null(),
            in_place_pair: clap_sys::id::CLAP_INVALID_ID,
        }
    };
    true
}

pub(crate) static DECLARED_AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
    count: Some(stub_audio_port_count),
    get: Some(stub_audio_port_get),
};

pub(crate) unsafe extern "C" fn audio_ports_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_AUDIO_PORTS {
        return &raw const DECLARED_AUDIO_PORTS as *const c_void;
    }
    ptr::null()
}

pub(crate) unsafe extern "C" fn malformed_audio_port_get(
    plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_audio_port_info,
) -> bool {
    // SAFETY: the fixture receives the same out-parameter as the ordinary descriptor callback.
    if !unsafe { stub_audio_port_get(plugin, index, is_input, info) } {
        return false;
    }
    // SAFETY: the ordinary descriptor callback just initialized this non-null parameter.
    unsafe {
        (*info).flags = if is_input && index == 1 {
            CLAP_AUDIO_PORT_IS_MAIN
        } else {
            0
        };
    }
    true
}

pub(crate) unsafe extern "C" fn malformed_audio_ports_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
        count: Some(stub_audio_port_count),
        get: Some(malformed_audio_port_get),
    };
    // SAFETY: the host only queries with a NUL-terminated CLAP extension ID.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_AUDIO_PORTS {
        return &raw const PORTS as *const c_void;
    }
    ptr::null()
}

/// The first sample each declared input channel carried on the last block,
/// in declaration order — what a plugin's detector on any port actually
/// saw.
pub(crate) static SAMPLED_INPUT_CHANNELS: std::sync::Mutex<Vec<f32>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) unsafe extern "C" fn stub_process_input_sampling(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    let mut sampled = SAMPLED_INPUT_CHANNELS.lock().unwrap();
    sampled.clear();
    // SAFETY: the host hands a live process struct for the length of this call.
    for buffer_index in 0..unsafe { (*process).audio_inputs_count } {
        // SAFETY: as above.
        let inputs = unsafe { (*process).audio_inputs };
        // SAFETY: `buffer_index < audio_inputs_count`, the table's row count.
        let buffer = unsafe { inputs.add(buffer_index as usize) };
        // SAFETY: a live row of the host's input table.
        for channel in 0..unsafe { (*buffer).channel_count } {
            // SAFETY: the same live row.
            let channels = unsafe { (*buffer).data32 };
            // SAFETY: `channel < channel_count`, the pointer array's length.
            let channel_pointer = unsafe { channels.add(channel as usize) };
            // SAFETY: a live entry of that pointer array.
            let channel_data = unsafe { *channel_pointer };
            // SAFETY: each channel holds at least one host-owned sample.
            sampled.push(unsafe { *channel_data });
        }
    }
    // Keep the output write the other stubs perform, so the block still
    // carries observable audio.
    // SAFETY: forwards the same live process struct the host handed this call.
    unsafe { stub_process_buffer_capturing(_plugin, process) };
    // SAFETY: the same live process struct lets the test distinguish output ports.
    unsafe { stub_process_port_distinct_output(_plugin, process) }
}

pub(crate) fn input_sampling_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_input_sampling);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}
