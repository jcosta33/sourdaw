use super::test_support::*;
use super::*;

/// A stored press is down, the player lifts, presses again and sends All
/// Notes Off. Their lift reached the instrument, whether delivered at once
/// or refused and paid ahead of the press, so the stored press is
/// answered: the stop owes nothing and the player's later press stays down.
#[test]
fn a_live_lift_the_instrument_receives_answers_a_stored_press_whatever_its_fate() {
    for refused in [false, true] {
        let mut pedals = StoredPedals::default();
        let stored_press = control(0, 64, 100);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);

        let lift = control(0, 64, 0);
        let mut block = Vec::new();
        if refused {
            pedals.refuse_live(&lift);
            block = pay_owed_live(&mut pedals);
        } else {
            pedals.queue_live(&lift);
            block.push(lift);
        }
        for event in [control(0, 64, 127), control(0, CC_ALL_NOTES_OFF, 0)] {
            pedals.queue_live(&event);
            block.push(event);
        }
        pedals.confirm_queued_live(&block);
        pedals.owe_lifts();

        assert!(lifts(&mut pedals).is_empty(), "lift refused: {refused}");
        assert!(!pedals.owes_lifts());
        assert!(!pedals.owes_live_lifts());
    }
}

/// A Reset All Controllers stored playback sends lifts every pedal of its
/// channel on the instrument, so it answers the stored presses there, and
/// only there: the edge owes those presses nothing.
#[test]
fn a_stored_reset_all_controllers_answers_the_stored_presses_of_its_channel() {
    let mut pedals = StoredPedals::default();
    for controller in [CC_SUSTAIN, CC_SOSTENUTO, CC_SOFT] {
        for channel in [0, 5] {
            let press = control(channel, controller, 100);
            pedals.track(&press);
            pedals.confirm_queued_live(&[press]);
        }
    }

    let reset = control(5, CC_RESET_ALL_CONTROLLERS, 0);
    pedals.track(&reset);
    pedals.confirm_queued_live(&[reset]);
    pedals.owe_lifts();

    let mut paid = lifts(&mut pedals);
    paid.sort_by_key(|(_, message)| match message {
        MidiChannelMessage::ControlChange { controller, .. } => *controller,
        _ => 0,
    });
    let lift_on_channel_0 = |controller| {
        (
            0,
            MidiChannelMessage::ControlChange {
                controller,
                value: 0,
            },
        )
    };
    assert_eq!(
        paid,
        vec![
            lift_on_channel_0(CC_SUSTAIN),
            lift_on_channel_0(CC_SOSTENUTO),
            lift_on_channel_0(CC_SOFT),
        ],
        "channel 5 is answered by its reset; channel 0 is still owed its three"
    );
}

/// A lift payment a bypass discards never reached the instrument, so the
/// stored press under it stays engaged and the stop still lifts it.
#[test]
fn a_discarded_lift_payment_leaves_the_stored_press_engaged() {
    let mut pedals = StoredPedals::default();
    let stored_press = control(0, 64, 100);
    pedals.track(&stored_press);
    pedals.confirm_queued_live(&[stored_press]);
    pedals.refuse_live(&control(0, 64, 0));
    assert_eq!(pay_owed_live(&mut pedals).len(), 1);
    pedals.forget_queued_live();
    pedals.owe_lifts();

    assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
    assert!(
        pedals.owes_live_lifts(),
        "the discarded payment is owed again"
    );
}

/// A stop owes the stored press a lift in the block that pays the
/// player's refused lift. The paid lift answers the press once it
/// arrives, so the stop sends no second lift beside it.
#[test]
fn a_stop_beside_a_lift_payment_waits_for_its_delivery() {
    let mut pedals = StoredPedals::default();
    let stored_press = control(0, 64, 100);
    pedals.track(&stored_press);
    pedals.confirm_queued_live(&[stored_press]);
    pedals.refuse_live(&control(0, 64, 0));
    pedals.owe_lifts();

    let mut queue = queue_of(&pay_owed_live(&mut pedals));
    assert_eq!(queue.len(), 1);
    assert!(
        pay_edges(&mut pedals, &mut queue).is_empty(),
        "no second lift in the block"
    );

    pedals.confirm_queued_live(queue.as_slice());
    assert!(lifts(&mut pedals).is_empty());
    assert!(!pedals.owes_lifts());
    assert!(!pedals.owes_live_lifts());
}

