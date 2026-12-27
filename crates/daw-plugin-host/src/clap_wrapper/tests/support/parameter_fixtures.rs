//! Parameter name, text and step-ceiling fixtures.

use super::*;

pub(crate) unsafe extern "C" fn text_parameter_count(_plugin: *const clap_plugin) -> u32 {
    2
}

pub(crate) unsafe extern "C" fn text_parameter_info(
    _plugin: *const clap_plugin,
    index: u32,
    info: *mut clap_param_info,
) -> bool {
    if index > 1 || info.is_null() {
        return false;
    }
    // SAFETY: `clap_param_info` is integers, floats, char arrays and a raw
    // pointer, for all of which all-zero bytes are valid.
    let mut parameter: clap_param_info = unsafe { mem::zeroed() };
    // The stepped parameter's range is -2..2, so its step count (4) is the
    // span, which neither its maximum nor its minimum alone gives.
    let (id, name, flags, min_value, max_value) = if index == 0 {
        (
            21,
            b"Shape",
            CLAP_PARAM_IS_AUTOMATABLE
                | CLAP_PARAM_IS_STEPPED
                | CLAP_PARAM_IS_ENUM
                | CLAP_PARAM_IS_READONLY,
            -2.0,
            2.0,
        )
    } else {
        (22, b"Level", CLAP_PARAM_IS_AUTOMATABLE, 0.0, 1.0)
    };
    for (slot, byte) in parameter.name.iter_mut().zip(name) {
        *slot = *byte as std::os::raw::c_char;
    }
    parameter.id = id;
    parameter.flags = flags;
    parameter.min_value = min_value;
    parameter.max_value = max_value;
    // SAFETY: non-null (checked above); the host passes a live, writable out-param.
    unsafe { *info = parameter };
    true
}

pub(crate) unsafe extern "C" fn text_parameter_value(
    _plugin: *const clap_plugin,
    _id: u32,
    value: *mut f64,
) -> bool {
    // SAFETY: the host passes a live, writable out-param.
    unsafe { *value = 2.0 };
    true
}

/// Answers text for the stepped parameter; the other refuses, after writing
/// text anyway, so only the refusal itself can keep that text from the host.
pub(crate) unsafe extern "C" fn text_parameter_value_to_text(
    _plugin: *const clap_plugin,
    id: u32,
    value: f64,
    out_buffer: *mut std::os::raw::c_char,
    out_buffer_capacity: u32,
) -> bool {
    let text = if id == 21 {
        format!("Saw {value}\0")
    } else {
        format!("Refused {value}\0")
    };
    assert!(text.len() <= out_buffer_capacity as usize);
    for (offset, byte) in text.bytes().enumerate() {
        // SAFETY: `offset` is within the capacity the host passed (asserted above).
        let slot = unsafe { out_buffer.add(offset) };
        // SAFETY: `slot` points inside the host's writable buffer, per the bound above.
        unsafe { *slot = byte as std::os::raw::c_char };
    }
    id == 21
}

/// Calls `COUNTED_TEXT_PARAMETERS` has answered `value_to_text` for. Only
/// the test that enumerates through that table touches it.
pub(crate) static TEXT_PARAMETER_TEXT_CALLS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

pub(crate) unsafe extern "C" fn counted_text_parameter_value_to_text(
    plugin: *const clap_plugin,
    id: u32,
    value: f64,
    out_buffer: *mut std::os::raw::c_char,
    out_buffer_capacity: u32,
) -> bool {
    TEXT_PARAMETER_TEXT_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    // SAFETY: forwards the host's own arguments unchanged.
    unsafe { text_parameter_value_to_text(plugin, id, value, out_buffer, out_buffer_capacity) }
}

pub(crate) static COUNTED_TEXT_PARAMETERS: clap_plugin_params = clap_plugin_params {
    count: Some(text_parameter_count),
    get_info: Some(text_parameter_info),
    get_value: Some(text_parameter_value),
    value_to_text: Some(counted_text_parameter_value_to_text),
    text_to_value: None,
    flush: None,
};

pub(crate) static TEXT_PARAMETERS: clap_plugin_params = clap_plugin_params {
    count: Some(text_parameter_count),
    get_info: Some(text_parameter_info),
    get_value: Some(text_parameter_value),
    value_to_text: Some(text_parameter_value_to_text),
    text_to_value: None,
    flush: None,
};

pub(crate) fn stepped_info(min_value: f64, max_value: f64) -> clap_param_info {
    // SAFETY: `clap_param_info` is integers, floats, char arrays and a raw
    // pointer, for all of which all-zero bytes are valid.
    let mut info: clap_param_info = unsafe { mem::zeroed() };
    info.flags = CLAP_PARAM_IS_STEPPED;
    info.min_value = min_value;
    info.max_value = max_value;
    info
}

