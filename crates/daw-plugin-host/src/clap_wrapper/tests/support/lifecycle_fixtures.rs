//! Entry lifecycle and offline render-mode fixtures.

use super::*;

pub(crate) static ENTRY_LIFECYCLE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Every entry- and plugin-level lifecycle call the fakes below record, in
/// order. A Mutex<Vec<_>> rather than counters because the claim under
/// test is ordering, not just occurrence.
pub(crate) static ENTRY_LIFECYCLE_CALLS: std::sync::Mutex<Vec<&'static str>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) fn clear_entry_lifecycle() {
    ENTRY_LIFECYCLE_CALLS.lock().unwrap().clear();
}

pub(crate) fn entry_lifecycle() -> Vec<&'static str> {
    ENTRY_LIFECYCLE_CALLS.lock().unwrap().clone()
}

pub(crate) fn record_lifecycle_call(call: &'static str) {
    ENTRY_LIFECYCLE_CALLS.lock().unwrap().push(call);
}

pub(crate) unsafe extern "C" fn recording_entry_deinit() {
    record_lifecycle_call("entry_deinit");
}

pub(crate) unsafe extern "C" fn recording_get_factory(_factory_id: *const i8) -> *const c_void {
    &raw const RECORDING_FACTORY as *const c_void
}

pub(crate) unsafe extern "C" fn null_get_factory(_factory_id: *const i8) -> *const c_void {
    ptr::null()
}

pub(crate) unsafe extern "C" fn failing_get_factory(_factory_id: *const i8) -> *const c_void {
    &raw const FAILING_PLUGIN_FACTORY as *const c_void
}

pub(crate) unsafe extern "C" fn recording_plugin_init(_plugin: *const clap_plugin) -> bool {
    record_lifecycle_call("plugin_init");
    true
}

pub(crate) unsafe extern "C" fn failing_plugin_init(_plugin: *const clap_plugin) -> bool {
    false
}

pub(crate) unsafe extern "C" fn recording_plugin_activate(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames: u32,
    _max_frames: u32,
) -> bool {
    record_lifecycle_call("plugin_activate");
    true
}

pub(crate) unsafe extern "C" fn recording_plugin_deactivate(_plugin: *const clap_plugin) {
    record_lifecycle_call("plugin_deactivate");
}

pub(crate) unsafe extern "C" fn recording_plugin_destroy(plugin: *const clap_plugin) {
    record_lifecycle_call("plugin_destroy");
    // Reclaim the instance memory create_plugin leaked, exactly as a real
    // plugin's destroy frees what create_plugin allocated.
    // SAFETY: `plugin` came from `Box::into_raw` in a recording `create_plugin`,
    // and the host calls `destroy` once per instance.
    drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
}

/// A fresh recording plugin per create call — two instances of one entry
/// must never share one clap_plugin.
pub(crate) unsafe extern "C" fn recording_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const i8,
) -> *const clap_plugin {
    Box::into_raw(Box::new(clap_plugin {
        desc: ptr::null(),
        plugin_data: ptr::null_mut(),
        init: Some(recording_plugin_init),
        destroy: Some(recording_plugin_destroy),
        activate: Some(recording_plugin_activate),
        deactivate: Some(recording_plugin_deactivate),
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: None,
        on_main_thread: None,
    }))
}

pub(crate) unsafe extern "C" fn failing_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const i8,
) -> *const clap_plugin {
    Box::into_raw(Box::new(clap_plugin {
        desc: ptr::null(),
        plugin_data: ptr::null_mut(),
        init: Some(failing_plugin_init),
        destroy: Some(recording_plugin_destroy),
        activate: Some(recording_plugin_activate),
        deactivate: Some(recording_plugin_deactivate),
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: None,
        on_main_thread: None,
    }))
}

pub(crate) static RECORDING_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: None,
    get_plugin_descriptor: None,
    create_plugin: Some(recording_create_plugin),
};

pub(crate) static FAILING_PLUGIN_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: None,
    get_plugin_descriptor: None,
    create_plugin: Some(failing_create_plugin),
};

pub(crate) static RECORDING_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: None,
    deinit: Some(recording_entry_deinit),
    get_factory: Some(recording_get_factory),
};

pub(crate) static NULL_FACTORY_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: None,
    deinit: Some(recording_entry_deinit),
    get_factory: Some(null_get_factory),
};

pub(crate) static FAILING_PLUGIN_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: None,
    deinit: Some(recording_entry_deinit),
    get_factory: Some(failing_get_factory),
};

pub(crate) const LIFECYCLE_PLUGIN_ID: &str = "org.sourdaw.test.entry-lifecycle";

pub(crate) unsafe extern "C" fn one_audio_port_count(
    _plugin: *const clap_plugin,
    _is_input: bool,
) -> u32 {
    1
}

pub(crate) unsafe extern "C" fn failing_audio_port_get(
    _plugin: *const clap_plugin,
    _index: u32,
    _is_input: bool,
    _info: *mut clap_audio_port_info,
) -> bool {
    false
}

