//! The shared hosted plugin owner: lifecycle, recovery and access-seam methods.

use super::control::{PluginControlError, PluginControlRefusal};
use super::pending_parameters::PendingParameterQueue;
#[cfg(test)]
use super::recovery::{RecoveryInterleaving, TeardownWitness};
use crate::host::hosted_reload::HostedReloadReceipt;
use daw_plugin_host::{
    signal_pending_process_refusal, HostedPluginRuntime, HostedRuntime, PluginError,
    PluginParameter, ProcessingGate,
};
use std::cell::UnsafeCell;
use std::sync::atomic::{fence, AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
#[cfg(test)]
use std::sync::OnceLock;
use std::sync::{Arc, Mutex};
use std::time::Duration;

mod access;
mod parameters;

pub(super) const PLUGIN_ACCESS_IDLE: u8 = 0;
pub(super) const PLUGIN_ACCESS_PROCESSING: u8 = 1;
pub(super) const PLUGIN_ACCESS_CONTROL: u8 = 2;
const PLUGIN_LIFECYCLE_ACTIVE: u8 = 0;
const PLUGIN_LIFECYCLE_UNLOADING: u8 = 1;
const PLUGIN_LIFECYCLE_RETIRED: u8 = 2;
/// How long a control call waits for another control call on the same
/// instance to let go of its control gate before treating the instance as
/// unresponsive.
///
/// The holder is third-party code of unbounded duration, so no figure separates
/// a slow call from a hung one; this one is chosen to sit well clear of every
/// bound the host already puts on a control call's own waits. A control call
/// spends at most 2 s on the RT seam (every production `with_control` timeout)
/// and 2 s on the editor's UI-thread hop (`EDITOR_UI_THREAD_DEADLINE`; a visit's re-hops for a busy seam are clipped to its own timeout), and the
/// host gives a whole plugin instantiation plus its full capability query 10 s
/// in the scan worker (`WORKER_TIMEOUT`) and one shell window round trip 10 s
/// (`WINDOW_HOST_DEADLINE`). A gate held longer than the longest of those makes
/// the instance unresponsive until the holder lets go — a slow call recovers,
/// a hung one never does. TypeScript's rebuild fence waits longer than this
/// (`LIFECYCLE_SETTLEMENT_DEADLINE_MS`), so a call queued natively behind a
/// hung one answers before the fence gives up on it.
const CONTROL_GATE_DEADLINE: Duration = Duration::from_secs(10);
/// The gate wait's poll interval, the same cadence as the RT-seam wait.
const CONTROL_GATE_POLL: Duration = Duration::from_millis(2);

pub(super) struct PluginRuntimeLifecycle {
    state: AtomicU8,
    /// Set when a control call gave up on the instance's control gate, and
    /// cleared as soon as that gate is let go again.
    /// Separate from `state` because unload and retire still move `state`
    /// along while the call that outlived the deadline may still be executing
    /// inside the plugin.
    unresponsive: AtomicBool,
}

impl PluginRuntimeLifecycle {
    pub(super) fn new() -> Self {
        Self {
            state: AtomicU8::new(PLUGIN_LIFECYCLE_ACTIVE),
            unresponsive: AtomicBool::new(false),
        }
    }

    // The verdict and the lifecycle state are SeqCst: a recovery (clear the
    // verdict, then read the state) and a cancelled unload (reactivate, then
    // read the verdict) each write one flag and read the other, and only a
    // single total order over both guarantees that at least one of them sees
    // the other's write and asks the instance to process again. The same order
    // pairs the lifecycle with the intent to process across the SeqCst fences
    // in `SharedHostedPlugin::{begin_unload, cancel_unload, restart_if_active}`.

    /// Record the verdict; `true` only for the call that made it.
    pub(super) fn mark_unresponsive(&self) -> bool {
        !self.unresponsive.swap(true, Ordering::SeqCst)
    }

    /// Withdraw the verdict; `true` only when there was one to withdraw.
    pub(super) fn clear_unresponsive(&self) -> bool {
        self.unresponsive.swap(false, Ordering::SeqCst)
    }

    pub(super) fn is_unresponsive(&self) -> bool {
        self.unresponsive.load(Ordering::SeqCst)
    }

    pub(super) fn is_active(&self) -> bool {
        self.state.load(Ordering::SeqCst) == PLUGIN_LIFECYCLE_ACTIVE
    }

    /// Whether the unload that closed this instance has finished. Unlike an
    /// unloading instance, which a cancelled unload returns to service, a
    /// retired one never serves again.
    pub(super) fn is_retired(&self) -> bool {
        self.state.load(Ordering::Acquire) == PLUGIN_LIFECYCLE_RETIRED
    }

    pub(super) fn begin_unload(&self) {
        let _ = self.state.compare_exchange(
            PLUGIN_LIFECYCLE_ACTIVE,
            PLUGIN_LIFECYCLE_UNLOADING,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    pub(super) fn cancel_unload(&self) {
        let _ = self.state.compare_exchange(
            PLUGIN_LIFECYCLE_UNLOADING,
            PLUGIN_LIFECYCLE_ACTIVE,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    pub(super) fn retire(&self) {
        self.state
            .store(PLUGIN_LIFECYCLE_RETIRED, Ordering::Release);
    }

    pub(super) fn allows_process(&self) -> bool {
        self.is_active() && !self.is_unresponsive()
    }

    pub(super) fn ensure_public_control_allowed(
        &self,
        plugin_name: &str,
    ) -> Result<(), PluginControlRefusal> {
        let plugin = || plugin_name.to_string();
        match self.state.load(Ordering::Acquire) {
            PLUGIN_LIFECYCLE_ACTIVE => Ok(()),
            PLUGIN_LIFECYCLE_UNLOADING => Err(PluginControlRefusal::Unloading { plugin: plugin() }),
            PLUGIN_LIFECYCLE_RETIRED => Err(PluginControlRefusal::Retired { plugin: plugin() }),
            state => Err(PluginControlRefusal::InvalidLifecycle {
                plugin: plugin(),
                state,
            }),
        }
    }
}

/// One plugin's latency after a change it flagged, in the two units its two
/// consumers need.
///
/// Milliseconds for the webview: the plugin counts latency in frames of the rate
/// it was ACTIVATED with, which is a different clock from the `AudioContext`, so
/// a sample count must not cross the IPC boundary. Frames for the engine graph,
/// which schedules in the device's own frames and has no other unit.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LatencyChange {
    pub latency_ms: f64,
    pub latency_frames: usize,
}

/// Snapshot of a plugin's parameters alongside the host write epoch captured
/// under the control gate before the plugin was polled.
pub(crate) struct PolledParameters {
    pub(crate) parameters: Vec<PluginParameter>,
    pub(crate) write_epoch: u64,
}

/// Runtime owner for a hosted plugin shared by the RT processor and non-RT
/// control path.
///
/// Generic over the backend, defaulted to `HostedRuntime` — see the module note
/// for why this is a type parameter and not a trait object.
pub struct SharedHostedPlugin<Runtime = HostedRuntime> {
    parameter_event_generation: u64,
    pub(super) name: String,
    wrapper: UnsafeCell<Runtime>,
    /// Runtime-only provenance, shared with the replacement owner when a
    /// dormant runtime is moved into the engine.
    pub(crate) reload_receipt: Option<Arc<Mutex<HostedReloadReceipt>>>,
    // State writes can outlive unload or a newer write's admission. Only the
    // latest turn may publish state provenance or its parameter snapshot.
    restore_ticket: AtomicU64,
    /// Monotonic counter incremented when a host parameter write is queued or
    /// invalidated by state restoration under the control gate, used to detect
    /// writes that drained on the audio thread before a poll's cache write-back.
    parameter_write_epoch: AtomicU64,
    pub(super) access_state: AtomicU8,
    pub(super) lifecycle: PluginRuntimeLifecycle,
    pub(super) non_rt_control_lock: Mutex<()>,
    /// Callers currently waiting on `non_rt_control_lock`. The gate is a
    /// polled try-lock, so a holder that releases and retakes it at once is
    /// never seen free by a waiter; [`Self::fill_parameter_text`] reads this to
    /// stand aside for one.
    pub(super) control_gate_waiters: AtomicUsize,
    /// How long a control call waits for this instance's control gate before
    /// it treats the instance as unresponsive. [`CONTROL_GATE_DEADLINE`] in
    /// production.
    control_gate_deadline: Duration,
    activated: bool,
    /// Whether the plugin takes note events, read from it once at load.
    ///
    /// Cached rather than asked per call: it is a property of the loaded
    /// instance, it cannot change while the instance lives, and the engine asks
    /// for it from the audio thread — where reaching into the wrapper would
    /// contend with the control path for an answer that was already fixed.
    accepts_midi: bool,
    /// Shared with the wrapper. Lets the control path ask for the plugin's
    /// processing state to be left without performing the transition itself.
    processing: Arc<ProcessingGate>,
    pub(super) pending_parameters: PendingParameterQueue,
    /// The same host-side writes again, for the plugin's editor.
    ///
    /// `pending_parameters` is consumed by the audio thread on its way into the
    /// processor, and a format whose editor is a separate object learns nothing
    /// from that. This second queue is what the control path hands the editor,
    /// and it is a queue rather than a direct call because the write may arrive
    /// while the audio thread holds the access seam.
    editor_parameter_writes: PendingParameterQueue,
    /// Note events the slot accepted for this plugin and then lost, because
    /// they arrived while its retention queue was already full. Written by the
    /// audio thread, read by the control path.
    dropped_note_events: AtomicU64,
    /// How much of `dropped_note_events` the control path has already logged.
    reported_dropped_note_events: AtomicU64,
    /// Blocks a slot handed this plugin that it was not served — the lifecycle
    /// closed, the plugin inactive, or the control path holding the seam — and
    /// so passed through dry. Written by the audio thread, read by the control
    /// path. Live playback only counts them; an offline render refuses a print
    /// that holds one (`commands::offline_plugins`).
    unserved_blocks: AtomicU64,
    /// Records the thread the wrapper is torn down on. Declared last so it
    /// drops after `wrapper`, on the same thread.
    #[cfg(test)]
    pub(super) teardown_witness: OnceLock<TeardownWitness>,
    /// What a test runs on another side of a race when a recovery reaches the
    /// step it names.
    #[cfg(test)]
    pub(super) recovery_interleaving: Mutex<Option<RecoveryInterleaving<Runtime>>>,
    /// How many times a text pass found the control gate busy and paused to
    /// poll it again. A test waits on it to know the pass has met a held gate.
    #[cfg(test)]
    pub(super) text_pass_busy_gate_pauses: AtomicUsize,
}

// SAFETY: access_state enforces exclusive mutable access to wrapper. The audio
// path never waits; if non-RT control owns the wrapper, processing bypasses it.
unsafe impl<Runtime: HostedPluginRuntime> Send for SharedHostedPlugin<Runtime> {}
// SAFETY: every field but `wrapper` is `Sync` on its own (atomics, `Mutex`,
// `Arc<ProcessingGate>`, `String`, `bool`). `wrapper` is reached only as
// `&mut` while holding the `access_state` claim, taken by an `Acquire`
// compare-exchange from idle and released by `PluginAccessGuard`'s `Release`
// store, so at most one thread touches it at a time and each holder sees the
// previous holder's writes; `Runtime: Send` (via `AudioPlugin`) lets that
// holder be any thread.
unsafe impl<Runtime: HostedPluginRuntime> Sync for SharedHostedPlugin<Runtime> {}

impl<Runtime: HostedPluginRuntime> SharedHostedPlugin<Runtime> {
    pub fn new(wrapper: Runtime) -> Self {
        let name = wrapper.get_name().to_string();
        let activated = wrapper.is_activated();
        let accepts_midi = wrapper.accepts_midi();
        let processing = wrapper.processing_gate();
        let parameter_event_generation = wrapper
            .parameter_event_queue()
            .map_or(0, |queue| queue.generation());
        Self {
            name,
            wrapper: UnsafeCell::new(wrapper),
            reload_receipt: None,
            restore_ticket: AtomicU64::new(0),
            parameter_write_epoch: AtomicU64::new(0),
            access_state: AtomicU8::new(PLUGIN_ACCESS_IDLE),
            lifecycle: PluginRuntimeLifecycle::new(),
            non_rt_control_lock: Mutex::new(()),
            control_gate_waiters: AtomicUsize::new(0),
            control_gate_deadline: CONTROL_GATE_DEADLINE,
            activated,
            accepts_midi,
            processing,
            parameter_event_generation,
            pending_parameters: PendingParameterQueue::new(),
            editor_parameter_writes: PendingParameterQueue::new(),
            dropped_note_events: AtomicU64::new(0),
            reported_dropped_note_events: AtomicU64::new(0),
            unserved_blocks: AtomicU64::new(0),
            #[cfg(test)]
            teardown_witness: OnceLock::new(),
            #[cfg(test)]
            recovery_interleaving: Mutex::new(None),
            #[cfg(test)]
            text_pass_busy_gate_pauses: AtomicUsize::new(0),
        }
    }

    /// The same owner with a shorter gate deadline, so a test can hold the
    /// gate past it without waiting out the production figure.
    #[cfg(test)]
    pub(crate) fn with_control_gate_deadline(mut self, deadline: Duration) -> Self {
        self.control_gate_deadline = deadline;
        self
    }

    /// How many blocks a slot handed this plugin without its being served.
    pub fn unserved_blocks(&self) -> u64 {
        self.unserved_blocks.load(Ordering::Acquire)
    }

    /// One atomic add: the audio thread may not do more.
    pub(super) fn record_unserved_block(&self) {
        self.unserved_blocks.fetch_add(1, Ordering::AcqRel);
    }

    /// Leave the processing state on the thread that processed this plugin,
    /// after its last block.
    ///
    /// Both formats bind leaving the processing state to the audio thread
    /// (CLAP `stop_processing`, VST3 `setProcessing(false)`). A live instance
    /// gets more blocks after `begin_unload` asks, and leaves there; an offline
    /// render's instance gets no block after its print, so the render thread —
    /// its audio thread — leaves it here before the instance is torn down.
    /// Without it the wrapper's drop performs the stop off the audio thread
    /// and counts the deviation.
    pub fn leave_processing_after_last_block(&self) {
        self.processing.request_stop();
        self.leave_processing_state_on_audio_thread();
    }

    /// How many note events this plugin has lost to a full retention queue.
    pub fn dropped_note_events(&self) -> u64 {
        self.dropped_note_events.load(Ordering::Acquire)
    }

    /// Count note events lost on the audio thread and raise the hint that
    /// brings the control path round to say so. One atomic add and one store:
    /// the audio thread may not print.
    pub(super) fn record_dropped_note_events(&self, count: usize) {
        self.dropped_note_events
            .fetch_add(count as u64, Ordering::AcqRel);
        signal_pending_process_refusal();
    }

    /// Log the note events lost since the last report. Control path only.
    pub fn report_dropped_note_events(&self, instance_id: &str) {
        let dropped = self.dropped_note_events();
        let reported = self
            .reported_dropped_note_events
            .swap(dropped, Ordering::AcqRel);
        if dropped == reported {
            return;
        }
        eprintln!(
            "[Plugin] '{}' ({}) lost {} note event(s) that arrived while its retention queue \
             was full ({} in total)",
            self.name,
            instance_id,
            dropped - reported,
            dropped
        );
    }

    /// Take the wrapper back out of an owner that is being discarded.
    ///
    /// Consumes the owner, so the caller has already proven — by holding it by
    /// value, which past construction means an `Arc::try_unwrap` that succeeded
    /// — that no audio thread and no control path can be inside the wrapper.
    /// That is what makes a registration the engine refused recoverable rather
    /// than spent: the runtime goes back to the caller instead of dying with
    /// the owner it was briefly moved into.
    pub fn into_inner(self) -> Runtime {
        self.wrapper.into_inner()
    }

    /// The plugin's processing gate. Held here as well as inside the wrapper so
    /// the control path can state its intent, and read whether the audio thread
    /// has acted on it, without touching the wrapper at all.
    pub fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether this plugin takes note events, as the plugin itself declared.
    pub fn accepts_midi(&self) -> bool {
        self.accepts_midi
    }

    pub fn parameter_event_generation(&self) -> u64 {
        self.parameter_event_generation
    }

    /// Close the lifecycle, then withdraw the intent to process across a
    /// SeqCst fence.
    ///
    /// A racing recovery requests the start, fences, and re-reads the
    /// lifecycle (`restart_if_active`): either it reads this unload and
    /// withdraws its own start, or its start precedes this withdrawal. Either
    /// way the unloading instance ends not asked to process.
    ///
    /// The audio thread — the only thread CLAP lets leave the processing state
    /// — skips an unloading instance without processing it and leaves the
    /// processing state on its first block after the withdrawal. The instance
    /// stays in the scheduler until the unload finishes, so that block arrives.
    pub fn begin_unload(&self) {
        self.lifecycle.begin_unload();
        fence(Ordering::SeqCst);
        self.processing.request_stop();
    }

    /// Reactivate first, then restart unless the instance is unresponsive. A
    /// recovery racing this clears the verdict first and then restarts if the
    /// instance is active, so whichever of the two reads second sees the
    /// other's write and the restart is never lost.
    ///
    /// The SeqCst fence between reactivating and restarting pairs with the one
    /// a recovery takes after withdrawing a start it found unloading
    /// (`restart_if_active`): either the recovery reads this
    /// reactivation and starts again, or its withdrawal precedes this start.
    pub fn cancel_unload(&self) {
        self.lifecycle.cancel_unload();
        fence(Ordering::SeqCst);
        self.restart_unless_unresponsive();
    }

    fn restart_unless_unresponsive(&self) {
        if !self.lifecycle.is_unresponsive() {
            self.processing.request_start();
        }
    }

    pub fn retire(&self) {
        self.lifecycle.retire();
    }

    pub fn is_retired(&self) -> bool {
        self.lifecycle.is_retired()
    }

    pub fn ensure_public_control_allowed(&self) -> Result<(), PluginControlRefusal> {
        self.ensure_active_lifecycle()
    }

    /// The one control visit a latency re-query makes: poll the plugin, and
    /// read both figures the answer travels with while the seam is still held.
    ///
    /// Shared by [`Self::poll_latency_change`] and the latency watcher's
    /// hint-driven sweep, so the two paths cannot drift into answering the
    /// same ask with different conversions.
    pub(crate) fn refresh_latency_change(
        plugin: &mut Runtime,
    ) -> Result<Option<LatencyChange>, PluginError> {
        match plugin.poll_latency_change()? {
            Some(_) => Ok(Some(LatencyChange {
                latency_ms: plugin.latency_ms(),
                latency_frames: plugin.latency_samples() as usize,
            })),
            None => Ok(None),
        }
    }

    /// Apply any pending latency change the plugin flagged (via
    /// `clap_host_latency.changed()` / `request_restart()`) and report the new
    /// latency, or `None` when nothing was pending.
    ///
    /// Both figures are read in this one control visit rather than in two,
    /// because a second visit would answer about a plugin that may have been
    /// deactivated, reactivated or re-flagged in between, and the event and the
    /// compensation would then describe different plugins.
    ///
    /// Runs on the non-RT control path through the existing CAS control seam, so
    /// the deactivate/reactivate a latency change requires cannot race the RT
    /// `process` path — and it adds no new audio-thread calls.
    pub fn poll_latency_change(
        &self,
        timeout: Duration,
    ) -> Result<Option<LatencyChange>, PluginControlError<PluginError>> {
        self.with_control(timeout, |plugin| Self::refresh_latency_change(plugin))
    }

    pub(super) fn ensure_active_lifecycle(&self) -> Result<(), PluginControlRefusal> {
        self.lifecycle.ensure_public_control_allowed(&self.name)
    }
}

/// The control side of the access seam, held for the duration of one control
/// visit. Crate-visible because sibling control paths claim the seam through
/// [`SharedHostedPlugin::try_claim_control`].
pub(crate) struct PluginAccessGuard<'a> {
    access_state: &'a AtomicU8,
}

impl Drop for PluginAccessGuard<'_> {
    fn drop(&mut self) {
        self.access_state
            .store(PLUGIN_ACCESS_IDLE, Ordering::Release);
    }
}
