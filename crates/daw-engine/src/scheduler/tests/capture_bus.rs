//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::table::CRUMBS_CAPTURE_RESERVE;
use crate::scheduler::tests::support::*;
use crate::timeline::ChainEntry;
use crate::timeline::DeviceKind;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[test]
fn the_capture_bus_refuses_a_full_table_and_an_id_it_already_holds() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();

    // The duplicate is refused with room to spare, so this observes the
    // duplicate rule rather than the ceiling standing in for it.
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(0))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(0))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.capture_consumers.len(), 1);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .capture_consumer_refusals,
        1
    );

    // Fill the reserve, then ask for one past it.
    for id in 1..CRUMBS_CAPTURE_RESERVE {
        command_tx
            .push(GraphCommand::RegisterCaptureConsumer(id))
            .unwrap();
    }
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(
            CRUMBS_CAPTURE_RESERVE,
        ))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.capture_consumers.len(), CRUMBS_CAPTURE_RESERVE);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .capture_consumer_refusals,
        2
    );
    assert_eq!(
        scheduler.capture_consumers.capacity(),
        CRUMBS_CAPTURE_RESERVE,
        "the bus is reserved once and never grown on the callback"
    );

    // An id the bus never held frees nothing.
    command_tx
        .push(GraphCommand::UnregisterCaptureConsumer(9_999))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.capture_consumers.len(), CRUMBS_CAPTURE_RESERVE);

    // The slot the refusal wanted comes back when its holder leaves.
    command_tx
        .push(GraphCommand::UnregisterCaptureConsumer(0))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(
            CRUMBS_CAPTURE_RESERVE,
        ))
        .unwrap();
    scheduler.update_graph();

    assert!(!scheduler.capture_consumers.contains(&0));
    assert!(scheduler
        .capture_consumers
        .contains(&CRUMBS_CAPTURE_RESERVE));
    assert_eq!(scheduler.capture_consumers.len(), CRUMBS_CAPTURE_RESERVE);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .capture_consumer_refusals,
        2
    );
}

#[test]
fn a_registered_native_consumer_takes_the_capture_block_whole() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let tap = Arc::new(CaptureTap::default());
    // Registration ahead of the plugin: the bus admits an id the graph
    // does not hold yet, and the same drain answers it.
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID))
        .unwrap();
    command_tx
        .push(GraphCommand::AddPlugin(
            TAP_CONSUMER_ID,
            capture_tap_plugin(&tap),
            None,
        ))
        .unwrap();
    scheduler.update_graph();

    let left = [0.25, 0.5, 0.75];
    let right = [-0.25, -0.5, -0.75];
    scheduler.deliver_capture(capture_block(&left, &right, true));

    assert_eq!(tap.blocks.load(Ordering::Relaxed), 1);
    assert_eq!(tap.served_blocks.load(Ordering::Relaxed), 1);
    assert_eq!(tap.frames.load(Ordering::Relaxed), left.len());
    assert_eq!(
        tap.latency_frames.load(Ordering::Relaxed),
        TAP_LATENCY_FRAMES
    );
    assert_eq!(
        tap.position_frames.load(Ordering::Relaxed),
        TAP_POSITION_FRAMES
    );
    assert_eq!(f32::from_bits(tap.first_left.load(Ordering::Relaxed)), 0.25);
    assert_eq!(
        f32::from_bits(tap.first_right.load(Ordering::Relaxed)),
        -0.25
    );

    let diagnostics = scheduler.midi_rt_diagnostics.snapshot();
    assert_eq!(diagnostics.capture_blocks_dropped, 0);
    assert_eq!(diagnostics.capture_input_underruns, 0);
}

#[test]
fn an_unserved_capture_block_still_reaches_its_consumer_and_counts_one_underrun() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let tap = Arc::new(CaptureTap::default());
    command_tx
        .push(GraphCommand::AddPlugin(
            TAP_CONSUMER_ID,
            capture_tap_plugin(&tap),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID))
        .unwrap();
    scheduler.update_graph();

    let silence = [0.0; 4];
    scheduler.deliver_capture(capture_block(&silence, &silence, false));

    // The consumer still hears the block: a recorder writes the gap it can
    // see rather than splicing the takes either side of it together.
    assert_eq!(tap.blocks.load(Ordering::Relaxed), 1);
    assert_eq!(tap.served_blocks.load(Ordering::Relaxed), 0);

    let diagnostics = scheduler.midi_rt_diagnostics.snapshot();
    assert_eq!(diagnostics.capture_input_underruns, 1);
    assert_eq!(diagnostics.capture_blocks_dropped, 0);
}

