//! CLAP refusal and error types shared by the wrapper's control path.

use crate::clap_module::ClapModuleError;
use crate::scanner::ScanError;
use std::path::PathBuf;

/// Which way a CLAP audio port carries signal, as a refusal names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortDirection {
    Input,
    Output,
}

impl PortDirection {
    const fn label(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Output => "output",
        }
    }
}

/// Why a CLAP plugin could not be loaded, saved, restored, re-activated, or
/// driven through its editor.
///
/// Every variant is built on the control path. The process path reports a
/// refusal through flags and never builds one of these.
#[derive(Debug)]
pub enum ClapError {
    /// The plugin path does not resolve to a loadable library.
    LibraryPath(ScanError),
    /// The dynamic loader refused the library.
    LibraryNotLoaded {
        plugin_path: String,
        cause: libloading::Error,
    },
    /// The library exports no `clap_entry`.
    NoEntrySymbol {
        plugin_path: String,
        cause: libloading::Error,
    },
    /// The library's `clap_entry` is null.
    NullEntry,
    /// The plugin path contains a NUL byte.
    InvalidPluginPath,
    /// `clap_entry.init` returned false.
    EntryInitFailed,
    /// The entry has no `get_factory`.
    NoFactoryLookup,
    /// The entry returned no plugin factory.
    NullFactory,
    /// The plugin id contains a NUL byte.
    InvalidPluginId,
    /// The factory has no `create_plugin`.
    NoCreatePlugin,
    /// The factory returned no instance for the id.
    InstanceNotCreated { plugin_id: String },
    /// `plugin.init` returned false.
    PluginInitFailed,
    /// The plugin requires real-time rendering and was asked to render offline.
    RequiresRealtime { name: String },
    /// `clap.render` refused offline rendering.
    OfflineRefused { name: String },
    /// `clap.audio-ports` has no `count`.
    AudioPortsNoCount { direction: PortDirection },
    /// `clap.audio-ports` reports more ports than the runtime carries.
    AudioPortCountExceedsBounds { direction: PortDirection },
    /// `clap.audio-ports` has no `get`.
    AudioPortsNoInfo { direction: PortDirection },
    /// `clap.audio-ports` returned false for a port it counted.
    AudioPortNoInfo {
        direction: PortDirection,
        index: u32,
    },
    /// A declared port carries zero channels, or the total overflows.
    PortChannelCountUnusable { direction: PortDirection },
    /// The declared ports carry more channels than the runtime carries.
    AudioChannelCountExceedsBounds { direction: PortDirection },
    /// `state.load` returned false.
    StateLoadFailed { name: String },
    /// `state.save` returned false.
    StateSaveRefused { name: String },
    /// The plugin has no editor.
    GuiUnsupported,
    /// The editor is already open.
    GuiAlreadyOpen,
    /// `gui.is_api_supported` refused this platform's embedded API.
    EmbeddedGuiUnsupported { name: String },
    /// `clap.gui` has no `create`.
    GuiNoCreate,
    /// `gui.create` returned false.
    GuiCreateFailed { name: String },
    /// `gui.set_parent` returned false.
    GuiSetParentFailed { name: String },
    /// The command fixture has no open editor to resize.
    FixtureNoEditorToResize,
    /// The command fixture has no open editor to re-scale.
    FixtureNoEditorToRescale,
    /// The open editor cannot be resized by the host.
    NoResizableEditor { name: String },
    /// No editor is open to resize.
    NoEditorToResize { name: String },
    /// `gui.adjust_size` refused the request.
    EditorSizeRefused { name: String },
    /// `gui.set_size` refused the adjusted size.
    AdjustedSizeRefused { name: String },
    /// The display scale is not finite and positive.
    InvalidContentScale { name: String, scale: f64 },
    /// No editor is open to re-scale.
    NoEditorToRescale { name: String },
    /// `gui.get_size` states no size at the new display scale.
    NoSizeAtScale { name: String },
    /// The module file's metadata could not be read for its fingerprint.
    ModuleUnreadable {
        module: PathBuf,
        cause: std::io::Error,
    },
    /// A live instance still holds an older build of the CLAP bundle.
    SharedBuildOutdated { key: PathBuf },
    /// `plugin.activate` returned false after a latency change.
    LatencyReactivationFailed { name: String },
}

