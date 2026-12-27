use super::{DeviceHarness, DEVICE_CHANNELS};
use crate::offline::OfflineRenderer;
use crate::playback_windows::{
    PlaybackCompletionError, PlaybackReadError, PlaybackWindowReader, PlaybackWindowRequest,
    PLAYBACK_WINDOW_FRAMES, PLAYBACK_WINDOW_SLOTS,
};
use crate::plugin_slot::TransportState;
use crate::scheduler::GraphCommand;
use crate::timeline::{
    ClipFade, ClipPassScope, ClipPlacement, ClipPlayback, ClipWindow, TimelineClip, TimelineTrack,
};
use crate::transport_map::{LoopRegion, MIN_LOOP_FRAMES};

const TRACK: usize = 1;
const CLIP: usize = 7;
const REVISION: u64 = 13;
const PAGE: u64 = PLAYBACK_WINDOW_FRAMES as u64;

/// Distinct per frame and channel, including all the frames a stale read
/// could cover in a locate or wrap.
fn sequence(frame: u64) -> [f32; 2] {
    let code = frame % 16_381;
    [
        ((code + 1) as f32) / 32768.0,
        -((2 * code + 3) as f32) / 32768.0,
    ]
}

fn stale_sequence(frame: u64) -> [f32; 2] {
    let [left, right] = sequence(frame);
    [-left, -right]
}

fn new_clip(
    placement: ClipPlacement,
    source_frames: u64,
    revision: u64,
) -> (Box<TimelineClip>, PlaybackWindowReader) {
    TimelineClip::new_windowed(
        CLIP,
        placement,
        ClipPlayback::at_gain(1.0),
        revision,
        source_frames,
    )
    .expect("unity-rate source admitted")
}

fn install(
    harness: &mut DeviceHarness,
    placement: ClipPlacement,
    source_frames: u64,
) -> PlaybackWindowReader {
    let (clip, reader) = new_clip(placement, source_frames, REVISION);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(TRACK)));
    harness.send(GraphCommand::AddClip(TRACK, clip));
    play(harness, true);
    reader
}

fn place(length_frames: u64) -> ClipPlacement {
    ClipPlacement {
        start_frame: 0,
        source_offset_frames: 0,
        length_frames,
    }
}

fn play(harness: &mut DeviceHarness, is_playing: bool) {
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing,
        ..TransportState::default()
    }));
}

fn request(reader: &mut PlaybackWindowReader) -> PlaybackWindowRequest {
    reader.next_request().expect("callback requested a window")
}

fn fill(
    reader: &mut PlaybackWindowReader,
    request: PlaybackWindowRequest,
    samples: fn(u64) -> [f32; 2],
) {
    reader
        .complete(request, request.source_revision, |pcm| {
            for (index, pair) in pcm.iter_mut().enumerate() {
                *pair = samples(request.start_frame + index as u64);
            }
            Ok(pcm.len())
        })
        .expect("reader completed its pending request");
}

fn callback(harness: &mut DeviceHarness, frames: usize, playhead: u64, wraps: u64) -> Vec<f32> {
    let mut pcm = vec![1.0; frames * DEVICE_CHANNELS];
    #[cfg(debug_assertions)]
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut pcm, DEVICE_CHANNELS, 0));
    #[cfg(not(debug_assertions))]
    harness.renderer.render(&mut pcm, DEVICE_CHANNELS, 0);
    let position = harness.position.snapshot();
    assert_eq!(
        position.playhead_frame, playhead,
        "playhead after native callback"
    );
    assert_eq!(
        position.loop_wraps, wraps,
        "wrap count after native callback"
    );
    pcm
}

fn assert_pcm(output: &[f32], expected: impl IntoIterator<Item = [f32; 2]>) {
    let actual: Vec<_> = output.iter().copied().map(f32::to_bits).collect();
    let expected: Vec<_> = expected.into_iter().flatten().map(f32::to_bits).collect();
    assert_eq!(
        actual, expected,
        "native callback must use the current frame"
    );
}

