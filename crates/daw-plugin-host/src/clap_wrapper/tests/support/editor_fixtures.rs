//! Editor scale, resize and resize-hint fixtures.

use super::*;

pub(crate) static GUI_SCALE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) static SCALES_PASSED_TO_PLUGIN: std::sync::Mutex<Vec<f64>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) unsafe extern "C" fn scale_recording_set_scale(
    _plugin: *const clap_plugin,
    scale: f64,
) -> bool {
    SCALES_PASSED_TO_PLUGIN.lock().unwrap().push(scale);
    true
}

/// The window API string the last editor open negotiated, so a test can
/// state which API's set_scale rules were in play.
pub(crate) static NEGOTIATED_GUI_API: std::sync::Mutex<String> =
    std::sync::Mutex::new(String::new());

pub(crate) unsafe extern "C" fn always_supported(
    _plugin: *const clap_plugin,
    api: *const i8,
    _is_floating: bool,
) -> bool {
    if !api.is_null() {
        // SAFETY: non-null (checked above); the host passes a static
        // NUL-terminated `CLAP_WINDOW_API_*` string.
        *NEGOTIATED_GUI_API.lock().unwrap() = unsafe { CStr::from_ptr(api) }
            .to_string_lossy()
            .into_owned();
    }
    true
}

pub(crate) unsafe extern "C" fn succeeding_create(
    _plugin: *const clap_plugin,
    _api: *const i8,
    _is_floating: bool,
) -> bool {
    true
}

pub(crate) unsafe extern "C" fn stub_gui_get_size(
    _plugin: *const clap_plugin,
    width: *mut u32,
    height: *mut u32,
) -> bool {
    // SAFETY: the host passes two live, writable `u32` out-parameters.
    unsafe { *width = 640 };
    // SAFETY: as above.
    unsafe { *height = 480 };
    true
}

pub(crate) unsafe extern "C" fn succeeding_set_parent(
    _plugin: *const clap_plugin,
    _window: *const clap_window,
) -> bool {
    true
}

pub(crate) unsafe extern "C" fn scale_recording_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static SCALE_RECORDING_GUI: clap_plugin_gui = clap_plugin_gui {
        is_api_supported: Some(always_supported),
        get_preferred_api: None,
        create: Some(succeeding_create),
        destroy: None,
        set_scale: Some(scale_recording_set_scale),
        get_size: Some(stub_gui_get_size),
        can_resize: None,
        get_resize_hints: None,
        adjust_size: None,
        set_size: None,
        set_parent: Some(succeeding_set_parent),
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_GUI {
        return &raw const SCALE_RECORDING_GUI as *const c_void;
    }
    ptr::null()
}

pub(crate) static EDITOR_RESIZE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Every step of the host-driven resize sequence, in the order it happened:
/// the plugin's own calls and the host's window moves in one log, because
/// the order between them is the contract.
pub(crate) static EDITOR_RESIZE_TRACE: std::sync::Mutex<Vec<String>> =
    std::sync::Mutex::new(Vec::new());

/// The size `get_size` states, which `set_size` and `set_scale` both move.
pub(crate) static STATED_EDITOR_SIZE: std::sync::Mutex<(u32, u32)> =
    std::sync::Mutex::new(UNSCALED_EDITOR);

/// The editor's size at a scale of 1, which a stated scale is applied to.
pub(crate) const UNSCALED_EDITOR: (u32, u32) = (640, 480);

pub(crate) fn record_editor_step(step: String) {
    EDITOR_RESIZE_TRACE.lock().unwrap().push(step);
}

pub(crate) fn editor_steps() -> Vec<String> {
    EDITOR_RESIZE_TRACE.lock().unwrap().clone()
}

pub(crate) unsafe extern "C" fn resizable_can_resize(_plugin: *const clap_plugin) -> bool {
    true
}

