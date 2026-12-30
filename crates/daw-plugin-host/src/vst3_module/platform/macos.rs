use crate::vst3_module::{macos_executable_path, ModuleError, GET_PLUGIN_FACTORY};
use core_foundation_sys::base::{CFRelease, CFTypeRef};
use core_foundation_sys::bundle::{
    CFBundleCopyExecutableURL, CFBundleCreate, CFBundleGetFunctionPointerForName,
    CFBundleLoadExecutableAndReturnError, CFBundleRef, CFBundleUnloadExecutable,
};
use core_foundation_sys::error::CFErrorRef;
use core_foundation_sys::string::{
    kCFStringEncodingUTF8, CFStringCreateWithBytes, CFStringRef,
};
use core_foundation_sys::url::{
    CFURLCreateFromFileSystemRepresentation, CFURLGetFileSystemRepresentation, CFURLRef,
};
use std::ffi::c_void;
use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};

type BundleEntry = unsafe extern "C" fn(CFBundleRef) -> bool;
type BundleExit = unsafe extern "C" fn() -> bool;

/// `PATH_MAX` on macOS, which is the buffer size
/// `CFURLGetFileSystemRepresentation` is documented against.
const MAX_FILE_SYSTEM_PATH_BYTES: usize = 1024;

/// A bundle URL, as CoreFoundation's own file-system representation.
///
/// `CFURLCreateFromFileSystemRepresentation` returns null for a path
/// CoreFoundation cannot express, which is the only failure it has.
///
/// # Safety
/// No pointer precondition; the returned URL follows CoreFoundation's
/// create rule, so the caller owns it and must `CFRelease` it exactly once.
unsafe fn file_system_url(path: &Path) -> Option<CFURLRef> {
    let bytes = path.as_os_str().as_encoded_bytes();
    // SAFETY: `bytes` is a live slice whose length is passed beside it, and
    // a null allocator selects the default one, as the API documents.
    let url = unsafe {
        CFURLCreateFromFileSystemRepresentation(
            std::ptr::null(),
            bytes.as_ptr(),
            bytes.len() as isize,
            true as u8,
        )
    };
    (!url.is_null()).then_some(url)
}

/// The path a URL names, or `None` when it names no file-system location or
/// one longer than a path may be.
///
/// # Safety
/// `url` must be a live `CFURLRef`.
unsafe fn url_file_system_path(url: CFURLRef) -> Option<PathBuf> {
    let mut buffer = [0u8; MAX_FILE_SYSTEM_PATH_BYTES];
    // SAFETY: `url` is live by this fn's contract, and the buffer is a live
    // local array whose length is passed beside it.
    let written = unsafe {
        CFURLGetFileSystemRepresentation(
            url,
            true as u8,
            buffer.as_mut_ptr(),
            buffer.len() as isize,
        )
    };
    if written == 0 {
        return None;
    }
    let length = buffer.iter().position(|byte| *byte == 0)?;
    Some(PathBuf::from(OsString::from_vec(buffer[..length].to_vec())))
}

/// The executable `CFBundleCreate` would load out of this bundle.
///
/// The bundle's property list names its own `CFBundleExecutable`, and is
/// under no obligation to name it after the bundle. Asking CoreFoundation
/// is the only way to learn which file that is, and creating the bundle ref
/// loads no code — the executable is opened by
/// `CFBundleLoadExecutableAndReturnError`, which this never calls, so a
/// hostile binary is described rather than run.
///
/// `None` whenever CoreFoundation declines: not a bundle it recognises, or
/// a bundle whose named executable is not there to point at.
pub fn bundle_executable_path(bundle: &Path) -> Option<PathBuf> {
    // SAFETY: `file_system_url` has no pointer precondition; the URL it
    // returns is owned here and released below.
    let url = unsafe { file_system_url(bundle) }?;
    // SAFETY: `url` is the live URL just created; null selects the default
    // allocator.
    let bundle_ref = unsafe { CFBundleCreate(std::ptr::null(), url) };
    // SAFETY: `url` came from a create call, so this is its one release.
    unsafe { CFRelease(url as CFTypeRef) };
    if bundle_ref.is_null() {
        return None;
    }

    // SAFETY: `bundle_ref` is the non-null bundle `CFBundleCreate` returned.
    let executable_url = unsafe { CFBundleCopyExecutableURL(bundle_ref) };
    // SAFETY: `bundle_ref` came from a create call, so this is its one release.
    unsafe { CFRelease(bundle_ref as CFTypeRef) };
    if executable_url.is_null() {
        return None;
    }

    // SAFETY: `executable_url` is the non-null URL a copy call just returned.
    let executable = unsafe { url_file_system_path(executable_url) };
    // SAFETY: `executable_url` came from a copy call, so this is its one release.
    unsafe { CFRelease(executable_url as CFTypeRef) };
    executable
}

/// A loaded VST3 CFBundle whose `bundleEntry` has returned true.
pub struct LoadedModule {
    bundle: CFBundleRef,
}

/// Wrap a UTF-8 symbol name as a `CFStringRef`, or `None` when
/// CoreFoundation refuses it.
///
/// # Safety
/// No pointer precondition; the returned string follows CoreFoundation's
/// create rule, so the caller owns it and must `CFRelease` it exactly once.
unsafe fn symbol_name(name: &[u8]) -> Option<CFStringRef> {
    // SAFETY: `name` is a live slice whose length is passed beside it, and
    // a null allocator selects the default one.
    let string = unsafe {
        CFStringCreateWithBytes(
            std::ptr::null(),
            name.as_ptr(),
            name.len() as isize,
            kCFStringEncodingUTF8,
            false as u8,
        )
    };
    if string.is_null() {
        return None;
    }
    Some(string)
}

