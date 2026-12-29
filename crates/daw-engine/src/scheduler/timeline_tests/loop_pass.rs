//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::Arc;

use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::transport_map::LoopRegion;
// @generated-imports-end

mod loop_pass_scope {
    use super::*;
    use crate::timeline::{ClipPassScope, LoopPass};

    const LOOP_START: u64 = 512;
    const LOOP_END: u64 = 1_536;
    const LOOP_FRAMES: usize = (LOOP_END - LOOP_START) as usize;
    const CLIP_FRAMES: u64 = 64;
    /// Each scope plays its own level, so a frame names the clip it came
    /// from: a wrong pass shows as the wrong level, not just as noise.
    const EVERY_LEVEL: f32 = 1.0;
    const ENTRY_LEVEL: f32 = 10.0;
    const AFTER_WRAP_LEVEL: f32 = 100.0;
    const EVERY_AT: u64 = 600;
    const ENTRY_AT: u64 = 700;
    /// The wrapped onset lands on the loop start itself, the frame a
    /// pass after a wrap begins on and the entry pass also walks.
    const AFTER_WRAP_AT: u64 = LOOP_START;

    fn level_clip(
        clip_id: usize,
        start: u64,
        level: f32,
        scope: ClipPassScope,
    ) -> Box<TimelineClip> {
        let material: Arc<[f32]> = vec![level; CLIP_FRAMES as usize].into();
        TimelineClip::new(
            clip_id,
            material,
            [].into(),
            placement(start, 0, CLIP_FRAMES),
            ClipPlayback::at_gain(1.0),
        )
        .with_pass_scope(scope)
    }

