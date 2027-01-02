mod scenarios;

use super::capture::capture_feed_channel;
use super::{DeviceRenderer, MAX_CALLBACK_FRAMES};
use crate::capture_clock::{CaptureClock, CaptureClockQuality, PresentationTime};
use crate::device::{
    CaptureFn, EngineClockObservation, InputBackend, InputClockObservation, InputOpenRefusal,
    InputOpenRequest, NegotiatedInput, OpenInput, OutputTiming, SourceBlock, StreamErrorFn,
};
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::plugin_slot::{NativePlugin, TransportState};
use crate::project_take::{PendingProjectTake, PendingRequest, ProjectTakeController};
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler,
    GraphCommand, RetiredGraphObjects, TransportPositionReader, TransportPositionSnapshot,
};
use crate::timeline::{timeline_rt_diagnostics_channel, ClipPlacement, ClipPlayback, TimelineClip};
use crate::{ProjectTake, ProjectTakeEndpoint, ProjectTakeError, ProjectTakeRequest};
#[cfg(debug_assertions)]
use assert_no_alloc::assert_no_alloc;
use rtrb::{Consumer, Producer, RingBuffer};
use std::any::Any;
use std::cell::{Cell, RefCell};
use std::f64::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub(super) const SAMPLE_RATE: f32 = 48_000.0;
pub(super) const OUTPUT_CHANNELS: usize = 2;
const COMMAND_CAPACITY: usize = 64;
const DOMAIN_ID: u64 = 1;
const ENGINE_EPOCH: u64 = 1;
const DOMAIN_ORIGIN: u64 = 100_000;
const SOURCE_ORIGIN: u64 = 5_000;

pub(super) fn playing_transport() -> TransportState {
    TransportState {
        is_playing: true,
        ..TransportState::default()
    }
}

pub(super) fn click_and_sweep_signal(
    length_frames: usize,
    click_offset: usize,
    sweep_start: usize,
    sweep_len: usize,
    sample_rate: f32,
) -> Vec<f32> {
    let mut signal = vec![0.0f32; length_frames];
    if click_offset + 1 < length_frames {
        signal[click_offset] += 0.9;
        signal[click_offset + 1] += -0.45;
    }
    if sweep_len > 1 && sweep_start + sweep_len <= length_frames {
        let (f0, f1) = (220.0_f64, 4400.0_f64);
        let dur = sweep_len as f64 / f64::from(sample_rate);
        let rate = (f1 / f0).ln() / dur;
        let denom = (sweep_len - 1) as f64;
        for (i, sample) in signal[sweep_start..sweep_start + sweep_len]
            .iter_mut()
            .enumerate()
        {
            let t = i as f64 / f64::from(sample_rate);
            let phase = 2.0 * PI * f0 * ((rate * t).exp() - 1.0) / rate;
            let hann = 0.5 * (1.0 - (2.0 * PI * i as f64 / denom).cos());
            *sample += (0.7 * hann * phase.sin()) as f32;
        }
    }
    signal
}

pub(super) fn stereo_reference(left: &[f32]) -> Vec<f32> {
    left.iter().map(|&sample| sample * -0.85).collect()
}

pub(super) fn measure_sample_offset(
    captured: &[f32],
    reference: &[f32],
    max_lag: usize,
) -> (i64, f64) {
    let total_ref_energy: f64 = reference.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
    let mut best_lag = 0_i64;
    let mut best_corr = f64::NEG_INFINITY;
    let limit = max_lag as i64;
    for lag in -limit..=limit {
        let (mut num, mut den_c, mut den_r) = (0.0_f64, 0.0_f64, 0.0_f64);
        for (n, &cap) in captured.iter().enumerate() {
            if let Ok(m) = usize::try_from(n as i64 - lag) {
                if let Some(&ref_sample) = reference.get(m) {
                    let (c, r) = (f64::from(cap), f64::from(ref_sample));
                    num += c * r;
                    den_c += c * c;
                    den_r += r * r;
                }
            }
        }
        let corr = if den_c > 0.0 && den_r >= 0.25 * total_ref_energy {
            num / (den_c.sqrt() * den_r.sqrt())
        } else {
            0.0
        };
        if corr > best_corr {
            best_corr = corr;
            best_lag = lag;
        }
    }
    (best_lag, best_corr)
}

