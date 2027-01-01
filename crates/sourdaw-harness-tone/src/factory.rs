//! `clap.plugin-factory`: the harness tone and its opt-in state witness.

use crate::descriptor::{DESCRIPTOR, PLUGIN_ID, STATE_DESCRIPTOR, STATE_PLUGIN_ID};
use crate::instance::Instance;
use crate::plugin::{
    activate, deactivate, destroy, get_extension, init, on_main_thread, process, reset,
    start_processing, stop_processing,
};
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::host::clap_host;
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use std::ffi::{c_char, c_void, CStr};
use std::ptr;

pub(crate) static FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: Some(plugin_count),
    get_plugin_descriptor: Some(plugin_descriptor),
    create_plugin: Some(create_plugin),
};

unsafe extern "C" fn plugin_count(_factory: *const clap_plugin_factory) -> u32 {
    2 + u32::from(cfg!(target_os = "linux"))
}

unsafe extern "C" fn plugin_descriptor(
    _factory: *const clap_plugin_factory,
    index: u32,
) -> *const clap_plugin_descriptor {
    match index {
        0 => &raw const DESCRIPTOR,
        1 => &raw const STATE_DESCRIPTOR,
        #[cfg(target_os = "linux")]
        2 => &raw const crate::descriptor::GESTURE_DESCRIPTOR,
        _ => ptr::null(),
    }
}

/// # Safety
/// `plugin_id`, when non-null, must point to a NUL-terminated C string that
/// stays live and unmodified for the duration of the call, as
/// the CLAP plugin-factory extension requires of the host's `create_plugin`
/// argument.
unsafe extern "C" fn create_plugin(
    _factory: *const clap_plugin_factory,
    host: *const clap_host,
    plugin_id: *const c_char,
) -> *const clap_plugin {
    if plugin_id.is_null() {
        return ptr::null();
    }
    // SAFETY: `plugin_id` is non-null (checked above) and, per this
    // function's `# Safety` contract, NUL-terminated and unmodified for the
    // call; `requested` does not outlive the call.
    let requested = unsafe { CStr::from_ptr(plugin_id) };
    let id = requested.to_bytes_with_nul();
    let state_witness = id == STATE_PLUGIN_ID;
    #[cfg(target_os = "linux")]
    let gesture = id == crate::descriptor::GESTURE_PLUGIN_ID;
    let descriptor = if state_witness {
        &raw const STATE_DESCRIPTOR
    } else if id == PLUGIN_ID {
        &raw const DESCRIPTOR
    } else {
        #[cfg(target_os = "linux")]
        if gesture {
            return make_plugin(
                &raw const crate::descriptor::GESTURE_DESCRIPTOR,
                false,
                host,
                true,
            );
        }
        return ptr::null();
    };

    make_plugin(descriptor, state_witness, host, false)
}

fn make_plugin(
    descriptor: *const clap_plugin_descriptor,
    state_witness: bool,
    host: *const clap_host,
    gesture: bool,
) -> *const clap_plugin {
    let instance = Box::into_raw(Box::new(Instance::new(state_witness, host, gesture)));
    Box::into_raw(Box::new(clap_plugin {
        desc: descriptor,
        plugin_data: instance as *mut c_void,
        init: Some(init),
        destroy: Some(destroy),
        activate: Some(activate),
        deactivate: Some(deactivate),
        start_processing: Some(start_processing),
        stop_processing: Some(stop_processing),
        reset: Some(reset),
        process: Some(process),
        get_extension: Some(get_extension),
        on_main_thread: Some(on_main_thread),
    }))
}
