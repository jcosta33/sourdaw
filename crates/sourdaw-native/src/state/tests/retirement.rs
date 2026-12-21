use super::super::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::NoWindowHost;
use crate::host::ui_thread::UiThread;
use daw_engine::timeline::DeviceKind;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

#[test]
fn retain_runtime_once_pushes_new_runtime() {
    let runtime = Arc::new(17_u32);
    let mut retired_runtimes = Vec::new();

    retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));

    assert_eq!(retired_runtimes.len(), 1);
    assert!(Arc::ptr_eq(&retired_runtimes[0], &runtime));
}

#[test]
fn retain_runtime_once_dedupes_same_runtime_arc() {
    let runtime = Arc::new(17_u32);
    let mut retired_runtimes = Vec::new();

    retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));
    retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));

    assert_eq!(retired_runtimes.len(), 1);
    assert!(Arc::ptr_eq(&retired_runtimes[0], &runtime));
}

#[test]
fn retain_runtime_once_keeps_distinct_runtimes() {
    let first_runtime = Arc::new(17_u32);
    let second_runtime = Arc::new(17_u32);
    let mut retired_runtimes = Vec::new();

    retain_runtime_once(&mut retired_runtimes, Arc::clone(&first_runtime));
    retain_runtime_once(&mut retired_runtimes, Arc::clone(&second_runtime));

    assert_eq!(retired_runtimes.len(), 2);
    assert!(Arc::ptr_eq(&retired_runtimes[0], &first_runtime));
    assert!(Arc::ptr_eq(&retired_runtimes[1], &second_runtime));
}

/// The retirement vec had no reader, drain or clear anywhere: every
/// engine-owned unload leaked a fully activated CLAP runtime for the life
/// of the process. Once the scheduler has dropped its own reference there
/// is nothing left to protect, and the entry must go.
#[test]
fn taking_released_runtimes_removes_one_the_scheduler_has_released() {
    let mut retired_runtimes = vec![Arc::new(17_u32)];

    let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);

    assert!(retired_runtimes.is_empty());
    assert_eq!(released_runtimes.len(), 1);
}

/// The other half of the same invariant, and the reason the vec exists:
/// while the scheduler still holds the runtime, the audio thread may still
/// be processing it. Freeing then is a use-after-free.
#[test]
fn taking_released_runtimes_keeps_one_the_scheduler_still_references() {
    let scheduler_reference = Arc::new(17_u32);
    let mut retired_runtimes = vec![Arc::clone(&scheduler_reference)];

    assert!(take_released_retired_runtimes(&mut retired_runtimes).is_empty());
    assert_eq!(retired_runtimes.len(), 1);
    assert!(Arc::ptr_eq(&retired_runtimes[0], &scheduler_reference));

    // Releasing the scheduler's reference is the acknowledgment the sweep
    // waits for; the next sweep reclaims it.
    drop(scheduler_reference);
    assert_eq!(
        take_released_retired_runtimes(&mut retired_runtimes).len(),
        1
    );

    assert!(retired_runtimes.is_empty());
}

/// A sweep never sees a vec of one kind: an unload retires a runtime while
/// earlier ones are still held by the scheduler. Exactly the released ones
/// must leave, and the held ones must survive in place.
#[test]
fn a_mixed_retirement_vec_loses_only_the_released_runtimes() {
    let first_scheduler_reference = Arc::new(1_u32);
    let second_scheduler_reference = Arc::new(2_u32);
    let mut retired_runtimes = vec![
        Arc::new(10_u32),
        Arc::clone(&first_scheduler_reference),
        Arc::new(11_u32),
        Arc::clone(&second_scheduler_reference),
        Arc::new(12_u32),
    ];

    let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);

    assert_eq!(
        released_runtimes.iter().map(|r| **r).collect::<Vec<_>>(),
        vec![10, 11, 12],
        "every runtime the scheduler released must be handed back"
    );
    assert_eq!(retired_runtimes.len(), 2);
    assert!(Arc::ptr_eq(
        &retired_runtimes[0],
        &first_scheduler_reference
    ));
    assert!(Arc::ptr_eq(
        &retired_runtimes[1],
        &second_scheduler_reference
    ));
}