    fn scoped_loop() -> Harness {
        let mut harness = Harness::new(32);
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        for clip in [
            level_clip(1, EVERY_AT, EVERY_LEVEL, ClipPassScope::EveryPass),
            level_clip(2, ENTRY_AT, ENTRY_LEVEL, ClipPassScope::EntryPass),
            level_clip(3, AFTER_WRAP_AT, AFTER_WRAP_LEVEL, ClipPassScope::AfterWrap),
        ] {
            harness.send(GraphCommand::AddClip(1, clip));
        }
        harness.send(GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: LOOP_START,
            end_frame: LOOP_END,
        }));
        harness
    }

    /// The level each loop frame carries on one pass, from the pass's
    /// first frame (the loop start) to its last.
    fn pass_levels(every: bool, entry: bool, after_wrap: bool) -> Vec<f32> {
        let mut levels = vec![0.0; LOOP_FRAMES];
        let mut lay = |at: u64, level: f32| {
            let from = (at - LOOP_START) as usize;
            levels[from..from + CLIP_FRAMES as usize].fill(level);
        };
        if every {
            lay(EVERY_AT, EVERY_LEVEL);
        }
        if entry {
            lay(ENTRY_AT, ENTRY_LEVEL);
        }
        if after_wrap {
            lay(AFTER_WRAP_AT, AFTER_WRAP_LEVEL);
        }
        levels
    }

    /// Entered from the loop start, the first pass plays the every-pass
    /// and entry-only clips and leaves the wrapped onset silent; every pass
    /// after a wrap plays the wrapped onset at the loop start and never the
    /// entry-only clip. An engine without scopes plays all three on every
    /// pass; one that counted the entry as a wrap plays the wrapped onset
    /// on the first pass.
    #[test]
    fn each_scope_sounds_on_the_passes_it_names() {
        let mut harness = scoped_loop();
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));

        let (entry_pass, _) = harness.render(LOOP_FRAMES);
        assert_eq!(entry_pass, pass_levels(true, true, false));
        assert_eq!(harness.scheduler.transport_position().loop_wraps, 1);

        for wrap in 2..=3 {
            let (later_pass, _) = harness.render(LOOP_FRAMES);
            assert_eq!(later_pass, pass_levels(true, false, true), "pass {wrap}");
        }
    }

    /// A seam inside one callback splits it, and the part after the seam
    /// is already a later pass: the wrapped onset sounds right at the seam
    /// and the entry-only clip does not, with no block boundary between.
    #[test]
    fn the_pass_changes_on_the_seam_sample_inside_one_callback() {
        let mut harness = scoped_loop();
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));

        let (left, _) = harness.render(LOOP_FRAMES * 2);
        let mut expected = pass_levels(true, true, false);
        expected.extend(pass_levels(true, false, true));
        assert_eq!(left, expected);
    }

    /// A locate starts a new entry pass even after many wraps, and so does
    /// play start after a stop: the wrapped onset falls silent again and
    /// the entry-only clip sounds again.
    #[test]
    fn a_locate_or_a_restart_begins_a_new_entry_pass() {
        let mut harness = scoped_loop();
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        harness.render(LOOP_FRAMES);
        let (wrapped, _) = harness.render(LOOP_FRAMES);
        assert_eq!(wrapped, pass_levels(true, false, true));

        harness.send(GraphCommand::SeekFrames(LOOP_START));
        let (located, _) = harness.render(LOOP_FRAMES);
        assert_eq!(located, pass_levels(true, true, false), "after a locate");
        let (wrapped_again, _) = harness.render(LOOP_FRAMES);
        assert_eq!(wrapped_again, pass_levels(true, false, true));

        // Stopped right on the seam's far side, then started in place.
        harness.send(GraphCommand::SetTransport(TransportState::default()));
        harness.playing();
        let (restarted, _) = harness.render(LOOP_FRAMES);
        assert_eq!(restarted, pass_levels(true, true, false), "after a restart");
    }

    /// A session with no active loop never wraps, so every block is its
    /// entry pass: an entry-only clip plays and a wrapped onset does not.
    #[test]
    fn without_a_loop_every_block_is_the_entry_pass() {
        let mut harness = scoped_loop();
        harness.send(GraphCommand::SetLoopRegion(LoopRegion::default()));
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    // Every transport event that can invalidate the pass, and what
    // `loop_pass` becomes. The engine's pass must agree with the two
    // producers that cut material by pass: the clip programme
    // (`splitPlaybackAtLoopSeam`, re-sent for a new region by
    // `replaceNativeLiveClipProgramme`) and the automation writer, which
    // re-arms an entry span from the playhead on a locate, a start and a
    // region change. Pass-scoped clips hold no state of their own; the
    // pass is the only state, and a re-cut programme is read against it.
    //
    // | Event                                   | `loop_pass` becomes  | Why                                                                                   |
    // |-----------------------------------------|----------------------|---------------------------------------------------------------------------------------|
    // | Loop seam closes (`advance_playhead`)   | after-wrap           | the playhead returned to the loop start; the delayed tail is owed from here on       |
    // | Play start (stopped -> rolling)         | entry                | no seam has closed in a play that has not rendered; the writer arms an entry span     |
    // | Play restated while rolling             | unchanged            | not a start; the playhead did not move                                                |
    // | Stop                                    | entry                | whatever plays next starts a pass of its own                                          |
    // | Locate (`SeekFrames`)                   | entry                | the playhead left the pass it was in; the writer re-arms from the new position        |
    // | Loop region moved                       | entry                | a wrap of the old region says nothing about the new one; clips are re-cut for it      |
    // | Loop toggled off                        | entry                | nothing wraps; straight play hears the entry material (delayed pre-loop audio)       |
    // | Loop toggled on                         | entry                | no seam of the region just enabled has closed yet                                     |
    // | Loop length changed, playhead inside it | entry                | a new region; the writer and the clip re-send both restart from the playhead         |
    // | Tempo or meter moves the seam's frames  | entry                | it arrives as a changed region (maps and region install together)                     |
    // | Tempo or meter map alone, region same   | unchanged            | the seam did not move; the pass the playhead is in still holds                        |
    // | Region restated unchanged               | unchanged            | a maps install re-sends it; resetting would silence the wrapped tail mid-pass        |
    // | New engine (rate change, rebuild,       | entry                | a scheduler starts with no seam closed; a session restart also starts the transport  |
    // |   session restart)                      |                      |                                                                                       |
    // | Clip re-send (`clear-clips` + clips)    | unchanged            | the parts are cut for the installed region and read against the pass already in force|

    #[derive(Debug, PartialEq)]
    enum Heard {
        Entry,
        AfterWrap,
        Other,
    }

    /// Render the next loop's worth of frames and name the pass it
    /// sounded as; an exact frame match, reported in one word on failure.
    fn assert_next_pass(harness: &mut Harness, expected: Heard) {
        let (left, _) = harness.render(LOOP_FRAMES);
        let heard = if left == pass_levels(true, true, false) {
            Heard::Entry
        } else if left == pass_levels(true, false, true) {
            Heard::AfterWrap
        } else {
            Heard::Other
        };
        assert_eq!(heard, expected);
    }

    fn wrapped_once() -> Harness {
        let mut harness = scoped_loop();
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        harness.render(LOOP_FRAMES);
        assert_eq!(harness.scheduler.loop_pass, LoopPass::AfterWrap);
        harness
    }

    fn region(enabled: bool, start_frame: u64, end_frame: u64) -> GraphCommand {
        GraphCommand::SetLoopRegion(LoopRegion {
            enabled,
            start_frame,
            end_frame,
        })
    }

    #[test]
    fn a_play_start_begins_an_entry_pass() {
        let mut harness = scoped_loop();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        // A pass left standing by a path that never stopped the transport.
        harness.scheduler.loop_pass = LoopPass::AfterWrap;
        harness.playing();
        assert_next_pass(&mut harness, Heard::Entry);
    }

    #[test]
    fn a_play_restated_while_rolling_keeps_its_pass() {
        let mut harness = wrapped_once();
        harness.playing();
        assert_next_pass(&mut harness, Heard::AfterWrap);
    }

    #[test]
    fn a_stop_ends_the_pass() {
        let mut harness = wrapped_once();
        harness.send(GraphCommand::SetTransport(TransportState::default()));
        assert_eq!(harness.scheduler.loop_pass, LoopPass::Entry);
    }

    #[test]
    fn a_locate_begins_an_entry_pass() {
        let mut harness = wrapped_once();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    /// The reviewed case: after one wrap the loop moves ahead of the
    /// playhead, so the clips at the old region play straight through on
    /// their first approach — entry material, never the wrapped tail.
    #[test]
    fn moving_the_loop_ahead_of_the_playhead_begins_an_entry_pass() {
        let mut harness = wrapped_once();
        harness.send(region(true, LOOP_END, LOOP_END + LOOP_FRAMES as u64));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    #[test]
    fn turning_the_loop_off_begins_an_entry_pass() {
        let mut harness = wrapped_once();
        harness.send(region(false, LOOP_START, LOOP_END));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    #[test]
    fn turning_the_loop_on_begins_an_entry_pass() {
        let mut harness = scoped_loop();
        harness.send(region(false, LOOP_START, LOOP_END));
        harness.playing();
        harness.send(GraphCommand::SeekFrames(LOOP_START));
        // A pass left standing from before the loop was turned off.
        harness.scheduler.loop_pass = LoopPass::AfterWrap;
        harness.send(region(true, LOOP_START, LOOP_END));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    #[test]
    fn changing_the_loop_length_under_the_playhead_begins_an_entry_pass() {
        let mut harness = wrapped_once();
        assert_eq!(
            harness.scheduler.transport_position().playhead_frame,
            LOOP_START
        );
        harness.send(region(true, LOOP_START, LOOP_END + 64));
        assert_next_pass(&mut harness, Heard::Entry);
    }

    fn maps_at(beats_per_minute: f64) -> GraphCommand {
        GraphCommand::SetTransportMaps(Box::new(crate::transport_map::TransportMaps {
            tempo: crate::transport_map::TempoMap::new(
                &[crate::transport_map::TempoSegment {
                    start_frame: 0,
                    beats_per_minute,
                }],
                48_000.0,
            )
            .expect("a flat map is well formed"),
            time_signature: crate::transport_map::TimeSignatureMap::flat(4, 4)
                .expect("4/4 is well formed"),
            sample_rate: 48_000.0,
        }))
    }

    /// A tempo edit installs the maps and the region together; at the new
    /// tempo the same loop in beats spans other frames.
    #[test]
    fn a_tempo_change_that_moves_the_seam_begins_an_entry_pass() {
        let mut harness = wrapped_once();
        harness.send_in_one_drain([maps_at(60.0), region(true, LOOP_START, LOOP_END * 2)]);
        assert_next_pass(&mut harness, Heard::Entry);
    }

    #[test]
    fn a_maps_install_that_restates_the_region_keeps_the_pass() {
        let mut harness = wrapped_once();
        harness.send_in_one_drain([maps_at(120.0), region(true, LOOP_START, LOOP_END)]);
        assert_next_pass(&mut harness, Heard::AfterWrap);
    }

    #[test]
    fn a_new_engine_begins_an_entry_pass() {
        let harness = Harness::new(32);
        assert_eq!(harness.scheduler.loop_pass, LoopPass::Entry);
    }

    /// The producer's re-send replaces the clips, never the pass: parts
    /// cut for the installed region are read against the pass in force.
    #[test]
    fn a_clip_re_send_keeps_the_pass() {
        let mut harness = wrapped_once();
        harness.send_in_one_drain(
            [1, 2, 3]
                .map(|clip_id| GraphCommand::RemoveClip(1, clip_id))
                .into_iter()
                .chain(
                    [
                        level_clip(4, EVERY_AT, EVERY_LEVEL, ClipPassScope::EveryPass),
                        level_clip(5, ENTRY_AT, ENTRY_LEVEL, ClipPassScope::EntryPass),
                        level_clip(
                            6,
                            AFTER_WRAP_AT,
                            AFTER_WRAP_LEVEL,
                            ClipPassScope::AfterWrap,
                        ),
                    ]
                    .map(|clip| GraphCommand::AddClip(1, clip)),
                ),
        );
        assert_next_pass(&mut harness, Heard::AfterWrap);
    }
}
