use super::support::{
    engine_plugin_count, engine_runtime, insert_command_owned_plugin, insert_live_engine_plugin,
    retirement_vec_holds,
};
use super::*;

/// Exit is the last chance a loaded plugin has to be terminated the way its
/// format requires: the host process does not run destructors on the way
/// out, so an instance the cascade leaves in the stores is a CLAP or VST3
/// binary killed mid-flight.
#[test]
fn shutdown_terminates_every_live_plugin_instance() {
    let state = AppState::default();
    let processing = insert_live_engine_plugin(&state, "engine-instance");
    insert_command_owned_plugin(&state, "command-instance");

    let report = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
    );

    assert_eq!(
        processing.off_audio_thread_stops(),
        1,
        "the engine-owned instance's own termination sequence must have run"
    );
    assert_eq!(
        report.destroyed_instances, 2,
        "the report must count both torn-down instances"
    );
    assert!(
        report.abandoned_instances.is_empty(),
        "nothing else held either runtime, so nothing may be reported as left standing"
    );
    assert_eq!(engine_plugin_count(&state), 0);
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .is_empty(),
        "a store still holding an instance is one nothing will ever tear down"
    );
}

/// A runtime the scheduler — or a watcher thread — still holds cannot be
/// terminated here: freeing it would free nothing while a clone survives.
/// The pass must say so instead of claiming a teardown that never ran, must
/// leave the runtime retired rather than let the other owner become its
/// last — the plugin's teardown would then run on that thread — and must
/// not spend the shell's exit deadline waiting.
#[test]
fn a_runtime_something_else_still_holds_is_reported_rather_than_claimed() {
    let state = AppState::default();
    let processing = insert_live_engine_plugin(&state, "engine-instance");
    let scheduler_reference = engine_runtime(&state, "engine-instance");

    let started = Instant::now();
    let report = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
    );
    let elapsed = started.elapsed();

    assert_eq!(report.destroyed_instances, 0);
    assert_eq!(
        report.abandoned_instances,
        ["Live Fixture"],
        "an instance left standing must be named, not counted as destroyed"
    );
    assert_eq!(
        processing.off_audio_thread_stops(),
        0,
        "no termination sequence may run while another owner holds the runtime"
    );
    assert_eq!(
        Arc::strong_count(&scheduler_reference),
        2,
        "the runtime must be left retained, so this process — not the other owner — frees it"
    );
    assert!(
        retirement_vec_holds(&state, &scheduler_reference),
        "an abandoned runtime belongs in the retirement vec, not in a background thread's hands"
    );
    assert_eq!(
        report.unreclaimed_retirements, 1,
        "the report must say the reclamation point was not reached"
    );
    // Bounded against the shell's own force-exit rather than against the
    // budget: `elapsed < BUDGET * 4` reduces to `BUDGET < 4 * BUDGET` and
    // holds for any budget at all, including one that blows the deadline.
    assert!(
        elapsed < SHELL_FORCE_EXIT_DEADLINE / 4,
        "an abandoned instance must cost a fraction of the shell's force-exit deadline, took {elapsed:?}"
    );
}

/// The cascade runs synchronously on the shell's UI thread, and a worker
/// closing an editor holds the command-owned store across a call that needs
/// that thread to run. Parking on the store there waits for this thread, and
/// the only way out is the force-exit that kills every plugin mid-flight.
///
/// The cascade runs on its own thread here so a pass that parks fails the
/// wait instead of hanging the test run.
#[test]
fn the_teardown_pass_refuses_a_command_owned_store_the_ui_thread_cannot_take() {
    let state = Arc::new(AppState::default());
    insert_command_owned_plugin(&state, "command-instance");
    let held = state
        .plugins
        .lock()
        .expect("plugins lock should be available");

    let (reported, report) = mpsc::channel();
    let cascade_state = Arc::clone(&state);
    thread::spawn(move || {
        let _ = reported.send(shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &cascade_state,
            Some(&NoWindowHost),
        ));
    });

    let report = report
        .recv_timeout(SHELL_FORCE_EXIT_DEADLINE)
        .expect("the cascade must not park on a store the UI thread itself has to release");

    assert_eq!(
        report.destroyed_instances, 0,
        "an instance the pass never took must not be counted as torn down"
    );
    assert_eq!(
        report.abandoned_instances,
        ["Command-owned plugin instances were busy; they were not torn down".to_string()],
        "a store the pass could not take must be named in the report"
    );
    assert_eq!(
        held.len(),
        1,
        "the instances must be left in the store rather than half-taken"
    );
}

/// Time the pass spends blocked — on a contended store lock, or inside one
/// plugin's own unbounded teardown — must not come out of the waiting
/// budget. A clock started when the pass began would let the first slow
/// thing spend the whole allowance and abandon every instance behind it.
///
/// The contended engine lock stands in for that slow thing: the pass takes
/// it after the drain and no earlier step touches it, so the delay lands
/// inside the pass and outlasts its entire budget without the pass sleeping
/// once.
#[test]
fn time_the_pass_spends_not_waiting_does_not_spend_the_waiting_budget() {
    let state = Arc::new(AppState::default());
    let processing = insert_live_engine_plugin(&state, "engine-instance");
    let scheduler_reference = engine_runtime(&state, "engine-instance");
    let blocked_for = SCHEDULER_RELEASE_BUDGET + Duration::from_millis(100);

    let blocking_state = Arc::clone(&state);
    let blocker = thread::spawn(move || {
        let engine = blocking_state
            .engine
            .lock()
            .expect("engine lock should be available");
        thread::sleep(blocked_for);
        drop(engine);
    });
    // Let the blocker take the lock before the cascade reaches for it.
    thread::sleep(Duration::from_millis(20));

    let release = thread::spawn(move || {
        thread::sleep(blocked_for + Duration::from_millis(50));
        drop(scheduler_reference);
    });

    let report = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
    );
    blocker.join().expect("the blocking thread should finish");
    release.join().expect("the releasing thread should finish");

    assert_eq!(
        processing.off_audio_thread_stops(),
        1,
        "the instance must still have a full budget to wait with once the pass is unblocked"
    );
    assert_eq!(report.destroyed_instances, 1);
    assert!(report.abandoned_instances.is_empty());
}
