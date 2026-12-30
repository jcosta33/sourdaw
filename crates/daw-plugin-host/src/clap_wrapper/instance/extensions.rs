//! CLAP extension queries, render mode, activation and destruction helpers.

use super::super::error::ClapError;
use super::super::instance::ClapWrapper;
use super::super::layout::MAX_BUFFER;
use super::super::layout::MIN_PROCESS_FRAMES;
use crate::scanner::category_from_clap_features;
use crate::scanner::owned_feature_list;
use crate::traits::ProcessMode;
use clap_sys::ext::latency::clap_plugin_latency;
use clap_sys::ext::render::clap_plugin_render;
use clap_sys::ext::render::CLAP_EXT_RENDER;
use clap_sys::ext::render::CLAP_RENDER_OFFLINE;
use clap_sys::ext::tail::clap_plugin_tail;
use clap_sys::plugin::clap_plugin;
use std::ffi::CStr;
use std::ptr;

impl ClapWrapper {
    /// Put an initialised, inactive plugin into the requested render mode.
    ///
    /// Only `Offline` asks anything, so a realtime load makes exactly the
    /// calls it always has. A plugin that declares a hard real-time
    /// requirement, or whose `set` refuses offline rendering, cannot serve an
    /// offline render and is refused by name.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised, inactive `clap_plugin`.
    pub(in crate::clap_wrapper) unsafe fn enter_render_mode(
        plugin_ref: &clap_plugin,
        name: &str,
        mode: ProcessMode,
    ) -> Result<(), ClapError> {
        if mode == ProcessMode::Realtime {
            return Ok(());
        }
        // SAFETY: this fn's contract makes `plugin_ref` a live, initialised instance
        // on its main thread, and `clap_plugin_render` is the struct CLAP defines
        // for `CLAP_EXT_RENDER`.
        let render =
            unsafe { Self::query_extension::<clap_plugin_render>(plugin_ref, CLAP_EXT_RENDER) };
        if render.is_null() {
            return Ok(());
        }
        // SAFETY: a non-null extension pointer addresses the plugin's static
        // `clap_plugin_render`, live for the plugin's life.
        let render = unsafe { &*render };
        let plugin = plugin_ref as *const clap_plugin;
        let hard_realtime = render
            .has_hard_realtime_requirement
            .is_some_and(|requires| {
                // SAFETY: the render extension's own `[main-thread]` callback, matched as
                // `Some`, called on the live, inactive plugin it belongs to.
                unsafe { requires(plugin) }
            });
        if hard_realtime {
            return Err(ClapError::RequiresRealtime {
                name: name.to_string(),
            });
        }
        let accepted = render.set.is_some_and(|set| {
            // SAFETY: the render extension's own `[main-thread & !active]` `set`,
            // matched as `Some`, called on the live plugin before activation.
            unsafe { set(plugin, CLAP_RENDER_OFFLINE) }
        });
        if !accepted {
            return Err(ClapError::OfflineRefused {
                name: name.to_string(),
            });
        }
        Ok(())
    }

    /// Query a plugin extension by ID. Returns null if not supported.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised `clap_plugin` instance (or a test
    /// double whose callbacks are sound), queried on the thread that owns its
    /// main-thread calls, and `T` must be the struct type CLAP defines for `ext_id`.
    pub(in crate::clap_wrapper) unsafe fn query_extension<T>(
        plugin_ref: &clap_plugin,
        ext_id: &CStr,
    ) -> *const T {
        if let Some(get_ext) = plugin_ref.get_extension {
            // SAFETY: `get_ext` is the instance's own `get_extension`, matched as `Some`;
            // it is called with that live instance (this fn's contract) and a
            // NUL-terminated id `ext_id` keeps alive for the call.
            let ptr = unsafe { get_ext(plugin_ref as *const clap_plugin, ext_id.as_ptr()) };
            if ptr.is_null() {
                return ptr::null();
            }
            ptr as *const T
        } else {
            ptr::null()
        }
    }
}

