use super::plugin_types::HostBackend;
use super::scan_budget::MAX_SCAN_REQUEST_PATHS;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::instance_id::InstanceIdRefusal;
use crate::host::dormant_attach_wake::AttachHold;
use crate::host::native_bridge::ParameterWriteError;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::PluginStateError;
use crate::host::plugin_scan_policy::ScanPathRefusal;
use crate::host::ui_thread::UiThreadError;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_engine::CommandError;
use daw_plugin_host::PluginError;
use std::fmt;
use std::path::PathBuf;
use std::sync::PoisonError;

/// Why a plugin scan, load, unload or control command refused.
///
/// `Display` is the text the renderer receives through the napi edge, which
/// converts with `to_string()`; each message is byte-identical to the one it
/// replaced (ADR 0059). [`Self::Recorded`] passes through text this module
/// does not build: the registry store records a refusal's text.
#[derive(Debug)]
pub(crate) enum PluginCommandError {
    /// A state store's mutex was poisoned.
    Lock {
        store: &'static str,
        cause: String,
    },
    ScanInProgress,
    TooManyScanPaths {
        count: usize,
    },
    HostedDocumentChanged,
    HostedRestoreSuperseded,
    ScanTask(tokio::task::JoinError),
    RegistryLookupTask(tokio::task::JoinError),
    NotInRegistry {
        plugin_id: String,
    },
    /// The refusal the registry store recorded for this key earlier.
    Recorded(String),
    AlreadyBeingLookedFor {
        name: String,
        path: String,
    },
    AlreadyBeingChecked {
        name: String,
        path: String,
    },
    NotAuthorized {
        name: String,
        path: String,
        refusal: ScanPathRefusal,
    },
    ResolvesElsewhere {
        name: String,
        path: String,
        resolved: PathBuf,
    },
    ChangedBeforeOpen {
        name: String,
        path: String,
    },
    /// A scan quarantined the binary: its helper crashed or timed out.
    Quarantined {
        name: String,
        path: String,
        reason: String,
    },
    RescanDidNotFinish {
        name: String,
        path: String,
        reason: String,
    },
    RescanTimedOutTwice {
        name: String,
        path: String,
        reason: String,
    },
    GoneFromLastKnownPath {
        name: String,
        path: String,
        reason: String,
    },
    ChangedSinceScanned {
        name: String,
        path: String,
        reason: String,
    },
    UnknownFormat {
        format: String,
    },
    /// A recognised format the scanner refuses, in the scanner's own words.
    FormatNotHosted(&'static str),
    NoHostBackend {
        format: &'static str,
    },
    MissingDescriptorId {
        backend: HostBackend,
        path: String,
        plugin_id: String,
    },
    /// The plugin backend refused: construction, or a state read or restore.
    Runtime(PluginError),
    InstanceAlreadyExists {
        instance_id: String,
    },
    SessionFull,
    ActivationFailed {
        name: String,
    },
    ActivationRateMismatch {
        name: String,
        runtime_rate: f64,
        engine_rate: f64,
    },
    /// The engine refused a command.
    Engine(CommandError),
    /// The graph registry could not report a touched strip.
    Graph(GraphRefusal),
    /// The control path refused to run an operation on the instance.
    Control(PluginControlRefusal),
    /// The host refused a parameter write.
    ParameterWrite(ParameterWriteError),
    /// The control path refused a state read, or the read failed.
    StateRead(PluginControlError<PluginStateError>),
    /// The control path refused a state restore, or the plugin did.
    StateWrite(PluginControlError<PluginError>),
    /// The shell's UI thread did not take the call.
    UiThread(UiThreadError),
    RuntimeGateHeld,
    LifecycleHeld,
    /// A control call is still inside this dormant instance, so it cannot be
    /// handed to the engine yet.
    DormantCallInFlight,
    NoEngineRunning,
    EngineNotRunning,
    NoInstance {
        instance_id: String,
    },
    NoEngineInstance {
        instance_id: String,
    },
    /// A renderer value that is not a number a plugin can be given.
    NonFiniteValue {
        value: f64,
    },
    /// A renderer value that is not a number a plugin can be asked the text of.
    NonFiniteTextQuery {
        value: f64,
    },
    /// An instance id the renderer would drop; see [`check_instance_id`].
    InvalidInstanceId(InstanceIdRefusal),
}

impl PluginCommandError {
    /// The refusal for a poisoned `store`, for `map_err`.
    pub(crate) fn lock<Guard>(store: &'static str) -> impl FnOnce(PoisonError<Guard>) -> Self {
        move |error| Self::poisoned(store, &error)
    }

