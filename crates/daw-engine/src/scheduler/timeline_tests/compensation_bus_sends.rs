//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
// @generated-imports-end

/// Compensation is recursive: a bus that feeds another bus contributes its
/// own arrival to the next summing point, so the delays along a chain of
/// hops add up.
#[test]
fn delays_along_two_bus_hops_sum_at_the_master() {
    const FIRST_HOP: usize = 3;
    const SECOND_HOP: usize = 5;
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(51)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    harness.send(GraphCommand::SetBusOutput(50, RouteTarget::Bus(51)));

    for (effect_id, bus_id, latency) in [(900, 50, FIRST_HOP), (901, 51, SECOND_HOP)] {
        let declared = Arc::new(AtomicUsize::new(latency));
        harness.send(GraphCommand::AddPlugin(
            effect_id,
            Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
            None,
        ));
        harness.send(insert_bus_device(bus_id, effect(effect_id), 0));
        harness.send(set_latency(effect_id, latency));
    }

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        FIRST_HOP + SECOND_HOP,
        "the direct track holds for both hops, not just the last one"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![2.0; 16];
    expected[..FIRST_HOP + SECOND_HOP].fill(0.0);
    assert_eq!(left, expected);
}

/// A send lands on a bus's input, and that bus's own arrival carries on to
/// whatever it feeds. A send aimed at a bus that is itself a contributor
/// rather than the last stop is two hops from the master, and every hop
/// has to be on the path the graph compensates.
///
/// The second hop carries latency of its own, so the send's hold at the
/// bus it lands on and the master's depth are different figures: a send
/// aimed at anything but its own summing point arrives late here rather
/// than passing by coincidence.
#[test]
fn a_send_into_a_bus_feeding_another_bus_lands_with_the_track_beside_it() {
    const LATENCY: usize = 7;
    const SECOND_HOP: usize = 5;
    const MASTER_ONSET: usize = LATENCY + SECOND_HOP;
    const SEND_LEVEL: f32 = 0.5;
    const ALIGNED: f32 = 2.0 + SEND_LEVEL;
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 128);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 128);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(51)));
    harness.send(GraphCommand::SetBusOutput(50, RouteTarget::Bus(51)));
    insert_latent_device(&mut harness, 1, 900, LATENCY);
    let declared = Arc::new(AtomicUsize::new(SECOND_HOP));
    harness.send(GraphCommand::AddPlugin(
        901,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        None,
    ));
    harness.send(insert_bus_device(51, effect(901), 0));
    harness.send(set_latency(901, SECOND_HOP));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: SEND_LEVEL,
        delay: uncompensated(),
    });

    let track_one = harness
        .scheduler
        .timeline()
        .track(1)
        .expect("track 1 is in the graph");
    assert_eq!(
        track_one.send_delay_frames(50),
        Some(0),
        "the send is aimed at the depth of the bus it lands on, which its own \
         arrival already matches"
    );
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        MASTER_ONSET,
        "the direct track waits the whole path the send takes to the master"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![ALIGNED; 16];
    expected[..MASTER_ONSET].fill(0.0);
    assert_eq!(
        left, expected,
        "the send arrives at the master over both bus hops on the frame the direct \
         track and the latent track's own output arrive"
    );
    assert_eq!(
        harness.render(16).0,
        vec![ALIGNED; 16],
        "past the onset every frame carries all three routes"
    );
}

/// The level every bus-send latency row sends at.
const BUS_SEND_LEVEL: f32 = 0.5;

/// The latency on each chain of the bus-send latency graph — a genuinely
/// late device at the head of that chain, where a zero leaves it empty.
///
/// The graph: track 1 → bus A (50) → master, bus A sending into bus B
/// (51), track 2 → bus B → master, and, when `master_track` is non-zero,
/// track 3 → master. Unity faders and centred pans throughout, so a
/// pre-fader and a post-fader send carry the same level.
#[derive(Clone, Copy, Default)]
struct BusSendLatencies {
    /// Track 1's chain, ahead of bus A.
    feeder: usize,
    /// Bus A's chain, the sending bus.
    bus_a: usize,
    /// Track 2's chain: bus B's other input.
    direct: usize,
    /// Bus B's chain, behind the point the send lands on.
    bus_b: usize,
    /// Track 3's chain, routed straight to the master.
    master_track: usize,
}

impl BusSendLatencies {
    /// Where bus A's send and its output leave the strip: every hop ahead.
    fn a_arrival(self) -> usize {
        self.feeder + self.bus_a
    }

    /// The deepest arrival at bus B's input.
    fn b_depth(self) -> usize {
        self.a_arrival().max(self.direct)
    }

