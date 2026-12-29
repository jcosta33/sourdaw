use crate::commands::plugins::{create_hosted_runtime, HostBackend, PluginCommandError};
use crate::host::native_bridge::SharedHostedPlugin;
#[cfg(test)]
use crate::host::plugin_folder_grants::ForbiddenRoots;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderControl;
use daw_plugin_host::{HostedRuntime, PluginError, ProcessMode};
#[cfg(test)]
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// How long the control path waits for an offline instance's seam. Nothing
/// else holds it — the instance is this render's alone — so the bound only
/// stops a wedged plugin from parking the render forever.
pub(crate) const OFFLINE_CONTROL_TIMEOUT: Duration = Duration::from_secs(2);

/// How an offline render reads a live instance's state, from the very runtime
/// whose load the offline instance is built from. The state is the world the
/// read happens in; production reads the runtime alone ([`read_live_state`]).
pub(crate) type CaptureState = fn(
    &SharedHostedPlugin,
    &AppState,
    &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError>;

/// Read a live engine instance's state chunk: refused, not drained, while its
/// parameter writes wait for the live engine — what the state save does for
/// the same instance (`plugins::read_plugin_state_chunk`). The wait for the
/// instance's control gate is the state save's own, deadline and verdict
/// included, except that it ends when `render_control` is cancelled.
pub(crate) fn read_live_state(
    runtime: &SharedHostedPlugin,
    _state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    runtime
        .get_state_after_pending_parameters_drain_unless(OFFLINE_CONTROL_TIMEOUT, &|| {
            let cancelled = render_control.is_cancelled();
            #[cfg(test)]
            super::tests::note_gate_wait_cancel_read(cancelled);
            cancelled
        })
        .map_err(PluginCommandError::StateRead)
}

/// A test's look at every built instance just before the render.
#[cfg(test)]
pub(crate) type AfterBuild = Box<dyn Fn(&[Arc<SharedHostedPlugin>]) + Send + Sync>;

/// A test's change to the live records between the mapping and the build.
#[cfg(test)]
pub(crate) type AfterMapping = Box<dyn Fn(&AppState) + Send + Sync>;

/// How an offline render builds a runtime once its file is vetted.
pub(crate) type ConstructRuntime =
    fn(HostBackend, &str, &str, f64, ProcessMode) -> Result<HostedRuntime, PluginError>;

/// What an offline render reaches the plugin world through. Production has
/// exactly one value ([`Self::production`]); a test swaps a seam to drive a
/// refusal no real plugin can be made to give, or vets against its own folder.
pub(crate) struct OfflinePluginSeams {
    pub(crate) scan_policy: PluginScanPolicy,
    pub(crate) capture_state: CaptureState,
    pub(crate) construct: ConstructRuntime,
    /// Run over every built instance just before the render, so a test can
    /// put one in a state no real plugin can be made to reach on cue.
    #[cfg(test)]
    pub(crate) after_build: Option<AfterBuild>,
    /// Run once the render holds its slot and before it maps anything, so a
    /// test can hold the slot.
    #[cfg(test)]
    pub(crate) after_admission: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run once the batch is mapped against the hosted instances and before
    /// any is built, so a test can change the live records in between.
    #[cfg(test)]
    pub(crate) after_mapping: Option<AfterMapping>,
    /// Run for each instance once it is constructed and the runtime gate is
    /// free again, just before its live state is restored into it.
    #[cfg(test)]
    pub(crate) before_restore: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run for each instance whose restore left a controller re-read due, just
    /// before the build looks for a cancel and posts it.
    #[cfg(test)]
    pub(crate) before_re_read: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run for each instance just before its build waits on the runtime gate,
    /// so a test can cancel the render while it waits there.
    #[cfg(test)]
    pub(crate) before_runtime_gate: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run once a sectioned begin has settled its renderer and passed its last
    /// pre-session cancel check, before the session is registered, so a test
    /// can cancel in the window the registration must close.
    #[cfg(test)]
    pub(crate) after_settle: Option<AfterMapping>,
}

impl OfflinePluginSeams {
    /// The seams every export uses, built per render so the grant store is
    /// read fresh: a folder granted or revoked since the last export is what
    /// this one's re-vet enforces. The re-vet authorizes exactly what a live
    /// load does — the platform folders plus the user's granted folders — so a
    /// plugin loaded live from a granted folder is not refused at export.
    pub(crate) fn production() -> Self {
        Self::authorizing_by(PluginScanPolicy::production())
    }

    /// The production seams over the grant store at `store`, for tests that
    /// grant a folder of their own.
    #[cfg(test)]
    pub(crate) fn over_grant_store(store: Option<&Path>, forbidden: &ForbiddenRoots) -> Self {
        Self::authorizing_by(PluginScanPolicy::over_grant_store(
            crate::host::plugin_scan_policy::default_plugin_scan_roots(),
            store,
            forbidden,
        ))
    }

    fn authorizing_by(scan_policy: PluginScanPolicy) -> Self {
        Self {
            scan_policy,
            capture_state: read_live_state,
            construct: create_hosted_runtime,
            #[cfg(test)]
            after_build: None,
            #[cfg(test)]
            after_admission: None,
            #[cfg(test)]
            after_mapping: None,
            #[cfg(test)]
            before_restore: None,
            #[cfg(test)]
            before_re_read: None,
            #[cfg(test)]
            before_runtime_gate: None,
            #[cfg(test)]
            after_settle: None,
        }
    }
}

/// The constructor a render's construction hop runs: `construct`, unless the
/// render is cancelled by the time the UI thread reaches it. The hop's deadline
/// bounds only the wait for the UI thread to start it, so a construction posted
/// before a quit's cancel can run after it; this read is what stops it opening
/// a plugin's module then. The refusal is never shown: the caller answers a
/// cancelled render with its cancelled refusal.
pub(crate) fn construct_unless_cancelled(
    construct: ConstructRuntime,
    render_control: Arc<OfflineRenderControl>,
) -> impl FnOnce(HostBackend, &str, &str, f64, ProcessMode) -> Result<HostedRuntime, PluginError>
       + Send
       + 'static {
    move |backend, path, descriptor_id, sample_rate, mode| {
        if render_control.is_cancelled() {
            return Err(PluginError::ConstructionWithdrawn);
        }
        construct(backend, path, descriptor_id, sample_rate, mode)
    }
}
