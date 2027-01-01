//! Note event and note-port dialect fixtures.

use super::*;

pub(crate) fn host_note(
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    frame_offset: u32,
) -> HostMidiEvent {
    HostMidiEvent {
        note,
        velocity,
        channel,
        is_note_on,
        frame_offset,
        message: HostMidiMessage::Note,
    }
}

/// One entry a plugin's `process` read from the host's input event list,
/// in list order: the event type, the header's time, and the note key or
/// the parameter id it addresses.
pub(crate) type ReadEvent = (u16, u32, u32);

/// What the reading stub saw on its last `process` call. Serialised by the
/// lock below because tests run in parallel and this static is shared.
pub(crate) static READ_EVENTS: std::sync::Mutex<Vec<ReadEvent>> = std::sync::Mutex::new(Vec::new());

pub(crate) static EVENT_READ_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Read the whole input event list through the plugin-facing `size`/`get`
/// pair, the way a plugin does. An entry the list will not hand back is
/// recorded as type `u16::MAX`, so a short list cannot pass as a full one.
pub(crate) unsafe extern "C" fn stub_process_reading_events(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    let mut read = read_events();
    read.clear();
    // SAFETY: the host hands a live process struct for the length of this call.
    let in_events = unsafe { (*process).in_events };
    // SAFETY: and a live, non-null input event list inside it.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return CLAP_PROCESS_CONTINUE;
    };
    // SAFETY: the list's own `size`, matched as `Some`, on that live list.
    for index in 0..unsafe { size(events) } {
        // SAFETY: the list's own `get`, matched as `Some`, with `index < size`.
        let header = unsafe { get(events, index) };
        if header.is_null() {
            read.push((u16::MAX, 0, 0));
            continue;
        }
        // SAFETY: a non-null header `get` returns is live for this call.
        let type_ = unsafe { (*header).type_ };
        let addressed = match type_ {
            CLAP_EVENT_NOTE_ON | CLAP_EVENT_NOTE_OFF => {
                // SAFETY: a note-typed header heads a `clap_event_note`.
                (unsafe { (*(header as *const clap_event_note)).key }) as u32
            }
            // SAFETY: a param-value-typed header heads a `clap_event_param_value`.
            CLAP_EVENT_PARAM_VALUE => unsafe {
                (*(header as *const clap_event_param_value)).param_id
            },
            _ => u32::MAX,
        };
        // SAFETY: the same live header as above.
        let type_ = unsafe { (*header).type_ };
        // SAFETY: the same live header as above.
        let time = unsafe { (*header).time };
        read.push((type_, time, addressed));
    }
    CLAP_PROCESS_CONTINUE
}

/// The read log, recovered from a poisoned lock so one failing case cannot
/// turn the next into a poison panic that hides its own result.
pub(crate) fn read_events() -> std::sync::MutexGuard<'static, Vec<ReadEvent>> {
    READ_EVENTS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn event_read_test_guard() -> std::sync::MutexGuard<'static, ()> {
    EVENT_READ_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn event_reading_wrapper() -> ClapWrapper {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_reading_events);
    stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin)
}

/// A full engine block of notes: alternating on and off, each on its own
/// key and frame, so a dropped, reordered or re-stamped event is visible.
pub(crate) fn full_block_of_notes() -> Vec<HostMidiEvent> {
    (0..MAX_MIDI_EVENTS_PER_BLOCK as u32)
        .map(|index| host_note(index as u8, 100, 0, index % 2 == 0, index))
        .collect()
}

pub(crate) fn expected_notes(notes: &[HostMidiEvent]) -> Vec<ReadEvent> {
    notes
        .iter()
        .map(|note| {
            let type_ = if note.is_note_on {
                CLAP_EVENT_NOTE_ON
            } else {
                CLAP_EVENT_NOTE_OFF
            };
            (type_, note.frame_offset, u32::from(note.note))
        })
        .collect()
}

pub(crate) static NOTE_PORTS_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) unsafe extern "C" fn stub_note_port_count(
    _plugin: *const clap_plugin,
    is_input: bool,
) -> u32 {
    if is_input {
        1
    } else {
        0
    }
}

pub(crate) static NOTE_PORT_DIALECTS: AtomicU32 = AtomicU32::new(0);

