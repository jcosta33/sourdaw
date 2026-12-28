//! `ReleaseLiveHolds` and the live controllers a device refused, observed as
//! what the instrument is handed block by block.

use super::*;
use crate::midi::stored_pedals::LiveHolds;

const BLOCK: usize = 64;

fn release(channels: u16, holds: LiveHolds) -> GraphCommand {
    GraphCommand::ReleaseLiveHolds { channels, holds }
}

fn release_everything() -> GraphCommand {
    release(u16::MAX, LiveHolds::ALL)
}

fn live_on(channel: i16, message: MidiChannelMessage) -> GraphCommand {
    GraphCommand::SendMidiNote(7, MidiNoteEvent::channel_message(channel, message))
}

fn bend(value: u16) -> MidiChannelMessage {
    MidiChannelMessage::PitchBend { value }
}

fn pressure(value: u8) -> MidiChannelMessage {
    MidiChannelMessage::ChannelPressure { value }
}

/// The channel messages the instrument was handed, in order.
fn handed(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<(i16, MidiChannelMessage)> {
    messages(received)
        .into_iter()
        .map(|(_, channel, message)| (channel, message))
        .collect()
}

/// A release neither registers nor frees an effect, and moves no arrival, so
/// the ledger and the compensation pass leave it out.
#[test]
fn a_release_frees_no_effect_slot_and_moves_no_arrival() {
    let command = release_everything();

    assert_eq!(command.effect_table_delta(), 0);
    assert!(!command.dirties_compensation());
}

/// A live sustain press is let go by the release: the next block hands the
/// instrument the player's lift.
#[test]
fn a_released_live_sustain_is_lifted_at_the_next_block() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

/// A live press sent after the release in the same drain lands after it: the
/// instrument is lifted then pressed, the claim stands, and a stop lifts only
/// what the store pressed.
#[test]
fn a_press_sent_after_a_release_in_the_same_drain_supersedes_it() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(70, 0, control(64, 127))]));
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send_in_one_drain([release_everything(), live_control(64, 127)]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            (0, control(64, 127)),
            (0, control(64, 0)),
            (0, control(64, 127)),
            (0, control(64, 127)),
        ],
        "lift then press at the head; the stop leaves the pedal the player holds down"
    );
}

/// A release a bypassed device refuses owes the lift, paid at the first block
/// the device is handed again.
#[test]
fn a_release_under_bypass_is_paid_at_the_first_block_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(release_everything());
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![(0, control(64, 127))]);

    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

/// A bent wheel is recentred by the release, and a bend sent after it in the
/// same drain leaves the instrument bent.
#[test]
fn a_released_wheel_is_recentred_and_a_later_bend_in_the_drain_bends_it_again() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_on(0, bend(12_000)));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![(0, bend(12_000)), (0, bend(8_192))]);

    harness.send_in_one_drain([release_everything(), live_on(0, bend(10_000))]);
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).split_off(2),
        vec![(0, bend(10_000))],
        "the wheel was already centred, so only the player's later bend is handed"
    );

    harness.send_in_one_drain([live_on(0, bend(11_000)), release_everything()]);
    harness.send(live_on(0, bend(9_000)));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).last(),
        Some(&(0, bend(8_192))),
        "the later bend is the player's wheel, and a release recentres it"
    );
}

/// A pedal only the store holds is not the player's: the release sends
/// nothing and the next stop still lifts it.
#[test]
fn a_release_leaves_a_stored_sustain_the_player_does_not_hold_for_the_stop() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![(0, control(64, 127))]);

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

/// The player holds a pedal stored playback also holds: the release ends the
/// claim and sends no lift. The pedal stays down on the instrument until the
/// stop lifts it, because the claim no longer spares it.
#[test]
fn a_release_of_a_pedal_the_store_also_holds_ends_the_claim_without_a_lift() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);
    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 127))],
        "the player's press and the stored one; the release sends nothing"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).last(),
        Some(&(0, control(64, 0))),
        "the stop lifts the stored press the claim no longer spares"
    );
}

