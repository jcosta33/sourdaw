//! The initialized CLAP library DSO and its load/unload lifecycle.

use clap_sys::entry::clap_plugin_entry;
use libloading::Library;
use std::ffi::CString;
use std::path::Path;

use super::error::ClapModuleError;

/// Owns an initialized `clap_plugin_entry` and the `Library` that backs it.
///
/// `Drop::drop` runs `clap_entry.deinit()` strictly BEFORE `_library` drops
/// (Rust runs `Drop::drop` before dropping fields), so the DSO remains mapped
/// while `deinit` executes and is unloaded only after `deinit` returns.
pub(super) struct LoadedClapLibrary {
    pub(super) entry: *const clap_plugin_entry,
    /// `None` only for in-process static-entry test doubles.
    pub(super) _library: Option<Library>,
}

impl LoadedClapLibrary {
    pub(super) fn open(bundle_path: &Path, library_path: &Path) -> Result<Self, ClapModuleError> {
        // SAFETY: loading runs the bundle's initializers, which is what hosting
        // or scanning a CLAP bundle means; callers run this on the host's UI
        // thread or inside the bounded scan worker child process.
        let library =
            unsafe { Library::new(library_path) }.map_err(|cause| ClapModuleError::CannotLoad {
                bundle: bundle_path.to_path_buf(),
                cause,
            })?;

        let entry_ptr = {
            // SAFETY: CLAP defines `clap_entry` as an exported
            // `clap_plugin_entry` struct, so reading its symbol address as
            // `*const clap_plugin_entry` matches the ABI; `library` outlives
            // the `Symbol` borrow.
            let entry: libloading::Symbol<'_, *const clap_plugin_entry> = unsafe {
                library.get(b"clap_entry\0")
            }
            .map_err(|cause| ClapModuleError::NoEntrySymbol {
                bundle: bundle_path.to_path_buf(),
                cause,
            })?;
            *entry
        };

        if entry_ptr.is_null() {
            return Err(ClapModuleError::NullEntry {
                bundle: bundle_path.to_path_buf(),
            });
        }

        // SAFETY: `entry_ptr` is non-null (checked above) and points into
        // `library`, which stays loaded for the rest of this function.
        let entry_ref = unsafe { &*entry_ptr };

        let path_c = CString::new(bundle_path.to_string_lossy().as_bytes()).map_err(|_| {
            ClapModuleError::InvalidPath {
                bundle: bundle_path.to_path_buf(),
            }
        })?;

        if let Some(init_fn) = entry_ref.init {
            // SAFETY: `init_fn` is the entry's own `init`, matched as `Some`;
            // it receives the NUL-terminated bundle path kept alive by
            // `path_c`, while `library` stays loaded across the call.
            let ok = unsafe { init_fn(path_c.as_ptr()) };
            if !ok {
                // `init` returned false: the entry never entered the
                // initialized state, so `deinit` must NOT run. Dropping
                // `library` directly unloads the DSO without calling `deinit`.
                drop(library);
                return Err(ClapModuleError::InitRefused {
                    bundle: bundle_path.to_path_buf(),
                });
            }
        }

        Ok(Self {
            entry: entry_ptr,
            _library: Some(library),
        })
    }
}

impl Drop for LoadedClapLibrary {
    fn drop(&mut self) {
        if !self.entry.is_null() {
            // SAFETY: `self.entry` points to an initialized `clap_plugin_entry`
            // whose backing `_library` is still mapped (`Drop::drop` runs
            // before struct fields drop). Every `ClapWrapper` holding this
            // module has already destroyed its `clap_plugin` before dropping
            // its `Arc<ClapModule>`.
            let deinit = unsafe { (*self.entry).deinit };
            if let Some(deinit_fn) = deinit {
                // SAFETY: `deinit_fn` is the initialized entry's own callback,
                // matched as `Some`, called once while `_library` is live.
                unsafe { deinit_fn() };
            }
        }
    }
}
