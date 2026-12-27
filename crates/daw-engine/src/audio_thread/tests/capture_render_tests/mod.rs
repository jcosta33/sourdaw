use super::capture::{capture_feed_channel, CaptureFeedSender};
use super::{CaptureFeed, DeviceRenderer, MAX_CALLBACK_FRAMES};
use crate::capture::{capture_ring, target_depth_frames, CaptureRingWriter, CaptureShape};
use crate::midi::diagnostics::{
    active_midi_rt_diagnostics_channel, ActiveMidiRtDiagnosticsReader,
    ActiveMidiRtDiagnosticsSnapshot,
};
use crate::plugin_slot::{CaptureInputBlock, NativePlugin};
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    GraphCommand, RetiredGraphObjects,
};
use crate::timeline::timeline_rt_diagnostics_channel;
use rtrb::{Consumer, Producer, RingBuffer};
use std::any::Any;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const SAMPLE_RATE: f32 = 48_000.0;
const OUTPUT_CHANNELS: usize = 2;
const COMMAND_CAPACITY: usize = 32;
const CONSUMER_ID: usize = 77;
/// What the fake input device delivers, and what the render callback asks
/// for — deliberately different, because they are two devices' periods.
const DEVICE_BLOCK: usize = 128;
const CALLBACK_FRAMES: usize = 512;
/// Enough blocks to carry the ring past the depth this cadence settles at
/// and leave a few whole reads behind it.
const BLOCKS_AT_START: usize = 16;

/// One delivered block, copied out of the borrowed one the callback hands
/// over.
struct RecordedCapture {
    left: Vec<f32>,
    right: Vec<f32>,
    frames: usize,
    served: bool,
    latency_frames: usize,
    position_frames: u64,
}

struct CaptureRecordingPlugin {
    recorded: Arc<Mutex<Vec<RecordedCapture>>>,
}