    /// The same refusal, leaving the poisoned guard with the caller.
    pub(crate) fn poisoned<Guard>(store: &'static str, error: &PoisonError<Guard>) -> Self {
        Self::Lock {
            store,
            cause: error.to_string(),
        }
    }
}

impl fmt::Display for PluginCommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Lock { store, cause } => write!(f, "Failed to lock {store}: {cause}"),
            Self::HostedDocumentChanged => f.write_str("The hosted plugin document changed. Try again from the current project."),
            Self::HostedRestoreSuperseded => f.write_str("The hosted plugin instance changed during state restore."),
            Self::ScanInProgress => f.write_str("Plugin scan already in progress"),
            Self::TooManyScanPaths { count } => write!(
                f,
                "Plugin scan request names {count} paths, more than the {MAX_SCAN_REQUEST_PATHS} a single scan accepts"
            ),
            Self::ScanTask(error) => write!(f, "Plugin scan task failed: {error}"),
            Self::RegistryLookupTask(error) => write!(f, "Plugin registry lookup failed: {error}"),
            Self::NotInRegistry { plugin_id } => write!(
                f,
                "Plugin {plugin_id} is not in the plugin registry and no scanned location is recorded for it. Scan the folder it is installed in to add it."
            ),
            Self::Recorded(reason) => f.write_str(reason),
            Self::InvalidInstanceId(refusal) => write!(f, "{refusal}"),
            Self::Control(refusal) => write!(f, "{refusal}"),
            Self::ParameterWrite(error) => write!(f, "{error}"),
            Self::StateRead(error) => write!(f, "{error}"),
            Self::StateWrite(error) => write!(f, "{error}"),
            Self::UiThread(error) => write!(f, "{error}"),
            Self::Graph(refusal) => write!(f, "{refusal}"),
            Self::AlreadyBeingLookedFor { name, path } => write!(
                f,
                "Plugin '{name}' is already being looked for at {path}. Try again once that finishes."
            ),
            Self::AlreadyBeingChecked { name, path } => write!(
                f,
                "Plugin '{name}' is already being checked at {path}. Try again once that finishes."
            ),
            Self::NotAuthorized {
                name,
                path,
                refusal,
            } => write!(f, "Plugin '{name}' will not be loaded from {path}: {refusal}"),
            Self::ResolvesElsewhere {
                name,
                path,
                resolved,
            } => write!(
                f,
                "Plugin '{name}' will not be loaded from {path}: it now resolves to {}, not the location that was checked.",
                resolved.display()
            ),
            Self::ChangedBeforeOpen { name, path } => write!(
                f,
                "Plugin '{name}' at {path} changed after it was checked and before it was opened. Load it again to check it afresh."
            ),
            Self::Quarantined { name, path, reason } => write!(
                f,
                "Plugin '{name}' at {path} will not be loaded: a plugin scan quarantined it ({reason}). Retry quarantined plugins from the plugin scan settings once it has been fixed or updated."
            ),
            Self::RescanDidNotFinish { name, path, reason } => write!(
                f,
                "Plugin '{name}' at {path} could not be checked: {reason}. The check did not finish in time and nothing was decided about the plugin — try loading it again."
            ),
            Self::RescanTimedOutTwice { name, path, reason } => write!(
                f,
                "Plugin '{name}' at {path} could not be checked: {reason} on two attempts, so it will not be checked again this session. Rescan the folder it lives in."
            ),
            Self::GoneFromLastKnownPath { name, path, reason } => write!(
                f,
                "Plugin '{name}' could not be loaded from its last known location {path}: {reason}. It has been moved, removed or replaced since it was scanned — reinstall it there, or scan the folder it lives in now."
            ),
            Self::ChangedSinceScanned { name, path, reason } => write!(
                f,
                "Plugin '{name}' at {path} has changed since it was scanned and could not be checked again: {reason}. Rescan the folder it lives in."
            ),
            Self::UnknownFormat { format } => write!(f, "Unknown plugin format: {format}"),
            Self::FormatNotHosted(refusal) => f.write_str(refusal),
            Self::NoHostBackend { format } => {
                write!(f, "No host backend for plugin format {format}")
            }
            Self::MissingDescriptorId {
                backend,
                path,
                plugin_id,
            } => write!(
                f,
                "{} plugin {path} reports no descriptor id in the registry entry for {plugin_id}. Rescan the plugin directory.",
                backend.display_name()
            ),
            Self::Runtime(error) => write!(f, "{error}"),
            Self::InstanceAlreadyExists { instance_id } => {
                write!(f, "Plugin instance already exists: {instance_id}")
            }
            Self::SessionFull => write!(
                f,
                "the session hosts its maximum of {HOSTED_PLUGIN_RESERVE} native plugin instances"
            ),
            Self::ActivationFailed { name } => {
                write!(f, "plugin '{name}' failed to activate for engine-owned runtime")
            }
            Self::ActivationRateMismatch {
                name,
                runtime_rate,
                engine_rate,
            } => write!(
                f,
                "Cannot attach plugin '{name}': it was activated at {runtime_rate} Hz but the engine renders at {engine_rate} Hz"
            ),
            Self::Engine(error) => write!(f, "{error}"),
            Self::RuntimeGateHeld => {
                f.write_str("the plugin runtime gate is held by another operation")
            }
            Self::LifecycleHeld => f.write_str("a load or unload holds this instance"),
            Self::DormantCallInFlight => {
                f.write_str("a control call is still running inside this instance")
            }
            Self::NoEngineRunning => f.write_str("no native engine is running"),
            Self::EngineNotRunning => f.write_str("Native engine not running"),
            Self::NoInstance { instance_id } => write!(f, "No plugin instance: {instance_id}"),
            Self::NoEngineInstance { instance_id } => {
                write!(f, "No engine plugin for instance {instance_id}")
            }
            Self::NonFiniteValue { value } => {
                write!(f, "A plugin parameter cannot take a non-finite value: {value}")
            }
            Self::NonFiniteTextQuery { value } => {
                write!(f, "Cannot ask a plugin for the text of a non-finite value: {value}")
            }
        }
    }
}

