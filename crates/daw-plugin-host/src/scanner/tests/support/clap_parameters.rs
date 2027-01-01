use super::clap_fixture::test_parameter_count;
use clap_sys::ext::params::{clap_param_info, clap_plugin_params};
use clap_sys::plugin::clap_plugin;
use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};
use std::ffi::c_char;

unsafe extern "C" fn test_unbounded_parameter_info(
    _plugin: *const clap_plugin,
    _index: u32,
    info: *mut clap_param_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
    // valid, writable `clap_param_info` out-parameter.
    unsafe {
        *info = clap_param_info {
            id: 8,
            flags: 0,
            cookie: std::ptr::null_mut(),
            name: [b'x' as c_char; CLAP_NAME_SIZE],
            module: [0; CLAP_PATH_SIZE],
            min_value: 0.0,
            max_value: 1.0,
            default_value: 0.5,
        }
    };
    true
}

pub(crate) static UNBOUNDED_PARAMETERS: clap_plugin_params = clap_plugin_params {
    count: Some(test_parameter_count),
    get_info: Some(test_unbounded_parameter_info),
    get_value: None,
    value_to_text: None,
    text_to_value: None,
    flush: None,
};

unsafe extern "C" fn test_duplicate_parameter_count(_plugin: *const clap_plugin) -> u32 {
    2
}

unsafe extern "C" fn test_duplicate_parameter_info(
    _plugin: *const clap_plugin,
    _index: u32,
    info: *mut clap_param_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    let mut parameter = clap_param_info {
        id: 9,
        flags: 0,
        cookie: std::ptr::null_mut(),
        name: [0; CLAP_NAME_SIZE],
        module: [0; CLAP_PATH_SIZE],
        min_value: 0.0,
        max_value: 1.0,
        default_value: 0.5,
    };
    let name = b"Duplicate\0";
    // SAFETY: source is a 10-byte literal and the destination a distinct local array of
    // `CLAP_NAME_SIZE` (256) chars, so the copy is in bounds and cannot overlap.
    unsafe {
        std::ptr::copy_nonoverlapping(
            name.as_ptr() as *const c_char,
            parameter.name.as_mut_ptr(),
            name.len(),
        )
    };
    // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
    // valid, writable `clap_param_info` out-parameter.
    unsafe { *info = parameter };
    true
}

pub(crate) static DUPLICATE_PARAMETERS: clap_plugin_params = clap_plugin_params {
    count: Some(test_duplicate_parameter_count),
    get_info: Some(test_duplicate_parameter_info),
    get_value: None,
    value_to_text: None,
    text_to_value: None,
    flush: None,
};
