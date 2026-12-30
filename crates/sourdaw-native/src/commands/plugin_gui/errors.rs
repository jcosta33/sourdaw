use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::plugin_window::PluginWindowError;
use crate::host::ui_thread::UiThreadError;
use crate::state::EnginePluginControlError;
use daw_plugin_host::PluginError;
use std::fmt;
use std::sync::PoisonError;

/// Why a plugin editor command refused.
///
/// `Display` is the text the renderer receives through the napi edge. The
/// renderer matches [`Self::AlreadyOpen`]'s text.
#[derive(Debug)]
pub(crate) enum PluginGuiError {
    /// A state store's mutex was poisoned.
    Lock {
        store: &'static str,
        cause: String,
    },
    NoInstance {
        instance_id: String,
    },
    GuiUnsupported,
    AlreadyOpen,
    EditorStateChanged,
    /// The plugin's editor refused.
    Editor(PluginError),
    /// The control path refused to run an operation on the instance.
    Control(PluginControlRefusal),
    /// The control path refused an editor call, or the UI-thread hop did.
    ControlledUiCall(PluginControlError<UiThreadError>),
    /// The engine-owned instance could not be reached, or its editor call
    /// was refused.
    EngineUiCall(EnginePluginControlError<UiThreadError>),
    /// The shell's UI thread did not take the editor call.
    UiThread(UiThreadError),
    /// The window host could not create or expose the editor's window.
    Window(PluginWindowError),
    /// Another lifecycle operation held the instance's lease while closing all
    /// editors, so the editor could not be reached.
    LifecycleHeld,
    /// The command-owned store was held while closing all editors on the UI
    /// thread, so the editor could not be reached.
    CommandStoreBusy,
}

impl From<PluginControlRefusal> for PluginGuiError {
    fn from(refusal: PluginControlRefusal) -> Self {
        Self::Control(refusal)
    }
}

impl From<PluginControlError<UiThreadError>> for PluginGuiError {
    fn from(error: PluginControlError<UiThreadError>) -> Self {
        Self::ControlledUiCall(error)
    }
}

impl From<EnginePluginControlError<UiThreadError>> for PluginGuiError {
    fn from(error: EnginePluginControlError<UiThreadError>) -> Self {
        Self::EngineUiCall(error)
    }
}

impl From<UiThreadError> for PluginGuiError {
    fn from(error: UiThreadError) -> Self {
        Self::UiThread(error)
    }
}

impl From<PluginWindowError> for PluginGuiError {
    fn from(error: PluginWindowError) -> Self {
        Self::Window(error)
    }
}

impl PluginGuiError {
    pub(super) fn lock<Guard>(store: &'static str) -> impl FnOnce(PoisonError<Guard>) -> Self {
        move |error| Self::Lock {
            store,
            cause: error.to_string(),
        }
    }

    pub(super) fn no_instance(instance_id: &str) -> Self {
        Self::NoInstance {
            instance_id: instance_id.to_string(),
        }
    }
}

impl fmt::Display for PluginGuiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Lock { store, cause } => write!(f, "Failed to lock {store}: {cause}"),
            Self::NoInstance { instance_id } => write!(f, "No plugin instance: {instance_id}"),
            Self::GuiUnsupported => f.write_str("Plugin does not support GUI"),
            Self::AlreadyOpen => f.write_str("Plugin GUI is already open"),
            Self::EditorStateChanged => {
                f.write_str("Plugin editor state changed while its window was opening")
            }
            Self::Editor(error) => write!(f, "{error}"),
            Self::Control(refusal) => write!(f, "{refusal}"),
            Self::ControlledUiCall(error) => write!(f, "{error}"),
            Self::EngineUiCall(error) => write!(f, "{error}"),
            Self::UiThread(error) => write!(f, "{error}"),
            Self::Window(error) => write!(f, "{error}"),
            Self::LifecycleHeld => f.write_str(
                "Plugin instance is busy in a lifecycle transition; its editor was not closed",
            ),
            Self::CommandStoreBusy => {
                f.write_str("Command-owned plugin store is busy; editor was not closed")
            }
        }
    }
}

impl std::error::Error for PluginGuiError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Editor(error) => Some(error),
            Self::Control(refusal) => Some(refusal),
            Self::ControlledUiCall(error) => Some(error),
            Self::EngineUiCall(error) => Some(error),
            Self::UiThread(error) => Some(error),
            Self::Window(error) => Some(error),
            _ => None,
        }
    }
}