/// A plugin that only runs at one size, which is what `adjust_size` is for.
pub(crate) unsafe extern "C" fn quantising_adjust_size(
    _plugin: *const clap_plugin,
    width: *mut u32,
    height: *mut u32,
) -> bool {
    // SAFETY: the host passes two live, writable `u32` in/out parameters.
    let requested_width = unsafe { *width };
    // SAFETY: as above.
    let requested_height = unsafe { *height };
    record_editor_step(format!("adjust_size({requested_width}x{requested_height})"));
    // SAFETY: as above.
    unsafe { *width = 800 };
    // SAFETY: as above.
    unsafe { *height = 600 };
    true
}

pub(crate) unsafe extern "C" fn recording_set_size(
    _plugin: *const clap_plugin,
    width: u32,
    height: u32,
) -> bool {
    record_editor_step(format!("set_size({width}x{height})"));
    *STATED_EDITOR_SIZE.lock().unwrap() = (width, height);
    true
}

pub(crate) unsafe extern "C" fn stated_get_size(
    _plugin: *const clap_plugin,
    width: *mut u32,
    height: *mut u32,
) -> bool {
    let (stated_width, stated_height) = *STATED_EDITOR_SIZE.lock().unwrap();
    // SAFETY: the host passes two live, writable `u32` out-parameters.
    unsafe { *width = stated_width };
    // SAFETY: as above.
    unsafe { *height = stated_height };
    true
}

/// A plugin that lays itself out at the density it is told, the way a real
/// one on a physical-pixel window API does.
pub(crate) unsafe extern "C" fn scale_following_set_scale(
    _plugin: *const clap_plugin,
    scale: f64,
) -> bool {
    record_editor_step(format!("set_scale({scale})"));
    *STATED_EDITOR_SIZE.lock().unwrap() = (
        (f64::from(UNSCALED_EDITOR.0) * scale) as u32,
        (f64::from(UNSCALED_EDITOR.1) * scale) as u32,
    );
    true
}

pub(crate) unsafe extern "C" fn resizable_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static RESIZABLE_GUI: clap_plugin_gui = clap_plugin_gui {
        is_api_supported: Some(always_supported),
        get_preferred_api: None,
        create: Some(succeeding_create),
        destroy: None,
        set_scale: Some(scale_following_set_scale),
        get_size: Some(stated_get_size),
        can_resize: Some(resizable_can_resize),
        get_resize_hints: None,
        adjust_size: Some(quantising_adjust_size),
        set_size: Some(recording_set_size),
        set_parent: Some(succeeding_set_parent),
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_GUI {
        return &raw const RESIZABLE_GUI as *const c_void;
    }
    ptr::null()
}

/// The same editor without the three calls the CLAP GUI contract defines the host-driven
/// resize sequence in terms of — which is how a fixed-size CLAP editor
/// declares itself.
pub(crate) unsafe extern "C" fn fixed_size_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static FIXED_SIZE_GUI: clap_plugin_gui = clap_plugin_gui {
        is_api_supported: Some(always_supported),
        get_preferred_api: None,
        create: Some(succeeding_create),
        destroy: None,
        set_scale: Some(scale_following_set_scale),
        get_size: Some(stated_get_size),
        can_resize: None,
        get_resize_hints: None,
        adjust_size: None,
        set_size: None,
        set_parent: Some(succeeding_set_parent),
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_GUI {
        return &raw const FIXED_SIZE_GUI as *const c_void;
    }
    ptr::null()
}

/// A wrapper whose editor is open over the given `gui` extension, with the
/// host's window seam recording into the same trace the plugin's calls do.
pub(crate) fn wrapper_with_open_editor(
    get_extension: unsafe extern "C" fn(*const clap_plugin, *const i8) -> *const c_void,
) -> ClapWrapper {
    *STATED_EDITOR_SIZE.lock().unwrap() = UNSCALED_EDITOR;
    EDITOR_RESIZE_TRACE.lock().unwrap().clear();

    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(get_extension);
    let plugin_ptr = Box::into_raw(Box::new(plugin)) as *const clap_plugin;
    // SAFETY: `plugin_ptr` is the leaked boxed stub just built, live for the test.
    let plugin_ref = unsafe { &*plugin_ptr };
    // SAFETY: the live stub instance, and the struct CLAP defines for the id.
    let gui_ext =
        unsafe { ClapWrapper::query_extension::<clap_plugin_gui>(plugin_ref, CLAP_EXT_GUI) };
    let mut wrapper = stub_wrapper(plugin_ptr);
    wrapper.gui_ext = gui_ext;
    wrapper.set_editor_window_resizer(Arc::new(|width, height| {
        record_editor_step(format!("window({width}x{height})"));
    }));
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the recording gui opens");
    EDITOR_RESIZE_TRACE.lock().unwrap().clear();
    wrapper
}

