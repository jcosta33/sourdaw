use super::clap_fixture::{test_factory_create_plugin, TEST_DESCRIPTOR, TEST_VENDOR, TEST_VERSION};
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::host::clap_host;
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use clap_sys::version::CLAP_VERSION;
use std::ffi::{c_char, c_void, CStr};

// ── Multi-plugin bundles ────────────────────────────────────────────
//
// CLAP's factory is count/index shaped and a bundle may declare many
// plugins behind one file. The scanner used to read index 0 and drop the
// rest, so every plugin after the first was invisible to the browse list.

static SECOND_TEST_ID: &[u8] = b"org.example.scan-safe-b\0";
static SECOND_TEST_NAME: &[u8] = b"Second Plugin\0";
static SECOND_TEST_DESCRIPTOR: clap_plugin_descriptor = clap_plugin_descriptor {
    clap_version: CLAP_VERSION,
    id: SECOND_TEST_ID.as_ptr() as *const c_char,
    name: SECOND_TEST_NAME.as_ptr() as *const c_char,
    vendor: TEST_VENDOR.as_ptr() as *const c_char,
    url: std::ptr::null(),
    manual_url: std::ptr::null(),
    support_url: std::ptr::null(),
    version: TEST_VERSION.as_ptr() as *const c_char,
    description: std::ptr::null(),
    features: std::ptr::null(),
};

/// The plugin id the multi-plugin factory was last asked to instantiate, so
/// a test can prove the instance pass created the plugin it was pointed at
/// rather than the bundle's first.
pub(crate) static LAST_CREATED_ID: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

unsafe extern "C" fn bundle_factory_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
    2
}

pub(crate) unsafe extern "C" fn bundle_factory_descriptor(
    _factory: *const clap_plugin_factory,
    index: u32,
) -> *const clap_plugin_descriptor {
    match index {
        0 => &raw const TEST_DESCRIPTOR,
        1 => &raw const SECOND_TEST_DESCRIPTOR,
        _ => std::ptr::null(),
    }
}

unsafe extern "C" fn bundle_factory_create_plugin(
    _factory: *const clap_plugin_factory,
    _host: *const clap_host,
    plugin_id: *const c_char,
) -> *const clap_plugin {
    // SAFETY: the scanner passes the NUL-terminated `CString` it built from the plugin id,
    // alive for this call.
    *LAST_CREATED_ID.lock().unwrap() = unsafe { CStr::from_ptr(plugin_id) }
        .to_string_lossy()
        .into_owned();
    // SAFETY: `test_factory_create_plugin` ignores all three arguments, so null is fine.
    unsafe { test_factory_create_plugin(std::ptr::null(), std::ptr::null(), std::ptr::null()) }
}

static BUNDLE_FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: Some(bundle_factory_plugin_count),
    get_plugin_descriptor: Some(bundle_factory_descriptor),
    create_plugin: Some(bundle_factory_create_plugin),
};

pub(crate) unsafe extern "C" fn bundle_entry_factory(_factory_id: *const c_char) -> *const c_void {
    &raw const BUNDLE_FACTORY as *const c_void
}