impl std::fmt::Display for ClapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LibraryPath(error) => write!(f, "{error}"),
            Self::LibraryNotLoaded { plugin_path, cause } => {
                write!(f, "Failed to load CLAP plugin at {plugin_path}: {cause}")
            }
            Self::NoEntrySymbol { plugin_path, cause } => {
                write!(f, "No clap_entry symbol in {plugin_path}: {cause}")
            }
            Self::NullEntry => f.write_str("clap_entry symbol is null"),
            Self::InvalidPluginPath => f.write_str("Invalid plugin path"),
            Self::EntryInitFailed => f.write_str("clap_entry.init() returned false"),
            Self::NoFactoryLookup => f.write_str("clap_entry has no get_factory"),
            Self::NullFactory => f.write_str("Plugin factory is null"),
            Self::InvalidPluginId => f.write_str("Invalid plugin ID"),
            Self::NoCreatePlugin => f.write_str("Factory has no create_plugin function"),
            Self::InstanceNotCreated { plugin_id } => {
                write!(f, "Failed to create plugin instance: {plugin_id}")
            }
            Self::PluginInitFailed => f.write_str("plugin.init() returned false"),
            Self::RequiresRealtime { name } => write!(
                f,
                "[CLAP] '{name}' requires real-time rendering and cannot render offline"
            ),
            Self::OfflineRefused { name } => write!(f, "[CLAP] '{name}' refused to render offline"),
            Self::AudioPortsNoCount { direction } => write!(
                f,
                "CLAP {} audio-ports has no count callback",
                direction.label()
            ),
            Self::AudioPortCountExceedsBounds { direction } => write!(
                f,
                "CLAP {} audio port count exceeds runtime bounds",
                direction.label()
            ),
            Self::AudioPortsNoInfo { direction } => write!(
                f,
                "CLAP {} audio-ports has no info callback",
                direction.label()
            ),
            Self::AudioPortNoInfo { direction, index } => write!(
                f,
                "CLAP {} audio port {index} returned no port info",
                direction.label()
            ),
            Self::PortChannelCountUnusable { direction } => write!(
                f,
                "CLAP {} port declares an unusable channel count",
                direction.label()
            ),
            Self::AudioChannelCountExceedsBounds { direction } => write!(
                f,
                "CLAP {} audio channel count exceeds runtime bounds",
                direction.label()
            ),
            Self::StateLoadFailed { name } => write!(f, "[CLAP] state.load() failed for {name}"),
            Self::StateSaveRefused { name } => {
                write!(f, "[CLAP] '{name}' refused to save its state")
            }
            Self::GuiUnsupported => f.write_str("Plugin does not support GUI"),
            Self::GuiAlreadyOpen => f.write_str("GUI is already open"),
            Self::EmbeddedGuiUnsupported { name } => write!(
                f,
                "Plugin '{name}' does not support embedded GUI on this platform"
            ),
            Self::GuiNoCreate => f.write_str("Plugin GUI has no create function"),
            Self::GuiCreateFailed { name } => write!(f, "Plugin '{name}' gui.create() failed"),
            Self::GuiSetParentFailed { name } => {
                write!(f, "Plugin '{name}' gui.set_parent() failed")
            }
            Self::FixtureNoEditorToResize => f.write_str("Plugin has no open editor to resize"),
            Self::FixtureNoEditorToRescale => f.write_str("Plugin has no open editor to re-scale"),
            Self::NoResizableEditor { name } => {
                write!(f, "Plugin '{name}' has no resizable open editor")
            }
            Self::NoEditorToResize { name } => {
                write!(f, "Plugin '{name}' has no open editor to resize")
            }
            Self::EditorSizeRefused { name } => {
                write!(f, "Plugin '{name}' refused the requested editor size")
            }
            Self::AdjustedSizeRefused { name } => write!(
                f,
                "Plugin '{name}' refused to move to the adjusted editor size"
            ),
            Self::InvalidContentScale { name, scale } => write!(
                f,
                "Plugin '{name}' cannot be told a display scale of {scale}"
            ),
            Self::NoEditorToRescale { name } => {
                write!(f, "Plugin '{name}' has no open editor to re-scale")
            }
            Self::NoSizeAtScale { name } => write!(
                f,
                "Plugin '{name}' states no editor size at the new display scale"
            ),
            Self::ModuleUnreadable { module, cause } => {
                write!(f, "Cannot read CLAP module {}: {cause}", module.display())
            }
            Self::SharedBuildOutdated { key } => write!(
                f,
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                key.display()
            ),
            Self::LatencyReactivationFailed { name } => write!(
                f,
                "[CLAP] reactivation for latency change failed for {name}"
            ),
        }
    }
}

impl std::error::Error for ClapError {}

impl From<ScanError> for ClapError {
    fn from(error: ScanError) -> Self {
        Self::LibraryPath(error)
    }
}

impl From<ClapModuleError> for ClapError {
    fn from(error: ClapModuleError) -> Self {
        match error {
            ClapModuleError::LibraryPath(error) => Self::LibraryPath(error),
            ClapModuleError::Unreadable { module, cause } => {
                Self::ModuleUnreadable { module, cause }
            }
            ClapModuleError::CannotLoad { bundle, cause } => Self::LibraryNotLoaded {
                plugin_path: bundle.to_string_lossy().into_owned(),
                cause,
            },
            ClapModuleError::NoEntrySymbol { bundle, cause } => Self::NoEntrySymbol {
                plugin_path: bundle.to_string_lossy().into_owned(),
                cause,
            },
            ClapModuleError::NullEntry { .. } => Self::NullEntry,
            ClapModuleError::InvalidPath { .. } => Self::InvalidPluginPath,
            ClapModuleError::InitRefused { .. } => Self::EntryInitFailed,
            ClapModuleError::SharedBuildOutdated { key } => Self::SharedBuildOutdated { key },
        }
    }
}
