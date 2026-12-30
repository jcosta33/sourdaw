use super::*;
use super::test_support::*;

/// Reset All Controllers ends the player's claim on its own channel and
/// no other.
#[test]
fn a_reset_on_one_channel_ends_the_players_claim_there_and_leaves_channel_0s() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    deliver_live(&mut pedals, control(3, 64, 127));
    deliver_live(&mut pedals, control(3, CC_RESET_ALL_CONTROLLERS, 0));
    pedals.track(&control(0, 64, 127));
    pedals.track(&control(3, 64, 127));

    pedals.owe_lifts();

    assert_eq!(
        lifts(&mut pedals),
        vec![(
            3,
            MidiChannelMessage::ControlChange {
                controller: 64,
                value: 0
            }
        )],
        "channel 3's stored press is lifted; channel 0's stays under the player's foot"
    );
}

/// A lift refused behind a press still queued owes the lift the press will
/// need, and the press, once delivered, claims nothing: a stored press
/// after it is the arrangement's.
#[test]
fn a_lift_refused_behind_a_queued_press_owes_its_lift_and_leaves_no_claim() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    pedals.confirm_queued_live(&[control(0, 64, 127)]);

    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    assert!(!pedals.owes_live_lifts());

    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();
    assert_eq!(lifts(&mut pedals).len(), 1, "the stored press is lifted");
}

/// A press the player's own queued lift follows is up by the time a later
/// refusal is read, so that refusal owes it no lift.
#[test]
fn a_press_lifted_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 127));
    pedals.queue_live(&control(0, 64, 0));
    pedals.refuse_live(&control(0, 64, 0));

    assert!(!pedals.owes_live_lifts());
}

/// A press the player's own queued Reset All Controllers follows is up by
/// the time a later refusal is read, so that refusal owes it no lift.
#[test]
fn a_press_reset_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 127));
    pedals.queue_live(&control(0, CC_RESET_ALL_CONTROLLERS, 0));
    pedals.refuse_live(&control(0, 64, 0));

    assert!(!pedals.owes_live_lifts());
}

/// A lift the instrument receives lifts the stored press under it, even
/// when a second refusal took the payment's claim on the queue.
#[test]
fn a_received_lift_lifts_a_stored_press_though_a_refusal_unmarked_its_payment() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.confirm_queued_live(&[control(0, 64, 127)]);
    pedals.refuse_live(&control(0, 64, 0));
    let paid = pay_owed_live(&mut pedals);
    pedals.refuse_live(&control(0, 64, 0));
    pedals.confirm_queued_live(&paid);

    pedals.owe_lifts();
    assert!(!pedals.owes_lifts(), "the instrument has the pedal up");
}

/// A lift owed while the player's press is still queued ahead of the
/// edge is spared, and waits for that press: delivered, the press is the
/// player's and the lift is settled without reaching the instrument;
/// shed after the edge, the lift is paid.
#[test]
fn a_lift_owed_under_a_queued_live_press_waits_for_its_delivery() {
    for (delivered, expected_lifts) in [(true, 0), (false, 1)] {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        let press = control(0, 64, 127);
        pedals.queue_live(&press);
        pedals.owe_lifts();

        assert!(
            pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
            "the press is in the queue ahead of the edge"
        );
        assert!(pedals.owes_lifts());

        let survivors = if delivered {
            vec![control(0, 64, 127)]
        } else {
            Vec::new()
        };
        pedals.confirm_queued_live(&survivors);

        assert_eq!(lifts(&mut pedals).len(), expected_lifts);
        assert!(!pedals.owes_lifts());
    }
}

/// A half press the discard took leaves no mark on the full press the
/// player makes next: that one is sheddable, so when only the stored press
/// behind it arrives, the player's press did not.
#[test]
fn a_discarded_half_press_does_not_protect_the_next_press_from_shedding() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 30));
    pedals.forget_queued_live();
    pedals.queue_live(&control(0, 64, 127));
    pedals.track(&control(0, 64, 127));
    pedals.confirm_queued_live(&[control(0, 64, 127)]);
    pedals.owe_lifts();

    assert_eq!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).len(), 1);
}

/// A queued lift and then a queued press of the player's pedal: the lift
/// reaches the instrument, which never sheds one, and a full buffer sheds
/// the press. The instrument has the pedal up, so the player's claim ends
/// and a stored press after it is lifted at the next edge.
#[test]
fn a_delivered_lift_ends_the_claim_when_the_press_queued_after_it_is_shed() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.queue_live(&control(0, 64, 0));
    pedals.queue_live(&control(0, 64, 127));
    pedals.confirm_queued_live(&[control(0, 64, 0)]);

    pedals.track(&control(0, 64, 127));
    pedals.owe_lifts();

    assert_eq!(
        lifts(&mut pedals),
        vec![(0, sustain_lift())],
        "the stored press is lifted: the player's foot is off"
    );
}

