use std::path::PathBuf;

/// Why a VST3 bundle could not be resolved to a module, loaded, or shared.
///
/// Every variant is built on the control path that opens a module; none is
/// built while a plugin processes.
#[derive(Debug)]
pub enum ModuleError {
    /// The bundle's name is not UTF-8, or it has none.
    NoUsableName { bundle: PathBuf },
    /// No module exists for the architecture this host runs on.
    NoModuleForArchitecture { bundle: PathBuf },
    /// CoreFoundation cannot express the bundle path as a URL.
    UnusableUrl { bundle: PathBuf },
    /// CoreFoundation does not recognise the path as a bundle.
    NotLoadableBundle { bundle: PathBuf },
    /// CoreFoundation could not load the bundle's executable.
    ExecutableNotLoaded { bundle: PathBuf },
    /// The bundle exports no `bundleEntry`.
    NoBundleEntry { bundle: PathBuf },
    /// The bundle's `bundleEntry` returned false.
    BundleRefusedInitialization { bundle: PathBuf },
    /// The dynamic loader refused the module file.
    CannotLoad {
        module: PathBuf,
        cause: libloading::Error,
    },
    /// The module exports no `ModuleEntry`.
    NoModuleEntry { module: PathBuf },
    /// The module's `InitDll` or `ModuleEntry` returned false.
    ModuleRefusedInitialization { module: PathBuf },
    /// The module exports no `GetPluginFactory`.
    NoGetPluginFactory { bundle: PathBuf },
    /// `GetPluginFactory` returned null.
    NoPluginFactory { bundle: PathBuf },
    /// The module file's metadata could not be read for its fingerprint.
    Unreadable {
        module: PathBuf,
        cause: std::io::Error,
    },
    /// A non-discardable older build stays resident under the same key.
    ResidentBuildOutdated { key: PathBuf },
    /// A live instance still holds an older build under the same key.
    SharedBuildOutdated { key: PathBuf },
}

impl std::fmt::Display for ModuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoUsableName { bundle } => {
                write!(f, "VST3 bundle has no usable name: {}", bundle.display())
            }
            Self::NoModuleForArchitecture { bundle } => write!(
                f,
                "VST3 bundle has no module for this architecture: {}",
                bundle.display()
            ),
            Self::UnusableUrl { bundle } => write!(
                f,
                "VST3 bundle path is not a usable URL: {}",
                bundle.display()
            ),
            Self::NotLoadableBundle { bundle } => {
                write!(f, "Not a loadable VST3 bundle: {}", bundle.display())
            }
            Self::ExecutableNotLoaded { bundle } => write!(
                f,
                "VST3 bundle executable could not be loaded: {}",
                bundle.display()
            ),
            Self::NoBundleEntry { bundle } => write!(
                f,
                "VST3 bundle exports no bundleEntry: {}",
                bundle.display()
            ),
            Self::BundleRefusedInitialization { bundle } => write!(
                f,
                "VST3 bundle refused initialization: {}",
                bundle.display()
            ),
            Self::CannotLoad { module, cause } => {
                write!(f, "Cannot load {}: {cause}", module.display())
            }
            Self::NoModuleEntry { module } => write!(
                f,
                "VST3 module exports no ModuleEntry: {}",
                module.display()
            ),
            Self::ModuleRefusedInitialization { module } => write!(
                f,
                "VST3 module refused initialization: {}",
                module.display()
            ),
            Self::NoGetPluginFactory { bundle } => write!(
                f,
                "VST3 module exports no GetPluginFactory: {}",
                bundle.display()
            ),
            Self::NoPluginFactory { bundle } => write!(
                f,
                "VST3 module returned no plugin factory: {}",
                bundle.display()
            ),
            Self::Unreadable { module, cause } => {
                write!(f, "Cannot read VST3 module {}: {cause}", module.display())
            }
            Self::ResidentBuildOutdated { key } => write!(
                f,
                "An older build of {} stays loaded for the rest of this session (the plugin \
                 asks never to be unloaded); restart Sourdaw to load the updated plugin",
                key.display()
            ),
            Self::SharedBuildOutdated { key } => write!(
                f,
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                key.display()
            ),
        }
    }
}

impl std::error::Error for ModuleError {}
