//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use super::support::*;
use crate::midi::note_store::MidiNoteStore;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The chain sums an instrument's material at that instrument's own index,
/// where the signal has already taken the latency of everything ahead of
/// it. So the hold is the input's depth plus that declared prefix: aimed at
/// the depth alone, a synth spliced behind the group's own lookahead
/// limiter would lead the drums feeding the group by the limiter's latency
/// — the group aligning every source except the one it hosts itself.
#[test]
fn a_generator_after_a_latent_device_waits_for_that_device_too() {
    const AHEAD: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_latent_device_at(&mut harness, 3, 902, AHEAD, 0);
    insert_track_generator(
        &mut harness,
        3,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        1,
    );

    let (left, _) = harness.render(192);
    let mut expected = vec![2.0; 192];
    expected[..INPUT_DEPTH + AHEAD].fill(0.0);
    assert_eq!(
        left, expected,
        "the instrument joins the chain on the frame the routed-in material reaches that same point, not the frame it reached the strip's input"
    );
}

/// A bus sums its chain exactly as a track does, so an instrument behind a
/// latent device on a bus owes the same prefix. Aiming the bus generators
/// by the input's depth alone would leave a synth on a send bus early by
/// the latency of the reverb the bus exists to host.
#[test]
fn a_generator_after_a_latent_device_on_a_bus_waits_for_that_device_too() {
    const AHEAD: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    latent_track_routed_into(&mut harness, RouteTarget::Bus(50));

    harness.send(GraphCommand::AddPlugin(
        902,
        Box::new(LatentPlugin::new(
            Arc::new(AtomicUsize::new(AHEAD)),
            LATENT_PLUGIN_CAPACITY,
        )),
        None,
    ));
    harness.send(insert_bus_device(50, effect(902), 0));
    harness.send(set_latency(902, AHEAD));

    insert_bus_generator(
        &mut harness,
        50,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        1,
    );

    let (left, _) = harness.render(192);
    let mut expected = vec![2.0; 192];
    expected[..INPUT_DEPTH + AHEAD].fill(0.0);
    assert_eq!(
        left, expected,
        "the instrument on the bus joins the chain on the frame the routed-in material reaches that same point"
    );
}

/// A device released from a chain runs nowhere, so nothing feeds or reads
/// the hold it was running: kept across the release it would hand the
/// material it produced on the old strip back over the first held frames
/// after some chain takes it again. The splice that takes it ships a fresh
/// silent line and the device installs that one instead.
#[test]
fn a_reinserted_generator_takes_a_fresh_silent_hold() {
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

    // Long enough that the hold is full of the instrument's own material
    // rather than of the silence it was built with.
    harness.render(128);
    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 3,
        effect_id: 901,
    });
    harness.send(insert_track_device(3, generator(901), 0));

    let (left, _) = harness.render(128);
    let mut expected = vec![2.0; 128];
    expected[..INPUT_DEPTH].fill(1.0);
    assert_eq!(
        left, expected,
        "the re-spliced instrument owes silence for its hold, and only the routed-in track sounds meanwhile"
    );
}

/// A bypassed instrument is a device the chain still visits, so its hold
/// takes its pass like every other line: over the silence the chain clears
/// for the instrument, which drains the tail the hold was carrying and
/// fills it with the silence the un-bypass then hands back. Skipped
/// through the bypass, the line would stand still and replay the material
/// from before the switch — the burst of stale audio the rule that every
/// line is written on every block it renders exists to prevent.
#[test]
fn a_bypassed_generator_keeps_its_hold_flowing() {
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

    // Past the onset both sources are up, so what the switch does is a
    // change in a steady mix rather than a difference from silence.
    let (settled, _) = harness.render(128);
    assert_eq!(
        settled[INPUT_DEPTH..],
        vec![2.0; 128 - INPUT_DEPTH][..],
        "the instrument and the track routed into it are both sounding before the switch"
    );

    harness.send(GraphCommand::SetBypass(901, true));
    let (bypassed, _) = harness.render(128);
    let mut expected = vec![1.0; 128];
    expected[..INPUT_DEPTH].fill(2.0);
    assert_eq!(
        bypassed, expected,
        "the material the instrument produced before the bypass drains out of its hold on schedule, and only the routed-in track sounds after it"
    );

    harness.send(GraphCommand::SetBypass(901, false));
    let (restored, _) = harness.render(128);
    let mut expected = vec![2.0; 128];
    expected[..INPUT_DEPTH].fill(1.0);
    assert_eq!(
        restored, expected,
        "the silence the hold was fed while the instrument was bypassed comes back out before the instrument does"
    );
}