impl NativePlugin for CaptureRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
        self.recorded
            .lock()
            .expect("capture record lock")
            .push(RecordedCapture {
                left: block.left.to_vec(),
                right: block.right.to_vec(),
                frames: block.frames,
                served: block.served,
                latency_frames: block.latency_frames,
                position_frames: block.position_frames,
            });
    }

    fn name(&self) -> &str {
        "capture-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// The render callback plus every end a test needs to drive it: commands
/// in, retirements out, one capture feed to hand over, diagnostics back.
struct RenderHarness {
    command_tx: Producer<GraphCommand>,
    retired_rx: Consumer<RetiredGraphObjects>,
    feed_tx: CaptureFeedSender,
    renderer: DeviceRenderer,
    diagnostics: ActiveMidiRtDiagnosticsReader,
    callbacks_rendered: Arc<AtomicU64>,
}

impl RenderHarness {
    fn new() -> Self {
        let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
        let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
        let (midi_diagnostics_tx, diagnostics) = active_midi_rt_diagnostics_channel();
        let (timeline_diagnostics_tx, _timeline_reader) = timeline_rt_diagnostics_channel();
        let (graph_progress_tx, _progress_reader) = graph_progress_channel();
        let (transport_position_tx, _position_reader) = transport_position_channel();
        let (meter_tx, _meter_reader) = meter_channel();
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
        let (feed_tx, feed_rx) = capture_feed_channel();
        let callbacks_rendered = Arc::new(AtomicU64::new(0));
        Self {
            command_tx,
            retired_rx,
            feed_tx,
            renderer: DeviceRenderer::new(
                scheduler,
                feed_rx,
                Arc::clone(&callbacks_rendered),
                Arc::new(AtomicUsize::new(0)),
                Arc::new(AtomicUsize::new(0)),
                crate::capture_clock::CaptureClock::new(),
                SAMPLE_RATE,
            ),
            diagnostics,
            callbacks_rendered,
        }
    }

    fn send(&mut self, command: GraphCommand) {
        self.command_tx
            .push(command)
            .map_err(|_| "the command ring should hold this test's batch")
            .expect("push");
    }

    fn register_consumer(&mut self, plugin: Box<dyn NativePlugin>) {
        self.send(GraphCommand::AddPlugin(CONSUMER_ID, plugin, None));
        self.send(GraphCommand::RegisterCaptureConsumer(CONSUMER_ID));
    }

    fn render(&mut self, frames: usize) {
        let mut data = vec![0.0f32; frames * OUTPUT_CHANNELS];
        self.renderer.render(&mut data, OUTPUT_CHANNELS, 0);
        // This thread is both the command side and the render side, so
        // freeing here is safe and keeps the retirement ring moving.
        while self.retired_rx.pop().is_ok() {}
    }

    fn rt_diagnostics(&mut self) -> ActiveMidiRtDiagnosticsSnapshot {
        self.diagnostics.snapshot()
    }

    fn callbacks_rendered(&self) -> u64 {
        self.callbacks_rendered.load(Ordering::Relaxed)
    }
}

/// The one witness the owner thread's watchdog trusts: every call to
/// `render` advances the counter, whatever the block asked it to do.
/// Mutation: remove the `fetch_add` at the top of `DeviceRenderer::render`
/// — this goes red at zero after two callbacks.
#[test]
fn a_render_callback_advances_the_liveness_counter() {
    let mut harness = RenderHarness::new();

    harness.render(CALLBACK_FRAMES);
    harness.render(CALLBACK_FRAMES);

    assert_eq!(harness.callbacks_rendered(), 2);
}

/// One callback with a probe on the master chain and a rolling transport,
/// returning what the probe saw inside its process call.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn render_one_callback_through_a_register_probe(
) -> crate::float_mode::test_support::ControlRegisterReadings {
    use crate::device::OutputTiming;
    use crate::float_mode::test_support::control_register_probe;
    use crate::plugin_slot::TransportState;

    let mut harness = RenderHarness::new();
    let (probe, readings) = control_register_probe();
    harness.send(GraphCommand::AddPlugin(CONSUMER_ID, Box::new(probe), None));
    harness.send(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }));
    let mut data = vec![0.0f32; CALLBACK_FRAMES * OUTPUT_CHANNELS];
    harness.renderer.render_with_timing(
        &mut data,
        OUTPUT_CHANNELS,
        OutputTiming {
            output_path_frames: 0,
            presentation_end: None,
        },
    );
    while harness.retired_rx.pop().is_ok() {}
    assert!(
        readings.calls() > 0,
        "the probe must have processed a block"
    );
    readings
}

