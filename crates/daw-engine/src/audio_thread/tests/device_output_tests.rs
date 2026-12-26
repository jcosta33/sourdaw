use super::DeviceRenderer;
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::plugin_slot::TransportState;
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    GraphCommand, GraphProgressReader, GraphProgressSnapshot, MeterReader, RetiredGraphObjects,
    PEAK_HOLD_RELEASES_PER_SECOND,
};
use crate::timeline::{
    timeline_rt_diagnostics_channel, AutomationEvent, AutomationTarget, AutomationWrite,
    ClipPlacement, ClipPlayback, RampShape, TimelineClip, TimelineTrack,
};
use crate::transport_map::{LoopRegion, MIN_LOOP_FRAMES};
use rtrb::{Consumer, Producer, RingBuffer};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

const SAMPLE_RATE: f32 = 48_000.0;
const DEVICE_CHANNELS: usize = 2;
/// Left channel sample: subtle to catch one-channel folds.
const LEFT_SAMPLE: f32 = 0.5;
/// Right channel sample: louder and negative to catch averaging and missing abs().
const RIGHT_SAMPLE: f32 = -0.75;
/// The true peak across both channels: the magnitude the meter must report.
const MATERIAL_PEAK: f32 = 0.75;
const COMMAND_CAPACITY: usize = 32;

/// How long a peak stands before a quieter callback replaces it, derived
/// the way the scheduler derives it so the bracket below stays true when
/// the release rate moves.
fn peak_hold_frames() -> usize {
    (SAMPLE_RATE / PEAK_HOLD_RELEASES_PER_SECOND) as usize
}

/// The render callback plus the control side of its command ring.
struct DeviceHarness {
    command_tx: Producer<GraphCommand>,
    retired_rx: Consumer<RetiredGraphObjects>,
    renderer: DeviceRenderer,
    progress: GraphProgressReader,
    position: crate::scheduler::TransportPositionReader,
    meter: MeterReader,
    output_buffer_frames: Arc<AtomicUsize>,
    output_path_frames: Arc<AtomicUsize>,
}

impl DeviceHarness {
    fn new() -> Self {
        let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
        let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
        let (midi_diagnostics_tx, _midi_reader) = active_midi_rt_diagnostics_channel();
        let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
        let (graph_progress_tx, progress) = graph_progress_channel();
        let (transport_position_tx, position) = transport_position_channel();
        let (meter_tx, meter) = meter_channel();
        let scheduler = AudioScheduler::with_rt_diagnostics(
            command_rx,
            retired_tx,
            SAMPLE_RATE,
            midi_diagnostics_tx,
            timeline_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
        );
        // No capture side: this module drives the monitor gate, and the
        // renderer with no feed delivers no input at all.
        let (_capture_feed_tx, capture_feed_rx) = super::capture::capture_feed_channel();
        let output_buffer_frames = Arc::new(AtomicUsize::new(0));
        let output_path_frames = Arc::new(AtomicUsize::new(0));
        Self {
            command_tx,
            retired_rx,
            output_buffer_frames: Arc::clone(&output_buffer_frames),
            output_path_frames: Arc::clone(&output_path_frames),
            renderer: DeviceRenderer::new(
                scheduler,
                capture_feed_rx,
                Arc::new(AtomicU64::new(0)),
                output_buffer_frames,
                output_path_frames,
                crate::capture_clock::CaptureClock::new(),
                SAMPLE_RATE,
            ),
            progress,
            position,
            meter,
        }
    }

    fn send(&mut self, command: GraphCommand) {
        self.command_tx
            .push(command)
            .map_err(|_| "the command ring should hold this test's batch")
            .expect("push");
    }

    /// One device callback of `frames`, returning the interleaved buffer
    /// the device would have played. The backend reports no output-path
    /// figure for this callback — see [`Self::render_with_path`] for a
    /// callback that does.
    fn render(&mut self, frames: usize) -> Vec<f32> {
        self.render_full(frames, DEVICE_CHANNELS, 0)
    }

