//! A chase is stored channel state restored at an edge: banked by the drain,
//! flushed behind what the drain's edges owe, tracked as stored material,
//! superseded by later live input and dropped by a later edge.

use super::*;
use crate::midi::stored_pedals::LiveHolds;

const BLOCK: usize = 64;
const LOCATE_FRAME: u64 = 1_000;

fn chase(controller: u8, value: u8) -> GraphCommand {
    GraphCommand::ChaseMidi(
        7,
        MidiNoteEvent::channel_message(0, control(controller, value)),
    )
}

fn playing_harness() -> (Harness, Arc<Mutex<Vec<ReceivedMessage>>>) {
    let mut harness = Harness::new(256);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.render(BLOCK);
    (harness, received)
}

#[test]
fn a_chase_after_a_locate_reaches_the_instrument_once() {
    let (mut harness, received) = playing_harness();
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.send(chase(1, 100));
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![Delivered::Control(1, 100)]);
}

#[test]
fn a_chased_press_is_lifted_by_the_next_stop_like_a_stored_one() {
    let (mut harness, received) = playing_harness();
    harness.send(chase(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "the stop lifts the pedal the chase pressed"
    );
}

/// The entry chase folds the first rendered frame's absolute messages too, so a
/// press written on that frame reaches the instrument twice, as the chase and as
/// the store. It is one stored claim: the stored lift still lifts the pedal, and
/// a stop after it owes no second lift.
#[test]
fn a_press_chased_and_stored_on_the_first_rendered_frame_is_lifted_once_by_the_stored_lift() {
    let (mut harness, received) = playing_harness();
    harness.send(schedule(
        7,
        vec![
            timed_message(LOCATE_FRAME, 0, control(64, 127)),
            timed_message(LOCATE_FRAME + 10, 0, control(64, 0)),
        ],
    ));
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.send(chase(64, 127));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0)
        ],
        "the chase and the store press, the stored lift leaves the pedal up"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received).len(),
        3,
        "the stop owes no lift: one stored claim was lifted, not two"
    );
}

#[test]
fn a_chase_banked_before_a_locate_in_the_same_drain_is_dropped() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([chase(1, 100), GraphCommand::SeekFrames(LOCATE_FRAME)]);
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![]);
}

#[test]
fn a_chase_banked_before_a_locate_of_a_stopped_transport_is_dropped() {
    let mut harness = Harness::new(256);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send_in_one_drain([chase(1, 100), GraphCommand::SeekFrames(LOCATE_FRAME)]);
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![]);
}

#[test]
fn a_chase_banked_before_a_stop_in_the_same_drain_is_dropped() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(1, 100),
        GraphCommand::SetTransport(TransportState::default()),
    ]);
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![]);
}

#[test]
fn a_chase_banked_after_a_locate_survives_it_and_follows_the_edge_releases() {
    let (mut harness, received) = playing_harness();
    harness.send(chase(64, 127));
    harness.render(BLOCK);
    harness.send_in_one_drain([GraphCommand::SeekFrames(LOCATE_FRAME), chase(1, 100)]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(1, 100)
        ],
        "the locate lifts the old chased pedal, then the new chase of the same drain lands behind the lift"
    );
}

#[test]
fn a_live_controller_queued_later_supersedes_the_chase_of_the_same_controller() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([chase(1, 100), chase(11, 90), live_control(1, 50)]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 50), Delivered::Control(11, 90)],
        "only the chase the live message outdates is dropped"
    );
}

#[test]
fn a_live_message_supersedes_a_banked_chase_without_allocating() {
    let (mut harness, received) = playing_harness();
    let (mut left, mut right) = (vec![0.0; BLOCK], vec![0.0; BLOCK]);
    harness.queue_in_one_drain([chase(1, 100), chase(11, 90), live_control(1, 50)]);
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness
            .scheduler
            .process_block(&mut left, &mut right, BLOCK);
    });

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 50), Delivered::Control(11, 90)]
    );
}

#[test]
fn a_live_reset_all_controllers_keeps_the_registered_data_without_allocating() {
    let (mut harness, received) = playing_harness();
    let (mut left, mut right) = (vec![0.0; BLOCK], vec![0.0; BLOCK]);
    harness.queue_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        live_control(121, 0),
    ]);
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness
            .scheduler
            .process_block(&mut left, &mut right, BLOCK);
    });

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(121, 0),
            Delivered::Control(101, 0),
            Delivered::Control(100, 0),
            Delivered::Control(6, 12),
            Delivered::Control(101, 127),
            Delivered::Control(100, 127)
        ],
        "the reset keeps the registered data and appends the null selection without allocating"
    );
}

