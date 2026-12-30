use crate::vst3_host::Vst3HostContext;
use crate::vst3_module::cache::{
    module_file_fingerprint, shared_module, ModuleCache, ModuleFileFingerprint, ModuleResidency,
};
use crate::vst3_module::platform;
use crate::vst3_module::ModuleError;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use vst3::Steinberg::{IPluginFactory, PFactoryInfo, PFactoryInfo_::FactoryFlags_};
use vst3::{ComPtr, Steinberg::IPluginFactoryTrait};

type GetPluginFactory = unsafe extern "C" fn() -> *mut IPluginFactory;

/// One opened VST3 module and the factory it published.
///
/// **Field order is drop order and it is load bearing.** The format's teardown
/// order is: release the factory, run the module's exit function, unload. The
/// factory is declared first so its `Drop` runs before the platform handle's,
/// which is the one that runs exit and unload. Reordering these two calls the
/// module's exit while the host still holds a live reference into it.
pub struct Vst3Module {
    factory: ComPtr<IPluginFactory>,
    /// `None` once the module has been deliberately kept resident — see
    /// [`Vst3Module::open`] on `kComponentNonDiscardable`.
    ///
    /// Held for its `Drop`, and read only for whether it is there: dropping it
    /// is what runs the module's exit function and unloads the image, and
    /// taking it is what makes a non-discardable module outlive this host
    /// object.
    platform: Option<platform::LoadedModule>,
    /// The host context this module's *factory* was given.
    ///
    /// The module's own, not a caller's: one module is shared by every instance
    /// created from it, so a context borrowed from whichever instance happened to
    /// load it first would be freed while the factory still points at it. Last
    /// field, and therefore last dropped, so nothing the factory or the image
    /// might touch outlives it.
    #[allow(dead_code)]
    host: Vst3HostContext,
}

// SAFETY: the fields are a factory COM pointer, the platform module handle and
// the host context. A wrapper may carry its `Arc` to another thread but never
// touches it there (it is held only for `Drop`); the factory is called only by
// construction and scanning, and the last `Arc` drops with its wrapper on the
// host UI thread (the crate's lifecycle contract), so exit and unload run there.
unsafe impl Send for Vst3Module {}
// SAFETY: `&Vst3Module` exposes only `factory()`, whose callers are wrapper
// construction and the scanner, both on the thread that opened the module;
// sharing the `Arc` itself touches only Rust's atomic count, not COM state.
unsafe impl Sync for Vst3Module {}

impl Vst3Module {
    /// Load a bundle, run its entry point, and take its factory — or hand back
    /// the module this process already has open for that bundle.
    ///
    /// The module's own host context is handed to
    /// `IPluginFactory3::setHostContext` the moment the factory is in hand,
    /// because that is the only window in which a factory that needs host
    /// services has them before it is asked to create anything. A factory that is
    /// not an `IPluginFactory3` has no such call and is not an error.
    pub fn open(bundle_path: &Path) -> Result<Arc<Self>, ModuleError> {
        // The bundle is identified by the path the filesystem agrees on, so two
        // routes to the same module — a symlinked scan root, a relative path —
        // are one cache entry rather than two loads of one image. A path that
        // cannot be canonicalised is used as given; the load below then fails
        // with the reason.
        let key = bundle_path
            .canonicalize()
            .unwrap_or_else(|_| bundle_path.to_path_buf());
        shared_module(
            &LOADED_MODULES,
            key,
            || {
                let module_file = platform::LoadedModule::module_file(bundle_path)?;
                module_file_fingerprint(&module_file)
            },
            || Self::load(bundle_path),
        )
    }

