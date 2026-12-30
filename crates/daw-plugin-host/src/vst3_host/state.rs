use crate::parameter_events::{
    signal_pending_parameter_flush, PluginParameterEvent, PluginParameterEventQueue,
    ProcessorReportProducer,
};
use crate::traits::{
    HostParameterOrigin, HostParameterUpdate, LatencyChangeNotifier, PluginHostRequest,
    PluginHostRequestNotifier,
};
use crate::vst3_host::deferred::{DeferredMessageQueue, MessageTarget, PendingMessage};
use crate::vst3_host::gestures::{
    accepted_processor_report, ParameterGestureQueue, MAX_PARAMETER_GESTURES,
};
use std::sync::atomic::{fence, AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, OnceLock};
use vst3::ComPtr;
use vst3::Steinberg::int32;
use vst3::Steinberg::Vst::{IMessage, ParamID, ParamValue, RestartFlags_};

/// The `restartComponent` flags answered by deactivating the component,
/// re-reading what the flag names and activating it again. `kIoChanged` names
/// the buses; `kReloadComponent` asks for the plugin to be unloaded and
/// reloaded, which this host answers with the same cycle plus a re-read of the
/// parameter list — the instance's identity is held by the engine, the editor
/// and the project's automation, and a real unload would release all three.
pub const COMPONENT_RESTART_FLAGS: int32 =
    RestartFlags_::kIoChanged | RestartFlags_::kReloadComponent;

/// The `restartComponent` flags answered by reading the controller again with
/// the component left active: `kParamTitlesChanged` may change which parameters
/// are read-only, `kMidiCCAssignmentChanged` what each controller drives.
const RE_READ_RESTART_FLAGS: int32 =
    RestartFlags_::kParamTitlesChanged | RestartFlags_::kMidiCCAssignmentChanged;

// ── Host state ──────────────────────────────────────────────────────────

/// Everything a plugin has told this host that the host has not acted on.
///
/// Shared between the host objects a plugin holds and the wrapper that owns
/// them, so a plugin's callback never has to reach the wrapper — which is what
/// keeps the callbacks free of locks a control thread could be holding.
pub struct Vst3HostState {
    latency_dirty: AtomicBool,
    parameter_values_dirty: AtomicBool,
    parameter_titles_dirty: AtomicBool,
    /// Whether the plugin's parameter list or values changed in a way the
    /// host's copy of the list does not yet reflect. Raised by
    /// `kParamValuesChanged`, `kParamTitlesChanged` and a completed
    /// `kReloadComponent` cycle; read and cleared by the parameter rescan.
    parameters_rescan: AtomicBool,
    /// The `restartComponent` flags that need a deactivate/reactivate cycle
    /// this host has not yet run: `kIoChanged` and `kReloadComponent`.
    component_restart: AtomicI32,
    /// Whether a [`RE_READ_RESTART_FLAGS`] flag is waiting. Apart from
    /// `component_restart`, whose pending state silences the detector input.
    re_read_pending: AtomicBool,
    /// Every `restartComponent` flag this host does not act on, accumulated.
    ///
    /// Recorded rather than ignored: a flag nobody handles and nobody counted is
    /// a behaviour difference with no evidence of itself.
    unhandled_restart_flags: AtomicI32,
    /// Whether the plugin has reported a state change that has not been
    /// consumed. Set from the plugin's own `setDirty`; cleared on the control
    /// path.
    state_dirty: AtomicBool,
    latency_notifier: OnceLock<LatencyChangeNotifier>,
    /// The wake fired for every plugin-initiated ask this host may only answer
    /// off the calling thread.
    request_notifier: OnceLock<PluginHostRequestNotifier>,
    gestures: ParameterGestureQueue,
    /// The plugin's own edits on their way *out* to the host's observers.
    ///
    /// Distinct from `gestures`, which carries the same edits the other way — to
    /// the processor, coalesced per parameter, because the DSP is owed the value
    /// the user landed on and nothing in between. This queue keeps every event in
    /// order, because what it carries is the gesture's shape.
    parameter_events: Arc<PluginParameterEventQueue>,
    /// Values the processor reported in a block's `outputParameterChanges`,
    /// waiting for the control path to hand them to the edit controller.
    ///
    /// VST3 forbids the processor and the controller from talking to each
    /// other, so a meter, a gain-reduction readout or a value the processor's
    /// own modulation moved reaches the plugin's editor only if the host
    /// carries it. Coalesced per parameter like `gestures`: the controller is
    /// owed the value the processor last reported, not every block's.
    controller_updates: ParameterGestureQueue,
    deferred: DeferredMessageQueue,
}

