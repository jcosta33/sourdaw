use super::test_support::*;
use super::*;

#[test]
fn a_stop_lifts_exactly_the_pedals_stored_playback_holds_down() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 100));
    pedals.track(&control(3, 66, 127));
    pedals.track(&control(1, 67, 30)); // a switch below 64 holds nothing
    pedals.track(&control(2, 64, 90));
    pedals.track(&control(2, 64, 0)); // pressed then lifted by the lane
    pedals.track(&control(0, 1, 127)); // the mod wheel is no pedal

    pedals.owe_lifts();

    assert_eq!(
        lifts(&mut pedals),
        vec![
            (
                0,
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 0
                }
            ),
            (
                3,
                MidiChannelMessage::ControlChange {
                    controller: 66,
                    value: 0
                }
            ),
        ]
    );
    assert!(!pedals.owes_lifts());
    pedals.owe_lifts();
    assert!(lifts(&mut pedals).is_empty(), "a paid lift is owed once");
}

/// Sustain is a continuous position: the lightest touch above 0 holds it.
#[test]
fn the_lightest_sustain_press_is_lifted_at_an_edge() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 1));
    pedals.owe_lifts();
    assert_eq!(lifts(&mut pedals).len(), 1);
}

/// A switch pedal engages from the 64 the MIDI specification sets.
#[test]
fn a_switch_pedal_engages_from_64_and_not_below() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 66, 64));
    pedals.track(&control(1, 66, 63));
    pedals.owe_lifts();
    assert_eq!(lifts(&mut pedals).len(), 1);
}

#[test]
fn nothing_is_owed_without_a_transport_edge() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    assert!(lifts(&mut pedals).is_empty());
}

#[test]
fn a_pedal_the_lane_lifts_before_payment_is_owed_nothing() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    pedals.track(&control(0, 64, 0));
    assert!(lifts(&mut pedals).is_empty());
    assert!(!pedals.owes_lifts());
}

#[test]
fn a_refused_lift_stays_owed_and_the_pedal_stays_down() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(5, 64, 127));
    pedals.owe_lifts();

    assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
    assert!(pedals.owes_lifts());
    assert_eq!(lifts(&mut pedals).len(), 1);
}

#[test]
fn paying_an_edge_lift_answers_that_one_was_queued() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();

    assert!(
        pedals.pay_owed(&mut MidiEventBuffer::new(), |queue, event| queue
            .try_push(event))
    );
    assert!(
        !pedals.pay_owed(&mut MidiEventBuffer::new(), |queue, event| queue
            .try_push(event))
    );
}

/// An edge's answer ends with its queue: a lift arriving for the next
/// edge's debt, whose payment was refused, answers nothing.
#[test]
fn an_answered_edge_does_not_answer_the_next_edges_refused_debt() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert_eq!(lifts(&mut pedals).len(), 1);

    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
    pedals.queue_live(&bend(0, 12_000));
    pedals.confirm_queued_live(&[control(0, 64, 0), bend(0, 12_000)]);

    assert!(pedals.owes_lifts());
}

/// The stored press the player's standing claim spared an edge lift for is
/// no longer the arrangement's to lift: the next edge owes it nothing.
#[test]
fn a_stored_press_under_a_standing_claim_is_owed_nothing_at_the_next_edge() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty());

    pedals.owe_lifts();

    assert!(!pedals.owes_lifts());
}

/// A second edge in the same queue spares the player's press again, and
/// the stored press between the two edges is then the one it spared the
/// lift for: nothing of it stays engaged.
#[test]
fn a_second_spared_edge_covers_the_stored_press_between_the_two() {
    let mut pedals = StoredPedals::default();
    let press = control(0, 64, 127);
    pedals.track(&press);
    pedals.queue_live(&press);
    pedals.owe_lifts();
    assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
    pedals.track(&press);
    pedals.owe_lifts();
    assert!(pay_edges(&mut pedals, &mut queue_of(&[press, press])).is_empty());

    pedals.confirm_queued_live(&[press, press]);

    pedals.owe_lifts();
    assert!(!pedals.owes_lifts());
}

/// A spared edge ends with its queue: the player pressing later settles
/// nothing for the next edge's debt, whose payment was refused.
#[test]
fn a_spared_edge_does_not_settle_the_next_edges_refused_debt() {
    let mut pedals = StoredPedals::default();
    let press = control(0, 64, 127);
    pedals.track(&press);
    pedals.queue_live(&press);
    pedals.owe_lifts();
    assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
    pedals.confirm_queued_live(&[press, press]);
    deliver_live(&mut pedals, control(0, 64, 0));

    pedals.track(&press);
    pedals.owe_lifts();
    assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
    deliver_live(&mut pedals, press);

    assert!(pedals.owes_lifts());
}