fn silence(output: &[f32]) {
    assert_pcm(output, std::iter::repeat_n([0.0; 2], output.len() / 2));
}

#[test]
fn late_window_locate_resumes_at_the_current_source_frame() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(32), 32);
    silence(&callback(&mut harness, 4, 4, 0));
    let old = request(&mut reader);
    harness.send(GraphCommand::SeekFrames(8));
    silence(&callback(&mut harness, 2, 10, 0));
    let current = request(&mut reader);
    assert_eq!(old.start_frame, current.start_frame);
    assert_ne!(old.playback_epoch, current.playback_epoch);
    // The held reply finishes after the locate and covers frames 10..12.
    // A range-only admission would play it.
    fill(&mut reader, old, stale_sequence);
    silence(&callback(&mut harness, 2, 12, 0));
    fill(&mut reader, current, sequence);

    let output = callback(&mut harness, 4, 16, 0);
    assert_pcm(&output, (12..16).map(sequence));
    let diagnostics = reader.diagnostics();
    assert_eq!(diagnostics.underruns, 1);
    assert_eq!(diagnostics.stale_replies, 1);
    assert_eq!(diagnostics.retained_windows, 1);
    assert_eq!(diagnostics.outstanding_reads, 0);
    println!(
        "locate: playheads 4, 10, 12, 16; stereo bits {:?}; {diagnostics:?}",
        output.into_iter().map(f32::to_bits).collect::<Vec<_>>()
    );
}

#[test]
fn late_window_rejects_held_pcm_across_an_in_callback_loop_seam() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(PAGE), PAGE);
    let start = 1024;
    let end = start + MIN_LOOP_FRAMES;
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: start,
        end_frame: end,
    }));
    harness.send(GraphCommand::SeekFrames(end - 2));

    silence(&callback(&mut harness, 1, end - 1, 0));
    let held = request(&mut reader);
    silence(&callback(&mut harness, 4, start + 3, 1));
    let wrapped = request(&mut reader);
    assert_eq!(held.start_frame, wrapped.start_frame);
    assert_ne!(held.playback_epoch, wrapped.playback_epoch);

    fill(&mut reader, held, stale_sequence);
    silence(&callback(&mut harness, 4, start + 7, 1));
    assert_eq!(reader.diagnostics().stale_replies, 1);
    fill(&mut reader, wrapped, sequence);
    let output = callback(&mut harness, 4, start + 11, 1);
    assert_pcm(&output, (start + 7..start + 11).map(sequence));
    let diagnostics = reader.diagnostics();
    assert_eq!(diagnostics.underruns, 1);
    println!(
        "inside-callback wrap: seam {end}->{start}; playhead {}; stereo bits {:?}; {diagnostics:?}",
        start + 11,
        output.into_iter().map(f32::to_bits).collect::<Vec<_>>()
    );
}

#[test]
fn late_window_primes_each_callback_edge_wrap() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(PAGE), PAGE);
    let start = 64;
    let end = start + MIN_LOOP_FRAMES;
    let period = MIN_LOOP_FRAMES as usize;
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: start,
        end_frame: end,
    }));
    harness.send(GraphCommand::SeekFrames(start));
    silence(&callback(&mut harness, period, start, 1));
    let entry = request(&mut reader);
    let first_wrap = request(&mut reader);
    assert_ne!(entry.playback_epoch, first_wrap.playback_epoch);
    fill(&mut reader, entry, stale_sequence);

    silence(&callback(&mut harness, period, start, 2));
    let second_wrap = request(&mut reader);
    assert_ne!(first_wrap.playback_epoch, second_wrap.playback_epoch);
    fill(&mut reader, first_wrap, stale_sequence);
    fill(&mut reader, second_wrap, sequence);
    assert_pcm(
        &callback(&mut harness, period, start, 3),
        (start..end).map(sequence),
    );
    assert_pcm(
        &callback(&mut harness, period, start, 4),
        (start..end).map(sequence),
    );
    assert!(reader.next_request().is_none());
    assert_eq!(reader.diagnostics().stale_replies, 2);
    assert_eq!(reader.diagnostics().underruns, 1);
}

