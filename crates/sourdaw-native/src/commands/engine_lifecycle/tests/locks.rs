use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use crate::commands::crumbs::CrumbsState;
use crate::commands::plugins::{
    hold_plugin_runtime_gate_exclusively, serialize_against_exclusive_gate_holds,
    try_hold_plugin_runtime_gate_exclusively,
};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;

use super::super::RetireOutcome;
use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin, retire,
    slot_holds_an_engine, stall_the_engine_in_the_slot,
};

/// How long a contention test lets the retire thread try to take a guard
/// this thread is holding.
///
/// Only a *negative* claim rests on it — that the engine is still in its
/// slot — so a machine too loaded to schedule the retire thread within the
/// window weakens the test rather than failing it, and each test's join
/// proves the thread ran at all.
const CONTENTION_WINDOW: Duration = Duration::from_millis(50);

/// How long the retire test waits for the retire to withdraw the intent to
/// process.
///
/// A *positive* claim rests on this one, so it is generous rather than
/// tight: reaching the deadline means a retire that got as far as its
/// plugin call — the held control lock is what parks it there — without
/// having withdrawn first, which is the defect the test exists for, and no
/// amount of machine load produces that.
const WITHDRAWAL_DEADLINE: Duration = Duration::from_secs(5);

/// How long that same test waits for the process-global plugin-runtime gate
/// to become takeable. Reaching it means a retire that never released the
/// gate, because every other holder of it lets go within its own test.
const GATE_DEADLINE: Duration = Duration::from_secs(5);

/// How long that same test waits for the graph registry to become
/// lockable once the withdrawal is observed. The withdrawal happens under
/// the registry, and the drain releases it before the plugin call the
/// test is holding the retire in, so the registry frees within the
/// drain's own tail; reaching this deadline means the retire is still
/// holding the registry while it waits on that call.
const REGISTRY_DEADLINE: Duration = Duration::from_secs(5);

/// How often any of those deadlines is re-asked.
const POLL_INTERVAL: Duration = Duration::from_millis(1);

/// The budget the control hold gives its own claim on the RT access seam.
/// Nothing contends it here, so it is never spent.
const CONTROL_HOLD_TIMEOUT: Duration = Duration::from_secs(5);