/// A standing claim settles the edge's debt at once. A queue the instrument
/// has been handed leaves nothing queued, so no later confirmation is
/// waited on.
#[test]
fn a_standing_claim_settles_the_edge_debt_without_waiting_for_a_queue() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();

    assert!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty());

    assert!(!pedals.owes_lifts());
}

/// A stored press queued after the edge is the next pass's: the player's
/// press settles the edge's debt but leaves that press engaged.
#[test]
fn a_spared_edge_leaves_the_stored_press_queued_after_it_engaged() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    let press = control(0, 64, 127);
    pedals.queue_live(&press);
    pedals.owe_lifts();
    assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
    pedals.track(&control(0, 64, 127));

    pedals.confirm_queued_live(&[press, control(0, 64, 127)]);

    pedals.owe_lifts();
    assert!(pedals.owes_lifts(), "the next pass's press is still down");
}

/// An edge debt is answered by the lift the edge queued for it. A lift
/// that arrives for a debt whose payment was refused is not that lift, so
/// the debt stays owed until the next payment settles it.
#[test]
fn a_lift_arriving_does_not_answer_a_debt_whose_payment_was_refused() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
    pedals.queue_live(&bend(0, 12_000));

    pedals.confirm_queued_live(&[control(0, 64, 0), bend(0, 12_000)]);

    assert!(pedals.owes_lifts());
}

/// A stored press is down when an edge owes it a lift, and a lift reaches
/// the instrument in the same queue: the player's, a refused lift's owed
/// payment, or the edge's own. A stored press after it in that queue is
/// the next pass's: the old debt is answered and never lifts it.
#[test]
fn a_delivered_lift_answers_the_edge_debt_and_spares_the_next_passs_press() {
    let lift = control(0, 64, 0);
    let next_press = control(0, 64, 127);
    for answer in ["queued live lift", "owed lift payment", "edge lift"] {
        let mut pedals = StoredPedals::default();
        let stored_press = control(0, 64, 127);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);
        let mut queue = MidiEventBuffer::new();
        match answer {
            "queued live lift" => {
                pedals.queue_live(&lift);
                assert!(queue.try_push(lift));
            }
            "owed lift payment" => {
                pedals.refuse_live(&lift);
                queue = queue_of(&pay_owed_live(&mut pedals));
            }
            _ => {}
        }
        pedals.owe_lifts();

        let edge_lifts = pay_edges(&mut pedals, &mut queue);
        let expected_edge_lifts = usize::from(answer == "edge lift");
        assert_eq!(edge_lifts.len(), expected_edge_lifts, "{answer}");
        pedals.track(&next_press);
        assert!(queue.try_push(next_press));
        pedals.confirm_queued_live(queue.as_slice());

        assert!(
            lifts(&mut pedals).is_empty(),
            "{answer}: the next pass's press stays down"
        );
        assert!(!pedals.owes_lifts(), "{answer}");
        pedals.owe_lifts();
        assert_eq!(
            lifts(&mut pedals),
            vec![(0, sustain_lift())],
            "{answer}: the next edge lifts the next pass's press"
        );
    }
}

/// The old debt answered on channel 0 leaves channel 1's alone: its lift
/// is paid, and a stored press after the edge on channel 0 stays down.
#[test]
fn a_debt_answered_on_one_channel_leaves_another_channels_lift_owed() {
    let mut pedals = StoredPedals::default();
    let stored = [
        control(0, 64, 127),
        control(1, 64, 127),
        control(1, 66, 127),
    ];
    for event in &stored {
        pedals.track(event);
    }
    pedals.confirm_queued_live(&stored);
    let lift = control(0, 64, 0);
    pedals.queue_live(&lift);
    pedals.owe_lifts();

    let mut queue = queue_of(&[lift]);
    assert_eq!(
        pay_edges(&mut pedals, &mut queue),
        vec![
            (1, sustain_lift()),
            (
                1,
                MidiChannelMessage::ControlChange {
                    controller: 66,
                    value: 0
                }
            ),
        ],
        "channel 1's pedals are lifted beside channel 0's live lift"
    );
    let next_press = control(0, 64, 127);
    pedals.track(&next_press);
    assert!(queue.try_push(next_press));
    pedals.confirm_queued_live(queue.as_slice());

    assert!(!pedals.owes_lifts());
    pedals.owe_lifts();
    assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
}

