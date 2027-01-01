//! CLAP extension vtables: note-ports, audio-ports, params, state, latency, tail, and render.

use crate::clap_gui::COMMAND_PARAM_ID;
use crate::echo::{ECHO_FRAMES, GAIN_DEFAULT, GAIN_MAX, GAIN_MIN, LATENCY_FRAMES};
use crate::state::CHUNK_BYTES;
use clap_sys::events::{clap_input_events, clap_output_events};
use clap_sys::ext::audio_ports::{
    clap_audio_port_info, clap_plugin_audio_ports, CLAP_AUDIO_PORT_IS_MAIN, CLAP_PORT_MONO,
    CLAP_PORT_STEREO,
};
use clap_sys::ext::latency::clap_plugin_latency;
use clap_sys::ext::note_ports::{
    clap_note_port_info, clap_plugin_note_ports, CLAP_NOTE_DIALECT_CLAP,
};
use clap_sys::ext::params::{
    clap_param_info, clap_plugin_params, CLAP_PARAM_IS_AUTOMATABLE, CLAP_PARAM_IS_STEPPED,
};
use clap_sys::ext::render::{clap_plugin_render, clap_plugin_render_mode, CLAP_RENDER_REALTIME};
use clap_sys::ext::state::clap_plugin_state;
use clap_sys::ext::tail::clap_plugin_tail;
use clap_sys::id::{clap_id, CLAP_INVALID_ID};
use clap_sys::plugin::clap_plugin;
use clap_sys::stream::{clap_istream, clap_ostream};
use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};
use std::ffi::{c_char, c_void};
use std::ptr;
use std::sync::atomic::Ordering;

use super::descriptors::{
    detector_row, CLAP_ALTERNATE_DETECTOR_PORT_ID, CLAP_DETECTOR_PORT_ID, GAIN_PARAM_ID,
    LATENCY_SELECTION_PARAM_ID,
};
use super::process::read_parameter_events;
use super::{gui_of, instance_of};

// ── clap.note-ports ─────────────────────────────────────────────────────

pub(super) static NOTE_PORTS: clap_plugin_note_ports = clap_plugin_note_ports {
    count: Some(note_port_count),
    get: Some(note_port_get),
};

/// One note input port, speaking the CLAP dialect this host's events are in.
unsafe extern "C" fn note_port_count(_plugin: *const clap_plugin, is_input: bool) -> u32 {
    u32::from(is_input)
}

unsafe extern "C" fn note_port_get(
    _plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_note_port_info,
) -> bool {
    if info.is_null() || index != 0 || !is_input {
        return false;
    }
    // SAFETY: `info` is a valid out parameter.
    unsafe {
        *info = clap_note_port_info {
            id: 0,
            supported_dialects: CLAP_NOTE_DIALECT_CLAP,
            preferred_dialect: CLAP_NOTE_DIALECT_CLAP,
            name: c_name(b"Notes\0"),
        }
    };
    true
}

// ── clap.audio-ports ────────────────────────────────────────────────────

pub(super) static AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
    count: Some(audio_port_count),
    get: Some(audio_port_get),
};

/// One stereo output; an effect has a stereo input as well, an instrument none.
unsafe extern "C" fn audio_port_count(plugin: *const clap_plugin, is_input: bool) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if is_input && instance.instrument => 0,
        Some(instance) if is_input && instance.detector => 3,
        Some(instance) if !is_input => instance
            .auxiliary_outputs
            .map_or(1, |order| order.outputs().len() as u32),
        _ => 1,
    }
}