    /// One device callback of `frames` on a device exposing `channels`
    /// channels, returning the interleaved buffer the device would have
    /// played.
    fn render_with_channels(&mut self, frames: usize, channels: usize) -> Vec<f32> {
        self.render_full(frames, channels, 0)
    }

    /// One device callback of `frames`, with the backend reporting
    /// `output_path_frames` as this callback's whole output-path figure —
    /// what [`DeviceRenderer::render`]'s `output_path_frames` argument
    /// carries in production.
    fn render_with_path(&mut self, frames: usize, output_path_frames: usize) -> Vec<f32> {
        self.render_full(frames, DEVICE_CHANNELS, output_path_frames)
    }

    fn render_full(
        &mut self,
        frames: usize,
        channels: usize,
        output_path_frames: usize,
    ) -> Vec<f32> {
        let mut data = vec![0.0f32; frames * channels];
        self.renderer
            .render(&mut data, channels, output_path_frames);
        // This thread is both the command side and the render side, so
        // freeing here is safe and keeps the retirement ring from
        // stalling the next drain.
        while self.retired_rx.pop().is_ok() {}
        data
    }

    /// The backend's whole output-path figure as of the most recent pair
    /// of agreeing callbacks — what a UI poll landing between callbacks
    /// would read off [`new_output_path_frames_slot`].
    fn output_path_frames(&self) -> usize {
        self.output_path_frames.load(Ordering::Relaxed)
    }

    /// The frames the last callback asked for — what a UI poll landing
    /// between callbacks would read off [`new_output_buffer_frames_slot`].
    fn output_buffer_frames(&self) -> usize {
        self.output_buffer_frames.load(Ordering::Relaxed)
    }

    fn progress(&mut self) -> GraphProgressSnapshot {
        self.progress.snapshot()
    }

    /// The master peak the last callback published — what a UI poll
    /// landing between callbacks would read.
    fn master_peak(&mut self) -> f32 {
        self.meter.snapshot().master_peak
    }

    /// The strip peak the last callback published for `track_id`, or
    /// `None` when the snapshot names no strip with that id.
    fn strip_peak(&mut self, track_id: usize) -> Option<f32> {
        self.meter
            .snapshot()
            .strips()
            .iter()
            .find(|strip| strip.track_id == track_id)
            .map(|strip| strip.peak)
    }

    /// How many strips the last callback published, for a caller proving
    /// a removed track's strip is gone rather than merely unreachable by
    /// id.
    fn strip_count(&mut self) -> usize {
        self.meter.snapshot().strips().len()
    }
}

#[path = "../device_output_tests/playback_window_tests.rs"]
mod playback_window_tests;

/// A track holding one clip with asymmetric material from frame zero —
/// the smallest schedule whose device output is unmistakably non-zero.
/// The left and right channels differ in magnitude and sign so that a
/// fold missing either channel, dropping abs(), or averaging would
/// produce a different peak than the true maximum.
///
/// Takes its own track and clip id so a multi-track spec can put more
/// than one strip on the master without colliding ids; unlike
/// [`schedule_rolling_material`] it does not touch the transport, so a
/// caller adding a second track onto an already-rolling schedule does
/// not resend a command the first track already sent.
fn schedule_rolling_material_on(
    harness: &mut DeviceHarness,
    track_id: usize,
    clip_id: usize,
    frames: usize,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            vec![LEFT_SAMPLE; frames].into(),
            vec![RIGHT_SAMPLE; frames].into(),
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames: frames as u64,
            },
            ClipPlayback::at_gain(1.0),
        ),
    ));
}

/// Track 1 with the rolling material, and a rolling transport.
fn schedule_rolling_material(harness: &mut DeviceHarness, frames: usize) {
    schedule_rolling_material_on(harness, 1, 7, frames);
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
}

