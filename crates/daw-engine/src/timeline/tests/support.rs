use super::super::strips::GATE_TIME_CONSTANT_SEC;
use super::super::*;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::{ClapAuxOutputs, DetectorInput};
use std::sync::Arc;

/// A graph with no devices to run, for the render paths that are about
/// routing rather than about what a chain does to the signal.
pub(super) struct NoDevices;

impl DeviceChain for NoDevices {
    fn run_device(
        &mut self,
        _effect_id: usize,
        _left: &mut [f32],
        _right: &mut [f32],
        _frames: usize,
        _detector: Option<DetectorInput<'_>>,
    ) {
    }

    fn run_generator(
        &mut self,
        _effect_id: usize,
        _mix: GeneratorMix<'_>,
        _frames: usize,
        _auxiliary: ClapAuxOutputs<'_>,
    ) {
    }
}

/// Runs one scaling effect and one generator that emits a constant,
/// addressed by id, so a chain's arithmetic is readable from the mix.
pub(super) struct TestDevices {
    pub(super) scaler_id: usize,
    pub(super) factor: f32,
    pub(super) generator_id: usize,
    pub(super) emits: f32,
}

impl DeviceChain for TestDevices {
    fn run_device(
        &mut self,
        effect_id: usize,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        _detector: Option<DetectorInput<'_>>,
    ) {
        if effect_id != self.scaler_id {
            return;
        }
        for index in 0..frames {
            left[index] *= self.factor;
            right[index] *= self.factor;
        }
    }

    fn run_generator(
        &mut self,
        effect_id: usize,
        GeneratorMix {
            scratch_left,
            scratch_right,
            ..
        }: GeneratorMix<'_>,
        frames: usize,
        _auxiliary: ClapAuxOutputs<'_>,
    ) {
        if effect_id != self.generator_id {
            return;
        }
        // A generator ignores whatever reached it and emits its own
        // material, which is exactly why running one in place would
        // erase the strip's signal. These fixtures declare no latency,
        // so nothing here holds the signal passing through.
        for index in 0..frames {
            scratch_left[index] = self.emits;
            scratch_right[index] = self.emits;
        }
    }
}

pub(super) fn placement(
    start_frame: u64,
    source_offset_frames: u64,
    length_frames: u64,
) -> ClipPlacement {
    ClipPlacement {
        start_frame,
        source_offset_frames,
        length_frames,
    }
}

pub(super) fn ramp(
    at_frame: u64,
    duration_frames: u32,
    value: f32,
    shape: RampShape,
) -> AutomationEvent {
    AutomationEvent {
        at_frame,
        duration_frames,
        value,
        shape,
    }
}

pub(super) fn effect(effect_id: usize) -> ChainEntry {
    ChainEntry {
        effect_id,
        kind: DeviceKind::Effect,
    }
}

pub(super) fn generator(effect_id: usize) -> ChainEntry {
    ChainEntry {
        effect_id,
        kind: DeviceKind::Generator,
    }
}

pub(super) fn chain_ids(chain: &[ChainEntry]) -> Vec<usize> {
    chain.iter().map(|entry| entry.effect_id).collect()
}

/// Walk a parameter frame by frame the way `apply_gain` does, so the
/// values asserted are the ones a block would multiply by.
pub(super) fn walk(
    param: &mut RampedParam,
    frames: u64,
    diagnostics: &mut TimelineRtDiagnostics,
) -> Vec<f32> {
    (0..frames)
        .map(|frame| param.value_at(frame, diagnostics))
        .collect()
}

/// The delay line every send is built with control-side, at rest. A graph
/// that never runs `compensate` leaves it at zero delay, so a send built
/// with one taps its source exactly as it did before compensation existed.
pub(super) fn uncompensated() -> Box<CompensationDelay> {
    Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES))
}

/// A track carrying one mono clip of a constant value, with no fade of any
/// kind so the arithmetic under test is the only thing shaping the mix.
pub(super) fn graph_with_constant_clip(track_id: usize, value: f32, frames: u64) -> TimelineGraph {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(track_id)).is_none());
    assert!(graph
        .add_clip(
            track_id,
            TimelineClip::new(
                9,
                vec![value; frames as usize].into(),
                [].into(),
                placement(0, 0, frames),
                ClipPlayback::at_gain(1.0),
            )
        )
        .is_none());
    graph
}

/// A clip long enough to keep sounding while a gate glides, settles, and
/// reverses across several whole callbacks, so no assertion reads a clip
/// that has run out underneath it.
pub(super) const GATE_PROBE_FRAMES: u64 = 40_960;

/// A block a gate probe renders, comfortably inside the callback ceiling.
pub(super) const GATE_PROBE_BLOCK: usize = 4_096;