/// The registry guard is what makes the retire atomic against the batch
/// path. `apply_graph_commands` holds it across `start_into_empty_slot`,
/// its crumbs attach and the batch, so while it is held nothing may be
/// taken out from under it — not the engine handle, and not the
/// engine-owned records a batch is about to map devices onto.
///
/// Held here from the test thread, which is the batch path's stand-in: the
/// retire runs on its own thread and must get no further than the registry
/// until this thread lets go.
#[test]
fn a_retire_takes_nothing_while_a_batch_holds_the_registry() {
    let state = AppState::default();
    let crumbs_state = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(
        &state,
        "engine-instance",
        engine_owned_runtime("Retire Fixture"),
    );
    stall_the_engine_in_the_slot(&state);

    let registry_guard = state.graph.lock().expect("the registry is free");
    let (retire_started, retire_starting) = mpsc::channel();

    let retiring_state = &state;
    let retiring_crumbs = &crumbs_state;
    let result = std::thread::scope(|scope| {
        let retiring = scope.spawn(move || {
            retire_started
                .send(())
                .expect("the test thread waits for this");
            retire(retiring_state, retiring_crumbs, &NoWindowHost)
        });

        retire_starting.recv().expect("the retire thread starts");
        std::thread::sleep(CONTENTION_WINDOW);

        assert!(
            slot_holds_an_engine(&state),
            "a retire that takes the handle without the registry lets a batch boot a replacement into the slot it is about to drain"
        );
        assert_eq!(
            state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .len(),
            1,
            "the drain must wait too: a batch holding the registry is mapping devices onto these records"
        );

        drop(registry_guard);
        retiring.join().expect("the retire thread finishes")
    });

    assert_eq!(
        result.outcome,
        RetireOutcome::Retired,
        "releasing the registry is what lets the retire through, so it must have run"
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
}

/// The plugin-runtime gate is what keeps the retire out of a runtime a
/// load or an unload is inside. The quit cascade takes it exclusively, and
/// so does an unload of every instance; this thread stands in for one of
/// them, holding the gate in that same mode while the retire runs on its
/// own thread and must get no further than the gate until this thread lets
/// go.
#[test]
fn a_retire_takes_nothing_while_a_load_or_unload_holds_the_gate() {
    let state = AppState::default();
    let crumbs_state = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(
        &state,
        "engine-instance",
        engine_owned_runtime("Retire Fixture"),
    );
    stall_the_engine_in_the_slot(&state);

    let gate_guard = hold_plugin_runtime_gate_exclusively();
    let (retire_started, retire_starting) = mpsc::channel();

    let retiring_state = &state;
    let retiring_crumbs = &crumbs_state;
    let result = std::thread::scope(|scope| {
        let retiring = scope.spawn(move || {
            retire_started
                .send(())
                .expect("the test thread waits for this");
            retire(retiring_state, retiring_crumbs, &NoWindowHost)
        });

        retire_starting.recv().expect("the retire thread starts");
        std::thread::sleep(CONTENTION_WINDOW);

        assert!(
            slot_holds_an_engine(&state),
            "a retire that skips the gate empties the slot while a load or unload is still working on this engine's runtimes"
        );
        assert_eq!(
            state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .len(),
            1,
            "the records must wait too: an unload holding the gate is inside one of these very runtimes"
        );

        drop(gate_guard);
        retiring.join().expect("the retire thread finishes")
    });

    assert_eq!(
        result.outcome,
        RetireOutcome::Retired,
        "releasing the gate is what lets the retire through, so it must have run"
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
}

/// What a retire in the middle of its plugin loop looks like from outside,
/// which is where both of this test's claims are read.
///
/// One arrangement produces both: a background thread holds the drained
/// instance's non-RT control lock, so the retire reaches
/// [`close_editor_before_retiring`](super::super::close_editor_before_retiring) and parks there with the rest of its
/// loop still to run. That is the moment the retire is at its most
/// exposed, and while it lasts —
///
/// - the intent to process is already withdrawn, because the withdrawal
///   runs under the take rather than after the editor close. A control path
///   that cloned this runtime's `Arc` out of `engine_plugins` before the
///   drain still holds it, and the withdrawn lifecycle is the only thing
///   that refuses its next `with_control`;
/// - neither the registry nor the plugin-runtime gate is held, so a batch,
///   a load or an unload runs beside a retire that is waiting on
///   third-party code of unbounded length rather than behind it.
///
/// The gate is process-global, so this test takes the serial lock: probing
/// it as a writer would otherwise turn a co-scheduled attach into an empty
/// answer.
#[test]
fn a_retire_holds_no_guard_while_a_plugin_call_waits() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let crumbs_state = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    let runtime = engine_owned_runtime("Retire Fixture");
    // The clone a control path takes: out of `engine_plugins` before the
    // drain, and worked on with that map's lock released, exactly as
    // `open_plugin_gui` does it.
    let observed = Arc::clone(&runtime);
    let holding = Arc::clone(&runtime);
    insert_engine_owned_plugin(&state, "engine-instance", runtime);
    stall_the_engine_in_the_slot(&state);

    let retiring_state = &state;
    let retiring_crumbs = &crumbs_state;
    let result = std::thread::scope(|scope| {
        // Both channels are owned by this closure, so a failing assertion
        // below drops the release end while it unwinds: the hold then ends
        // on its own, the retire it was parking finishes, and the scope
        // joins. Owned by the test's own frame they would outlive the
        // unwind, and a red assertion would hang instead of reporting.
        let (control_held, control_holding) = mpsc::channel();
        let (release_control, control_released) = mpsc::channel::<()>();

        scope.spawn(move || {
            holding
                .with_unload_control(CONTROL_HOLD_TIMEOUT, |_| {
                    control_held
                        .send(())
                        .expect("the test thread waits for this");
                    control_released
                        .recv()
                        .expect("the test thread releases this hold");
                    Ok::<_, String>(())
                })
                .expect("the control hold takes the seam it is standing in for")
        });
        control_holding
            .recv()
            .expect("the control lock is held before the retire is let at it");

        let retiring = scope.spawn(move || retire(retiring_state, retiring_crumbs, &NoWindowHost));

        let withdrawn_by = Instant::now() + WITHDRAWAL_DEADLINE;
        while observed.processing_gate().wants_processing() {
            assert!(
                Instant::now() < withdrawn_by,
                "the retire is parked in its editor close and has still not withdrawn: a withdrawal left until after that close admits control to a runtime already on its way out"
            );
            std::thread::sleep(POLL_INTERVAL);
        }
        let registry_free_by = Instant::now() + REGISTRY_DEADLINE;
        while state.graph.try_lock().is_err() {
            assert!(
                Instant::now() < registry_free_by,
                "the registry held across a plugin call parks every batch, `create_crumbs` and `set_transport_maps` behind third-party code of unbounded length"
            );
            std::thread::sleep(POLL_INTERVAL);
        }
        // Asked repeatedly, because this gate is process-global and any
        // other test's own load, unload or retire may hold it in read mode
        // as this one asks. What the claim needs is that the gate becomes
        // takeable while the plugin call is still parked, and a retire
        // holding it across that call never lets go of it at all.
        let takeable_by = Instant::now() + GATE_DEADLINE;
        while try_hold_plugin_runtime_gate_exclusively().is_none() {
            assert!(
                Instant::now() < takeable_by,
                "the gate held across a plugin call parks the quit cascade's writer, and the fair gate then parks every reader queued behind it"
            );
            std::thread::sleep(POLL_INTERVAL);
        }

        release_control
            .send(())
            .expect("the control hold is still waiting");
        retiring.join().expect("the retire thread finishes")
    });

    assert_eq!(
        result.outcome,
        RetireOutcome::Retired,
        "the retire runs to completion once the control lock it was waiting on is free"
    );
    assert!(!slot_holds_an_engine(&state));
    assert_eq!(
        observed
            .ensure_public_control_allowed()
            .expect_err("a retired runtime admits no public control")
            .to_string(),
        "Engine-owned plugin instance 'Retire Fixture' has been retired",
        "the loop still closes the lifecycle, and the withdrawal moving earlier must not leave it merely unloading"
    );
}
