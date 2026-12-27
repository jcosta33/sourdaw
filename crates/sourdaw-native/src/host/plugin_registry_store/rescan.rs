//! Per-process targeted rescan claims, attempts and inconclusive outcomes.

use super::*;

/// The verdict on a caller's request to run the targeted rescan a registry key
/// gets per process: one, plus one retry when the first one's helper timed out.
pub enum RescanClaim<'a> {
    /// Nobody has rescanned this key yet, or its only rescan timed out and this
    /// is the retry. The caller owns the attempt and must settle it.
    Granted(RescanAttempt<'a>),
    /// A rescan already ran this process and refused, or timed out twice, with
    /// this message.
    Refused(String),
    /// Another caller is inside this key's rescan right now.
    InProgress,
}

/// The rescan a registry key gets this process, held while it runs.
///
/// Settle it with [`RescanAttempt::refuse`], [`RescanAttempt::resolved`] or
/// [`RescanAttempt::inconclusive`].
/// Dropping it unsettled — a panic in the rescan, an early return — clears the
/// in-progress marker rather than leaving it, because a marker nothing can
/// clear would refuse that plugin for the rest of the process.
pub struct RescanAttempt<'a> {
    pub(super) store: &'a PluginRegistryStore,
    pub(super) plugin_id: String,
    /// Whether this attempt is the retry a timeout earned.
    pub(super) after_timeout: bool,
    pub(super) settled: bool,
}

/// What a timed-out rescan left the key with.
#[derive(Debug, PartialEq, Eq)]
pub enum InconclusiveOutcome {
    /// Nothing was decided about the plugin; the next load may rescan once.
    RetryAllowed,
    /// The retry timed out too, and the key now answers with a refusal.
    GaveUp,
}

impl RescanAttempt<'_> {
    /// The plugin is not at its last known location. Record the refusal so the
    /// next activation of the same id answers from it instead of spawning
    /// another scan worker.
    pub fn refuse(mut self, reason: String) {
        self.settled = true;
        self.store
            .lock_stored()
            .resolutions
            .insert(self.plugin_id.clone(), ResolutionOutcome::Refused(reason));
        self.store.rescan_settled.notify_all();
    }

    /// The rescan could not reach a verdict — its helper ran out of time. A
    /// timeout says nothing about the plugin, so the first one records no
    /// refusal and the next load of the same id may rescan once more. A
    /// rescan that is already that retry and times out again records
    /// `repeated_refusal`: activation reruns on every transport start, and an
    /// unbounded retry is a ten-second helper per Play.
    pub fn inconclusive(mut self, repeated_refusal: String) -> InconclusiveOutcome {
        self.settled = true;
        let outcome = if self.after_timeout {
            self.store.lock_stored().resolutions.insert(
                self.plugin_id.clone(),
                ResolutionOutcome::Refused(repeated_refusal),
            );
            InconclusiveOutcome::GaveUp
        } else {
            self.store
                .lock_stored()
                .resolutions
                .insert(self.plugin_id.clone(), ResolutionOutcome::TimedOutOnce);
            InconclusiveOutcome::RetryAllowed
        };
        self.store.rescan_settled.notify_all();
        outcome
    }

    /// The rescan found the plugin. Nothing is recorded: the entry is in the
    /// registry now, so the next lookup hits before it ever reaches a claim.
    pub fn resolved(mut self) {
        self.settled = true;
        self.store.lock_stored().resolutions.remove(&self.plugin_id);
        self.store.rescan_settled.notify_all();
    }
}

impl Drop for RescanAttempt<'_> {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let mut stored = self.store.lock_stored();
        if self.after_timeout {
            stored
                .resolutions
                .insert(self.plugin_id.clone(), ResolutionOutcome::TimedOutOnce);
        } else {
            stored.resolutions.remove(&self.plugin_id);
        }
        drop(stored);
        self.store.rescan_settled.notify_all();
    }
}
