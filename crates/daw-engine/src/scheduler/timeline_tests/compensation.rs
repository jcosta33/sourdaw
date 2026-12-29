//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::NativePlugin;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// A latent device on one track alone would pull that track late against
/// every sibling — the classic "one plugin and the whole mix flams".
#[test]
fn a_latent_track_and_its_sibling_reach_the_master_on_the_same_frame() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 64);
    track_with_constant_clip(&mut harness, 2, 102, 1.0, 64);
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    let (left, right) = harness.render(16);
    let mut expected = vec![2.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the compensated sibling stays silent for exactly as long as the \
         latent track takes to sound"
    );
    assert_eq!(right, left);

    let (later, _) = harness.render(16);
    assert_eq!(
        later,
        vec![2.0; 16],
        "past the onset every frame carries both tracks"
    );
}

/// A plugin may re-declare its latency mid-session — a mode switch, an
/// oversampling change. Every route that meets it has to be re-aimed, or
/// the mix stays flammed for the rest of the session.
#[test]
fn a_latency_change_realigns_the_mix_within_one_block() {
    const FIRST: usize = 7;
    const SECOND: usize = 11;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, 128);
    track_with_ramp_clip(&mut harness, 2, 102, 128);
    let declared = insert_latent_device(&mut harness, 1, 900, FIRST);

    harness.render(16);

    // The plugin's own delay and the figure it declares move together, as
    // they do when a plugin flags a change and the host re-queries it.
    declared.store(SECOND, Ordering::Relaxed);
    harness.send(set_latency(900, SECOND));

    let (left, _) = harness.render(16);
    let aligned: Vec<f32> = delayed_ramp(16, 16, SECOND)
        .iter()
        .map(|sample| sample * 2.0)
        .collect();
    assert_eq!(
        left, aligned,
        "both tracks arrive at the new latency from the first block after the change"
    );
}

/// Bypass is not a latency change. Cubase and Reaper both keep a bypassed
/// device's delay in the mix, because dropping it would jump every other
/// route in the project each time a user auditions one plugin.
#[test]
fn a_bypassed_latent_device_keeps_holding_its_track_back() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, 128);
    track_with_ramp_clip(&mut harness, 2, 102, 128);
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    harness.render(16);
    harness.send(GraphCommand::SetBypass(900, true));

    // The device ran on the block before, and its dry line was fed the
    // signal it was handed, so the line already holds the last LATENCY
    // frames of the ramp. The switch reads straight on from where the
    // device left off: no hole and no jump on the block it happens.
    let (across_the_switch, _) = harness.render(16);
    let aligned_across: Vec<f32> = delayed_ramp(16, 16, LATENCY)
        .iter()
        .map(|sample| sample * 2.0)
        .collect();
    assert_eq!(
        across_the_switch, aligned_across,
        "the block the bypass lands on continues the ramp rather than costing a block of fill"
    );

    let (left, _) = harness.render(32);
    let aligned: Vec<f32> = delayed_ramp(32, 32, LATENCY)
        .iter()
        .map(|sample| sample * 2.0)
        .collect();
    assert_eq!(
        left, aligned,
        "a bypassed latent device runs its dry line, so the mix does not move"
    );
}

/// A dry line only reads while its device is bypassed, but it has to be
/// written on every block the chain visits the device: left standing while
/// the device runs, it replays the audio that was passing through it when
/// the device was last bypassed. Auditioning a plugin over a passage and
/// switching it back out would burst the start of that passage into the
/// mix.
#[test]
fn a_device_bypassed_again_after_running_reads_current_audio_rather_than_the_last_bypass() {
    const LATENCY: usize = 7;
    const ONSET: u64 = 64;
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    // Silent until ONSET, so the audio standing in the line during the
    // first bypass and the audio passing through it later are different
    // numbers rather than the same constant.
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            101,
            vec![1.0; 192].into(),
            [].into(),
            placement(ONSET, 0, 192),
            ClipPlayback::at_gain(1.0),
        ),
    ));
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    // Bypassed over the silent passage: the line fills with silence.
    harness.send(GraphCommand::SetBypass(900, true));
    harness.render(16);
    harness.render(16);

    // Then the device runs, across the onset and for two blocks past it.
    harness.send(GraphCommand::SetBypass(900, false));
    for _ in 0..4 {
        harness.render(16);
    }

    harness.send(GraphCommand::SetBypass(900, true));
    let (left, right) = harness.render(16);

    assert_eq!(
        left,
        vec![1.0; 16],
        "the line hands back the material the device was being fed, not the silence \
         it last held while bypassed"
    );
    assert_eq!(right, left);
}