/// What the stub plugin should write into `out_events` on its next call.
/// Serialised by the lock below because the stub is a process-wide static.
pub(crate) static EMITTED_EVENTS: std::sync::Mutex<Vec<PluginParameterEvent>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) static EMIT_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// What `try_push` answered for each emitted event, in order.
pub(crate) static EMIT_ANSWERS: std::sync::Mutex<Vec<bool>> = std::sync::Mutex::new(Vec::new());

pub(crate) fn stage_emitted_events(events: Vec<PluginParameterEvent>) {
    *EMITTED_EVENTS.lock().unwrap() = events;
    EMIT_ANSWERS.lock().unwrap().clear();
}

pub(crate) fn emit_answers() -> Vec<bool> {
    EMIT_ANSWERS.lock().unwrap().clone()
}

/// Write the staged events onto a real CLAP output list, exactly as a plugin
/// would: one correctly sized struct per event, headed by its own header.
///
/// # Safety
/// `out_events` must point to a live `clap_output_events` whose `try_push` is
/// sound to call for the duration of this call — the list a host just handed.
pub(crate) unsafe fn emit_staged_events(out_events: *const clap_output_events) {
    // SAFETY: `out_events` is live (this fn's contract).
    let Some(try_push) = (unsafe { (*out_events).try_push }) else {
        return;
    };
    let staged = EMITTED_EVENTS.lock().unwrap().clone();
    let mut answers = Vec::with_capacity(staged.len());
    for event in staged {
        let accepted = match event.kind {
            PluginParameterEventKind::Value => {
                let value = param_value_event(event.param_id, event.value);
                // SAFETY: the list's own `try_push`, matched as `Some`, on the live
                // list, with a header heading a correctly sized stack event.
                unsafe { try_push(out_events, &value.header) }
            }
            PluginParameterEventKind::GestureBegin | PluginParameterEventKind::GestureEnd => {
                let gesture = gesture_event(
                    event.param_id,
                    matches!(event.kind, PluginParameterEventKind::GestureBegin),
                );
                // SAFETY: the list's own `try_push`, matched as `Some`, on the live
                // list, with a header heading a correctly sized stack event.
                unsafe { try_push(out_events, &gesture.header) }
            }
        };
        answers.push(accepted);
    }
    *EMIT_ANSWERS.lock().unwrap() = answers;
}

pub(crate) fn param_value_event(param_id: u32, value: f64) -> clap_event_param_value {
    clap_event_param_value {
        header: clap_event_header {
            size: mem::size_of::<clap_event_param_value>() as u32,
            time: 0,
            space_id: CLAP_CORE_EVENT_SPACE_ID,
            type_: CLAP_EVENT_PARAM_VALUE,
            flags: 0,
        },
        param_id,
        cookie: ptr::null_mut(),
        note_id: -1,
        port_index: -1,
        channel: -1,
        key: -1,
        value,
    }
}

pub(crate) fn gesture_event(param_id: u32, begin: bool) -> clap_event_param_gesture {
    clap_event_param_gesture {
        header: clap_event_header {
            size: mem::size_of::<clap_event_param_gesture>() as u32,
            time: 0,
            space_id: CLAP_CORE_EVENT_SPACE_ID,
            type_: if begin {
                CLAP_EVENT_PARAM_GESTURE_BEGIN
            } else {
                CLAP_EVENT_PARAM_GESTURE_END
            },
            flags: 0,
        },
        param_id,
    }
}

pub(crate) unsafe extern "C" fn stub_process_emitting(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct for the length of this call.
    let out_events = unsafe { (*process).out_events };
    // SAFETY: the host's live output list for this `process` call.
    unsafe { emit_staged_events(out_events) };
    CLAP_PROCESS_CONTINUE
}

pub(crate) unsafe extern "C" fn stub_params_flush_emitting(
    _plugin: *const clap_plugin,
    _in_events: *const clap_input_events,
    out_events: *const clap_output_events,
) {
    FLUSH_CALLS.fetch_add(1, Ordering::Relaxed);
    // SAFETY: the host's live output list for this `flush` call.
    unsafe { emit_staged_events(out_events) };
}

pub(crate) static FLUSH_CALLS: AtomicU32 = AtomicU32::new(0);

pub(crate) static EMITTING_PARAMS: clap_plugin_params = clap_plugin_params {
    count: None,
    get_info: None,
    get_value: None,
    value_to_text: None,
    text_to_value: None,
    flush: Some(stub_params_flush_emitting),
};

pub(crate) fn emitting_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_emitting);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

pub(crate) fn captured_events(wrapper: &ClapWrapper) -> Vec<PluginParameterEvent> {
    let mut events = Vec::new();
    wrapper.parameter_event_queue().drain(&mut events);
    events
}