/// Dropping a released runtime runs CLAP teardown — third-party code of
/// unbounded duration. Running it under the retirement mutex parks every
/// concurrent unload for its whole duration, so the sweep must release the
/// guard first. Observed by asking, from inside the teardown itself,
/// whether the retirement lock is free.
struct RetirementLockProbe {
    retired_runtimes: Arc<Mutex<Vec<Arc<RetirementLockProbe>>>>,
    retirement_lock_was_free: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for RetirementLockProbe {
    fn drop(&mut self) {
        let retirement_lock_was_free = self.retired_runtimes.try_lock().is_ok();
        self.retirement_lock_was_free.store(
            retirement_lock_was_free,
            std::sync::atomic::Ordering::Relaxed,
        );
    }
}

#[test]
fn teardown_runs_after_the_retirement_guard_is_released() {
    let retired_runtimes: Arc<Mutex<Vec<Arc<RetirementLockProbe>>>> =
        Arc::new(Mutex::new(Vec::new()));
    let retirement_lock_was_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
    retired_runtimes
        .lock()
        .expect("retirement lock")
        .push(Arc::new(RetirementLockProbe {
            retired_runtimes: Arc::clone(&retired_runtimes),
            retirement_lock_was_free: Arc::clone(&retirement_lock_was_free),
        }));

    sweep_retired_runtimes(&retired_runtimes, &AtomicUsize::new(0), &NoWindowHost);

    assert!(
        retirement_lock_was_free.load(std::sync::atomic::Ordering::Relaxed),
        "CLAP teardown must not run inside the retirement critical section"
    );
    assert!(retired_runtimes.lock().expect("retirement lock").is_empty());
}

/// A command-owned instance that answers, from inside its own teardown,
/// whether the store it came out of was still locked.
///
/// The same probe shape as `RetirementLockProbe`, for the same question:
/// plugin teardown is third-party code of unbounded duration, and running
/// it inside a store's critical section parks every concurrent plugin
/// command for its whole length.
type ProbeStore = Arc<Mutex<HashMap<String, StoreLockProbe>>>;

struct StoreLockProbe {
    store: ProbeStore,
    dropped: Arc<std::sync::atomic::AtomicBool>,
    store_lock_was_free: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for StoreLockProbe {
    fn drop(&mut self) {
        self.store_lock_was_free.store(
            self.store.try_lock().is_ok(),
            std::sync::atomic::Ordering::Relaxed,
        );
        self.dropped
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The seam both plugin stores are drained through
/// ([`AppState::take_live_plugin_instances`]), probed with a value that
/// answers from inside its own teardown — a real instance cannot, because
/// the runtime it holds is the plugin's and has no hook to lend.
#[test]
fn taking_a_stores_values_hands_them_back_undropped() {
    let store: ProbeStore = Arc::new(Mutex::new(HashMap::new()));
    let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let store_lock_was_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
    store.lock().expect("probe store lock").insert(
        "command-instance".to_string(),
        StoreLockProbe {
            store: Arc::clone(&store),
            dropped: Arc::clone(&dropped),
            store_lock_was_free: Arc::clone(&store_lock_was_free),
        },
    );

    let taken = {
        let mut guard = store.lock().expect("probe store lock");
        let taken = take_store_values(&mut guard);
        assert!(
            !dropped.load(std::sync::atomic::Ordering::Relaxed),
            "a value dropped inside the drain runs its teardown under the store lock"
        );
        taken
    };

    assert!(store.lock().expect("probe store lock").is_empty());
    drop(taken);

    assert!(
        dropped.load(std::sync::atomic::Ordering::Relaxed),
        "the caller's drop must be what tears the value down"
    );
    assert!(
        store_lock_was_free.load(std::sync::atomic::Ordering::Relaxed),
        "plugin teardown must not run inside the store's critical section"
    );
}

#[test]
fn taking_live_instances_withdraws_each_runtimes_intent_to_process() {
    let state = AppState::default();
    let runtime = Arc::new(SharedHostedPlugin::new(
        daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "Live Fixture",
            Vec::new(),
            false,
        )
        .into(),
    ));
    let processing = runtime.processing_gate();
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .insert(
            "engine-instance".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 41,
                runtime,
                name: "Live Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
    assert!(
        processing.wants_processing(),
        "the fixture must start wanted, or the withdrawal below proves nothing"
    );

    let instances = state.take_live_plugin_instances(&NoWindowHost);

    assert_eq!(instances.engine_owned.len(), 1);
    assert!(
            processing.has_pending_stop(),
            "a runtime must leave the store with its stop already requested: the audio thread's chance to perform it ends with the scheduler removal that follows"
        );
}

/// A retired runtime whose teardown records the thread it ran on.
fn retired_runtime_recording_teardown(state: &AppState) -> Arc<Mutex<Vec<std::thread::ThreadId>>> {
    let torn_down_on = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&torn_down_on);
    let mut wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
        "UI-thread teardown fixture",
        Vec::new(),
        false,
    );
    wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
        log.lock()
            .expect("teardown log")
            .push(std::thread::current().id());
    }));
    state.retain_retired_engine_plugin(Arc::new(SharedHostedPlugin::new(wrapper.into())));
    torn_down_on
}

/// The sweep is a plugin's teardown — CLAP `deactivate` and `destroy`, VST3
/// `setActive(false)`, `terminate` and module exit — and both formats bind
/// it to the main thread, so it runs on the shell's UI thread whichever
/// thread swept.
#[test]
fn a_sweep_tears_released_runtimes_down_on_the_shells_ui_thread() {
    let state = AppState::default();
    let torn_down_on = retired_runtime_recording_teardown(&state);
    let windows = crate::host::plugin_window::testing::DedicatedUiWindowHost::start();

    state.sweep_retired_engine_plugins(&windows);

    assert_ne!(
        windows.thread_id,
        std::thread::current().id(),
        "the fake shell thread must not be this one, or this test proves nothing"
    );
    assert_eq!(
        *torn_down_on.lock().expect("teardown log"),
        [windows.thread_id]
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retirement lock")
        .is_empty());
}

