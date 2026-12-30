use super::test_support::*;
use super::*;

/// The wheel is wherever the last bend the instrument received left it,
/// so the position owed is the latest one refused.
#[test]
fn a_refused_bend_is_owed_as_the_latest_refused_position() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(2, 12_000));
    pedals.refuse_live(&bend(2, 8_192));
    pedals.refuse_live(&bend(5, 3_000));
    assert!(pedals.owes_live_bends());
    assert!(!pedals.owes_live_lifts());

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            (2, MidiChannelMessage::PitchBend { value: 8_192 }),
            (5, MidiChannelMessage::PitchBend { value: 3_000 }),
        ]
    );
    assert!(!pedals.owes_live_releases());
    assert!(!pedals.owes_live_bends());
    assert!(
        deliver_owed_live(&mut pedals).is_empty(),
        "a received bend is owed once"
    );
}

/// A lift or a bend payment queued stays owed until the instrument
/// receives it: one queued is not queued twice, and one the queue lost (a
/// bypass discarded it, or a full buffer shed the bend) is paid again.
#[test]
fn an_owed_release_the_instrument_did_not_receive_is_paid_again() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    pedals.refuse_live(&bend(0, 8_192));

    assert_eq!(pay_owed_live(&mut pedals).len(), 2);
    assert!(pay_owed_live(&mut pedals).is_empty(), "already queued");
    assert!(pedals.owes_live_lifts() && pedals.owes_live_bends());

    pedals.forget_queued_live();
    assert_eq!(
        pay_owed_live(&mut pedals).len(),
        2,
        "a discarded queue is paid again"
    );

    pedals.confirm_queued_live(&[control(0, 64, 0)]);
    assert!(!pedals.owes_live_lifts(), "the lift arrived");
    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })],
        "the shed bend is paid again"
    );
    assert!(!pedals.owes_live_releases());
}

/// Reset All Controllers centres the wheel (MIDI RP-015), so a refused one
/// owes a centred bend on its channel as well as the lifts.
#[test]
fn a_refused_reset_all_controllers_owes_the_held_pedal_and_a_centred_bend() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(1, 64, 127));
    pedals.refuse_live(&bend(1, 12_000));
    pedals.refuse_live(&control(1, CC_RESET_ALL_CONTROLLERS, 0));

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            (1, sustain_lift()),
            (1, MidiChannelMessage::PitchBend { value: 8_192 }),
        ],
        "the lift goes first, then the centred bend replaces the refused one"
    );
}

/// Reset All Controllers lifts every pedal of its channel, so a refused
/// one owes a lift for each pedal the instrument has down.
#[test]
fn a_refused_reset_all_controllers_owes_every_pedal_the_instrument_holds() {
    let mut pedals = StoredPedals::default();
    for controller in [64, 66, 67] {
        deliver_live(&mut pedals, control(1, controller, 127));
    }
    pedals.refuse_live(&control(1, CC_RESET_ALL_CONTROLLERS, 0));

    let lift = |controller| {
        (
            1,
            MidiChannelMessage::ControlChange {
                controller,
                value: 0,
            },
        )
    };
    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            lift(64),
            lift(66),
            lift(67),
            (1, MidiChannelMessage::PitchBend { value: 8_192 }),
        ]
    );
}

/// Only a bend whose payment is queued is settled by a bend that arrives:
/// one with no payment queued ahead of it is not known to be older.
#[test]
fn a_bend_arriving_settles_an_owed_bend_only_once_its_payment_is_queued() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(0, 12_000));
    deliver_live(&mut pedals, bend(0, 5_000));

    assert!(pedals.owes_live_bends());
}

/// An owed bend's payment queued behind a Reset All Controllers is the
/// later position: the reset arriving alone, the payment shed, does not
/// settle it.
#[test]
fn a_reset_arriving_without_the_bend_paid_behind_it_settles_nothing() {
    let mut pedals = StoredPedals::default();
    let reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);
    pedals.queue_live(&reset);
    pedals.refuse_live(&bend(0, 12_000));
    assert!(pedals.pay_owed_live_releases(|_| true));

    pedals.confirm_queued_live(&[reset]);

    assert!(pedals.owes_live_bends());
}

/// A lift whose payment is queued is owed but not unpaid: nothing waits
/// to be queued until that queue is read.
#[test]
fn a_queued_lift_payment_is_no_unpaid_release() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    assert!(pedals.owes_live_releases());

    assert!(pedals.pay_owed_live_releases(|_| true));

    assert!(pedals.owes_live_lifts());
    assert!(!pedals.owes_live_releases());
}

/// A bend whose payment is queued is owed but not unpaid.
#[test]
fn a_queued_bend_payment_is_no_unpaid_release() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(0, 12_000));
    assert!(pedals.owes_live_releases());

    assert!(pedals.pay_owed_live_releases(|_| true));

    assert!(pedals.owes_live_bends());
    assert!(!pedals.owes_live_releases());
}

