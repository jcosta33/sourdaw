use super::plugin_error::PluginCommandError;
use crate::host::dormant_attach_wake;
use crate::host::dormant_attach_wake::AttachHold;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::Mutex;

pub(crate) static PLUGIN_LIFECYCLE_GATES: LazyLock<
    Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));
pub(crate) static PLUGIN_RUNTIME_GATE: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// A `PLUGIN_RUNTIME_GATE` guard that records its own release.
///
/// Every sweep of the retirement vec is contracted to run with the gate free,
/// and the moment the gate becomes free is a guard's drop. Binding the record
/// to that drop is what makes the contract observable: a guard widened back to
/// function scope, or handed out of the frame that took it, then reports the
/// release it actually performs rather than the one a statement standing beside
/// the sweep claims for it.
///
/// Production holds the bare guard — outside `cfg(test)` this name is the
/// guard's own type and [`observe_gate_release`] is the identity.
#[cfg(test)]
pub(crate) struct ObservedGateGuard<G>(Option<G>);

#[cfg(test)]
impl<G> Drop for ObservedGateGuard<G> {
    /// The gate is let go before the release is recorded, so the record never
    /// runs ahead of the thing it reports.
    fn drop(&mut self) {
        self.0.take();
        note_teardown_event(TeardownEvent::RuntimeGateReleased);
    }
}

#[cfg(not(test))]
pub(crate) type ObservedGateGuard<G> = G;

#[cfg(test)]
pub(crate) fn observe_gate_release<G>(guard: G) -> ObservedGateGuard<G> {
    ObservedGateGuard(Some(guard))
}

#[cfg(not(test))]
pub(crate) fn observe_gate_release<G>(guard: G) -> ObservedGateGuard<G> {
    guard
}

/// Hold the plugin-runtime gate in read mode for a caller outside this module.
///
/// The gate is what serialises every body that touches a live runtime against
/// every other one, and it stays private here so no caller can take it in a
/// mode this module did not sanction. A retire drains `engine_plugins` and
/// reaches into third-party editor code, so it needs exactly the mode a keyed
/// unload takes: shared with other drains, excluded by the quit cascade's
/// writer.
///
/// The caller must let the guard go before it sweeps the retirement vec. The
/// gate is fair, so a queued writer would otherwise wait out third-party
/// teardown of unbounded length.
pub(crate) async fn hold_plugin_runtime_gate(
) -> ObservedGateGuard<tokio::sync::RwLockReadGuard<'static, ()>> {
    observe_gate_release(PLUGIN_RUNTIME_GATE.read().await)
}

/// Serialises the tests that take `PLUGIN_RUNTIME_GATE` exclusively against
/// the tests whose batch has to attach a dormant instance, because
/// [`attach_dormant_plugins`] only `try_read`s the process-global gate and so
/// answers "nothing attached" rather than waiting while any writer is held.
#[cfg(test)]
pub(crate) static EXCLUSIVE_GATE_TEST_SERIAL: Mutex<()> = Mutex::new(());

/// Take that serial lock: the first statement of any test that holds the gate
/// exclusively, observes it exclusively, or asserts an attach.
///
/// Poisoning is ignored, because the lock guards a schedule rather than data —
/// one panicking test must not turn every other one into a panic of its own.
#[cfg(test)]
pub(crate) fn serialize_against_exclusive_gate_holds() -> std::sync::MutexGuard<'static, ()> {
    EXCLUSIVE_GATE_TEST_SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A test's own step, run once between a dormant attach's ring reservation and
/// its attach pushes, for the one state it names: what another engine-lock
/// user does in that window.
#[cfg(test)]
pub(crate) mod attach_reservation_gap {
    use crate::state::AppState;
    use std::sync::Mutex;

    type Step = Box<dyn FnOnce() + Send>;

    static STEP: Mutex<Option<(usize, Step)>> = Mutex::new(None);

    fn key(state: &AppState) -> usize {
        std::ptr::from_ref(state) as usize
    }

    pub(crate) fn install(state: &AppState, step: impl FnOnce() + Send + 'static) {
        *crate::state::locked_or_poisoned(&STEP) = Some((key(state), Box::new(step)));
    }

    pub(crate) fn run(state: &AppState) {
        let step = {
            let mut slot = crate::state::locked_or_poisoned(&STEP);
            if slot.as_ref().is_some_and(|(owner, _)| *owner == key(state)) {
                slot.take()
            } else {
                None
            }
        };
        if let Some((_, step)) = step {
            step();
        }
    }
}

/// The exclusive hold a test takes: the gate's own writer, and the serial lock
/// that keeps an attach out from under it.
///
/// Field order is drop order, and it is load bearing here: releasing the
/// schedule first would let an attach through while the writer it must not
/// race is still held.
#[cfg(test)]
pub(crate) struct ExclusiveGateHold {
    pub(crate) _gate: tokio::sync::RwLockWriteGuard<'static, ()>,
    pub(crate) _serial: std::sync::MutexGuard<'static, ()>,
}

/// Hold the gate in the exclusive mode [`unload_all_plugin_runtimes`] takes,
/// for a test outside this module.
///
/// `cfg(test)` only, and deliberately not a production seam: the gate stays
/// private precisely so no body elsewhere can choose its own mode. What a test
/// gets from it is a stand-in for the load or unload a reader must wait for,
/// which is the only way a test in another module can observe that a caller of
/// [`hold_plugin_runtime_gate`] really waits.
#[cfg(test)]
pub(crate) fn hold_plugin_runtime_gate_exclusively() -> ExclusiveGateHold {
    let serial = serialize_against_exclusive_gate_holds();
    ExclusiveGateHold {
        _gate: crate::block_on_test(PLUGIN_RUNTIME_GATE.write()),
        _serial: serial,
    }
}

