use super::test_support::*;
use super::*;

/// The player's lift was queued and a bypass discarded it: the lift never
/// arrived, but the player let go, so the claim ends and a stored press
/// after it is lifted at the next edge.
#[test]
fn a_discarded_live_lift_ends_the_claim() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.queue_live(&control(0, 64, 0));
    pedals.forget_queued_live();
    let stored_press = control(0, 64, 100);
    pedals.track(&stored_press);
    pedals.confirm_queued_live(&[stored_press]);
    pedals.owe_lifts();

    assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
}

/// Reset All Controllers and All Notes Off each end the player's claim on
/// every pedal of the channel, so a stored press after either is lifted at
/// the next edge.
#[test]
fn reset_and_all_notes_off_end_the_claim_on_every_pedal_of_the_last_channel() {
    for ending in [CC_RESET_ALL_CONTROLLERS, CC_ALL_NOTES_OFF] {
        let mut pedals = StoredPedals::default();
        deliver_all_pedal_presses_on_last_channel(&mut pedals);
        deliver_live(&mut pedals, control(LAST_CHANNEL, ending, 0));
        for controller in ALL_PEDALS {
            pedals.track(&control(LAST_CHANNEL, controller, 100));
        }
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![
                pedal_lift(CC_SUSTAIN),
                pedal_lift(CC_SOSTENUTO),
                pedal_lift(CC_SOFT),
            ],
            "controller {ending}"
        );
    }
}

/// A press the player's own queued Reset All Controllers follows is up by
/// the time a later refusal is read, for every pedal of the channel.
#[test]
fn every_pedal_press_reset_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
    let mut pedals = StoredPedals::default();
    for controller in ALL_PEDALS {
        pedals.queue_live(&control(LAST_CHANNEL, controller, 127));
    }
    pedals.queue_live(&control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0));
    for controller in ALL_PEDALS {
        pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));
    }

    assert!(!pedals.owes_live_lifts());
}

/// The player's queued press claims its pedal only when it arrives, and a
/// full buffer shedding it leaves the stored press behind it to be lifted.
#[test]
fn a_queued_live_press_claims_the_pedal_only_when_it_arrives_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let live = control(channel, controller, 127);
        let stored = control(channel, controller, 100);

        let mut shed = StoredPedals::default();
        shed.queue_live(&live);
        shed.track(&stored);
        shed.track(&stored);
        shed.confirm_queued_live(&[stored, stored]);
        shed.owe_lifts();
        assert_eq!(
            lifts(&mut shed),
            vec![lift_on(channel, controller)],
            "{label}: the player's press was shed"
        );

        let mut arrived = StoredPedals::default();
        arrived.queue_live(&live);
        arrived.track(&stored);
        arrived.track(&stored);
        arrived.confirm_queued_live(&[live, stored, stored]);
        arrived.owe_lifts();
        assert!(
            lifts(&mut arrived).is_empty(),
            "{label}: the player's press arrived"
        );
        assert!(!arrived.owes_lifts(), "{label}: nothing is owed");
    });
}

/// A press queued anew drops the spare the last one had, so the stored
/// presses behind it can shed it.
#[test]
fn a_live_press_queued_anew_drops_the_spare_of_the_press_before_it() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let live = control(channel, controller, 127);
        let stored = control(channel, controller, 100);
        let mut pedals = StoredPedals::default();
        pedals.track(&stored);
        pedals.queue_live(&live);
        pedals.spare_queued_presses(queue_of(&[live]).as_slice());
        pedals.queue_live(&live);
        pedals.track(&stored);
        pedals.track(&stored);
        pedals.confirm_queued_live(&[stored, stored]);
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}: the older spare no longer holds"
        );
    });
}

/// A press queued anew restarts the count of stored presses behind it.
#[test]
fn a_live_press_queued_anew_restarts_the_count_of_stored_presses_behind_it() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let live = control(channel, controller, 127);
        let stored = control(channel, controller, 100);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&live);
        pedals.track(&stored);
        pedals.track(&stored);
        pedals.queue_live(&live);
        pedals.track(&stored);
        pedals.confirm_queued_live(&[live, stored]);
        pedals.owe_lifts();

        assert!(
            lifts(&mut pedals).is_empty(),
            "{label}: the press arrived beside the one stored press after it"
        );
    });
}

