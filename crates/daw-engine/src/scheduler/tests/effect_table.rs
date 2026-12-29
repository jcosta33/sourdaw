//! Scheduler tests for this subject.

// @generated-imports-begin
use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::table::IdSlotIndex;
use crate::scheduler::effects::table::CRUMBS_CAPTURE_RESERVE;
use crate::scheduler::effects::table::EFFECT_TABLE_CAPACITY;
use crate::scheduler::effects::table::HOSTED_PLUGIN_RESERVE;
use crate::scheduler::effects::table::TIMELINE_CHAIN_SLOT_BUDGET;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::tests::support::*;
use crate::timeline::MAX_BUS_DEVICES;
use crate::timeline::MAX_TIMELINE_BUSES;
use crate::timeline::MAX_TIMELINE_TRACKS;
use crate::timeline::MAX_TRACK_DEVICES;
// @generated-imports-end

/// The capacity is a sum of the populations that fill the table, not a
/// number: raise a timeline limit or a reserve and the table must follow,
/// or a project the product admits silently overflows the ceiling again —
/// the flat 128 this replaced was exactly that drift. The arithmetic is
/// written raw here, not through the budget constant, so editing a
/// timeline limit without resizing the table fails this test rather than
/// the user's session.
#[test]
fn the_effect_table_capacity_is_the_sum_of_the_populations_it_holds() {
    assert_eq!(
        TIMELINE_CHAIN_SLOT_BUDGET,
        MAX_TIMELINE_TRACKS * MAX_TRACK_DEVICES + MAX_TIMELINE_BUSES * MAX_BUS_DEVICES
    );
    assert_eq!(
        EFFECT_TABLE_CAPACITY,
        MAX_TIMELINE_TRACKS * MAX_TRACK_DEVICES
            + MAX_TIMELINE_BUSES * MAX_BUS_DEVICES
            + HOSTED_PLUGIN_RESERVE
            + CRUMBS_CAPTURE_RESERVE
    );
}

