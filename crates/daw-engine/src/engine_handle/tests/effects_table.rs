use super::support::drained;
use super::support::fill_with_cheap_registrations;
use super::support::knead_instance;
use super::support::OverwritingPlugin;

use super::*;

/// The scheduler holds *one* effect table and three producers fill it: the
/// project's graph devices, engine-owned plugin instances, and the crumbs
/// capture slot. A ceiling that counts one of them bounds a strict subset
/// of what the callback holds, so it lets the other two straight past —
/// and the audio thread's own refusal is a counter it cannot hand back to
/// the caller who asked, so a plugin refused there still loads, still
/// opens its editor, still moves its knobs, and passes dry audio forever
/// with nothing anywhere saying it was refused.
///
/// Fill the table entirely, then ask for one more: the registration has
/// to fail control-side, where `load_plugin` propagates the error to the
/// user, and has to put nothing on the ring for the callback to refuse.
/// The fill's population is immaterial to the ledger, so it uses the
/// cheap plugin fill.
#[test]
fn a_plugin_past_the_shared_effect_table_is_refused_before_it_is_registered() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

    fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY);
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);

    // The pre-check a producer with state to unwind consults *before* it
    // reserves an id.
    let refused = engine
        .ensure_effect_table_headroom(1)
        .expect_err("a table filled by devices must refuse the next plugin");
    assert_eq!(refused, CommandError::EffectTableFull);
    assert!(
        refused
            .to_string()
            .contains(&EFFECT_TABLE_CAPACITY.to_string()),
        "the refusal must name the ceiling it hit, got: {refused}"
    );

    // And the ledger refuses the registration itself, so a producer that
    // never calls the pre-check still cannot get past the ceiling.
    let registration = engine
        .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
        .expect_err("the registration itself must be refused, not just the pre-check");
    assert_eq!(registration, refused);

    // Nothing of the refused plugin reached the ring: only the devices
    // are queued, so the callback has nothing to refuse silently.
    assert_eq!(
        drained(&mut command_rx),
        EFFECT_TABLE_CAPACITY,
        "a refused registration must not be pushed"
    );
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
}

/// A ceiling that never gives slots back ratchets downward over a session:
/// a user who has loaded and unloaded plugins all afternoon hits a limit
/// that is not there.
#[test]
fn retiring_a_plugin_returns_its_slot_to_the_shared_effect_table() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

    fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY - 1);
    engine
        .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
        .expect("the last slot takes the plugin");
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
    assert!(engine.ensure_effect_table_headroom(1).is_err());

    engine
        .remove_plugin(9_000)
        .expect("a retirement is never refused for capacity");
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY - 1);

    engine
        .add_hosted_plugin(9_001, Box::new(OverwritingPlugin))
        .expect("the retired slot must be available again");
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
    drained(&mut command_rx);
}

/// A graph batch is admitted against the whole table, not against the
/// devices it happens to carry: plugins loaded through a different command
/// occupy the same slots. The refusal is whole — the batch's atomicity
/// means a partial admission is not an option — so not even the fence may
/// be published.
#[test]
fn a_graph_batch_is_admitted_against_the_whole_effect_table() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

    // What matters is that the table is full, not which population
    // filled it.
    fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY);
    assert_eq!(drained(&mut command_rx), EFFECT_TABLE_CAPACITY);

    let refusal = engine
        .send_graph_batch(vec![GraphCommand::AddDetachedEffect(
            2_000_000,
            knead_instance(),
            None,
        )])
        .expect_err("a batch that cannot fit the shared table must be refused");
    assert!(
        matches!(refusal, GraphBatchError::Refused(_)),
        "the refusal must be whole, got: {refusal:?}"
    );
    assert_eq!(
        drained(&mut command_rx),
        0,
        "a refused batch must publish neither its fence nor its body"
    );
}