/// The latency an instrument declares is the frames between asking it for
/// material and getting that material back, so everything else on the
/// strip has to leave the device that late as well. Unheld, a track's clip
/// would sound the instrument's latency ahead of the arrival the chain
/// declares for it — and ahead of every sibling the graph then holds to
/// meet that arrival.
#[test]
fn a_latent_generator_holds_the_strip_material_it_joins() {
    const DECLARED: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 512);
    insert_latent_track_generator(&mut harness, 1, 901, DECLARED, 0);

    let (left, _) = harness.render(128);
    let mut expected = vec![2.0; 128];
    expected[..DECLARED].fill(0.0);
    assert_eq!(
        left, expected,
        "the clip leaves the instrument on the frame the instrument's own material does"
    );
}

/// The test above shows the hold's onset but not its content: a constant
/// clip reads identically whether the pass-through was genuinely delayed
/// or merely zeroed for the same number of frames. A ramp clip names its
/// own frame, so a dry line fed a second time somewhere — racing its
/// write head ahead and reading back the wrong slots — shows up as wrong
/// numbers here rather than the same on/off transition landing right by
/// coincidence.
#[test]
fn a_latent_generator_holds_the_ramp_content_the_strip_carries() {
    const DECLARED: usize = 32;
    const BLOCK: usize = 32;
    const CALLBACKS: usize = 4;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, BLOCK * CALLBACKS);
    insert_latent_track_generator(&mut harness, 1, 901, DECLARED, 0);

    // Rendered as separate callbacks rather than one call for the whole
    // span: a dry line fed a second time somewhere writes an extra
    // block's worth into the ring between callbacks, so only a read that
    // actually crosses a callback boundary can catch it — a single call
    // covering the whole span never gives the ring a chance to be read
    // back before that second write lands.
    let mut left = Vec::with_capacity(BLOCK * CALLBACKS);
    for _ in 0..CALLBACKS {
        left.extend(harness.render(BLOCK).0);
    }

    // The clip's own content, held back to the instrument's declared
    // latency, plus the instrument's material once its own latency has
    // passed.
    let mut expected = delayed_ramp(0, BLOCK * CALLBACKS, DECLARED);
    for sample in &mut expected[DECLARED..] {
        *sample += 1.0;
    }
    assert_eq!(
        left, expected,
        "the clip's exact ramp content arrives held to the instrument's declared latency, \
         summed with the instrument's own material"
    );
}

/// A strip's arrival is the latency its whole chain declares, generators
/// included, and the graph holds every sibling back to that figure. If the
/// instrument's latency counted at the summing point but delayed nothing
/// on the strip, the sibling would be held for a latency the strip never
/// actually took and would sound late against it.
#[test]
fn a_sibling_waits_for_a_strip_carrying_a_latent_generator() {
    const DECLARED: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 512);
    insert_latent_track_generator(&mut harness, 1, 901, DECLARED, 0);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 512);

    let (left, _) = harness.render(128);
    let mut expected = vec![3.0; 128];
    expected[..DECLARED].fill(0.0);
    assert_eq!(
        left, expected,
        "the sibling track and the strip carrying the instrument reach the master together"
    );
}

/// Bypass keeps latency, so a bypassed instrument goes on holding what
/// passes through it. Dropping the hold with the processing would shift
/// the strip against the rest of the mix on the switch — the very thing
/// keeping a bypassed device's latency exists to prevent.
#[test]
fn a_bypassed_latent_generator_still_holds_the_strip_material() {
    const DECLARED: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 512);
    insert_latent_track_generator(&mut harness, 1, 901, DECLARED, 0);
    harness.send(GraphCommand::SetBypass(901, true));

    let (left, _) = harness.render(128);
    let mut expected = vec![1.0; 128];
    expected[..DECLARED].fill(0.0);
    assert_eq!(
        left, expected,
        "only the clip sounds, and it still leaves the bypassed instrument at that instrument's declared latency"
    );
}

/// What is routed into a group passes through the group's chain like the
/// group's own material, so a latent instrument on the group holds it too.
/// Unheld, the routed-in track would leave the group ahead of the arrival
/// the group declares and reach the master early.
#[test]
fn a_latent_generator_on_a_group_holds_the_routed_in_material_too() {
    const DECLARED: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_latent_track_generator(&mut harness, 3, 901, DECLARED, 0);

    let (left, _) = harness.render(192);
    let mut expected = vec![2.0; 192];
    expected[..INPUT_DEPTH + DECLARED].fill(0.0);
    assert_eq!(
        left, expected,
        "the routed-in track leaves the group's instrument on the frame that instrument's own material does"
    );
}