/// An edge owes the stored press of each pedal on the last channel a lift,
/// and owes it until the lift reaches the instrument.
#[test]
fn an_edge_owes_the_stored_press_of_each_pedal_on_the_last_channel() {
    for controller in ALL_PEDALS {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(LAST_CHANNEL, controller, 100));
        pedals.owe_lifts();

        assert!(pedals.owes_lifts(), "pedal {controller}: owed");
        assert_eq!(lifts(&mut pedals), vec![pedal_lift(controller)]);
        assert!(!pedals.owes_lifts(), "pedal {controller}: paid");
    }
}

/// A live Reset All Controllers the instrument receives answers the stored
/// presses of its channel on every pedal, so the edge owes them nothing.
#[test]
fn a_received_live_reset_answers_every_stored_pedal_press_of_its_channel() {
    let mut pedals = StoredPedals::default();
    for controller in ALL_PEDALS {
        pedals.track(&control(LAST_CHANNEL, controller, 100));
    }
    let reset = control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0);
    pedals.queue_live(&reset);
    pedals.confirm_queued_live(&[reset]);
    pedals.owe_lifts();

    assert!(lifts(&mut pedals).is_empty());
}

/// A stored lift ends the stored press of its own pedal, and no other.
#[test]
fn a_stored_lift_ends_the_stored_press_of_each_pedal_on_each_channel() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(channel, controller, 100));
        pedals.track(&control(channel, controller, 0));
        pedals.owe_lifts();

        assert!(!pedals.owes_lifts(), "{label}: nothing is owed");
        assert!(lifts(&mut pedals).is_empty(), "{label}: nothing is paid");
    });
}

/// A stored press queued after the player's lift is the next one's: the
/// lift that arrives does not answer it.
#[test]
fn a_stored_press_after_a_queued_lift_is_not_answered_by_that_lift() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let lift = control(channel, controller, 0);
        let press = control(channel, controller, 100);
        pedals.track(&press);
        pedals.queue_live(&lift);
        pedals.track(&press);
        pedals.confirm_queued_live(&[lift, press]);
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
    });
}

/// A queued lift that arrives answers the stored press queued ahead of it.
#[test]
fn a_queued_live_lift_answers_the_stored_press_ahead_of_it_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let lift = control(channel, controller, 0);
        pedals.track(&control(channel, controller, 100));
        pedals.queue_live(&lift);
        pedals.confirm_queued_live(&[lift]);
        pedals.owe_lifts();

        assert!(lifts(&mut pedals).is_empty(), "{label}");
    });
}

/// The edge's own lift, delivered, settles the debt it was queued for.
#[test]
fn a_delivered_edge_lift_settles_its_debt_for_each_pedal_and_channel() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
        assert!(!pedals.owes_lifts(), "{label}: the lift arrived");
    });
}

/// The press an edge spared its lift for leaves the stored press queued
/// after the edge engaged, for each pedal.
#[test]
fn a_spared_edge_leaves_the_next_passs_press_engaged_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let press = control(channel, controller, 127);
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
            "{label}: the lift is spared"
        );
        pedals.track(&press);
        pedals.confirm_queued_live(&[press, press]);
        pedals.owe_lifts();

        assert!(
            pedals.owes_lifts(),
            "{label}: the next pass's press is down"
        );
    });
}

/// The player's lift, All Notes Off and Reset All Controllers each end a
/// claim the instrument was handed, for each pedal and channel.
#[test]
fn every_ending_of_the_claim_lets_the_next_stored_press_be_lifted_for_each_pedal() {
    let channel_endings = [Some(CC_ALL_NOTES_OFF), Some(CC_RESET_ALL_CONTROLLERS), None];
    for channel_ending in channel_endings {
        for_each_pedal_and_channel(|controller, channel, label| {
            let ending = channel_ending.unwrap_or(controller);
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            deliver_live(&mut pedals, control(channel, ending, 0));
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label} ended by controller {ending}"
            );
        });
    }
}

/// A spared edge lift settles the stored press under the player's press
/// that arrives, for each pedal and channel: it is owed nothing later.
#[test]
fn a_spared_edge_settles_the_stored_press_of_its_own_pedal_once_the_press_arrives() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let press = control(channel, controller, 127);
        let mut pedals = StoredPedals::default();
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        pay_edges(&mut pedals, &mut queue_of(&[press]));
        pedals.confirm_queued_live(&[press]);
        pedals.owe_lifts();

        assert!(!pedals.owes_lifts(), "{label}: the stored press is settled");
    });
}