/// The per-frame coefficient the gate glides by, recomputed from the law
/// the web engine's 5 ms `setTargetAtTime` names at 48 kHz — the figure
/// [`GATE_SMOOTHING`] spells out, because `exp` is not a `const fn`.
pub(super) fn gate_smoothing() -> f32 {
    1.0 - (-1.0f32 / (GATE_TIME_CONSTANT_SEC * 48_000.0)).exp()
}

/// The level a gate gliding down from open stands at `frames` frames in,
/// the web curve `exp(-t / tau)` sampled per frame.
pub(super) fn gate_closed_after(frames: usize) -> f32 {
    (1.0 - gate_smoothing()).powi(frames as i32)
}

/// Render `blocks` whole blocks from `block_start`, clearing the master
/// buffers between them as the callback would, and leave the last block
/// in the buffers.
pub(super) fn render_blocks(
    graph: &mut TimelineGraph,
    block_start: u64,
    block_frames: usize,
    blocks: usize,
    left: &mut [f32],
    right: &mut [f32],
) {
    let mut start = block_start;
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        graph.render(start, block_frames, true, &mut NoDevices, left, right);
        start += block_frames as u64;
    }
}

/// A track of constant `1.0` feeding bus A (50), which sends into bus B
/// (51) at `tap` and `level`. Both buses reach the master.
///
/// B is added ahead of A, so the graph's insertion order would render B
/// first: only the send edge in the mix order puts A ahead of it, which is
/// what lets B hear A's send in the block A renders it.
pub(super) fn bus_sending_graph(tap: SendTap, level: f32) -> TimelineGraph {
    let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
    assert!(graph.add_bus(TimelineBus::new(51)).is_none());
    assert!(graph.add_bus(TimelineBus::new(50)).is_none());
    graph.set_track_output(1, RouteTarget::Bus(50));
    assert!(graph
        .add_bus_send(50, 51, tap, level, uncompensated())
        .is_none());
    graph
}

/// Pull a bus fader to silence from the head of the timeline.
pub(super) fn pull_bus_fader_down(graph: &mut TimelineGraph, bus_id: usize) {
    graph.automate(
        AutomationTarget::BusGain(bus_id),
        AutomationWrite::Append(ramp(0, 0, 0.0, RampShape::Step)),
    );
}

/// A parent clip as `map_schedule_clip` builds it from one playback, with
/// the parts a loop seam cuts it into as windows onto it (#7610).
pub(super) struct WindowedParent {
    pub(super) material: Arc<[f32]>,
    pub(super) start_frame: u64,
    pub(super) source_offset_frames: u64,
    pub(super) length_frames: u64,
    pub(super) playback: ClipPlayback,
}

impl WindowedParent {
    pub(super) fn whole(&self) -> Box<TimelineClip> {
        TimelineClip::new(
            1,
            Arc::clone(&self.material),
            [].into(),
            placement(
                self.start_frame,
                self.source_offset_frames,
                self.length_frames,
            ),
            self.playback,
        )
    }

    /// The parent's frames `[from, to)`, sounding from `at_frame`.
    pub(super) fn window(&self, from: u64, to: u64, at_frame: u64) -> Box<TimelineClip> {
        TimelineClip::new(
            2,
            Arc::clone(&self.material),
            [].into(),
            placement(at_frame, self.source_offset_frames, to - from),
            self.playback,
        )
        .with_window(ClipWindow {
            parent_offset: from,
            parent_length: self.length_frames,
            closing_fade_frames: 0,
        })
        .expect("the window lies inside its parent")
    }
}

/// Every clip rendered across `frames` timeline frames, in uneven blocks
/// so a window edge falls inside a block as well as on one.
pub(super) fn render_clips(clips: &[Box<TimelineClip>], frames: usize) -> Vec<f32> {
    let mut left = vec![0.0; frames];
    let mut right = vec![0.0; frames];
    let mut block_start = 0;
    while block_start < frames {
        let block = 37.min(frames - block_start);
        for clip in clips {
            clip.render_into(
                block_start as u64,
                block,
                &mut left[block_start..block_start + block],
                &mut right[block_start..block_start + block],
            );
        }
        block_start += block;
    }
    left
}

/// A ramp a resampler reads between frames, so a carried phase or a
/// restarted read shows in every sample after the cut.
pub(super) fn ramp_material(frames: usize) -> Arc<[f32]> {
    (0..frames)
        .map(|index| 0.5 * ((index as f32) * 0.013).sin() + 0.000_02 * index as f32)
        .collect::<Vec<_>>()
        .into()
}

pub(super) fn faded_parent(playback_rate: f32) -> WindowedParent {
    WindowedParent {
        material: ramp_material(4_000),
        start_frame: 50,
        source_offset_frames: 120,
        length_frames: 1_000,
        playback: ClipPlayback {
            gain: 0.63,
            // Both fades are longer than the entry part a cut at frame 150
            // leaves the head with.
            fade: ClipFade {
                fade_in_frames: Some(300),
                fade_out_frames: Some(320),
                micro_fade_frames: 8,
            },
            playback_rate,
        },
    }
}