/// Mutation: remove the `FlushDenormals` guard at the top of
/// `render_with_timing` — the reading inside the plugin loses the bits.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[test]
fn the_render_callback_flushes_denormals_and_restores_the_thread_register() {
    use crate::float_mode::test_support::{
        clear_flush_bits, control_bits, read_control, write, FLUSH,
    };

    let original = clear_flush_bits();
    let before = read_control();

    let readings = render_one_callback_through_a_register_probe();

    assert_eq!(
        control_bits(readings.last_seen()),
        before | FLUSH,
        "the plugin must process with only the flush bits added to the prior control value"
    );
    assert_eq!(
        read_control(),
        before,
        "the callback restores the thread's register"
    );
    write(original);
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[test]
fn the_render_callback_leaves_a_thread_already_flushing_flushing() {
    use crate::float_mode::test_support::{
        control_bits, read_control, set_flush_bits, write, FLUSH,
    };

    let original = set_flush_bits();
    let before = read_control();

    let readings = render_one_callback_through_a_register_probe();

    assert_eq!(control_bits(readings.last_seen()), before | FLUSH);
    assert_eq!(
        read_control(),
        before,
        "restore puts back the prior value, set bits included"
    );
    write(original);
}

/// A feed on a ring nothing has written yet, plus the writer that stands
/// in for the device's capture callback.
fn capture_feed(channels: usize) -> (CaptureRingWriter, CaptureFeed) {
    let (writer, reader) = capture_ring(
        CaptureShape {
            input_block_ceiling: MAX_CALLBACK_FRAMES,
            output_read_ceiling: MAX_CALLBACK_FRAMES,
            channels,
        },
        Arc::new(AtomicUsize::new(0)),
    );
    (writer, CaptureFeed::new(reader, channels))
}

fn fill_monitor_feed() -> (CaptureFeed, CaptureRingWriter, usize) {
    let (mut recorder, mut feed) = capture_feed(OUTPUT_CHANNELS);
    let (mut monitor, monitor_feed) = capture_feed(OUTPUT_CHANNELS);
    write_blocks(&mut recorder, OUTPUT_CHANNELS, BLOCKS_AT_START);
    write_monitor_blocks(&mut monitor, OUTPUT_CHANNELS, BLOCKS_AT_START);
    feed.monitor_reader = Some(monitor_feed.reader);
    (
        feed,
        monitor,
        BLOCKS_AT_START * DEVICE_BLOCK - CALLBACK_FRAMES,
    )
}

/// The device's own sample for one channel of one absolute frame. Distinct
/// per channel and per frame, so a deinterleave that crossed the two or
/// slipped a frame is visible rather than plausible.
fn device_sample(frame: usize, channel: usize) -> f32 {
    (frame + 1) as f32 * if channel == 0 { 1.0 } else { -1.0 }
}

/// Write what a running device would have written by the time the first
/// render callback arrives.
fn write_blocks(writer: &mut CaptureRingWriter, channels: usize, blocks: usize) {
    let mut frame = 0;
    for _ in 0..blocks {
        let mut block = Vec::with_capacity(DEVICE_BLOCK * channels);
        for _ in 0..DEVICE_BLOCK {
            for channel in 0..channels {
                block.push(device_sample(frame, channel));
            }
            frame += 1;
        }
        writer.write_block(&block, channels);
    }
}

fn write_monitor_blocks(writer: &mut CaptureRingWriter, channels: usize, blocks: usize) {
    let mut frame = 0;
    for _ in 0..blocks {
        let mut block = Vec::with_capacity(DEVICE_BLOCK * channels);
        for _ in 0..DEVICE_BLOCK {
            for channel in 0..channels {
                block.push(device_sample(frame, channel));
            }
            frame += 1;
        }
        writer.write_monitor_block(&block, channels);
    }
}

fn expected_channel(channel: usize) -> Vec<f32> {
    (0..CALLBACK_FRAMES)
        .map(|frame| device_sample(frame, channel))
        .collect()
}

#[test]
fn monitored_capture_reaches_the_stopped_track_rack_once() {
    use crate::scheduler::PluginCore;
    use crate::timeline::{BuiltinParamName, ChainEntry, DeviceKind, TimelineTrack};

    let mut harness = RenderHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(GraphCommand::SetTrackInputMonitoring(1, true));
    let gain = BuiltinParamName::parse("gain_db").unwrap();
    harness.send(GraphCommand::AddEffect(
        19,
        PluginCore::stock_gain_with_patch(&[(gain, 20.0)]),
        None,
    ));
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry: ChainEntry {
            effect_id: 19,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });

    let (feed, mut monitor, newest_block_start) = fill_monitor_feed();
    harness.feed_tx.write(Some(feed));
    let mut output = [0.0; 2 * CALLBACK_FRAMES];
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0));
    for (index, frame) in output.as_chunks::<2>().0.iter().enumerate() {
        assert_eq!(
            *frame,
            [
                10.0 * device_sample(newest_block_start + index, 0),
                10.0 * device_sample(newest_block_start + index, 1)
            ],
            "monitor frame {index} must pass through Gain exactly once"
        );
    }

    harness.send(GraphCommand::SetTrackInputMonitoring(1, false));
    write_monitor_blocks(
        &mut monitor,
        OUTPUT_CHANNELS,
        CALLBACK_FRAMES / DEVICE_BLOCK,
    );
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0));
    assert_eq!(output, [0.0; 2 * CALLBACK_FRAMES]);
}