/// An instrument behind a latent instrument joins the chain where the
/// signal has already taken that latency, so its hold owes the prefix a
/// latent effect there would owe. Counting only effects in that prefix
/// would leave the second instrument early by the first one's latency,
/// against the very route the group exists to meet.
#[test]
fn a_generator_behind_a_latent_generator_waits_for_that_latency_too() {
    const AHEAD: usize = 32;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    latent_track_routed_into(&mut harness, RouteTarget::Track(3));
    insert_latent_track_generator(&mut harness, 3, 901, AHEAD, 0);
    insert_track_generator(
        &mut harness,
        3,
        902,
        Box::new(ConstantGenerator { value: 1.0 }),
        1,
    );

    let (left, _) = harness.render(192);
    let mut expected = vec![3.0; 192];
    expected[..INPUT_DEPTH + AHEAD].fill(0.0);
    assert_eq!(
        left, expected,
        "the second instrument joins the chain on the frame the material already on it reaches that same point"
    );
}

/// A splice the graph refuses still arrived carrying a line, and the line
/// is heap: freeing it on the callback is exactly the drop the audio
/// thread may not perform, so it leaves over the retirement channel like
/// every other buffer the graph gives up.
#[test]
fn a_refused_generator_insert_retires_the_shipped_hold() {
    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddHostedPlugin(
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        MidiNoteStore::new(),
    ));

    // No track 7 in the graph, so the splice is refused with its line
    // still on it.
    harness.send(insert_track_device(7, generator(901), 0));

    let retired = harness
        .retired_rx
        .pop()
        .expect("the refused splice must hand its line off, never free it on the callback");
    assert!(
        matches!(
            &retired.timeline_object,
            Some(RetiredTimelineObject::Delay { _delay: _ })
        ),
        "the refused splice's own line is what leaves"
    );
}

/// An instrument on a group waits on the same input its clips do, so the
/// ceiling cutting both short is one summing point the graph could not
/// align — not two. Counting each line would report a project with more
/// misaligned routes than it has.
#[test]
fn a_clamped_generator_hold_counts_once_with_its_strips_source_line() {
    let declared = MAX_COMPENSATION_FRAMES + 1;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 3, 103, 1.0, 64);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    insert_latent_device(&mut harness, 1, 900, declared);

    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        2,
        "the group's source line and the device's own dry line are what the ceiling cut short"
    );

    insert_track_generator(
        &mut harness,
        3,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        0,
    );

    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        2,
        "the instrument waits on the input its strip's clips wait on, so the strip still counts once"
    );
}

/// A bus's input is one summing point too, and it carries no clips — so the
/// generators on it are the whole of what the ceiling can cut short there.
/// The bus counts once whatever it hosts: counting each instrument would
/// report a project with more misaligned routes than it has summing points.
#[test]
fn a_clamped_generator_hold_on_a_bus_counts_the_bus_once() {
    let declared = MAX_COMPENSATION_FRAMES + 1;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    insert_latent_device(&mut harness, 1, 900, declared);

    let base = harness.diagnostics().pdc_clamped_routes;
    assert_eq!(
        base, 1,
        "with no instrument on it the bus contributes nothing to the count, and the device's own dry line is what the ceiling cut short"
    );

    insert_bus_generator(
        &mut harness,
        50,
        901,
        Box::new(ConstantGenerator { value: 1.0 }),
        0,
    );
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        base + 1,
        "the bus's input is a summing point the ceiling could not align, and the count says so"
    );

    insert_bus_generator(
        &mut harness,
        50,
        902,
        Box::new(ConstantGenerator { value: 1.0 }),
        1,
    );
    assert_eq!(
        harness.diagnostics().pdc_clamped_routes,
        base + 1,
        "a second instrument waits on the same input, so the bus still counts once"
    );
}

/// A group aligns the strips meeting on its input against each other, and
/// what it then sums at is a further point again: a track going straight
/// to the master waits for the whole hop.
#[test]
fn a_group_aligns_its_contributors_and_carries_their_depth_onward() {
    const DEEP: usize = 7;
    const SHALLOW: usize = 3;
    let mut harness = Harness::new(48);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    track_with_constant_clip(&mut harness, 4, 104, 1.0, 64);
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    harness.send(GraphCommand::SetTrackOutput(2, RouteTarget::Track(3)));
    insert_latent_device(&mut harness, 1, 900, DEEP);
    insert_latent_device(&mut harness, 2, 901, SHALLOW);

    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .expect("track 2 is in the graph")
            .output_delay_frames(),
        DEEP - SHALLOW,
        "the shallower strip waits for the deeper one at the group's input"
    );
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(4)
            .expect("track 4 is in the graph")
            .output_delay_frames(),
        DEEP,
        "the track straight to the master waits for the whole group hop"
    );

    let (left, _) = harness.render(16);
    let mut expected = vec![3.0; 16];
    expected[..DEEP].fill(0.0);
    assert_eq!(
        left, expected,
        "the group's two strips and the direct track land on one frame"
    );
}