/// Paying a lift alone answers that something was queued.
#[test]
fn paying_an_owed_lift_answers_that_one_was_queued() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));

    assert!(pedals.pay_owed_live_releases(|_| true));
}

/// Paying a bend alone answers that something was queued, as paying a
/// lift does.
#[test]
fn paying_an_owed_bend_answers_that_one_was_queued() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(0, 12_000));

    assert!(pedals.pay_owed_live_releases(|_| true));
}

#[test]
fn a_bend_the_buffer_refuses_at_payment_stays_owed() {
    let mut pedals = StoredPedals::default();
    pedals.refuse_live(&bend(0, 12_000));

    assert!(!pedals.pay_owed_live_releases(|_| false));
    assert!(pedals.owes_live_bends());
    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, MidiChannelMessage::PitchBend { value: 12_000 })]
    );
}

#[test]
fn a_discarded_lift_and_bend_are_owed_as_refused_ones() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    deliver_live(&mut pedals, bend(0, 12_000));
    pedals.queue_live(&control(0, 64, 0));
    pedals.queue_live(&bend(0, 9_000));
    pedals.queue_live(&bend(0, 8_192));
    pedals.forget_queued_live();

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            (0, sustain_lift()),
            (0, MidiChannelMessage::PitchBend { value: 8_192 }),
        ],
        "the swallowed lift, then the latest swallowed bend"
    );
    assert!(!pedals.owes_live_releases());
}

#[test]
fn a_discarded_reset_all_controllers_owes_the_held_pedal_and_a_centred_bend() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(2, 66, 127));
    pedals.queue_live(&control(2, CC_RESET_ALL_CONTROLLERS, 0));
    pedals.forget_queued_live();

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            (
                2,
                MidiChannelMessage::ControlChange {
                    controller: 66,
                    value: 0
                }
            ),
            (2, MidiChannelMessage::PitchBend { value: 8_192 }),
        ]
    );
}

#[test]
fn a_bend_refused_after_a_queued_one_stays_the_latest_through_a_discard() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(0, 12_000));
    pedals.refuse_live(&bend(0, 8_192));
    pedals.forget_queued_live();

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
    );
}

#[test]
fn a_queued_bend_the_buffer_shed_is_owed() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, bend(0, 12_000));
    pedals.queue_live(&bend(0, 8_192));
    pedals.confirm_queued_live(&[]);

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
    );
    assert!(!pedals.owes_live_releases());
}

#[test]
fn a_queued_bend_superseded_by_a_delivered_one_owes_nothing() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(0, 12_000));
    pedals.queue_live(&bend(0, 8_192));
    pedals.confirm_queued_live(&[bend(0, 8_192)]);
    assert!(!pedals.owes_live_releases());
}

/// An older owed bend is being paid when the player's next bend is
/// refused, or their Reset All Controllers with its centred wheel: the
/// older payment arriving alone leaves the wheel short of the newer
/// position, so that one stays owed until it arrives.
#[test]
fn a_bend_owed_while_an_older_payment_is_in_flight_stays_owed_until_it_arrives() {
    for refused in [bend(0, 8_192), control(0, CC_RESET_ALL_CONTROLLERS, 0)] {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(0, 12_000));
        let older_payment = pay_owed_live(&mut pedals);
        pedals.refuse_live(&refused);
        pedals.confirm_queued_live(&older_payment);

        assert!(
            pedals.owes_live_bends(),
            "{:?} is still owed",
            refused.message
        );
        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
        );
        assert!(!pedals.owes_live_releases());
    }
}

/// Reset All Controllers and then a bend are queued, and a full buffer
/// sheds the bend. The Reset All Controllers that arrives is older than
/// the bend, so the player's last position is owed and paid. Queued the
/// other way round, the Reset All Controllers is the channel's latest
/// wheel move and settles the shed bend.
#[test]
fn a_bend_shed_behind_a_delivered_reset_all_controllers_is_owed() {
    let reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&reset);
    pedals.queue_live(&bend(0, 12_000));
    pedals.confirm_queued_live(&[reset]);

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, MidiChannelMessage::PitchBend { value: 12_000 })]
    );
    assert!(!pedals.owes_live_releases());

    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(0, 12_000));
    pedals.queue_live(&reset);
    pedals.confirm_queued_live(&[reset]);

    assert!(
        !pedals.owes_live_bends(),
        "the later reset centred the wheel"
    );
}

/// The player's press and then All Notes Off are queued, and their lift
/// is refused. All Notes Off leaves the pedal down, so the press still
/// puts it down on the instrument, and the refused lift is owed.
#[test]
fn a_lift_refused_behind_a_queued_press_and_all_notes_off_is_owed() {
    let mut pedals = StoredPedals::default();
    let queued = [control(0, 64, 127), control(0, CC_ALL_NOTES_OFF, 0)];
    for event in &queued {
        pedals.queue_live(event);
    }
    pedals.refuse_live(&control(0, 64, 0));
    pedals.confirm_queued_live(&queued);

    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    assert!(!pedals.owes_live_releases());
}

