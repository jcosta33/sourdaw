use super::clap_capabilities::{GUI_QUERY_CALLS, TEST_AUDIO_PORTS, TEST_GUI};
use clap_sys::entry::clap_plugin_entry;
use clap_sys::ext::audio_ports::CLAP_EXT_AUDIO_PORTS;
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::params::{
    clap_param_info, clap_plugin_params, CLAP_EXT_PARAMS, CLAP_PARAM_IS_AUTOMATABLE,
    CLAP_PARAM_IS_MODULATABLE, CLAP_PARAM_IS_STEPPED,
};
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::host::clap_host;
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};
use clap_sys::version::CLAP_VERSION;
use std::ffi::{c_char, c_void, CStr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// Serializes every test that drives the shared CLAP fixture.
///
/// The call counters below are process-wide statics — a C callback has no
/// other way to report back — and the harness runs tests concurrently, so
/// two tests creating instances at once make each other's counts
/// unreadable. Neither resetting nor differencing fixes that on its own:
/// both race with the other test's increments. One lock does.
static FIXTURE: Mutex<()> = Mutex::new(());

/// Take the fixture lock, ignoring poisoning: a failed assertion in another
/// test is a reported failure already, and turning it into a cascade of
/// unrelated ones hides which test actually broke.
pub(crate) fn lock_fixture() -> std::sync::MutexGuard<'static, ()> {
    FIXTURE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) static CREATE_CALLS: AtomicUsize = AtomicUsize::new(0);
pub(crate) static INIT_CALLS: AtomicUsize = AtomicUsize::new(0);
pub(crate) static PARAM_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);
pub(crate) static DESTROY_CALLS: AtomicUsize = AtomicUsize::new(0);
pub(crate) static ACTIVATE_CALLS: AtomicUsize = AtomicUsize::new(0);

static TEST_ID: &[u8] = b"org.example.scan-safe\0";
/// `TEST_ID` as the `&str` the descriptor pass hands the instance pass —
/// the owned form `owned_c_string` produces, without the C terminator.
pub(crate) const TEST_PLUGIN_ID: &str = "org.example.scan-safe";
pub(crate) static TEST_VENDOR: &[u8] = b"Example\0";
pub(crate) static TEST_VERSION: &[u8] = b"1.0.0\0";
pub(crate) static TEST_DESCRIPTOR: clap_plugin_descriptor = clap_plugin_descriptor {
    clap_version: CLAP_VERSION,
    id: TEST_ID.as_ptr() as *const c_char,
    name: TEST_ID.as_ptr() as *const c_char,
    vendor: TEST_VENDOR.as_ptr() as *const c_char,
    url: std::ptr::null(),
    manual_url: std::ptr::null(),
    support_url: std::ptr::null(),
    version: TEST_VERSION.as_ptr() as *const c_char,
    description: std::ptr::null(),
    features: std::ptr::null(),
};

pub(crate) unsafe extern "C" fn test_parameter_count(_plugin: *const clap_plugin) -> u32 {
    1
}

unsafe extern "C" fn test_parameter_info(
    _plugin: *const clap_plugin,
    index: u32,
    info: *mut clap_param_info,
) -> bool {
    PARAM_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
    if index != 0 || info.is_null() {
        return false;
    }
    let mut parameter = clap_param_info {
        id: 7,
        flags: CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_MODULATABLE | CLAP_PARAM_IS_STEPPED,
        cookie: std::ptr::null_mut(),
        name: [0; CLAP_NAME_SIZE],
        module: [0; CLAP_PATH_SIZE],
        min_value: -12.0,
        max_value: 12.0,
        default_value: 0.0,
    };
    let name = b"Gain\0";
    let module = b"Dynamics\0";
    // SAFETY: source is a 5-byte literal and the destination a distinct local array of
    // `CLAP_NAME_SIZE` (256) chars, so the copy is in bounds and cannot overlap.
    unsafe {
        std::ptr::copy_nonoverlapping(
            name.as_ptr() as *const c_char,
            parameter.name.as_mut_ptr(),
            name.len(),
        )
    };
    // SAFETY: source is a 9-byte literal and the destination a distinct local array of
    // `CLAP_PATH_SIZE` (1024) chars, so the copy is in bounds and cannot overlap.
    unsafe {
        std::ptr::copy_nonoverlapping(
            module.as_ptr() as *const c_char,
            parameter.module.as_mut_ptr(),
            module.len(),
        )
    };
    // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
    // valid, writable `clap_param_info` out-parameter.
    unsafe { *info = parameter };
    true
}

static TEST_PARAMETERS: clap_plugin_params = clap_plugin_params {
    count: Some(test_parameter_count),
    get_info: Some(test_parameter_info),
    get_value: None,
    value_to_text: None,
    text_to_value: None,
    flush: None,
};

unsafe extern "C" fn test_plugin_init(_plugin: *const clap_plugin) -> bool {
    INIT_CALLS.fetch_add(1, Ordering::Relaxed);
    true
}

unsafe extern "C" fn test_plugin_destroy(plugin: *const clap_plugin) {
    DESTROY_CALLS.fetch_add(1, Ordering::Relaxed);
    // SAFETY: every plugin these fixtures hand out comes from `Box::into_raw` in a
    // `*_create_plugin` callback, and the scanner calls `destroy` exactly once per instance.
    drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
}

unsafe extern "C" fn test_plugin_activate(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames_count: u32,
    _max_frames_count: u32,
) -> bool {
    ACTIVATE_CALLS.fetch_add(1, Ordering::Relaxed);
    true
}

unsafe extern "C" fn test_plugin_get_extension(
    _plugin: *const clap_plugin,
    extension_id: *const c_char,
) -> *const c_void {
    if extension_id.is_null() {
        return std::ptr::null();
    }
    // SAFETY: `extension_id` is non-null (checked above) and CLAP passes a NUL-terminated id.
    let extension_id = unsafe { CStr::from_ptr(extension_id) };
    if extension_id == CLAP_EXT_PARAMS {
        return &raw const TEST_PARAMETERS as *const c_void;
    }
    if extension_id == CLAP_EXT_AUDIO_PORTS {
        return &raw const TEST_AUDIO_PORTS as *const c_void;
    }
    if extension_id == CLAP_EXT_GUI {
        GUI_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
        return &raw const TEST_GUI as *const c_void;
    }
    std::ptr::null()
}

/// A plugin that implements none of the discovery extensions — a legal
/// CLAP, and the case that must produce honest defaults rather than
/// silence.
unsafe extern "C" fn bare_plugin_get_extension(
    _plugin: *const clap_plugin,
    _extension_id: *const c_char,
) -> *const c_void {
    std::ptr::null()
}

unsafe extern "C" fn test_factory_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
    1
}

unsafe extern "C" fn test_factory_descriptor(
    _factory: *const clap_plugin_factory,
    index: u32,
) -> *const clap_plugin_descriptor {
    if index == 0 {
        return &raw const TEST_DESCRIPTOR;
    }
    std::ptr::null()
}

pub(crate) unsafe extern "C" fn test_factory_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const c_char,
) -> *const clap_plugin {
    CREATE_CALLS.fetch_add(1, Ordering::Relaxed);
    Box::into_raw(Box::new(clap_plugin {
        desc: &raw const TEST_DESCRIPTOR,
        plugin_data: std::ptr::null_mut(),
        init: Some(test_plugin_init),
        destroy: Some(test_plugin_destroy),
        activate: Some(test_plugin_activate),
        deactivate: None,
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: Some(test_plugin_get_extension),
        on_main_thread: None,
    }))
}

unsafe extern "C" fn bare_factory_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    _plugin_id: *const c_char,
) -> *const clap_plugin {
    Box::into_raw(Box::new(clap_plugin {
        desc: &raw const TEST_DESCRIPTOR,
        plugin_data: std::ptr::null_mut(),
        init: Some(test_plugin_init),
        destroy: Some(test_plugin_destroy),
        activate: Some(test_plugin_activate),
        deactivate: None,
        start_processing: None,
        stop_processing: None,
        reset: None,
        process: None,
        get_extension: Some(bare_plugin_get_extension),
        on_main_thread: None,
    }))
}

static TEST_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: Some(test_factory_plugin_count),
    get_plugin_descriptor: Some(test_factory_descriptor),
    create_plugin: Some(test_factory_create_plugin),
};

static BARE_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: Some(test_factory_plugin_count),
    get_plugin_descriptor: Some(test_factory_descriptor),
    create_plugin: Some(bare_factory_create_plugin),
};

pub(crate) unsafe extern "C" fn test_entry_factory(_factory_id: *const c_char) -> *const c_void {
    &raw const TEST_FACTORY as *const c_void
}

pub(crate) unsafe extern "C" fn bare_entry_factory(_factory_id: *const c_char) -> *const c_void {
    &raw const BARE_FACTORY as *const c_void
}

pub(crate) fn entry_over(
    get_factory: unsafe extern "C" fn(*const c_char) -> *const c_void,
) -> clap_plugin_entry {
    clap_plugin_entry {
        clap_version: CLAP_VERSION,
        init: None,
        deinit: None,
        get_factory: Some(get_factory),
    }
}