/// A sweep that cannot reach the UI thread must neither tear the runtime
/// down where it stands nor lose it: it stays retired for the next sweep.
#[test]
fn a_sweep_that_cannot_reach_the_ui_thread_keeps_the_runtime_for_the_next_one() {
    struct Unreachable;
    impl UiThread for Unreachable {
        fn is_ui_thread(&self) -> bool {
            false
        }
        fn run_on_ui_thread(
            &self,
            _task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), crate::host::ui_thread::UiThreadError> {
            Err("the shell's UI thread is wedged".to_string().into())
        }
    }
    let state = AppState::default();
    let torn_down_on = retired_runtime_recording_teardown(&state);

    state.sweep_retired_engine_plugins(&Unreachable);

    assert!(
        torn_down_on.lock().expect("teardown log").is_empty(),
        "an unreachable UI thread must not turn into a teardown on this one"
    );
    assert_eq!(
        state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock")
            .len(),
        1,
        "the runtime must still be retired, for the next sweep to free"
    );

    state.sweep_retired_engine_plugins(&NoWindowHost);
    assert_eq!(torn_down_on.lock().expect("teardown log").len(), 1);
}

/// A sweep's runtimes are in neither the vec nor running code while the hop
/// is out, so the count the quit cascade reads has to cover them for exactly
/// that long: raised across the hop, and back down once the runtimes are
/// back in the vec (the put-back path) or torn down (the Ok path).
#[test]
fn a_runtime_in_a_sweeps_hop_is_counted_until_it_is_back_or_gone() {
    struct ReadsTheCountDuringTheHop<'state> {
        state: &'state AppState,
        seen_during_hop: Mutex<Vec<(usize, usize)>>,
        outcome: Result<(), crate::host::ui_thread::UiThreadError>,
    }
    impl UiThread for ReadsTheCountDuringTheHop<'_> {
        fn is_ui_thread(&self) -> bool {
            false
        }
        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), crate::host::ui_thread::UiThreadError> {
            self.seen_during_hop.lock().expect("hop log").push((
                self.state.unreclaimed_retirement_count(),
                self.state.retired_engine_plugins.lock().expect("vec").len(),
            ));
            if self.outcome.is_ok() {
                task.run();
            }
            self.outcome.clone()
        }
    }

    for outcome in [Err("the shell is wedged".to_string().into()), Ok(())] {
        let state = AppState::default();
        let torn_down_on = retired_runtime_recording_teardown(&state);
        let ui = ReadsTheCountDuringTheHop {
            state: &state,
            seen_during_hop: Mutex::new(Vec::new()),
            outcome: outcome.clone(),
        };

        state.sweep_retired_engine_plugins(&ui);

        assert_eq!(
            *ui.seen_during_hop.lock().expect("hop log"),
            [(1, 0)],
            "mid-hop the runtime is out of the vec and still counted"
        );
        let kept = usize::from(outcome.is_err());
        assert_eq!(
            state.unreclaimed_retirement_count(),
            kept,
            "after the hop the runtime is counted once, in the vec, or not at all"
        );
        assert_eq!(state.retired_releases_in_flight.load(Ordering::SeqCst), 0);
        let torn_down = torn_down_on.lock().expect("teardown log").len();
        assert_eq!(torn_down, 1 - kept);
    }
}

/// Load/unload cycling is what accumulates retirements, so the sweep has to
/// hold across repeats, not just once.
///
/// The command fixture's CLAP plugin pointer is null, so no real CLAP
/// teardown runs here: what this pins is the Arc-count logic that decides
/// *when* teardown is allowed, not the teardown itself.
#[test]
fn repeated_retire_and_sweep_cycles_leave_the_retirement_vec_empty() {
    let state = AppState::default();

    for _ in 0..8 {
        let runtime = Arc::new(SharedHostedPlugin::new(
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                "retirement fixture",
                Vec::new(),
                false,
            )
            .into(),
        ));
        state.retain_retired_engine_plugin(Arc::clone(&runtime));

        // The scheduler still holds this one, exactly as it does between
        // the queued removal and the audio thread dropping the slot.
        state.sweep_retired_engine_plugins(&NoWindowHost);
        assert_eq!(
            state
                .retired_engine_plugins
                .lock()
                .expect("retirement lock")
                .len(),
            1,
            "a runtime the scheduler still holds must survive the sweep"
        );

        drop(runtime);
        state.sweep_retired_engine_plugins(&NoWindowHost);
        assert!(
            state
                .retired_engine_plugins
                .lock()
                .expect("retirement lock")
                .is_empty(),
            "cycling load/unload must not accumulate retired runtimes"
        );
    }
}
