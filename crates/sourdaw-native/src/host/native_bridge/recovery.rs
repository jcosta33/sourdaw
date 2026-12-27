//! Test-only hooks that interleave a recovery with the other side of a race and witness teardown.

use super::lifecycle::SharedHostedPlugin;
use daw_plugin_host::HostedPluginRuntime;
use std::sync::{Arc, Mutex};
use std::thread;

/// A point inside a recovery at which a test runs the other side of a race.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RecoveryStep {
    /// The verdict is withdrawn and the lifecycle not yet read.
    VerdictWithdrawn,
    /// The lifecycle was read active and the start not yet requested.
    LifecycleReadActive,
    /// The start is requested and the lifecycle not yet read again.
    StartRequested,
}

#[cfg(test)]
pub(super) type RecoveryInterleaving<Runtime> = (
    RecoveryStep,
    Box<dyn FnOnce(&SharedHostedPlugin<Runtime>) + Send>,
);

/// Pushes the thread it drops on into a test's record.
#[cfg(test)]
pub(crate) struct TeardownWitness(Arc<Mutex<Vec<thread::ThreadId>>>);

#[cfg(test)]
impl Drop for TeardownWitness {
    fn drop(&mut self) {
        if let Ok(mut threads) = self.0.lock() {
            threads.push(thread::current().id());
        }
    }
}

impl<Runtime: HostedPluginRuntime> SharedHostedPlugin<Runtime> {
    /// Run `other_side` once, the first time a recovery reaches `step`.
    #[cfg(test)]
    pub(crate) fn interleave_with_recovery(
        &self,
        step: RecoveryStep,
        other_side: impl FnOnce(&Self) + Send + 'static,
    ) {
        *self
            .recovery_interleaving
            .lock()
            .expect("the recovery interleaving slot must not be poisoned") =
            Some((step, Box::new(other_side)));
    }

    /// Whether the interleaving a test set is still waiting for its step.
    #[cfg(test)]
    pub(super) fn recovery_interleaving_pending(&self) -> bool {
        self.recovery_interleaving
            .lock()
            .expect("the recovery interleaving slot must not be poisoned")
            .is_some()
    }

    #[cfg(test)]
    pub(super) fn reach_recovery_step(&self, step: RecoveryStep) {
        let other_side = {
            let mut slot = self
                .recovery_interleaving
                .lock()
                .expect("the recovery interleaving slot must not be poisoned");
            match slot.take() {
                Some((at, other_side)) if at == step => Some(other_side),
                unmatched => {
                    *slot = unmatched;
                    None
                }
            }
        };
        if let Some(other_side) = other_side {
            other_side(self);
        }
    }

    /// Record into `threads` the thread this plugin's wrapper is torn down on.
    #[cfg(test)]
    pub(crate) fn witness_teardown(&self, threads: Arc<Mutex<Vec<thread::ThreadId>>>) {
        let _ = self.teardown_witness.set(TeardownWitness(threads));
    }
}
