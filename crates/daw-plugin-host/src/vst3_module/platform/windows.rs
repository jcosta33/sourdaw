use crate::vst3_module::{
    first_existing_module, load_first_existing, windows_load_candidates, ModuleError,
    GET_PLUGIN_FACTORY,
};
use libloading::os::windows::{
    Library, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
};
use std::ffi::c_void;
use std::path::{Path, PathBuf};

fn load_candidates(bundle_path: &Path) -> Result<Vec<PathBuf>, ModuleError> {
    windows_load_candidates(bundle_path, bundle_path.is_file(), std::env::consts::ARCH)
}

type InitDll = unsafe extern "system" fn() -> bool;
type ExitDll = unsafe extern "system" fn() -> bool;

/// Where the loader is allowed to look for a module's own dependencies.
///
/// A plugin bundle ships its vendor DLLs beside the module, so
/// `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR` is what makes them findable at all.
/// `LOAD_LIBRARY_SEARCH_DEFAULT_DIRS` is what keeps the search from falling
/// back to the standard order, which includes the process's current
/// directory — a directory a user's own double-click or a downloaded archive
/// can set, and therefore one an attacker can plant a same-named DLL in.
const SEARCH_ONLY_TRUSTED_DIRECTORIES: u32 =
    LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR;

pub struct LoadedModule {
    library: Library,
}

/// Read a symbol out of a library that nothing owns for `Drop` yet.
///
/// Free rather than a method because `open` must resolve `InitDll` *before*
/// a `LoadedModule` exists — see there for why.
fn symbol_in<T>(library: &Library, name: &[u8]) -> Option<T> {
    // SAFETY: `library` is loaded for the borrow's duration and `name` is
    // NUL-terminated at every call site; each caller names as `T` the
    // signature VST3 documents for that export.
    let symbol = unsafe { library.get::<T>(name) }.ok()?;
    // SAFETY: `symbol` dereferences to a live, initialised `T` (the export's
    // address), and `T` is a `Copy` pointer type at every call site.
    Some(unsafe { std::ptr::read(&*symbol as *const T) })
}

impl LoadedModule {
    /// `InitDll` is optional by the format's own rule, so its absence is not
    /// an error — but a present one returning false is, for the same reason
    /// it is on the other platforms.
    ///
    /// The `LoadedModule` is built only once init has succeeded. Building it
    /// first and returning `Err` afterwards would drop it, and its `Drop`
    /// calls `ExitDll` — tearing down state the module just said it never
    /// built. The library is dropped directly on that path instead, which
    /// unloads the image and calls nothing.
    pub fn open(bundle_path: &Path) -> Result<Self, ModuleError> {
        let candidates = load_candidates(bundle_path)?;
        load_first_existing(bundle_path, &candidates, Self::open_module)
    }

    /// The module file [`LoadedModule::open`] opens for this bundle.
    pub fn module_file(bundle_path: &Path) -> Result<PathBuf, ModuleError> {
        let candidates = load_candidates(bundle_path)?;
        first_existing_module(&candidates)
            .map(Path::to_path_buf)
            .ok_or_else(|| ModuleError::NoModuleForArchitecture {
                bundle: bundle_path.to_path_buf(),
            })
    }

    fn open_module(module: &Path) -> Result<Self, ModuleError> {
        // SAFETY: loading runs the module's DLL initialisers; this is
        // instantiation, which the crate runs only on the host UI thread
        // or in the scan worker child, the places plugin code may run.
        let library = unsafe { Library::load_with_flags(module, SEARCH_ONLY_TRUSTED_DIRECTORIES) }
            .map_err(|cause| ModuleError::CannotLoad {
                module: module.to_path_buf(),
                cause,
            })?;

        if let Some(init) = symbol_in::<InitDll>(&library, b"InitDll\0") {
            // SAFETY: `init` is the module's exported `InitDll`, read from
            // `library`, which stays loaded across this call.
            if !unsafe { init() } {
                drop(library);
                return Err(ModuleError::ModuleRefusedInitialization {
                    module: module.to_path_buf(),
                });
            }
        }
        Ok(Self { library })
    }

    fn symbol<T>(&self, name: &[u8]) -> Option<T> {
        symbol_in(&self.library, name)
    }

    pub fn plugin_factory_entry(&self) -> Option<*mut c_void> {
        self.symbol::<*mut c_void>(GET_PLUGIN_FACTORY)
    }
}

impl Drop for LoadedModule {
    /// Only ever reached for a module whose `InitDll` succeeded or was
    /// absent, which is what makes `ExitDll` the paired call here.
    fn drop(&mut self) {
        if let Some(exit) = self.symbol::<ExitDll>(b"ExitDll\0") {
            // SAFETY: `exit` is the exported `ExitDll` of `self.library`,
            // which unloads only after this body; init succeeded or was absent.
            unsafe { exit() };
        }
    }
}
