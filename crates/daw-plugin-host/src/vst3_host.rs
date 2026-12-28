//! The host side of a VST3 connection: the objects a plugin is given, and the
//! state it writes through them.
//!
//! A VST3 plugin talks back to its host through three objects it never
//! allocates: `IHostApplication` (identity, and the factory for the shared
//! objects the format lets a plugin ask the host for), `IPlugInterfaceSupport`
//! (which optional host interfaces exist), and `IComponentHandler` — extended
//! by `IComponentHandler2`, whose `setDirty` is how an edit the plugin made
//! behind the host's back reaches the project's dirty mark — for parameter
//! gestures and restart requests. All three live here, together with
//! [`Vst3HostState`] — the record of everything a plugin has told the host that
//! the host has not acted on yet.
//!
//! Nothing here calls back into the plugin.
//!
//! What each object may do is set by the thread VST3 binds it to, and the two
//! groups differ:
//!
//! * `IComponentHandler` — with its `IComponentHandler2` extension — is the
//!   *controller's* handler, and the format binds the
//!   controller to the UI thread. Its methods are still written lock-free and
//!   allocation-free — a plugin that ignores that rule and edits from its
//!   processor then costs this host nothing, which is why the gesture and
//!   deferred-message queues are fixed-size slot arrays rather than channels.
//! * `IHostApplication::createInstance`, and the `IMessage` and `IAttributeList`
//!   it returns, allocate and lock. They have to: the plugin owns the lifetime of
//!   the object it asks for, so the host cannot hand out preallocated storage,
//!   and an attribute list is a keyed map by definition. VST3 expects a plugin to
//!   compose messages off its processing path for exactly this reason.
//!
//! Sourdaw's own audio thread reaches none of this.

use crate::parameter_events::{
    signal_pending_parameter_flush, PluginParameterEvent, PluginParameterEventQueue,
    ProcessorReportProducer, Vst3ReportCoordinate,
};
use crate::traits::{
    signal_pending_process_refusal, HostParameterUpdate, LatencyChangeNotifier, PluginHostRequest,
    PluginHostRequestNotifier,
};
use std::collections::BTreeMap;
use std::ffi::{c_void, CStr, CString};
use std::sync::atomic::{
    fence, AtomicBool, AtomicI32, AtomicPtr, AtomicU32, AtomicU64, AtomicU8, Ordering,
};
use std::sync::{Arc, Mutex, OnceLock};
use vst3::com_scrape_types::Guid;
use vst3::Steinberg::Linux::IRunLoop;
use vst3::Steinberg::Vst::{
    IAttributeList, IAttributeListTrait, IAttributeList_::AttrID, IComponentHandler,
    IComponentHandler2, IComponentHandler2Trait, IComponentHandlerTrait, IHostApplication,
    IHostApplicationTrait, IMessage, IMessageTrait, IParamValueQueue, IParameterChanges,
    IPlugInterfaceSupport, IPlugInterfaceSupportTrait, ParamID, ParamValue, RestartFlags_,
    String128,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString,
    FUnknown, IBStream, IPlugFrame, IPlugView, TBool, TUID,
};
use vst3::{Class, ComPtr, ComWrapper, Interface};

/// The most parameter gestures the host will carry from one editor pass into
/// one audio block.
///
/// A bound rather than a queue that grows, because the enqueue side is reachable
/// from a plugin's own threads and the drain side is the audio thread: neither
/// may allocate. A knob drag produces one gesture per parameter per pass — the
/// slots coalesce by parameter id — so this is a ceiling on *distinct*
/// parameters moved between two blocks, not on mouse events.
pub(crate) const MAX_PARAMETER_GESTURES: usize = 64;

/// The most off-thread `IConnectionPoint` messages the host will hold for the
/// control path to deliver.
const MAX_DEFERRED_MESSAGES: usize = 32;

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

const SLOT_EMPTY: u8 = 0;
const SLOT_WRITING: u8 = 1;
const SLOT_READY: u8 = 2;

/// A processor's reported value as the host accepts it: VST3 parameters are
/// normalised, so a finite value is clamped to `0..=1`. A non-finite one is
/// refused, as `performEdit` refuses one: the renderer rejects a whole batch
/// that carries one, gesture ends with it.
pub(crate) fn accepted_processor_report(value: ParamValue) -> Option<ParamValue> {
    value.is_finite().then(|| value.clamp(0.0, 1.0))
}

// ── Parameter gestures ──────────────────────────────────────────────────

struct GestureSlot {
    param_id: AtomicU32,
    value_bits: AtomicU64,
    /// When the value was stored, from the queue's
    /// [`next_sequence`](ParameterGestureQueue::next_sequence).
    sequence: AtomicU64,
    state: AtomicU8,
}

impl GestureSlot {
    fn new() -> Self {
        Self {
            param_id: AtomicU32::new(0),
            value_bits: AtomicU64::new(0),
            sequence: AtomicU64::new(0),
            state: AtomicU8::new(SLOT_EMPTY),
        }
    }
}

/// One slot's contents as a drain or a peek read them, before the values for
/// one parameter are coalesced.
#[derive(Clone, Copy, Default)]
struct WaitingValue {
    param_id: ParamID,
    sequence: u64,
    value: ParamValue,
}

// The matching VST3 processor handle is unique. Foreign handles poison the
// witness before they mutate it. A large staging refusal poisons before its
// count changes; smaller increments cannot cross the remaining guard band in
// the one supported producer operation before the terminal store.
const CONTROLLER_SEQUENCE_LIMIT: u64 = u64::MAX / 2;
const CONTROLLER_DROP_LIMIT: u32 = u32::MAX / 2;
const CONTROLLER_DROP_GUARD: u32 = u32::MAX / 4;

#[cfg(test)]
#[derive(Default)]
struct ControllerReportInterposition {
    after_store_reservation: Option<Box<dyn FnOnce() + Send>>,
    after_drop_reservation: Option<Box<dyn FnOnce() + Send>>,
    before_oversize_drop: Option<Box<dyn FnOnce() + Send>>,
}

/// The editor gestures a plugin has performed that the processor has not seen.
///
/// VST3 forbids the processor and the controller from talking to each other, so
/// a value the user moved in the editor reaches the DSP only if the host carries
/// it — as a point on an `IParamValueQueue` inside the next block's
/// `inputParameterChanges`. This is where it waits in between.
///
/// One parameter can hold two slots. Producers are concurrent — plugin
/// threads, the control path and the audio thread all record — and a record
/// matches only a ready slot, so one that runs while another producer or the
/// drain holds the parameter's slot opens a second one. Preventing that would
/// take a lock or a wait. Instead every stored value carries a queue-wide
/// sequence number, and a drain or peek hands the processor only the newest
/// value per parameter.
struct ParameterGestureQueue {
    slots: [GestureSlot; MAX_PARAMETER_GESTURES],
    next_sequence: AtomicU64,
    controller_terminal: AtomicBool,
    #[cfg(test)]
    controller_interposition: std::sync::Mutex<ControllerReportInterposition>,
    /// Values meant for this queue that nothing kept.
    dropped: AtomicU32,
}

/// Primitive report words and slots, without the plugin or its host lifetime.
#[derive(Clone)]
pub struct Vst3ControllerReportWitness(Arc<ParameterGestureQueue>);

impl Vst3ControllerReportWitness {
    /// A control-seam sample, or an off-seam invalidation check only.
    pub fn cut(&self) -> Option<(u64, u32)> {
        self.0.controller_cut()
    }