pub(super) fn assert_zero_sample_alignment(
    label: &str,
    captured: &[f32],
    reference: &[f32],
    max_lag: usize,
) {
    assert_eq!(captured.len(), reference.len(), "{label}: length mismatch");
    let (offset, correlation) = measure_sample_offset(captured, reference, max_lag);
    assert!(
        offset == 0 && correlation >= 0.9999,
        "{label}: expected 0-sample offset, got offset={offset} (corr={correlation:.6})"
    );
    for (frame, (&actual, &expected)) in captured.iter().zip(reference.iter()).enumerate() {
        assert!(
            (actual - expected).abs() <= 1e-6,
            "{label}: mismatch at frame {frame}: captured={actual}, reference={expected}"
        );
    }
}

struct VirtualCable {
    ring: Vec<(f32, f32)>,
    write_idx: usize,
    read_idx: usize,
}

impl VirtualCable {
    fn new(delay_frames: usize) -> Self {
        Self {
            ring: vec![(0.0, 0.0); delay_frames + 1],
            write_idx: delay_frames,
            read_idx: 0,
        }
    }

    fn process_interleaved(&mut self, interleaved_out: &[f32], interleaved_in: &mut [f32]) {
        let cap = self.ring.len();
        let (out_frames, _) = interleaved_out.as_chunks::<OUTPUT_CHANNELS>();
        let (in_frames, _) = interleaved_in.as_chunks_mut::<OUTPUT_CHANNELS>();
        for (out_f, in_f) in out_frames.iter().zip(in_frames.iter_mut()) {
            self.ring[self.write_idx] = (out_f[0], out_f[1]);
            self.write_idx = (self.write_idx + 1) % cap;
            let (left, right) = self.ring[self.read_idx];
            self.read_idx = (self.read_idx + 1) % cap;
            in_f[0] = left;
            in_f[1] = right;
        }
    }
}

struct StereoFifo {
    ring: Vec<(f32, f32)>,
    write_idx: usize,
    read_idx: usize,
    len: usize,
}

impl StereoFifo {
    fn new(capacity_frames: usize) -> Self {
        Self {
            ring: vec![(0.0, 0.0); capacity_frames],
            write_idx: 0,
            read_idx: 0,
            len: 0,
        }
    }

    fn push_interleaved(&mut self, interleaved: &[f32]) {
        let cap = self.ring.len();
        let (frames, _) = interleaved.as_chunks::<OUTPUT_CHANNELS>();
        for frame in frames {
            assert!(self.len < cap, "virtual loopback FIFO overflow");
            self.ring[self.write_idx] = (frame[0], frame[1]);
            self.write_idx = (self.write_idx + 1) % cap;
            self.len += 1;
        }
    }

    fn pop_interleaved(&mut self, out: &mut [f32]) {
        let cap = self.ring.len();
        let (frames, _) = out.as_chunks_mut::<OUTPUT_CHANNELS>();
        for frame in frames {
            assert!(self.len > 0, "virtual loopback FIFO underflow");
            let (left, right) = self.ring[self.read_idx];
            self.read_idx = (self.read_idx + 1) % cap;
            self.len -= 1;
            frame[0] = left;
            frame[1] = right;
        }
    }
}

#[derive(Clone, Copy)]
struct LoopbackConfig {
    sample_rate: f32,
    channels: usize,
    period_frames: usize,
    qualification: InputClockObservation,
}

thread_local! {
    static LOOPBACK_CONFIG: Cell<Option<LoopbackConfig>> = const { Cell::new(None) };
    static ACTIVE_CAPTURE: RefCell<Option<Arc<Mutex<Option<CaptureFn>>>>> =
        const { RefCell::new(None) };
}

pub(super) struct LoopbackStream {
    capture: Arc<Mutex<Option<CaptureFn>>>,
    _errors: StreamErrorFn,
}

