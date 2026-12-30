use std::sync::Arc;

use daw_engine::engine_events::StreamErrorKind;
use serde_json::{json, Value};

use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::engine_lifecycle::retire_native_engine;
use crate::commands::graph::apply_graph_commands;
use crate::host::plugin_window::NoWindowHost;

use super::*;

const STRIP: &str = "punch-track";

fn one_strip_batch() -> Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip",
            "trackId": STRIP,
            "name": "Punch",
            "state": {
                "gain": 1.0,
                "pan": 0,
                "muted": false,
                "soloGated": false,
                "vcaMultiplier": 1,
            },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true,
        }],
    })
}

fn parked_transport_batch() -> Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "set-transport",
            "playing": false,
            "positionSeconds": 0,
        }],
    })
}

/// Fill the slot with a capture engine, which keeps the lazy bootstrap in
/// `apply_graph_commands` from opening a real device. The command ring's
/// consumer is returned so the ring stays live for the test's length.
fn boot_capture_engine(state: &AppState) -> rtrb::Consumer<daw_engine::scheduler::GraphCommand> {
    let (engine, commands, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    commands
}

fn apply(state: &AppState, batch: Value) {
    let result = block_on_test(apply_graph_commands(batch, state, &CrumbsState::default()))
        .expect("the batch resolves");
    assert_eq!(result["application"], "applied", "{result}");
}

fn armed_target(state: &AppState) -> Option<usize> {
    state
        .engine
        .lock()
        .expect("the engine slot is readable")
        .as_ref()
        .expect("an engine is running")
        .retrospective_capture_target()
}

fn resolved_native_id(state: &AppState) -> usize {
    state
        .graph
        .lock()
        .expect("the registry is readable")
        .track_native_id(STRIP)
        .expect("the batch registered the strip")
}

fn recorded(state: &AppState) -> Option<DesiredRetrospectiveArm> {
    state
        .retrospective_arm
        .lock()
        .expect("the recorded arm is readable")
        .clone()
}

fn retire_stalled_engine(state: &AppState) {
    state
        .engine
        .lock()
        .expect("the engine slot is readable")
        .as_ref()
        .expect("an engine is running")
        .mark_render_stalled(Some(StreamErrorKind::DeviceChanged));
    block_on_test(retire_native_engine(
        state,
        &CrumbsState::default(),
        &NoWindowHost,
    ));
    assert!(state.engine.lock().expect("engine lock").is_none());
}

#[test]
fn an_arm_with_no_engine_running_answers_ok_and_is_recorded() {
    let state = AppState::default();

    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("an arm before the first play is not an error");

    assert_eq!(
        recorded(&state),
        Some(DesiredRetrospectiveArm {
            track_id: STRIP.to_string(),
            channels: 2,
        })
    );
}

#[test]
fn the_first_batch_on_an_engine_started_after_the_arm_arms_it() {
    let state = AppState::default();
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm is recorded");
    let _commands = boot_capture_engine(&state);

    apply(&state, one_strip_batch());

    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
}

#[test]
fn a_rebuilt_engine_is_armed_again_by_its_first_batch() {
    let state = AppState::default();
    let _lost_commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    // Armed by the command itself, so the replacing engine below can only
    // be armed by the batch path.
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm resolves");
    assert!(armed_target(&state).is_some());

    retire_stalled_engine(&state);
    let _replacement_commands = boot_capture_engine(&state);
    assert_eq!(
        armed_target(&state),
        None,
        "the replacing engine starts disarmed"
    );
    apply(&state, one_strip_batch());

    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
    assert!(recorded(&state).is_some(), "the retire keeps the record");
}

#[test]
fn an_arm_on_a_running_engine_that_knows_the_strip_arms_at_once() {
    let state = AppState::default();
    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());

    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm resolves");

    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
}

#[test]
fn an_arm_whose_strip_is_unknown_arms_nothing_and_stays_recorded() {
    let state = AppState::default();
    let _commands = boot_capture_engine(&state);

    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("an unregistered strip is not an error");
    assert_eq!(armed_target(&state), None);
    assert!(recorded(&state).is_some());

    apply(&state, one_strip_batch());
    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
}

#[test]
fn a_disarm_with_no_engine_answers_ok_and_a_later_boot_arms_nothing() {
    let state = AppState::default();
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm is recorded");

    block_on_test(disarm_retrospective_capture(&state))
        .expect("a disarm with no engine is not an error");
    assert_eq!(recorded(&state), None);

    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    assert_eq!(armed_target(&state), None);
}

#[test]
fn a_disarm_disarms_the_running_engine() {
    let state = AppState::default();
    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm resolves");

    block_on_test(disarm_retrospective_capture(&state)).expect("the disarm resolves");

    assert_eq!(armed_target(&state), None);
    assert_eq!(recorded(&state), None);
    apply(&state, parked_transport_batch());
    assert_eq!(
        armed_target(&state),
        None,
        "a later batch cannot reacquire the arm"
    );

    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("a fresh arm after release resolves");
    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
    block_on_test(disarm_retrospective_capture(&state)).expect("the fresh arm releases");
    assert_eq!(armed_target(&state), None);
    assert_eq!(recorded(&state), None);
}

#[test]
fn a_disarm_during_a_take_clears_the_arm_without_reapplying_it() {
    let state = AppState::default();
    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .register_capture_consumer(7)
        .expect("the take holds input");
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm shares the take's input");

    block_on_test(disarm_retrospective_capture(&state)).expect("the disarm resolves");

    assert_eq!(recorded(&state), None);
    assert_eq!(armed_target(&state), None);
    apply(&state, parked_transport_batch());
    assert_eq!(armed_target(&state), None);
    state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .unregister_capture_consumer(7)
        .expect("the take releases its own holder");
}