    pub fn same_queue(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl ParameterGestureQueue {
    fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| GestureSlot::new()),
            next_sequence: AtomicU64::new(0),
            controller_terminal: AtomicBool::new(false),
            #[cfg(test)]
            controller_interposition: std::sync::Mutex::new(
                ControllerReportInterposition::default(),
            ),
            dropped: AtomicU32::new(0),
        }
    }

    /// Count `lost` values and, on the first ones, ask the control path to
    /// report them. Lock-free and allocation-free.
    fn count_dropped(&self, lost: u32) {
        if lost == 0 {
            return;
        }
        if self.dropped.fetch_add(lost, Ordering::AcqRel) == 0 {
            signal_pending_process_refusal();
        }
    }

    /// Store a value into a slot this caller holds in `SLOT_WRITING`, stamped
    /// newer than every value stored before it. The caller's `Release` store
    /// of `SLOT_READY` publishes both.
    fn store_value<const CONTROLLER: bool>(&self, slot: &GestureSlot, value_bits: u64) -> u64 {
        slot.value_bits.store(value_bits, Ordering::Relaxed);
        let sequence = self.next_sequence.fetch_add(
            1,
            if CONTROLLER {
                Ordering::SeqCst
            } else {
                Ordering::Relaxed
            },
        );
        #[cfg(test)]
        if CONTROLLER {
            let hook = self
                .controller_interposition
                .lock()
                .unwrap()
                .after_store_reservation
                .take();
            if let Some(hook) = hook {
                hook();
            }
        }
        if CONTROLLER && sequence >= CONTROLLER_SEQUENCE_LIMIT - 1 {
            self.controller_terminal.store(true, Ordering::SeqCst);
        }
        slot.sequence.store(sequence, Ordering::Relaxed);
        sequence
    }

    fn count_controller_dropped(&self, lost: u32) {
        if lost == 0 {
            return;
        }
        if lost >= CONTROLLER_DROP_GUARD {
            self.controller_terminal.store(true, Ordering::SeqCst);
            #[cfg(test)]
            {
                let hook = self
                    .controller_interposition
                    .lock()
                    .unwrap()
                    .before_oversize_drop
                    .take();
                if let Some(hook) = hook {
                    hook();
                }
            }
        }
        let previous = self.dropped.fetch_add(lost, Ordering::SeqCst);
        #[cfg(test)]
        {
            let hook = self
                .controller_interposition
                .lock()
                .unwrap()
                .after_drop_reservation
                .take();
            if let Some(hook) = hook {
                hook();
            }
        }
        if previous >= CONTROLLER_DROP_LIMIT.saturating_sub(lost) {
            self.controller_terminal.store(true, Ordering::SeqCst);
        }
        if previous == 0 {
            signal_pending_process_refusal();
        }
    }

    fn controller_boundary(&self) -> Option<Vst3ReportCoordinate> {
        let issued = self.next_sequence.load(Ordering::SeqCst);
        let dropped = self.dropped.load(Ordering::SeqCst);
        if issued >= CONTROLLER_SEQUENCE_LIMIT
            || dropped >= CONTROLLER_DROP_LIMIT
            || self.controller_terminal.load(Ordering::SeqCst)
            || self.next_sequence.load(Ordering::SeqCst) != issued
            || self.dropped.load(Ordering::SeqCst) != dropped
            || self.controller_terminal.load(Ordering::SeqCst)
        {
            return None;
        }
        Some(Vst3ReportCoordinate { issued, dropped })
    }

    /// A control-seam sample; it is not valid without excluding the real producer.
    fn controller_cut(&self) -> Option<(u64, u32)> {
        let sequence = self.next_sequence.load(Ordering::SeqCst);
        let dropped = self.dropped.load(Ordering::SeqCst);
        if self.controller_terminal.load(Ordering::SeqCst)
            || sequence >= CONTROLLER_SEQUENCE_LIMIT
            || dropped >= CONTROLLER_DROP_LIMIT
            || self
                .slots
                .iter()
                .any(|slot| slot.state.load(Ordering::Acquire) == SLOT_WRITING)
            || self.next_sequence.load(Ordering::SeqCst) != sequence
            || self.dropped.load(Ordering::SeqCst) != dropped
            || self.controller_terminal.load(Ordering::SeqCst)
        {
            return None;
        }
        Some((sequence, dropped))
    }

    /// Record one `performEdit`. A parameter already waiting is overwritten
    /// rather than queued behind itself: the processor is owed the value the
    /// user landed on, and a drag that outran the block rate would otherwise
    /// fill the queue with values nobody will ever hear.
    fn record(&self, param_id: ParamID, value: ParamValue) {
        let _ = self.record_inner::<false>(param_id, value);
    }

    fn record_controller(&self, param_id: ParamID, value: ParamValue) -> Option<u64> {
        let sequence = self.record_inner::<true>(param_id, value)?;
        if sequence >= CONTROLLER_SEQUENCE_LIMIT - 1
            || self.controller_terminal.load(Ordering::SeqCst)
        {
            return None;
        }
        Some(sequence + 1)
    }

    fn record_inner<const CONTROLLER: bool>(
        &self,
        param_id: ParamID,
        value: ParamValue,
    ) -> Option<u64> {
        let value_bits = value.to_bits();
        if let Some(sequence) = self.overwrite::<CONTROLLER>(param_id, value_bits) {
            return Some(sequence);
        }

        for slot in &self.slots {
            if slot
                .state
                .compare_exchange(
                    SLOT_EMPTY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            slot.param_id.store(param_id, Ordering::Relaxed);
            let sequence = self.store_value::<CONTROLLER>(slot, value_bits);
            slot.state.store(SLOT_READY, Ordering::Release);
            return Some(sequence);
        }

        // Every slot is taken by a different parameter and the drain has not
        // run. Retry the overwrite once — a slot may have been claimed by this
        // same parameter in between — and otherwise drop the gesture, which is
        // the only option that does not allocate here.
        if let Some(sequence) = self.overwrite::<CONTROLLER>(param_id, value_bits) {
            return Some(sequence);
        }
        if CONTROLLER {
            self.count_controller_dropped(1);
        } else {
            self.count_dropped(1);
        }
        None
    }

    /// Replace the value waiting for `param_id`, if one is. Only ever that
    /// parameter's: between the unclaimed match and the claim, a drain or a
    /// discard can empty the slot and a `record` reclaim it for another id.
    ///
    /// So the id is read again once the slot is held. The `Acquire` claim
    /// reads the `Release` that published `SLOT_READY` after `record` stored
    /// the id, so that second read sees the id the slot holds now, and no one
    /// relabels a slot while it is `SLOT_WRITING`. A foreign slot is published
    /// back to `SLOT_READY` untouched and the search goes on, so `record` falls
    /// through to a free slot. A slot reclaimed for this same id needs no
    /// generation counter: the overwrite then lands after that racing edit, and
    /// the processor is owed whichever of the two arrived last.
    fn overwrite<const CONTROLLER: bool>(&self, param_id: ParamID, value_bits: u64) -> Option<u64> {
        for slot in &self.slots {
            if slot.state.load(Ordering::Acquire) != SLOT_READY
                || slot.param_id.load(Ordering::Relaxed) != param_id
            {
                continue;
            }
            #[cfg(test)]
            overwrite_seam::before_claim(self);
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            if slot.param_id.load(Ordering::Relaxed) != param_id {
                slot.state.store(SLOT_READY, Ordering::Release);
                continue;
            }
            let sequence = self.store_value::<CONTROLLER>(slot, value_bits);
            slot.state.store(SLOT_READY, Ordering::Release);
            return Some(sequence);
        }
        None
    }

    /// Move every waiting gesture into `out`, one per parameter carrying the
    /// value stored last, in ascending parameter id.
    ///
    /// Ordered because `IParameterChanges` is read by index and a plugin is
    /// entitled to assume one queue per parameter: emitting the same id twice in
    /// one block, or in an order that varies between blocks, makes the automation
    /// a plugin sees depend on which slot happened to be free.
    fn drain(&self, out: &mut [HostParameterUpdate]) -> usize {
        self.drain_with(out, |_, _| {})
    }

    fn drain_with(
        &self,
        out: &mut [HostParameterUpdate],
        on_entry: impl FnMut(usize, u64),
    ) -> usize {
        let mut taken = [WaitingValue::default(); MAX_PARAMETER_GESTURES];
        let limit = out.len().min(MAX_PARAMETER_GESTURES);
        let mut count = 0;
        for slot in &self.slots {
            if count >= limit {
                break;
            }
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            taken[count] = WaitingValue {
                param_id: slot.param_id.load(Ordering::Relaxed),
                sequence: slot.sequence.load(Ordering::Relaxed),
                value: f64::from_bits(slot.value_bits.load(Ordering::Relaxed)),
            };
            count += 1;
            slot.state.store(SLOT_EMPTY, Ordering::Release);
        }
        coalesce_newest_with(&mut taken[..count], out, on_entry)
    }

    /// Copy every waiting value into `out`, in ascending parameter id, and
    /// leave each one waiting. Pair with [`settle`](Self::settle) once the
    /// processor has taken them. **Control path only, under the exclusive
    /// access seam.**
    ///
    /// Read without claiming the slot: a claimed slot is invisible to a
    /// concurrent [`record`](Self::record) for the same parameter, which would
    /// then open a second slot for it. With the audio thread excluded nothing
    /// drains or re-labels a ready slot, so its id is stable while it is read,
    /// and its value is whichever one the last overwrite left.
    fn peek(&self, out: &mut [HostParameterUpdate]) -> usize {
        let mut seen = [WaitingValue::default(); MAX_PARAMETER_GESTURES];
        let limit = out.len().min(MAX_PARAMETER_GESTURES);
        let mut count = 0;
        for slot in &self.slots {
            if count >= limit {
                break;
            }
            if slot.state.load(Ordering::Acquire) != SLOT_READY {
                continue;
            }
            seen[count] = WaitingValue {
                param_id: slot.param_id.load(Ordering::Relaxed),
                sequence: slot.sequence.load(Ordering::Acquire),
                value: f64::from_bits(slot.value_bits.load(Ordering::Acquire)),
            };
            count += 1;
        }
        coalesce_newest(&mut seen[..count], out)
    }

    /// Clear what the processor was just handed for `param_id`: the slot
    /// still holding `value`, and every slot for the parameter stored before
    /// it, which that delivery superseded — left waiting, an older duplicate
    /// would reach the next block and revert the parameter. A value stored
    /// since the peek is newer and stays waiting, so it is never lost to an
    /// older delivery.
    fn settle(&self, param_id: ParamID, value: ParamValue) {
        let Some(delivered) = self.delivered_sequence(param_id, value.to_bits()) else {
            return;
        };
        for slot in &self.slots {
            let Some(sequence) = self.claim_slot_for(slot, param_id) else {
                continue;
            };
            let next = if sequence <= delivered {
                SLOT_EMPTY
            } else {
                SLOT_READY
            };
            slot.state.store(next, Ordering::Release);
        }
    }

    /// The newest sequence among `param_id`'s waiting slots that still hold
    /// `value_bits`, or `None` when a newer value has replaced every one.
    fn delivered_sequence(&self, param_id: ParamID, value_bits: u64) -> Option<u64> {
        let mut delivered = None;
        for slot in &self.slots {
            let Some(sequence) = self.claim_slot_for(slot, param_id) else {
                continue;
            };
            if slot.value_bits.load(Ordering::Relaxed) == value_bits {
                delivered = delivered.max(Some(sequence));
            }
            slot.state.store(SLOT_READY, Ordering::Release);
        }
        delivered
    }

    /// Claim `slot` if it is waiting with a value for `param_id`, and return
    /// that value's sequence. The caller publishes the slot again. The id is
    /// read again once the slot is held, as in [`overwrite`](Self::overwrite).
    fn claim_slot_for(&self, slot: &GestureSlot, param_id: ParamID) -> Option<u64> {
        if slot.state.load(Ordering::Acquire) != SLOT_READY
            || slot.param_id.load(Ordering::Relaxed) != param_id
        {
            return None;
        }
        slot.state
            .compare_exchange(
                SLOT_READY,
                SLOT_WRITING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .ok()?;
        if slot.param_id.load(Ordering::Relaxed) != param_id {
            slot.state.store(SLOT_READY, Ordering::Release);
            return None;
        }
        Some(slot.sequence.load(Ordering::Relaxed))
    }

    /// Drop every value waiting, without delivering it. Lock-free and
    /// allocation-free.
    ///
    /// A slot a concurrent [`record`](Self::record) is still writing is left
    /// alone: that edit lands after the discard, so it is newer than whatever
    /// the discard was answering and is owed to the processor.
    fn discard_waiting(&self) {
        for slot in &self.slots {
            let _ = slot.state.compare_exchange(
                SLOT_READY,
                SLOT_EMPTY,
                Ordering::AcqRel,
                Ordering::Relaxed,
            );
        }
    }
}

/// Write the newest of `waiting`'s values for each parameter into `out`, in
/// ascending parameter id, and return how many were written.
///
/// Unstable because it is the only sort with no allocating path, and a drain
/// runs on the audio thread. Nothing is lost by it: the key includes the
/// sequence, which no two stored values share, so there are no equal keys.
fn coalesce_newest(waiting: &mut [WaitingValue], out: &mut [HostParameterUpdate]) -> usize {
    coalesce_newest_with(waiting, out, |_, _| {})
}

fn coalesce_newest_with(
    waiting: &mut [WaitingValue],
    out: &mut [HostParameterUpdate],
    mut on_entry: impl FnMut(usize, u64),
) -> usize {
    waiting.sort_unstable_by_key(|entry| (entry.param_id, entry.sequence));
    let mut count = 0;
    for (index, entry) in waiting.iter().enumerate() {
        let superseded = waiting
            .get(index + 1)
            .is_some_and(|next| next.param_id == entry.param_id);
        if superseded {
            continue;
        }
        out[count] = HostParameterUpdate {
            param_id: entry.param_id,
            value: entry.value,
            sample_offset: 0,
        };
        on_entry(count, entry.sequence);
        count += 1;
    }
    count
}

/// A test-only pause between [`ParameterGestureQueue::overwrite`]'s match and
/// its claim, where another thread can empty a slot and reclaim it. Armed per
/// thread and fired once, so a hook that records into the queue does not
/// re-enter itself.
#[cfg(test)]
mod overwrite_seam {
    use super::ParameterGestureQueue;
    use std::cell::Cell;

    thread_local! {
        static BEFORE_CLAIM: Cell<Option<fn(&ParameterGestureQueue)>> = const { Cell::new(None) };
    }

    pub(super) fn arm(hook: fn(&ParameterGestureQueue)) {
        BEFORE_CLAIM.with(|armed| armed.set(Some(hook)));
    }

    pub(super) fn before_claim(queue: &ParameterGestureQueue) {
        if let Some(hook) = BEFORE_CLAIM.with(Cell::take) {
            hook(queue);
        }
    }
}

// ── Deferred connection-point messages ──────────────────────────────────

/// One `IConnectionPoint::notify` the host accepted on a thread that must not
/// deliver it.
///
/// The SDK's own connection proxy drops these. A silent drop is indistinguishable
/// from a plugin bug — the component believes it told the controller something —
/// so they are held here and delivered by the control path instead.
struct DeferredMessage {
    message: AtomicPtr<IMessage>,
    /// True when the message is bound for the controller, false for the
    /// component. A message must arrive at the peer of whoever raised it.
    to_controller: AtomicBool,
    state: AtomicU8,
}

impl DeferredMessage {
    fn new() -> Self {
        Self {
            message: AtomicPtr::new(std::ptr::null_mut()),
            to_controller: AtomicBool::new(false),
            state: AtomicU8::new(SLOT_EMPTY),
        }
    }
}

/// Where a deferred message is going.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageTarget {
    Component,
    Controller,
}

/// A message the control path took ownership of, with its destination.
pub struct PendingMessage {
    pub target: MessageTarget,
    pub message: ComPtr<IMessage>,
}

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
    controller_updates: Arc<ParameterGestureQueue>,
    deferred_messages: [DeferredMessage; MAX_DEFERRED_MESSAGES],
}

impl Default for Vst3HostState {
    fn default() -> Self {
        Self::with_processor_producer().0
    }
}

impl Vst3HostState {
    pub fn with_processor_producer() -> (Self, ProcessorReportProducer) {
        let (parameter_events, processor_reports) =
            PluginParameterEventQueue::vst3_with_processor_producer();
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
            controller_updates: Arc::new(ParameterGestureQueue::new()),
            deferred_messages: std::array::from_fn(|_| DeferredMessage::new()),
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
        let _roster_turn = self.parameter_events.begin_vst3_roster_notification();
        self.notify_parameters_rescan();
    }

    fn notify_parameters_rescan(&self) {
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
        self.controller_updates.count_controller_dropped(lost);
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
        self.parameter_events.push_vst3_controller(
            PluginParameterEvent::value(param_id, value),
            || {
                self.gestures.record(param_id, value);
            },
        );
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
        self.parameter_events.push_vst3_controller_with_boundary(
            PluginParameterEvent::gesture_begin(param_id),
            || self.controller_updates.controller_boundary(),
            || {},
        );
    }

    /// Record that the plugin closed the edit it opened.
    pub fn record_gesture_end(&self, param_id: ParamID) {
        self.parameter_events.push_vst3_controller_with_boundary(
            PluginParameterEvent::gesture_end(param_id),
            || self.controller_updates.controller_boundary(),
            || {},
        );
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
        if !processor_reports.belongs_to(&self.parameter_events) {
            self.controller_updates
                .controller_terminal
                .store(true, Ordering::SeqCst);
        }
        if observed {
            processor_reports.push_with(PluginParameterEvent::value(param_id, value), || {
                let reservation = self.controller_updates.record_controller(param_id, value);
                signal_pending_parameter_flush();
                reservation
            });
        } else {
            let _ = self.controller_updates.record_controller(param_id, value);
            signal_pending_parameter_flush();
        }
    }

    /// Retain only the controller report queue's primitive witness.
    pub fn controller_report_witness(&self) -> Vst3ControllerReportWitness {
        Vst3ControllerReportWitness(Arc::clone(&self.controller_updates))
    }

    /// The controller report words sampled while the caller excludes processing.
    pub fn controller_report_cut(&self) -> Option<(u64, u32)> {
        self.controller_updates.controller_cut()
    }

    /// Whether a processor report still waits for the controller.
    pub fn has_pending_controller_updates(&self) -> bool {
        self.controller_updates
            .slots
            .iter()
            .any(|slot| slot.state.load(Ordering::Acquire) != SLOT_EMPTY)
    }

    /// Move the processor's reported values waiting for the controller into
    /// `out`, in ascending parameter id. Control path.
    pub fn drain_controller_updates(&self, out: &mut [HostParameterUpdate]) -> usize {
        self.controller_updates.drain(out)
    }

    pub(crate) fn drain_controller_updates_with_ordinals(
        &self,
        out: &mut [HostParameterUpdate; MAX_PARAMETER_GESTURES],
        ordinals: &mut [Option<u64>; MAX_PARAMETER_GESTURES],
    ) -> usize {
        self.controller_updates.drain_with(out, |index, sequence| {
            ordinals[index] = if sequence < CONTROLLER_SEQUENCE_LIMIT - 1 {
                Some(sequence + 1)
            } else {
                None
            };
        })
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
        let _roster_turn = if flags
            & (RestartFlags_::kParamValuesChanged
                | RE_READ_RESTART_FLAGS
                | RestartFlags_::kReloadComponent)
            != 0
        {
            self.parameter_events.begin_vst3_roster_notification()
        } else {
            None
        };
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
            self.notify_parameters_rescan();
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
        for slot in &self.deferred_messages {
            if slot
                .state
                .compare_exchange(
                    SLOT_EMPTY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            slot.to_controller
                .store(target == MessageTarget::Controller, Ordering::Relaxed);
            slot.message.store(message.into_raw(), Ordering::Relaxed);
            slot.state.store(SLOT_READY, Ordering::Release);
            return true;
        }
        false
    }

    /// Hand every deferred message to the caller, which is expected to be on the
    /// thread allowed to deliver them. Control path only.
    pub fn take_deferred_messages(&self) -> Vec<PendingMessage> {
        let mut taken = Vec::new();
        for slot in &self.deferred_messages {
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            let raw = slot.message.swap(std::ptr::null_mut(), Ordering::Relaxed);
            let target = if slot.to_controller.load(Ordering::Relaxed) {
                MessageTarget::Controller
            } else {
                MessageTarget::Component
            };
            slot.state.store(SLOT_EMPTY, Ordering::Release);
            // SAFETY: `raw` is null or the pointer `defer_message` stored from
            // `ComPtr::into_raw`, which carries one reference; the READY->WRITING
            // exchange above and the swap to null mean this call alone adopts it.
            if let Some(message) = unsafe { ComPtr::from_raw(raw) } {
                taken.push(PendingMessage { target, message });
            }
        }
        taken
    }
}

impl Drop for Vst3HostState {
    fn drop(&mut self) {
        // Undelivered messages still hold a reference each. Taking them here
        // releases those references rather than leaking one per message.
        let _ = self.take_deferred_messages();
    }
}

// ── IComponentHandler ───────────────────────────────────────────────────

/// The handler a plugin's controller writes its edits and restart requests to.
pub struct Vst3ComponentHandler {
    state: std::sync::Arc<Vst3HostState>,
}

impl Vst3ComponentHandler {
    pub fn new(state: std::sync::Arc<Vst3HostState>) -> Self {
        Self { state }
    }
}

impl Class for Vst3ComponentHandler {
    type Interfaces = (IComponentHandler, IComponentHandler2);
}

impl IComponentHandlerTrait for Vst3ComponentHandler {
    /// The plugin opens an edit: every `performEdit` until the matching
    /// `endEdit` belongs to one continuous user gesture.
    ///
    /// Recorded in the same ordered queue as the values it brackets, because the
    /// bracket only means anything relative to them.
    unsafe fn beginEdit(&self, id: ParamID) -> tresult {
        self.state.record_gesture_begin(id);
        kResultOk
    }