#[test]
fn late_window_distinguishes_backing_errors_from_deadline_gaps_and_eof() {
    let mut harness = DeviceHarness::new();
    let placement = ClipPlacement {
        start_frame: 2,
        source_offset_frames: 16,
        length_frames: 32,
    };
    let mut reader = install(&mut harness, placement, 30);

    silence(&callback(&mut harness, 2, 2, 0));
    assert_eq!(reader.diagnostics().underruns, 0);
    assert!(reader.next_request().is_none());

    silence(&callback(&mut harness, 2, 4, 0));
    let wrong_revision = request(&mut reader);
    assert_eq!(wrong_revision.frames, 30);
    reader
        .complete(wrong_revision, REVISION + 1, |_| {
            panic!("wrong revision cannot fill")
        })
        .unwrap();
    silence(&callback(&mut harness, 2, 6, 0));

    let malformed = request(&mut reader);
    reader
        .complete(malformed, REVISION, |pcm| Ok(pcm.len() - 1))
        .unwrap();
    silence(&callback(&mut harness, 1, 7, 0));

    let unwritten = request(&mut reader);
    reader
        .complete(unwritten, REVISION, |pcm| {
            let last = pcm.len() - 1;
            pcm[..last].fill([0.25, -0.75]);
            pcm[last][0] = 0.5;
            Ok(pcm.len())
        })
        .unwrap();
    silence(&callback(&mut harness, 1, 8, 0));

    let failed = request(&mut reader);
    reader
        .complete(failed, REVISION, |_| Err(PlaybackReadError::Failed))
        .unwrap();
    silence(&callback(&mut harness, 1, 9, 0));
    let missing = request(&mut reader);
    reader
        .complete(missing, REVISION, |_| Err(PlaybackReadError::MissingSource))
        .unwrap();
    silence(&callback(&mut harness, 1, 10, 0));

    let recovered = request(&mut reader);
    fill(&mut reader, recovered, sequence);
    assert_pcm(
        &callback(&mut harness, 8, 18, 0),
        (24..30).map(sequence).chain([[0.0; 2]; 2]),
    );
    silence(&callback(&mut harness, 4, 22, 0));
    assert!(
        reader.next_request().is_none(),
        "EOF must not keep asking for PCM"
    );
    let diagnostics = reader.diagnostics();
    assert_eq!(diagnostics.underruns, 1);
    assert_eq!(diagnostics.stale_replies, 1);
    assert_eq!(diagnostics.malformed_replies, 2);
    assert_eq!(diagnostics.failed_reads, 1);
    assert_eq!(diagnostics.missing_sources, 1);
}

#[test]
fn late_window_retains_a_fixed_pool_under_repeated_locates() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(5 * PAGE), 5 * PAGE);
    silence(&callback(&mut harness, 4, 4, 0));
    let first = request(&mut reader);
    for (index, frame) in [PAGE, 2 * PAGE].into_iter().enumerate() {
        harness.send(GraphCommand::SeekFrames(frame));
        silence(&callback(&mut harness, 4, frame + 4, 0));
        assert_eq!(request(&mut reader).start_frame, frame);
        assert_eq!(reader.diagnostics().outstanding_reads, index + 2);
    }
    let seek = 3 * PAGE + 16;
    for _ in 0..PLAYBACK_WINDOW_SLOTS * 2 {
        harness.send(GraphCommand::SeekFrames(seek));
        silence(&callback(&mut harness, 4, seek + 4, 0));
        assert!(reader.next_request().is_none());
        assert_eq!(
            reader.diagnostics().outstanding_reads,
            PLAYBACK_WINDOW_SLOTS
        );
        assert_eq!(reader.diagnostics().retained_windows, 0);
    }

    fill(&mut reader, first, stale_sequence);
    silence(&callback(&mut harness, 4, seek + 8, 0));
    let usable = request(&mut reader);
    assert_eq!(usable.start_frame, 3 * PAGE);
    fill(&mut reader, usable, sequence);
    assert_pcm(
        &callback(&mut harness, 4, seek + 12, 0),
        (seek + 8..seek + 12).map(sequence),
    );
    let diagnostics = reader.diagnostics();
    assert_eq!(diagnostics.outstanding_reads, PLAYBACK_WINDOW_SLOTS - 1);
    assert_eq!(diagnostics.retained_windows, 1);
    assert_eq!(diagnostics.underruns, 1);
    assert_eq!(diagnostics.stale_replies, 1);
}