#[test]
fn an_arm_blocked_behind_a_batch_never_lands_after_a_successor_session_began() {
    // The issue's command-level reproduction (#4752): an arm parked behind
    // a held lock while the main process begins the successor session and
    // its startup disarm completes. The test holds the graph registry —
    // the arm's first lock — so the arm stamps its pre-bump session and
    // parks where the disarm never reaches (disarm takes engine → record
    // only). The disarm therefore completes while the arm is still parked,
    // and only the release after it lets the arm reach the gate: without
    // the gate the arm would land behind the disarm and re-record what the
    // disarm cleared, reddening the final assertions. Parking on the
    // engine lock cannot do this — the parked arm wins that mutex and
    // lands before the disarm runs, so a gate-less build stays green.
    let state = Arc::new(AppState::default());
    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the old session already owns an arm");
    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));

    let held_graph = state
        .graph
        .lock()
        .expect("the test holds the graph registry");

    let (arm_began, arm_began_rx) = std::sync::mpsc::channel();
    let arm_state = Arc::clone(&state);
    let arm = std::thread::spawn(move || {
        // The runtime is built before the handshake so that, after the
        // send, only a straight-line nanosecond-scale stretch separates
        // the handshake from the command's generation stamp; the runtime
        // `block_on_test` would build per call is work enough for the
        // main thread's bump to systematically win that race.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime should build");
        let observed = arm_state.session_generation();
        arm_began
            .send(observed)
            .expect("the test still waits on the arm's handshake");
        runtime.block_on(async {
            arm_retrospective_capture(STRIP.to_string(), 2, &arm_state)
                .await
                .expect("a refused arm is not an error")
        })
    });

    // The stamp is the command's first act and nothing observable sits
    // between it and the held graph registry, so the handshake — which
    // proves the arm thread has begun — plus this pause give the arm's
    // straight-line path to the stamp overwhelming room: the bump below
    // cannot outrun it even on a loaded scheduler. A flip would land the
    // arm as the new session's own and fail this test loudly, never
    // silently.
    let arm_generation = arm_began_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the arm thread begins and reads its session");
    assert_eq!(
        arm_generation,
        state.session_generation(),
        "the arm read the pre-bump generation"
    );
    std::thread::sleep(std::time::Duration::from_millis(50));

    state.begin_renderer_session();
    block_on_test(disarm_retrospective_capture(&state)).expect("the startup disarm resolves");

    drop(held_graph);
    arm.join().expect("the blocked arm thread finishes");

    assert_eq!(
        recorded(&state),
        None,
        "the dead session's arm stays refused"
    );
    assert_eq!(armed_target(&state), None);
}

#[test]
fn an_arm_from_the_session_that_is_current_still_lands() {
    // The gate refuses only arms a begun session superseded mid-flight: an
    // arm issued after the bump is the new session's own and lands as
    // before.
    let state = AppState::default();
    let _commands = boot_capture_engine(&state);
    apply(&state, one_strip_batch());
    state.begin_renderer_session();

    block_on_test(arm_retrospective_capture(STRIP.to_string(), 2, &state))
        .expect("the arm resolves");

    assert_eq!(armed_target(&state), Some(resolved_native_id(&state)));
    assert_eq!(
        recorded(&state),
        Some(DesiredRetrospectiveArm {
            track_id: STRIP.to_string(),
            channels: 2,
        })
    );
}

#[test]
fn an_unsupported_channel_count_is_refused_before_anything_is_recorded() {
    for channels in [0, 3, u32::MAX] {
        let state = AppState::default();
        let _commands = boot_capture_engine(&state);
        apply(&state, one_strip_batch());

        let refused = block_on_test(arm_retrospective_capture(
            STRIP.to_string(),
            channels,
            &state,
        ));

        assert_eq!(
            refused,
            Err(format!(
                "arm-retrospective-capture: {channels} channels is outside the supported \
                 range 1..=2"
            )),
            "{channels} channels must be refused"
        );
        assert_eq!(recorded(&state), None);
        assert_eq!(armed_target(&state), None);
    }
}

fn arm(channels: usize) -> DesiredRetrospectiveArm {
    DesiredRetrospectiveArm {
        track_id: STRIP.to_string(),
        channels,
    }
}

#[test]
fn the_owed_arm_follows_the_resolved_id_and_never_rearms_a_matching_engine() {
    type OwedArmCase = (
        Option<DesiredRetrospectiveArm>,
        Option<usize>,
        Option<usize>,
        Option<(usize, usize)>,
    );
    let cases: [OwedArmCase; 8] = [
        // Nothing recorded owes nothing, whatever the engine holds.
        (None, None, None, None),
        (None, Some(4), None, None),
        (None, Some(4), Some(4), None),
        // A recorded strip the registry does not know arms nothing.
        (Some(arm(2)), None, None, None),
        (Some(arm(2)), None, Some(4), None),
        // A fresh or rebuilt engine is armed on the resolved id.
        (Some(arm(2)), Some(4), None, Some((4, 2))),
        // A strip re-registered under a new native id moves the arm.
        (Some(arm(1)), Some(5), Some(4), Some((5, 1))),
        // An engine already armed on the resolved id is left alone.
        (Some(arm(2)), Some(4), Some(4), None),
    ];

    for (desired, resolved, armed, expected) in cases {
        assert_eq!(
            retrospective_arm_owed(desired.as_ref(), resolved, armed),
            expected,
            "desired {desired:?}, resolved {resolved:?}, armed {armed:?}"
        );
    }
}