/// The address of an exported function, or `None` when the bundle has none
/// by that name.
///
/// # Safety
/// `bundle` must be a live `CFBundleRef`.
unsafe fn function_pointer(bundle: CFBundleRef, name: &[u8]) -> Option<*mut c_void> {
    // SAFETY: `symbol_name` has no pointer precondition; the string it
    // returns is owned here and released below.
    let symbol = unsafe { symbol_name(name) }?;
    // SAFETY: `bundle` is live by this fn's contract and `symbol` is the
    // non-null string just created.
    let pointer = unsafe { CFBundleGetFunctionPointerForName(bundle, symbol) };
    // SAFETY: `symbol` came from a create call, so this is its one release.
    unsafe { CFRelease(symbol as CFTypeRef) };
    if pointer.is_null() {
        return None;
    }
    Some(pointer as *mut c_void)
}

impl LoadedModule {
    /// Create the bundle, load its executable, and run `bundleEntry`.
    ///
    /// `bundleEntry` returning false is a hard failure: the module has told
    /// the host it is not usable, and every later call would be made into a
    /// module that said so.
    pub fn open(bundle_path: &Path) -> Result<Self, ModuleError> {
        // SAFETY: `file_system_url` has no pointer precondition; the URL it
        // returns is owned here and released below.
        let Some(url) = (unsafe { file_system_url(bundle_path) }) else {
            return Err(ModuleError::UnusableUrl {
                bundle: bundle_path.to_path_buf(),
            });
        };
        // SAFETY: `url` is the live URL just created; null selects the
        // default allocator.
        let bundle = unsafe { CFBundleCreate(std::ptr::null(), url) };
        // SAFETY: `url` came from a create call, so this is its one release.
        unsafe { CFRelease(url as CFTypeRef) };
        if bundle.is_null() {
            return Err(ModuleError::NotLoadableBundle {
                bundle: bundle_path.to_path_buf(),
            });
        }

        let mut error: CFErrorRef = std::ptr::null_mut();
        // SAFETY: `bundle` is the non-null bundle just created and `error`
        // is a live local the call may fill with an owned error.
        let loaded = unsafe { CFBundleLoadExecutableAndReturnError(bundle, &mut error) };
        if loaded == 0 {
            if !error.is_null() {
                // SAFETY: a non-null `error` is one the call created for
                // the caller to release, and this is its one release.
                unsafe { CFRelease(error as CFTypeRef) };
            }
            // SAFETY: `bundle` came from a create call and is released once.
            unsafe { CFRelease(bundle as CFTypeRef) };
            return Err(ModuleError::ExecutableNotLoaded {
                bundle: bundle_path.to_path_buf(),
            });
        }

        // SAFETY: `bundle` is live; this fn holds its one reference.
        let Some(entry) = (unsafe { function_pointer(bundle, b"bundleEntry") }) else {
            // SAFETY: `bundle` is live and its executable was loaded above.
            unsafe { CFBundleUnloadExecutable(bundle) };
            // SAFETY: `bundle` came from a create call and is released once.
            unsafe { CFRelease(bundle as CFTypeRef) };
            return Err(ModuleError::NoBundleEntry {
                bundle: bundle_path.to_path_buf(),
            });
        };
        // SAFETY: `entry` is the non-null address of the module's exported
        // `bundleEntry`, whose VST3 signature is `bool (CFBundleRef)`.
        let entry: BundleEntry = unsafe { std::mem::transmute(entry) };
        // SAFETY: the executable is loaded and `bundle` is its own live
        // bundle ref, the one argument `bundleEntry` takes.
        if !unsafe { entry(bundle) } {
            // SAFETY: `bundle` is live and its executable was loaded above.
            unsafe { CFBundleUnloadExecutable(bundle) };
            // SAFETY: `bundle` came from a create call and is released once.
            unsafe { CFRelease(bundle as CFTypeRef) };
            return Err(ModuleError::BundleRefusedInitialization {
                bundle: bundle_path.to_path_buf(),
            });
        }

        Ok(Self { bundle })
    }

    /// The executable [`LoadedModule::open`] loads for this bundle: the one
    /// CoreFoundation names, else the conventional stem-named path.
    pub fn module_file(bundle_path: &Path) -> Result<PathBuf, ModuleError> {
        match bundle_executable_path(bundle_path).filter(|executable| executable.is_file()) {
            Some(executable) => Ok(executable),
            None => macos_executable_path(bundle_path),
        }
    }

    pub fn plugin_factory_entry(&self) -> Option<*mut c_void> {
        // SAFETY: `self.bundle` is the live bundle this value owns the one
        // reference to until `Drop`.
        unsafe {
            function_pointer(
                self.bundle,
                &GET_PLUGIN_FACTORY[..GET_PLUGIN_FACTORY.len() - 1],
            )
        }
    }
}

impl Drop for LoadedModule {
    fn drop(&mut self) {
        // SAFETY: `self.bundle` is live: this value holds its one reference
        // until the release at the end of this drop.
        if let Some(exit) = unsafe { function_pointer(self.bundle, b"bundleExit") } {
            // SAFETY: `exit` is the non-null address of the module's exported
            // `bundleExit`, whose VST3 signature is `bool ()`.
            let exit: BundleExit = unsafe { std::mem::transmute(exit) };
            // SAFETY: only a module whose `bundleEntry` succeeded is ever
            // built, so this is the paired exit, made while still loaded.
            unsafe { exit() };
        }
        // SAFETY: `self.bundle` is live and its executable was loaded by `open`.
        unsafe { CFBundleUnloadExecutable(self.bundle) };
        // SAFETY: the one reference `open` took from `CFBundleCreate`.
        unsafe { CFRelease(self.bundle as CFTypeRef) };
    }
}