unsafe extern "C" fn audio_port_get(
    plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_audio_port_info,
) -> bool {
    // SAFETY: the host passes the plugin it created.
    if info.is_null() || index >= unsafe { audio_port_count(plugin, is_input) } {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let reordered =
        unsafe { instance_of(plugin) }.is_some_and(|instance| instance.reordered_detector_inputs);
    let index = if is_input {
        detector_row(index as usize, reordered)
    } else {
        index as usize
    };
    // SAFETY: the host passes the plugin it created.
    let auxiliary = unsafe { instance_of(plugin) }.and_then(|i| i.auxiliary_outputs);
    let (id, label, flags, channels, port_type) = match (index, is_input, auxiliary) {
        (index, false, Some(order)) => {
            let (id, label, samples) = order.outputs()[index];
            let flags = if index == 0 {
                CLAP_AUDIO_PORT_IS_MAIN
            } else {
                0
            };
            (
                id,
                label,
                flags,
                samples.len() as u32,
                if samples.len() == 1 {
                    CLAP_PORT_MONO
                } else {
                    CLAP_PORT_STEREO
                },
            )
        }
        (0, true, _) => (
            0,
            b"Input\0".as_slice(),
            CLAP_AUDIO_PORT_IS_MAIN,
            2,
            CLAP_PORT_STEREO,
        ),
        (0, false, _) => (
            0,
            b"Output\0".as_slice(),
            CLAP_AUDIO_PORT_IS_MAIN,
            2,
            CLAP_PORT_STEREO,
        ),
        (1, true, _) => (
            CLAP_ALTERNATE_DETECTOR_PORT_ID,
            b"Alternate detector\0".as_slice(),
            0,
            1,
            CLAP_PORT_MONO,
        ),
        (2, true, _) => (
            CLAP_DETECTOR_PORT_ID,
            b"Detector\0".as_slice(),
            0,
            1,
            CLAP_PORT_MONO,
        ),
        _ => return false,
    };
    // SAFETY: `info` is a valid out parameter.
    unsafe {
        *info = clap_audio_port_info {
            id,
            name: c_name(label),
            flags,
            channel_count: channels,
            port_type: port_type.as_ptr(),
            in_place_pair: CLAP_INVALID_ID,
        }
    };
    true
}

fn c_name(label: &[u8]) -> [c_char; CLAP_NAME_SIZE] {
    let mut name = [0 as c_char; CLAP_NAME_SIZE];
    for (slot, byte) in name.iter_mut().zip(label.iter()) {
        *slot = *byte as c_char;
    }
    name
}

// ── clap.params ─────────────────────────────────────────────────────────

pub(super) static PARAMS: clap_plugin_params = clap_plugin_params {
    count: Some(param_count),
    get_info: Some(param_get_info),
    get_value: Some(param_get_value),
    value_to_text: Some(param_value_to_text),
    text_to_value: Some(param_text_to_value),
    flush: Some(param_flush),
};

unsafe extern "C" fn param_count(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.gui.is_some() || instance.variable_delay => 2,
        _ => 1,
    }
}

/// The highest `Command` value; `0` issues nothing.
const COMMAND_MAX: f64 = 5.0;

unsafe extern "C" fn param_get_info(
    plugin: *const clap_plugin,
    index: u32,
    info: *mut clap_param_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    let described = match index {
        0 => clap_param_info {
            id: GAIN_PARAM_ID as clap_id,
            flags: CLAP_PARAM_IS_AUTOMATABLE,
            cookie: ptr::null_mut(),
            name: c_name(b"Gain\0"),
            module: [0; CLAP_PATH_SIZE],
            min_value: GAIN_MIN,
            max_value: GAIN_MAX,
            default_value: GAIN_DEFAULT,
        },
        // SAFETY: the host passes the plugin it created.
        1 if unsafe { instance_of(plugin) }.is_some_and(|instance| instance.variable_delay) => {
            clap_param_info {
                id: LATENCY_SELECTION_PARAM_ID,
                flags: CLAP_PARAM_IS_STEPPED,
                cookie: ptr::null_mut(),
                name: c_name(b"Latency selection\0"),
                module: [0; CLAP_PATH_SIZE],
                min_value: 0.0,
                max_value: 1.0,
                default_value: 0.0,
            }
        }
        // SAFETY: the host passes the plugin it created.
        1 if unsafe { gui_of(plugin) }.is_some() => clap_param_info {
            id: COMMAND_PARAM_ID as clap_id,
            flags: CLAP_PARAM_IS_AUTOMATABLE,
            cookie: ptr::null_mut(),
            name: c_name(b"Command\0"),
            module: [0; CLAP_PATH_SIZE],
            min_value: 0.0,
            max_value: COMMAND_MAX,
            default_value: 0.0,
        },
        _ => return false,
    };
    // SAFETY: `info` is a valid out parameter.
    unsafe { *info = described };
    true
}

unsafe extern "C" fn param_get_value(
    plugin: *const clap_plugin,
    param_id: clap_id,
    out_value: *mut f64,
) -> bool {
    if out_value.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    let value = if param_id == GAIN_PARAM_ID {
        instance.echo.gain()
    } else if param_id == LATENCY_SELECTION_PARAM_ID && instance.variable_delay {
        if instance.long_delay_requested.load(Ordering::Relaxed) {
            1.0
        } else {
            0.0
        }
    } else if param_id == COMMAND_PARAM_ID && instance.gui.is_some() {
        0.0
    } else {
        return false;
    };
    // SAFETY: `out_value` is a valid out parameter.
    unsafe { *out_value = value };
    true
}