/// The player's lift is refused and its owed lift is queued ahead of their
/// next press, and then their next lift is refused too. The older payment
/// lifts the pedal before that press puts it down again, so its arrival
/// does not settle the newer debt, which is paid behind the press.
#[test]
fn a_lift_owed_while_an_older_lift_payment_is_in_flight_stays_owed_until_paid() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    let mut block = pay_owed_live(&mut pedals);
    let press = control(0, 64, 127);
    pedals.queue_live(&press);
    block.push(press);
    pedals.refuse_live(&control(0, 64, 0));
    pedals.confirm_queued_live(&block);

    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    assert!(!pedals.owes_live_releases());
}

/// A live lift a discard takes owes the lift of the pedal it names, for
/// every pedal and on the last channel.
#[test]
fn a_discarded_live_lift_owes_the_lift_of_each_pedal_on_the_last_channel() {
    for controller in ALL_PEDALS {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(LAST_CHANNEL, controller, 127));
        pedals.queue_live(&control(LAST_CHANNEL, controller, 0));
        pedals.forget_queued_live();

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![pedal_lift(controller)],
            "pedal {controller}"
        );
    }
}

/// A lift the device refused is owed, whatever the pedal and channel,
/// until the instrument receives its payment.
#[test]
fn a_refused_lift_of_each_pedal_is_owed_until_the_instrument_receives_it() {
    for controller in ALL_PEDALS {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(LAST_CHANNEL, controller, 127));
        pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));

        assert!(pedals.owes_live_lifts(), "pedal {controller}: owed");
        assert!(pedals.owes_live_releases(), "pedal {controller}: unpaid");
        assert_eq!(deliver_owed_live(&mut pedals), vec![pedal_lift(controller)]);
        assert!(!pedals.owes_live_lifts(), "pedal {controller}: received");
        assert!(!pedals.owes_live_releases());
    }
}

/// A Reset All Controllers a discard takes lifts every pedal of its
/// channel on the instrument, so each one the instrument has down is owed.
#[test]
fn a_discarded_reset_owes_every_held_pedal_of_the_last_channel() {
    let mut pedals = StoredPedals::default();
    deliver_all_pedal_presses_on_last_channel(&mut pedals);
    pedals.queue_live(&control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0));
    pedals.forget_queued_live();

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![
            pedal_lift(CC_SUSTAIN),
            pedal_lift(CC_SOSTENUTO),
            pedal_lift(CC_SOFT),
            (LAST_CHANNEL, MidiChannelMessage::PitchBend { value: 8_192 }),
        ]
    );
}

/// A lift refused while the player's press is still queued owes the lift
/// of the pedal that press will put down, though the instrument has none
/// down yet.
#[test]
fn a_lift_refused_behind_a_queued_press_owes_that_pedals_lift() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(channel, controller, 127));
        pedals.refuse_live(&control(channel, controller, 0));

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
    });
}

/// A lift refused after the player's own queued lift owes nothing: the
/// pedal is up by then.
#[test]
fn a_lift_refused_after_a_queued_lift_owes_nothing_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(channel, controller, 127));
        pedals.queue_live(&control(channel, controller, 0));
        pedals.refuse_live(&control(channel, controller, 0));

        assert!(!pedals.owes_live_lifts(), "{label}");
    });
}

/// A lift the player's refusal owes for a pedal the instrument has down is
/// owed until it is paid, and the payment settles it.
#[test]
fn a_refused_lift_of_a_delivered_press_is_owed_then_settled_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        pedals.refuse_live(&control(channel, controller, 0));

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
        assert!(!pedals.owes_live_lifts(), "{label}: the payment arrived");
        assert!(deliver_owed_live(&mut pedals).is_empty(), "{label}");
    });
}

/// A refused lift ends the player's claim, so the stored press after it is
/// lifted at the next edge.
#[test]
fn a_refused_lift_ends_the_claim_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        pedals.refuse_live(&control(channel, controller, 0));
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
    });
}

/// A lift payment in flight when the same pedal is refused anew settles
/// nothing: the new debt is paid behind it.
#[test]
fn a_lift_owed_anew_beside_a_payment_in_flight_stays_owed_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let press = control(channel, controller, 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, press);
        pedals.refuse_live(&control(channel, controller, 0));
        let mut block = pay_owed_live(&mut pedals);
        pedals.queue_live(&press);
        block.push(press);
        pedals.refuse_live(&control(channel, controller, 0));
        pedals.confirm_queued_live(&block);

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
        assert!(!pedals.owes_live_releases(), "{label}");
    });
}

/// A press of the pedal the instrument receives settles the lift owed for
/// it: the pedal is down again under the player's foot.
#[test]
fn a_delivered_press_settles_the_lift_owed_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let press = control(channel, controller, 127);
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, press);
        pedals.refuse_live(&control(channel, controller, 0));
        deliver_live(&mut pedals, press);

        assert!(!pedals.owes_live_lifts(), "{label}");
    });
}
