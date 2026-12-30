use super::support::handle_with_live_diagnostics_input;
use super::support::OverwritingPlugin;

use super::*;

/// A collision the ledger counted must give its slot back. The callback
/// refuses a colliding id before the table takes the instance and returns
/// the carried instance through the retirement channel, so no retirement
/// the handle sends will ever name it: without a route back from the
/// callback the counted slot was permanent, the ledger over-counted
/// forever, and the shared-table ceiling ratcheted down one registration
/// per collision.
#[test]
fn a_refused_collision_returns_its_ledger_slot_on_the_next_observation() {
    let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(16);
    let (retired_tx, _retired_rx) = RingBuffer::new(16);
    let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
        command_rx,
        retired_tx,
        48_000.0,
        diagnostics_tx,
    );

    engine.add_effect(7, "knead").expect("the device registers");
    scheduler.update_graph();
    assert_eq!(engine.registered_effect_count(), 1);

    // A second producer names the same id. The ledger counts the
    // registration — it is a prediction, and the callback has not yet
    // answered — and the callback refuses it before the table moves.
    engine
        .add_plugin_with_id(7, Box::new(OverwritingPlugin))
        .expect("the colliding registration crosses the ring");
    assert_eq!(
        engine.registered_effect_count(),
        2,
        "before the callback answers, the prediction stands"
    );
    scheduler.update_graph();
    assert_eq!(
        scheduler.effect_table_len(),
        1,
        "the colliding id took no table slot"
    );

    // The refusal record crosses as diagnostics — published the way the
    // render callback publishes it after its drain — and the handle's
    // regular diagnostics read is the observation that returns the slot.
    scheduler.publish_midi_rt_diagnostics();
    let snapshot = engine.midi_rt_diagnostics_snapshot();
    assert_eq!(snapshot.effect_id_collisions, 1);
    assert_eq!(
        engine.registered_effect_count(),
        scheduler.effect_table_len(),
        "the refused registration's slot returns on observation"
    );

    // The returned slot is real headroom again, not just a lower number.
    engine
        .add_plugin_with_id(8, Box::new(OverwritingPlugin))
        .expect("the freed slot admits a fresh registration");
    scheduler.update_graph();
    assert_eq!(scheduler.effect_table_len(), 2);
}

/// A note-sink built-in refused onto the master chain must give its
/// ledger slot back too, on the same seam a collision does: a raw
/// `AddEffect` pushed through `push`/`send_graph_batch` (bypassing
/// [`crate::EngineHandle::add_effect`]'s own control-side refusal, as a
/// producer sending a `GraphCommand` batch directly would) still counts
/// against the ledger as a prediction, and the callback refuses it after
/// the fact — so without a route back the counted slot would be
/// permanent.
#[test]
fn a_refused_master_chain_sink_returns_its_ledger_slot_on_the_next_observation() {
    let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(16);
    let (retired_tx, _retired_rx) = RingBuffer::new(16);
    let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
        command_rx,
        retired_tx,
        48_000.0,
        diagnostics_tx,
    );

    let before = engine.registered_effect_count();
    engine
        .push(GraphCommand::AddEffect(
            7,
            PluginCore::builtin(BuiltinEffectType::Fermenter, 48_000.0).unwrap(),
            Some(MidiNoteStore::new()),
        ))
        .expect("the raw registration crosses the ring");
    assert_eq!(
        engine.registered_effect_count(),
        before + 1,
        "before the callback answers, the prediction stands"
    );
    scheduler.update_graph();
    assert_eq!(
        scheduler.effect_table_len(),
        0,
        "the note-sink took no table slot"
    );

    // The refusal record crosses as diagnostics, exactly as a collision's
    // does, and the handle's regular diagnostics read is the observation
    // that returns the slot.
    scheduler.publish_midi_rt_diagnostics();
    let snapshot = engine.midi_rt_diagnostics_snapshot();
    assert_eq!(snapshot.unsupported_effect_additions, 1);
    assert_eq!(
        engine.registered_effect_count(),
        before,
        "the refused registration's slot must return to the ledger"
    );
}

/// Repeated collisions, observed round by round, leave the ledger exactly
/// on the table population the callback holds — never below it — so a
/// session of collisions cannot ratchet the shared ceiling down. That
/// ratchet is the failure mode this ledger exists to prevent, running in
/// the other direction.
#[test]
fn repeated_collisions_leave_the_ledger_on_the_table_population_it_counts() {
    let (mut engine, command_rx, diagnostics_tx) = handle_with_live_diagnostics_input(32);
    let (retired_tx, _retired_rx) = RingBuffer::new(32);
    let mut scheduler = AudioScheduler::with_midi_rt_diagnostics(
        command_rx,
        retired_tx,
        48_000.0,
        diagnostics_tx,
    );

    for id in 7..=8 {
        engine
            .add_effect(id, "knead")
            .expect("the device registers");
    }
    scheduler.update_graph();
    assert_eq!(engine.registered_effect_count(), 2);

    for _ in 0..3 {
        for id in 7..=8 {
            engine
                .add_plugin_with_id(id, Box::new(OverwritingPlugin))
                .expect("each colliding registration crosses the ring");
        }
        scheduler.update_graph();
        scheduler.publish_midi_rt_diagnostics();
        engine.midi_rt_diagnostics_snapshot();
        assert_eq!(
            engine.registered_effect_count(),
            scheduler.effect_table_len(),
            "after each round, the ledger still equals the table it counts"
        );
    }

    // The ceiling itself has not moved: the table holds two, and the
    // headroom arithmetic reads exactly those two.
    assert!(engine
        .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY - 2)
        .is_ok());
    assert!(engine
        .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY - 1)
        .is_err());
}

/// The return saturates. Every collision the callback counts was a
/// registration the ledger counted first, so a count larger than the
/// ledger cannot come from a real callback — but a wrap on a drifted
/// counter would manufacture headroom out of nothing, the one failure
/// this ledger exists to prevent. The clamp holds the ledger at zero
/// instead, and a later observation of the same cumulative count returns
/// nothing further.
#[test]
fn a_collision_count_beyond_the_ledger_clamps_at_zero() {
    let (mut engine, _command_rx, mut diagnostics_tx) = handle_with_live_diagnostics_input(16);

    engine.add_effect(7, "knead").expect("the device registers");
    assert_eq!(engine.registered_effect_count(), 1);

    let published = ActiveMidiRtDiagnosticsSnapshot {
        effect_id_collisions: u64::MAX,
        ..Default::default()
    };
    diagnostics_tx.write(published);

    engine.midi_rt_diagnostics_snapshot();
    assert_eq!(
        engine.registered_effect_count(),
        0,
        "a count the ledger cannot answer clamps at zero rather than wrapping"
    );

    // The emptied ledger is still a ledger: headroom reads zero held, not
    // a wrapped holding, and re-observing the same cumulative count
    // returns nothing further.
    assert!(engine
        .ensure_effect_table_headroom(EFFECT_TABLE_CAPACITY)
        .is_ok());
    engine.midi_rt_diagnostics_snapshot();
    assert_eq!(engine.registered_effect_count(), 0);
}