pub(crate) struct ResizeHintsFixture {
    pub(crate) can_resize: bool,
    pub(crate) get_resize_hints_returns: bool,
    pub(crate) hints: clap_gui_resize_hints,
}

pub(crate) static RESIZE_HINTS_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) static RESIZE_HINTS_FIXTURE: std::sync::Mutex<ResizeHintsFixture> =
    std::sync::Mutex::new(ResizeHintsFixture {
        can_resize: true,
        get_resize_hints_returns: true,
        hints: clap_gui_resize_hints {
            can_resize_horizontally: true,
            can_resize_vertically: true,
            preserve_aspect_ratio: false,
            aspect_ratio_width: 0,
            aspect_ratio_height: 0,
        },
    });

pub(crate) unsafe extern "C" fn fixture_can_resize(_plugin: *const clap_plugin) -> bool {
    RESIZE_HINTS_FIXTURE.lock().unwrap().can_resize
}

pub(crate) unsafe extern "C" fn fixture_get_resize_hints(
    _plugin: *const clap_plugin,
    hints: *mut clap_gui_resize_hints,
) -> bool {
    let fixture = RESIZE_HINTS_FIXTURE.lock().unwrap();
    if !fixture.get_resize_hints_returns {
        return false;
    }
    // SAFETY: the host passes one live, writable `clap_gui_resize_hints` out-parameter.
    unsafe { *hints = fixture.hints };
    true
}

pub(crate) unsafe extern "C" fn hints_fixture_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static GUI: clap_plugin_gui = clap_plugin_gui {
        is_api_supported: Some(always_supported),
        get_preferred_api: None,
        create: Some(succeeding_create),
        destroy: None,
        set_scale: Some(scale_following_set_scale),
        get_size: Some(stated_get_size),
        can_resize: Some(fixture_can_resize),
        get_resize_hints: Some(fixture_get_resize_hints),
        adjust_size: Some(quantising_adjust_size),
        set_size: Some(recording_set_size),
        set_parent: Some(succeeding_set_parent),
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_GUI {
        return &raw const GUI as *const c_void;
    }
    ptr::null()
}

pub(crate) unsafe extern "C" fn no_hints_callback_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    static GUI: clap_plugin_gui = clap_plugin_gui {
        is_api_supported: Some(always_supported),
        get_preferred_api: None,
        create: Some(succeeding_create),
        destroy: None,
        set_scale: Some(scale_following_set_scale),
        get_size: Some(stated_get_size),
        can_resize: Some(fixture_can_resize),
        get_resize_hints: None,
        adjust_size: Some(quantising_adjust_size),
        set_size: Some(recording_set_size),
        set_parent: Some(succeeding_set_parent),
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_GUI {
        return &raw const GUI as *const c_void;
    }
    ptr::null()
}

pub(crate) fn wrapper_with_resize_hints(
    can_resize: bool,
    get_resize_hints_returns: bool,
    hints: clap_gui_resize_hints,
) -> ClapWrapper {
    *RESIZE_HINTS_FIXTURE.lock().unwrap() = ResizeHintsFixture {
        can_resize,
        get_resize_hints_returns,
        hints,
    };
    wrapper_with_open_editor(hints_fixture_get_extension)
}

pub(crate) fn hints_16_by_9(
    can_resize_horizontally: bool,
    can_resize_vertically: bool,
    preserve_aspect_ratio: bool,
) -> clap_gui_resize_hints {
    clap_gui_resize_hints {
        can_resize_horizontally,
        can_resize_vertically,
        preserve_aspect_ratio,
        aspect_ratio_width: 16,
        aspect_ratio_height: 9,
    }
}