#[test]
fn late_window_prefetches_across_a_page_boundary() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(2 * PAGE), 2 * PAGE);
    harness.send(GraphCommand::SeekFrames(PAGE - 6));
    silence(&callback(&mut harness, 2, PAGE - 4, 0));
    let current = request(&mut reader);
    let next = request(&mut reader);
    assert_eq!((current.start_frame, next.start_frame), (0, PAGE));
    fill(&mut reader, current, sequence);
    fill(&mut reader, next, sequence);

    assert_pcm(
        &callback(&mut harness, 8, PAGE + 4, 0),
        (PAGE - 4..PAGE + 4).map(sequence),
    );
    assert_eq!(reader.diagnostics().outstanding_reads, 0);
    assert_eq!(reader.diagnostics().retained_windows, 2);
    assert_eq!(reader.diagnostics().underruns, 1);
    assert!(reader.next_request().is_none());
}

#[test]
fn late_window_replacement_retires_the_old_endpoint_off_the_callback() {
    let mut harness = DeviceHarness::new();
    let mut old = install(&mut harness, place(2 * PAGE), 2 * PAGE);
    harness.send(GraphCommand::SeekFrames(PAGE - 6));
    silence(&callback(&mut harness, 2, PAGE - 4, 0));
    let ready = request(&mut old);
    let held = request(&mut old);
    fill(&mut old, ready, stale_sequence);
    assert_pcm(
        &callback(&mut harness, 2, PAGE - 2, 0),
        (PAGE - 4..PAGE - 2).map(stale_sequence),
    );

    let (replacement, mut new) = new_clip(place(2 * PAGE), 2 * PAGE, REVISION + 1);
    harness.send(GraphCommand::BeginBatch { commands: 2 });
    harness.send(GraphCommand::RemoveClip(TRACK, CLIP));
    assert_pcm(
        &callback(&mut harness, 2, PAGE, 0),
        (PAGE - 2..PAGE).map(stale_sequence),
    );
    assert_eq!(harness.position.snapshot().batches_applied, 0);
    assert!(harness.retired_rx.pop().is_err());

    harness.send(GraphCommand::AddClip(TRACK, replacement));
    silence(&callback(&mut harness, 2, PAGE + 2, 0));
    assert_eq!(harness.position.snapshot().batches_applied, 1);
    let retired = harness.retired_rx.pop().expect("retired clip ownership");
    let current = request(&mut new);
    assert_eq!(held.start_frame, current.start_frame);
    assert_eq!(
        new.complete(held, REVISION, |_| panic!("foreign read token")),
        Err(PlaybackCompletionError::NotPending)
    );
    assert!(!old.is_closed());
    fill(&mut old, held, stale_sequence);
    std::thread::spawn(move || drop(retired)).join().unwrap();
    assert!(old.is_closed());
    assert!(old.next_request().is_none());
    assert_eq!(
        old.complete(held, REVISION, |_| panic!("closed source")),
        Err(PlaybackCompletionError::Closed)
    );

    fill(&mut new, current, sequence);
    assert_pcm(
        &callback(&mut harness, 2, PAGE + 4, 0),
        (PAGE + 2..PAGE + 4).map(sequence),
    );
    harness.send(GraphCommand::BeginBatch { commands: 1 });
    harness.send(GraphCommand::RemoveClip(TRACK, CLIP));
    silence(&callback(&mut harness, 2, PAGE + 6, 0));
    assert_eq!(harness.position.snapshot().batches_applied, 2);
    let retired = harness.retired_rx.pop().expect("closed clip ownership");
    std::thread::spawn(move || drop(retired)).join().unwrap();
    assert!(new.is_closed());
}