/// No display text: the host's tests read values, never their spelling.
unsafe extern "C" fn param_value_to_text(
    _plugin: *const clap_plugin,
    _param_id: clap_id,
    _value: f64,
    _out_buffer: *mut c_char,
    _out_buffer_capacity: u32,
) -> bool {
    false
}

unsafe extern "C" fn param_text_to_value(
    _plugin: *const clap_plugin,
    _param_id: clap_id,
    _param_value_text: *const c_char,
    _out_value: *mut f64,
) -> bool {
    false
}

/// `[active ? audio-thread : main-thread]`, never concurrent with `process`,
/// so it shares `process`'s allocation-free event reader.
unsafe extern "C" fn param_flush(
    plugin: *const clap_plugin,
    in_events: *const clap_input_events,
    _out_events: *const clap_output_events,
) {
    // SAFETY: the host passes the plugin it created.
    if let Some(instance) = unsafe { instance_of(plugin) } {
        // SAFETY: the host passes a live event list.
        unsafe { read_parameter_events(instance, in_events) }.apply_all(&instance.echo);
    }
}

// ── clap.state ──────────────────────────────────────────────────────────

pub(super) static STATE: clap_plugin_state = clap_plugin_state {
    save: Some(state_save),
    load: Some(state_load),
};

unsafe extern "C" fn state_save(plugin: *const clap_plugin, stream: *const clap_ostream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    // SAFETY: the host passes a live stream.
    let Some(write) = (unsafe { (*stream).write }) else {
        return false;
    };
    let mut chunk = instance.echo.save();
    if let Some(gui) = instance.gui.as_ref() {
        gui.append_record(&mut chunk);
    }
    let mut written = 0;
    while written < chunk.len() {
        let remaining = &chunk[written..];
        // SAFETY: `remaining` is valid for its length.
        let count = unsafe {
            write(
                stream,
                remaining.as_ptr() as *const c_void,
                remaining.len() as u64,
            )
        };
        if count <= 0 {
            return false;
        }
        written += count as usize;
    }
    true
}

unsafe extern "C" fn state_load(plugin: *const clap_plugin, stream: *const clap_istream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    // SAFETY: the host passes a live stream.
    let Some(read) = (unsafe { (*stream).read }) else {
        return false;
    };
    let mut chunk = [0u8; CHUNK_BYTES];
    let mut filled = 0;
    while filled < CHUNK_BYTES {
        let remaining = &mut chunk[filled..];
        // SAFETY: `remaining` is writable for its length.
        let count = unsafe {
            read(
                stream,
                remaining.as_mut_ptr() as *mut c_void,
                remaining.len() as u64,
            )
        };
        if count <= 0 {
            return false;
        }
        filled += count as usize;
    }
    instance.echo.load(&chunk)
}

// ── clap.latency, clap.tail ─────────────────────────────────────────────

pub(super) static LATENCY: clap_plugin_latency = clap_plugin_latency {
    get: Some(latency_get),
};

/// The instrument answers instantly: no latency and no tail.
unsafe extern "C" fn latency_get(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.instrument || instance.detector => 0,
        Some(instance) => instance.echo.latency_frames(),
        None => LATENCY_FRAMES as u32,
    }
}

pub(super) static TAIL: clap_plugin_tail = clap_plugin_tail {
    get: Some(tail_get),
};

unsafe extern "C" fn tail_get(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.instrument || instance.detector => 0,
        _ => ECHO_FRAMES as u32,
    }
}

// ── clap.render ─────────────────────────────────────────────────────────

pub(super) static RENDER: clap_plugin_render = clap_plugin_render {
    has_hard_realtime_requirement: Some(render_has_hard_realtime_requirement),
    set: Some(render_set),
};

unsafe extern "C" fn render_has_hard_realtime_requirement(plugin: *const clap_plugin) -> bool {
    // SAFETY: the host passes the plugin it created.
    unsafe { instance_of(plugin) }.is_some_and(|instance| instance.hard_realtime)
}

/// Record the mode the host chose. A class with a hard real-time requirement
/// accepts only real-time rendering, as the CLAP header says it must.
unsafe extern "C" fn render_set(plugin: *const clap_plugin, mode: clap_plugin_render_mode) -> bool {
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    if instance.hard_realtime && mode != CLAP_RENDER_REALTIME {
        return false;
    }
    instance.echo.record_configured_mode(mode);
    true
}