/// A press the queued lift follows does not claim the pedal once
/// delivered, though more presses arrive than were stored behind it.
#[test]
fn a_press_lifted_in_the_queue_claims_nothing_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let live = control(channel, controller, 127);
        let lift = control(channel, controller, 0);
        let stored = control(channel, controller, 100);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&live);
        pedals.queue_live(&lift);
        pedals.track(&stored);
        pedals.confirm_queued_live(&[live, lift, stored]);
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
    });
}

/// An All Notes Off or Reset All Controllers queued behind the player's
/// press keeps it from claiming the pedal.
#[test]
fn a_press_followed_by_a_channel_release_in_the_queue_claims_nothing() {
    for ending in [CC_ALL_NOTES_OFF, CC_RESET_ALL_CONTROLLERS] {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let release = control(channel, ending, 0);
            let stored = control(channel, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&live);
            pedals.queue_live(&release);
            pedals.track(&stored);
            pedals.confirm_queued_live(&[live, release, stored]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label} behind controller {ending}"
            );
        });
    }
}

/// A claim stands through a later queue that carries something else.
#[test]
fn a_standing_claim_survives_a_queue_that_moves_something_else_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        deliver_live(&mut pedals, bend(channel, 12_000));
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();

        assert!(lifts(&mut pedals).is_empty(), "{label}");
    });
}

/// A refused lift behind a queued press marks that press up, so it claims
/// nothing once delivered.
#[test]
fn a_press_behind_a_refused_lift_claims_nothing_once_delivered_for_each_pedal() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let live = control(channel, controller, 127);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&live);
        pedals.refuse_live(&control(channel, controller, 0));
        pedals.confirm_queued_live(&[live]);
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}"
        );
    });
}

/// A queued lift of one pedal never touches the half-press mark of
/// another: a sustain half-press that is held still arrives.
#[test]
fn another_pedals_lift_leaves_the_held_sustain_press_unshed() {
    for lifted in [CC_SOSTENUTO, CC_SOFT] {
        for channel in CHANNELS_UNDER_TEST {
            for refused in [false, true] {
                let half_press = control(channel, CC_SUSTAIN, 30);
                let lift = control(channel, lifted, 0);
                let stored = control(channel, CC_SUSTAIN, 100);
                let mut pedals = StoredPedals::default();
                pedals.queue_live(&half_press);
                if refused {
                    pedals.refuse_live(&lift);
                } else {
                    pedals.queue_live(&lift);
                }
                pedals.track(&stored);
                pedals.confirm_queued_live(&[half_press, lift, stored]);
                pedals.owe_lifts();

                assert!(
                    lifts(&mut pedals).is_empty(),
                    "CC{lifted} lift on channel {channel}, refused {refused}: \
                     the held half-press arrived"
                );
            }
        }
    }
}

/// A held sustain half-press queued on a channel protects no other pedal's
/// queued press there: the stored presses behind it shed it all the same.
#[test]
fn a_held_sustain_press_does_not_protect_another_pedals_queued_press_from_shedding() {
    for controller in [CC_SOSTENUTO, CC_SOFT] {
        for channel in CHANNELS_UNDER_TEST {
            let half_press = control(channel, CC_SUSTAIN, 30);
            let live = control(channel, controller, 127);
            let stored = control(channel, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&half_press);
            pedals.queue_live(&live);
            pedals.track(&stored);
            pedals.track(&stored);
            pedals.confirm_queued_live(&[half_press, stored, stored]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "CC{controller} on channel {channel}: the player's press was shed"
            );
        }
    }
}

/// A player's lift still queued ends the claim of its own pedal for an
/// edge decided beside it, so the stored press queued after it is lifted.
#[test]
fn a_queued_lift_ends_the_claim_of_its_own_pedal_at_an_edge() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        pedals.queue_live(&control(channel, controller, 0));
        pedals.track(&control(channel, controller, 100));
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}: the claim ended in the queue"
        );
    });
}

/// A player's lift a discard took ends the claim of its own pedal, so the
/// stored press after it is lifted at the next edge, for each pedal and
/// channel.
#[test]
fn a_discarded_live_lift_ends_the_claim_of_its_own_pedal_for_each_pedal_and_channel() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        let stored_press = control(channel, controller, 100);
        deliver_live(&mut pedals, control(channel, controller, 127));
        pedals.queue_live(&control(channel, controller, 0));
        pedals.forget_queued_live();
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![lift_on(channel, controller)],
            "{label}: the claim ended with the discarded lift"
        );
    });
}