impl Default for Vst3HostState {
    fn default() -> Self {
        Self::with_processor_producer().0
    }
}

impl Vst3HostState {
    pub fn with_processor_producer() -> (Self, ProcessorReportProducer) {
        let (parameter_events, processor_reports) =
            PluginParameterEventQueue::default_with_processor_producer();
        let state = Self {
            latency_dirty: AtomicBool::new(false),
            parameter_values_dirty: AtomicBool::new(false),
            parameter_titles_dirty: AtomicBool::new(false),
            parameters_rescan: AtomicBool::new(false),
            component_restart: AtomicI32::new(0),
            re_read_pending: AtomicBool::new(false),
            unhandled_restart_flags: AtomicI32::new(0),
            state_dirty: AtomicBool::new(false),
            latency_notifier: OnceLock::new(),
            request_notifier: OnceLock::new(),
            gestures: ParameterGestureQueue::new(),
            parameter_events: Arc::new(parameter_events),
            controller_updates: ParameterGestureQueue::new(),
            deferred: DeferredMessageQueue::new(),
        };
        (state, processor_reports)
    }
    /// Install the wake fired when this plugin flags a latency change. First
    /// install wins, so the wake cannot be hijacked mid-life.
    pub fn set_latency_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.latency_notifier.set(notifier).is_ok()
    }

    /// Install the wake fired for every plugin-initiated ask this host answers
    /// off the calling thread. First install wins; a second call changes
    /// nothing and reports `false`, so the wake cannot be hijacked mid-life.
    ///
    /// A re-read or a component restart asked for before this install had no
    /// wake to carry it, so one is sent here.
    pub fn set_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        if self.request_notifier.set(notifier).is_err() {
            return false;
        }
        // Pairs with the fence in `record_restart`: a request raised on another
        // thread during this install is seen by one side or both.
        fence(Ordering::SeqCst);
        if self.re_read_pending.load(Ordering::Acquire) || self.component_restart_pending() {
            if let Some(notify) = self.request_notifier.get() {
                notify(PluginHostRequest::ComponentRestart);
            }
        }
        true
    }

    /// Record that the plugin's own state changed, then wake the observer.
    ///
    /// The flag store is lock-free and allocation-free — one release store, the
    /// same discipline as the CLAP side's
    /// [`HostCallbackState::mark_state_dirty`](crate::clap_host::HostCallbackState::mark_state_dirty).
    /// The wake itself may allocate, and may: `setDirty` reaches this host
    /// through `IComponentHandler2` — the controller's interface, which VST3
    /// binds to the UI thread (mirroring CLAP's main-thread `mark_dirty`) — so
    /// a spec-violating caller pays one bounded allocation, and the control
    /// path consumes the flag through [`Self::take_state_dirty`].
    pub fn mark_state_dirty(&self) {
        self.state_dirty.store(true, Ordering::Release);
        if let Some(notify) = self.request_notifier.get() {
            notify(PluginHostRequest::StateDirty);
        }
    }

    /// Atomically read-and-clear the state-dirty flag.
    pub fn take_state_dirty(&self) -> bool {
        self.state_dirty.swap(false, Ordering::AcqRel)
    }

    /// Whether a latency change is pending, without consuming it.
    pub fn is_latency_dirty(&self) -> bool {
        self.latency_dirty.load(Ordering::Acquire)
    }

    pub fn take_latency_dirty(&self) -> bool {
        self.latency_dirty.swap(false, Ordering::AcqRel)
    }

    pub fn clear_latency_dirty(&self) {
        self.latency_dirty.store(false, Ordering::Release);
    }

    pub fn take_parameter_values_dirty(&self) -> bool {
        self.parameter_values_dirty.swap(false, Ordering::AcqRel)
    }

    pub fn take_parameter_titles_dirty(&self) -> bool {
        self.parameter_titles_dirty.swap(false, Ordering::AcqRel)
    }

    /// Read and clear the request to re-enumerate the parameter list.
    pub fn take_parameters_rescan(&self) -> bool {
        self.parameters_rescan.swap(false, Ordering::AcqRel)
    }

    /// Ask for the parameter list to be re-enumerated, and wake the observer
    /// that does it. Control path, or the controller's UI thread.
    pub fn request_parameters_rescan(&self) {
        self.parameters_rescan.store(true, Ordering::Release);
        if let Some(notify) = self.request_notifier.get() {
            notify(PluginHostRequest::ParametersRescan);
        }
    }

    /// Read and clear the restart flags that need a reactivation cycle.
    pub(crate) fn component_restart_pending(&self) -> bool {
        self.component_restart.load(Ordering::Acquire) != 0
    }

    pub fn take_component_restart(&self) -> int32 {
        self.component_restart.swap(0, Ordering::AcqRel)
    }

    /// Whether a request to read the controller again is waiting.
    pub(crate) fn re_read_is_pending(&self) -> bool {
        self.re_read_pending.load(Ordering::Acquire)
    }

    /// Read and clear the request to read the controller again.
    pub(crate) fn take_pending_re_read(&self) -> bool {
        self.re_read_pending.swap(false, Ordering::AcqRel)
    }

    /// Writes and editor edits the processor will never take. Each
    /// refused write counts, not each distinct parameter; what an offline,
    /// inactive or layout-refused instance still holds when it drops counts
    /// once per waiting parameter.
    pub fn dropped_parameter_edits(&self) -> u32 {
        self.gestures.dropped.load(Ordering::Acquire)
    }

    /// Processor reports that will never reach the controller: the output list
    /// or the store waiting for the control path had no room. Each refused
    /// report counts, not each distinct parameter.
    pub fn dropped_controller_updates(&self) -> u32 {
        self.controller_updates.dropped.load(Ordering::Acquire)
    }

    /// Count reports refused before they reached the store. **Audio thread.**
    pub(crate) fn add_dropped_controller_updates(&self, lost: u32) {
        self.controller_updates.count_dropped(lost);
    }

    /// The restart flags this host has been asked for and does not act on.
    pub fn unhandled_restart_flags(&self) -> i32 {
        self.unhandled_restart_flags.load(Ordering::Acquire)
    }

    /// Record an edit the plugin's own editor made. Callable from any thread.
    ///
    /// Two records, because the edit is owed to two different readers: the
    /// processor needs the value to render it, and the host's observers need the
    /// event to reflect and record it. Neither substitutes for the other — the
    /// processor's copy is coalesced and consumed by the audio thread, and the
    /// observers' copy is ordered and consumed off it.
    ///
    /// The value is normalized, which is the only scale VST3 states it in and the
    /// scale `get_parameters` reports, so the two agree without a conversion.
    pub fn record_parameter_edit(&self, param_id: ParamID, value: ParamValue) {
        self.gestures.record(param_id, value);
        self.parameter_events
            .push(PluginParameterEvent::value(param_id, value).from_editor());
    }

    /// Queue a write the *host* made for the processor. Control path.
    ///
    /// Deliberately not [`record_parameter_edit`](Self::record_parameter_edit):
    /// the observers' queue carries what the plugin said, and echoing the host's
    /// own write into it would come back as a plugin-initiated edit — marking the
    /// project dirty and re-publishing a value the host is the one that set.
    pub fn queue_host_parameter_write(&self, param_id: ParamID, value: ParamValue) {
        self.gestures.record(param_id, value);
    }

    pub(crate) fn queue_host_parameter_write_with_origin(
        &self,
        param_id: ParamID,
        value: ParamValue,
        origin: HostParameterOrigin,
    ) {
        self.gestures.record_with_origin(param_id, value, origin);
    }

    pub(crate) fn discard_scheduled_parameter_writes(&self, param_id: ParamID) -> bool {
        self.gestures.discard_scheduled(param_id)
    }

    pub(crate) fn drain_parameter_edits_with_origins(
        &self,
        out: &mut [HostParameterUpdate],
        origins: &mut [HostParameterOrigin],
    ) -> usize {
        self.gestures.drain_with_origins(out, origins)
    }

    /// Count writes the wrapper gave up on. **RT-safe.**
    pub(crate) fn add_dropped_parameter_edits(&self, lost: u32) {
        self.gestures.count_dropped(lost);
    }

    /// Drop every write waiting for the processor, host writes and editor
    /// gestures alike. **Control path**, once the plugin has accepted a
    /// restored state: a write made before the load would otherwise reach the
    /// next block and revert its parameter to the pre-load value.
    pub fn discard_parameter_edits(&self) {
        self.gestures.discard_waiting();
    }

    /// Empty the writes still waiting and count them as lost, once per
    /// parameter. **Control path**, when no further block will take them.
    pub(crate) fn drop_waiting_parameter_edits(&self) {
        let mut waiting = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let lost = self.gestures.drain(&mut waiting);
        self.gestures
            .count_dropped(u32::try_from(lost).unwrap_or(u32::MAX));
    }

    /// Record that the plugin opened an edit on one parameter.
    pub fn record_gesture_begin(&self, param_id: ParamID) {
        self.parameter_events
            .push(PluginParameterEvent::gesture_begin(param_id).from_editor());
    }

    /// Record that the plugin closed the edit it opened.
    pub fn record_gesture_end(&self, param_id: ParamID) {
        self.parameter_events
            .push(PluginParameterEvent::gesture_end(param_id).from_editor());
    }

    /// Record a value the processor reported for one of its parameters.
    /// **Wait-free; called from the audio thread** after `process` returns.
    ///
    /// The controller is always owed it. The host's observers — the renderer's
    /// parameter snapshot, dirty tracking, automation recording — are owed it
    /// only when `observed`: a read-only parameter is a readout, and treating a
    /// meter's every movement as an edit would mark the project dirty on every
    /// block it moves.
    ///
    /// The value is taken as [`accepted_processor_report`] reads it.
    pub fn record_processor_output(
        &self,
        param_id: ParamID,
        value: ParamValue,
        observed: bool,
        processor_reports: &mut ProcessorReportProducer,
    ) {
        let Some(value) = accepted_processor_report(value) else {
            return;
        };
        self.controller_updates.record(param_id, value);
        signal_pending_parameter_flush();
        if observed {
            processor_reports.push(PluginParameterEvent::value(param_id, value));
        }
    }

    /// Move the processor's reported values waiting for the controller into
    /// `out`, in ascending parameter id. Control path.
    pub fn drain_controller_updates(&self, out: &mut [HostParameterUpdate]) -> usize {
        self.controller_updates.drain(out)
    }

    /// The queue this plugin's own parameter events land in.
    pub fn parameter_event_queue(&self) -> Arc<PluginParameterEventQueue> {
        Arc::clone(&self.parameter_events)
    }

    /// Move waiting gestures into `out`. **Audio thread.** Allocation-free.
    pub fn drain_parameter_edits(&self, out: &mut [HostParameterUpdate]) -> usize {
        self.gestures.drain(out)
    }

    /// Copy waiting gestures into `out` and leave them waiting. **Control
    /// path**, for a delivery that may not be taken.
    pub fn peek_parameter_edits(&self, out: &mut [HostParameterUpdate]) -> usize {
        self.gestures.peek(out)
    }

    /// Clear each peeked value the processor took, unless a newer one has
    /// replaced it since.
    pub fn settle_parameter_edits(&self, delivered: &[HostParameterUpdate]) {
        for update in delivered {
            self.gestures.settle(update.param_id, update.value);
        }
    }

    /// Record what `restartComponent` asked for.
    ///
    /// Split from the handler so the flag rules can be read, and tested, without
    /// a COM object: which flags this host acts on is a hosting decision, not a
    /// property of the vtable.
    pub fn record_restart(&self, flags: int32) {
        if flags & RestartFlags_::kLatencyChanged != 0 {
            self.latency_dirty.store(true, Ordering::Release);
        }
        if flags & RestartFlags_::kParamValuesChanged != 0 {
            self.parameter_values_dirty.store(true, Ordering::Release);
        }
        if flags & RestartFlags_::kParamTitlesChanged != 0 {
            self.parameter_titles_dirty.store(true, Ordering::Release);
        }
        let reactivating = flags & COMPONENT_RESTART_FLAGS;
        if reactivating != 0 {
            self.component_restart
                .fetch_or(reactivating, Ordering::AcqRel);
        }
        let re_reading = flags & RE_READ_RESTART_FLAGS != 0;
        if re_reading {
            self.re_read_pending.store(true, Ordering::Release);
        }

        let handled = RestartFlags_::kLatencyChanged
            | RestartFlags_::kParamValuesChanged
            | RE_READ_RESTART_FLAGS
            | COMPONENT_RESTART_FLAGS;
        self.unhandled_restart_flags
            .fetch_or(flags & !handled, Ordering::AcqRel);

        // Wake only once the flags are visible, so an observer this call wakes
        // sees the change it is being woken for. The wake itself may allocate,
        // and may because `restartComponent` reaches this host through
        // `IComponentHandler` — the controller's interface, which VST3 binds to
        // the UI thread. The flags above are set first and unconditionally, so a
        // plugin that flags from somewhere else still has its change picked up by
        // the next control-path visit even if the wake is the wrong thing to do
        // there.
        if flags & RestartFlags_::kLatencyChanged != 0 {
            if let Some(notify) = self.latency_notifier.get() {
                notify();
            }
        }
        if flags & (RestartFlags_::kParamValuesChanged | RestartFlags_::kParamTitlesChanged) != 0 {
            self.request_parameters_rescan();
        }
        // A re-read is carried by the component restart because that runs on
        // the UI thread, which VST3 binds the controller to; the parameter
        // rescan runs on a watcher thread.
        if reactivating != 0 || re_reading {
            // Pairs with the fence in `set_request_notifier`.
            fence(Ordering::SeqCst);
            if let Some(notify) = self.request_notifier.get() {
                notify(PluginHostRequest::ComponentRestart);
            }
        }
    }

    /// Take ownership of a message raised on a thread that must not deliver it.
    ///
    /// Returns false when the deferral buffer is full, which is the one case the
    /// caller must report rather than swallow.
    pub(crate) fn defer_message(&self, target: MessageTarget, message: ComPtr<IMessage>) -> bool {
        self.deferred.defer(target, message)
    }

    /// Hand every deferred message to the caller, which is expected to be on the
    /// thread allowed to deliver them. Control path only.
    pub fn take_deferred_messages(&self) -> Vec<PendingMessage> {
        self.deferred.take()
    }
}

impl Drop for Vst3HostState {
    fn drop(&mut self) {
        // Undelivered messages still hold a reference each. Taking them here
        // releases those references rather than leaking one per message.
        let _ = self.deferred.take();
    }
}
