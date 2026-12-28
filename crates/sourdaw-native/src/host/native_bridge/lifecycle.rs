//! The shared hosted plugin owner: lifecycle, recovery and access-seam methods.

use super::control::{
    without_stalling_async_worker, ControlGateGuard, ControlVisit, GateWaiter, Landed,
    ParameterWriteError, PluginControlError, PluginControlRefusal, PluginStateError,
};
use super::pending_parameters::{
    PendingParameterQueue, PendingParameterUpdate, PENDING_PARAMETER_CAPACITY,
};
#[cfg(test)]
use super::recovery::{RecoveryInterleaving, RecoveryStep, TeardownWitness};
use crate::host::hosted_reload::{HostedReloadReceipt, Vst3WriteFence, Vst3WriteTurn};
use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_plugin_host::{
    signal_pending_process_refusal, AudioPlugin, HostedPluginRuntime, HostedRuntime, PluginError,
    PluginParameter, ProcessingGate,
};
use std::cell::UnsafeCell;
use std::sync::atomic::{fence, AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
#[cfg(test)]
use std::sync::OnceLock;
use std::sync::{Arc, Mutex, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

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

/// Runtime owner for a hosted plugin shared by the RT processor and non-RT
/// control path.
///
/// Generic over the backend, defaulted to `HostedRuntime` — see the module note
/// for why this is a type parameter and not a trait object.
pub struct SharedHostedPlugin<Runtime = HostedRuntime> {
    pub(super) name: String,
    wrapper: UnsafeCell<Runtime>,
    /// Runtime-only provenance, shared with the replacement owner when a
    /// dormant runtime is moved into the engine.
    pub(crate) reload_receipt: Option<Arc<Mutex<HostedReloadReceipt>>>,
    pub(crate) vst3_write_fence: Option<Arc<Vst3WriteFence>>,
    pub(crate) vst3_replay_endpoint: Option<Arc<daw_plugin_host::vst3_wrapper::Vst3ReplayEndpoint>>,
    // State writes can outlive unload or a newer write's admission. Only the
    // latest turn may publish state provenance or its parameter snapshot.
    restore_ticket: AtomicU64,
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
    #[cfg(test)]
    vst3_audio_enqueue_interposition: Mutex<Option<Box<dyn FnOnce() + Send>>>,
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
        Self {
            name,
            wrapper: UnsafeCell::new(wrapper),
            reload_receipt: None,
            vst3_write_fence: None,
            vst3_replay_endpoint: None,
            restore_ticket: AtomicU64::new(0),
            access_state: AtomicU8::new(PLUGIN_ACCESS_IDLE),
            lifecycle: PluginRuntimeLifecycle::new(),
            non_rt_control_lock: Mutex::new(()),
            control_gate_waiters: AtomicUsize::new(0),
            control_gate_deadline: CONTROL_GATE_DEADLINE,
            activated,
            accepts_midi,
            processing,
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
            #[cfg(test)]
            vst3_audio_enqueue_interposition: Mutex::new(None),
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

    /// Queue one parameter write for this plugin's next process call, from the
    /// audio thread.
    ///
    /// The audio-thread counterpart of [`Self::enqueue_parameter`], and
    /// deliberately not that method: the control entry takes
    /// `lock_non_rt_control`, checks the instance's lifecycle, and copies the
    /// write into the editor's queue, none of which the audio thread may do.
    /// It skips each of them for a reason rather than for speed. The lifecycle
    /// and activation checks are already enforced where they bind — an
    /// unloading or inactive instance is never handed a block, because
    /// [`Self::with_process`] refuses it. Nothing clears the queue an unload
    /// leaves behind, and nothing needs to: the writes it holds are never
    /// delivered once the lifecycle closes, and the retirement sweep drops the
    /// instance whole, queue included. The editor is not told,
    /// because an automated parameter is not a host-side edit: the plugin moves
    /// its own parameter and reports it back through its own parameter events,
    /// which is how every format expects a processor-side change to reach the
    /// editor.
    ///
    /// The queue admits this second producer. Its slots run a
    /// `EMPTY → WRITING → READY` compare-and-swap state machine that already
    /// serialises the control-thread producer against the audio thread's drain,
    /// and it serialises two producers by exactly the same transitions: a slot
    /// is owned by whoever won the CAS into `WRITING`. Coalescing keeps at most
    /// one pending value per parameter id and sample: where a write meets a
    /// pending one for the same id at the same `sample_offset`, the later
    /// sequence number survives, so a control write and an audio write of the
    /// same parameter at the head of one process call collapse to the later of
    /// the two rather than to both. Writes at different samples are distinct
    /// points of one ramp and each reaches the plugin, in sample order.
    ///
    /// `sample_offset` is the sample of the next process call the write
    /// applies at, in the frame of reference the engine hands that call (see
    /// `NativePlugin::apply_parameter_on_audio_thread`). A block the plugin is
    /// not handed leaves its writes queued and moves them to the head of the
    /// block that delivers them.
    ///
    /// That ordering is what coalescing guarantees, and only that. A producer
    /// takes its sequence number before it reaches a slot, so one descheduled
    /// for longer than a block between taking a sequence and publishing it
    /// finds no pending value left to fold into and publishes an older write
    /// after newer ones have already drained — a window the queue does not
    /// close, and one the control path's own lock keeps to a single writer.
    ///
    /// A non-finite value is refused without touching the queue, mirroring the
    /// control path: `NaN` reaching the plugin is a parameter the host can
    /// never move back.
    pub fn enqueue_parameter_on_audio_thread(
        &self,
        param_id: u32,
        value: f64,
        sample_offset: u32,
    ) -> bool {
        if !value.is_finite() {
            return false;
        }

        let _write = self.vst3_write_turn();
        #[cfg(test)]
        {
            let hook = self.vst3_audio_enqueue_interposition.lock().unwrap().take();
            if let Some(hook) = hook {
                hook();
            }
        }
        self.pending_parameters
            .enqueue(param_id, value, sample_offset)
            .is_ok()
    }

    pub fn enqueue_parameter(&self, param_id: u32, value: f64) -> Result<(), ParameterWriteError> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;

        if !self.activated {
            return Err(ParameterWriteError::NotActivated {
                plugin: self.name.clone(),
            });
        }

        if !value.is_finite() {
            return Err(ParameterWriteError::NonFinite {
                plugin: self.name.clone(),
                value,
            });
        }

        // A control write has no timeline position: it lands at the head of
        // the next block.
        let _write = self.vst3_write_turn();
        self.pending_parameters
            .enqueue(param_id, value, 0)
            .map_err(|()| ParameterWriteError::QueueFull {
                plugin: self.name.clone(),
            })?;

        // The processor learns about this write from the audio thread. The
        // editor is a different object in some formats and has to be told
        // separately, or its knob keeps showing the value the user moved away
        // from. Queued first so a write that arrives while the audio thread
        // holds the seam is delivered by the next control visit rather than
        // lost.
        let _ = self.editor_parameter_writes.enqueue(param_id, value, 0);
        if let Some(_guard) = self.try_claim_control() {
            // SAFETY: the guard holds the control side of the access seam, so
            // the audio thread cannot be inside the wrapper.
            self.show_editor_the_host_writes(unsafe { &mut *self.wrapper.get() });
        }
        Ok(())
    }

    /// Clear pre-restore host writes while the caller holds the access seam.
    fn clear_parameter_writes_after_restore(&self) {
        self.pending_parameters.clear();
        self.editor_parameter_writes.clear();
    }

    #[cfg(test)]
    pub(crate) fn interpose_vst3_audio_enqueue(&self, hook: impl FnOnce() + Send + 'static) {
        *self.vst3_audio_enqueue_interposition.lock().unwrap() = Some(Box::new(hook));
    }

    pub(crate) fn vst3_write_turn(&self) -> Option<Vst3WriteTurn<'_>> {
        self.vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.enter())
    }

    /// Hand the plugin's editor every host-side write it has not seen.
    ///
    /// Control path only. The caller must already hold the control side of the
    /// access seam, which is what makes this safe to call with a live `&mut`
    /// borrow of the wrapper.
    fn show_editor_the_host_writes(&self, plugin: &mut Runtime) {
        let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
        let count = self.editor_parameter_writes.drain(&mut drained);
        for update in &drained[..count] {
            plugin.apply_host_parameter_write_to_editor(update.param_id, update.value);
        }
    }

    pub fn get_state_after_pending_parameters_drain(
        &self,
        timeout: Duration,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.read_state_after_parameters_drain(timeout)
    }

    /// [`Self::get_state_after_pending_parameters_drain`], except that the wait
    /// for the control gate ends, refusing `GateBusy`, once `abandoned` says
    /// the caller no longer wants the state. The deadline and the verdict a
    /// deadline brings are the waiting lock's own.
    pub fn get_state_after_pending_parameters_drain_unless(
        &self,
        timeout: Duration,
        abandoned: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        let _non_rt_control_guard = self.lock_non_rt_control_unless(abandoned)?;
        self.read_state_after_parameters_drain(timeout)
    }

    fn read_state_after_parameters_drain(
        &self,
        timeout: Duration,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        self.ensure_active_lifecycle()?;

        self.with_control_locked(timeout, |plugin| {
            if self.pending_parameters.has_pending() {
                return Err(PluginStateError::PendingWrites {
                    plugin: self.name.clone(),
                });
            }

            plugin.get_state().map_err(PluginStateError::Plugin)
        })
    }

    pub(crate) fn begin_state_restore(&self) -> u64 {
        let _validity = self
            .vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.lifecycle.enter());
        self.restore_ticket
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1)
    }

    pub(crate) fn state_restore_is_current(&self, ticket: u64) -> bool {
        self.restore_ticket.load(Ordering::Acquire) == ticket
            && self.ensure_active_lifecycle().is_ok()
    }

    /// Restore a plugin state chunk and invalidate any queued host parameter
    /// writes that predate it, for both the processor and the editor.
    ///
    /// A failed `plugin.set_state` leaves both queues intact because the plugin
    /// continues running on its previous state.
    pub(crate) fn set_state_invalidating_pending_parameters(
        &self,
        timeout: Duration,
        plugin_state: &[u8],
        admit: impl FnOnce() -> bool,
    ) -> Result<Option<Vec<PluginParameter>>, PluginControlError<PluginError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;

        self.with_control_locked(timeout, |plugin| {
            if !admit() {
                return Ok(None);
            }
            plugin.set_state(plugin_state)?;
            self.clear_parameter_writes_after_restore();
            Ok(Some(plugin.get_parameters()))
        })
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
        let _validity = self
            .vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.lifecycle.enter());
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
        let _validity = self
            .vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.lifecycle.enter());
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

    /// Read the plugin's *current* parameter values, or `None` when the host's
    /// own cache is the newer of the two.
    ///
    /// A user turning a knob in the plugin's own editor changes values the host
    /// never wrote, and CLAP gives no host-side notification this binding layer
    /// surfaces — `clap_host_params.rescan` is a no-op stub here and GUI edits
    /// reach a host through the process output event list, which this runtime
    /// does not read. So the values are polled from the plugin on the control
    /// path instead, through the same CAS seam every other control operation
    /// uses, and never from the audio thread.
    ///
    /// `None` when parameter writes are still queued for the audio thread: those
    /// were accepted from the host side and have not reached the plugin yet, so
    /// the plugin would answer with the value they are about to replace and a
    /// poll would report a knob snapping back. The cache already holds them, and
    /// it is authoritative until the queue drains.
    ///
    /// Known limitation, deliberately accepted here: the queue only drains on
    /// the process path, and the scheduler short-circuits a **bypassed** effect
    /// before `with_process` ever runs. A bypassed instance whose queue is
    /// non-empty therefore refuses every poll, and its host-side cache stays
    /// authoritative until it is un-bypassed. Nothing is lost — the cache holds
    /// every value this host wrote — but a change made inside the plugin's own
    /// editor while bypassed is not visible until then.
    pub fn poll_parameters(
        &self,
        timeout: Duration,
    ) -> Result<Option<Vec<PluginParameter>>, PluginControlRefusal> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;

        self.with_control_locked(timeout, |plugin| -> Result<_, std::convert::Infallible> {
            // The regular control-path visit, and so the place a write that
            // could not be delivered when it was made finally reaches the
            // editor.
            self.show_editor_the_host_writes(plugin);

            if self.pending_parameters.has_pending() {
                return Ok(None);
            }

            Ok(Some(plugin.get_parameters()))
        })
        .map_err(PluginControlError::into_refusal)
    }

    /// Fill in the plugin's own text for each parameter's current value, one
    /// short gate visit per parameter.
    ///
    /// Text is a plugin callback of unbounded latency, so it is read outside
    /// the enumeration that produced `parameters`, and the pass is the lowest
    /// priority reader of the gate. It starts no read while it sees a caller
    /// registered as waiting for it: the gate is a polled try-lock, so a holder
    /// that released and retook it at once would never be seen free by that
    /// waiter. A caller registering between that check and the try-lock can be
    /// overtaken by one read. A busy gate is waited for, but only until the one deadline of
    /// `budget` from the call, computed once and monotonic.
    ///
    /// The pass runs on a snapshot, never on a cache: a caller that cached the
    /// snapshot's values first merges the text back with
    /// [`merge_parameter_text`], which keeps it only where the value is unchanged.
    ///
    /// A parameter the deadline cuts off keeps `display_text` as it was (`None`
    /// after an enumeration), which readers show as the plain number. Any other
    /// refusal ends the pass, since the instance will not answer.
    pub fn fill_parameter_text(&self, parameters: &mut [PluginParameter], budget: Duration) {
        let deadline = Instant::now() + budget;
        for parameter in parameters.iter_mut() {
            let Some(text) = self.read_text_before(deadline, parameter.id, parameter.value) else {
                return;
            };
            parameter.display_text = text;
        }
    }

    /// Read each value on the UI thread, releasing the control gate between reads.
    pub fn fill_parameter_text_on_ui_thread(
        &self,
        parameters: &mut [PluginParameter],
        budget: Duration,
        ui: &dyn crate::host::ui_thread::UiThread,
    ) where
        Runtime: 'static,
    {
        let deadline = Instant::now() + budget;
        for parameter in parameters.iter_mut() {
            loop {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return;
                };
                if self.control_gate_waiters.load(Ordering::Acquire) > 0 {
                    Self::pause_between_gate_polls();
                    continue;
                }
                let id = parameter.id;
                let value = parameter.value;
                let read = self
                    .try_control_visit()
                    .map_err(PluginControlError::Refused)
                    .and_then(|visit| {
                        visit.on_ui_thread_within(ui, remaining, remaining, move |plugin| {
                            plugin.parameter_value_text(id, value)
                        })
                    });
                match read {
                    Ok(text) => {
                        parameter.display_text = text;
                        break;
                    }
                    Err(PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })) => {
                        Self::pause_between_gate_polls();
                    }
                    Err(_) => return,
                }
            }
        }
    }

    /// One parameter's text, read once no caller is queued for the gate and the
    /// gate is free. `None` ends the pass: the deadline passed, or the instance
    /// refused for a reason waiting will not cure.
    fn read_text_before(&self, deadline: Instant, id: u32, value: f64) -> Option<Option<String>> {
        loop {
            let remaining = deadline.checked_duration_since(Instant::now())?;
            if self.control_gate_waiters.load(Ordering::Acquire) > 0 {
                Self::pause_between_gate_polls();
                continue;
            }
            let read = self.try_with_control(remaining, |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.parameter_value_text(id, value))
            });
            match read {
                Ok(text) => return Some(text),
                Err(PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })) => {
                    #[cfg(test)]
                    self.text_pass_busy_gate_pauses
                        .fetch_add(1, Ordering::AcqRel);
                    Self::pause_between_gate_polls();
                }
                Err(_) => return None,
            }
        }
    }

    /// One poll interval of a text pass's wait, handed off the async worker
    /// because the pass is reached from async command bodies. Not wrapped around
    /// the whole loop: `try_with_control` hands off by itself and must not nest.
    fn pause_between_gate_polls() {
        without_stalling_async_worker(|| thread::sleep(CONTROL_GATE_POLL));
    }

    /// Whether any host-side parameter write is still queued for the audio
    /// thread.
    ///
    /// Narrow accessor for the command layer's parameter-cache write-back: a
    /// snapshot polled before such a write was accepted is older than the cache,
    /// and storing it would revert the write.
    pub fn has_pending_parameter_writes(&self) -> bool {
        self.pending_parameters.has_pending()
    }

    pub fn with_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        self.with_control_locked(timeout, operation)
    }

    /// Run a control operation, but only if the control gate is free right now.
    ///
    /// [`with_control`](Self::with_control) waits twice: on the gate that
    /// serializes this instance's control operations, for up to
    /// [`CONTROL_GATE_DEADLINE`], and then on the RT seam under `timeout`. The
    /// gate is held for however long the operation holding it takes, and
    /// `open_gui` or `set_state` on a large preset is unbounded third-party code,
    /// so the first wait can run to that deadline. That is fine for a command
    /// answering one user action, and wrong for a caller serving every instance
    /// on a timer: the parameter drain answers flush requests on the
    /// same 16 ms tick that feeds every plugin's knobs to the renderer, so one
    /// instance mid-`open_gui` would freeze all of them.
    ///
    /// So this refuses instead of waiting, and leaves what to do about it to the
    /// caller, which is the one that knows whether coming back later is cheap.
    /// The bounded RT wait is kept: that one is the audio thread holding the seam
    /// for the length of a block, which is what `timeout` was sized for.
    pub fn try_with_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.try_lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        self.with_control_locked(timeout, operation)
    }

    pub fn with_unload_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.with_control_locked(timeout, operation)
    }

    /// Hold this instance's control gate for a visit of several steps, once the
    /// lifecycle allows public control. Waits for the gate as
    /// [`Self::with_control`] does.
    pub fn control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// [`Self::control_visit`], refusing a busy gate rather than waiting for it,
    /// as [`Self::try_with_control`] does.
    pub fn try_control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.try_lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// [`Self::control_visit`] for an instance on its way out, without asking
    /// the lifecycle, as [`Self::with_unload_control`] does.
    pub fn unload_control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.lock_non_rt_control()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// One call on `ui`'s thread under the control gate; see
    /// [`ControlVisit::on_ui_thread`].
    pub fn with_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// [`Self::with_control_on_ui_thread`] through [`Self::try_control_visit`].
    pub fn try_with_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.try_control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// [`Self::with_control_on_ui_thread`] through [`Self::unload_control_visit`].
    pub fn with_unload_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.unload_control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// Take the gate that serializes this instance's non-RT control operations.
    ///
    /// The whole acquisition runs under the async-worker hand-off: uncontended —
    /// the ordinary case — it is one `try_lock`, and contended it polls until the
    /// holder lets go or the gate deadline passes. Only the acquisition is handed
    /// off — the guard comes back to the caller — which is sound because
    /// `block_in_place` runs its closure on the calling thread.
    ///
    /// A holder still inside the plugin at the deadline is treated as
    /// unresponsive: the instance stops processing, and while that holder keeps
    /// the gate every later control call refuses at once instead of queueing
    /// behind it. The holder is not interrupted — nothing can stop a vendor call
    /// from outside — so the instance stays allocated for as long as that call
    /// holds its reference; see [`Self::mark_unresponsive`]. A call that was
    /// only slow lets go of the gate eventually, and letting go withdraws the
    /// verdict ([`ControlGateGuard`]), so the instance processes again even if
    /// no further control call ever comes.
    fn lock_non_rt_control(&self) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        self.lock_non_rt_control_unless(&|| false)
    }

    /// [`Self::lock_non_rt_control`], leaving the wait with `GateBusy` once
    /// `abandoned` is true: the gate was busy when this waiter left, which is
    /// no verdict on its holder.
    pub(super) fn lock_non_rt_control_unless(
        &self,
        abandoned: &dyn Fn() -> bool,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        without_stalling_async_worker(|| {
            let deadline = Instant::now() + self.control_gate_deadline;
            let _waiting = GateWaiter::register(&self.control_gate_waiters);
            loop {
                if let Some(guard) = self.try_take_gate() {
                    return Ok(guard);
                }

                // The gate is still held by the call some waiter already gave
                // up on: waiting out a deadline of its own would only add a
                // hang the verdict settled.
                self.refuse_if_unresponsive()?;

                if abandoned() {
                    return Err(PluginControlRefusal::GateBusy {
                        plugin: self.name.clone(),
                    });
                }

                if Instant::now() >= deadline {
                    return self.give_up_on_gate();
                }

                thread::sleep(CONTROL_GATE_POLL);
            }
        })
    }

    /// The deadline has passed: one last look at the gate, then the verdict.
    ///
    /// The holder may let go between the verdict and this waiter's refusal, and
    /// a holder that let go before the verdict was recorded had nothing to
    /// withdraw. So the gate is tried once more after marking, across a SeqCst
    /// fence matched by the one in [`ControlGateGuard`]'s release: either that
    /// release sees the verdict and withdraws it, or this try sees the gate
    /// free and takes it, withdrawing the verdict on the way.
    pub(super) fn give_up_on_gate(
        &self,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        self.mark_unresponsive();
        fence(Ordering::SeqCst);
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        Err(self.unresponsive_refusal())
    }

    pub(super) fn refuse_if_unresponsive(&self) -> Result<(), PluginControlRefusal> {
        if self.lifecycle.is_unresponsive() {
            return Err(self.unresponsive_refusal());
        }
        Ok(())
    }

    /// The refusal every control call on an unresponsive instance answers.
    pub(super) fn unresponsive_refusal(&self) -> PluginControlRefusal {
        PluginControlRefusal::Unresponsive {
            plugin: self.name.clone(),
        }
    }

    /// Take the control gate if it is free right now, withdrawing an
    /// unresponsive verdict on the way.
    ///
    /// A free gate is the proof the verdict was waiting for: the call that held
    /// it past the deadline has returned, so the plugin answers again.
    ///
    /// A poisoned gate is taken rather than refused — the panic that poisoned
    /// it happened inside some earlier operation's body, the gate itself is
    /// free, and refusing forever would both silence this instance for the life
    /// of the process and have a caller that retries spin on every tick.
    pub(super) fn try_take_gate(&self) -> Option<ControlGateGuard<'_, Runtime>> {
        let guard = match self.non_rt_control_lock.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return None,
        };
        self.recover_if_unresponsive();
        Some(ControlGateGuard {
            gate: Some(guard),
            owner: self,
        })
    }

    /// Withdraw the verdict, then restart an instance whose lifecycle is
    /// still active; an unloading or retired one must not start again.
    ///
    /// The verdict goes first so a racing [`Self::cancel_unload`], which
    /// reactivates first and restarts unless unresponsive, cannot lose the
    /// restart: each writes one flag before reading the other. The cost is
    /// that the audio thread may meet a processable instance still asked to
    /// stop for a block, which only delays its start by that block.
    ///
    /// The restart re-reads the lifecycle after requesting the start
    /// ([`Self::restart_if_active`]), so a racing [`Self::begin_unload`] that
    /// lands between the first read and the start cannot leave the unloading
    /// instance asked to process.
    pub(super) fn recover_if_unresponsive(&self) {
        if self.lifecycle.clear_unresponsive() {
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::VerdictWithdrawn);
            self.restart_if_active();
        }
    }

    /// Request the start, then re-read the lifecycle across a SeqCst fence and
    /// withdraw the start if it is no longer active.
    ///
    /// Each side of the race writes before it reads the other's flag:
    /// [`Self::begin_unload`] closes the lifecycle, fences, and withdraws, so
    /// a start this re-read finds still active precedes that withdrawal. A
    /// withdrawal made here is fenced before the next read, so a
    /// [`Self::cancel_unload`] landing after it is either read here and
    /// started again, or starts after the withdrawal itself.
    pub(super) fn restart_if_active(&self) {
        while self.lifecycle.is_active() {
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::LifecycleReadActive);
            self.processing.request_start();
            fence(Ordering::SeqCst);
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::StartRequested);
            if self.lifecycle.is_active() {
                return;
            }
            self.processing.request_stop();
            fence(Ordering::SeqCst);
        }
    }

    /// Record that this instance's control gate outlived its deadline.
    ///
    /// The verdict withdraws the intent to process, so the audio thread — which
    /// already skips the instance while the late call holds the RT seam — leaves
    /// the processing state on its own thread once that call returns, and
    /// processes the instance again only once that gate is let go and the
    /// verdict withdrawn.
    ///
    /// The intent to process is withdrawn before the verdict is recorded: a
    /// recovery that clears this verdict restarts after it, so a stop landing
    /// later can only be one whose verdict that recovery has not seen, and the
    /// caller's retry of the gate ([`Self::give_up_on_gate`]) withdraws it.
    ///
    /// Nothing here frees anything, and nothing may: the late call may still be
    /// executing inside the plugin's code. An unload of an unresponsive instance
    /// detaches it from the scheduler and the instance map as any unload does,
    /// then hands its runtime to the retirement vec, whose sweep frees only a
    /// runtime nothing else references (`take_released_retired_runtimes`). The
    /// late call reached this owner through an `Arc` clone of its own, so the
    /// runtime — wrapper, plugin and library — stays allocated until that call
    /// returns, or for the rest of the process if it never does.
    pub(super) fn mark_unresponsive(&self) {
        let _validity = self
            .vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.lifecycle.enter());
        self.processing.request_stop();
        if self.lifecycle.mark_unresponsive() {
            eprintln!(
                "[Plugin] '{}' held its control gate past {:?}; treating it as unresponsive",
                self.name, self.control_gate_deadline
            );
        }
    }

    /// Take the control gate without waiting for it.
    ///
    /// No async hand-off, because there is nothing to hand off: this never
    /// blocks. A held gate answers busy, or the unresponsive refusal when the
    /// holder is the call a waiter already gave up on.
    pub(super) fn try_lock_non_rt_control(
        &self,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        self.refuse_if_unresponsive()?;
        Err(PluginControlRefusal::GateBusy {
            plugin: self.name.clone(),
        })
    }

    pub(super) fn ensure_active_lifecycle(&self) -> Result<(), PluginControlRefusal> {
        self.lifecycle.ensure_public_control_allowed(&self.name)
    }

    pub(super) fn with_control_locked<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        // The whole body runs under the hand-off, not just the contended wait:
        // `operation` is third-party CLAP code of unbounded duration (`set_state`
        // on a large preset, `open_gui`), so the ordinary uncontended claim —
        // the seam is free unless the audio thread is inside a block for this
        // instance, so the first CAS normally takes it — would otherwise still
        // park the worker for the whole plugin call.
        without_stalling_async_worker(|| {
            if let Some(_guard) = self.try_claim_control() {
                // SAFETY: `_guard` holds the control side of the access seam
                // until this return, so neither the audio thread nor another
                // control visit can be inside the wrapper.
                return operation(unsafe { &mut *self.wrapper.get() })
                    .map_err(PluginControlError::Operation);
            }

            self.spin_for_control(timeout, operation)
        })
    }

    /// Take the control side of the RT/control access seam, or `None` when the
    /// audio thread holds it. Never waits.
    ///
    /// Crate-visible because the sibling control paths (the latency watcher's
    /// busy-instance test) hold the same seam a command operation would.
    pub(crate) fn try_claim_control(&self) -> Option<PluginAccessGuard<'_>> {
        self.access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_CONTROL,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_ok()
            .then(|| PluginAccessGuard {
                access_state: &self.access_state,
            })
    }

    /// Poll for the control side of the access seam until `timeout`, then run
    /// `operation` under it.
    ///
    /// Stays a blocking spin on purpose. The audio thread releases the seam at
    /// the end of a block, so the wait is normally one poll and the deadline is
    /// there for a plugin whose block never completes; and `operation` reaching
    /// CLAP entry points from the caller's own thread is what the GUI and state
    /// call sites depend on. `with_control_locked` owns the async-worker
    /// hand-off so this stays a plain wait.
    pub(super) fn spin_for_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let deadline = Instant::now() + timeout;

        loop {
            if let Some(_guard) = self.try_claim_control() {
                // SAFETY: `_guard` holds the control side of the access seam
                // until this return, so neither the audio thread nor another
                // control visit can be inside the wrapper.
                return operation(unsafe { &mut *self.wrapper.get() })
                    .map_err(PluginControlError::Operation);
            }

            if Instant::now() >= deadline {
                return Err(PluginControlError::Refused(
                    PluginControlRefusal::TimedOut {
                        plugin: self.name.clone(),
                    },
                ));
            }

            thread::sleep(Duration::from_millis(2));
        }
    }

    /// One non-blocking try at the control side of the access seam, for a call
    /// that has landed on the UI thread: run `call` under it, or hand `call`
    /// back unrun when the audio thread holds it. Never waits.
    pub(super) fn try_run_landed<Produced, Call>(&self, call: Call) -> Landed<Produced, Call>
    where
        Call: FnOnce(&mut Runtime) -> Produced,
    {
        let Some(_guard) = self.try_claim_control() else {
            return Landed::SeamBusy(call);
        };
        // SAFETY: `_guard` holds the control side of the access seam until this
        // return, so neither the audio thread nor another control visit can be
        // inside the wrapper.
        Landed::Ran(call(unsafe { &mut *self.wrapper.get() }))
    }

    pub(super) fn with_process<ResultValue>(
        &self,
        operation: impl FnOnce(&mut Runtime, &PendingParameterQueue) -> ResultValue,
    ) -> Option<ResultValue> {
        if !self.lifecycle.allows_process() {
            // An unloading or unresponsive instance is still wired into the
            // scheduler, so blocks keep arriving for it. It must not be processed, but this is the
            // audio thread, and leaving the CLAP processing state is the audio
            // thread's job — so spend the visit on that and nothing else.
            self.leave_processing_state_on_audio_thread();
            return None;
        }

        if !self.activated {
            return None;
        }

        if self
            .access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_PROCESSING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return None;
        }

        let _guard = PluginAccessGuard {
            access_state: &self.access_state,
        };
        Some(operation(
            // SAFETY: the compare-exchange above moved the seam from idle to
            // processing and `_guard` releases it only after `operation`
            // returns, so no control visit can be inside the wrapper.
            unsafe { &mut *self.wrapper.get() },
            &self.pending_parameters,
        ))
    }

    /// Perform a pending stop on the audio thread. Called from the RT path only.
    ///
    /// Never waits: if the control path currently owns the wrapper, the next
    /// block tries again. If no block ever comes, `ClapWrapper::drop` performs
    /// the stop itself and counts the deviation.
    pub(super) fn leave_processing_state_on_audio_thread(&self) {
        if !self.processing.has_pending_stop() {
            return;
        }

        if self
            .access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_PROCESSING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return;
        }

        let _guard = PluginAccessGuard {
            access_state: &self.access_state,
        };
        // SAFETY: the compare-exchange above moved the seam from idle to
        // processing and `_guard` releases it only at the end of this scope,
        // so no control visit can be inside the wrapper.
        unsafe { &mut *self.wrapper.get() }.sync_processing_state();
    }
}

impl ControlVisit<'_, HostedRuntime> {
    /// Restore once under this visit's access seam and retain ordinary engine parameters.
    pub(crate) fn restore_vst3_state(
        &self,
        timeout: Duration,
        state: &[u8],
        engine_owned: bool,
        admit: impl FnOnce() -> bool,
    ) -> Result<Option<(Option<Vec<PluginParameter>>, Option<bool>)>, PluginControlError<PluginError>>
    {
        self.with_seam(timeout, |plugin| {
            if !admit() {
                return Ok(None);
            }
            let controller_accepted = plugin.set_state_with_vst3_acceptance(state)?;
            let ordinary_parameters = if engine_owned {
                self.owner.clear_parameter_writes_after_restore();
                Some(plugin.get_parameters())
            } else {
                None
            };
            Ok(Some((ordinary_parameters, controller_accepted)))
        })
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
