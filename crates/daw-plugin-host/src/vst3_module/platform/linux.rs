use crate::vst3_module::{linux_module_path, ModuleError, GET_PLUGIN_FACTORY};
use libloading::os::unix::Library;
use std::ffi::c_void;
use std::path::{Path, PathBuf};

type ModuleEntry = unsafe extern "C" fn(*mut c_void) -> bool;
type ModuleExit = unsafe extern "C" fn() -> bool;

pub struct LoadedModule {
    library: Library,
}

/// Read a symbol out of a library that nothing owns for `Drop` yet.
///
/// Free rather than a method because `open` must resolve `ModuleEntry`
/// *before* a `LoadedModule` exists — see there for why.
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
    /// `ModuleEntry` takes the module's own `dlopen` handle, which is why
    /// the raw handle is recovered here rather than kept opaque.
    ///
    /// The `LoadedModule` is built only once `ModuleEntry` has succeeded.
    /// Building it first and returning `Err` afterwards would drop it, and
    /// its `Drop` calls `ModuleExit` — tearing down state a module that
    /// never entered has not built. The library is dropped directly on that
    /// path instead, which `dlclose`s the image and calls nothing.
    pub fn open(bundle_path: &Path) -> Result<Self, ModuleError> {
        let candidate = Self::module_file(bundle_path)?;
        // SAFETY: loading runs the module's initialisers; this is
        // instantiation, which the crate runs only on the host UI thread or
        // in the scan worker child, the places plugin code may run.
        let library =
            unsafe { Library::new(&candidate) }.map_err(|cause| ModuleError::CannotLoad {
                module: candidate.clone(),
                cause,
            })?;
        let handle = library.into_raw();
        // SAFETY: `handle` came from `into_raw` immediately above and is
        // owned by exactly this `Library` from here on.
        let library = unsafe { Library::from_raw(handle) };

        let Some(entry) = symbol_in::<ModuleEntry>(&library, b"ModuleEntry\0") else {
            drop(library);
            return Err(ModuleError::NoModuleEntry { module: candidate });
        };
        // SAFETY: `entry` is the exported `ModuleEntry` of `library`, still
        // loaded, and `handle` is that library's own `dlopen` handle.
        if !unsafe { entry(handle) } {
            drop(library);
            return Err(ModuleError::ModuleRefusedInitialization { module: candidate });
        }
        Ok(Self { library })
    }

    /// The module file [`LoadedModule::open`] opens for this bundle.
    pub fn module_file(bundle_path: &Path) -> Result<PathBuf, ModuleError> {
        linux_module_path(bundle_path, std::env::consts::ARCH)?.ok_or_else(|| {
            ModuleError::NoModuleForArchitecture {
                bundle: bundle_path.to_path_buf(),
            }
        })
    }

    fn symbol<T>(&self, name: &[u8]) -> Option<T> {
        symbol_in(&self.library, name)
    }

    pub fn plugin_factory_entry(&self) -> Option<*mut c_void> {
        self.symbol::<*mut c_void>(GET_PLUGIN_FACTORY)
    }
}

impl Drop for LoadedModule {
    /// Only ever reached for a module whose `ModuleEntry` returned true,
    /// which is what makes `ModuleExit` the paired call here.
    fn drop(&mut self) {
        if let Some(exit) = self.symbol::<ModuleExit>(b"ModuleExit\0") {
            // SAFETY: `exit` is the exported `ModuleExit` of `self.library`,
            // which unloads only after this body; `ModuleEntry` returned true.
            unsafe { exit() };
        }
    }
}