/// The id index and the table must agree through a swap-remove: the entry
/// that moved from the tail into the vacated slot resolves at its new
/// slot, and the removed id resolves nowhere — not through a stale bucket
/// and not after a later registration reuses the id. This pins the
/// structure an O(n) per-lookup regression would have to break: every
/// assertion reads the index and the table together.
#[test]
fn an_id_index_lookup_resolves_the_swapped_entry_at_its_new_slot() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    for id in [10, 11, 12] {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
        scheduler.update_graph();
    }
    assert_eq!(scheduler.effect_index.lookup(10), Some(0));
    assert_eq!(scheduler.effect_index.lookup(11), Some(1));
    assert_eq!(scheduler.effect_index.lookup(12), Some(2));

    // Remove the middle entry: the tail swaps into slot 1.
    command_tx.push(GraphCommand::RemovePlugin(11)).unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.effects.len(), 2);
    assert_eq!(scheduler.effects[1].id, 12, "the tail swaps into the hole");
    assert_eq!(
        scheduler.effect_index.lookup(12),
        Some(1),
        "the moved entry must resolve at its new slot"
    );
    assert_eq!(scheduler.effect_index.lookup(10), Some(0));
    assert_eq!(
        scheduler.effect_index.lookup(11),
        None,
        "a removed id must not resolve through the shifted cluster"
    );

    // A later registration under the removed id is a fresh mapping at the
    // table's tail, not a resurrection of the stale bucket.
    command_tx
        .push(GraphCommand::AddPlugin(
            11,
            Box::new(FakeNativePlugin { value: 0.0 }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    assert_eq!(scheduler.effect_index.lookup(11), Some(2));
    assert_eq!(scheduler.effects[2].id, 11);
}

#[test]
fn radix_deletion_prunes_and_reuses_nodes_without_stale_aliases() {
    let mut index = IdSlotIndex::reserved(4);
    for (slot, id) in [0usize, usize::MAX, 1 << (usize::BITS - 1), 17]
        .into_iter()
        .enumerate()
    {
        assert!(index.insert(id, slot));
    }
    let allocated = index.nodes.len();
    assert_eq!(index.delete(usize::MAX), Some(1));
    assert_eq!(index.lookup(usize::MAX), None);
    assert_eq!(index.lookup(0), Some(0));
    assert_eq!(index.lookup(1 << (usize::BITS - 1)), Some(2));
    assert!(index.insert(usize::MAX - 1, 1));
    assert_eq!(index.lookup(usize::MAX - 1), Some(1));
    assert_eq!(index.nodes.len(), allocated, "pruned nodes must be reused");
    assert!(
        !index.insert(usize::MAX - 1, 3),
        "a duplicate cannot alias a slot"
    );
    assert_eq!(
        index.lookup(usize::MAX - 1),
        Some(1),
        "a rejected duplicate must leave the original slot mapping intact"
    );
}

/// A reservation sized for one id holds one full path. A second id that
/// diverges at the root, or one sharing all but its last bit, needs nodes
/// the reservation does not have: the insert is refused without growing
/// the storage (which would allocate on the callback) and without leaving
/// a partial path behind, and deleting the survivor returns its nodes.
#[test]
fn radix_insert_past_the_reservation_is_refused_without_growing() {
    let mut index = IdSlotIndex::reserved(1);
    assert!(index.insert(0, 7));
    let capacity = index.nodes.capacity();
    let len = index.nodes.len();

    let (root_divergent, last_bit_divergent) =
        assert_no_alloc::assert_no_alloc(|| (index.insert(usize::MAX, 8), index.insert(1, 9)));

    assert!(
        !root_divergent,
        "an id needing a fresh root branch must be refused"
    );
    assert!(
        !last_bit_divergent,
        "an id needing one fresh node must be refused"
    );
    assert_eq!(
        index.nodes.capacity(),
        capacity,
        "the reservation must not grow"
    );
    assert_eq!(
        index.nodes.len(),
        len,
        "a refusal must leave no partial path"
    );
    assert_eq!(index.lookup(usize::MAX), None);
    assert_eq!(index.lookup(1), None);
    assert_eq!(index.lookup(0), Some(7));

    assert_eq!(index.delete(0), Some(7));
    assert!(
        index.insert(usize::MAX, 8),
        "the survivor's pruned nodes must make room again"
    );
    assert_eq!(index.lookup(usize::MAX), Some(8));
    assert_eq!(index.nodes.capacity(), capacity);
}

#[test]
fn the_id_index_survives_remove_and_re_register_churn() {
    fn add(
        command_tx: &mut rtrb::Producer<GraphCommand>,
        scheduler: &mut AudioScheduler,
        id: usize,
    ) {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
        scheduler.update_graph();
    }

    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    for id in 0..512 {
        add(&mut command_tx, &mut scheduler, id + 5_000);
    }
    // The retirement ring is small and each removal hands one object off,
    // so the reclaimer role is played inline: drain after every step, as
    // the real reclaimer does, or retirement backpressure suspends the
    // drain and the command ring fills.
    for id in (0..512).step_by(2) {
        command_tx
            .push(GraphCommand::RemovePlugin(id + 5_000))
            .unwrap();
        scheduler.update_graph();
        while retired_rx.pop().is_ok() {}
    }
    for id in 0..256 {
        add(&mut command_tx, &mut scheduler, id + 7_000);
    }

    assert_eq!(scheduler.effects.len(), 512);

    for id in 0..512 {
        let mapped = scheduler.effect_index.lookup(id + 5_000);
        if id % 2 == 0 {
            assert_eq!(
                mapped,
                None,
                "removed id {} must stay unmapped after the churn",
                id + 5_000
            );
        } else {
            let slot = mapped.expect("a live id must resolve after the churn");
            assert_eq!(
                scheduler.effects[slot].id,
                id + 5_000,
                "a live id must resolve at the slot holding it"
            );
        }
    }
    for id in 0..256 {
        let slot = scheduler
            .effect_index
            .lookup(id + 7_000)
            .expect("a re-registered id must resolve");
        assert_eq!(scheduler.effects[slot].id, id + 7_000);
    }
    // Table and index agree slot for slot, and each live id names exactly
    // one slot.
    let mut seen = std::collections::HashSet::new();
    for (slot, effect) in scheduler.effects.iter().enumerate() {
        assert_eq!(scheduler.effect_index.lookup(effect.id), Some(slot));
        assert!(
            seen.insert(effect.id),
            "each live id must occupy exactly one slot"
        );
    }
}

/// A built-in add past the table's capacity is refused rather than grown,
/// and the instance the command carried is handed off rather than freed
/// on the callback: it exists from the control-side push, so a refusal
/// must retire it exactly as `AddPlugin`'s refusal retires its carried
/// plugin.
#[test]
fn an_effect_past_the_tables_capacity_is_refused_rather_than_grown() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    // The fill is `AddPlugin` boxes — one small allocation each — so a
    // capacity-sized fill stays cheap; a `KneadEngine` per slot would be
    // half a megabyte of buffers times thousands of slots. The ceiling
    // counts registrations, not kinds.
    for id in 0..EFFECT_TABLE_CAPACITY {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
        scheduler.update_graph();
    }
    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);

    // Growing the vector would have called the allocator inside the audio
    // deadline. A counted refusal is the alternative, not an option.
    command_tx
        .push(GraphCommand::AddEffect(
            EFFECT_TABLE_CAPACITY,
            knead_instance(),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.effects.capacity(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
    // The refused built-in arrived carrying its instance, so the refusal
    // hands that instance off — dropping it here would free the engine's
    // buffers on the callback (ADR 0020).
    assert!(retired_rx
        .pop()
        .expect("the refused built-in must hand its carried instance off")
        .effect
        .is_some());

    // The same full table refuses a native plugin on its own arm.
    command_tx
        .push(GraphCommand::AddPlugin(
            EFFECT_TABLE_CAPACITY + 1,
            Box::new(FakeNativePlugin { value: 0.25 }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 2);
    assert!(retired_rx
        .pop()
        .expect("the refused plugin must be handed off")
        .effect
        .is_some());
}

/// The id index is reserved for every id the table admits, so it running
/// out below the table's ceiling is a broken invariant — and still a
/// counted refusal, never an effect pushed where no id lookup can reach it.
/// The index is swapped for an exhausted one by hand, the only way to
/// stand in for the invariant breaking.
#[test]
fn an_effect_the_id_index_cannot_map_is_refused_and_retired() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    scheduler.effect_index = IdSlotIndex::reserved(0);

    command_tx
        .push(GraphCommand::AddPlugin(
            3,
            Box::new(FakeNativePlugin { value: 0.0 }),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddEffect(4, knead_instance(), None))
        .unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

    assert!(
        scheduler.effects.is_empty(),
        "no unmapped effect may land in the table"
    );
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 2);
    for _ in 0..2 {
        assert!(retired_rx
            .pop()
            .expect("each refused registration must hand its effect off")
            .effect
            .is_some());
    }
}

/// The id-collision refusal retires the carried instance on the same
/// contract as the capacity refusal: a built-in crosses the ring already
/// built, so refusing it leaves an instance in hand whose buffers must
/// be freed off the callback, and whose engine must not displace the
/// live effect holding the id.
#[test]
fn a_colliding_builtin_add_retires_its_carried_instance_without_inserting() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), 1);

    command_tx
        .push(GraphCommand::AddDetachedEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.effects.len(), 1);
    assert_eq!(
        scheduler.effects[0].placement,
        EffectPlacement::MasterChain,
        "the living effect must not be displaced by the refused one"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .effect_id_collisions,
        1
    );
    assert!(retired_rx
        .pop()
        .expect("the refused built-in must hand its carried instance off")
        .effect
        .is_some());
}

/// A built-in that sounds notes is refused onto the master chain: the
/// master insert chain runs effects only, and an instrument body under
/// its dry-line contract would shift the chain signal by its declared
/// latency on every bypass toggle instead of being summed in place. The
/// refusal is counted on `unsupported_effect_additions` and retires the
/// whole effect exactly as `add_builtin_effect`'s own refusals do (ADR
/// 0020). A plain effect like Knead still lands, so the last assertion
/// proves the refusal is the note-sink and not `AddEffect` itself.
#[test]
fn a_note_sink_built_in_is_refused_onto_the_master_chain() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();

    command_tx
        .push(GraphCommand::AddEffect(
            7,
            PluginCore::builtin(BuiltinEffectType::Fermenter, 48_000.0).unwrap(),
            Some(MidiNoteStore::new()),
        ))
        .unwrap();
    scheduler.update_graph();

    assert!(
        !scheduler.effect_id_exists(7),
        "a note-sink built-in must not land on the master chain"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unsupported_effect_additions,
        1
    );
    let retired = retired_rx
        .pop()
        .expect("the refused instrument must hand its carried instance off");
    let retired_effect = retired
        .effect
        .as_ref()
        .expect("the refusal retires an effect");
    assert_eq!(
        retired_effect.id, 7,
        "the retired effect must be the one the refused command carried"
    );
    assert!(
        retired_effect.midi_notes.is_some(),
        "the note store must cross the retirement channel with its effect, not drop on the \
         refusal callback"
    );

    command_tx
        .push(GraphCommand::AddEffect(
            9,
            PluginCore::builtin(BuiltinEffectType::GrandBoule, 48_000.0).unwrap(),
            Some(MidiNoteStore::new()),
        ))
        .unwrap();
    scheduler.update_graph();

    assert!(
        !scheduler.effect_id_exists(9),
        "Grand Boule sounds notes too, and is refused the same way"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unsupported_effect_additions,
        2
    );
    retired_rx
        .pop()
        .expect("Grand Boule's refusal must also hand its carried instance off");

    // A plain effect still lands: the refusal above is the note-sink,
    // not `AddEffect` refusing every registration.
    command_tx
        .push(GraphCommand::AddEffect(8, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();
    assert!(
        scheduler.effect_id_exists(8),
        "an effect that does not sound notes must still register"
    );
}

/// `AddDetachedEffect` is not the master chain, so it still admits a
/// note-sink built-in — that is how a track's instrument reaches the
/// graph in the first place, spliced onto a track chain's generator pass
/// afterwards.
#[test]
fn a_note_sink_built_in_is_still_admitted_detached() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();

    command_tx
        .push(GraphCommand::AddDetachedEffect(
            7,
            PluginCore::builtin(BuiltinEffectType::Fermenter, 48_000.0).unwrap(),
            Some(MidiNoteStore::new()),
        ))
        .unwrap();
    scheduler.update_graph();

    assert!(
        scheduler.effect_id_exists(7),
        "a detached registration is not the master chain and must land"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unsupported_effect_additions,
        0
    );
}

/// A full effect table refuses `AddHostedPlugin`. Without that guard the
/// push reallocates the effect table on the callback, moving every live
/// `ActiveEffect` with it.
#[test]
fn a_hosted_plugin_is_refused_when_the_effect_table_is_full() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    // Cheap fill, as above: the arm under test sees only a full table.
    for id in 0..EFFECT_TABLE_CAPACITY {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
        scheduler.update_graph();
    }
    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);

    command_tx
        .push(GraphCommand::AddHostedPlugin(
            EFFECT_TABLE_CAPACITY,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.effects.capacity(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
    let retired = retired_rx
        .pop()
        .expect("the refused plugin must be handed off");
    assert!(retired.effect.is_some());
}