impl Drop for LoopbackStream {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.capture.lock() {
            *guard = None;
        }
    }
}

struct LoopbackOpenInput(LoopbackConfig);

impl OpenInput for LoopbackOpenInput {
    type Stream = LoopbackStream;

    fn negotiated(&self) -> NegotiatedInput {
        NegotiatedInput {
            sample_rate: self.0.sample_rate,
            channels: self.0.channels,
            period_frames: self.0.period_frames,
            device_id: None,
            device_name: None,
        }
    }

    fn qualification(&self) -> Option<InputClockObservation> {
        Some(self.0.qualification)
    }

    fn start(
        self,
        capture: CaptureFn,
        on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal> {
        let slot = Arc::new(Mutex::new(Some(capture)));
        ACTIVE_CAPTURE.with(|cell| *cell.borrow_mut() = Some(Arc::clone(&slot)));
        Ok(LoopbackStream {
            capture: slot,
            _errors: on_error,
        })
    }
}

struct LoopbackBackend;

impl InputBackend for LoopbackBackend {
    type Open = LoopbackOpenInput;

    fn open_default_input(_: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Err(InputOpenRefusal::NoDefaultInputDevice)
    }

    fn open_project_input(
        _: InputOpenRequest,
        _: &str,
        _: u64,
    ) -> Result<Self::Open, InputOpenRefusal> {
        LOOPBACK_CONFIG
            .with(Cell::take)
            .map(LoopbackOpenInput)
            .ok_or(InputOpenRefusal::UnqualifiedClock)
    }
}

pub(super) struct LatentDelayPlugin {
    left: Vec<f32>,
    right: Vec<f32>,
    cursor: usize,
}

impl LatentDelayPlugin {
    pub(super) fn new(latency_frames: usize) -> Self {
        Self {
            left: vec![0.0; latency_frames],
            right: vec![0.0; latency_frames],
            cursor: 0,
        }
    }
}

impl NativePlugin for LatentDelayPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        let cap = self.left.len();
        if cap == 0 {
            return;
        }
        for (l, r) in left[..num_samples]
            .iter_mut()
            .zip(&mut right[..num_samples])
        {
            let (in_l, in_r) = (*l, *r);
            *l = self.left[self.cursor];
            *r = self.right[self.cursor];
            self.left[self.cursor] = in_l;
            self.right[self.cursor] = in_r;
            self.cursor = (self.cursor + 1) % cap;
        }
    }

    fn name(&self) -> &str {
        "virtual-loopback-latent-delay"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

pub(super) struct LoopbackSpec {
    pub(super) buffer_frames: usize,
    pub(super) input_chunk_frames: usize,
    pub(super) output_latency_frames: usize,
    pub(super) input_latency_frames: usize,
    pub(super) actual_cable_delay: Option<usize>,
}

pub(super) struct LoopbackHarness {
    command_tx: Producer<GraphCommand>,
    retired_rx: Consumer<RetiredGraphObjects>,
    pub(super) renderer: DeviceRenderer,
    position: TransportPositionReader,
    cable: VirtualCable,
    input_fifo: StereoFifo,
    out_scratch: Vec<f32>,
    in_scratch: Vec<f32>,
    chunk_scratch: Vec<f32>,
    spec: LoopbackSpec,
    engine_frame_cursor: u64,
    source_frame_cursor: u64,
    clock_origin: Instant,
    stream_epoch: u64,
    active_controller: Option<ProjectTakeController<LoopbackStream>>,
    active_capture: Option<Arc<Mutex<Option<CaptureFn>>>>,
    take_rx: Option<Receiver<Result<ProjectTake, ProjectTakeError>>>,
}

impl LoopbackHarness {
    pub(super) fn new(spec: LoopbackSpec) -> Self {
        let (command_tx, command_rx) = RingBuffer::new(COMMAND_CAPACITY);
        let (retired_tx, retired_rx) = RingBuffer::new(COMMAND_CAPACITY + 1);
        let (midi_tx, _midi_rx) = active_midi_rt_diagnostics_channel();
        let (timeline_tx, _timeline_rx) = timeline_rt_diagnostics_channel();
        let (progress_tx, _progress_rx) = graph_progress_channel();
        let (position_tx, position) = transport_position_channel();
        let (meter_tx, _meter_rx) = meter_channel();
        let scheduler = AudioScheduler::with_rt_diagnostics(
            command_rx,
            retired_tx,
            SAMPLE_RATE,
            midi_tx,
            timeline_tx,
            progress_tx,
            position_tx,
            meter_tx,
        );
        let (_feed_tx, feed_rx) = capture_feed_channel();
        let renderer = DeviceRenderer::new(
            scheduler,
            feed_rx,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
            CaptureClock::new(),
            SAMPLE_RATE,
        );
        let cable_delay = spec
            .actual_cable_delay
            .unwrap_or(spec.output_latency_frames + spec.input_latency_frames);
        Self {
            command_tx,
            retired_rx,
            renderer,
            position,
            cable: VirtualCable::new(cable_delay),
            input_fifo: StereoFifo::new(MAX_CALLBACK_FRAMES * 4),
            out_scratch: vec![0.0; MAX_CALLBACK_FRAMES * OUTPUT_CHANNELS],
            in_scratch: vec![0.0; MAX_CALLBACK_FRAMES * OUTPUT_CHANNELS],
            chunk_scratch: vec![0.0; MAX_CALLBACK_FRAMES * OUTPUT_CHANNELS],
            spec,
            engine_frame_cursor: 0,
            source_frame_cursor: 0,
            clock_origin: Instant::now(),
            stream_epoch: 0,
            active_controller: None,
            active_capture: None,
            take_rx: None,
        }
    }

    pub(super) fn send(&mut self, command: GraphCommand) {
        self.command_tx
            .push(command)
            .map_err(|_| "command ring should hold test commands")
            .expect("push graph command");
    }

    pub(super) fn add_stereo_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
        start_frame: u64,
        left: &[f32],
        right: &[f32],
    ) {
        self.send(GraphCommand::AddClip(
            track_id,
            TimelineClip::new(
                clip_id,
                left.to_vec().into(),
                right.to_vec().into(),
                ClipPlacement {
                    start_frame,
                    source_offset_frames: 0,
                    length_frames: left.len() as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ));
    }

    pub(super) fn position_snapshot(&mut self) -> TransportPositionSnapshot {
        self.position.snapshot()
    }

    pub(super) fn engine_frame_cursor(&self) -> u64 {
        self.engine_frame_cursor
    }

    pub(super) fn warm_up_stopped(&mut self) -> u64 {
        let latency = self.spec.output_latency_frames + self.spec.input_latency_frames;
        while self.source_frame_cursor < latency as u64 {
            self.step_callback();
        }
        self.engine_frame_cursor
    }

    pub(super) fn start_take(&mut self, first_frame: u64, frame_count: u32) {
        self.stream_epoch += 1;
        assert!(DOMAIN_ORIGIN > self.spec.input_latency_frames as u64);
        let config = LoopbackConfig {
            sample_rate: SAMPLE_RATE,
            channels: OUTPUT_CHANNELS,
            period_frames: MAX_CALLBACK_FRAMES,
            qualification: InputClockObservation {
                domain_id: DOMAIN_ID,
                domain_frame: DOMAIN_ORIGIN - self.spec.input_latency_frames as u64,
                source_frame: SOURCE_ORIGIN,
                stream_epoch: self.stream_epoch,
                valid: true,
            },
        };
        LOOPBACK_CONFIG.with(|cell| cell.set(Some(config)));
        let (result_tx, result_rx) = mpsc::channel();
        let pending = PendingProjectTake {
            request: PendingRequest::Legacy(ProjectTakeRequest {
                first_frame,
                frame_count,
                endpoints: vec![ProjectTakeEndpoint {
                    endpoint: "virtual-loopback".to_string(),
                    left: 0,
                    right: 1,
                }],
            }),
            engine_epoch: ENGINE_EPOCH,
            result: result_tx,
            cancel: Arc::new(AtomicBool::new(false)),
            active: Arc::new(AtomicBool::new(true)),
            deadline: Instant::now() + Duration::from_secs(10),
        };
        let engine_clock = Some(EngineClockObservation {
            domain_id: DOMAIN_ID,
            domain_frame: DOMAIN_ORIGIN + self.spec.output_latency_frames as u64,
            engine_frame: 0,
            engine_epoch: ENGINE_EPOCH,
            valid: true,
        });
        let controller =
            ProjectTakeController::start::<LoopbackBackend>(pending, SAMPLE_RATE, engine_clock);
        LOOPBACK_CONFIG.with(|cell| cell.set(None));
        self.active_capture = ACTIVE_CAPTURE.with(|cell| cell.borrow_mut().take());
        self.active_controller = Some(controller.expect("start loopback take"));
        self.take_rx = Some(result_rx);
    }

    fn run_callback(&mut self, mut capture_fn: Option<&mut CaptureFn>) {
        let frames = self.spec.buffer_frames;
        let samples = frames * OUTPUT_CHANNELS;
        let end_frames = self.engine_frame_cursor + frames as u64;
        let presentation = PresentationTime {
            at: self.clock_origin
                + Duration::from_secs_f64(end_frames as f64 / f64::from(SAMPLE_RATE)),
            stream_epoch: self.stream_epoch.max(1),
            quality: CaptureClockQuality::Estimated,
            uncertainty_seconds: None,
        };
        self.renderer.render_with_timing(
            &mut self.out_scratch[..samples],
            OUTPUT_CHANNELS,
            OutputTiming {
                output_path_frames: self.spec.output_latency_frames,
                presentation_end: Some(presentation),
            },
        );
        self.engine_frame_cursor = end_frames;
        self.cable.process_interleaved(
            &self.out_scratch[..samples],
            &mut self.in_scratch[..samples],
        );
        self.input_fifo
            .push_interleaved(&self.in_scratch[..samples]);

        let chunk_frames = self.spec.input_chunk_frames;
        let chunk_samples = chunk_frames * OUTPUT_CHANNELS;
        while self.input_fifo.len >= chunk_frames {
            self.input_fifo
                .pop_interleaved(&mut self.chunk_scratch[..chunk_samples]);
            let block = SourceBlock {
                domain_id: DOMAIN_ID,
                engine_epoch: ENGINE_EPOCH,
                stream_epoch: self.stream_epoch,
                first_frame: SOURCE_ORIGIN + self.source_frame_cursor,
                valid: true,
            };
            if let Some(func) = capture_fn.as_deref_mut() {
                func(
                    &self.chunk_scratch[..chunk_samples],
                    OUTPUT_CHANNELS,
                    Some(block),
                );
            }
            self.source_frame_cursor += chunk_frames as u64;
        }
    }

    pub(super) fn step_callback(&mut self) {
        if let Some(slot) = self.active_capture.clone() {
            let mut guard = slot.lock().expect("capture fn lock");
            self.run_callback(guard.as_mut());
        } else {
            self.run_callback(None);
        }
        if let Some(controller) = self.active_controller.take() {
            self.active_controller = controller.poll();
        }
        while self.retired_rx.pop().is_ok() {}
    }

    #[cfg(debug_assertions)]
    pub(super) fn step_callbacks_rt_no_alloc(&mut self, count: usize) {
        let slot = self.active_capture.clone();
        let slot = slot.expect("active capture for rt guard");
        let mut guard = slot.lock().expect("capture fn lock");
        let capture_fn = guard.as_mut().expect("capture fn active");
        assert_no_alloc(|| {
            for _ in 0..count {
                self.run_callback(Some(capture_fn));
            }
        });
    }

    pub(super) fn finish_take(&mut self) -> ProjectTake {
        for _ in 0..10_000 {
            if let Some(rx) = self.take_rx.as_ref() {
                if let Ok(result) = rx.try_recv() {
                    return result.expect("project take should succeed");
                }
            }
            self.step_callback();
        }
        panic!("project take did not complete within safety bound");
    }
}