/// What a refused engine attach owes the re-attach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachDebt {
    /// A counted transient hold, paid by its release.
    Hold(AttachHold),
    /// Command-ring room, due at once
    /// ([`dormant_attach_wake::owe_reattach_now`]).
    RingRoom,
}

impl PluginCommandError {
    /// What this refusal of an engine attach owes, if anything. A dormant
    /// call's refusal owes its wake to the refused runtime itself, where the
    /// attach still has it (`take_dormant_for_attach`).
    ///
    /// A full ring and a reservation the callback did not drain for are
    /// transient; a reclaimer that is gone is an engine going away, and owes
    /// nothing a later pass could pay.
    pub(crate) fn attach_debt(&self) -> Option<AttachDebt> {
        match self {
            Self::LifecycleHeld => Some(AttachDebt::Hold(AttachHold::LifecycleLease)),
            Self::RuntimeGateHeld => Some(AttachDebt::Hold(AttachHold::RuntimeGate)),
            Self::Engine(CommandError::QueueFull | CommandError::ChannelSwapStalled) => {
                Some(AttachDebt::RingRoom)
            }
            _ => None,
        }
    }
}

impl std::error::Error for PluginCommandError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::ScanTask(error) | Self::RegistryLookupTask(error) => Some(error),
            Self::NotAuthorized { refusal, .. } => Some(refusal),
            Self::Runtime(error) => Some(error),
            Self::Engine(error) => Some(error),
            Self::Graph(refusal) => Some(refusal),
            Self::Control(refusal) => Some(refusal),
            Self::ParameterWrite(error) => Some(error),
            Self::StateRead(error) => Some(error),
            Self::StateWrite(error) => Some(error),
            Self::UiThread(error) => Some(error),
            _ => None,
        }
    }
}
