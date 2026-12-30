use std::sync::mpsc;

use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::state::{locked_or_poisoned, AppState};

use super::super::{drain_the_lost_engine, DrainedEngine};

#[test]
fn draining_a_stalled_engine_clears_its_recovery_observer_and_stall_debt() {
    use crate::host::dormant_attach_wake::{
        note_hold_released, owe_reattach, release_counts, take_due_reattach_wake, AttachHold,
    };

    let _gate_serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).expect("fixture engine");
    engine.mark_render_stalled(None);
    let (tx, rx) = mpsc::channel();
    assert!(!engine.observe_render_recovery(move || {
        let _ = tx.send(());
    }));
    *locked_or_poisoned(&state.engine) = Some(engine);

    let before = release_counts();
    owe_reattach([AttachHold::RenderStall], before);
    take_due_reattach_wake();

    let drained = block_on_test(drain_the_lost_engine(&state, &CrumbsState::default()));
    let handle = match drained {
        DrainedEngine::Drained { handle, .. } => handle,
        DrainedEngine::NothingToRetire(outcome) => {
            panic!("expected stalled engine to drain, got {outcome:?}")
        }
    };

    handle.mark_render_recovered();
    assert!(
        rx.try_recv().is_err(),
        "draining must clear the retired handle's recovery observer"
    );

    note_hold_released(AttachHold::RenderStall);
    assert!(
        !take_due_reattach_wake(),
        "draining must clear the owed RenderStall debt"
    );
}