#[test]
fn a_chase_for_a_device_bypassed_later_in_the_drain_is_dropped_untracked() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([chase(64, 127), GraphCommand::SetBypass(7, true)]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![],
        "the press never reached the instrument, so the stop owes it no lift"
    );
}

#[test]
fn a_chase_survives_a_bypass_round_trip_later_in_the_same_drain() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        GraphCommand::SetBypass(7, true),
        chase(1, 100),
        GraphCommand::SetBypass(7, false),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 100)],
        "the device receives a block at the end of the drain, so its chase flushes"
    );
}

#[test]
fn a_chased_note_takes_no_room_in_the_bank() {
    let (mut harness, received) = playing_harness();
    let note = || {
        GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::Note),
        )
    };
    let mut drain: Vec<GraphCommand> = (0..128).map(|_| note()).collect();
    drain.push(chase(1, 100));
    harness.send_in_one_drain(drain);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 100)],
        "128 notes leave the bank room for the one real chase"
    );
}

#[test]
fn a_live_controller_leaves_the_chase_of_the_neighbouring_controller_standing() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(0, 10),
        chase(1, 100),
        chase(2, 20),
        live_control(1, 50),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(1, 50),
            Delivered::Control(0, 10),
            Delivered::Control(2, 20)
        ],
        "only controller 1's chase is outdated, and the survivors flush in banked order"
    );
}

#[test]
fn a_live_controller_supersedes_only_the_chase_on_its_own_channel() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(1, 100),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(1, 70))),
        live_control_on(1, 1, 50),
    ]);
    harness.render(BLOCK);

    let channels_and_values: Vec<(i16, MidiChannelMessage)> = messages(&received)
        .into_iter()
        .map(|(_, channel, message)| (channel, message))
        .collect();
    assert_eq!(
        channels_and_values,
        vec![(1, control(1, 50)), (0, control(1, 100))],
        "channel 1's chase is dropped by its live word, channel 0's survives"
    );
}

fn chased(message: MidiChannelMessage) -> GraphCommand {
    GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, message))
}

#[test]
fn a_live_bend_queued_later_supersedes_the_chased_bend_and_keeps_a_chased_controller() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chased(MidiChannelMessage::PitchBend { value: 9_000 }),
        chase(1, 100),
        live_bend(12_000),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            MidiChannelMessage::PitchBend { value: 12_000 },
            control(1, 100)
        ],
        "the chased bend is dropped, the chased controller survives the bend"
    );
}

#[test]
fn a_live_pressure_queued_later_supersedes_the_chased_pressure() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chased(MidiChannelMessage::ChannelPressure { value: 40 }),
        chase(1, 100),
        GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::ChannelPressure { value: 90 }),
        ),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            MidiChannelMessage::ChannelPressure { value: 90 },
            control(1, 100)
        ],
        "the chased pressure is dropped, the chased controller survives"
    );
}

#[test]
fn a_live_reset_all_controllers_keeps_the_chase_of_an_exempted_controller() {
    let exempt = [0, 32, 7, 10].into_iter().chain(70..=79).chain(91..=95);
    for controller in exempt {
        let (mut harness, received) = playing_harness();
        harness.send_in_one_drain([chase(controller, 100), live_control(121, 0)]);
        harness.render(BLOCK);

        assert_eq!(
            delivered(&received),
            vec![
                Delivered::Control(121, 0),
                Delivered::Control(controller, 100)
            ],
            "RP-015 leaves controller {controller} standing, so the reset must not drop its chase"
        );
    }
}

#[test]
fn a_live_reset_all_controllers_drops_a_chased_bend_and_channel_pressure() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chased(MidiChannelMessage::PitchBend { value: 9_000 }),
        chased(MidiChannelMessage::ChannelPressure { value: 40 }),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![control(121, 0)],
        "the reset covers the pitch bend and channel pressure the chase restored"
    );
}

#[test]
fn a_live_reset_all_controllers_drops_every_chase_on_its_channel() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(1, 100),
        chase(11, 90),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(1, 70))),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(121, 0), Delivered::Control(1, 70)],
        "channel 0's chases are dropped and channel 1's survive"
    );
}

