//! Per-process targeted rescan claims, attempts, waiting and inconclusive outcomes.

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

impl PluginRegistryStore {
    /// Claim the targeted rescan a registry key gets this process: one, and
    /// one more only when the first one's helper timed out, which decided
    /// nothing about the plugin. A key whose retry times out as well answers
    /// with a recorded refusal like any other.
    ///
    /// The in-memory registry is the only thing bounding how often activation
    /// asks for a plugin it cannot resolve, and it bounds nothing: the frontend
    /// rebuilds a project's live strip on every transport start and fires an
    /// activation per external device, so a project whose plugins have all
    /// moved asks again on every Play. Without this record each of those asks
    /// spawns its own scan-worker child process, up to the rescan timeout each,
    /// and `load_plugin` is holding a fair `RwLock` in read mode the whole time
    /// — one queued writer behind them stalls every later reader.
    ///
    /// A concurrent caller for the same key is told [`RescanClaim::InProgress`]
    /// and does not start a second rescan. It waits for the first one through
    /// [`Self::wait_for_rescan`] and then reads the answer that caller
    /// published: the same project activating the same plugin twice at once —
    /// two devices of one plugin, a strip rebuilt while an activation is in
    /// flight — must load both, not fail one because the other got there first.
    pub fn claim_rescan(&self, plugin_id: &str) -> RescanClaim<'_> {
        let mut stored = self.lock_stored();
        let after_timeout = match stored.resolutions.get(plugin_id) {
            Some(ResolutionOutcome::Refused(reason)) => {
                return RescanClaim::Refused(reason.clone())
            }
            Some(ResolutionOutcome::InProgress) => return RescanClaim::InProgress,
            Some(ResolutionOutcome::TimedOutOnce) => true,
            None => false,
        };
        stored
            .resolutions
            .insert(plugin_id.to_string(), ResolutionOutcome::InProgress);
        drop(stored);

        RescanClaim::Granted(RescanAttempt {
            store: self,
            plugin_id: plugin_id.to_string(),
            after_timeout,
            settled: false,
        })
    }

    /// Block until no rescan of `plugin_id` is in progress, or until `deadline`.
    ///
    /// Answers whether the key settled: `true` when the in-progress marker is
    /// gone — the rescan was refused, resolved, or dropped — and `false` when
    /// the deadline passed with it still in place. A caller that gets `true`
    /// resolves the key again and finds the first caller's answer.
    pub fn wait_for_rescan(&self, plugin_id: &str, deadline: Instant) -> bool {
        let mut stored = self.lock_stored();
        *stored
            .rescan_waiters
            .entry(plugin_id.to_string())
            .or_default() += 1;
        let settled = loop {
            if !matches!(
                stored.resolutions.get(plugin_id),
                Some(ResolutionOutcome::InProgress)
            ) {
                break true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break false;
            }
            stored = match self.rescan_settled.wait_timeout(stored, remaining) {
                Ok((stored, _)) => stored,
                Err(poisoned) => poisoned.into_inner().0,
            };
        };
        if let Some(waiters) = stored.rescan_waiters.get_mut(plugin_id) {
            *waiters -= 1;
            if *waiters == 0 {
                stored.rescan_waiters.remove(plugin_id);
            }
        }
        settled
    }

    /// How many callers are waiting on `plugin_id`'s rescan right now.
    #[cfg(test)]
    pub(crate) fn rescan_waiters(&self, plugin_id: &str) -> usize {
        self.lock_stored()
            .rescan_waiters
            .get(plugin_id)
            .copied()
            .unwrap_or(0)
    }
}