pub(crate) static UNREADABLE_AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
    count: Some(one_audio_port_count),
    get: Some(failing_audio_port_get),
};

pub(crate) unsafe extern "C" fn unreadable_ports_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_AUDIO_PORTS {
        return &raw const UNREADABLE_AUDIO_PORTS as *const c_void;
    }
    ptr::null()
}

/// A recording plugin that initialises but whose port list cannot be read.
pub(crate) unsafe extern "C" fn unreadable_ports_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const i8,
) -> *const clap_plugin {
    Box::into_raw(Box::new(clap_plugin {
        desc: ptr::null(),
        plugin_data: ptr::null_mut(),
        init: Some(recording_plugin_init),
        destroy: Some(recording_plugin_destroy),
        activate: Some(recording_plugin_activate),
        deactivate: Some(recording_plugin_deactivate),
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: Some(unreadable_ports_get_extension),
        on_main_thread: None,
    }))
}

pub(crate) static UNREADABLE_PORTS_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: None,
    get_plugin_descriptor: None,
    create_plugin: Some(unreadable_ports_create_plugin),
};

pub(crate) unsafe extern "C" fn unreadable_ports_get_factory(
    _factory_id: *const i8,
) -> *const c_void {
    &raw const UNREADABLE_PORTS_FACTORY as *const c_void
}

pub(crate) static UNREADABLE_PORTS_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: None,
    deinit: Some(recording_entry_deinit),
    get_factory: Some(unreadable_ports_get_factory),
};

pub(crate) const RENDER_ACCEPTING_PLUGIN_ID: &str = "org.sourdaw.test.render-accepting";

pub(crate) const RENDER_REFUSING_PLUGIN_ID: &str = "org.sourdaw.test.render-refusing";

pub(crate) unsafe extern "C" fn render_no_hard_requirement(_plugin: *const clap_plugin) -> bool {
    false
}

pub(crate) unsafe extern "C" fn render_set_accepting(
    _plugin: *const clap_plugin,
    mode: clap_sys::ext::render::clap_plugin_render_mode,
) -> bool {
    if mode == CLAP_RENDER_OFFLINE {
        record_lifecycle_call("render_set_offline");
    }
    true
}

pub(crate) unsafe extern "C" fn render_set_refusing(
    _plugin: *const clap_plugin,
    _mode: clap_sys::ext::render::clap_plugin_render_mode,
) -> bool {
    record_lifecycle_call("render_set_refused");
    false
}

pub(crate) static ACCEPTING_RENDER: clap_plugin_render = clap_plugin_render {
    has_hard_realtime_requirement: Some(render_no_hard_requirement),
    set: Some(render_set_accepting),
};

pub(crate) static REFUSING_RENDER: clap_plugin_render = clap_plugin_render {
    has_hard_realtime_requirement: Some(render_no_hard_requirement),
    set: Some(render_set_refusing),
};

pub(crate) unsafe extern "C" fn accepting_render_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host passes a NUL-terminated extension id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_RENDER {
        return &raw const ACCEPTING_RENDER as *const c_void;
    }
    ptr::null()
}

pub(crate) unsafe extern "C" fn refusing_render_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host passes a NUL-terminated extension id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_RENDER {
        return &raw const REFUSING_RENDER as *const c_void;
    }
    ptr::null()
}

/// A recording plugin whose `clap.render` accepts or refuses offline
/// rendering, chosen by the id the host asks for.
pub(crate) unsafe extern "C" fn render_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    plugin_id: *const i8,
) -> *const clap_plugin {
    let get_extension =
            // SAFETY: the host passes a NUL-terminated plugin id.
            if unsafe { CStr::from_ptr(plugin_id) }.to_bytes() == RENDER_REFUSING_PLUGIN_ID.as_bytes() {
                refusing_render_get_extension
            } else {
                accepting_render_get_extension
            };
    Box::into_raw(Box::new(clap_plugin {
        desc: ptr::null(),
        plugin_data: ptr::null_mut(),
        init: Some(recording_plugin_init),
        destroy: Some(recording_plugin_destroy),
        activate: Some(recording_plugin_activate),
        deactivate: Some(recording_plugin_deactivate),
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: Some(get_extension),
        on_main_thread: None,
    }))
}

pub(crate) static RENDER_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: None,
    get_plugin_descriptor: None,
    create_plugin: Some(render_create_plugin),
};

pub(crate) unsafe extern "C" fn render_get_factory(_factory_id: *const i8) -> *const c_void {
    &raw const RENDER_FACTORY as *const c_void
}

pub(crate) static RENDER_ENTRY: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: None,
    deinit: Some(recording_entry_deinit),
    get_factory: Some(render_get_factory),
};

pub(crate) fn load_render_fake(
    plugin_id: &str,
    mode: ProcessMode,
) -> Result<ClapWrapper, ClapError> {
    // SAFETY: `RENDER_ENTRY` is a static fake entry with no `init` to have run,
    // live for the process, so it satisfies the "initialised entry" contract.
    unsafe {
        ClapWrapper::load_initialized_entry(&raw const RENDER_ENTRY, plugin_id, 48_000.0, mode)
    }
}