#[test]
fn capture_clock_callback_dates_the_final_chunk_with_its_wrap_and_batch() {
    use crate::capture_clock::{CaptureClockQuality, PresentationTime};
    use crate::device::OutputTiming;
    use std::time::{Duration, Instant};
    let mut harness = DeviceHarness::new();
    let frames = super::MAX_CALLBACK_FRAMES + 512;
    harness.send(GraphCommand::BeginBatch { commands: 2 });
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: super::MAX_CALLBACK_FRAMES as u64,
    }));
    let presentation = PresentationTime {
        at: Instant::now() + Duration::from_secs(1),
        stream_epoch: 4,
        quality: CaptureClockQuality::Estimated,
        uncertainty_seconds: None,
    };
    let expected = harness
        .renderer
        .capture_clock
        .snapshot(presentation, f64::from(SAMPLE_RATE));
    let mut data = vec![0.0; frames * DEVICE_CHANNELS];
    harness.renderer.render_with_timing(
        &mut data,
        DEVICE_CHANNELS,
        OutputTiming {
            output_path_frames: 512,
            presentation_end: Some(presentation),
        },
    );
    let position = harness.position.snapshot();
    assert_eq!(position.playhead_frame, 512);
    assert_eq!(position.loop_wraps, 1);
    assert_eq!(position.batches_applied, 1);
    assert_eq!(position.capture_clock, expected);
    harness
        .renderer
        .render(&mut data[..512 * DEVICE_CHANNELS], DEVICE_CHANNELS, 0);
    assert!(
        harness.position.snapshot().capture_clock.is_none(),
        "an unavailable callback must not retain the preceding callback's date"
    );
    while harness.retired_rx.pop().is_ok() {}
}

/// The gate's whole claim, against the one schedule that proves both
/// halves: the same commands sound at the device unshadowed, and write
/// exact zeros shadowed. A gate that leaked would fail the second
/// assertion; one that over-muted — silencing the render rather than the
/// output — would fail the first.
#[test]
fn a_shadowed_monitor_writes_true_zeros_where_the_same_schedule_sounds() {
    const FRAMES: usize = 512;

    let mut audible = DeviceHarness::new();
    schedule_rolling_material(&mut audible, FRAMES);
    let heard = audible.render(FRAMES);

    let mut shadowed = DeviceHarness::new();
    schedule_rolling_material(&mut shadowed, FRAMES);
    shadowed.send(GraphCommand::SetMonitorShadow(true));
    let silent = shadowed.render(FRAMES);

    assert!(
        heard.iter().any(|sample| *sample != 0.0),
        "the unshadowed schedule must reach the device, or the silent half proves nothing"
    );
    assert_eq!(heard[0], LEFT_SAMPLE);
    assert!(
        silent.iter().all(|sample| *sample == 0.0),
        "a shadowed monitor writes true zeros, not a small gain"
    );
}

/// The cutover the gate exists to make possible: lifting the shadow on a
/// rolling session restores the device output at the next block boundary,
/// with no restart and no reschedule.
#[test]
fn lifting_the_shadow_restores_the_device_output_mid_session() {
    const FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES * 4);
    harness.send(GraphCommand::SetMonitorShadow(true));
    let while_shadowed = harness.render(FRAMES);

    harness.send(GraphCommand::SetMonitorShadow(false));
    let after_cutover = harness.render(FRAMES);

    assert!(while_shadowed.iter().all(|sample| *sample == 0.0));
    assert!(after_cutover.iter().any(|sample| *sample != 0.0));
    assert_eq!(after_cutover[0], LEFT_SAMPLE);
}