/// Only the channels in the mask and the holds named are released.
#[test]
fn a_release_leaves_the_channels_and_holds_it_does_not_name() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_on(0, control(64, 127)));
    harness.send(live_on(1, control(64, 127)));
    harness.send(live_on(1, control(66, 127)));
    harness.send(live_on(1, bend(12_000)));
    harness.render(BLOCK);
    let before = handed(&received).len();

    harness.send(release(
        0b10,
        LiveHolds {
            sustain: true,
            ..LiveHolds::default()
        },
    ));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).split_off(before),
        vec![(1, control(64, 0))],
        "channel 1's sustain alone"
    );

    let before = handed(&received).len();
    harness.send(release(
        0b11,
        LiveHolds {
            wheel: true,
            ..LiveHolds::default()
        },
    ));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).split_off(before),
        vec![(1, bend(8_192))],
        "channel 1's wheel; channel 0 never bent"
    );

    let before = handed(&received).len();
    harness.send(release(
        0b01,
        LiveHolds {
            sostenuto: true,
            soft: true,
            ..LiveHolds::default()
        },
    ));
    harness.render(BLOCK);
    assert_eq!(handed(&received).split_off(before), vec![]);
}

const PEDAL_CONTROLLERS: [u8; 3] = [64, 66, 67];

/// Every pedal and wheel the player holds, on every channel, is let go.
#[test]
fn a_release_of_everything_lets_go_every_pedal_and_wheel_on_every_channel() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    for channel in 0..16i16 {
        for controller in PEDAL_CONTROLLERS {
            harness.send(live_on(channel, control(controller, 127)));
        }
        harness.send(live_on(channel, bend(12_000)));
    }
    harness.render(BLOCK);
    let before = handed(&received).len();

    harness.send(release_everything());
    harness.render(BLOCK);

    let mut expected = Vec::new();
    for channel in 0..16i16 {
        for controller in PEDAL_CONTROLLERS {
            expected.push((channel, control(controller, 0)));
        }
        expected.push((channel, bend(8_192)));
    }
    assert_eq!(handed(&received).split_off(before), expected);
}

/// Each hold of each channel is let go on its own, and nothing beside it.
#[test]
fn a_release_of_one_hold_on_one_channel_lets_go_that_hold_alone() {
    let holds = [
        (
            LiveHolds {
                sustain: true,
                ..LiveHolds::default()
            },
            (64, 0),
        ),
        (
            LiveHolds {
                sostenuto: true,
                ..LiveHolds::default()
            },
            (66, 0),
        ),
        (
            LiveHolds {
                soft: true,
                ..LiveHolds::default()
            },
            (67, 0),
        ),
        (
            LiveHolds {
                wheel: true,
                ..LiveHolds::default()
            },
            (0, 0),
        ),
    ];
    for channel in 0..16i16 {
        for (hold, (controller, _)) in holds {
            let mut harness = Harness::new(32);
            let received = track_with_message_recorder(&mut harness, 1, 7);
            harness.playing();
            for pedal in PEDAL_CONTROLLERS {
                harness.send(live_on(channel, control(pedal, 127)));
            }
            harness.send(live_on(channel, bend(12_000)));
            harness.render(BLOCK);
            let before = handed(&received).len();

            harness.send(release(1u16 << channel, hold));
            harness.render(BLOCK);

            let expected = if hold.wheel {
                (channel, bend(8_192))
            } else {
                (channel, control(controller, 0))
            };
            assert_eq!(
                handed(&received).split_off(before),
                vec![expected],
                "channel {channel}, hold {hold:?}"
            );
        }
    }
}

/// A release queues its lift on a device the same drain then detaches: the
/// queue is discarded unread, the lift owed, and the instrument is handed it
/// once, at the head of its first block after it is placed again.
#[test]
fn a_release_queued_on_a_device_the_drain_then_detaches_is_paid_once_it_runs_again() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);

    harness.send_in_one_drain([release_everything(), GraphCommand::RemoveTrack(1)]);
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![(0, control(64, 127))]);

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(insert_track_device(2, generator(7), 0));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

