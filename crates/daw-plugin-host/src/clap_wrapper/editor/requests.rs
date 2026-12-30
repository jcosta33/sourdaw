//! Editor run-loop pump attachment and the plugin host request notifier.

use super::super::instance::ClapWrapper;
#[cfg(unix)]
use crate::clap_host::HostCallbackState;
#[cfg(unix)]
use crate::editor_run_loop::register_editor_run_loop;
#[cfg(unix)]
use crate::editor_run_loop::EditorRunLoopRegistration;
use crate::traits::PluginHostRequestNotifier;
#[cfg(unix)]
use clap_sys::plugin::clap_plugin;
#[cfg(unix)]
use std::sync::Arc;

impl ClapWrapper {
    /// Install the wake fired for this host's `[main-thread]` asks, answered off
    /// the calling thread. First install wins; a second call reports `false`.
    pub fn set_plugin_host_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(observe) = self
            .command_fixture
            .as_ref()
            .and_then(|fixture| fixture.notifier_install_observer.as_ref())
        {
            observe();
        }
        self.host_state.set_request_notifier(notifier)
    }
}

/// Hand an instance's run loop the plugin it delivers to, then put it in the
/// shared editor pump. Timers and descriptors the plugin registered during
/// `init` are already in the run loop, and fire from the next pass.
///
/// # Safety
/// `plugin` must be the live, initialised instance whose `host_data` is
/// `host_state`, called on its main thread, and the returned registration must
/// be dropped before the instance is destroyed.
#[cfg(unix)]
pub(in crate::clap_wrapper) unsafe fn join_editor_pump(
    host_state: &HostCallbackState,
    plugin: *const clap_plugin,
) -> EditorRunLoopRegistration {
    // SAFETY: the live, initialised instance on its main thread, outliving the
    // registration returned below (this fn's contract).
    unsafe { host_state.run_loop().attach(plugin) };
    register_editor_run_loop(Arc::clone(host_state.run_loop()))
}