    /// The deepest arrival at the master.
    fn master_depth(self) -> usize {
        self.a_arrival()
            .max(self.b_depth() + self.bus_b)
            .max(self.master_track)
    }

    /// What the master carries once every route has arrived: bus A's own
    /// output, its send through bus B, track 2, and track 3 if there is one.
    fn aligned(self) -> f32 {
        let master_track = if self.master_track > 0 { 1.0 } else { 0.0 };
        1.0 + BUS_SEND_LEVEL + 1.0 + master_track
    }
}

fn insert_latent_bus_device(
    harness: &mut Harness,
    bus_id: usize,
    effect_id: usize,
    latency: usize,
) {
    let declared = Arc::new(AtomicUsize::new(latency));
    harness.send(GraphCommand::AddPlugin(
        effect_id,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        None,
    ));
    harness.send(insert_bus_device(bus_id, effect(effect_id), 0));
    harness.send(set_latency(effect_id, latency));
}

/// The bus-send latency graph, with bus A's send at `tap`.
fn bus_send_latency_harness(tap: SendTap, latencies: BusSendLatencies) -> Harness {
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 128);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 128);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(51)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    harness.send(GraphCommand::SetTrackOutput(2, RouteTarget::Bus(51)));
    if latencies.feeder > 0 {
        insert_latent_device(&mut harness, 1, 902, latencies.feeder);
    }
    if latencies.bus_a > 0 {
        insert_latent_bus_device(&mut harness, 50, 900, latencies.bus_a);
    }
    if latencies.direct > 0 {
        insert_latent_device(&mut harness, 2, 901, latencies.direct);
    }
    if latencies.bus_b > 0 {
        insert_latent_bus_device(&mut harness, 51, 903, latencies.bus_b);
    }
    if latencies.master_track > 0 {
        track_with_constant_clip(&mut harness, 3, 103, 1.0, 128);
        insert_latent_device(&mut harness, 3, 904, latencies.master_track);
    }
    harness.send(GraphCommand::AddBusSend {
        source_bus_id: 50,
        bus_id: 51,
        tap,
        level: BUS_SEND_LEVEL,
        delay: uncompensated(),
    });
    harness
}

/// Every hold the graph aimed, against the figure the law gives it, then a
/// render: everything arrives at the master on its deepest arrival and
/// not a frame before.
///
/// Bus B's input and the master are separate summing points of different
/// depth in every row that calls this, and bus B's output is one line for
/// everything summed into it, so the master meeting on one frame is also
/// the proof that the send and track 2 met at bus B.
fn assert_bus_send_aim(harness: &mut Harness, latencies: BusSendLatencies, tap: SendTap) {
    let timeline = harness.scheduler.timeline();
    let bus_a = timeline.bus(50).expect("bus A is in the graph");
    assert_eq!(
        bus_a.send_delay_frames(51),
        Some(latencies.b_depth() - latencies.a_arrival()),
        "{tap:?}: bus A's send is held to bus B's depth"
    );
    assert_eq!(
        bus_a.output_delay_frames(),
        latencies.master_depth() - latencies.a_arrival(),
        "{tap:?}: bus A's own output is held to the master's depth"
    );
    assert_eq!(
        timeline
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        latencies.b_depth() - latencies.direct,
        "{tap:?}: track 2 is held to bus B's depth"
    );
    assert_eq!(
        timeline
            .bus(51)
            .expect("bus B is in the graph")
            .output_delay_frames(),
        latencies.master_depth() - latencies.b_depth() - latencies.bus_b,
        "{tap:?}: bus B's output is held to the master's depth"
    );
    assert_ne!(
        latencies.b_depth(),
        latencies.master_depth(),
        "the row must keep bus B's depth apart from the master's"
    );

    let onset = latencies.master_depth();
    let frames = onset + 16;
    let (left, _) = harness.render(frames);
    let mut expected = vec![latencies.aligned(); frames];
    expected[..onset].fill(0.0);
    assert_eq!(
        left, expected,
        "{tap:?}: bus A's send reaches the master through bus B on the frame every other \
         route arrives"
    );
}

/// A bus's send is compensated on the law a track's is: the bus it lands
/// on is a summing point, and the send's own line holds it to that point's
/// deepest arrival.
///
/// Bus A arrives at its own chain's latency and the track feeding bus B
/// directly arrives later still, so the send out of A has to wait the
/// difference. Left unaimed it would reach B — and the master — that many
/// frames early. Bus A's own output waits as well, and a post-fader send
/// taps the strip ahead of that output line, so it must not wait twice.
#[test]
fn a_bus_send_waits_for_the_deepest_arrival_at_the_bus_it_lands_on() {
    // Bus A arrives at 7, track 2 lands on bus B at 10, bus B's chain
    // carries it to 16 at the master: the send waits 3.
    let latencies = BusSendLatencies {
        feeder: 2,
        bus_a: 5,
        direct: 10,
        bus_b: 6,
        master_track: 0,
    };
    for tap in [SendTap::PreFader, SendTap::PostFader] {
        let mut harness = bus_send_latency_harness(tap, latencies);
        assert_bus_send_aim(&mut harness, latencies, tap);
    }
}