#[test]
fn monitored_capture_keeps_its_device_position_across_a_loop_wrap() {
    use crate::timeline::TimelineTrack;
    use crate::transport_map::LoopRegion;

    let mut harness = RenderHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::SetTrackInputMonitoring(1, true));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 512,
    }));
    harness.send(GraphCommand::SetTransportPlayback {
        is_playing: true,
        song_pos_seconds: 256.0 / f64::from(SAMPLE_RATE),
    });
    harness.send(GraphCommand::SeekFrames(256));

    let (feed, _monitor, newest_block_start) = fill_monitor_feed();
    harness.feed_tx.write(Some(feed));
    let mut output = [0.0; 2 * CALLBACK_FRAMES];
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0));
    assert_eq!(
        harness.renderer.scheduler.playhead_frames(),
        256,
        "the test must exercise a wrapped timeline span"
    );
    for (index, frame) in output.as_chunks::<2>().0.iter().enumerate() {
        assert_eq!(
            *frame,
            [
                device_sample(newest_block_start + index, 0),
                device_sample(newest_block_start + index, 1),
            ],
            "capture frame {index} must remain in device order"
        );
    }
}

/// No input device is not a gap. A renderer with no feed must deliver
/// nothing at all, rather than delivering silence a recorder would write
/// as a dropout for the life of the session.
#[test]
fn a_renderer_with_no_feed_delivers_no_capture_block_at_all() {
    let mut harness = RenderHarness::new();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    harness.register_consumer(Box::new(CaptureRecordingPlugin {
        recorded: Arc::clone(&recorded),
    }));

    for _ in 0..4 {
        harness.render(CALLBACK_FRAMES);
    }

    assert!(
        recorded.lock().expect("capture record lock").is_empty(),
        "a registered consumer must hear nothing while no device feeds one"
    );
    let diagnostics = harness.rt_diagnostics();
    assert_eq!(
        diagnostics.capture_input_underruns, 0,
        "an engine with no input device suffers no capture shortfall"
    );
    assert_eq!(diagnostics.capture_blocks_dropped, 0);
}

/// The handoff, end to end: the feed arrives after the renderer is already
/// inside its stream, and the very next callback delivers the audio the
/// device wrote — deinterleaved, with the ring's own settled latency.
#[test]
fn a_feed_pushed_after_the_renderer_was_built_reaches_the_consumer_next_callback() {
    let mut harness = RenderHarness::new();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    harness.register_consumer(Box::new(CaptureRecordingPlugin {
        recorded: Arc::clone(&recorded),
    }));
    harness.render(CALLBACK_FRAMES);
    assert!(recorded.lock().expect("capture record lock").is_empty());

    let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
    write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
    harness.feed_tx.write(Some(feed));

    harness.render(CALLBACK_FRAMES);

    let recorded = recorded.lock().expect("capture record lock");
    assert_eq!(recorded.len(), 1, "one callback delivers one chunk");
    assert!(recorded[0].served);
    assert_eq!(recorded[0].frames, CALLBACK_FRAMES);
    assert_eq!(recorded[0].position_frames, 0);
    assert_eq!(
        recorded[0].latency_frames,
        DEVICE_BLOCK + target_depth_frames(DEVICE_BLOCK, CALLBACK_FRAMES),
        "the block carries the figure the ring settled at, for the take offset"
    );
    assert_eq!(recorded[0].left, expected_channel(0));
    assert_eq!(recorded[0].right, expected_channel(1));
}

/// A stereo device's channels reach the sides they belong to. Crossed or
/// slipped, a take records with its image reversed and nothing says so.
#[test]
fn a_stereo_input_maps_channel_zero_to_left_and_channel_one_to_right() {
    let mut harness = RenderHarness::new();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    harness.register_consumer(Box::new(CaptureRecordingPlugin {
        recorded: Arc::clone(&recorded),
    }));
    let (mut writer, feed) = capture_feed(2);
    write_blocks(&mut writer, 2, BLOCKS_AT_START);
    harness.feed_tx.write(Some(feed));

    harness.render(CALLBACK_FRAMES);

    let recorded = recorded.lock().expect("capture record lock");
    assert_eq!(recorded[0].left, expected_channel(0));
    assert_eq!(recorded[0].right, expected_channel(1));
    assert_ne!(
        recorded[0].left, recorded[0].right,
        "a stereo device's two channels must not arrive as one"
    );
}