    unsafe fn performEdit(&self, id: ParamID, value_normalized: ParamValue) -> tresult {
        if !value_normalized.is_finite() {
            return kInvalidArgument;
        }
        self.state.record_parameter_edit(id, value_normalized);
        kResultOk
    }

    unsafe fn endEdit(&self, id: ParamID) -> tresult {
        self.state.record_gesture_end(id);
        kResultOk
    }

    unsafe fn restartComponent(&self, flags: int32) -> tresult {
        self.state.record_restart(flags);
        kResultOk
    }
}

impl IComponentHandler2Trait for Vst3ComponentHandler {
    /// The plugin's own state changed somewhere `performEdit` does not cover —
    /// a preset loaded inside its editor, a mode switched behind a button — so
    /// the project holding it has unsaved changes.
    ///
    /// Flag and wake, nothing else: the wake reaches the project's dirty mark
    /// only from the control path, and this call arrives from inside the
    /// plugin. The same seam as the CLAP `mark_dirty` callback — the flag
    /// store is one lock-free, allocation-free atomic store; the wake itself
    /// may allocate, and may, because VST3 binds this interface to the
    /// controller's UI thread (mirroring CLAP's main-thread `mark_dirty`) — a
    /// spec-violating caller pays one bounded allocation, and nothing more.
    ///
    /// `state == false` says the plugin is no longer dirty. It records
    /// nothing: the seam is one-way, like CLAP's `mark_dirty`, which has no
    /// inverse. The project's dirty state aggregates every edit the session
    /// made, and one plugin's "clean" cannot unmark the others' unsaved work.
    unsafe fn setDirty(&self, state: TBool) -> tresult {
        if state != 0 {
            self.state.mark_state_dirty();
        }
        kResultOk
    }

    /// The remaining methods of the interface name services this host does not
    /// offer; `kNotImplemented` is the SDK's answer for those, and telling a
    /// plugin the truth beats having it wait on an open that never comes.
    unsafe fn requestOpenEditor(&self, _name: FIDString) -> tresult {
        kNotImplemented
    }

    unsafe fn startGroupEdit(&self) -> tresult {
        kNotImplemented
    }

    unsafe fn finishGroupEdit(&self) -> tresult {
        kNotImplemented
    }
}

// ── IHostApplication / IPlugInterfaceSupport ────────────────────────────

static HOST_NAME: &str = "Sourdaw";

/// The host object a component and a controller are `initialize`d with.
///
/// It is also the only allocator a plugin has for the shared objects the format
/// lets it ask for. `IMessage` is the one that matters: a component that cannot
/// allocate a message cannot say anything to its controller at all, so refusing
/// `createInstance` outright would silently disable every plugin that
/// communicates between its two halves.
pub struct Vst3HostApplication;

impl Class for Vst3HostApplication {
    type Interfaces = (IHostApplication, IPlugInterfaceSupport);
}

impl IHostApplicationTrait for Vst3HostApplication {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        if name.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `name` was null-checked above; the IHostApplication contract has
        // the plugin pass a writable `String128` that outlives this call.
        let name = unsafe { &mut *name };
        write_string128(name, HOST_NAME);
        kResultOk
    }

    /// Creates the two classes the format has a host create on a plugin's
    /// behalf, `IMessage` and `IAttributeList`, typed as the interface `iid`
    /// names. The created object holds one reference, the caller's.
    unsafe fn createInstance(
        &self,
        cid: *mut TUID,
        iid: *mut TUID,
        obj: *mut *mut c_void,
    ) -> tresult {
        if cid.is_null() || iid.is_null() || obj.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `obj` was null-checked above and is the plugin's writable
        // out-parameter for this call.
        unsafe { *obj = std::ptr::null_mut() };
        // SAFETY: `cid` was null-checked above and points at the plugin's TUID,
        // alive for this call.
        let cid = unsafe { &*cid };
        let created = if tuid_matches(cid, &IMessage::IID) {
            ComWrapper::new(Vst3Message::default()).to_com_ptr::<FUnknown>()
        } else if tuid_matches(cid, &IAttributeList::IID) {
            ComWrapper::new(Vst3AttributeList::default()).to_com_ptr::<FUnknown>()
        } else {
            None
        };
        let Some(created) = created else {
            return kNotImplemented;
        };
        // `queryInterface` takes the caller's reference on success; dropping
        // `created` then releases the construction reference, which frees the
        // object when the caller asked for an interface it does not have.
        let unknown = created.as_ptr();
        // SAFETY: `created` owns a live object, so `unknown` and its vtable are
        // valid for as long as `created` lives, which is to the end of this fn.
        let vtbl = unsafe { (*unknown).vtbl };
        // SAFETY: `vtbl` was just read from the live object above.
        let query_interface = unsafe { (*vtbl).queryInterface };
        // SAFETY: `iid` and `obj` were null-checked above and are the plugin's
        // valid TUID and out-parameter; `unknown` is live (see above).
        unsafe { query_interface(unknown, iid, obj) }
    }
}

impl IPlugInterfaceSupportTrait for Vst3HostApplication {
    /// Answered from the list of interfaces this host actually implements.
    ///
    /// A host that answers `kResultTrue` to everything is telling plugins to
    /// take paths it cannot serve; one that answers `kNotImplemented` is telling
    /// them nothing. Both are worse than the list. `IWaylandHost` and
    /// `IWaylandFrame` are absent because this host has no Wayland embedding
    /// path, and claiming them would send a plugin down a route that ends in a
    /// host with no surface to attach to.
    unsafe fn isPlugInterfaceSupported(&self, _iid: *const TUID) -> tresult {
        if _iid.is_null() {
            return kInvalidArgument;
        }
        let supported = [
            IComponentHandler::IID,
            IComponentHandler2::IID,
            IHostApplication::IID,
            IPlugInterfaceSupport::IID,
            IParameterChanges::IID,
            IParamValueQueue::IID,
            IMessage::IID,
            IAttributeList::IID,
            IBStream::IID,
            // The editor path: the host hosts an `IPlugView` and gives it an
            // `IPlugFrame` of its own (`crate::vst3_editor`).
            IPlugView::IID,
            IPlugFrame::IID,
        ];
        // SAFETY: `_iid` was null-checked above and points at the plugin's TUID,
        // alive for this call.
        let iid = unsafe { &*_iid };
        if supported
            .iter()
            .any(|candidate| tuid_matches(iid, candidate))
        {
            return kResultOk;
        }
        // Only Linux advertises a run loop, for the same reason the frame only
        // answers `queryInterface` for one there.
        if cfg!(target_os = "linux") && tuid_matches(iid, &IRunLoop::IID) {
            return kResultOk;
        }
        kResultFalse
    }
}

/// Whether a 16-byte class or interface id names the given interface.
///
/// `TUID` is a `c_char` array and a `Guid` is a `u8` array of the same bytes;
/// the platform-dependent byte order the format uses is already baked into both,
/// so this compares them as raw bytes and nothing reorders anything.
fn tuid_matches(candidate: &TUID, iid: &Guid) -> bool {
    candidate
        .iter()
        .zip(iid.iter())
        .all(|(left, right)| *left as u8 == *right)
}

/// The `TUID` spelling of an interface id, for the calls that take one.
pub fn tuid_from_guid(iid: &Guid) -> TUID {
    let mut tuid: TUID = [0; 16];
    for (slot, byte) in tuid.iter_mut().zip(iid.iter()) {
        *slot = *byte as std::ffi::c_char;
    }
    tuid
}

/// Write a UTF-8 string into a VST3 `String128`, truncating at the buffer and
/// always leaving it null-terminated.
fn write_string128(target: &mut String128, value: &str) {
    let mut index = 0;
    for unit in value.encode_utf16() {
        if index + 1 >= target.len() {
            break;
        }
        target[index] = unit;
        index += 1;
    }
    target[index] = 0;
}

/// Read a VST3 `String128` back as a Rust string, stopping at the terminator.
pub fn read_string128(value: &String128) -> String {
    let length = value
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(value.len());
    String::from_utf16_lossy(&value[..length])
}

// ── Host-provided IMessage / IAttributeList ─────────────────────────────

#[derive(Clone)]
enum AttributeValue {
    Int(i64),
    Float(f64),
    String(Vec<u16>),
    /// Boxed so the bytes `getBinary` points into never move while the
    /// attribute is stored, however the map around them changes.
    Binary(Box<[u8]>),
}

/// The host's `IAttributeList`, handed out as part of an `IMessage` or created
/// standalone through `IHostApplication::createInstance`.
///
/// Locks, and cannot not: it is a keyed map the plugin writes and reads through
/// a shared reference, and both halves of the plugin may hold one at once. The
/// thread it is touched from is the plugin's choice — whichever one composed or
/// read the message — so this is not on Sourdaw's audio path but may be on the
/// plugin's, which is why VST3 tells a plugin to compose messages elsewhere.
/// Delivery is separate and always lands on the control path; see
/// [`Vst3HostState::take_deferred_messages`].
#[derive(Default)]
pub struct Vst3AttributeList {
    entries: Mutex<BTreeMap<Vec<u8>, AttributeValue>>,
}

impl Class for Vst3AttributeList {
    type Interfaces = (IAttributeList,);
}

fn attribute_key(id: AttrID) -> Option<Vec<u8>> {
    if id.is_null() {
        return None;
    }
    // SAFETY: `id` was null-checked above; the IAttributeList contract has the
    // plugin pass a NUL-terminated `AttrID` string that outlives this call.
    Some(unsafe { CStr::from_ptr(id) }.to_bytes().to_vec())
}

impl Vst3AttributeList {
    fn set(&self, id: AttrID, value: AttributeValue) -> tresult {
        let Some(key) = attribute_key(id) else {
            return kInvalidArgument;
        };
        let Ok(mut entries) = self.entries.lock() else {
            return kInvalidArgument;
        };
        entries.insert(key, value);
        kResultOk
    }

    fn get(&self, id: AttrID) -> Option<AttributeValue> {
        let key = attribute_key(id)?;
        let entries = self.entries.lock().ok()?;
        entries.get(&key).cloned()
    }
}

impl IAttributeListTrait for Vst3AttributeList {
    unsafe fn setInt(&self, id: AttrID, value: i64) -> tresult {
        self.set(id, AttributeValue::Int(value))
    }

