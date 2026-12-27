use clap_sys::ext::audio_ports::{clap_audio_port_info, clap_plugin_audio_ports};
use clap_sys::id::CLAP_INVALID_ID;
use clap_sys::plugin::clap_plugin;
use clap_sys::string_sizes::CLAP_NAME_SIZE;
use std::sync::atomic::{AtomicUsize, Ordering};

// ── The capability fixture ──────────────────────────────────────────
//
// A plugin that implements `clap.audio-ports` and `clap.gui`: one mono
// sidechain input port beside a stereo main input, a stereo output, and an
// editor. Deliberately asymmetric and deliberately not 2/2, so a hardcoded
// stereo pair cannot pass for a queried answer.

pub(crate) static AUDIO_PORT_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);
pub(crate) static GUI_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" fn test_audio_port_count(_plugin: *const clap_plugin, is_input: bool) -> u32 {
    if is_input {
        2
    } else {
        1
    }
}

pub(crate) unsafe extern "C" fn test_audio_port_get(
    _plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_audio_port_info,
) -> bool {
    AUDIO_PORT_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
    if info.is_null() {
        return false;
    }
    let channel_count = match (is_input, index) {
        (true, 0) => 2,
        (true, 1) => 1,
        (false, 0) => 2,
        _ => return false,
    };
    // SAFETY: `info` is non-null (checked above) and CLAP's audio-ports `get` contract makes
    // it a valid, writable `clap_audio_port_info` out-parameter.
    unsafe {
        *info = clap_audio_port_info {
            id: index,
            name: [0; CLAP_NAME_SIZE],
            flags: 0,
            channel_count,
            port_type: std::ptr::null(),
            in_place_pair: CLAP_INVALID_ID,
        }
    };
    true
}

pub(crate) static TEST_AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
    count: Some(test_audio_port_count),
    get: Some(test_audio_port_get),
};

/// A `clap.gui` vtable with every callback absent. The scanner must decide
/// "this plugin has an editor" from the extension being there and must not
/// call into it, so a fixture that would segfault on any call is the honest
/// one.
pub(crate) static TEST_GUI: clap_sys::ext::gui::clap_plugin_gui =
    clap_sys::ext::gui::clap_plugin_gui {
        is_api_supported: None,
        get_preferred_api: None,
        create: None,
        destroy: None,
        set_scale: None,
        get_size: None,
        can_resize: None,
        get_resize_hints: None,
        adjust_size: None,
        set_size: None,
        set_parent: None,
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };
