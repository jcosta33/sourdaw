//! The release of the player's live holds and the wheel claim it reads
//! ([`StoredPedals::release_pedal`], [`StoredPedals::release_wheel`]).

use super::*;

const SUSTAIN: usize = 0;

fn control(channel: i16, controller: u8, value: u8) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(
        channel,
        MidiChannelMessage::ControlChange { controller, value },
    )
}

fn bend(channel: i16, value: u16) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(channel, MidiChannelMessage::PitchBend { value })
}

fn pedal_controller(pedal: usize) -> u8 {
    PEDALS[pedal]
}

fn seen(event: &MidiNoteEvent) -> (i16, MidiChannelMessage) {
    (event.channel, event.message)
}

fn lift(channel: i16, pedal: usize) -> (i16, MidiChannelMessage) {
    (
        channel,
        MidiChannelMessage::ControlChange {
            controller: pedal_controller(pedal),
            value: 0,
        },
    )
}

/// Queue `event` for the device and hand it to the instrument.
fn deliver_live(pedals: &mut StoredPedals, event: MidiNoteEvent) {
    pedals.queue_live(&event);
    pedals.confirm_queued_live(&[event]);
}

/// Send what a release answers as the player's own message, delivered.
fn deliver_release(pedals: &mut StoredPedals, event: Option<MidiNoteEvent>) {
    let event = event.expect("the release sends a message");
    deliver_live(pedals, event);
}

/// Pay the owed edge lifts and hand the instrument that queue.
fn edge_lifts(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
    let mut queue = MidiEventBuffer::new();
    pedals.pay_owed(&mut queue, |queue, event| queue.try_push(event));
    pedals.confirm_queued_live(queue.as_slice());
    queue.as_slice().iter().map(seen).collect()
}

fn deliver_owed(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
    let mut paid = Vec::new();
    pedals.pay_owed_live_releases(|event| {
        paid.push(event);
        true
    });
    pedals.confirm_queued_live(&paid);
    paid.iter().map(seen).collect()
}

fn for_each_pedal_and_channel(mut scenario: impl FnMut(usize, i16)) {
    for pedal in 0..PEDALS.len() {
        for channel in 0..16i16 {
            scenario(pedal, channel);
        }
    }
}

#[test]
fn a_standing_claim_is_released_with_the_players_lift_for_each_pedal_and_channel() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        let released = pedals.release_pedal(channel, pedal);
        assert_eq!(released.as_ref().map(seen), Some(lift(channel, pedal)));
        deliver_release(&mut pedals, released);
        assert!(
            pedals.release_pedal(channel, pedal).is_none(),
            "a released claim is not released again (pedal {pedal}, channel {channel})"
        );
        pedals.track(&control(channel, pedal_controller(pedal), 127));
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "the claim ended, so the next edge lifts a stored press (pedal {pedal}, channel {channel})"
        );
    });
}

#[test]
fn a_live_press_still_queued_is_released_with_the_players_lift() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(channel, pedal_controller(pedal), 127));
        let released = pedals.release_pedal(channel, pedal);
        assert_eq!(released.as_ref().map(seen), Some(lift(channel, pedal)));
    });
}

#[test]
fn nothing_is_released_where_the_player_holds_nothing() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(channel, pedal_controller(pedal), 127));
        assert!(pedals.release_pedal(channel, pedal).is_none());
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "the stored press is still the next edge's to lift (pedal {pedal}, channel {channel})"
        );
    });
}

/// All Notes Off leaves the pedal down: a release decided behind one still
/// lifts the pedal, and a discard of the queue that takes the message leaves
/// the claim standing for the release to have let go.
#[test]
fn a_queued_all_notes_off_does_not_end_the_claim_a_release_lets_go() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        pedals.queue_live(&control(channel, CC_ALL_NOTES_OFF, 0));
        assert_eq!(
            pedals.release_pedal(channel, pedal).as_ref().map(seen),
            Some(lift(channel, pedal)),
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// A press queued ahead of an All Notes Off is still down on the instrument
/// once it arrives, so the release lifts it.
#[test]
fn a_press_queued_before_an_all_notes_off_is_released_with_a_lift() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 127));
    pedals.queue_live(&control(0, CC_ALL_NOTES_OFF, 0));
    assert!(pedals.release_pedal(0, SUSTAIN).is_some());
}

/// All Notes Off ends the player's claim but leaves their press down on the
/// instrument, so the release still lifts it: the old instrument must not stay
/// sustained.
#[test]
fn a_pedal_the_player_put_down_is_lifted_after_a_delivered_all_notes_off() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        deliver_live(&mut pedals, control(channel, CC_ALL_NOTES_OFF, 0));
        assert_eq!(
            pedals.release_pedal(channel, pedal).as_ref().map(seen),
            Some(lift(channel, pedal)),
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// Stored playback holding the pedal keeps it: after the player's All Notes Off
/// the release sends nothing, and the stored lift or the next edge raises it.
#[test]
fn a_pedal_stored_playback_holds_is_not_lifted_after_a_delivered_all_notes_off() {
    for_each_pedal_and_channel(|pedal, channel| {
        let press = control(channel, pedal_controller(pedal), 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, press);
        pedals.track(&press);
        deliver_live(&mut pedals, control(channel, CC_ALL_NOTES_OFF, 0));
        assert!(
            pedals.release_pedal(channel, pedal).is_none(),
            "pedal {pedal}, channel {channel}"
        );
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// A stored lift the instrument receives lets the pedal go on the instrument
/// but not the player's claim, which only their own lift ends. The release
/// still ends the claim, so a stored press the next edge finds is lifted
/// rather than spared for a foot that is gone.
#[test]
fn a_claim_a_stored_lift_left_standing_is_ended_by_the_release() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        pedals.confirm_queued_live(&[control(channel, pedal_controller(pedal), 0)]);
        let released = pedals.release_pedal(channel, pedal);
        assert_eq!(
            released.as_ref().map(seen),
            Some(lift(channel, pedal)),
            "pedal {pedal}, channel {channel}"
        );
        deliver_release(&mut pedals, released);
        pedals.track(&control(channel, pedal_controller(pedal), 127));
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "the claim ended, so the edge lifts the stored press (pedal {pedal}, channel {channel})"
        );
    });
}

/// The player's own lift already queued ends the claim when it arrives, so a
/// release behind it has nothing more to send, whether or not the instrument
/// still has the pedal down.
#[test]
fn a_claim_the_players_queued_lift_will_end_is_not_released_again() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        pedals.confirm_queued_live(&[control(channel, pedal_controller(pedal), 0)]);
        pedals.queue_live(&control(channel, pedal_controller(pedal), 0));
        assert!(
            pedals.release_pedal(channel, pedal).is_none(),
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// Stored playback holding the pedal on another channel keeps nothing on this
/// one: the release lifts the player's pedal here and leaves the other alone.
#[test]
fn a_stored_press_on_another_channel_does_not_hold_the_pedal_for_the_store() {
    for_each_pedal_and_channel(|pedal, channel| {
        let other = (channel + 1) % 16;
        let press = control(channel, pedal_controller(pedal), 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, press);
        pedals.track(&control(other, pedal_controller(pedal), 127));
        assert_eq!(
            pedals.release_pedal(channel, pedal).as_ref().map(seen),
            Some(lift(channel, pedal)),
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// A lift queued ahead of the release lifts the store's press too, so the
/// store no longer holds the pedal and the player's later press is lifted.
#[test]
fn a_stored_press_a_queued_lift_will_lift_does_not_hold_the_pedal_for_the_store() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 100));
    pedals.queue_live(&control(0, 64, 0));
    pedals.queue_live(&control(0, 64, 127));
    assert_eq!(
        pedals.release_pedal(0, SUSTAIN).as_ref().map(seen),
        Some(lift(0, SUSTAIN))
    );
}

#[test]
fn a_hold_is_released_on_its_own_pedal_and_channel_only() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(1, 64, 127));
    assert!(pedals.release_pedal(0, SUSTAIN).is_none());
    assert!(pedals.release_pedal(1, 1).is_none());
    assert!(pedals.release_pedal(1, 2).is_none());
    assert!(pedals.release_pedal(16, SUSTAIN).is_none());
    assert!(pedals.release_pedal(1, SUSTAIN).is_some());
}

/// A channel the sixteen have no room for aliases no channel: it releases
/// nothing where the player holds channel 0 or 15.
#[test]
fn a_pedal_off_the_sixteen_channels_is_released_nowhere() {
    for pedal in 0..PEDALS.len() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, pedal_controller(pedal), 127));
        deliver_live(&mut pedals, control(15, pedal_controller(pedal), 127));
        for channel in [16, 32, -1, i16::MIN, i16::MAX] {
            assert!(
                pedals.release_pedal(channel, pedal).is_none(),
                "pedal {pedal}, channel {channel}"
            );
        }
    }
}

#[test]
fn a_standing_claim_the_instrument_holds_with_the_store_ends_without_a_lift() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        pedals.track(&control(channel, pedal_controller(pedal), 127));
        assert!(
            pedals.release_pedal(channel, pedal).is_none(),
            "stored playback holds it too: nothing is sent (pedal {pedal}, channel {channel})"
        );
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "the claim ended, so the edge no longer spares it (pedal {pedal}, channel {channel})"
        );
    });
}

#[test]
fn a_queued_press_the_store_also_holds_claims_nothing_once_it_arrives() {
    for_each_pedal_and_channel(|pedal, channel| {
        let press = control(channel, pedal_controller(pedal), 127);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&press);
        pedals.track(&press);
        assert!(pedals.release_pedal(channel, pedal).is_none());
        pedals.confirm_queued_live(&[press]);
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// The queued press a release let go of is not a press the instrument takes as
/// the player's even when both it and the stored press behind it arrive.
#[test]
fn a_queued_press_a_release_let_go_claims_nothing_when_both_presses_arrive() {
    for_each_pedal_and_channel(|pedal, channel| {
        let press = control(channel, pedal_controller(pedal), 127);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&press);
        pedals.track(&press);
        assert!(pedals.release_pedal(channel, pedal).is_none());
        pedals.confirm_queued_live(&[press, press]);
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, pedal)],
            "pedal {pedal}, channel {channel}"
        );
    });
}

/// A held press (a sustain half-press) a release let go of is never shed, but
/// it is gone: a later sheddable press queued on the channel must not inherit
/// that guarantee and claim the pedal when it was the stored press that arrived.
#[test]
fn a_held_press_a_release_let_go_does_not_spare_the_next_press_from_shedding() {
    for channel in 0..16i16 {
        let mut pedals = StoredPedals::default();
        let half = control(channel, 64, 30);
        pedals.queue_live(&half);
        pedals.track(&half);
        assert!(pedals.release_pedal(channel, SUSTAIN).is_none());
        let full = control(channel, 64, 127);
        pedals.queue_live(&full);
        pedals.track(&full);
        pedals.confirm_queued_live(&[full]);
        pedals.owe_lifts();
        assert_eq!(
            edge_lifts(&mut pedals),
            vec![lift(channel, SUSTAIN)],
            "channel {channel}"
        );
    }
}

#[test]
fn a_release_a_device_refuses_owes_the_lift_for_the_pedal_the_instrument_holds() {
    for_each_pedal_and_channel(|pedal, channel| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, pedal_controller(pedal), 127));
        let released = pedals.release_pedal(channel, pedal).expect("a lift");
        pedals.refuse_live(&released);
        assert!(
            pedals.owes_live_releases(),
            "pedal {pedal}, channel {channel}"
        );
        assert_eq!(deliver_owed(&mut pedals), vec![lift(channel, pedal)]);
        assert!(!pedals.owes_live_lifts());
    });
}

#[test]
fn a_press_sent_after_a_release_claims_the_pedal_again() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    let released = pedals.release_pedal(0, SUSTAIN).expect("a lift");
    let press = control(0, 64, 127);
    pedals.queue_live(&released);
    pedals.queue_live(&press);
    pedals.confirm_queued_live(&[released, press]);
    assert!(
        pedals.release_pedal(0, SUSTAIN).is_some(),
        "the later press is the player's claim"
    );
}

#[test]
fn a_live_bend_off_centre_the_instrument_received_is_the_players_wheel() {
    for channel in 0..16i16 {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, bend(channel, 12_000));
        for other in 0..16i16 {
            let expected = if other == channel {
                WheelRelease::Recentre
            } else {
                WheelRelease::Nothing
            };
            assert_eq!(pedals.release_wheel(other), expected, "bend on {channel}");
        }
    }
}

#[test]
fn a_centred_live_bend_lets_the_wheel_go() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    deliver_live(&mut pedals, bend(2, PITCH_BEND_CENTRE));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn reset_all_controllers_the_instrument_receives_lets_the_wheel_go_live_or_stored() {
    let reset = control(2, CC_RESET_ALL_CONTROLLERS, 0);
    let mut live = StoredPedals::default();
    deliver_live(&mut live, bend(2, 12_000));
    deliver_live(&mut live, reset);
    assert_eq!(live.release_wheel(2), WheelRelease::Nothing);

    let mut stored = StoredPedals::default();
    deliver_live(&mut stored, bend(2, 12_000));
    stored.track(&reset);
    stored.confirm_queued_live(&[reset]);
    assert_eq!(stored.release_wheel(2), WheelRelease::Nothing);

    let mut other_channel = StoredPedals::default();
    deliver_live(&mut other_channel, bend(2, 12_000));
    other_channel.track(&control(3, CC_RESET_ALL_CONTROLLERS, 0));
    other_channel.confirm_queued_live(&[control(3, CC_RESET_ALL_CONTROLLERS, 0)]);
    assert_eq!(other_channel.release_wheel(2), WheelRelease::Recentre);
}

#[test]
fn a_stored_bend_after_the_players_latest_bend_lets_the_wheel_go() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    let stored = bend(2, 9_000);
    pedals.track(&stored);
    pedals.confirm_queued_live(&[stored]);
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn a_stored_bend_queued_behind_a_live_bend_ends_its_claim_in_the_same_queue() {
    let mut pedals = StoredPedals::default();
    let live = bend(2, 12_000);
    let stored = bend(2, 9_000);
    pedals.queue_live(&live);
    pedals.track(&stored);
    pedals.confirm_queued_live(&[live, stored]);
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn a_live_bend_queued_after_a_stored_one_is_the_players_wheel() {
    let mut pedals = StoredPedals::default();
    let stored = bend(2, 9_000);
    let live = bend(2, 12_000);
    pedals.track(&stored);
    pedals.queue_live(&live);
    pedals.confirm_queued_live(&[stored, live]);
    assert_eq!(pedals.release_wheel(2), WheelRelease::Recentre);
}

#[test]
fn a_refused_bend_claims_nothing_until_its_payment_arrives() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(2, 12_000));
    assert_eq!(pedals.wheel_claim, 0);
    assert_eq!(
        deliver_owed(&mut pedals),
        vec![(2, bend(2, 12_000).message)]
    );
    assert_eq!(pedals.wheel_claim, 1 << 2);
    assert_eq!(pedals.release_wheel(2), WheelRelease::Recentre);
}

#[test]
fn a_payment_of_a_centred_bend_lets_the_wheel_go() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    pedals.refuse_live(&bend(2, PITCH_BEND_CENTRE));
    deliver_owed(&mut pedals);
    assert_eq!(pedals.wheel_claim, 0);
}

#[test]
fn a_live_bend_the_buffer_shed_claims_nothing_and_is_owed() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(2, 12_000));
    pedals.confirm_queued_live(&[]);
    assert_eq!(pedals.wheel_claim, 0);
    assert!(pedals.owes_live_bends());
}

#[test]
fn a_discarded_live_bend_claims_nothing() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(2, 12_000));
    pedals.forget_queued_live();
    assert_eq!(pedals.wheel_claim, 0);
}

#[test]
fn a_bend_queued_and_not_yet_received_is_released_from_the_queue() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(2, 12_000));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Recentre);
}

#[test]
fn a_centred_bend_already_queued_needs_no_recentring() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    pedals.queue_live(&bend(2, PITCH_BEND_CENTRE));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn an_owed_bend_off_centre_is_replaced_with_the_centred_one() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(2, 12_000));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Replaced);
    assert_eq!(
        deliver_owed(&mut pedals),
        vec![(
            2,
            MidiChannelMessage::PitchBend {
                value: PITCH_BEND_CENTRE
            }
        )]
    );
}

#[test]
fn an_owed_centred_bend_needs_no_recentring_though_the_wheel_is_claimed() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    pedals.refuse_live(&bend(2, PITCH_BEND_CENTRE));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn a_payment_queued_before_a_replacement_settles_nothing() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(2, 12_000));
    let mut paid = Vec::new();
    pedals.pay_owed_live_releases(|event| {
        paid.push(event);
        true
    });
    assert_eq!(pedals.release_wheel(2), WheelRelease::Replaced);
    pedals.confirm_queued_live(&paid);
    assert!(
        pedals.owes_live_bends(),
        "the older payment's arrival does not settle the centred debt"
    );
    assert_eq!(
        deliver_owed(&mut pedals),
        vec![(
            2,
            MidiChannelMessage::PitchBend {
                value: PITCH_BEND_CENTRE
            }
        )]
    );
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

/// A stored bend the buffer shed never reached the instrument, so the wheel is
/// still where the player left it and the claim stands; one that arrived on
/// another channel moves no wheel here.
#[test]
fn a_stored_bend_that_never_arrived_leaves_the_players_wheel_claimed() {
    for channel in 0..16i16 {
        let other = (channel + 1) % 16;
        for (case, delivered) in [
            ("nothing", vec![]),
            ("another channel", vec![bend(other, 9_000)]),
        ] {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, bend(channel, 12_000));
            pedals.track(&bend(channel, 9_000));
            pedals.confirm_queued_live(&delivered);
            assert_eq!(
                pedals.release_wheel(channel),
                WheelRelease::Recentre,
                "channel {channel}, delivered {case}"
            );
        }
    }
}

/// A stored bend a discard took never arrived: it must not end the claim a bend
/// the instrument receives later sets.
#[test]
fn a_stored_bend_a_discard_took_does_not_end_a_later_claim() {
    for channel in 0..16i16 {
        let mut pedals = StoredPedals::default();
        pedals.track(&bend(channel, 9_000));
        pedals.forget_queued_live();
        pedals.refuse_live(&bend(channel, 13_000));
        deliver_owed(&mut pedals);
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Recentre,
            "channel {channel}"
        );
    }
}

/// A live bend queued on another channel after a stored bend does not undo that
/// stored bend's end of the claim here.
#[test]
fn a_live_bend_on_another_channel_does_not_spare_this_wheel_from_a_stored_bend() {
    for channel in 0..16i16 {
        let other = (channel + 1) % 16;
        let stored = bend(channel, 9_000);
        let live_elsewhere = bend(other, 12_000);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, bend(channel, 12_000));
        pedals.track(&stored);
        pedals.queue_live(&live_elsewhere);
        pedals.confirm_queued_live(&[live_elsewhere, stored]);
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Nothing,
            "stored on {channel}, live on {other}"
        );
    }
}

/// A stored bend on another channel moves no wheel here, though both arrive in
/// one queue.
#[test]
fn a_stored_bend_on_another_channel_leaves_the_players_wheel_claimed() {
    for channel in 0..16i16 {
        let other = (channel + 1) % 16;
        let live = bend(channel, 12_000);
        let stored = bend(other, 9_000);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&live);
        pedals.track(&stored);
        pedals.confirm_queued_live(&[live, stored]);
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Recentre,
            "live on {channel}, stored on {other}"
        );
    }
}

/// What another channel owes or has queued says nothing of this channel's wheel.
#[test]
fn a_bend_another_channel_owes_or_has_queued_leaves_this_wheel_alone() {
    for channel in 0..16i16 {
        let other = (channel + 1) % 16;
        let mut owing = StoredPedals::default();
        owing.refuse_live(&bend(other, 12_000));
        assert_eq!(
            owing.release_wheel(channel),
            WheelRelease::Nothing,
            "owed on {other}, released {channel}"
        );
        let mut queued = StoredPedals::default();
        queued.queue_live(&bend(other, 12_000));
        assert_eq!(
            queued.release_wheel(channel),
            WheelRelease::Nothing,
            "queued on {other}, released {channel}"
        );
    }
}

/// A bend another channel owes does not turn this channel's recentring into a
/// replacement of a debt it does not have: the centred bend is still sent.
#[test]
fn a_bend_another_channel_owes_does_not_stop_this_wheel_being_recentred() {
    for channel in 0..16i16 {
        let other = (channel + 1) % 16;
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, bend(channel, 12_000));
        pedals.refuse_live(&bend(other, 13_000));
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Recentre,
            "claimed on {channel}, owed on {other}"
        );
        assert!(
            pedals.owes_live_releases(),
            "the other channel's debt stays owed"
        );
    }
}

/// The latest position known decides, and a bend queued is later than a bend
/// owed: a centred bend queued behind an owed off-centre one leaves nothing to
/// recentre.
#[test]
fn a_centred_bend_queued_after_an_owed_one_needs_no_recentring() {
    for channel in 0..16i16 {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(channel, 12_000));
        pedals.queue_live(&bend(channel, 8_192));
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Nothing,
            "channel {channel}"
        );
    }
}

/// An off-centre bend queued behind an owed centred one is the position to let
/// go: the centred bend owed is the replacement, paid behind it.
#[test]
fn an_off_centre_bend_queued_after_an_owed_centred_one_is_replaced() {
    for channel in 0..16i16 {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(channel, 8_192));
        pedals.queue_live(&bend(channel, 12_000));
        assert_eq!(
            pedals.release_wheel(channel),
            WheelRelease::Replaced,
            "channel {channel}"
        );
    }
}

#[test]
fn a_released_wheel_is_not_released_again() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(2, 12_000));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Recentre);
    deliver_live(&mut pedals, centred_bend(2));
    assert_eq!(pedals.release_wheel(2), WheelRelease::Nothing);
}

#[test]
fn a_wheel_off_the_sixteen_channels_is_released_nowhere() {
    let mut pedals = StoredPedals::default();
    assert_eq!(pedals.release_wheel(16), WheelRelease::Nothing);
    assert_eq!(pedals.release_wheel(-1), WheelRelease::Nothing);
}