#[test]
fn a_capture_consumer_that_resolves_to_no_native_instance_drops_the_block() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    // One id the graph does not hold, one held by a built-in device: a
    // built-in has no input tap, so neither takes the block.
    command_tx
        .push(GraphCommand::AddEffect(2, knead_instance(), None))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(1))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(2))
        .unwrap();
    scheduler.update_graph();

    let audio = [0.5; 4];
    scheduler.deliver_capture(capture_block(&audio, &audio, true));

    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .capture_blocks_dropped,
        1
    );
}

#[test]
fn a_bus_with_no_consumer_counts_neither_a_drop_nor_an_underrun() {
    let (_command_tx, mut scheduler, _retired_rx) = create_scheduler();

    let silence = [0.0; 4];
    scheduler.deliver_capture(capture_block(&silence, &silence, false));

    // No consumer is not a fault: an engine with no recorder is the
    // ordinary case, and counting it would bury the faults that matter.
    let diagnostics = scheduler.midi_rt_diagnostics.snapshot();
    assert_eq!(diagnostics.capture_blocks_dropped, 0);
    assert_eq!(diagnostics.capture_input_underruns, 0);
}

/// Register a consumer, place it however `placement` says, and assert the
/// bus is empty once `removal` has final-dropped it.
fn assert_removal_prunes_the_capture_bus(placement: Vec<GraphCommand>, removal: GraphCommand) {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    let tap = Arc::new(CaptureTap::default());
    command_tx
        .push(GraphCommand::AddPlugin(
            TAP_CONSUMER_ID,
            capture_tap_plugin(&tap),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID))
        .unwrap();
    for command in placement {
        command_tx.push(command).unwrap();
    }
    scheduler.update_graph();

    let audio = [0.5; 4];
    scheduler.deliver_capture(capture_block(&audio, &audio, true));
    assert_eq!(tap.blocks.load(Ordering::Relaxed), 1);

    command_tx.push(removal).unwrap();
    scheduler.update_graph();
    while retired_rx.pop().is_ok() {}

    assert!(
        scheduler.capture_consumers.is_empty(),
        "a removed plugin's id left on the bus would drop every later block"
    );

    scheduler.deliver_capture(capture_block(&audio, &audio, true));

    assert_eq!(tap.blocks.load(Ordering::Relaxed), 1);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .capture_blocks_dropped,
        0
    );
}

#[test]
fn removing_a_plugin_takes_it_off_the_capture_bus() {
    assert_removal_prunes_the_capture_bus(
        Vec::new(),
        GraphCommand::RemovePlugin(TAP_CONSUMER_ID),
    );
}

/// The bus admits an id before the graph holds it, so a registration whose
/// `AddPlugin` never arrived is an ordinary state — and the removal that
/// abandons it is the only thing that will ever clear it. Pruning behind
/// the table lookup would strand that id, dropping a block per callback
/// for the rest of the session.
#[test]
fn removing_an_id_the_effect_table_never_held_still_clears_the_capture_bus() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID))
        .unwrap();
    scheduler.update_graph();
    assert!(scheduler.capture_consumers.contains(&TAP_CONSUMER_ID));

    command_tx
        .push(GraphCommand::RemovePlugin(TAP_CONSUMER_ID))
        .unwrap();
    scheduler.update_graph();

    assert!(scheduler.capture_consumers.is_empty());
}

/// A consumer spliced onto a track chain leaves through the retired
/// variant, not through a plugin removal — the same final drop, so the
/// same prune has to cover it.
#[test]
fn retiring_a_track_device_takes_it_off_the_capture_bus() {
    assert_removal_prunes_the_capture_bus(
        vec![
            GraphCommand::AddTrack(TimelineTrack::new(1)),
            GraphCommand::InsertTrackDevice {
                track_id: 1,
                entry: ChainEntry {
                    effect_id: TAP_CONSUMER_ID,
                    kind: DeviceKind::Effect,
                },
                index: 0,
                hold: None,
            },
        ],
        GraphCommand::RemoveTrackDeviceRetired {
            track_id: 1,
            effect_id: TAP_CONSUMER_ID,
        },
    );
}

#[test]
fn retiring_a_bus_device_takes_it_off_the_capture_bus() {
    assert_removal_prunes_the_capture_bus(
        vec![
            GraphCommand::AddBus(TimelineBus::new(50)),
            GraphCommand::InsertBusDevice {
                bus_id: 50,
                entry: ChainEntry {
                    effect_id: TAP_CONSUMER_ID,
                    kind: DeviceKind::Effect,
                },
                index: 0,
                hold: None,
            },
        ],
        GraphCommand::RemoveBusDeviceRetired {
            bus_id: 50,
            effect_id: TAP_CONSUMER_ID,
        },
    );
}