/// A controller a bypassed device refused is owed and handed at the first
/// block after the un-bypass, so it does not stay stale until moved again.
#[test]
fn a_refused_controller_is_handed_at_the_first_block_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(1, 40));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(1, 70));
    harness.send(live_control(1, 90));
    harness.send(live_on(2, pressure(33)));
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![(0, control(1, 40))]);

    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received).split_off(1),
        vec![(0, control(1, 90)), (2, pressure(33))],
        "the latest refused value of each, and the pressure"
    );

    harness.render(BLOCK);
    assert_eq!(
        handed(&received).len(),
        3,
        "a settled debt is not paid twice"
    );
}

/// A queue a bypass discards unread owes the controllers it carried.
#[test]
fn a_discarded_controller_is_handed_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        live_control(1, 55),
        live_on(3, pressure(12)),
        GraphCommand::SetBypass(7, true),
    ]);
    harness.render(BLOCK);
    assert_eq!(handed(&received), vec![]);

    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    assert_eq!(
        handed(&received),
        vec![(0, control(1, 55)), (3, pressure(12))]
    );
}

/// A newer value sent as the device is handed blocks again follows the owed
/// one, so the instrument ends on the player's latest position.
#[test]
fn a_newer_value_follows_the_owed_one() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(1, 10));
    harness.render(BLOCK);
    harness.send_in_one_drain([GraphCommand::SetBypass(7, false), live_control(1, 99)]);
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, control(1, 10)), (0, control(1, 99))]
    );
}

/// What the instrument already received is no debt: a controller delivered in
/// one block is not handed again when a later queue is discarded.
#[test]
fn a_controller_the_instrument_received_is_not_owed_by_a_later_discard() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(1, 40));
    harness.render(BLOCK);
    harness.send_in_one_drain([live_control(2, 50), GraphCommand::SetBypass(7, true)]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, control(1, 40)), (0, control(2, 50))]
    );
}

/// The debts are paid at the head of the first block in one order: the lifts,
/// then the bends, then the controllers.
#[test]
fn owed_lifts_then_bends_then_controllers_are_paid_in_that_order() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_on(0, bend(12_000)));
    harness.send(live_control(1, 90));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        handed(&received).split_off(1),
        vec![(0, control(64, 0)), (0, bend(12_000)), (0, control(1, 90)),]
    );
}

/// The release, the refusals it and the controllers owe, and their payments
/// run on the drain and the render without allocating.
#[test]
fn a_release_and_the_payments_it_owes_allocate_nothing() {
    use assert_no_alloc::assert_no_alloc;

    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 8_192);
    let received = Arc::new(Mutex::new(Vec::with_capacity(256)));
    // Taking the lock once outside the guard initialises it, so the audio
    // callback's own lock allocates nothing.
    drop(received.lock().expect("the received message log"));
    insert_track_generator(
        &mut harness,
        1,
        7,
        Box::new(MessageRecordingInstrument {
            processed: 0,
            received: Arc::clone(&received),
        }),
        0,
    );
    let mut left = vec![0.0; BLOCK];
    let mut right = vec![0.0; BLOCK];
    harness.playing();
    let commands = [
        live_control(64, 127),
        live_on(0, bend(12_000)),
        live_control(1, 40),
        GraphCommand::SetBypass(7, true),
        release_everything(),
        live_control(1, 90),
        live_on(0, pressure(20)),
        GraphCommand::SetBypass(7, false),
        release_everything(),
    ];
    for command in commands {
        assert_no_alloc(|| harness.send(command));
    }
    for _ in 0..3 {
        assert_no_alloc(|| {
            harness.scheduler.update_graph();
            harness
                .scheduler
                .process_block(&mut left, &mut right, BLOCK);
        });
    }
}