/// The shadow silences the output, never the clock. A shadowed engine
/// still advances its playhead and still closes a loop seam on its own
/// sample, which is the whole reason the gate sits at the device write
/// rather than anywhere upstream of it.
#[test]
fn a_shadowed_engine_still_advances_the_playhead_and_walks_a_loop_seam() {
    const FRAMES: usize = 512;
    /// Past the first callback's end, so the seam falls inside the second
    /// one and the test observes a callback that is split by it rather
    /// than one that merely stops on it.
    const LOOP_END: u64 = MIN_LOOP_FRAMES + 256;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES * 4);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.send(GraphCommand::SetMonitorShadow(true));

    let first = harness.render(FRAMES);
    let progressed = harness.progress();
    assert!(first.iter().all(|sample| *sample == 0.0));
    assert_eq!(progressed.playhead_frame, FRAMES as u64);
    assert_eq!(progressed.loop_wraps, 0);

    // The second callback crosses the region's end: the seam closes inside
    // it, and the walk continues from the region's start.
    let across_the_seam = harness.render(FRAMES);
    let wrapped = harness.progress();

    assert!(
        across_the_seam.iter().all(|sample| *sample == 0.0),
        "the seam must not leak a frame past the gate either"
    );
    assert_eq!(wrapped.loop_wraps, 1);
    assert_eq!(wrapped.last_wrap_frame, LOOP_END);
    assert_eq!(wrapped.playhead_frame, FRAMES as u64 * 2 - LOOP_END);
}

/// The meter's own claim: the level it publishes is the level the device
/// was handed, measured as the maximum absolute value across both channels.
/// The render is unity from the clip's gain through the master fader, so a
/// meter that folded only one channel, dropped abs(), or averaged the pair
/// would land somewhere other than the true peak.
#[test]
fn the_master_meter_publishes_the_peak_the_device_was_handed() {
    const FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES);
    let heard = harness.render(FRAMES);

    // Interleaved stereo: index 0 is left, index 1 is right.
    assert_eq!(heard[0], LEFT_SAMPLE);
    assert_eq!(heard[1], RIGHT_SAMPLE);
    assert_eq!(harness.master_peak(), MATERIAL_PEAK);
}

/// A meter fed per callback and read per animation frame needs the hold:
/// the poll lands between callbacks, and the callback it lands after is
/// rarely the loud one. So a peak stands for the hold window and falls
/// only once the window has passed — never on the next quiet block.
#[test]
fn a_peak_stands_through_the_hold_window_and_falls_after_it() {
    const FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    // Material for exactly one callback: every callback after the first
    // renders past the clip and hands the device silence.
    schedule_rolling_material(&mut harness, FRAMES);
    harness.render(FRAMES);
    assert_eq!(harness.master_peak(), MATERIAL_PEAK);

    harness.render(FRAMES);
    assert_eq!(
        harness.master_peak(),
        MATERIAL_PEAK,
        "one callback of silence is well inside the hold window; a meter that fell here \
             would read zero for every transient a poll did not happen to land on"
    );

    // The hold releases on a callback boundary, so the fall lands on the
    // first callback whose accumulated silence has passed the window —
    // within one further callback of it, never before it.
    let mut silent_frames = FRAMES;
    while harness.master_peak() != 0.0 {
        assert!(
            silent_frames < peak_hold_frames() + 2 * FRAMES,
            "the hold must release: the peak still stood after {silent_frames} silent frames"
        );
        harness.render(FRAMES);
        silent_frames += FRAMES;
    }

    assert!(
        silent_frames > peak_hold_frames(),
        "the peak fell after {silent_frames} silent frames, short of the hold window"
    );
}

/// The meter reports the output, not the render. A shadowed monitor hands
/// the device zeros, so the level a musician sees is zero however loud the
/// graph behind it is — and the same schedule, unshadowed, meters its own
/// material's peak.
#[test]
fn a_shadowed_callback_meters_zero_where_the_same_schedule_meters_its_material() {
    const FRAMES: usize = 512;

    let mut audible = DeviceHarness::new();
    schedule_rolling_material(&mut audible, FRAMES);
    audible.render(FRAMES);

    let mut shadowed = DeviceHarness::new();
    schedule_rolling_material(&mut shadowed, FRAMES);
    shadowed.send(GraphCommand::SetMonitorShadow(true));
    shadowed.render(FRAMES);

    assert_eq!(audible.master_peak(), MATERIAL_PEAK);
    assert_eq!(shadowed.master_peak(), 0.0);
}