/// The master insert chain runs its own active feed, over the whole mix
/// rather than one strip's signal. A line left standing there replays the
/// last bypass exactly as one on a track chain does.
#[test]
fn a_master_insert_bypassed_again_after_running_reads_current_audio_rather_than_the_last_bypass(
) {
    const LATENCY: usize = 7;
    const ONSET: u64 = 64;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_onset_clip(&mut harness, 1, 101, ONSET, 192);

    let declared = Arc::new(AtomicUsize::new(LATENCY));
    harness.send(GraphCommand::AddEffect(
        900,
        PluginCore::Native(Box::new(LatentPlugin::new(
            declared,
            LATENT_PLUGIN_CAPACITY,
        ))),
        None,
    ));
    harness.send(set_latency(900, LATENCY));

    // Bypassed over the silent passage: the line fills with silence.
    harness.send(GraphCommand::SetBypass(900, true));
    harness.render(16);
    harness.render(16);

    // Then the device runs on the mix, across the onset and past it.
    harness.send(GraphCommand::SetBypass(900, false));
    for _ in 0..4 {
        harness.render(16);
    }

    harness.send(GraphCommand::SetBypass(900, true));
    let (left, right) = harness.render(16);

    assert_eq!(
        left,
        vec![1.0; 16],
        "the master chain's line hands back the mix it was being fed, not the silence \
         it last held while bypassed"
    );
    assert_eq!(right, left);
}

/// Records the block length every pass hands it, so a divergence between
/// the ask a callback made and the frames the master chain ran over is
/// readable off the device rather than inferred from the mix.
struct BlockLengthRecordingPlugin {
    frames_seen: Arc<AtomicUsize>,
}

impl NativePlugin for BlockLengthRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
        self.frames_seen.fetch_add(num_samples, Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "block-length-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// The master insert chain runs on the same clock domain as the strip
/// render: an ask past [`MAX_CALLBACK_FRAMES`] renders exactly that many
/// frames of timeline, so the master chain over the same callback must run
/// over exactly those frames — the unclamped ask would process a tail the
/// timeline never wrote.
#[test]
fn a_master_insert_processes_exactly_the_clamped_frames_when_the_ask_exceeds_the_callback_ceiling(
) {
    const ASK: usize = MAX_CALLBACK_FRAMES + 64;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, ASK);

    let frames_seen = Arc::new(AtomicUsize::new(0));
    harness.send(GraphCommand::AddEffect(
        900,
        PluginCore::Native(Box::new(BlockLengthRecordingPlugin {
            frames_seen: Arc::clone(&frames_seen),
        })),
        None,
    ));

    let (left, right) = harness.render(ASK);

    assert_eq!(
        frames_seen.load(Ordering::Relaxed),
        MAX_CALLBACK_FRAMES,
        "the master insert runs over exactly the frames the timeline rendered, \
         never the unclamped ask"
    );
    // Nothing may touch the tail the clamped render never wrote: the
    // timeline stopped at the ceiling and the master chain followed it.
    assert_eq!(
        &left[MAX_CALLBACK_FRAMES..],
        &[0.0; ASK - MAX_CALLBACK_FRAMES][..]
    );
    assert_eq!(
        &right[MAX_CALLBACK_FRAMES..],
        &[0.0; ASK - MAX_CALLBACK_FRAMES][..]
    );
}

/// A bypassed master insert's dry line walks only the frames the buffers
/// hold: the ask is a request, and the line indexes the pair it was handed
/// by the clamped count rather than past it.
#[test]
fn a_bypassed_master_inserts_dry_line_walks_only_the_frames_the_buffers_hold() {
    const LATENCY: usize = 5;
    const BUFFER: usize = 256;
    const ASK: usize = 1024;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, BUFFER);

    harness.send(GraphCommand::AddEffect(
        900,
        PluginCore::Native(Box::new(LatentPlugin::new(
            Arc::new(AtomicUsize::new(LATENCY)),
            LATENT_PLUGIN_CAPACITY,
        ))),
        None,
    ));
    harness.send(set_latency(900, LATENCY));
    harness.send(GraphCommand::SetBypass(900, true));

    // An ask larger than the pair itself, the shape of a callback whose
    // sample count outruns the buffers: only the clamped count exists in
    // them, so a pass indexing the ask would run past the slice.
    let mut left = vec![0.0; BUFFER];
    let mut right = vec![0.0; BUFFER];
    harness.scheduler.process_block(&mut left, &mut right, ASK);

    // Returning is the pin; the content says the line walked exactly the
    // frames the buffers hold — the constant, delayed by the declared
    // latency, reading silence ahead of it.
    let mut expected = vec![0.0; BUFFER];
    expected[LATENCY..].fill(1.0);
    assert_eq!(left, expected);
    assert_eq!(right, expected);
}