    fn load(bundle_path: &Path) -> Result<Arc<Self>, ModuleError> {
        let platform = platform::LoadedModule::open(bundle_path)?;
        let Some(entry) = platform.plugin_factory_entry() else {
            return Err(ModuleError::NoGetPluginFactory {
                bundle: bundle_path.to_path_buf(),
            });
        };
        // SAFETY: `entry` is the non-null address of the module's exported
        // `GetPluginFactory`, whose VST3 signature is `IPluginFactory* ()`.
        let get_plugin_factory: GetPluginFactory = unsafe { std::mem::transmute(entry) };
        // SAFETY: the module is loaded and entered (`platform` is alive), which
        // is the only precondition `GetPluginFactory` has.
        let raw_factory = unsafe { get_plugin_factory() };
        // SAFETY: `GetPluginFactory` returns null or an owned reference to a
        // live factory, which `from_raw` adopts without an extra AddRef.
        let factory = unsafe { ComPtr::from_raw(raw_factory) }.ok_or_else(|| {
            ModuleError::NoPluginFactory {
                bundle: bundle_path.to_path_buf(),
            }
        })?;

        let host = Vst3HostContext::new();
        set_host_context(&factory, host.as_unknown());

        let keep_resident = factory_is_non_discardable(&factory);
        Ok(Arc::new(Self {
            factory,
            // A module whose factory declares `kComponentNonDiscardable` states
            // that its classes must survive the factory's release, so the
            // handle is kept for the life of the process rather than unloaded.
            platform: if keep_resident {
                std::mem::forget(platform);
                None
            } else {
                Some(platform)
            },
            host,
        }))
    }

    pub fn factory(&self) -> &ComPtr<IPluginFactory> {
        &self.factory
    }
}

impl ModuleResidency for Vst3Module {
    /// A `kComponentNonDiscardable` module's platform handle was forgotten at
    /// load, which is what keeps it resident.
    fn stays_resident(&self) -> bool {
        self.platform.is_none()
    }
}

/// Every VST3 module this process has open, by canonical bundle path.
///
/// A VST3 bundle's module is one shared library. Loading a bundle twice runs its entry point
/// twice and unloading either copy takes the image away from the other, while
/// two instances of one plugin — the second reverb on the second track — are
/// completely ordinary. So its module is loaded once and shared, and the image is
/// unloaded only when the last holder lets go.
///
/// An entry holds a discardable module only weakly, so it is never the thing
/// keeping a module loaded. A module that stays resident whatever happens is
/// held strongly: its image cannot go away, and dropping the factory would only
/// make the next open enter that image again.
static LOADED_MODULES: LazyLock<ModuleCache<Vst3Module, ModuleFileFingerprint>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Hand the host context to a factory that can take one.
///
/// Free function rather than inline so the "only when it is an
/// `IPluginFactory3`" rule is stated once and can be read without the loading
/// code around it.
fn set_host_context(
    factory: &ComPtr<IPluginFactory>,
    host_context: *mut vst3::Steinberg::FUnknown,
) {
    if host_context.is_null() {
        return;
    }
    let Some(factory3) = factory.cast::<vst3::Steinberg::IPluginFactory3>() else {
        return;
    };
    // SAFETY: `factory3` is a live reference from `queryInterface`; the only
    // caller, `Vst3Module::load`, passes the non-null `FUnknown` of the module's
    // own host context, a field dropped after the factory.
    unsafe {
        use vst3::Steinberg::IPluginFactory3Trait;
        factory3.setHostContext(host_context);
    }
}

/// Whether the factory declared that its classes may never be discarded.
pub fn factory_is_non_discardable(factory: &ComPtr<IPluginFactory>) -> bool {
    let Some(info) = factory_info(factory) else {
        return false;
    };
    // The flag constant is `c_int` on Windows and `c_uint` elsewhere, while
    // the field is always `i32`; reinterpreting the bytes is the same bits.
    let non_discardable = i32::from_ne_bytes(FactoryFlags_::kComponentNonDiscardable.to_ne_bytes());
    info.flags & non_discardable != 0
}

/// The factory's own `PFactoryInfo`, or `None` when it refuses to describe
/// itself.
pub fn factory_info(factory: &ComPtr<IPluginFactory>) -> Option<PFactoryInfo> {
    // SAFETY: `PFactoryInfo` is a plain C struct of byte arrays and an
    // integer, for which all-zero bytes are a valid value.
    let mut info: PFactoryInfo = unsafe { std::mem::zeroed() };
    // SAFETY: the `ComPtr` holds a reference on a live factory, and `info` is a
    // local the plugin writes for the call's duration only.
    let result = unsafe { factory.getFactoryInfo(&mut info) };
    if result != vst3::Steinberg::kResultOk {
        return None;
    }
    Some(info)
}
