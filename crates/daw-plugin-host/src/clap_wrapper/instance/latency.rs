//! CLAP latency and tail reporting with latency-change reactivation.

use super::super::error::ClapError;
use super::super::instance::ClapWrapper;
use super::super::layout::MAX_BUFFER;
use super::super::layout::MIN_PROCESS_FRAMES;
use super::read_latency_ext;
use super::read_tail_ext;
use super::MAX_LATENCY_REQUERY_PASSES;
use crate::clap_host::LatencyChangeNotifier;

impl ClapWrapper {
    /// The plugin's current reported latency in samples. `0` when the plugin has
    /// no latency extension or is not active — CLAP defines `clap_plugin_latency.get`
    /// as `[main-thread & (being-activated | active)]`, so it is only meaningful
    /// while active. Call from the main/control thread only.
    pub fn latency_samples(&self) -> u32 {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            if !self.activated {
                return 0;
            }
            if let Some(observe) = fixture.latency_read_observer.as_ref() {
                observe();
            }
            return fixture.latency_samples;
        }

        if !self.activated {
            return 0;
        }
        // SAFETY: both pointers are null or the instance `self` owns and the latency
        // extension it returned at load; the plugin is active (checked above), and this
        // is the control path the doc above requires.
        unsafe { read_latency_ext(self.latency_ext, self.plugin) }
    }

    /// The plugin's current reported latency in **milliseconds**.
    ///
    /// CLAP reports latency as a frame count in the clock the plugin was
    /// ACTIVATED with (`self.sample_rate`, the engine rate the caller supplied).
    /// Converting here keeps the frame count and the milliseconds derived from
    /// one rate: a consumer that re-derived it against a rate of its own — a
    /// device default, a hardcoded 48 kHz — would silently mis-scale it.
    pub fn latency_ms(&self) -> f64 {
        if !self.sample_rate.is_finite() || self.sample_rate <= 0.0 {
            return 0.0;
        }
        f64::from(self.latency_samples()) / self.sample_rate * 1000.0
    }

    /// The plugin's current reported processing tail in frames of the rate it
    /// was activated with. `0` when it declares no `clap.tail`, which is the
    /// spec's own answer for a plugin without the extension.
    ///
    /// Not gated on activation: CLAP annotates `clap_plugin_tail.get`
    /// `[main-thread & audio-thread]` and states no activation precondition,
    /// unlike latency, which is only defined while active.
    pub fn tail_samples(&self) -> u32 {
        // SAFETY: both pointers are null or the instance `self` owns and the tail
        // extension it returned at load, both alive while `self` is.
        unsafe { read_tail_ext(self.tail_ext, self.plugin) }
    }

    /// Take a tail change the plugin flagged through `clap_host_tail.changed`,
    /// answering the tail it reports now. `None` when nothing was flagged.
    ///
    /// The flag is consumed whether or not the value moved, because the flag
    /// records that the plugin spoke, not that the answer differs.
    /// Main/control-thread only.
    pub fn take_tail_change(&mut self) -> Option<u32> {
        if !self.host_state.take_tail_dirty() {
            return None;
        }
        Some(self.tail_samples())
    }

    /// Whether the plugin is actively draining a tail it declared.
    ///
    /// True only while all three hold: the plugin is activated and still in the
    /// processing state, its most recent *successful* process call returned
    /// `CLAP_PROCESS_TAIL` — CLAP's "rely upon the plugin's tail to determine
    /// if the plugin should continue to process" — and the tail it reports now
    /// is non-zero. A plugin that answers `CONTINUE`, `CONTINUE_IF_NOT_QUIET`
    /// or `SLEEP` has said the tail question is settled; a tail decayed to zero
    /// is done draining; and a plugin that left the processing state has no
    /// tail at all. Main/control thread only, like the other readers of what
    /// the audio thread recorded.
    pub fn is_tail_active(&self) -> bool {
        self.activated
            && self.processing.is_processing()
            && self.tail_mode_reported
            && self.tail_samples() > 0
    }

    /// Install the wake fired when this plugin flags a runtime latency change.
    /// Call before the wrapper reaches the audio thread. First install wins; a
    /// second call changes nothing and reports `false`.
    pub fn set_latency_change_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.host_state.set_latency_notifier(notifier)
    }

    /// Deactivate then reactivate the plugin so a runtime latency change can be
    /// re-read, and return the freshly queried latency. CLAP forbids latency
    /// changes while active, so latency is only re-queried after this cycle.
    ///
    /// Main/control-thread only: the caller (the `SharedHostedPlugin` control seam)
    /// holds the exclusive control lock, so the RT `process` path cannot run
    /// concurrently — which is also why the audio thread cannot perform the stop
    /// this cycle needs, and why the off-audio-thread fallback is used and
    /// counted here. Restarting is left to the first block after the cycle.
    pub fn reactivate_for_latency(&mut self) -> Result<u32, ClapError> {
        // This restart keeps the old port table. It supplies no witness for
        // routing that table's auxiliary outputs in the new activation.
        self.audio.aux_return_allowed = false;
        if self.plugin.is_null() {
            return Ok(self.latency_samples());
        }

        if self.activated {
            self.force_stop_processing_off_audio_thread();
        }

        // SAFETY: non-null (checked above); the live instance owned by `self`.
        let plugin_ref = unsafe { &*self.plugin };

        if self.activated {
            if let Some(deactivate) = plugin_ref.deactivate {
                // SAFETY: the instance's own callback, matched as `Some`, on an active
                // instance whose processing was stopped above; `&mut self` under the
                // control seam excludes a concurrent `process`.
                unsafe { deactivate(self.plugin) };
            }
            self.activated = false;
        }

        if let Some(activate_fn) = plugin_ref.activate {
            // SAFETY: the instance's own callback, matched as `Some`, on an instance
            // deactivated above (or never active); `MAX_BUFFER` is the block ceiling
            // `process_audio_internal` clamps to.
            if !unsafe {
                activate_fn(
                    self.plugin,
                    self.sample_rate,
                    MIN_PROCESS_FRAMES,
                    MAX_BUFFER as u32,
                )
            } {
                return Err(ClapError::LatencyReactivationFailed {
                    name: self.name.clone(),
                });
            }
            self.activated = true;
            // A new activation is a new steady clock: the counter describes
            // one activation, and carrying the old one across would hand the
            // plugin frames it was never given.
            self.steady_time = 0;
            // The next audio block re-enters the processing state, on the
            // thread CLAP requires for it.
            self.processing.request_start();
        }

        Ok(self.latency_samples())
    }

    /// Whether the plugin has flagged a latency change not yet polled. Reads
    /// the host's flag only; the plugin is not called.
    pub fn has_pending_latency_change(&self) -> bool {
        self.host_state.is_latency_dirty()
    }

    /// If the plugin flagged a latency change (via `clap_host_latency.changed()`
    /// or `request_restart()`), reactivate and re-read latency, returning
    /// `Some(new_samples)`. Returns `Ok(None)` when nothing changed. The flag is
    /// consumed (read-and-cleared) whether or not a reactivation follows.
    /// Main/control-thread only.
    pub fn poll_latency_change(&mut self) -> Result<Option<u32>, ClapError> {
        self.report_plugin_observations();

        if !self.host_state.take_latency_dirty() {
            return Ok(None);
        }

        let mut latency = self.reactivate_for_latency()?;

        // A flag raised WHILE that cycle ran is ambiguous, and the two cases are
        // indistinguishable from here:
        //
        //   a) the plugin re-flagged from inside its own activate() — the value
        //      just read already covers it, another pass is wasted work;
        //   b) an independent `request_restart()` landed from another thread
        //      (CLAP allows it from any thread, unlike `changed()`) — CLAP cannot
        //      report that latency until a FURTHER cycle completes.
        //
        // So re-query instead of clearing. Clearing blindly would resolve (b) as
        // a lost update: the queued wake reads a false flag, no event fires, and
        // compensation stays stale until some unrelated later change happens by.
        // A wasted cycle is cheap; a dropped change is silent and long-lived.
        for _ in 1..MAX_LATENCY_REQUERY_PASSES {
            if !self.host_state.take_latency_dirty() {
                return Ok(Some(latency));
            }
            latency = self.reactivate_for_latency()?;
        }

        // Bounded so case (a) cannot spin forever: a plugin that re-flags on every
        // activate never lets the loop settle. Drop the flag and report the last
        // value read — the alternative is an unbounded reactivation loop.
        if self.host_state.take_latency_dirty() {
            eprintln!(
                "[CLAP] '{}' re-flagged a latency change on all {} re-query passes; \
                 reporting the last value read and dropping the flag",
                self.name, MAX_LATENCY_REQUERY_PASSES
            );
        }
        Ok(Some(latency))
    }
}