/// A mono device folds the stereo pair into one channel before the
/// device ever sees it (`write_interleaved`'s averaging fold). The meter
/// must report the peak of that folded sum, not the peak of the stereo
/// scratch the device was never handed.
#[test]
fn a_mono_device_meters_the_fold_it_was_handed() {
    const FRAMES: usize = 512;
    const MONO_CHANNELS: usize = 1;
    const FOLDED_SAMPLE: f32 = (LEFT_SAMPLE + RIGHT_SAMPLE) * 0.5;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES);
    let heard = harness.render_with_channels(FRAMES, MONO_CHANNELS);

    assert_eq!(heard[0], FOLDED_SAMPLE);
    assert_eq!(harness.master_peak(), FOLDED_SAMPLE.abs());
}

/// A strip's own claim: it meters what it hands its route, after its own
/// fader — not the master's sum, and not its pre-fader material. Two
/// tracks land on the master, one at unity and one gained down, so a
/// meter reading the pre-fader signal or the wrong track's strip would
/// disagree with the numbers this test checks.
#[test]
fn a_track_strip_meters_its_own_output_after_the_fader() {
    const FRAMES: usize = 512;
    const TRACK_2_GAIN: f32 = 0.5;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES);
    schedule_rolling_material_on(&mut harness, 2, 8, FRAMES);
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(2),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 0,
            value: TRACK_2_GAIN,
            shape: RampShape::Step,
        }),
    });

    harness.render(FRAMES);

    assert_eq!(harness.strip_peak(1), Some(MATERIAL_PEAK));
    let strip_2 = harness
        .strip_peak(2)
        .expect("track 2 must publish a strip peak");
    assert!(
        (strip_2 - TRACK_2_GAIN * MATERIAL_PEAK).abs() < 1e-6,
        "strip 2 must meter its own gained output, got {strip_2}"
    );
    assert_eq!(harness.strip_peak(3), None);
}

/// A strip's meter holds a transient exactly as the master's does: a peak
/// stands for the hold window and falls only once it has passed, never on
/// the next quiet block, so a UI poll landing between callbacks still
/// sees the loudest thing the strip actually rendered.
#[test]
fn a_strip_peak_stands_through_the_hold_window_and_falls_after_it() {
    const FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    // Material for exactly one callback: every callback after the first
    // renders past the clip and hands the strip silence.
    schedule_rolling_material(&mut harness, FRAMES);
    harness.render(FRAMES);
    assert_eq!(harness.strip_peak(1), Some(MATERIAL_PEAK));

    harness.render(FRAMES);
    assert_eq!(
        harness.strip_peak(1),
        Some(MATERIAL_PEAK),
        "one callback of silence is well inside the hold window; a strip meter that fell \
             here would read zero for every transient a poll did not happen to land on"
    );

    // The hold releases on a callback boundary, so the fall lands on the
    // first callback whose accumulated silence has passed the window —
    // within one further callback of it, never before it.
    let mut silent_frames = FRAMES;
    while harness.strip_peak(1) != Some(0.0) {
        assert!(
            silent_frames < peak_hold_frames() + 2 * FRAMES,
            "the hold must release: the strip peak still stood after {silent_frames} \
                 silent frames"
        );
        harness.render(FRAMES);
        silent_frames += FRAMES;
    }

    assert!(
        silent_frames > peak_hold_frames(),
        "the strip peak fell after {silent_frames} silent frames, short of the hold window"
    );
}