/// A mono interface records to both sides, the way every DAW treats a
/// mono source on a stereo recorder. Left alone, a single-input interface
/// would record takes that exist only on the left.
#[test]
fn a_mono_input_duplicates_its_one_channel_into_both_sides() {
    let mut harness = RenderHarness::new();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    harness.register_consumer(Box::new(CaptureRecordingPlugin {
        recorded: Arc::clone(&recorded),
    }));
    let (mut writer, feed) = capture_feed(1);
    write_blocks(&mut writer, 1, BLOCKS_AT_START);
    harness.feed_tx.write(Some(feed));

    harness.render(CALLBACK_FRAMES);

    let recorded = recorded.lock().expect("capture record lock");
    assert!(recorded[0].served);
    assert_eq!(recorded[0].left, expected_channel(0));
    assert_eq!(
        recorded[0].right, recorded[0].left,
        "a mono device's one channel has to reach both sides"
    );
}

/// The capture position is a timeline, so it counts every chunk the feed
/// was asked for — including the ones the ring could not serve. A counter
/// that skipped a starved chunk would let a recorder splice across the
/// gap and place everything after it early by the length of the dropout.
#[test]
fn the_capture_position_advances_on_served_and_starved_chunks_alike() {
    const CALLBACKS: usize = 8;

    let mut harness = RenderHarness::new();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    harness.register_consumer(Box::new(CaptureRecordingPlugin {
        recorded: Arc::clone(&recorded),
    }));
    // Written once and never topped up, so the ring serves a few reads and
    // then starves while the callbacks keep coming.
    let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
    write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
    harness.feed_tx.write(Some(feed));

    for _ in 0..CALLBACKS {
        harness.render(CALLBACK_FRAMES);
    }

    let recorded = recorded.lock().expect("capture record lock");
    assert_eq!(recorded.len(), CALLBACKS);
    for (index, block) in recorded.iter().enumerate() {
        assert_eq!(
            block.position_frames,
            (index * CALLBACK_FRAMES) as u64,
            "chunk {index} broke the capture timeline"
        );
    }
    let starved = recorded.iter().filter(|block| !block.served).count();
    assert!(
        starved > 0 && starved < CALLBACKS,
        "this cadence has to serve some chunks and starve on others, not one or the other"
    );
    for block in recorded.iter().filter(|block| !block.served) {
        assert!(
            block.left.iter().all(|sample| *sample == 0.0)
                && block.right.iter().all(|sample| *sample == 0.0),
            "a starved chunk is silence, never the samples of the one before it"
        );
    }
    assert_eq!(
        harness.rt_diagnostics().capture_input_underruns,
        starved as u64
    );
}

/// The allocation guard for the capture path inside the render callback.
///
/// The interceptor is installed as the test binary's global allocator by
/// the scheduler's own guards and exists only in debug builds
/// (`assert_no_alloc`'s `disable_release` feature is on by default), which
/// is why this module is `#[cfg(debug_assertions)]`.
#[cfg(debug_assertions)]
mod capture_render_alloc_guards {
    use super::*;
    use assert_no_alloc::assert_no_alloc;

    struct CaptureCountingPlugin {
        blocks: Arc<AtomicUsize>,
        served: Arc<AtomicUsize>,
    }

    impl NativePlugin for CaptureCountingPlugin {
        fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

        fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
            self.blocks.fetch_add(1, Ordering::Relaxed);
            if block.served {
                self.served.fetch_add(1, Ordering::Relaxed);
            }
        }

        fn name(&self) -> &str {
            "capture-counting-plugin"
        }