/// Whether the plugin's descriptor calls it an instrument.
///
/// Read through the same feature mapping the scanner categorises with, so the
/// browser and the audio path cannot disagree about what a plugin is. A plugin
/// that declares no features, or none this host recognises, is not an
/// instrument — the same default the scanner falls back to.
///
/// # Safety
///
/// `plugin` is either null or a live plugin whose descriptor outlives it, which
/// CLAP requires of `clap_plugin.desc`.
pub(in crate::clap_wrapper) unsafe fn descriptor_declares_instrument(
    plugin: *const clap_plugin,
) -> bool {
    // SAFETY: the `||` reads `(*plugin)` only once `plugin` is known non-null, and a
    // non-null `plugin` is live (this fn's contract).
    if plugin.is_null() || unsafe { (*plugin).desc.is_null() } {
        return false;
    }
    // SAFETY: `plugin` is non-null and live (checked above, this fn's contract).
    let desc = unsafe { (*plugin).desc };
    // SAFETY: `desc` is non-null (checked above) and outlives the plugin, as CLAP
    // requires of `clap_plugin.desc`.
    let features = unsafe { (*desc).features };
    // SAFETY: CLAP defines `features` as null or a null-terminated array of
    // NUL-terminated strings owned by the descriptor, which is still alive.
    let features = unsafe { owned_feature_list(features) };
    category_from_clap_features(&features) == "instrument"
}

/// Destroy an instance a load is abandoning before the wrapper takes ownership
/// of it, so the entry's later `deinit` never runs with a live instance.
///
/// # Safety
/// `plugin` must be a live `clap_plugin` returned by `create_plugin`, never
/// activated, called on its main thread and not used again after this call.
pub(in crate::clap_wrapper) unsafe fn destroy_abandoned_instance(plugin: *const clap_plugin) {
    // SAFETY: `plugin` is a live instance (this fn's contract).
    if let Some(destroy) = unsafe { (*plugin).destroy } {
        // SAFETY: the instance's own `destroy`, matched as `Some`, called once on the
        // never-activated instance, which is not used again (this fn's contract).
        unsafe { destroy(plugin) };
    }
}

/// Activate a plugin at the given sample rate, and do nothing else.
///
/// Kept separate from entering the processing state on purpose: CLAP marks
/// `activate` `[main-thread]` and `start_processing` `[audio-thread]`, so a
/// loader that does both has already violated the thread model by the time the
/// plugin sees its first block. Free function so a test can prove the loader
/// path leaves `start_processing` alone.
///
/// # Safety
/// `plugin` must be a live `clap_plugin` that has not been activated.
pub(in crate::clap_wrapper) unsafe fn activate_plugin(
    plugin: *const clap_plugin,
    sample_rate: f64,
) -> bool {
    if plugin.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*plugin).activate } {
        // SAFETY: the instance's own `activate`, matched as `Some`, on a live instance
        // not yet activated (this fn's contract); `MAX_BUFFER` is the block ceiling
        // `process_audio_internal` clamps every block to.
        Some(activate) => unsafe {
            activate(plugin, sample_rate, MIN_PROCESS_FRAMES, MAX_BUFFER as u32)
        },
        None => false,
    }
}

/// Read a CLAP plugin's reported latency through its latency extension.
/// Returns 0 when the extension pointer, its `get` callback, or the plugin
/// pointer is null. Free function so it can be unit-tested against a stub
/// `clap_plugin_latency` without a live plugin.
///
/// # Safety
/// Each pointer must be null or live: `latency_ext` the latency extension struct
/// `plugin` returned (or a stub whose `get` is sound for `plugin`), and `plugin` a
/// live instance in the state CLAP requires for `get` — main thread, active.
pub(in crate::clap_wrapper) unsafe fn read_latency_ext(
    latency_ext: *const clap_plugin_latency,
    plugin: *const clap_plugin,
) -> u32 {
    if latency_ext.is_null() || plugin.is_null() {
        return 0;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*latency_ext).get } {
        // SAFETY: the extension's `get`, matched as `Some`, on the live non-null
        // instance it belongs to, in the state this fn's contract requires.
        Some(get) => unsafe { get(plugin) },
        None => 0,
    }
}

/// Read a CLAP plugin's reported processing tail through its tail extension.
///
/// Zero when the extension pointer, its `get` callback, or the plugin pointer is
/// null — CLAP's own default for a plugin that does not implement `clap.tail`,
/// which is "no tail". Free function so it can be unit-tested against a stub
/// `clap_plugin_tail` without a live plugin.
///
/// # Safety
/// Each pointer must be null or live: `tail_ext` the tail extension struct
/// `plugin` returned (or a stub whose `get` is sound for `plugin`), and `plugin` a
/// live instance, called on the main or audio thread as CLAP permits for `get`.
pub(in crate::clap_wrapper) unsafe fn read_tail_ext(
    tail_ext: *const clap_plugin_tail,
    plugin: *const clap_plugin,
) -> u32 {
    if tail_ext.is_null() || plugin.is_null() {
        return 0;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*tail_ext).get } {
        // SAFETY: the extension's `get`, matched as `Some`, on the live non-null
        // instance it belongs to (this fn's contract).
        Some(get) => unsafe { get(plugin) },
        None => 0,
    }
}