#[test]
fn late_window_stop_and_restart_fence_reads_and_separate_playback_gaps() {
    let mut harness = DeviceHarness::new();
    let mut reader = install(&mut harness, place(32), 32);
    silence(&callback(&mut harness, 4, 4, 0));
    let stopped_read = request(&mut reader);
    play(&mut harness, true);
    silence(&callback(&mut harness, 4, 8, 0));
    assert!(
        reader.next_request().is_none(),
        "an unchanged play write preserves the request"
    );

    play(&mut harness, false);
    silence(&callback(&mut harness, 4, 8, 0));
    assert_eq!(reader.diagnostics().underruns, 1);
    assert!(reader.next_request().is_none());

    play(&mut harness, true);
    fill(&mut reader, stopped_read, stale_sequence);
    silence(&callback(&mut harness, 4, 12, 0));
    let restarted = request(&mut reader);
    assert_ne!(stopped_read.playback_epoch, restarted.playback_epoch);
    assert_eq!(reader.diagnostics().underruns, 2);
    assert_eq!(reader.diagnostics().stale_replies, 1);
    fill(&mut reader, restarted, sequence);
    assert_pcm(&callback(&mut harness, 4, 16, 0), (12..16).map(sequence));
}

#[test]
fn late_window_obeys_clip_window_gain_fade_and_pass_scope() {
    let mut harness = DeviceHarness::new();
    let placement = ClipPlacement {
        start_frame: 4,
        source_offset_frames: 3,
        length_frames: 4,
    };
    let playback = ClipPlayback {
        gain: 0.5,
        fade: ClipFade {
            fade_in_frames: Some(8),
            ..ClipFade::NONE
        },
        playback_rate: 1.0,
    };
    let non_unity = ClipPlayback {
        playback_rate: 2.0,
        ..playback
    };
    assert!(TimelineClip::new_windowed(CLIP, placement, non_unity, REVISION, 30).is_none());
    let (clip, mut reader) =
        TimelineClip::new_windowed(CLIP, placement, playback, REVISION, 30).unwrap();
    let clip = clip
        .with_window(ClipWindow {
            parent_offset: 2,
            parent_length: 16,
            closing_fade_frames: 0,
        })
        .unwrap()
        .with_pass_scope(ClipPassScope::AfterWrap);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(TRACK)));
    harness.send(GraphCommand::AddClip(TRACK, clip));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: MIN_LOOP_FRAMES,
    }));
    play(&mut harness, true);
    silence(&callback(&mut harness, 8, 8, 0));
    assert!(reader.next_request().is_none());
    assert_eq!(reader.diagnostics().underruns, 0);

    harness.send(GraphCommand::SeekFrames(MIN_LOOP_FRAMES - 2));
    silence(&callback(&mut harness, 8, 6, 1));
    let ready = request(&mut reader);
    fill(&mut reader, ready, sequence);

    harness.send(GraphCommand::SetClipPlayback(TRACK, CLIP, non_unity));
    let expected = [(7, 0.25), (8, 0.3125)]
        .map(|(source, level)| sequence(source).map(|sample| sample * level));
    assert_pcm(
        &callback(&mut harness, 4, 10, 1),
        expected.into_iter().chain([[0.0; 2]; 2]),
    );
    assert_eq!(reader.diagnostics().underruns, 1);
}

#[test]
fn late_window_closes_a_cut_clip_over_the_last_frames_of_its_window() {
    let mut harness = DeviceHarness::new();
    let (clip, mut reader) = new_clip(place(8), 30, REVISION);
    let clip = clip
        .with_window(ClipWindow {
            parent_offset: 2,
            parent_length: 16,
            closing_fade_frames: 4,
        })
        .unwrap();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(TRACK)));
    harness.send(GraphCommand::AddClip(TRACK, clip));
    play(&mut harness, true);
    silence(&callback(&mut harness, 4, 4, 0));
    let ready = request(&mut reader);
    fill(&mut reader, ready, sequence);

    let expected = [(6, 1.0), (7, 0.75), (8, 0.5), (9, 0.25)]
        .map(|(source, level)| sequence(source).map(|sample| sample * level));
    assert_pcm(&callback(&mut harness, 4, 8, 0), expected);
}