/// Admission walks the batch in the order the callback will apply it, so a
/// batch that retires a device before registering its replacement fits at
/// capacity while the same two commands the other way round do not. Net
/// counting would admit both and let the second one die on the callback.
#[test]
fn batch_admission_follows_the_order_the_callback_will_apply() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(EFFECT_TABLE_CAPACITY + 8).unwrap();

    fill_with_cheap_registrations(&mut engine, EFFECT_TABLE_CAPACITY - 1);
    // The retirement below has to be one the callback would really apply,
    // on both ends: `RemoveTrackDeviceRetired` frees a slot only when the
    // strip it names holds the effect it names, and the effect has to be
    // one the table really holds — the cheap fill's hosted ids never join
    // a chain, so a retirement naming one of them would free nothing on
    // the callback while the ledger still decremented, and the ordering
    // assertion would bless a stream the callback refuses. Effect 0 is
    // registered for real, then spliced onto a track, so the retirement
    // is genuine on both ends.
    engine
        .add_plugin_with_id(0, Box::new(OverwritingPlugin))
        .expect("the last slot takes the spliced effect");
    engine.add_track(1).expect("the track registers");
    engine
        .insert_track_device(
            1,
            ChainEntry {
                effect_id: 0,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the splice registers");
    assert_eq!(drained(&mut command_rx), EFFECT_TABLE_CAPACITY + 2);

    engine
        .send_graph_batch(vec![
            GraphCommand::AddDetachedEffect(2_000_000, knead_instance(), None),
            GraphCommand::RemoveTrackDeviceRetired {
                track_id: 1,
                effect_id: 0,
            },
        ])
        .expect_err("registering before the retirement lands does not fit");
    assert_eq!(drained(&mut command_rx), 0);

    engine
        .send_graph_batch(vec![
            GraphCommand::RemoveTrackDeviceRetired {
                track_id: 1,
                effect_id: 0,
            },
            GraphCommand::AddDetachedEffect(2_000_000, knead_instance(), None),
        ])
        .expect("retiring first frees the slot the registration needs");
    assert_eq!(engine.registered_effect_count(), EFFECT_TABLE_CAPACITY);
    assert_eq!(drained(&mut command_rx), 3, "the fence and both commands");
}

/// `additional` is the caller's number and the ceiling check used to add
/// it unchecked, so a release build wrapped a large request back under the
/// ceiling and granted headroom for a table that could never hold it. A
/// request that cannot even be counted is a request to refuse, in the same
/// wording every other ceiling refusal uses so the caller has one message
/// to report.
#[test]
fn a_headroom_request_too_large_to_count_is_refused() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    // Any non-zero ledger makes `effect_registrations + usize::MAX`
    // overflow rather than merely exceed the ceiling.
    engine.add_effect(0, "knead").expect("device registers");
    assert_eq!(engine.registered_effect_count(), 1);

    let refused = engine
        .ensure_effect_table_headroom(usize::MAX)
        .expect_err("a request too large to count must be refused, not wrapped");
    assert_eq!(refused, CommandError::EffectTableFull);
    assert!(
        refused
            .to_string()
            .contains(&EFFECT_TABLE_CAPACITY.to_string()),
        "the refusal must name the ceiling it hit, got: {refused}"
    );
    drained(&mut command_rx);
}