/// A send is held to the bus it lands on, never to the master: with a
/// track routed straight to the master deeper than everything reaching
/// bus B, the two depths part, and only the send's own summing point
/// gives its hold.
#[test]
fn a_bus_send_is_held_to_the_bus_it_lands_on_not_to_the_master() {
    // Bus A arrives at 7, bus B's depth is track 2's 9, the master's is
    // track 3's 20: the send waits 2, bus A's output 13.
    let latencies = BusSendLatencies {
        feeder: 3,
        bus_a: 4,
        direct: 9,
        bus_b: 0,
        master_track: 20,
    };
    for tap in [SendTap::PreFader, SendTap::PostFader] {
        let mut harness = bus_send_latency_harness(tap, latencies);
        assert_bus_send_aim(&mut harness, latencies, tap);
    }
}

/// Taking a bus send away changes what bus B's input is waiting for, and
/// so what the master is waiting for: the removal re-aims every hold that
/// read the send's arrival.
#[test]
fn removing_a_bus_send_re_aims_the_holds_its_arrival_set() {
    // With the send, bus B's depth is bus A's 10 and the master's is bus
    // B's 25; without it, bus B's depth is track 2's 0 and the master's
    // is bus B's own chain, 15.
    let latencies = BusSendLatencies {
        feeder: 3,
        bus_a: 7,
        direct: 0,
        bus_b: 15,
        master_track: 0,
    };
    for tap in [SendTap::PreFader, SendTap::PostFader] {
        let mut harness = bus_send_latency_harness(tap, latencies);
        assert_bus_send_aim(&mut harness, latencies, tap);

        harness.send(GraphCommand::RemoveBusSend {
            source_bus_id: 50,
            bus_id: 51,
        });

        let timeline = harness.scheduler.timeline();
        let bus_a = timeline.bus(50).expect("bus A is in the graph");
        assert_eq!(bus_a.send_delay_frames(51), None);
        assert_eq!(
            bus_a.output_delay_frames(),
            15 - latencies.a_arrival(),
            "{tap:?}: bus A's output is re-aimed at the shallower master"
        );
        assert_eq!(
            timeline
                .track(2)
                .expect("track 2 is in the graph")
                .output_delay_frames(),
            0,
            "{tap:?}: track 2 no longer waits for a send that is gone"
        );
        assert_eq!(
            timeline
                .bus(51)
                .expect("bus B is in the graph")
                .output_delay_frames(),
            0,
            "{tap:?}: bus B is now the master's deepest arrival"
        );
    }
}

/// The other side of the same law: a bus send is a contributor, so when
/// the sending bus is the deepest arrival at the bus it lands on, it is
/// the send that sets that bus's depth and every other input waits for it.
#[test]
fn a_bus_send_deeper_than_the_other_inputs_sets_the_depth_of_the_bus_it_lands_on() {
    // Bus A arrives at 10 over two hops, track 2 at 0: bus B's depth is
    // the send's, and bus B's chain carries it to 16 at the master.
    let latencies = BusSendLatencies {
        feeder: 3,
        bus_a: 7,
        direct: 0,
        bus_b: 6,
        master_track: 0,
    };
    for tap in [SendTap::PreFader, SendTap::PostFader] {
        let mut harness = bus_send_latency_harness(tap, latencies);
        assert_bus_send_aim(&mut harness, latencies, tap);
    }
}

/// A bus send lands at the sending bus's whole arrival, not at its own
/// chain's latency alone: what reached bus A had already waited for the
/// latent track feeding it, and the hops add up.
#[test]
fn a_bus_send_lands_at_the_arrival_every_hop_ahead_of_it_adds_up_to() {
    // Bus A arrives at 4 + 10 = 14, so track 2 (6) waits 8; aimed at bus
    // A's chain alone (10) it would wait 4. Track 3 keeps the master at 20.
    let latencies = BusSendLatencies {
        feeder: 4,
        bus_a: 10,
        direct: 6,
        bus_b: 0,
        master_track: 20,
    };
    for tap in [SendTap::PreFader, SendTap::PostFader] {
        let mut harness = bus_send_latency_harness(tap, latencies);
        assert_bus_send_aim(&mut harness, latencies, tap);
    }
}