pub(crate) unsafe extern "C" fn stub_note_port_get(
    _plugin: *const clap_plugin,
    _index: u32,
    _is_input: bool,
    info: *mut clap_note_port_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above); the host passes a live, writable out-param.
    unsafe {
        *info = clap_note_port_info {
            id: 0,
            supported_dialects: NOTE_PORT_DIALECTS.load(Ordering::Relaxed),
            preferred_dialect: 0,
            name: [0; clap_sys::string_sizes::CLAP_NAME_SIZE],
        }
    };
    true
}

pub(crate) static STUB_NOTE_PORTS: clap_plugin_note_ports = clap_plugin_note_ports {
    count: Some(stub_note_port_count),
    get: Some(stub_note_port_get),
};

pub(crate) unsafe extern "C" fn note_ports_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_NOTE_PORTS {
        return &raw const STUB_NOTE_PORTS as *const c_void;
    }
    ptr::null()
}

/// The dialects of each input note port the loaded fixture declares.
pub(crate) static DECLARED_NOTE_PORTS: std::sync::Mutex<Vec<u32>> =
    std::sync::Mutex::new(Vec::new());

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PortEvent {
    Note {
        type_: u16,
        time: u32,
        port: i16,
        channel: i16,
        key: i16,
    },
    Midi {
        time: u32,
        port: u16,
        data: [u8; 3],
    },
}

pub(crate) static PORT_EVENTS: std::sync::Mutex<Vec<PortEvent>> = std::sync::Mutex::new(Vec::new());

pub(crate) unsafe extern "C" fn declared_note_port_count(
    _plugin: *const clap_plugin,
    is_input: bool,
) -> u32 {
    if is_input {
        DECLARED_NOTE_PORTS.lock().unwrap().len() as u32
    } else {
        0
    }
}

pub(crate) unsafe extern "C" fn declared_note_port_get(
    _plugin: *const clap_plugin,
    index: u32,
    _is_input: bool,
    info: *mut clap_note_port_info,
) -> bool {
    let Some(dialects) = DECLARED_NOTE_PORTS
        .lock()
        .unwrap()
        .get(index as usize)
        .copied()
    else {
        return false;
    };
    // SAFETY: the host passes a live, writable out-param.
    unsafe {
        *info = clap_note_port_info {
            id: 100 + index,
            supported_dialects: dialects,
            preferred_dialect: 0,
            name: [0; clap_sys::string_sizes::CLAP_NAME_SIZE],
        }
    };
    true
}

pub(crate) static DECLARED_NOTE_PORTS_EXT: clap_plugin_note_ports = clap_plugin_note_ports {
    count: Some(declared_note_port_count),
    get: Some(declared_note_port_get),
};

pub(crate) unsafe extern "C" fn declared_ports_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_NOTE_PORTS {
        return &raw const DECLARED_NOTE_PORTS_EXT as *const c_void;
    }
    ptr::null()
}

pub(crate) unsafe extern "C" fn stub_process_reading_ports(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    let mut read = PORT_EVENTS.lock().unwrap();
    read.clear();
    // SAFETY: the host hands a live process struct.
    let in_events = unsafe { (*process).in_events };
    // SAFETY: and that struct's input list is live for the call.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return CLAP_PROCESS_CONTINUE;
    };
    // SAFETY: the list's own `size`, on the live list.
    for index in 0..unsafe { size(events) } {
        // SAFETY: the list's own `get`, with `index < size`.
        let header = unsafe { get(events, index) };
        // SAFETY: a header the list returned is live for the call.
        let type_ = unsafe { (*header).type_ };
        // SAFETY: the same live header.
        let time = unsafe { (*header).time };
        let event = if type_ == CLAP_EVENT_MIDI {
            // SAFETY: a MIDI-typed header heads a `clap_event_midi`.
            let midi = unsafe { *header.cast::<clap_sys::events::clap_event_midi>() };
            PortEvent::Midi {
                time,
                port: midi.port_index,
                data: midi.data,
            }
        } else {
            // SAFETY: the only other events sent here are keys.
            let note = unsafe { *header.cast::<clap_event_note>() };
            PortEvent::Note {
                type_,
                time,
                port: note.port_index,
                channel: note.channel,
                key: note.key,
            }
        };
        read.push(event);
    }
    CLAP_PROCESS_CONTINUE
}