/// A release is not tied to the transport: the player's pedal is let go when
/// the transport has never played.
#[test]
fn a_release_on_a_stopped_transport_lifts_the_players_sustain() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(release_everything());
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

/// The orphan park's shape: a release and a stop in one drain. The stop must
/// not take the release with it, so the instrument is still handed the lift.
#[test]
fn a_release_in_the_drain_of_a_stop_still_lifts_the_players_sustain() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send_in_one_drain([
        release_everything(),
        GraphCommand::SetTransport(TransportState::default()),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, control(64, 127)), (0, control(64, 0))]
    );
}

fn reset_all_controllers() -> GraphCommand {
    live_control(121, 0)
}

/// A Reset All Controllers the device refuses resets the channel's controllers
/// (MIDI RP-015), so a value owed from before it is never paid after it.
#[test]
fn a_refused_reset_drops_the_controller_owed_before_it() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(1, 100));
    harness.send(reset_all_controllers());
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![(0, bend(8_192))],
        "the reset's own centred bend, and no stale modulation"
    );
}

/// A Reset All Controllers a bypass discards unread drops the values queued
/// before it the same way.
#[test]
fn a_discarded_reset_drops_the_controller_queued_before_it() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        live_control(1, 100),
        live_on(0, pressure(20)),
        reset_all_controllers(),
        GraphCommand::SetBypass(7, true),
    ]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.render(BLOCK);

    let handed = handed(&received);
    assert!(
        !handed.contains(&(0, control(1, 100))) && !handed.contains(&(0, pressure(20))),
        "neither the controller nor the pressure survives the reset: {handed:?}"
    );
}

/// A Reset All Controllers the instrument receives leaves no stale owed value
/// to follow it: what was owed is paid ahead of it, never after.
#[test]
fn a_delivered_reset_leaves_no_owed_controller_to_pay_after_it() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(1, 100));
    harness.render(BLOCK);
    harness.send_in_one_drain([GraphCommand::SetBypass(7, false), reset_all_controllers()]);
    harness.render(BLOCK);
    harness.render(BLOCK);

    let handed = handed(&received);
    let reset = handed
        .iter()
        .rposition(|message| *message == (0, control(121, 0)))
        .expect("the reset reached the instrument");
    assert!(
        !handed[reset + 1..].contains(&(0, control(1, 100))),
        "no value owed from before the reset follows it: {handed:?}"
    );
}

/// A value queued after the reset is a new position and is owed as usual.
#[test]
fn a_controller_after_a_reset_is_still_owed() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(reset_all_controllers());
    harness.send(live_control(1, 50));
    harness.send(live_on(0, pressure(9)));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    let handed = handed(&received);
    assert!(handed.contains(&(0, control(1, 50))), "{handed:?}");
    assert!(handed.contains(&(0, pressure(9))), "{handed:?}");
}

/// A reset resets its own channel alone.
#[test]
fn a_reset_leaves_the_controllers_owed_on_other_channels() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_on(
        1,
        MidiChannelMessage::ControlChange {
            controller: 1,
            value: 70,
        },
    ));
    harness.send(reset_all_controllers());
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert!(handed(&received).contains(&(1, control(1, 70))));
}

/// The wheel follows the same rule: a bend owed from before a Reset All
/// Controllers on its channel is replaced by the centred bend the reset implies.
#[test]
fn a_refused_reset_replaces_the_bend_owed_before_it_with_the_centre() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_on(0, bend(12_000)));
    harness.send(reset_all_controllers());
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(handed(&received), vec![(0, bend(8_192))]);
}

/// The registered and non-registered parameter family, pedals' siblings and
/// the mode messages are never replayed out of order at a later block head.
#[test]
fn the_parameter_family_is_not_owed() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    for controller in [6, 38, 96, 97, 98, 99, 100, 101, 120, 122] {
        harness.send(live_control(controller, 5));
    }
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(handed(&received), vec![]);
}