/// The player's press and a stored press of the same pedal share one
/// block, and a full buffer sheds the player's: only the stored press
/// reaches the instrument, so the player holds nothing and the edge lifts
/// the stored press. Both delivered, the pedal is the player's.
#[test]
fn a_stored_press_delivered_beside_a_shed_live_press_leaves_no_claim() {
    let live_press = control(0, 64, 127);
    let stored_press = control(0, 64, 100);
    for (case, delivered, expected_lifts) in [
        (
            "live press shed",
            vec![stored_press],
            vec![(0, sustain_lift())],
        ),
        ("both delivered", vec![live_press, stored_press], Vec::new()),
    ] {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&live_press);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&delivered);
        pedals.owe_lifts();

        assert_eq!(lifts(&mut pedals), expected_lifts, "{case}");
        assert!(!pedals.owes_lifts());
    }
}

/// The player's half-press is queued, then a refused lift ends the claim
/// and its payment is queued, then a full press is queued and a full
/// buffer sheds it. The half-press mark the refusal ended must not credit
/// the shed press: the instrument took the half-press and the lift, so the
/// player holds nothing and a later stored press meets the edge's lift.
#[test]
fn a_refused_lift_ends_the_half_press_mark_so_a_shed_press_claims_nothing() {
    let half_press = control(0, 64, 30);
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&half_press);
    pedals.refuse_live(&control(0, 64, 0));
    let mut delivered = vec![half_press];
    delivered.extend(pay_owed_live(&mut pedals));
    pedals.queue_live(&control(0, 64, 127));

    pedals.confirm_queued_live(&delivered);
    pedals.track(&control(0, 64, 100));
    pedals.owe_lifts();

    assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
}

/// An edge spares its lift for the player's press still queued ahead of
/// it, and the render then queues stored presses behind that press, the
/// older of them shed. The press is kept (the render never sheds a press
/// queued before it), so it arrives whatever the count of stored presses
/// behind it says, and the edge's debt is settled: nothing is owed.
#[test]
fn a_spared_live_press_arrives_though_stored_presses_queue_behind_it() {
    let live_press = control(0, 64, 127);
    let stored_press = control(0, 64, 100);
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

    assert!(!pedals.owes_lifts(), "the player's press arrived");
}

/// The model enumerates one channel and sustain only, so the filters that
/// tell one channel's presses and one pedal's presses apart are held here.
#[test]
fn a_press_of_the_same_pedal_on_another_channel_is_not_the_players_press() {
    assert_eq!(
        lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(1, 64, 127)]),
        sustain_lift_on_channel_0()
    );
}

#[test]
fn a_press_of_another_pedal_on_the_same_channel_is_not_the_players_press() {
    for other_pedal in [66, 67] {
        assert_eq!(
            lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(
                0,
                other_pedal,
                127
            )]),
            sustain_lift_on_channel_0(),
            "pedal {other_pedal}"
        );
    }
}

/// A half press is never shed, so it is not a sheddable press the player's
/// press could be among.
#[test]
fn a_held_half_press_of_the_pedal_is_not_the_players_press() {
    assert_eq!(
        lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(0, 64, 30)]),
        sustain_lift_on_channel_0()
    );
}

/// The same count with the press queued: it is spared, so a press of its
/// own pedal and channel is what makes the edge keep its lift.
#[test]
fn a_queued_press_of_the_pedal_on_its_channel_is_the_players_press() {
    assert!(
        lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(0, 64, 127)])
            .is_empty()
    );
}

/// A sustain half-press (below 64) is a held event the buffer never
/// sheds, so the player's half-pedal that arrives claims the pedal even
/// when the stored press queued behind it is shed. The other way round,
/// a stored half-press arriving beside the player's shed press claims
/// nothing for the player, and one arriving behind the player's press
/// that also arrived takes nothing from their claim.
#[test]
fn a_live_press_claims_the_pedal_exactly_when_it_arrives_whatever_its_value() {
    let mut pedals = StoredPedals::default();
    let half_press = control(0, 64, 30);
    pedals.queue_live(&half_press);
    pedals.track(&control(0, 64, 100));
    pedals.confirm_queued_live(&[half_press]);
    pedals.owe_lifts();
    assert!(
        lifts(&mut pedals).is_empty(),
        "no lift under the player's half-pedal"
    );
    assert!(!pedals.owes_lifts());

    let mut pedals = StoredPedals::default();
    let stored_half_press = control(0, 64, 30);
    pedals.queue_live(&control(0, 64, 127));
    pedals.track(&stored_half_press);
    pedals.confirm_queued_live(&[stored_half_press]);
    pedals.owe_lifts();
    assert_eq!(
        lifts(&mut pedals),
        vec![(0, sustain_lift())],
        "the player's press was shed, so the stored half-press is lifted"
    );

    let mut pedals = StoredPedals::default();
    let live_press = control(0, 64, 127);
    pedals.queue_live(&live_press);
    pedals.track(&stored_half_press);
    pedals.confirm_queued_live(&[live_press, stored_half_press]);
    pedals.owe_lifts();
    assert!(
        lifts(&mut pedals).is_empty(),
        "both arrived, so the player holds the pedal and nothing is lifted"
    );
    assert!(!pedals.owes_lifts());
}