/// The strip meters the render, the master meters the device. A shadowed
/// monitor writes true zeros to the device, so the master reads zero —
/// but the timeline still rendered the strip's material into its own
/// output before that gate ever ran, so the strip meters it exactly as
/// the unshadowed schedule would.
#[test]
fn a_shadowed_callback_still_meters_the_strips_it_rendered() {
    const FRAMES: usize = 512;

    let mut shadowed = DeviceHarness::new();
    schedule_rolling_material(&mut shadowed, FRAMES);
    shadowed.send(GraphCommand::SetMonitorShadow(true));
    shadowed.render(FRAMES);

    assert_eq!(shadowed.master_peak(), 0.0);
    assert_eq!(shadowed.strip_peak(1), Some(MATERIAL_PEAK));
}

/// A removed track leaves nothing behind on the meter: the next callback
/// after the removal publishes a snapshot that no longer names it, rather
/// than a stale entry sitting at whatever level it last held.
#[test]
fn a_removed_track_leaves_the_strip_meter() {
    const FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    schedule_rolling_material(&mut harness, FRAMES);
    harness.render(FRAMES);
    assert!(harness.strip_peak(1).is_some());

    harness.send(GraphCommand::RemoveTrack(1));
    harness.render(FRAMES);

    assert_eq!(harness.strip_peak(1), None);
    assert_eq!(harness.strip_count(), 0);
}

/// The output-buffer-frames slot settles on whatever the device last
/// asked for: a UI poll landing between callbacks reads the frame count
/// of the most recent render, not a fixed or accumulated figure.
#[test]
fn the_output_buffer_slot_settles_on_the_frames_the_device_asks_for() {
    let mut harness = DeviceHarness::new();

    harness.render(512);
    assert_eq!(harness.output_buffer_frames(), 512);

    harness.render(256);
    assert_eq!(harness.output_buffer_frames(), 256);

    harness.render(256);
    assert_eq!(harness.output_buffer_frames(), 256);
}

/// The output-path slot publishes the backend's whole output-path figure
/// only once two consecutive callbacks report the same reading — never
/// on the callback that first reports a change, because cpal clamps its
/// playback timestamp to never regress, and a reroute to a lower-latency
/// device would otherwise be caught mid-decay, one period short of the
/// figure it is settling toward.
///
/// Mutation: force `settled` to `true` unconditionally — the first
/// assertion goes red (`left: 553, right: 0`), because the very first
/// callback's reading would publish immediately instead of waiting for
/// a second callback to agree with it.
#[test]
fn the_output_path_slot_publishes_a_figure_only_once_two_callbacks_agree() {
    let mut harness = DeviceHarness::new();

    harness.render_with_path(512, 553);
    assert_eq!(harness.output_path_frames(), 0);

    harness.render_with_path(512, 553);
    assert_eq!(harness.output_path_frames(), 553);

    harness.render_with_path(512, 600);
    assert_eq!(harness.output_path_frames(), 553);

    harness.render_with_path(512, 600);
    assert_eq!(harness.output_path_frames(), 600);

    harness.render_with_path(512, 0);
    assert_eq!(harness.output_path_frames(), 600);

    harness.render_with_path(512, 0);
    assert_eq!(harness.output_path_frames(), 0);
}

#[test]
fn track_meter_reads_before_output_route_delay() {
    use crate::pdc::CompensationDelay;
    use crate::scheduler::PluginCore;
    use crate::timeline::{ChainEntry, DeviceKind};

    const FRAMES: usize = 256;
    const LATENCY_FRAMES: usize = 512;

    let mut harness = DeviceHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddEffect(
        30,
        PluginCore::stock_gain_with_patch(&[]),
        None,
    ));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id: 30,
        latency_frames: LATENCY_FRAMES,
        dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
    });
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry: ChainEntry {
            effect_id: 30,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });
    schedule_rolling_material_on(&mut harness, 2, 77, FRAMES);
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));

    let output = harness.render(FRAMES);
    assert!(
        output.iter().all(|sample| *sample == 0.0),
        "master output must remain delayed by {LATENCY_FRAMES} frames"
    );
    assert_eq!(harness.master_peak(), 0.0);
    assert_eq!(harness.strip_peak(2), Some(MATERIAL_PEAK));
}