pub(crate) unsafe extern "C" fn dialect_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const i8,
) -> *const clap_plugin {
    Box::into_raw(Box::new(clap_plugin {
        desc: ptr::null(),
        plugin_data: ptr::null_mut(),
        init: Some(dialect_plugin_init),
        destroy: Some(dialect_plugin_destroy),
        activate: Some(stub_activate),
        deactivate: Some(stub_deactivate),
        start_processing: Some(stub_start_processing),
        stop_processing: Some(stub_stop_processing),
        reset: None,
        process: Some(stub_process_reading_ports),
        get_extension: Some(declared_ports_get_extension),
        on_main_thread: None,
    }))
}

pub(crate) unsafe extern "C" fn dialect_plugin_init(_plugin: *const clap_plugin) -> bool {
    true
}

pub(crate) unsafe extern "C" fn dialect_plugin_destroy(plugin: *const clap_plugin) {
    // SAFETY: `plugin` came from `Box::into_raw` in `dialect_create_plugin`,
    // and the host calls `destroy` once per instance.
    drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
}

pub(crate) static DIALECT_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: None,
    get_plugin_descriptor: None,
    create_plugin: Some(dialect_create_plugin),
};

pub(crate) unsafe extern "C" fn dialect_get_factory(_factory_id: *const i8) -> *const c_void {
    &raw const DIALECT_FACTORY as *const c_void
}

pub(crate) static DIALECT_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: clap_sys::version::CLAP_VERSION,
    init: None,
    deinit: None,
    get_factory: Some(dialect_get_factory),
};

pub(crate) static DIALECT_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn dialect_guard() -> std::sync::MutexGuard<'static, ()> {
    DIALECT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Load a plugin declaring these input note ports. Hold [`dialect_guard`].
pub(crate) fn load_with_note_ports(dialects: &[u32]) -> ClapWrapper {
    *DECLARED_NOTE_PORTS.lock().unwrap() = dialects.to_vec();
    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const DIALECT_ENTRY,
            "org.sourdaw.test.note-dialects",
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .expect("a plugin with note input ports loads")
}

pub(crate) fn channel_message(message: HostMidiMessage, frame_offset: u32) -> HostMidiEvent {
    HostMidiEvent {
        message,
        ..host_note(0, 0, 0, false, frame_offset)
    }
}

/// A key, a control change, a pitch bend, channel pressure and a second
/// key, one frame apart.
pub(crate) fn keys_around_channel_messages() -> [HostMidiEvent; 5] {
    [
        host_note(60, 100, 0, true, 0),
        channel_message(
            HostMidiMessage::ControlChange {
                controller: 64,
                value: 127,
            },
            1,
        ),
        channel_message(HostMidiMessage::PitchBend { value: 9000 }, 2),
        channel_message(HostMidiMessage::ChannelPressure { value: 90 }, 3),
        host_note(60, 0, 0, false, 4),
    ]
}

pub(crate) fn events_received_with_note_ports(dialects: &[u32]) -> Vec<(u16, u32, i32)> {
    let _guard = dialect_guard();
    // A port that takes no MIDI raises the refusal hint.
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = load_with_note_ports(dialects);
    process_events(&mut wrapper, &keys_around_channel_messages(), &[]);
    PORT_EVENTS
        .lock()
        .unwrap()
        .iter()
        .map(|event| match *event {
            PortEvent::Note {
                type_, time, port, ..
            } => (type_, time, i32::from(port)),
            PortEvent::Midi { time, port, .. } => (CLAP_EVENT_MIDI, time, i32::from(port)),
        })
        .collect()
}

pub(crate) fn keys_only_on(port: i32) -> Vec<(u16, u32, i32)> {
    vec![
        (CLAP_EVENT_NOTE_ON, 0, port),
        (CLAP_EVENT_NOTE_OFF, 4, port),
    ]
}

pub(crate) fn everything_on(port: i32) -> Vec<(u16, u32, i32)> {
    vec![
        (CLAP_EVENT_NOTE_ON, 0, port),
        (CLAP_EVENT_MIDI, 1, port),
        (CLAP_EVENT_MIDI, 2, port),
        (CLAP_EVENT_MIDI, 3, port),
        (CLAP_EVENT_NOTE_OFF, 4, port),
    ]
}