        fn as_any(&self) -> &dyn Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
    }

    #[test]
    fn capture_replacement_waits_for_retirement_room_without_allocating_or_freeing() {
        let mut harness = RenderHarness::new();
        let (mut retired_tx, mut retired_rx) = RingBuffer::new(1);
        let (_writer, sentinel) = capture_feed(1);
        retired_tx.push(sentinel).unwrap();
        harness.renderer.retired_capture_tx = Some(retired_tx);
        let (_first_writer, mut first) = capture_feed(1);
        let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let retired_lifetime = Arc::downgrade(&alive);
        first.active = Some(alive);
        let (drop_tx, drop_rx) = std::sync::mpsc::channel();
        first.drop_notice = Some(super::super::capture::CaptureFeedDropNotice(drop_tx));
        let first_address = first.left.as_ptr();
        harness.renderer.capture_feed = Some(first);
        let (mut second_writer, second) = capture_feed(2);
        write_blocks(&mut second_writer, 2, BLOCKS_AT_START);
        let second_address = second.left.as_ptr();
        harness.feed_tx.write(Some(second));
        let mut data = [0.0; CALLBACK_FRAMES * OUTPUT_CHANNELS];
        assert_no_alloc(|| harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0));
        assert_eq!(
            harness
                .renderer
                .capture_feed
                .as_ref()
                .unwrap()
                .left
                .as_ptr(),
            first_address
        );
        assert_eq!(
            usize::from(harness.renderer.capture_rx.updated()),
            1,
            "new feed stays queued under pressure"
        );
        drop(retired_rx.pop().unwrap());
        assert_no_alloc(|| harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0));
        assert_eq!(
            harness
                .renderer
                .capture_feed
                .as_ref()
                .unwrap()
                .left
                .as_ptr(),
            second_address
        );
        assert!(
            harness.renderer.capture_feed.as_ref().unwrap().left[0] > 0.0,
            "replacement serves its own capture"
        );
        assert!(
            retired_lifetime.upgrade().is_some(),
            "old buffers are still owned by retirement ring"
        );
        let (shutdown, _adoption) =
            super::super::handle::spawn_retirement_reclaimer(retired_rx).unwrap();
        let dropped_on = drop_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("production reclaimer frees old feed");
        assert_ne!(dropped_on, std::thread::current().id());
        drop(shutdown);
        assert!(
            retired_lifetime.upgrade().is_none(),
            "old feed is freed off callback"
        );
    }

    #[test]
    fn the_render_callback_with_a_feed_allocates_nothing() {
        const CALLBACKS: usize = 8;

        let mut harness = RenderHarness::new();
        let blocks = Arc::new(AtomicUsize::new(0));
        let served = Arc::new(AtomicUsize::new(0));
        harness.register_consumer(Box::new(CaptureCountingPlugin {
            blocks: Arc::clone(&blocks),
            served: Arc::clone(&served),
        }));
        let (mut writer, feed) = capture_feed(OUTPUT_CHANNELS);
        write_blocks(&mut writer, OUTPUT_CHANNELS, BLOCKS_AT_START);
        harness.feed_tx.write(Some(feed));
        // Sized outside, the way a device buffer is: the callback is what
        // is under test, not the buffer it is handed.
        let mut data = vec![0.0f32; CALLBACK_FRAMES * OUTPUT_CHANNELS];

        assert_no_alloc(|| {
            // Every arm of the path: the drain that registers the
            // consumer, the pop that adopts the feed, the served read and
            // its deinterleave, the delivery, and the starved reads after
            // the ring runs dry.
            for _ in 0..CALLBACKS {
                harness.renderer.render(&mut data, OUTPUT_CHANNELS, 0);
            }
        });

        assert_eq!(blocks.load(Ordering::Relaxed), CALLBACKS);
        let served = served.load(Ordering::Relaxed);
        assert!(
            served > 0 && served < CALLBACKS,
            "the guarded run has to cover both the served and the starved arm"
        );
        while harness.retired_rx.pop().is_ok() {}
    }
}

mod route_delay;
