//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use super::support::*;
use crate::midi::note_store::MidiNoteStore;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// A send is a second route out of a track, and it sums somewhere else. It
/// carries its own compensation because the bus it lands on has an arrival
/// time of its own, unrelated to the master's.
#[test]
fn two_sends_meeting_on_one_bus_arrive_on_the_same_frame() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 2 * MUTE_SETTLE_FRAMES);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 2 * MUTE_SETTLE_FRAMES);
    // Muted so the only thing reaching the master is the bus, and the
    // assertion is about the sends rather than the direct outputs. The
    // gates declick, so the mutes land before anything is placed on the
    // bus and one callback settles both strips to exact silence — the
    // send lines the assertion reads are placed after that, so the
    // latency hole they pin sits at the head of the asserted window.
    harness.send(GraphCommand::SetTrackMute(1, true));
    harness.send(GraphCommand::SetTrackMute(2, true));
    harness.render(MUTE_SETTLE_FRAMES);

    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    insert_latent_device(&mut harness, 1, 900, LATENCY);
    for track_id in [1, 2] {
        harness.send(GraphCommand::AddSend {
            track_id,
            bus_id: 50,
            tap: SendTap::PreFader,
            level: 0.5,
            delay: uncompensated(),
        });
    }

    let (left, _) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the send off the dry track waits for the send off the latent one"
    );
}

/// A bus's own devices delay everything routed through it, so a track that
/// goes straight to the master would otherwise lead the whole bus by the
/// bus's latency.
#[test]
fn a_track_direct_to_the_master_waits_for_a_latent_bus_beside_it() {
    const BUS_LATENCY: usize = 5;
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));

    let declared = Arc::new(AtomicUsize::new(BUS_LATENCY));
    harness.send(GraphCommand::AddPlugin(
        900,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        None,
    ));
    harness.send(insert_bus_device(50, effect(900), 0));
    harness.send(set_latency(900, BUS_LATENCY));

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        BUS_LATENCY,
        "the direct track holds for the bus it sums beside"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![2.0; 16];
    expected[..BUS_LATENCY].fill(0.0);
    assert_eq!(left, expected);
}

/// Latency has a ceiling — Cubase constrains past a threshold, Pro Tools
/// fixes a maximum. Past it the graph aligns as far as it can and says so,
/// rather than sizing a delay line off a figure a plugin invented.
#[test]
fn a_latency_past_the_ceiling_clamps_its_routes_and_counts_them() {
    let declared = MAX_COMPENSATION_FRAMES + 1;
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    harness.send(GraphCommand::AddPlugin(
        900,
        Box::new(ScalingPlugin { factor: 1.0 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, declared));

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        MAX_COMPENSATION_FRAMES,
        "the sibling holds as far as the ceiling allows"
    );
    let diagnostics = harness.diagnostics();
    assert_eq!(
        diagnostics.pdc_clamped_routes, 2,
        "the route that could not be aligned and the dry line the ceiling cut \
         short are both counted"
    );
    assert_eq!(
        diagnostics.pdc_max_arrival_frames, declared as u64,
        "the reported arrival is the figure declared, not the one the graph could hold"
    );

    // Two more passes over the same clamped graph. Both commands re-aim
    // routes that are already where they point, so nothing about the
    // alignment moves; a running total would read six here and name four
    // misaligned lines that do not exist.
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Master));
    harness.send(GraphCommand::SetTrackOutput(2, RouteTarget::Master));
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        2,
        "the count states what the latest pass clamped, not what every pass ever clamped"
    );

    harness.send(set_latency(900, 0));
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        0,
        "a graph the ceiling no longer cuts short reports nothing"
    );
}

/// One strip, one plugin declaring past the ceiling, no sibling to hold
/// back: every route line in the graph is aimed at zero and clamps
/// nothing, so the route lines alone report a perfectly aligned project.
/// The dry line is cut short all the same, and every bypass toggle on that
/// device shifts the strip by the difference.
#[test]
fn a_single_strip_declaring_past_the_ceiling_counts_its_dry_line_as_clamped() {
    let declared = MAX_COMPENSATION_FRAMES + 1;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    harness.send(GraphCommand::AddPlugin(
        900,
        Box::new(LatentPlugin::new(
            Arc::new(AtomicUsize::new(declared)),
            LATENT_PLUGIN_CAPACITY,
        )),
        None,
    ));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, declared));
    harness.render(16);

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(1)
            .expect("track 1 is in the graph")
            .output_delay_frames(),
        0,
        "the lone strip holds nothing: no sibling arrives ahead of it"
    );
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        1,
        "the dry line the ceiling cut short is counted where no route line is"
    );

    // Pulled back to the ceiling itself, nothing is cut short any more —
    // and a figure latched rather than recounted would still read one.
    harness.send(set_latency(900, MAX_COMPENSATION_FRAMES));
    harness.render(16);
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        0,
        "a declaration the ceiling holds exactly is not clamped"
    );
}

/// A registered but unplaced device declares like any other, and a host's
/// latency watcher goes on addressing it. No chain feeds or reads its dry
/// line and it adds nothing to any summing point's depth, so the ceiling
/// cuts nothing short until a strip takes it — and counting it meanwhile
/// would report a misaligned line the mix does not contain.
#[test]
fn a_detached_device_declaring_past_the_ceiling_is_not_counted_until_a_strip_takes_it() {
    let declared = MAX_COMPENSATION_FRAMES + 1;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);

    // A hosted registration is homed detached, so it is registered
    // without any chain holding it.
    harness.send(GraphCommand::AddHostedPlugin(
        900,
        Box::new(LatentPlugin::new(
            Arc::new(AtomicUsize::new(declared)),
            LATENT_PLUGIN_CAPACITY,
        )),
        MidiNoteStore::new(),
    ));
    harness.send(set_latency(900, declared));
    harness.render(16);

    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        0,
        "a device no chain holds runs no line the ceiling can cut short"
    );

    harness.send(insert_track_device(1, effect(900), 0));
    harness.render(16);
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        1,
        "the strip taking it puts the clamped dry line into the mix, and the count says so"
    );

    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 900,
    });
    harness.render(16);
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        0,
        "and the strip letting it go takes it back out"
    );
}