    unsafe fn getInt(&self, id: AttrID, value: *mut i64) -> tresult {
        if value.is_null() {
            return kInvalidArgument;
        }
        match self.get(id) {
            Some(AttributeValue::Int(stored)) => {
                // SAFETY: `value` was null-checked above and is the plugin's
                // writable `i64` out-parameter for this call.
                unsafe { *value = stored };
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: AttrID, value: f64) -> tresult {
        self.set(id, AttributeValue::Float(value))
    }

    unsafe fn getFloat(&self, id: AttrID, value: *mut f64) -> tresult {
        if value.is_null() {
            return kInvalidArgument;
        }
        match self.get(id) {
            Some(AttributeValue::Float(stored)) => {
                // SAFETY: `value` was null-checked above and is the plugin's
                // writable `f64` out-parameter for this call.
                unsafe { *value = stored };
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: AttrID, string: *const u16) -> tresult {
        if string.is_null() {
            return kInvalidArgument;
        }
        let mut units = Vec::new();
        let mut cursor = string;
        // SAFETY: `string` was null-checked above and the SDK contract makes it
        // a NUL-terminated UTF-16 string, so every read up to and including the
        // terminator is in bounds; `cursor` never advances past the terminator.
        while unsafe { *cursor } != 0 {
            // SAFETY: the loop condition just read this unit and found it not
            // the terminator, so it is in bounds.
            units.push(unsafe { *cursor });
            // SAFETY: the unit at `cursor` is not the terminator, so one past it
            // is still inside the string (at most the terminator).
            cursor = unsafe { cursor.add(1) };
        }
        self.set(id, AttributeValue::String(units))
    }

    unsafe fn getString(&self, id: AttrID, string: *mut u16, size_in_bytes: uint32) -> tresult {
        if string.is_null() || size_in_bytes < 2 {
            return kInvalidArgument;
        }
        let Some(AttributeValue::String(stored)) = self.get(id) else {
            return kResultFalse;
        };
        let capacity = (size_in_bytes as usize / 2).saturating_sub(1);
        let length = stored.len().min(capacity);
        // SAFETY: `string` was null-checked and the plugin owns `size_in_bytes`
        // of room; `length <= capacity` leaves room for `length` units plus the
        // terminator. `stored` is host-owned, so the ranges cannot overlap.
        unsafe { std::ptr::copy_nonoverlapping(stored.as_ptr(), string, length) };
        // SAFETY: `length <= size_in_bytes / 2 - 1`, so index `length` is inside
        // the plugin's buffer.
        let terminator = unsafe { string.add(length) };
        // SAFETY: `terminator` is the in-bounds slot computed above.
        unsafe { *terminator = 0 };
        kResultOk
    }

    unsafe fn setBinary(&self, id: AttrID, data: *const c_void, size_in_bytes: uint32) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `data` was null-checked above and the IAttributeList contract
        // has the plugin pass `size_in_bytes` readable bytes; the slice is copied
        // by `set` before this call returns.
        let bytes =
            unsafe { std::slice::from_raw_parts(data as *const u8, size_in_bytes as usize) };
        self.set(id, AttributeValue::Binary(bytes.into()))
    }

    unsafe fn getBinary(
        &self,
        id: AttrID,
        data: *mut *const c_void,
        size_in_bytes: *mut uint32,
    ) -> tresult {
        if data.is_null() || size_in_bytes.is_null() {
            return kInvalidArgument;
        }
        let Some(key) = attribute_key(id) else {
            return kInvalidArgument;
        };
        let Ok(entries) = self.entries.lock() else {
            return kInvalidArgument;
        };
        // The pointer is borrowed from the stored attribute, as the SDK's own
        // list lends it: valid until that attribute is replaced or the list is
        // released.
        let Some(AttributeValue::Binary(stored)) = entries.get(&key) else {
            return kResultFalse;
        };
        // SAFETY: `data` was null-checked above and is the plugin's writable
        // out-parameter for this call.
        unsafe { *data = stored.as_ptr() as *const c_void };
        // SAFETY: `size_in_bytes` was null-checked above and is the plugin's
        // writable out-parameter for this call.
        unsafe { *size_in_bytes = stored.len() as uint32 };
        kResultOk
    }
}

/// The host's `IMessage`, the envelope a component sends its controller.
pub struct Vst3Message {
    id: Mutex<Option<CString>>,
    /// `getAttributes` returns a *borrowed* pointer by the format's rule, so the
    /// list is owned here for the message's whole life and handed out without a
    /// reference-count change.
    attributes: ComWrapper<Vst3AttributeList>,
}

impl Default for Vst3Message {
    fn default() -> Self {
        Self {
            id: Mutex::new(None),
            attributes: ComWrapper::new(Vst3AttributeList::default()),
        }
    }
}

impl Class for Vst3Message {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for Vst3Message {
    unsafe fn getMessageID(&self) -> FIDString {
        let Ok(id) = self.id.lock() else {
            return std::ptr::null();
        };
        match id.as_ref() {
            Some(id) => id.as_ptr(),
            None => std::ptr::null(),
        }
    }

    unsafe fn setMessageID(&self, id: FIDString) {
        let Ok(mut stored) = self.id.lock() else {
            return;
        };
        *stored = if id.is_null() {
            None
        } else {
            // SAFETY: `id` is non-null on this branch; the IMessage contract has
            // the plugin pass a NUL-terminated string that outlives this call.
            Some(unsafe { CStr::from_ptr(id) }.to_owned())
        };
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        self.attributes
            .as_com_ref::<IAttributeList>()
            .map(|list| list.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }
}

// ── The host objects one hosted plugin holds ────────────────────────────

/// The host context one hosted VST3 plugin is given, and the state behind it.
///
/// Owned by the wrapper (and by the scanner, which needs a host context to
/// `initialize` an instance at all). Every COM object here outlives the plugin
/// that holds a reference to it, which is what the ownership order in
/// `Vst3Wrapper` exists to guarantee.
pub struct Vst3HostContext {
    pub state: std::sync::Arc<Vst3HostState>,
    application: ComWrapper<Vst3HostApplication>,
    handler: ComWrapper<Vst3ComponentHandler>,
    processor_reports: ProcessorReportProducer,
}

impl Vst3HostContext {
    pub(crate) fn replay_report_boundary(
        &self,
    ) -> Option<crate::parameter_events::Vst3ReportCoordinate> {
        self.state.controller_updates.controller_boundary()
    }

    pub fn new() -> Self {
        let (state, processor_reports) = Vst3HostState::with_processor_producer();
        let state = std::sync::Arc::new(state);
        Self {
            application: ComWrapper::new(Vst3HostApplication),
            handler: ComWrapper::new(Vst3ComponentHandler::new(std::sync::Arc::clone(&state))),
            state,
            processor_reports,
        }
    }

    pub fn record_processor_output(
        &mut self,
        param_id: ParamID,
        value: ParamValue,
        observed: bool,
    ) {
        self.state
            .record_processor_output(param_id, value, observed, &mut self.processor_reports);
    }

    /// The `FUnknown` a plugin is `initialize`d with.
    ///
    /// Borrowed, not owned: `initialize` and `setComponentHandler` both retain
    /// what they are given if they need it, and handing them an owned reference
    /// would leak one per call.
    pub fn as_unknown(&self) -> *mut FUnknown {
        self.application
            .as_com_ref::<FUnknown>()
            .map(|pointer| pointer.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }

    /// The handler a controller is given through `setComponentHandler`.
    pub fn component_handler(&self) -> *mut IComponentHandler {
        self.handler
            .as_com_ref::<IComponentHandler>()
            .map(|pointer| pointer.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }

    /// Accept a message raised off the delivering thread. See
    /// [`Vst3HostState::take_deferred_messages`].
    pub fn defer_message(&self, target: MessageTarget, message: ComPtr<IMessage>) -> bool {
        self.state.defer_message(target, message)
    }
}

impl Default for Vst3HostContext {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parameter_events::PARAMETER_EVENT_CAPACITY;
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    use vst3::com_scrape_types::Unknown;
    use vst3::Steinberg::kNoInterface;

    #[test]
    fn vst3_roster_revision_survives_consumed_flags_without_double_counting() {
        let state = Vst3HostState::default();
        let queue = state.parameter_event_queue();
        let original = queue.vst3_roster_revision();
        assert_eq!(original, Some(0));
        state.record_restart(RestartFlags_::kLatencyChanged);
        assert_eq!(queue.vst3_roster_revision(), original);
        assert!(state.take_latency_dirty());
        let flags = RestartFlags_::kParamValuesChanged
            | RestartFlags_::kParamTitlesChanged
            | RestartFlags_::kMidiCCAssignmentChanged
            | RestartFlags_::kReloadComponent;
        state.record_restart(flags);
        assert_eq!(queue.vst3_roster_revision(), Some(1));
        assert!(state.take_parameter_values_dirty());
        assert!(state.take_parameter_titles_dirty());
        assert!(state.take_pending_re_read());
        assert!(state.take_parameters_rescan());
        assert_ne!(queue.vst3_roster_revision(), original);
        state.request_parameters_rescan();
        assert_eq!(queue.vst3_roster_revision(), Some(2));
        assert!(state.take_parameters_rescan());
        assert_eq!(
            PluginParameterEventQueue::default().vst3_roster_revision(),
            None
        );
    }

    #[test]
    fn vst3_roster_revision_withholds_a_nonterminal_notification_until_settled() {
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        assert_eq!(queue.vst3_roster_revision(), Some(0));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.interpose_vst3_roster_notification(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        let worker_state = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            worker_state.record_restart(RestartFlags_::kParamValuesChanged)
        });
        entered_rx.recv().unwrap();
        assert_eq!(queue.vst3_roster_revision(), None);
        assert!(!state.take_parameter_values_dirty());
        state.request_parameters_rescan();
        assert!(state.take_parameters_rescan());
        assert_eq!(queue.vst3_roster_revision(), None);
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(state.take_parameter_values_dirty());
        assert_eq!(queue.vst3_roster_revision(), Some(2));
    }

    #[test]
    fn vst3_roster_revision_rejects_terminal_notification_before_flags_publish() {
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        queue.interpose_vst3_roster_terminal(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        let worker_state = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            worker_state.record_restart(RestartFlags_::kParamValuesChanged)
        });
        entered_rx.recv().unwrap();
        assert_eq!(queue.vst3_roster_revision(), None);
        assert!(!state.take_parameter_values_dirty());
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(state.take_parameter_values_dirty());
        assert_eq!(queue.vst3_roster_revision(), None);
    }

    #[test]
    fn vst3_report_association_keeps_real_boundaries_and_processor_reservation() {
        use crate::parameter_events::{PluginParameterEventKind, Vst3EventOrigin};
        let (state, mut producer) = Vst3HostState::with_processor_producer();
        state.record_gesture_begin(4);
        state.record_processor_output(8, 0.25, false, &mut producer);
        state.record_processor_output(4, 0.41, true, &mut producer);
        state.record_gesture_end(4);
        let batch = state.parameter_event_queue().drain_vst3().unwrap();
        assert!(batch.history_eligible);
        let begin = batch
            .events
            .iter()
            .find(|event| event.event.kind == PluginParameterEventKind::GestureBegin)
            .unwrap();
        let end = batch
            .events
            .iter()
            .find(|event| event.event.kind == PluginParameterEventKind::GestureEnd)
            .unwrap();
        let report = batch
            .events
            .iter()
            .find(|event| event.origin == Some(Vst3EventOrigin::Processor))
            .unwrap();
        assert_eq!(
            begin.report_boundary,
            Some(Vst3ReportCoordinate {
                issued: 0,
                dropped: 0
            })
        );
        assert_eq!(
            end.report_boundary,
            Some(Vst3ReportCoordinate {
                issued: 2,
                dropped: 0
            })
        );
        assert_eq!(report.report_ordinal, Some(2));
        assert!(begin.ordinal < report.ordinal && report.ordinal < end.ordinal);
        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        assert_eq!(state.drain_controller_updates(&mut updates), 2);
        assert_eq!((updates[0].param_id, updates[1].param_id), (4, 8));
    }

    #[test]
    fn vst3_report_association_refused_controller_store_has_no_reservation() {
        use crate::parameter_events::Vst3EventOrigin;
        let (state, mut producer) = Vst3HostState::with_processor_producer();
        for id in 0..MAX_PARAMETER_GESTURES as u32 {
            state.record_processor_output(id, 0.2, false, &mut producer);
        }
        state.record_gesture_begin(1000);
        state.record_processor_output(1000, 0.4, true, &mut producer);
        state.record_gesture_end(1000);
        let batch = state.parameter_event_queue().drain_vst3().unwrap();
        let report = batch
            .events
            .iter()
            .find(|event| event.origin == Some(Vst3EventOrigin::Processor))
            .unwrap();
        assert_eq!(report.report_ordinal, None);
        assert_eq!(state.dropped_controller_updates(), 1);
        assert!(batch.events.iter().any(|event| event.event.param_id == 1000
            && event.report_boundary.is_some_and(|cut| cut.dropped == 1)));
    }

    #[test]
    fn controller_report_cut_rejects_a_held_terminal_store() {
        use std::sync::mpsc;
        let (state, mut producer) = Vst3HostState::with_processor_producer();
        let state = Arc::new(state);
        state
            .controller_updates
            .next_sequence
            .store(CONTROLLER_SEQUENCE_LIMIT - 1, Ordering::SeqCst);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        state
            .controller_updates
            .controller_interposition
            .lock()
            .unwrap()
            .after_store_reservation = Some(Box::new(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }));
        let worker_state = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            worker_state.record_processor_output(4, 0.4, false, &mut producer)
        });
        entered_rx.recv().unwrap();
        assert!(!state
            .controller_updates
            .controller_terminal
            .load(Ordering::SeqCst));
        assert_eq!(state.controller_report_cut(), None);
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(state
            .controller_updates
            .controller_terminal
            .load(Ordering::SeqCst));
        assert_eq!(state.controller_report_cut(), None);
        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        assert_eq!(state.drain_controller_updates(&mut updates), 1);
        assert_eq!((updates[0].param_id, updates[0].value), (4, 0.4));
    }

    #[test]
    fn controller_report_cut_rejects_a_held_terminal_refusal() {
        use std::sync::mpsc;
        let (state, mut producer) = Vst3HostState::with_processor_producer();
        let state = Arc::new(state);
        for id in 0..MAX_PARAMETER_GESTURES as u32 {
            state.record_processor_output(id, 0.2, false, &mut producer);
        }
        state
            .controller_updates
            .dropped
            .store(CONTROLLER_DROP_LIMIT - 1, Ordering::SeqCst);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        state
            .controller_updates
            .controller_interposition
            .lock()
            .unwrap()
            .after_drop_reservation = Some(Box::new(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }));
        let worker_state = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            worker_state.record_processor_output(
                MAX_PARAMETER_GESTURES as u32,
                0.4,
                false,
                &mut producer,
            )
        });
        entered_rx.recv().unwrap();
        assert!(!state
            .controller_updates
            .controller_terminal
            .load(Ordering::SeqCst));
        assert_eq!(state.controller_report_cut(), None);
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(state
            .controller_updates
            .controller_terminal
            .load(Ordering::SeqCst));
        assert_eq!(state.dropped_controller_updates(), CONTROLLER_DROP_LIMIT);
    }

    #[test]
    fn controller_report_cut_poison_precedes_an_oversized_staging_refusal() {
        use std::sync::mpsc;
        let (state, _) = Vst3HostState::with_processor_producer();
        let state = Arc::new(state);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        state
            .controller_updates
            .controller_interposition
            .lock()
            .unwrap()
            .before_oversize_drop = Some(Box::new(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }));
        let worker_state = Arc::clone(&state);
        let worker =
            std::thread::spawn(move || worker_state.add_dropped_controller_updates(u32::MAX));
        entered_rx.recv().unwrap();
        assert!(state
            .controller_updates
            .controller_terminal
            .load(Ordering::SeqCst));
        assert_eq!(state.dropped_controller_updates(), 0);
        assert_eq!(state.controller_report_cut(), None);
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert_eq!(state.dropped_controller_updates(), u32::MAX);
    }

    #[test]
    fn controller_report_cut_distinguishes_real_producer_and_preserves_delivery() {
        use crate::parameter_events::Vst3EventOrigin;
        let (state, mut producer) = Vst3HostState::with_processor_producer();
        assert_eq!(state.controller_report_cut(), Some((0, 0)));
        state.record_processor_output(8, 0.25, false, &mut producer);
        state.record_processor_output(4, 0.41, true, &mut producer);
        assert_eq!(state.controller_report_cut(), Some((2, 0)));
        let source = state.parameter_event_queue().drain_vst3().unwrap();
        assert_eq!(source.events.len(), 1);
        assert_eq!(source.events[0].origin, Some(Vst3EventOrigin::Processor));
        assert_eq!(source.events[0].event.param_id, 4);
        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        assert_eq!(state.drain_controller_updates(&mut updates), 2);
        assert_eq!((updates[0].param_id, updates[0].value), (4, 0.41));
        assert_eq!((updates[1].param_id, updates[1].value), (8, 0.25));
        let (_, mut foreign) = Vst3HostState::with_processor_producer();
        state.record_processor_output(9, 0.7, false, &mut foreign);
        assert_eq!(state.controller_report_cut(), None);
        assert_eq!(state.drain_controller_updates(&mut updates), 1);
        assert_eq!((updates[0].param_id, updates[0].value), (9, 0.7));
    }

    #[test]
    fn full_vst3_event_queue_wakes_consumer_when_handler_close_is_refused() {
        use crate::parameter_events::count_parameter_event_wakes;

        let state = Arc::new(Vst3HostState::default());
        let handler = Vst3ComponentHandler::new(Arc::clone(&state));
        for id in 0..PARAMETER_EVENT_CAPACITY as u32 {
            // SAFETY: handler is live and the parameter identifier is a plain value.
            assert_eq!(unsafe { handler.beginEdit(id) }, kResultOk);
        }
        let wakes = count_parameter_event_wakes(|| {
            // SAFETY: handler is live and the parameter identifier is a plain value.
            assert_eq!(unsafe { handler.endEdit(0) }, kResultOk);
        });
        assert_eq!(state.parameter_event_queue().take_dropped(), 1);
        assert_eq!(wakes, 1, "a lost close must wake the drain");
    }

    #[test]
    fn vst3_cut_distinguishes_controller_ride_from_processor_report() {
        use crate::parameter_events::Vst3EventOrigin;
        let (state, mut processor) = Vst3HostState::with_processor_producer();
        let state = Arc::new(state);
        let handler = Vst3ComponentHandler::new(Arc::clone(&state));
        // SAFETY: the live handler receives plain parameter ids and finite values.
        unsafe {
            assert_eq!(handler.beginEdit(4), kResultOk);
            assert_eq!(handler.performEdit(4, 0.45), kResultOk);
            state.record_processor_output(4, 0.41, true, &mut processor);
            assert_eq!(handler.performEdit(4, 0.75), kResultOk);
            assert_eq!(handler.endEdit(4), kResultOk);
        }
        let batch = state.parameter_event_queue().drain_vst3().unwrap();
        assert!(batch.history_eligible);
        let controllers: Vec<_> = batch
            .events
            .iter()
            .filter(|e| e.origin == Some(Vst3EventOrigin::Controller))
            .map(|e| e.event)
            .collect();
        let reports: Vec<_> = batch
            .events
            .iter()
            .filter(|e| e.origin == Some(Vst3EventOrigin::Processor))
            .map(|e| e.event)
            .collect();
        assert_eq!(
            controllers,
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.45),
                PluginParameterEvent::value(4, 0.75),
                PluginParameterEvent::gesture_end(4)
            ]
        );
        assert_eq!(reports, vec![PluginParameterEvent::value(4, 0.41)]);
    }

    #[test]
    fn vst3_cut_owner_floor_excludes_a_delayed_old_handler_edit() {
        use crate::parameter_events::Vst3TestInterposition;
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(|| {}),
            wake: Box::new(|| {}),
        });
        let old = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(old);
            // SAFETY: the live handler receives a finite value and plain parameter id.
            unsafe { handler.performEdit(4, 0.2) }
        });
        entered_rx.recv().unwrap();
        assert!(waiting(&state.gestures).is_empty());
        let floor = queue.vst3_owner_floor().unwrap();
        state.record_parameter_edit(4, 0.9);
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        let batch = queue.drain_vst3().unwrap();
        assert!(batch.history_eligible);
        assert_eq!(
            batch
                .events
                .iter()
                .map(|e| e.ordinal.unwrap())
                .collect::<Vec<_>>(),
            vec![2, 1]
        );
        let current: Vec<_> = batch
            .events
            .into_iter()
            .filter(|e| e.ordinal.unwrap() > floor)
            .map(|e| e.event.value)
            .collect();
        assert_eq!(current, vec![0.9]);
    }

    #[test]
    fn vst3_cut_rejects_a_pending_handler_refusal_then_closes_and_recovers() {
        use crate::parameter_events::{pair_gestures, Vst3TestInterposition};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        state.record_gesture_begin(4);
        let first = queue.drain_vst3().unwrap();
        let mut open = HashSet::new();
        pair_gestures(
            &mut open,
            first.events.into_iter().map(|e| e.event).collect(),
            first.dropped,
        );
        state.record_gesture_end(4);
        state.record_gesture_begin(9);
        for _ in 0..(PARAMETER_EVENT_CAPACITY - 2) {
            state.record_parameter_edit(10, 0.3);
        }
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let woke = Arc::new(AtomicBool::new(false));
        let wake = Arc::clone(&woke);
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(|| {}),
            before_refusal: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            after_refusal: Box::new(|| {}),
            wake: Box::new(move || wake.store(true, Ordering::SeqCst)),
        });
        let old = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(old);
            // SAFETY: the handler is live and the parameter id is plain data.
            unsafe { handler.endEdit(9) }
        });
        entered_rx.recv().unwrap();
        let interrupted = queue.drain_vst3().unwrap();
        assert!(!interrupted.history_eligible);
        assert_eq!(
            interrupted.events[0].event,
            PluginParameterEvent::gesture_end(4)
        );
        pair_gestures(
            &mut open,
            interrupted.events.into_iter().map(|e| e.event).collect(),
            interrupted.dropped,
        );
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        assert!(woke.load(Ordering::SeqCst));
        let loss = queue.drain_vst3().unwrap();
        assert_eq!(loss.dropped, 1);
        assert!(!loss.history_eligible);
        let closed = pair_gestures(&mut open, Vec::new(), loss.dropped);
        assert_eq!(closed.events, vec![PluginParameterEvent::gesture_end(9)]);
        state.record_gesture_begin(11);
        assert!(queue.drain_vst3().unwrap().history_eligible);
    }

    #[test]
    fn vst3_cut_reports_a_refusal_to_legacy_only_once_across_cuts() {
        use crate::parameter_events::{pair_gestures, Vst3TestInterposition};
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            state.record_parameter_edit(10, 0.3);
        }
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(|| {}),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            wake: Box::new(|| {}),
        });
        let producer = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(producer);
            // SAFETY: the live handler receives a plain parameter id.
            unsafe { handler.endEdit(9) }
        });
        entered_rx.recv().unwrap();
        let first = queue.drain_vst3().unwrap();
        assert_eq!(first.dropped, 1);
        assert!(!first.history_eligible);
        let mut open = HashSet::new();
        pair_gestures(
            &mut open,
            first.events.into_iter().map(|e| e.event).collect(),
            first.dropped,
        );
        state.record_gesture_begin(11);
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        let next = queue.drain_vst3().unwrap();
        assert!(!next.history_eligible);
        assert_eq!(
            next.dropped, 0,
            "the same refusal must not close a fresh gesture"
        );
        pair_gestures(
            &mut open,
            next.events.into_iter().map(|e| e.event).collect(),
            next.dropped,
        );
        assert!(open.contains(&11));
    }

    #[test]
    fn vst3_cut_refusal_witness_distinguishes_old_and_current_owners() {
        use crate::parameter_events::{pair_vst3_gestures, Vst3TestInterposition};
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            state.record_parameter_edit(10, 0.3);
        }
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(|| {}),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            wake: Box::new(|| {}),
        });
        let old = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(old);
            // SAFETY: the handler is live and the parameter id is plain data.
            unsafe { handler.endEdit(4) }
        });
        entered_rx.recv().unwrap();
        let floor = queue.vst3_owner_floor().unwrap();
        let raw = queue.drain_vst3().unwrap();
        assert_eq!(raw.dropped, 1);
        assert!(raw.refused_ordinal.is_none());
        state.record_gesture_begin(11);
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        let next = queue.drain_vst3().unwrap();
        assert!(next.refused_ordinal.unwrap() <= floor);
        let mut open = HashSet::new();
        let current = next
            .events
            .into_iter()
            .filter(|event| event.ordinal.unwrap() > floor)
            .collect();
        let paired = pair_vst3_gestures(&mut open, current, 0);
        assert_eq!(paired.events.len(), 1);
        assert!(open.contains(&11));
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            state.record_parameter_edit(10, 0.4);
        }
        state.record_gesture_end(11);
        let loss = queue.drain_vst3().unwrap();
        assert!(loss.refused_ordinal.unwrap() > floor);
        let paired = pair_vst3_gestures(&mut open, loss.events, 1);
        assert!(paired.events.last().unwrap().synthetic);
        assert!(!open.contains(&11));
        let clean = queue.drain_vst3().unwrap();
        assert!(clean.refused_ordinal.is_none());
        assert!(clean.history_eligible);
    }

    #[test]
    fn vst3_cut_mixed_refusals_keep_the_newer_owner_witness() {
        use crate::parameter_events::Vst3TestInterposition;
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            state.record_parameter_edit(10, 0.3);
        }
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(|| {}),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            wake: Box::new(|| {}),
        });
        let old = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(old);
            // SAFETY: the handler is live and receives a plain parameter id.
            unsafe { handler.endEdit(4) }
        });
        entered_rx.recv().unwrap();
        let floor = queue.vst3_owner_floor().unwrap();
        assert_eq!(queue.drain_vst3().unwrap().dropped, 1);
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            state.record_parameter_edit(10, 0.4);
        }
        state.record_gesture_end(11);
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        let batch = queue.drain_vst3().unwrap();
        assert_eq!(batch.dropped, 1);
        assert!(batch.refused_ordinal.unwrap() > floor);
        assert!(!batch.history_eligible);
        assert!(queue.drain_vst3().unwrap().refused_ordinal.is_none());
    }

    #[test]
    fn vst3_cut_terminal_current_event_stays_distinct_from_delayed_old_event() {
        use crate::parameter_events::{Vst3EventOrigin, Vst3TestInterposition};
        use std::sync::mpsc;
        let state = Arc::new(Vst3HostState::default());
        let queue = state.parameter_event_queue();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(|| {}),
            wake: Box::new(|| {}),
        });
        let old = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            let handler = Vst3ComponentHandler::new(old);
            // SAFETY: the live handler receives a finite value and plain parameter id.
            unsafe { handler.performEdit(4, 0.2) }
        });
        entered_rx.recv().unwrap();
        let floor = queue.vst3_owner_floor().unwrap();
        state.record_parameter_edit(4, 0.9);
        queue.exhaust_vst3_clock_for_fixture();
        state.record_parameter_edit(4, 0.99);
        resume_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), kResultOk);
        let batch = queue.drain_vst3().unwrap();
        assert!(!batch.history_eligible);
        assert_eq!(batch.events.len(), 3);
        assert!(batch.events[0].ordinal.unwrap() > floor);
        assert_eq!(batch.events[1].origin, Some(Vst3EventOrigin::Controller));
        assert_eq!(batch.events[1].ordinal, None);
        assert!(batch.events[2].ordinal.unwrap() <= floor);
        assert_eq!(batch.events[1].event.value, 0.99);
        assert_eq!(batch.events[2].event.value, 0.2);
    }

    fn waiting(queue: &ParameterGestureQueue) -> Vec<(ParamID, ParamValue)> {
        let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let count = queue.peek(&mut out);
        out[..count]
            .iter()
            .map(|update| (update.param_id, update.value))
            .collect()
    }

    #[test]
    fn a_peek_leaves_every_value_waiting_and_a_settle_clears_what_was_delivered() {
        let queue = ParameterGestureQueue::new();
        queue.record(7, 0.25);
        queue.record(3, 0.5);

        assert_eq!(waiting(&queue), [(3, 0.5), (7, 0.25)]);
        assert_eq!(
            waiting(&queue),
            [(3, 0.5), (7, 0.25)],
            "a peek takes nothing"
        );

        queue.settle(7, 0.25);
        assert_eq!(waiting(&queue), [(3, 0.5)]);
    }

    #[test]
    fn a_settle_keeps_a_value_recorded_after_the_peek() {
        let queue = ParameterGestureQueue::new();
        queue.record(7, 0.25);
        let _ = waiting(&queue);

        queue.record(7, 0.8);
        queue.settle(7, 0.25);

        assert_eq!(waiting(&queue), [(7, 0.8)], "the newer edit is not lost");
    }

    #[test]
    fn a_discard_drops_every_waiting_value_and_keeps_a_later_record() {
        let queue = ParameterGestureQueue::new();
        queue.record(7, 0.25);
        queue.record(3, 0.5);
        let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];

        queue.discard_waiting();

        assert_eq!(queue.drain(&mut out), 0, "a discarded value was delivered");

        queue.record(7, 0.8);
        assert_eq!(queue.drain(&mut out), 1);
        assert_eq!((out[0].param_id, out[0].value), (7, 0.8));
    }

    const EDITED: ParamID = 7;
    const RECLAIMING: ParamID = 3;

    fn drain_then_reclaim_for_another_parameter(queue: &ParameterGestureQueue) {
        let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        assert_eq!(queue.drain(&mut out), 1);
        queue.record(RECLAIMING, 0.5);
    }

    fn discard_then_reclaim_for_another_parameter(queue: &ParameterGestureQueue) {
        queue.discard_waiting();
        queue.record(RECLAIMING, 0.5);
    }

    #[test]
    fn an_overwrite_leaves_a_slot_a_drain_handed_to_another_parameter() {
        let queue = ParameterGestureQueue::new();
        queue.record(EDITED, 0.25);

        overwrite_seam::arm(drain_then_reclaim_for_another_parameter);
        queue.record(EDITED, 0.75);

        assert_eq!(
            waiting(&queue),
            [(RECLAIMING, 0.5), (EDITED, 0.75)],
            "the reclaimed parameter keeps its value and the edit lands in its own slot"
        );
    }

    #[test]
    fn an_overwrite_leaves_a_slot_a_discard_handed_to_another_parameter() {
        let queue = ParameterGestureQueue::new();
        queue.record(EDITED, 0.25);

        overwrite_seam::arm(discard_then_reclaim_for_another_parameter);
        queue.record(EDITED, 0.75);

        assert_eq!(
            waiting(&queue),
            [(RECLAIMING, 0.5), (EDITED, 0.75)],
            "the reclaimed parameter keeps its value and the edit lands in its own slot"
        );
    }

    /// Holds slot 0 — the first slot `record(EDITED, _)` takes — the way a
    /// concurrent overwrite or a drain mid-claim does, so the next record for
    /// the same parameter cannot match it and opens a second slot.
    fn record_past_a_held_slot(queue: &ParameterGestureQueue, value: ParamValue) {
        queue.slots[0].state.store(SLOT_WRITING, Ordering::Release);
        queue.record(EDITED, value);
        queue.slots[0].state.store(SLOT_READY, Ordering::Release);
    }

    fn drained_pairs(queue: &ParameterGestureQueue) -> Vec<(ParamID, ParamValue)> {
        let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let count = queue.drain(&mut out);
        out[..count]
            .iter()
            .map(|update| (update.param_id, update.value))
            .collect()
    }

    #[test]
    fn a_drain_delivers_one_update_per_parameter_when_a_record_raced_past_a_held_slot() {
        let queue = ParameterGestureQueue::new();
        queue.record(EDITED, 0.25);
        record_past_a_held_slot(&queue, 0.75);

        assert_eq!(drained_pairs(&queue), [(EDITED, 0.75)]);
    }

    #[test]
    fn a_drain_delivers_the_newest_value_when_it_landed_in_the_earlier_slot() {
        let queue = ParameterGestureQueue::new();
        queue.record(EDITED, 0.25);
        record_past_a_held_slot(&queue, 0.5);
        // Overwrites the first ready slot for the parameter: slot 0, ahead of
        // the slot that holds the older 0.5.
        queue.record(EDITED, 0.75);

        assert_eq!(drained_pairs(&queue), [(EDITED, 0.75)]);
    }

    #[test]
    fn a_settle_of_a_peeked_duplicate_leaves_nothing_waiting() {
        let queue = ParameterGestureQueue::new();
        queue.record(EDITED, 0.25);
        record_past_a_held_slot(&queue, 0.75);
        queue.record(RECLAIMING, 0.5);

        let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let peeked = queue.peek(&mut out);
        let delivered: Vec<_> = out[..peeked]
            .iter()
            .map(|update| (update.param_id, update.value))
            .collect();
        assert_eq!(delivered, [(RECLAIMING, 0.5), (EDITED, 0.75)]);

        for update in &out[..peeked] {
            queue.settle(update.param_id, update.value);
        }

        assert_eq!(waiting(&queue), [], "a superseded value is never delivered");
    }

    #[test]
    fn a_non_finite_processor_value_reaches_neither_the_controller_nor_the_observers() {
        let (state, mut processor_reports) = Vst3HostState::with_processor_producer();

        for poison in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            state.record_processor_output(4, poison, true, &mut processor_reports);
        }

        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        assert_eq!(state.drain_controller_updates(&mut updates), 0);
        assert!(observed_events(&state).is_empty());
    }

    /// The editor's thread and the audio thread report at the same time, each
    /// into its own lane: every event arrives, none overwritten.
    #[test]
    fn the_edit_handler_and_the_processor_report_concurrently_without_losing_an_event() {
        const EACH: u32 = 400;
        let (state, mut processor_reports) = Vst3HostState::with_processor_producer();
        let state = std::sync::Arc::new(state);
        let editor = std::sync::Arc::clone(&state);
        let state_for_proc = std::sync::Arc::clone(&state);

        std::thread::scope(|scope| {
            scope.spawn(move || {
                for index in 0..EACH {
                    editor.record_parameter_edit(1, f64::from(index));
                }
            });
            scope.spawn(move || {
                for index in 0..EACH {
                    state_for_proc.record_processor_output(
                        2,
                        f64::from(index) / f64::from(EACH),
                        true,
                        &mut processor_reports,
                    );
                }
            });
        });

        assert_eq!(
            state.parameter_event_queue().take_dropped(),
            0,
            "both lanes hold a full run"
        );
        let events = observed_events(&state);
        let lane = |param_id: u32| -> Vec<f64> {
            events
                .iter()
                .filter(|event| event.param_id == param_id)
                .map(|event| event.value)
                .collect()
        };
        let expected: Vec<f64> = (0..EACH).map(f64::from).collect();
        assert_eq!(lane(1), expected, "every edit, in order");
        let reported: Vec<f64> = expected
            .iter()
            .map(|index| index / f64::from(EACH))
            .collect();
        assert_eq!(lane(2), reported, "every processor report, in order");
    }

    #[test]
    fn concurrent_handler_edits_from_multiple_threads_never_lose_or_corrupt_events() {
        use std::sync::{Arc, Barrier};

        const THREADS: usize = 2;
        const EDITS_PER_THREAD: usize = 400;
        const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

        let state = Arc::new(Vst3HostState::default());
        let barrier = Arc::new(Barrier::new(THREADS));
        let mut handles = vec![];

        for t in 0..THREADS {
            let h = Vst3ComponentHandler::new(Arc::clone(&state));
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                for i in 0..EDITS_PER_THREAD {
                    let param_id = (t as u32) * 1000 + (i as u32);
                    let val = f64::from(i as u32);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and
                    // `performEdit` takes plain values.
                    let res = unsafe { h.performEdit(param_id, val) };
                    assert_eq!(res, kResultOk);
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        let mut events = Vec::new();
        state.parameter_event_queue().drain(&mut events);
        let dropped = state.parameter_event_queue().take_dropped();

        assert_eq!(events.len() + dropped as usize, TOTAL_EDITS);
        assert_eq!(events.len(), PARAMETER_EVENT_CAPACITY);

        let mut pairs = HashSet::new();
        for ev in &events {
            assert!(pairs.insert((ev.param_id, ev.value.to_bits())));
        }
        assert_eq!(pairs.len(), events.len());

        for t in 0..THREADS {
            let seq: Vec<u32> = events
                .iter()
                .filter(|ev| ev.param_id / 1000 == t as u32)
                .map(|ev| {
                    let idx = ev.param_id % 1000;
                    assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                    idx
                })
                .collect();
            assert!(seq.windows(2).all(|w| w[0] < w[1]));
        }
    }

    #[test]
    fn concurrent_handler_gestures_preserve_per_thread_order_and_brackets() {
        use std::sync::{Arc, Barrier};

        const THREADS: usize = 2;
        const GESTURES_PER_THREAD: usize = 40;
        const EVENTS_PER_GESTURE: usize = 5;
        const TOTAL_EVENTS: usize = THREADS * GESTURES_PER_THREAD * EVENTS_PER_GESTURE;

        let state = Arc::new(Vst3HostState::default());
        let barrier = Arc::new(Barrier::new(THREADS));
        let mut handles = vec![];

        for t in 0..THREADS {
            let h = Vst3ComponentHandler::new(Arc::clone(&state));
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                for g in 0..GESTURES_PER_THREAD {
                    let id = (t as u32) * 100 + (g as u32);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `beginEdit` takes a plain value.
                    let begin_res = unsafe { h.beginEdit(id) };
                    assert_eq!(begin_res, kResultOk);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                    let p1 = unsafe { h.performEdit(id, 0.1) };
                    assert_eq!(p1, kResultOk);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                    let p2 = unsafe { h.performEdit(id, 0.5) };
                    assert_eq!(p2, kResultOk);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                    let p3 = unsafe { h.performEdit(id, 0.9) };
                    assert_eq!(p3, kResultOk);
                    // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `endEdit` takes a plain value.
                    let end_res = unsafe { h.endEdit(id) };
                    assert_eq!(end_res, kResultOk);
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        let mut events = Vec::new();
        state.parameter_event_queue().drain(&mut events);
        assert_eq!(state.parameter_event_queue().take_dropped(), 0);
        assert_eq!(events.len(), TOTAL_EVENTS);

        for t in 0..THREADS {
            let actual: Vec<PluginParameterEvent> = events
                .iter()
                .copied()
                .filter(|ev| ev.param_id / 100 == t as u32)
                .collect();
            let mut expected = Vec::with_capacity(GESTURES_PER_THREAD * EVENTS_PER_GESTURE);
            for g in 0..GESTURES_PER_THREAD {
                let id = (t as u32) * 100 + (g as u32);
                expected.push(PluginParameterEvent::gesture_begin(id));
                expected.push(PluginParameterEvent::value(id, 0.1));
                expected.push(PluginParameterEvent::value(id, 0.5));
                expected.push(PluginParameterEvent::value(id, 0.9));
                expected.push(PluginParameterEvent::gesture_end(id));
            }
            assert_eq!(actual, expected);
        }
    }

    thread_local! {
        static ATTRIBUTE_LIST_DROPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    /// Counted per thread: each test runs on its own, and a COM release frees
    /// its object synchronously on the releasing thread.
    impl Drop for Vst3AttributeList {
        fn drop(&mut self) {
            ATTRIBUTE_LIST_DROPS.with(|drops| drops.set(drops.get() + 1));
        }
    }

    fn attribute_list_drops() -> usize {
        ATTRIBUTE_LIST_DROPS.with(|drops| drops.get())
    }

    fn drained(state: &Vst3HostState) -> Vec<HostParameterUpdate> {
        let mut buffer = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let count = state.drain_parameter_edits(&mut buffer);
        buffer[..count].to_vec()
    }

    fn observed_events(state: &Vst3HostState) -> Vec<PluginParameterEvent> {
        let mut events = Vec::new();
        state.parameter_event_queue().drain(&mut events);
        events
    }

    /// AC-003 for VST3: `beginEdit`/`endEdit` used to return `kResultOk` without
    /// opening or closing anything, so a host observer could not tell one
    /// continuous ride from a run of unrelated nudges.
    #[test]
    fn an_editor_ride_reaches_the_host_bracketed_by_its_own_gesture() {
        let state = Vst3HostState::default();

        state.record_gesture_begin(4);
        state.record_parameter_edit(4, 0.1);
        state.record_parameter_edit(4, 0.8);
        state.record_gesture_end(4);

        assert_eq!(
            observed_events(&state),
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.1),
                PluginParameterEvent::value(4, 0.8),
                PluginParameterEvent::gesture_end(4),
            ]
        );
    }

    /// The processor's queue coalesces by parameter, which is right for the DSP
    /// and wrong for an observer: a ride reported as its last value alone is a
    /// ride no recorder can reconstruct. The two queues must not be the same one.
    #[test]
    fn the_observers_stream_keeps_every_value_the_processors_queue_coalesces() {
        let state = Vst3HostState::default();

        state.record_parameter_edit(2, 0.1);
        state.record_parameter_edit(2, 0.2);
        state.record_parameter_edit(2, 0.3);

        assert_eq!(
            drained(&state),
            vec![HostParameterUpdate {
                param_id: 2,
                value: 0.3,
                sample_offset: 0,
            }],
            "the processor is owed the value the user landed on"
        );
        assert_eq!(
            observed_events(&state),
            vec![
                PluginParameterEvent::value(2, 0.1),
                PluginParameterEvent::value(2, 0.2),
                PluginParameterEvent::value(2, 0.3),
            ]
        );
    }

    /// A host write is not a plugin edit. Echoing one back would mark the project
    /// dirty and re-publish a value the host itself set — an automation ride
    /// would report every point it wrote as a user's own edit.
    #[test]
    fn a_host_write_reaches_the_processor_without_being_reported_as_a_plugin_edit() {
        let state = Vst3HostState::default();

        state.queue_host_parameter_write(6, 0.42);

        assert_eq!(
            drained(&state),
            vec![HostParameterUpdate {
                param_id: 6,
                value: 0.42,
                sample_offset: 0,
            }]
        );
        assert!(observed_events(&state).is_empty());
    }

    /// The processor never hears from the controller. A gesture that does not
    /// reach the block's `inputParameterChanges` is a knob the user moved and
    /// the DSP never saw.
    #[test]
    fn an_editor_gesture_reaches_the_next_block_as_a_parameter_update() {
        let state = Vst3HostState::default();

        state.record_parameter_edit(7, 0.25);

        assert_eq!(
            drained(&state),
            vec![HostParameterUpdate {
                param_id: 7,
                value: 0.25,
                sample_offset: 0,
            }]
        );
        assert!(
            drained(&state).is_empty(),
            "a drained gesture is not delivered twice"
        );
    }

    /// A plugin reads `IParameterChanges` by index and expects one queue per
    /// parameter. Emitting ids in whatever order the slots freed up makes the
    /// automation a plugin sees depend on allocation order.
    #[test]
    fn drained_gestures_are_ordered_by_parameter_id() {
        let state = Vst3HostState::default();

        state.record_parameter_edit(9, 0.9);
        state.record_parameter_edit(1, 0.1);
        state.record_parameter_edit(5, 0.5);

        assert_eq!(
            drained(&state)
                .iter()
                .map(|update| update.param_id)
                .collect::<Vec<_>>(),
            vec![1, 5, 9]
        );
    }

    /// A drag produces far more gestures than there are blocks. The processor
    /// is owed the value the knob landed on, and one slot per parameter is what
    /// keeps a drag from evicting every other parameter in the queue.
    #[test]
    fn repeated_edits_of_one_parameter_collapse_to_the_latest_value() {
        let state = Vst3HostState::default();

        for step in 0..500 {
            state.record_parameter_edit(3, f64::from(step) / 1000.0);
        }
        state.record_parameter_edit(4, 1.0);

        assert_eq!(
            drained(&state),
            vec![
                HostParameterUpdate {
                    param_id: 3,
                    value: 0.499,
                    sample_offset: 0,
                },
                HostParameterUpdate {
                    param_id: 4,
                    value: 1.0,
                    sample_offset: 0,
                },
            ]
        );
    }

    #[test]
    fn a_latency_restart_flags_the_instance_and_wakes_the_observer() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let state = Vst3HostState::default();
        let wakes = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&wakes);
        assert!(state.set_latency_notifier(Box::new(move || {
            counter.fetch_add(1, Ordering::Relaxed);
        })));

        state.record_restart(RestartFlags_::kLatencyChanged);

        assert_eq!(wakes.load(Ordering::Relaxed), 1);
        assert!(state.take_latency_dirty());
        assert!(!state.take_latency_dirty(), "take clears the flag");
    }

    /// Flags this host acts on and one it does not. The unhandled one is
    /// recorded rather than dropped, so "we do not handle that" is a fact with
    /// evidence instead of a silent difference in behaviour.
    #[test]
    fn restart_flags_are_split_into_handled_and_recorded_unhandled() {
        let state = Vst3HostState::default();
        let unhandled = RestartFlags_::kRoutingInfoChanged;

        state.record_restart(
            RestartFlags_::kParamValuesChanged
                | RestartFlags_::kParamTitlesChanged
                | RestartFlags_::kIoChanged
                | unhandled,
        );

        assert!(state.take_parameter_values_dirty());
        assert!(state.take_parameter_titles_dirty());
        assert!(!state.take_latency_dirty());
        assert_eq!(state.take_component_restart(), RestartFlags_::kIoChanged);
        assert_eq!(state.unhandled_restart_flags(), unhandled);
    }

    /// `kIoChanged` and `kReloadComponent` need a reactivation cycle the
    /// handler may not run itself, so they are recorded together and the
    /// control path is woken for them once per call.
    #[test]
    fn a_bus_or_reload_restart_is_recorded_and_wakes_the_control_path_once() {
        let (context, requests) = context_with_request_log();

        context
            .state
            .record_restart(RestartFlags_::kIoChanged | RestartFlags_::kReloadComponent);

        assert_eq!(
            *requests.lock().expect("request log"),
            [PluginHostRequest::ComponentRestart]
        );
        assert_eq!(
            context.state.take_component_restart(),
            RestartFlags_::kIoChanged | RestartFlags_::kReloadComponent
        );
        assert_eq!(context.state.take_component_restart(), 0, "take clears");
        assert_eq!(context.state.unhandled_restart_flags(), 0);
    }

    /// The wrapper re-reads what these name from the controller, on the thread a
    /// component restart is carried to, with no reactivation cycle: the
    /// detector input, which a pending restart silences, stays live.
    #[test]
    fn a_title_or_controller_map_change_wakes_a_component_restart_with_no_reactivation() {
        for flag in [
            RestartFlags_::kParamTitlesChanged,
            RestartFlags_::kMidiCCAssignmentChanged,
        ] {
            let (context, requests) = context_with_request_log();

            context.state.record_restart(flag);

            let wakes = requests
                .lock()
                .expect("request log")
                .iter()
                .filter(|request| **request == PluginHostRequest::ComponentRestart)
                .count();
            assert_eq!(wakes, 1, "component restart wakes for flag {flag:#x}");
            assert!(!context.state.component_restart_pending());
            assert_eq!(context.state.take_component_restart(), 0);
            assert_eq!(context.state.unhandled_restart_flags(), 0);
        }
    }

    /// A re-read asked for before the wake is installed is carried by the
    /// install.
    #[test]
    fn installing_the_wake_carries_a_re_read_already_waiting() {
        for (flags, expected) in [
            (
                RestartFlags_::kParamTitlesChanged,
                &[PluginHostRequest::ComponentRestart][..],
            ),
            (RestartFlags_::kLatencyChanged, &[][..]),
        ] {
            let context = Vst3HostContext::new();
            context.state.record_restart(flags);
            let requests = Arc::new(Mutex::new(Vec::new()));
            let recorded = Arc::clone(&requests);

            assert!(context.state.set_request_notifier(Box::new(move |request| {
                recorded.lock().expect("request log").push(request);
            })));

            assert_eq!(
                requests.lock().expect("request log").as_slice(),
                expected,
                "flag {flags:#x}"
            );
        }
    }

    /// A bus or reload restart raised before the wake is installed is carried
    /// by the install.
    #[test]
    fn installing_the_wake_carries_a_component_restart_already_waiting() {
        let one = &[PluginHostRequest::ComponentRestart][..];
        for (flags, expected) in [
            (RestartFlags_::kIoChanged, one),
            (RestartFlags_::kReloadComponent, one),
            (
                RestartFlags_::kIoChanged | RestartFlags_::kParamTitlesChanged,
                one,
            ),
            (RestartFlags_::kLatencyChanged, &[][..]),
            (0, &[][..]),
        ] {
            let context = Vst3HostContext::new();
            context.state.record_restart(flags);
            let requests = Arc::new(Mutex::new(Vec::new()));
            let recorded = Arc::clone(&requests);

            assert!(context.state.set_request_notifier(Box::new(move |request| {
                recorded.lock().expect("request log").push(request);
            })));

            assert_eq!(
                requests.lock().expect("request log").as_slice(),
                expected,
                "flag {flags:#x}"
            );
        }
    }

    /// A program change inside the plugin changes values the host's copy of
    /// the list still holds, so the host is woken to re-read it.
    #[test]
    fn a_parameter_values_restart_asks_for_a_rescan() {
        let (context, requests) = context_with_request_log();

        context
            .state
            .record_restart(RestartFlags_::kParamValuesChanged);

        assert_eq!(
            *requests.lock().expect("request log"),
            [PluginHostRequest::ParametersRescan]
        );
        assert!(context.state.take_parameters_rescan());
        assert!(!context.state.take_parameters_rescan(), "take clears");
    }

    /// A latency restart is the latency watcher's alone: it neither asks for a
    /// reactivation cycle here nor wakes the request watcher.
    #[test]
    fn a_latency_restart_asks_for_no_component_restart() {
        let (context, requests) = context_with_request_log();

        context.state.record_restart(RestartFlags_::kLatencyChanged);

        assert!(requests.lock().expect("request log").is_empty());
        assert_eq!(context.state.take_component_restart(), 0);
    }

    #[test]
    fn a_non_finite_edit_is_refused_rather_than_queued() {
        let handler_state = std::sync::Arc::new(Vst3HostState::default());
        let handler = Vst3ComponentHandler::new(std::sync::Arc::clone(&handler_state));

        // SAFETY: `handler` is a live local; `performEdit` takes plain values.
        let refusal = unsafe { handler.performEdit(1, f64::NAN) };

        assert_eq!(refusal, kInvalidArgument);
        assert!(drained(&handler_state).is_empty());
    }

    /// AC-003 for VST3, through the entry point the plugin actually calls.
    ///
    /// The ride test above drives `record_gesture_*` directly, which the plugin
    /// never touches — so reverting `beginEdit`/`endEdit` to the bare
    /// `kResultOk` they used to be leaves it passing. This one goes through the
    /// COM handler, and that mutation empties it.
    #[test]
    fn the_handlers_edit_brackets_reach_the_host_as_gesture_boundaries() {
        let handler_state = std::sync::Arc::new(Vst3HostState::default());
        let handler = Vst3ComponentHandler::new(std::sync::Arc::clone(&handler_state));

        // SAFETY: `handler` is a live local; `beginEdit` takes a plain value.
        let begun = unsafe { handler.beginEdit(4) };
        assert_eq!(begun, kResultOk);
        // SAFETY: `handler` is a live local; `performEdit` takes plain values.
        let performed = unsafe { handler.performEdit(4, 0.6) };
        assert_eq!(performed, kResultOk);
        // SAFETY: `handler` is a live local; `endEdit` takes a plain value.
        let ended = unsafe { handler.endEdit(4) };
        assert_eq!(ended, kResultOk);

        assert_eq!(
            observed_events(&handler_state),
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.6),
                PluginParameterEvent::gesture_end(4),
            ]
        );
    }

    /// A context whose state records every request its wake was told about,
    /// the way the native watcher does.
    fn context_with_request_log() -> (Vst3HostContext, Arc<Mutex<Vec<PluginHostRequest>>>) {
        let context = Vst3HostContext::new();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&requests);
        assert!(context.state.set_request_notifier(Box::new(move |request| {
            recorded.lock().expect("request log").push(request);
        })));
        (context, requests)
    }

    /// The route a real controller takes to `setDirty`: the handler the host
    /// handed it through `setComponentHandler`, queried for
    /// `IComponentHandler2` like any plugin does.
    fn handler2(context: &Vst3HostContext) -> ComPtr<IComponentHandler2> {
        // SAFETY: the context owns the handler, so `component_handler()` is a live
        // COM object for the whole call.
        let queried = unsafe {
            IComponentHandler::query_interface(
                context.component_handler(),
                &IComponentHandler2::IID,
            )
        };
        let raw = queried.expect("the handler answers queryInterface for IComponentHandler2");
        // SAFETY: `query_interface` returned `raw` carrying one reference for the
        // caller, which the new `ComPtr` takes over.
        unsafe { ComPtr::from_raw(raw as *mut IComponentHandler2) }
            .expect("the queried pointer is an IComponentHandler2")
    }

    /// #2913: the handler the controller holds exposed no
    /// `IComponentHandler2`, so a plugin's `setDirty` — the edit its own
    /// editor made — never reached the project's dirty mark, and
    /// close-without-save lost the edit. The ask must reach the control path
    /// exactly as the CLAP `mark_dirty` callback's does.
    #[test]
    fn a_plugins_set_dirty_reaches_the_control_path_as_a_state_dirty_request() {
        let (context, requests) = context_with_request_log();
        let handler2 = handler2(&context);

        assert!(!context.state.take_state_dirty(), "flag starts clear");
        // SAFETY: `handler2` holds a live reference to the context's handler.
        assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);

        assert_eq!(
            requests.lock().expect("request log").as_slice(),
            [PluginHostRequest::StateDirty],
            "the control path is woken for exactly this ask"
        );
        assert!(context.state.take_state_dirty(), "the edit is recorded");
        assert!(
            !context.state.take_state_dirty(),
            "taking the flag clears it, so one edit marks the project dirty once"
        );

        // Clearing must re-arm rather than disarm, or only a session's first
        // plugin edit would ever reach the project.
        // SAFETY: `handler2` holds a live reference to the context's handler.
        assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);
        assert!(
            context.state.take_state_dirty(),
            "an edit made after the last one was consumed is recorded in its turn"
        );
    }

    /// `setDirty(false)` says the plugin is no longer dirty — not that an edit
    /// happened. The seam is one-way, like CLAP's `mark_dirty`, which has no
    /// inverse: the project's dirty state aggregates every edit the session
    /// made, and one plugin's "clean" cannot unmark the others' unsaved work.
    #[test]
    fn a_clean_report_neither_wakes_nor_flags() {
        let (context, requests) = context_with_request_log();
        let handler2 = handler2(&context);

        // SAFETY: `handler2` holds a live reference to the context's handler.
        assert_eq!(unsafe { handler2.setDirty(0) }, kResultOk);

        assert!(requests.lock().expect("request log").is_empty());
        assert!(!context.state.take_state_dirty());
    }

    /// The flag is the record and the wake is a nudge, so a plugin whose
    /// instance never got a wake must still have its edit recorded.
    #[test]
    fn a_set_dirty_is_recorded_with_no_wake_installed() {
        let context = Vst3HostContext::new();
        let handler2 = handler2(&context);

        // SAFETY: `handler2` holds a live reference to the context's handler.
        assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);

        assert!(context.state.take_state_dirty());
    }

    /// The rest of `IComponentHandler2` names services this host does not
    /// offer. `kNotImplemented` is the SDK's answer for a method a host does
    /// not serve, and none of them may record anything: a flag no control path
    /// drains is a leak that reads like an implemented callback.
    #[test]
    fn the_unimplemented_handler2_methods_answer_not_implemented_and_record_nothing() {
        let (context, requests) = context_with_request_log();
        let handler2 = handler2(&context);

        // SAFETY: `handler2` is live; `requestOpenEditor` ignores its name argument.
        let open = unsafe { handler2.requestOpenEditor(std::ptr::null()) };
        assert_eq!(open, kNotImplemented);
        // SAFETY: `handler2` is live; `startGroupEdit` takes no arguments.
        let start = unsafe { handler2.startGroupEdit() };
        assert_eq!(start, kNotImplemented);
        // SAFETY: `handler2` is live; `finishGroupEdit` takes no arguments.
        let finish = unsafe { handler2.finishGroupEdit() };
        assert_eq!(finish, kNotImplemented);

        assert!(requests.lock().expect("request log").is_empty());
        assert!(!context.state.take_state_dirty());
    }

    #[test]
    fn the_host_names_itself_to_the_plugin() {
        let mut name: String128 = [0; 128];
        let application = Vst3HostApplication;

        // SAFETY: `name` is a live, writable `String128` local.
        assert_eq!(unsafe { application.getName(&mut name) }, kResultOk);
        assert_eq!(read_string128(&name), "Sourdaw");
    }

    /// A component that cannot allocate a message cannot talk to its controller
    /// at all, so this is the one class the host must be able to create.
    #[test]
    fn the_host_creates_the_message_class_a_plugin_asks_for() {
        let application = Vst3HostApplication;
        let mut cid = tuid_from_guid(&IMessage::IID);
        let mut iid = tuid_from_guid(&IMessage::IID);
        let mut object: *mut c_void = std::ptr::null_mut();

        // SAFETY: `cid`, `iid` and `object` are live, writable locals.
        let created = unsafe {
            application.createInstance(&mut cid, &mut iid, &mut object as *mut *mut c_void)
        };

        assert_eq!(created, kResultOk);
        assert!(!object.is_null());
        // SAFETY: `createInstance` succeeded for the IMessage iid, so `object` is
        // an IMessage carrying the one reference the caller now owns.
        let message = unsafe { ComPtr::<IMessage>::from_raw(object as *mut IMessage) }
            .expect("the created object is a message");
        let id = CString::new("sourdaw.test").expect("a literal has no null byte");
        // SAFETY: `message` is live and `id` is a NUL-terminated CString.
        unsafe { message.setMessageID(id.as_ptr()) };
        // SAFETY: `message` is live.
        let read_ptr = unsafe { message.getMessageID() };
        // SAFETY: `read_ptr` points at the message's stored CString, set above and
        // alive as long as `message`.
        let read = unsafe { CStr::from_ptr(read_ptr) };
        assert_eq!(read, id.as_c_str());
    }

    #[test]
    fn the_host_refuses_a_class_it_does_not_implement() {
        let application = Vst3HostApplication;
        let mut cid: TUID = [7; 16];
        let mut iid: TUID = [7; 16];
        let mut object: *mut c_void = std::ptr::dangling_mut::<u8>() as *mut c_void;

        // SAFETY: `cid`, `iid` and `object` are live, writable locals.
        let created = unsafe { application.createInstance(&mut cid, &mut iid, &mut object) };
        assert_eq!(created, kNotImplemented);
        assert!(
            object.is_null(),
            "a refused creation leaves no stale pointer behind"
        );
    }

    fn create_instance(cid: &Guid, iid: &Guid) -> (tresult, *mut c_void) {
        let application = Vst3HostApplication;
        let mut cid = tuid_from_guid(cid);
        let mut iid = tuid_from_guid(iid);
        let mut object: *mut c_void = std::ptr::dangling_mut::<u8>() as *mut c_void;
        // SAFETY: `cid`, `iid` and `object` are live, writable locals.
        let created = unsafe { application.createInstance(&mut cid, &mut iid, &mut object) };
        (created, object)
    }

    /// A plugin builds stream attributes and message payloads in a standalone
    /// list it asks the host for. The list is the caller's: it arrives holding
    /// the one reference the caller releases, and that release frees it.
    #[test]
    fn the_host_creates_a_standalone_attribute_list_the_caller_owns() {
        let drops_before = attribute_list_drops();
        let (created, object) = create_instance(&IAttributeList::IID, &IAttributeList::IID);

        assert_eq!(created, kResultOk);
        // SAFETY: `createInstance` succeeded for the IAttributeList iid, so `object`
        // is an IAttributeList carrying the one reference the caller now owns.
        let list = unsafe { ComPtr::<IAttributeList>::from_raw(object as *mut IAttributeList) }
            .expect("the created object is an attribute list");
        let key = CString::new("value").expect("a literal has no null byte");
        // SAFETY: `list` is live and `key` is a NUL-terminated CString.
        let set_int = unsafe { list.setInt(key.as_ptr(), -12) };
        assert_eq!(set_int, kResultOk);
        let mut integer = 0i64;
        // SAFETY: `list` is live, `key` is NUL-terminated, `integer` is a writable local.
        let got_int = unsafe { list.getInt(key.as_ptr(), &mut integer) };
        assert_eq!(got_int, kResultOk);
        assert_eq!(integer, -12);

        // SAFETY: `list` is live and `key` is a NUL-terminated CString.
        let set_float = unsafe { list.setFloat(key.as_ptr(), 0.25) };
        assert_eq!(set_float, kResultOk);
        let mut float = 0.0f64;
        // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
        let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
        assert_eq!(got_float, kResultOk);
        assert_eq!(float, 0.25);

        let text: Vec<u16> = "hi\0".encode_utf16().collect();
        // SAFETY: `list` is live, `key` is NUL-terminated, `text` ends in a NUL unit.
        let set_string = unsafe { list.setString(key.as_ptr(), text.as_ptr()) };
        assert_eq!(set_string, kResultOk);
        let mut read = [0u16; 8];
        // SAFETY: `list` is live, `key` is NUL-terminated, `read` holds the 16
        // bytes passed as the size.
        let got_string = unsafe { list.getString(key.as_ptr(), read.as_mut_ptr(), 16) };
        assert_eq!(got_string, kResultOk);
        assert_eq!(read_string128_prefix(&read), "hi");

        let payload = [4u8, 5, 6];
        // SAFETY: `list` is live, `key` is NUL-terminated, `payload` has 3 readable bytes.
        let set_binary =
            unsafe { list.setBinary(key.as_ptr(), payload.as_ptr() as *const c_void, 3) };
        assert_eq!(set_binary, kResultOk);
        let mut data: *const c_void = std::ptr::null();
        let mut size: uint32 = 0;
        // SAFETY: `list` is live, `key` is NUL-terminated, `data` and `size` are
        // writable locals.
        let got_binary = unsafe { list.getBinary(key.as_ptr(), &mut data, &mut size) };
        assert_eq!(got_binary, kResultOk);
        // SAFETY: `getBinary` lent `data` / `size` from the stored attribute, which
        // lives as long as `list` and is not replaced before this read.
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
        assert_eq!(bytes, &payload);
        assert_eq!(
            attribute_list_drops(),
            drops_before,
            "the caller still holds it"
        );

        drop(list);
        assert_eq!(
            attribute_list_drops(),
            drops_before + 1,
            "releasing the caller's one reference frees the list"
        );
    }

    /// COM hands back the interface the caller named, not the one the class
    /// happens to implement first: `FUnknown` is always answerable.
    #[test]
    fn the_host_answers_the_interface_a_creation_names() {
        let (created, object) = create_instance(&IMessage::IID, &FUnknown::IID);
        assert_eq!(created, kResultOk);
        // SAFETY: `createInstance` succeeded for the FUnknown iid, so `object` is
        // an FUnknown carrying the one reference the caller now owns.
        let unknown = unsafe { ComPtr::<FUnknown>::from_raw(object as *mut FUnknown) }
            .expect("the created object is an FUnknown");
        assert!(unknown.cast::<IMessage>().is_some());

        let (created, object) = create_instance(&IAttributeList::IID, &FUnknown::IID);
        assert_eq!(created, kResultOk);
        // SAFETY: `createInstance` succeeded for the FUnknown iid, so `object` is
        // an FUnknown carrying the one reference the caller now owns.
        let unknown = unsafe { ComPtr::<FUnknown>::from_raw(object as *mut FUnknown) }
            .expect("the created object is an FUnknown");
        assert!(unknown.cast::<IAttributeList>().is_some());
    }

    /// A class the host creates, asked for an interface it does not have, is
    /// refused the COM way and leaves nothing allocated.
    #[test]
    fn the_host_refuses_an_interface_the_created_class_lacks() {
        let drops_before = attribute_list_drops();
        let (created, object) = create_instance(&IAttributeList::IID, &IMessage::IID);
        assert_eq!(created, kNoInterface);
        assert!(object.is_null());
        assert_eq!(
            attribute_list_drops(),
            drops_before + 1,
            "the list built for the refused request is freed"
        );

        let (created, object) = create_instance(&IMessage::IID, &IAttributeList::IID);
        assert_eq!(created, kNoInterface);
        assert!(object.is_null());
    }

    /// The pointer `getBinary` returns stays readable for as long as the
    /// attribute it came from, as the SDK's own list keeps it: a plugin reading
    /// two payloads out of one message must not find the first freed.
    #[test]
    fn a_binary_read_stays_valid_across_a_read_of_another_key() {
        let list = Vst3AttributeList::default();
        let first = CString::new("first").expect("a literal has no null byte");
        let second = CString::new("second").expect("a literal has no null byte");

        // SAFETY: `list` is live, `first` is NUL-terminated, the array has 3 bytes.
        unsafe { list.setBinary(first.as_ptr(), [1u8, 2, 3].as_ptr() as *const c_void, 3) };
        // SAFETY: `list` is live, `second` is NUL-terminated, the array has 64 bytes.
        unsafe { list.setBinary(second.as_ptr(), [9u8; 64].as_ptr() as *const c_void, 64) };

        let mut first_data: *const c_void = std::ptr::null();
        let mut first_size: uint32 = 0;
        // SAFETY: `list` is live, `first` is NUL-terminated, the outputs are
        // writable locals.
        let first_read =
            unsafe { list.getBinary(first.as_ptr(), &mut first_data, &mut first_size) };
        assert_eq!(first_read, kResultOk);
        let mut second_data: *const c_void = std::ptr::null();
        let mut second_size: uint32 = 0;
        // SAFETY: `list` is live, `second` is NUL-terminated, the outputs are
        // writable locals.
        let second_read =
            unsafe { list.getBinary(second.as_ptr(), &mut second_data, &mut second_size) };
        assert_eq!(second_read, kResultOk);

        // SAFETY: `first_data` / `first_size` were lent by the stored attribute,
        // which lives as long as `list` and is not replaced.
        let first_bytes =
            unsafe { std::slice::from_raw_parts(first_data as *const u8, first_size as usize) };
        assert_eq!(first_bytes, &[1, 2, 3]);
        // SAFETY: `second_data` / `second_size` were lent by the stored attribute,
        // which lives as long as `list` and is not replaced.
        let second_bytes =
            unsafe { std::slice::from_raw_parts(second_data as *const u8, second_size as usize) };
        assert_eq!(second_bytes, &[9u8; 64]);
    }

    /// Answering "supported" to everything sends plugins down paths this host
    /// cannot serve.
    #[test]
    fn interface_support_answers_from_the_list_the_host_implements() {
        let application = Vst3HostApplication;
        let as_tuid = tuid_from_guid;

        let supported = as_tuid(&IComponentHandler::IID);
        // SAFETY: `supported` is a live TUID local.
        let supported_answer = unsafe { application.isPlugInterfaceSupported(&supported) };
        assert_eq!(supported_answer, kResultOk);

        // `IComponentHandler2` is the interface `setDirty` arrives through. A
        // plugin that asks before using it must be told it exists, or it will
        // never make the call however well the handler implements it.
        let handler2 = as_tuid(&IComponentHandler2::IID);
        // SAFETY: `handler2` is a live TUID local.
        let handler2_answer = unsafe { application.isPlugInterfaceSupported(&handler2) };
        assert_eq!(handler2_answer, kResultOk);

        // The editor path is implemented, so a plugin that asks whether it can
        // put a view up gets a true answer rather than a refusal.
        let view = as_tuid(&IPlugView::IID);
        // SAFETY: `view` is a live TUID local.
        let view_answer = unsafe { application.isPlugInterfaceSupported(&view) };
        assert_eq!(view_answer, kResultOk);

        let wayland = as_tuid(&vst3::Steinberg::IWaylandHost::IID);
        // SAFETY: `wayland` is a live TUID local.
        let wayland_answer = unsafe { application.isPlugInterfaceSupported(&wayland) };
        assert_eq!(
            wayland_answer, kResultFalse,
            "no Wayland embedding path is implemented, and claiming one would be a lie"
        );
    }

    /// The run loop is the one host interface whose availability is a platform
    /// fact rather than a code fact: on Linux an editor cannot run without it,
    /// and everywhere else the platform's own loop already runs the editor.
    #[test]
    fn run_loop_support_is_answered_per_platform() {
        let application = Vst3HostApplication;
        let run_loop = tuid_from_guid(&IRunLoop::IID);

        let expected = if cfg!(target_os = "linux") {
            kResultOk
        } else {
            kResultFalse
        };
        // SAFETY: `run_loop` is a live TUID local.
        let answer = unsafe { application.isPlugInterfaceSupported(&run_loop) };
        assert_eq!(answer, expected);
    }

    #[test]
    fn a_deferred_message_is_handed_to_the_control_path_with_its_destination() {
        let context = Vst3HostContext::new();
        let message = ComWrapper::new(Vst3Message::default())
            .to_com_ptr::<IMessage>()
            .expect("a host message implements IMessage");

        assert!(context.defer_message(MessageTarget::Controller, message));

        let taken = context.state.take_deferred_messages();
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].target, MessageTarget::Controller);
        assert!(
            context.state.take_deferred_messages().is_empty(),
            "a delivered message is not delivered twice"
        );
    }

    #[test]
    fn an_attribute_list_round_trips_every_value_kind() {
        let list = Vst3AttributeList::default();
        let key = CString::new("value").expect("a literal has no null byte");

        // SAFETY: `list` is live and `key` is a NUL-terminated CString.
        let set_int = unsafe { list.setInt(key.as_ptr(), -12) };
        assert_eq!(set_int, kResultOk);
        let mut integer = 0i64;
        // SAFETY: `list` is live, `key` is NUL-terminated, `integer` is a writable local.
        let got_int = unsafe { list.getInt(key.as_ptr(), &mut integer) };
        assert_eq!(got_int, kResultOk);
        assert_eq!(integer, -12);

        // SAFETY: `list` is live and `key` is a NUL-terminated CString.
        let set_float = unsafe { list.setFloat(key.as_ptr(), 0.5) };
        assert_eq!(set_float, kResultOk);
        let mut float = 0.0f64;
        // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
        let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
        assert_eq!(got_float, kResultOk);
        assert_eq!(float, 0.5);

        let text: Vec<u16> = "hi\0".encode_utf16().collect();
        // SAFETY: `list` is live, `key` is NUL-terminated, `text` ends in a NUL unit.
        let set_string = unsafe { list.setString(key.as_ptr(), text.as_ptr()) };
        assert_eq!(set_string, kResultOk);
        let mut read = [0u16; 8];
        // SAFETY: `list` is live, `key` is NUL-terminated, `read` holds the 16
        // bytes passed as the size.
        let got_string = unsafe { list.getString(key.as_ptr(), read.as_mut_ptr(), 16) };
        assert_eq!(got_string, kResultOk);
        assert_eq!(read_string128_prefix(&read), "hi");

        let payload = [1u8, 2, 3];
        // SAFETY: `list` is live, `key` is NUL-terminated, `payload` has 3 readable bytes.
        let set_binary =
            unsafe { list.setBinary(key.as_ptr(), payload.as_ptr() as *const c_void, 3) };
        assert_eq!(set_binary, kResultOk);
        let mut data: *const c_void = std::ptr::null();
        let mut size: uint32 = 0;
        // SAFETY: `list` is live, `key` is NUL-terminated, `data` and `size` are
        // writable locals.
        let got_binary = unsafe { list.getBinary(key.as_ptr(), &mut data, &mut size) };
        assert_eq!(got_binary, kResultOk);
        // SAFETY: `getBinary` lent `data` / `size` from the stored attribute, which
        // lives as long as `list` and is not replaced before this read.
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
        assert_eq!(bytes, &payload);
    }

    fn read_string128_prefix(value: &[u16]) -> String {
        let length = value
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(value.len());
        String::from_utf16_lossy(&value[..length])
    }

    #[test]
    fn a_type_mismatch_reads_as_absent_rather_than_as_a_zero() {
        let list = Vst3AttributeList::default();
        let key = CString::new("value").expect("a literal has no null byte");

        // SAFETY: `list` is live and `key` is a NUL-terminated CString.
        unsafe { list.setInt(key.as_ptr(), 3) };
        let mut float = 99.0f64;
        // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
        let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
        assert_eq!(got_float, kResultFalse);
        assert_eq!(
            float, 99.0,
            "a refused read leaves the caller's value alone"
        );
    }
}