/// A stub `process` that behaves like a wrapper-generated plugin: every
/// parameter value it is handed as an input event comes straight back as an
/// output event for the same id, followed by whatever the test staged.
pub(crate) unsafe extern "C" fn stub_process_echoing_inputs(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct for the length of this call.
    let in_events = unsafe { (*process).in_events };
    // SAFETY: as above — the live process struct.
    let out_events = unsafe { (*process).out_events };
    // SAFETY: the host's live input list for this `process` call.
    let size = unsafe { (*in_events).size };
    // SAFETY: as above — the live input list.
    let get = unsafe { (*in_events).get };
    // SAFETY: the host's live output list for this `process` call.
    let try_push = unsafe { (*out_events).try_push };
    let (Some(size), Some(get), Some(try_push)) = (size, get, try_push) else {
        return CLAP_PROCESS_ERROR;
    };
    // SAFETY: the list's own `size`, on the live list.
    let count = unsafe { size(in_events) };
    for index in 0..count {
        // SAFETY: the list's own `get`, on the live list, with `index < size`.
        let header = unsafe { get(in_events, index) };
        // SAFETY: a non-null header the host's list returned is live for the call.
        if header.is_null() || unsafe { (*header).type_ } != CLAP_EVENT_PARAM_VALUE {
            continue;
        }
        // SAFETY: a PARAM_VALUE header heads a `clap_event_param_value`.
        let input = unsafe { &*(header as *const clap_event_param_value) };
        let echo = param_value_event(input.param_id, input.value);
        // SAFETY: the list's own `try_push`, on the live list, with a header
        // heading a correctly sized stack event.
        unsafe { try_push(out_events, &echo.header) };
    }
    // SAFETY: the host's live output list for this `process` call.
    unsafe { emit_staged_events(out_events) };
    CLAP_PROCESS_CONTINUE
}

pub(crate) fn echoing_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_echoing_inputs);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// Whether the held-write stub below accepts `start_processing`. Its own
/// flag, read under `EMIT_TEST_LOCK`, so the processing tests' stub is not
/// shared across locks.
pub(crate) static HELD_WRITE_START_ACCEPTS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Every parameter value the held-write stub was handed on `process`, as
/// `(time, param_id, value)`, across every block since the last reset.
pub(crate) static RECEIVED_PARAMETER_VALUES: std::sync::Mutex<Vec<(u32, u32, f64)>> =
    std::sync::Mutex::new(Vec::new());

/// Recovered from a poisoned lock, so one failing case cannot turn the
/// next into a poison panic that hides its own result.
pub(crate) fn received_parameter_log() -> std::sync::MutexGuard<'static, Vec<(u32, u32, f64)>> {
    RECEIVED_PARAMETER_VALUES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn received_parameter_values() -> Vec<(u32, u32, f64)> {
    std::mem::take(&mut *received_parameter_log())
}

pub(crate) unsafe extern "C" fn stub_start_processing_once_accepted(
    _plugin: *const clap_plugin,
) -> bool {
    HELD_WRITE_START_ACCEPTS.load(Ordering::Relaxed)
}

/// Record every parameter value the plugin reads off its input list, then
/// behave like [`stub_process_echoing_inputs`].
pub(crate) unsafe extern "C" fn stub_process_recording_and_echoing_values(
    plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct for the length of this call.
    let in_events = unsafe { (*process).in_events };
    // SAFETY: and a live, non-null input event list inside it.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return CLAP_PROCESS_ERROR;
    };
    // SAFETY: the list's own `size`, on the live list.
    for index in 0..unsafe { size(events) } {
        // SAFETY: the list's own `get`, on the live list, with `index < size`.
        let header = unsafe { get(events, index) };
        // SAFETY: a non-null header the host's list returned is live for the call.
        if header.is_null() || unsafe { (*header).type_ } != CLAP_EVENT_PARAM_VALUE {
            continue;
        }
        // SAFETY: a PARAM_VALUE header heads a `clap_event_param_value`.
        let value = unsafe { &*(header as *const clap_event_param_value) };
        received_parameter_log().push((value.header.time, value.param_id, value.value));
    }
    // SAFETY: this function's own arguments, handed on unchanged.
    unsafe { stub_process_echoing_inputs(plugin, process) }
}

/// A plugin that refuses `start_processing` until the test lets it start.
pub(crate) fn start_refusing_recording_wrapper() -> ClapWrapper {
    start_refusing_recording_wrapper_over(stub_audio_layout())
}

pub(crate) fn start_refusing_recording_wrapper_over(layout: AudioBusLayout) -> ClapWrapper {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_once_accepted);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_recording_and_echoing_values);
    HELD_WRITE_START_ACCEPTS.store(false, Ordering::Relaxed);
    received_parameter_values();
    stub_wrapper_over(layout, Box::into_raw(Box::new(plugin)))
}