/// A track routed into another track is a group, and the destination's
/// input sums exactly as a bus's does. An arrival discarded at that hop
/// leaves the whole group early against everything beside it.
#[test]
fn a_latent_track_inside_a_group_still_meets_its_sibling_at_the_master() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    assert_eq!(
        harness.diagnostics().pdc_max_arrival_frames,
        LATENCY as u64,
        "the depth reported carries the group hop, not only what sums at the master"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![2.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the sibling at the master waits for the latent track inside the group"
    );
    assert_eq!(
        harness.render(16).0,
        vec![2.0; 16],
        "past the onset every frame carries both routes"
    );
}

/// A group carrying its own material is two sources at one point: what is
/// routed in, which has already waited, and its own clips, which have not.
///
/// The group carries a latent device of its own, so the depth of its input
/// and that depth plus its own chain are different numbers. Aiming the
/// source line at the latter would delay the group's clips past the track
/// feeding them and then delay both again through the chain.
#[test]
fn a_groups_own_clip_waits_for_the_latent_track_routed_into_it() {
    const LATENCY: usize = 7;
    const GROUP_LATENCY: usize = 2;
    const ARRIVAL: usize = LATENCY + GROUP_LATENCY;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 3, 103, 1.0, 64);
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    insert_latent_device(&mut harness, 1, 900, LATENCY);
    insert_latent_device(&mut harness, 3, 901, GROUP_LATENCY);

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(3)
            .expect("track 3 is in the graph")
            .source_delay_frames(),
        LATENCY,
        "the group's own clips are aimed at the depth of its input, not at that depth plus its own chain"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![2.0; 16];
    expected[..ARRIVAL].fill(0.0);
    assert_eq!(
        left, expected,
        "the group's clip does not sound ahead of the track feeding it, and the pair leaves the group's own device together"
    );
    assert_eq!(
        harness.render(16).0,
        vec![2.0; 16],
        "past the onset the group carries both sources"
    );
}

/// A group's own clips wait for what is routed into it, and an instrument
/// on that group is the same kind of source: it produces at zero where the
/// route has already waited. Unheld, a synth on a drum group would sound a
/// device's latency ahead of the drums feeding it — the alignment the
/// group exists to make.
#[test]
fn a_generator_on_a_group_waits_for_the_latent_track_routed_into_it() {
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_track_generator(
        &mut harness,
        3,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        0,
    );

    let (left, _) = harness.render(128);
    let mut expected = vec![2.0; 128];
    expected[..INPUT_DEPTH].fill(0.0);
    assert_eq!(
        left, expected,
        "the instrument on the group sounds on the frame the track routed into it does, not before"
    );
}

/// A bus hosts an instrument on the same terms a track does, and its input
/// is a summing point of exactly the same kind. Aiming only the tracks
/// would leave a synth on a bus early by the depth of everything routed
/// into it.
#[test]
fn a_generator_on_a_bus_waits_for_the_latent_track_routed_into_it() {
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    latent_track_routed_into(&mut harness, RouteTarget::Bus(50));
    insert_bus_generator(
        &mut harness,
        50,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        0,
    );

    let (left, _) = harness.render(128);
    let mut expected = vec![2.0; 128];
    expected[..INPUT_DEPTH].fill(0.0);
    assert_eq!(
        left, expected,
        "the instrument on the bus sounds on the frame the track routed into it does, not before"
    );
}

/// One strip can carry several instruments — the fan-in the app's chain
/// builds — and each holds its own material. A line shared between two of
/// them would take both signals in and hand back an interleaving of the
/// two, which a ramp shows and a pair of constants would hide.
#[test]
fn two_generators_on_one_strip_each_wait_their_own_hold() {
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_track_generator(&mut harness, 3, 901, Box::<RampGenerator>::default(), 0);
    insert_track_generator(
        &mut harness,
        3,
        902,
        Box::new(ConstantGenerator { value: 1.0 }),
        1,
    );

    let (left, _) = harness.render(128);
    let expected: Vec<f32> = (0..128usize)
        .map(|frame| match frame.checked_sub(INPUT_DEPTH) {
            // The routed-in constant, the second instrument's constant,
            // and the first instrument's own frame number.
            Some(produced) => produced as f32 + 2.0,
            None => 0.0,
        })
        .collect();
    assert_eq!(
        left, expected,
        "each instrument's own material comes back out of its own line, in order"
    );
}

/// The hold is the depth of what arrives at the strip's input, and nothing
/// else. A strip's own chain latency is behind the instrument, not ahead of
/// it: counting it would hold the instrument by that latency twice and put
/// it late against the very route it is meeting.
#[test]
fn a_generator_hold_is_aimed_by_input_depth_not_the_strips_own_latency() {
    const OWN_LATENCY: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_track_generator(
        &mut harness,
        3,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        0,
    );
    insert_latent_device_at(&mut harness, 3, 902, OWN_LATENCY, 1);

    let (left, _) = harness.render(192);
    let mut expected = vec![2.0; 192];
    expected[..INPUT_DEPTH + OWN_LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the instrument leaves the group's own device on the frame the routed-in material does"
    );
}