#[test]
fn a_live_reset_all_controllers_keeps_the_registered_data_and_nulls_the_selection() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(121, 0),
            Delivered::Control(101, 0),
            Delivered::Control(100, 0),
            Delivered::Control(6, 12),
            Delivered::Control(101, 127),
            Delivered::Control(100, 127)
        ],
        "RP-015 nulls the selection while the chase still restores the parameter data"
    );
}

#[test]
fn a_live_reset_all_controllers_drops_the_other_chased_state_and_keeps_the_registered_block() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(1, 100),
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        chased(MidiChannelMessage::PitchBend { value: 9_000 }),
        chased(MidiChannelMessage::ChannelPressure { value: 40 }),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            control(121, 0),
            control(101, 0),
            control(100, 0),
            control(6, 12),
            control(101, 127),
            control(100, 127)
        ],
        "CC1, the bend and the pressure are dropped; the registered block is kept and ends null"
    );
}

#[test]
fn a_live_reset_all_controllers_leaves_another_channels_registered_block_alone() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(101, 5))),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(100, 9))),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(6, 3))),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    let channels_and_messages: Vec<(i16, MidiChannelMessage)> = messages(&received)
        .into_iter()
        .map(|(_, channel, message)| (channel, message))
        .collect();
    assert_eq!(
        channels_and_messages,
        vec![
            (0, control(121, 0)),
            (0, control(101, 0)),
            (0, control(100, 0)),
            (0, control(6, 12)),
            (1, control(101, 5)),
            (1, control(100, 9)),
            (1, control(6, 3)),
            (0, control(101, 127)),
            (0, control(100, 127))
        ],
        "the reset transforms only its own channel's registered block"
    );
}

#[test]
fn a_full_bank_counts_the_null_selection_it_cannot_append() {
    let mut harness = Harness::new(256);
    let _received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    let mut chases: Vec<GraphCommand> = (0..126)
        .map(|index| {
            GraphCommand::ChaseMidi(
                7,
                MidiNoteEvent::channel_message(1, control((index % 120) as u8, 1)),
            )
        })
        .collect();
    chases.push(chase(101, 0));
    chases.push(live_control(121, 0));
    harness.send_in_one_drain(chases);

    let overflows = harness
        .scheduler
        .midi_rt_diagnostics
        .snapshot()
        .scheduler_event_buffer_overflows;
    assert_eq!(
        overflows, 1,
        "the null RPN LSB the full bank refused is counted"
    );
}

#[test]
fn a_live_registered_parameter_message_after_a_reset_drops_the_transformed_block() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        chase(7, 100),
        live_control(121, 0),
        live_control(101, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(121, 0),
            Delivered::Control(101, 0),
            Delivered::Control(7, 100)
        ],
        "the later live select drops every registered message the reset kept and appended"
    );
}

#[test]
fn a_locate_after_a_reset_drops_the_transformed_registered_block_and_its_nulls() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        live_control(121, 0),
        GraphCommand::SeekFrames(LOCATE_FRAME),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(121, 0)],
        "the edge drops the whole bank, the appended null selection included"
    );
}