/// An edge lift a bypass discards with its queue never reached the
/// instrument, so it is still owed and paid at the next block.
#[test]
fn an_edge_lift_a_discard_takes_is_paid_again() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert_eq!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).len(), 1);
    pedals.forget_queued_live();

    assert!(pedals.owes_lifts());
    assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
    assert!(!pedals.owes_lifts());
}

/// A live press queued at the drain's end is spared whatever stored
/// presses queue behind it, for every pedal and on the last channel.
#[test]
fn a_live_press_queued_at_the_drains_end_is_spared_for_each_pedal() {
    for controller in ALL_PEDALS {
        let live_press = control(LAST_CHANNEL, controller, 127);
        let stored_press = control(LAST_CHANNEL, controller, 100);
        let mut pedals = StoredPedals::default();
        pedals.track(&stored_press);
        pedals.queue_live(&live_press);
        pedals.owe_lifts();
        let mut queue = queue_of(&[live_press]);
        assert!(pay_edges(&mut pedals, &mut queue).is_empty());
        pedals.spare_queued_presses(queue.as_slice());

        pedals.track(&stored_press);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[live_press, stored_press]);

        assert!(
            !pedals.owes_lifts(),
            "pedal {controller}: the press arrived"
        );
    }
}

/// A pedal a later stored event lifted before payment is owed nothing, and
/// its debt is struck off, for each pedal and channel.
#[test]
fn a_pedal_lifted_before_payment_is_struck_off_for_each_pedal_and_channel() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();
        pedals.track(&control(channel, controller, 0));

        assert!(
            pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty(),
            "{label}: nothing is paid"
        );
        assert!(!pedals.owes_lifts(), "{label}: the debt is struck off");
    });
}

/// A lift queued ahead of the edge answers the debt of its own pedal once
/// it arrives: nothing is paid and nothing stays owed, for each pedal and
/// channel.
#[test]
fn a_lift_queued_ahead_of_the_edge_settles_its_own_pedals_debt_when_it_arrives() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let lift = control(channel, controller, 0);
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();
        pedals.queue_live(&lift);

        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[lift])).is_empty(),
            "{label}: the queued lift answers the edge"
        );
        pedals.confirm_queued_live(&[lift]);

        assert!(!pedals.owes_lifts(), "{label}: the lift arrived");
    });
}

/// A standing claim settles the edge debt of its own pedal at once, even
/// while another pedal's press waits in the queue: only a press of the
/// pedal itself makes the edge wait for the queue.
#[test]
fn a_standing_claim_settles_its_debt_at_once_beside_another_pedals_queued_press() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let other = if controller == CC_SUSTAIN {
            CC_SOSTENUTO
        } else {
            CC_SUSTAIN
        };
        let other_press = control(channel, other, 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();
        pedals.queue_live(&other_press);

        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[other_press])).is_empty(),
            "{label}: the player's foot spares the lift"
        );

        assert!(
            !pedals.owes_lifts(),
            "{label}: the standing claim settled the debt without the queue"
        );
        pedals.owe_lifts();
        assert!(
            !pedals.owes_lifts(),
            "{label}: the settled stored press is owed nothing at the next edge"
        );
    });
}

/// A second edge in the same queue spares the player's press again, and
/// the stored press between the two edges is then covered by it, for each
/// pedal and channel.
#[test]
fn a_second_spared_edge_covers_the_stored_press_between_the_two_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let press = control(channel, controller, 127);
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
            "{label}: the first edge is spared"
        );
        pedals.track(&press);
        pedals.owe_lifts();
        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[press, press])).is_empty(),
            "{label}: the second edge is spared"
        );
        pedals.confirm_queued_live(&[press, press]);
        pedals.owe_lifts();

        assert!(
            !pedals.owes_lifts(),
            "{label}: the stored press between the edges is covered"
        );
    });
}

/// An owed live lift paid ahead of the edge in the same queue answers the
/// stored press of its own pedal: the edge pays no second lift, and
/// nothing stays owed once the payment arrives, for each pedal and channel.
#[test]
fn an_owed_live_lift_paid_ahead_of_the_edge_answers_its_own_pedals_stored_press() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let press = control(channel, controller, 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, press);
        pedals.track(&press);
        pedals.refuse_live(&control(channel, controller, 0));
        pedals.owe_lifts();
        let paid = pay_owed_live(&mut pedals);
        let mut queue = queue_of(&paid);

        assert!(
            pay_edges(&mut pedals, &mut queue).is_empty(),
            "{label}: the payment ahead answers the edge"
        );
        pedals.confirm_queued_live(&paid);

        assert!(!pedals.owes_lifts(), "{label}: the payment arrived");
    });
}