/// A route line holding nothing is written all the same. Skipped, it
/// freezes with the audio it held when its hold was dropped, and the next
/// hold the graph aims it at bursts that era into every sibling route.
#[test]
fn a_route_line_at_zero_hold_is_written_so_a_later_hold_never_replays_it() {
    const FIRST: usize = 8;
    const SECOND: usize = 4;
    const THIRD: usize = 8;
    let mut harness = Harness::new(64);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, 256);
    // Carries latency and nothing else, so the master reads track 1's
    // contribution alone and every assertion is about its hold.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    insert_latent_device(&mut harness, 2, 900, FIRST);

    let (held, _) = harness.render(16);
    assert_eq!(
        held,
        delayed_ramp(0, 16, FIRST),
        "the sibling waits the latent track's depth"
    );

    // The latent track goes, taking its device out of every chain: the
    // hold drops to zero, and the graph runs on for two blocks with the
    // line writing but reading nothing back.
    harness.send(GraphCommand::RemoveTrack(2));
    let (unheld, _) = harness.render(32);
    assert_eq!(
        unheld,
        delayed_ramp(16, 32, 0),
        "with nothing left to wait for the sibling plays where it stands"
    );

    // A new latent track, at a shallower figure than the first: the line
    // reads the frames just behind its write head, which are the ones it
    // took while it was holding nothing.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    let declared = insert_latent_device(&mut harness, 2, 901, SECOND);
    let (re_aimed, _) = harness.render(16);
    assert_eq!(
        re_aimed,
        delayed_ramp(48, 16, SECOND),
        "the re-aimed line reads on from the passage it was just written with"
    );

    // Deeper, across a line that never stopped: still a read-offset jump.
    declared.store(THIRD, Ordering::Relaxed);
    harness.send(set_latency(901, THIRD));
    let (deeper, _) = harness.render(16);
    assert_eq!(
        deeper,
        delayed_ramp(64, 16, THIRD),
        "deepening the hold reads further back into current audio, never into the \
         era the line spent at zero"
    );
}

/// A device whose track was torn down under it is in no chain at all:
/// nothing feeds its dry line and nothing reads it. Left standing, the
/// line hands the removed track's audio back the moment a chain takes the
/// device again.
#[test]
fn a_device_detached_by_a_removed_track_restarts_its_dry_line_from_silence() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 256);
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    // Runs, so the line fills with the track's material.
    harness.render(16);

    harness.send(GraphCommand::SetBypass(900, true));
    harness.send(GraphCommand::RemoveTrack(1));
    harness.render(16);

    // The same device on a new track, still bypassed, so the line is what
    // hands the strip's signal on.
    track_with_constant_clip(&mut harness, 1, 102, 1.0, 256);
    harness.send(insert_track_device(1, effect(900), 0));

    let (left, right) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the re-placed device's line owes silence for its own hold rather than \
         replaying the audio it held when its track was removed"
    );
    assert_eq!(right, left);
}

/// A hosted plugin is homed detached, so taking it off a strip returns it
/// to the same nowhere a torn-down strip leaves it in: no chain feeds its
/// dry line and no pass reads it. The release route owes the restart
/// exactly as the teardown route does.
#[test]
fn a_hosted_device_taken_off_a_track_restarts_its_dry_line_from_silence() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 256);

    let declared = Arc::new(AtomicUsize::new(LATENCY));
    harness.send(GraphCommand::AddHostedPlugin(
        900,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, LATENCY));

    // Runs, so the line fills with the track's material.
    harness.render(16);

    harness.send(GraphCommand::SetBypass(900, true));
    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 900,
    });
    harness.render(16);

    // Back on the same strip, still bypassed, so the line is what hands
    // the strip's signal on.
    harness.send(insert_track_device(1, effect(900), 0));

    let (left, right) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the re-placed plugin's line owes silence for its own hold rather than \
         replaying the audio it held when the strip let it go"
    );
    assert_eq!(right, left);
}