#[test]
fn a_live_registered_parameter_message_drops_the_whole_chased_block() {
    let (mut harness, received) = playing_harness();
    harness.send_in_one_drain([
        chase(101, 0),
        chase(100, 0),
        chase(6, 12),
        chase(1, 100),
        live_control(101, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(101, 0), Delivered::Control(1, 100)],
        "a fragment of the block behind the player's select would write under it"
    );
}

const REGISTERED_PARAMETER_FAMILY: [u8; 8] = [99, 98, 101, 100, 6, 38, 96, 97];

#[test]
fn every_registered_parameter_controller_is_in_the_chased_block_a_live_one_drops() {
    for member in REGISTERED_PARAMETER_FAMILY {
        let (mut harness, received) = playing_harness();
        harness.send_in_one_drain([chase(member, 5), chase(1, 100), live_control(101, 0)]);
        harness.render(BLOCK);
        assert_eq!(
            delivered(&received),
            vec![Delivered::Control(101, 0), Delivered::Control(1, 100)],
            "the chased controller {member} belongs to the block a live select drops"
        );

        let (mut harness, received) = playing_harness();
        harness.send_in_one_drain([chase(100, 0), chase(1, 100), live_control(member, 5)]);
        harness.render(BLOCK);
        assert_eq!(
            delivered(&received),
            vec![Delivered::Control(member, 5), Delivered::Control(1, 100)],
            "the live controller {member} drops the chased block"
        );
    }
}

fn handed(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<MidiChannelMessage> {
    messages(received)
        .into_iter()
        .map(|(_, _, message)| message)
        .collect()
}

/// A release is sent in the player's name, but it is not a newer word than a
/// chase banked before it: the chase restores the stored state at the edge.
#[test]
fn a_release_of_a_held_sustain_leaves_the_chased_press_standing() {
    let (mut harness, received) = playing_harness();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send_in_one_drain([
        chase(64, 127),
        GraphCommand::ReleaseLiveHolds {
            channels: u16::MAX,
            holds: LiveHolds::ALL,
        },
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127)
        ],
        "the release lifts the player's foot, then the chased press lands: the instrument ends pressed"
    );
}

#[test]
fn a_release_of_an_off_centre_wheel_leaves_the_chased_bend_standing() {
    let (mut harness, received) = playing_harness();
    harness.send(live_bend(12_000));
    harness.render(BLOCK);
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value: 9_000 }),
        ),
        GraphCommand::ReleaseLiveHolds {
            channels: u16::MAX,
            holds: LiveHolds::ALL,
        },
    ]);
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            MidiChannelMessage::PitchBend { value: 12_000 },
            MidiChannelMessage::PitchBend { value: 8_192 },
            MidiChannelMessage::PitchBend { value: 9_000 }
        ],
        "the centring is followed by the chased bend: the instrument ends on it"
    );
}

/// A chased bend that reached the instrument is stored material after the
/// player's bend: it ends the player's wheel claim, so a later release has no
/// position of the player's to centre and the instrument stays on the chase.
#[test]
fn a_chased_bend_ends_the_players_wheel_claim() {
    let (mut harness, received) = playing_harness();
    harness.send(live_bend(12_000));
    harness.render(BLOCK);
    harness.send(chased(MidiChannelMessage::PitchBend { value: 9_000 }));
    harness.render(BLOCK);
    harness.send(GraphCommand::ReleaseLiveHolds {
        channels: u16::MAX,
        holds: LiveHolds {
            wheel: true,
            ..LiveHolds::default()
        },
    });
    harness.render(BLOCK);

    assert_eq!(
        handed(&received),
        vec![
            MidiChannelMessage::PitchBend { value: 12_000 },
            MidiChannelMessage::PitchBend { value: 9_000 }
        ],
        "the release sends no centred bend: the instrument stays on the chased bend"
    );
}

#[test]
fn a_chased_lift_never_reaches_a_pedal_the_player_holds() {
    let (mut harness, received) = playing_harness();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.send(chase(64, 0));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127)],
        "no 64=0 reaches the instrument under the player's foot"
    );
}

#[test]
fn a_chased_lift_is_withheld_only_on_the_channel_whose_pedal_the_player_holds() {
    let (mut harness, received) = playing_harness();
    harness.send(live_control_on(1, 64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(1, control(64, 0))),
        chase(64, 0),
    ]);
    harness.render(BLOCK);

    let channels_and_values: Vec<(i16, MidiChannelMessage)> = messages(&received)
        .into_iter()
        .map(|(_, channel, message)| (channel, message))
        .collect();
    assert_eq!(
        channels_and_values,
        vec![(1, control(64, 127)), (0, control(64, 0))],
        "channel 1's lift is withheld under the player's foot, channel 0's reaches"
    );
}

#[test]
fn a_chased_lift_reaches_a_pedal_nobody_holds() {
    let (mut harness, received) = playing_harness();
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.send(chase(64, 0));
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![Delivered::Control(64, 0)]);
}

#[test]
fn a_chase_flood_sheds_no_live_press_queued_ahead_of_it() {
    let (mut harness, received) = playing_harness();
    // Distinct (channel, controller) keys, so no flooded value replaces
    // another: the press is the oldest standing value the buffer could shed.
    let flood = (0..2i16).flat_map(|channel| {
        (0..120u8)
            .filter(move |controller| channel != 0 || *controller != 64)
            .map(move |controller| {
                GraphCommand::ChaseMidi(
                    7,
                    MidiNoteEvent::channel_message(channel, control(controller, 1)),
                )
            })
    });
    harness.send_in_one_drain(std::iter::once(live_control(64, 127)).chain(flood));
    harness.render(BLOCK);

    assert!(
        delivered(&received).contains(&Delivered::Control(64, 127)),
        "the player's press queued ahead of the chase flood arrives"
    );
}
