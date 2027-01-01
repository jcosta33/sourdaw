//! Opening a VST3 bundle and getting its factory, per platform.
//!
//! A VST3 plugin is a *folder bundle* on every platform Sourdaw ships on, and on
//! Windows it may also be the older single-file shape: one DLL carrying the VST3
//! extension. The format deprecated that shape in VST 3.6.10, but the SDK's own
//! Windows host module still loads it, and vendors still install it, so a
//! Windows host that refuses it hides installed plugins. Only a file carrying
//! the VST3 extension is that shape; a bare DLL is not recognised as a
//! plugin at all.
//!
//! The three platforms disagree about everything except `GetPluginFactory`:
//!
//! * macOS keeps a real CFBundle and requires `bundleEntry(CFBundleRef)`, which
//!   takes the bundle handle itself. `libloading` hands back no such handle and
//!   a raw `dlopen` leaves nothing to pass, so this platform goes through
//!   CoreFoundation and no other.
//! * Windows keeps the module in the architecture-named directory under the
//!   bundle's contents, and `InitDll`/`ExitDll` are optional.
//! * Linux keeps the module in the machine-named directory under the bundle's
//!   contents, and `ModuleEntry(void*)`/`ModuleExit` are required.
//!
//! Every path rule above is a pure function taking the architecture it is
//! deciding for, so all of them are exercised on whichever platform the tests
//! happen to run on. Only the loading itself is `cfg`-gated.

/// The universal entry point: every VST3 module on every platform exports it.
const GET_PLUGIN_FACTORY: &[u8] = b"GetPluginFactory\0";

mod cache;
mod error;
mod loading;
mod paths;
mod platform;

#[cfg(test)]
mod tests;

pub use error::ModuleError;
pub use loading::{factory_info, factory_is_non_discardable, Vst3Module};
pub use paths::{
    first_existing_module, linux_machine_directory, linux_module_path, load_first_existing,
    macos_executable_path, module_info_paths, windows_architecture_directories,
    windows_load_candidates, windows_module_paths,
};

/// [`macos_executable_path`] states the convention; `bundle_executable_path`
/// reads the bundle's own answer, and only macOS can be asked.
#[cfg(target_os = "macos")]
pub use platform::bundle_executable_path;