/// The ledger's whole claim is that it counts the callback's effect table.
/// Every other assertion in this module reads it against the capacity
/// constant or against itself, and the scheduler's own tests build their
/// rings by hand and never involve an `EngineHandle` — so a
/// [`GraphCommand::effect_table_delta`] arm that names the wrong sign
/// still compiles, still passes, and silently walks the ceiling away from
/// the table it bounds. Exhaustiveness makes an author write an arm; only
/// this comparison makes them write the right one.
///
/// The stream carries one of everything the classification has to tell
/// apart: registrations, placements that move an effect without
/// registering one, the whole detach-and-release vocabulary — a chain
/// removal and a strip removal on both the track and the bus side, each
/// leaving the effect registered — and retirements that really free a slot
/// because the strips they name really hold the effects they name.
#[test]
fn the_ledger_matches_the_scheduler_effect_table_it_counts() {
    let (mut engine, command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();
    let (retired_tx, _retired_rx) = RingBuffer::new(64);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    engine.add_track(1).expect("the track registers");
    engine.add_bus(50).expect("the bus registers");
    // Two strips that exist to be removed with a device still on them.
    engine.add_track(2).expect("the track registers");
    engine.add_bus(51).expect("the bus registers");

    // Seven registrations: six built-in devices and one hosted plugin,
    // which take their slots from the same table.
    for id in 7..=12 {
        engine.add_effect(id, "knead").expect("device registers");
    }
    engine
        .add_hosted_plugin(9_000, Box::new(OverwritingPlugin))
        .expect("the plugin registers");

    // Placements. A splice moves an effect between chains; it registers
    // nothing, so it must move neither count.
    for (index, effect_id) in (7..=9usize).enumerate() {
        engine
            .insert_track_device(
                1,
                ChainEntry {
                    effect_id,
                    kind: DeviceKind::Effect,
                },
                index,
            )
            .expect("the track splice registers");
    }
    engine
        .insert_bus_device(
            50,
            ChainEntry {
                effect_id: 10,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the bus splice registers");
    engine
        .insert_track_device(
            2,
            ChainEntry {
                effect_id: 11,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the track splice registers");
    engine
        .insert_bus_device(
            51,
            ChainEntry {
                effect_id: 12,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the bus splice registers");

    // The detach-and-release vocabulary, constructed directly: the graph
    // layer never sends these plain forms — its remove-device retires in
    // one command, because a removal followed by a retirement would run
    // the device over the master mix for the blocks in between. Each
    // leaves its effect registered — returned to the master chain, or
    // detached off a strip that no longer exists — so each must move
    // neither count.
    engine
        .remove_bus_device(50, 10)
        .expect("the bus chain removal registers");
    engine.remove_track(2).expect("the track removal registers");
    engine.remove_bus(51).expect("the bus removal registers");

    scheduler.update_graph();

    assert!(
        scheduler.timeline().track(2).is_none() && scheduler.timeline().bus(51).is_none(),
        "the strip removals must have applied, or the counts below observe nothing"
    );
    assert!(
        scheduler
            .timeline()
            .bus(50)
            .expect("the bus applied")
            .device_chain()
            .is_empty(),
        "the bus chain removal must have applied"
    );
    assert_eq!(
        scheduler.effect_table_len(),
        7,
        "a bus chain removal and two strip removals must free no slot"
    );
    assert_eq!(
        engine.registered_effect_count(),
        7,
        "the ledger must read all three removals as neutral"
    );

    // Effect 10 goes back onto the bus it was taken from, so the
    // retirement below lands on a strip that really holds it.
    engine
        .insert_bus_device(
            50,
            ChainEntry {
                effect_id: 10,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the bus splice registers");

    // Two chain removals that keep the effect registered: it returns to
    // the master insert chain rather than leaving the table.
    engine
        .remove_track_device(1, 8)
        .expect("the chain removal registers");
    engine
        .remove_track_device(1, 9)
        .expect("the chain removal registers");

    // Two retirements that really free their slots.
    engine
        .send_graph_batch(vec![
            GraphCommand::RemoveTrackDeviceRetired {
                track_id: 1,
                effect_id: 7,
            },
            GraphCommand::RemoveBusDeviceRetired {
                bus_id: 50,
                effect_id: 10,
            },
        ])
        .expect("two retirements against a table with room must be admitted");

    scheduler.update_graph();

    // The two retirements landed on strips that held them, so the table
    // really did give two slots back — without which the equality below
    // could hold on a stream the callback ignored.
    assert_eq!(
        scheduler.effect_table_len(),
        5,
        "the retirements must free exactly the two slots they named"
    );
    assert!(
        scheduler
            .timeline()
            .track(1)
            .expect("the track applied")
            .device_chain()
            .is_empty(),
        "both chain removals and the track retirement must have applied"
    );
    assert!(scheduler
        .timeline()
        .bus(50)
        .expect("the bus applied")
        .device_chain()
        .is_empty());

    assert_eq!(
        engine.registered_effect_count(),
        scheduler.effect_table_len(),
        "the control-side ledger must equal the table it claims to count"
    );
}