#[test]
fn windowed_clip_matches_resident_offline_print() {
    const BLOCK: usize = 128;
    const TOTAL: usize = 768;
    const START: u64 = 11;
    const LENGTH: u64 = 600;
    let offset = PAGE - 173;
    let source_frames = PAGE + 700;
    let placement = ClipPlacement {
        start_frame: START,
        source_offset_frames: offset,
        length_frames: LENGTH,
    };
    let playback = ClipPlayback::at_gain(0.5);
    let (clip, mut reader) =
        TimelineClip::new_windowed(CLIP, placement, playback, REVISION, source_frames).unwrap();
    let mut live = DeviceHarness::new();
    live.send(GraphCommand::AddTrack(TimelineTrack::new(TRACK)));
    live.send(GraphCommand::AddClip(TRACK, clip));
    live.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 1024,
    }));
    live.send(GraphCommand::SeekFrames(1024 - BLOCK as u64));
    play(&mut live, true);
    // The callback ends on the wrap and requests the next pass without
    // consuming any of the passage measured below.
    silence(&callback(&mut live, BLOCK, 0, 1));
    let first = request(&mut reader);
    let second = request(&mut reader);
    assert_eq!((first.start_frame, second.start_frame), (0, PAGE));
    fill(&mut reader, first, sequence);
    fill(&mut reader, second, sequence);
    assert!(reader.next_request().is_none());
    let mut output = Vec::with_capacity(TOTAL * DEVICE_CHANNELS);
    for block in 1..=TOTAL / BLOCK {
        output.extend(callback(&mut live, BLOCK, (block * BLOCK) as u64, 1));
    }
    assert_eq!(output.len(), TOTAL * 2);
    assert_eq!(reader.diagnostics().underruns, 0);
    assert_eq!(reader.diagnostics().outstanding_reads, 0);
    assert!(reader.next_request().is_none());
    let (left, right): (Vec<_>, Vec<_>) = (0..source_frames)
        .map(|frame| {
            let [left, right] = sequence(frame);
            (left, right)
        })
        .unzip();
    let mut offline = OfflineRenderer::new(48_000.0, 4);
    for command in [
        GraphCommand::AddTrack(TimelineTrack::new(TRACK)),
        GraphCommand::AddClip(
            TRACK,
            TimelineClip::new(CLIP, left.into(), right.into(), placement, playback),
        ),
        GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }),
    ] {
        offline.push(command).expect("offline command batch fits");
    }
    let (left, right) = offline.render(TOTAL);
    assert_eq!((left.len(), right.len()), (TOTAL, TOTAL));
    assert_eq!(offline.transport_position().playhead_frame, TOTAL as u64);
    // Hand-derived markers establish placement and channel identity independent
    // of the comparison, including both sides of the page seam and the trim.
    for (frame, source) in [
        (START, offset),
        (START + 172, PAGE - 1),
        (START + 173, PAGE),
        (START + LENGTH - 1, offset + LENGTH - 1),
    ] {
        let code = source % 16_381;
        let expected = [
            (code + 1) as f32 / 65536.0,
            -((2 * code + 3) as f32) / 65536.0,
        ];
        assert_eq!(
            [output[frame as usize * 2], output[frame as usize * 2 + 1]],
            expected,
            "marker at frame {frame}"
        );
        assert_ne!(expected[0], 0.0);
        assert_ne!(expected[1], 0.0);
    }
    assert_eq!(
        &output[(START as usize - 1) * 2..START as usize * 2],
        &[0.0, 0.0]
    );
    assert_eq!(
        &output[(START + LENGTH) as usize * 2..(START + LENGTH) as usize * 2 + 2],
        &[0.0, 0.0]
    );
    for frame in 0..TOTAL {
        for (channel, expected) in [left[frame], right[frame]].into_iter().enumerate() {
            assert_eq!(
                output[frame * 2 + channel].to_bits(),
                expected.to_bits(),
                "frame {frame}, channel {channel}"
            );
        }
    }
}