/// Answer whether the gate is free for a writer right now, without waiting.
///
/// For a test that already holds the serial lock, which is why this one never
/// takes it: a `std` `Mutex` is not reentrant, so claiming it a second time on
/// the same thread would deadlock rather than serialise anything.
#[cfg(test)]
pub(crate) fn try_hold_plugin_runtime_gate_exclusively(
) -> Option<tokio::sync::RwLockWriteGuard<'static, ()>> {
    PLUGIN_RUNTIME_GATE.try_write().ok()
}

/// One instance's lifecycle lease.
///
/// A lease the engine attach can be refused by wakes the re-attach that
/// refusal owes once it is let go (`host::dormant_attach_wake`). The attach's
/// own lease does not: a pass that let go of a lease it took must not wake a
/// second pass, or an instance refused for another reason would be retried in
/// a loop.
pub(crate) struct PluginLifecycleLease {
    pub(crate) instance_id: String,
    pub(crate) gate: Arc<tokio::sync::Mutex<()>>,
    pub(crate) guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    pub(crate) wakes_reattach: bool,
}
impl Drop for PluginLifecycleLease {
    fn drop(&mut self) {
        {
            let mut gates = PLUGIN_LIFECYCLE_GATES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // Released before the wake below, so a woken attach finds the lease
            // free. The guard held its own reference to the gate, so the map's
            // and this lease's are all that remain when nobody else waits.
            drop(self.guard.take());
            let is_current_gate = gates
                .get(&self.instance_id)
                .is_some_and(|current| Arc::ptr_eq(current, &self.gate));
            if is_current_gate && Arc::strong_count(&self.gate) == 2 {
                gates.remove(&self.instance_id);
            }
        }
        if self.wakes_reattach {
            dormant_attach_wake::note_hold_released(AttachHold::LifecycleLease);
        }
    }
}
pub(crate) fn plugin_lifecycle_gate(instance_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut gates = PLUGIN_LIFECYCLE_GATES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(
        gates
            .entry(instance_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}
pub(crate) async fn lock_plugin_lifecycle(instance_id: &str) -> PluginLifecycleLease {
    let gate = plugin_lifecycle_gate(instance_id);
    let guard = Arc::clone(&gate).lock_owned().await;
    PluginLifecycleLease {
        instance_id: instance_id.to_string(),
        gate,
        guard: Some(guard),
        wakes_reattach: true,
    }
}
/// The same lease, refused rather than waited for.
///
/// For [`attach_dormant_plugins`], which runs inside a graph batch holding the
/// registry guard and so cannot await anything. A lease it cannot take means a
/// load, an unload or another attach owns this instance right now: the attach
/// leaves it dormant and the next batch tries again, which is the same answer
/// an engine refusal gets.
///
/// Its release wakes no re-attach, because the attach is its only production
/// caller: see [`PluginLifecycleLease`].
pub(crate) fn try_lock_plugin_lifecycle(instance_id: &str) -> Option<PluginLifecycleLease> {
    let gate = plugin_lifecycle_gate(instance_id);
    let guard = Arc::clone(&gate).try_lock_owned().ok()?;
    Some(PluginLifecycleLease {
        instance_id: instance_id.to_string(),
        gate,
        guard: Some(guard),
        wakes_reattach: false,
    })
}
pub(crate) fn remove_engine_plugin_record_after_scheduler_removal<EnginePluginRecord>(
    engine_plugins: &mut HashMap<String, EnginePluginRecord>,
    instance_id: &str,
    scheduler_removal_result: Result<(), PluginCommandError>,
) -> Result<Option<EnginePluginRecord>, PluginCommandError> {
    scheduler_removal_result?;
    Ok(engine_plugins.remove(instance_id))
}

/// What a refused load did, in the order it did it.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TeardownEvent {
    RuntimeGateReleased,
    RuntimeTornDown,
}

#[cfg(test)]
pub(crate) fn note_teardown_event(event: TeardownEvent) {
    TEARDOWN_EVENTS.with(|events| events.borrow_mut().push(event));
}

/// Take this thread's sequence, leaving it empty for the next observation.
#[cfg(test)]
pub(crate) fn take_teardown_events() -> Vec<TeardownEvent> {
    TEARDOWN_EVENTS.with(|events| std::mem::take(&mut *events.borrow_mut()))
}

#[cfg(test)]
thread_local! {
    /// One thread's own record of that order.
    ///
    /// Thread-local because `PLUGIN_RUNTIME_GATE` is process-global: a parallel
    /// test holding it in read mode makes any direct observation of the gate
    /// answer for that test rather than for this load. A sequence answers
    /// instead — and between the release in [`refuse_load`] and the runtime's
    /// drop there is no await, so the two events are adjacent on whichever
    /// thread ran the refusal.
    ///
    /// The three ordering tests named for sweeping retired runtimes only after
    /// releasing the runtime gate record the release from the guard's own drop
    /// inside the loading body, then the teardown from the sweep in the
    /// wrapper, with an `.await?` between the two. That gap still answers here
    /// because [`crate::block_on_test`] drives each test on a current-thread
    /// runtime, so the task carrying both events never migrates to another
    /// thread across the await.
    ///
    /// Every release entry is written by [`ObservedGateGuard`]'s own drop, so
    /// the sequence carries where each guard actually ended rather than where a
    /// statement claimed it had.
    static TEARDOWN_EVENTS: std::cell::RefCell<Vec<TeardownEvent>> =
        const { std::cell::RefCell::new(Vec::new()) };
}
